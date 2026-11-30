import type {
	IBuffer,
	IBufferCell,
	IBufferLine,
	ILink,
	ILinkProvider,
	IBufferRange,
	Terminal
} from '@xterm/xterm';

/** Structural subset of `Terminal` needed to resolve links from the active buffer. */
export interface BufferLike {
	readonly cols: number;
	readonly buffer: {
		readonly active: Pick<IBuffer, 'getLine' | 'getNullCell'>;
	};
}

interface CellCoord {
	startX: number;
	endX: number;
	y: number;
}

interface LineCells {
	text: string;
	coords: CellCoord[];
	isWrapped: boolean;
	lineIndex: number;
}

interface SegmentSlice {
	trimmed: string;
	cells: CellCoord[];
	leadSpaces: number;
	contentEnd: number;
}

const MAX_WINDOW_LINES = 64;
const MAX_WINDOW_CHARS = 8192;
const BOX_VERTICAL_RE = /[│┃║]/;
const URL_CANDIDATE_RE = /https?:\/\/[^\s"'<>`│┃║]+/gi;
const BOX_BORDER_START_RE = /^[─━═┌┐└┘├┤┬┴┼╭╮╰╯]+$/;
const NON_URL_CONTINUATION_PREFIX_RE = /^(?:https?:\/\/|[-*•>$#]\s)/i;

function readLineCells(
	buffer: BufferLike['buffer']['active'],
	lineIndex: number,
	cols: number,
	cell: IBufferCell,
	tmpCell: IBufferCell
): LineCells | null {
	const line = buffer.getLine(lineIndex);
	if (!line) return null;

	const maxCol = Math.min(line.length, cols);
	let text = '';
	const coords: CellCoord[] = [];

	for (let col = 0; col < maxCol; col++) {
		const loaded = line.getCell(col, cell);
		if (!loaded) continue;
		const width = loaded.getWidth();
		if (width === 0) continue;

		const chars = loaded.getChars();
		// Skip the dummy padding cell placed at the end of a line when a wide char wraps early.
		if (col === maxCol - 1 && chars === '') {
			const nextLine = buffer.getLine(lineIndex + 1);
			if (nextLine?.isWrapped && nextLine.getCell(0, tmpCell)?.getWidth() === 2) {
				continue;
			}
		}

		const ch = chars || ' ';
		const coord: CellCoord = {
			startX: col + 1,
			endX: col + Math.max(1, width),
			y: lineIndex + 1
		};
		text += ch;
		for (let k = 0; k < ch.length; k++) {
			coords.push(coord);
		}
	}

	return { text, coords, isWrapped: line.isWrapped, lineIndex };
}

function getSegments(line: IBufferLine, cols: number, cell: IBufferCell): { start: number; end: number }[] {
	const maxCol = Math.min(line.length, cols);
	const segments: { start: number; end: number }[] = [];
	let segStart = 0;

	for (let col = 0; col < maxCol; col++) {
		const loaded = line.getCell(col, cell);
		if (!loaded || loaded.getWidth() === 0) continue;
		const chars = loaded.getChars();
		if (chars && BOX_VERTICAL_RE.test(chars)) {
			if (col > segStart) segments.push({ start: segStart, end: col });
			segStart = col + 1;
		}
	}

	if (cols > segStart) segments.push({ start: segStart, end: cols });
	return segments;
}

function readSegment(
	buffer: BufferLike['buffer']['active'],
	lineIndex: number,
	segStart: number,
	segEnd: number,
	cols: number,
	cell: IBufferCell
): SegmentSlice | null {
	const line = buffer.getLine(lineIndex);
	if (!line) return null;

	if (segStart > 0) {
		const left = line.getCell(segStart - 1, cell);
		if (!left || !BOX_VERTICAL_RE.test(left.getChars())) return null;
	}
	if (segEnd < cols) {
		const right = line.getCell(segEnd, cell);
		if (!right || !BOX_VERTICAL_RE.test(right.getChars())) return null;
	}

	const maxCol = Math.min(line.length, segEnd);
	const colEntries: { col: number; width: number; ch: string; coord: CellCoord }[] = [];

	for (let col = segStart; col < maxCol; col++) {
		const loaded = line.getCell(col, cell);
		if (!loaded) continue;
		const width = loaded.getWidth();
		if (width === 0) continue;
		const chars = loaded.getChars();
		if (chars && BOX_VERTICAL_RE.test(chars)) return null;
		const ch = chars || ' ';
		colEntries.push({
			col,
			width,
			ch,
			coord: { startX: col + 1, endX: col + Math.max(1, width), y: lineIndex + 1 }
		});
	}

	let firstNonSpace = -1;
	let lastNonSpace = -1;
	for (let i = 0; i < colEntries.length; i++) {
		if (colEntries[i].ch !== ' ') {
			if (firstNonSpace === -1) firstNonSpace = i;
			lastNonSpace = i;
		}
	}

	if (firstNonSpace === -1) {
		return { trimmed: '', cells: [], leadSpaces: 0, contentEnd: 0 };
	}

	let trimmed = '';
	const cells: CellCoord[] = [];
	for (let i = firstNonSpace; i <= lastNonSpace; i++) {
		const entry = colEntries[i];
		trimmed += entry.ch;
		for (let k = 0; k < entry.ch.length; k++) {
			cells.push(entry.coord);
		}
	}

	const leadSpaces = colEntries[firstNonSpace].col - segStart;
	const lastEntry = colEntries[lastNonSpace];
	const contentEnd = lastEntry.col + Math.max(1, lastEntry.width) - segStart;

	return { trimmed, cells, leadSpaces, contentEnd };
}

function canHardWrapJoin(prevSeg: SegmentSlice, nextSeg: SegmentSlice, segWidth: number): boolean {
	if (!prevSeg.trimmed || !nextSeg.trimmed) return false;
	if (BOX_BORDER_START_RE.test(prevSeg.trimmed) || BOX_BORDER_START_RE.test(nextSeg.trimmed)) return false;
	if (/["'<>]$/.test(prevSeg.trimmed)) return false;

	const lastSpace = prevSeg.trimmed.lastIndexOf(' ');
	const prevTail = lastSpace === -1 ? prevSeg.trimmed : prevSeg.trimmed.slice(lastSpace + 1);
	const prevHasUrlTail = /^[^\s]*https?:\/\//i.test(prevTail);
	if (!prevHasUrlTail && lastSpace !== -1) return false;

	if (NON_URL_CONTINUATION_PREFIX_RE.test(nextSeg.trimmed)) return false;
	if (/^[\s"'<>`│┃║]/.test(nextSeg.trimmed)) return false;

	const urlMatch = prevSeg.trimmed.match(/https?:\/\//i);
	const urlOffset = urlMatch?.index ?? -1;
	const alignedToLine = nextSeg.leadSpaces === prevSeg.leadSpaces;
	const alignedToUrl = urlOffset > 0 && nextSeg.leadSpaces === prevSeg.leadSpaces + urlOffset;
	if (!alignedToLine && !alignedToUrl) return false;

	// Edge-wrapped lines (terminal right edge, tmux pane edge, or padded box edge).
	if (prevSeg.contentEnd >= segWidth - Math.max(2, prevSeg.leadSpaces) - 1) {
		return true;
	}

	// Fixed-width indented wrap in a wider terminal (e.g. Ink / Bubble Tea / Rich).
	if (prevSeg.contentEnd < 50) return false;
	if (nextSeg.trimmed.includes(' ')) return false;
	if (!/[/&=%?#_~+-]/.test(nextSeg.trimmed) && /^[A-Z][a-z]+[.!?:]$/.test(nextSeg.trimmed)) {
		return false;
	}

	return true;
}

function countChar(str: string, target: string): number {
	let count = 0;
	for (let i = 0; i < str.length; i++) {
		if (str[i] === target) count++;
	}
	return count;
}

function trimTrailingUrlPunctuation(raw: string): string {
	let candidate = raw;
	while (candidate.length > 0) {
		const last = candidate[candidate.length - 1];
		if (
			last === '.' ||
			last === ',' ||
			last === ';' ||
			last === ':' ||
			last === '!' ||
			last === '?' ||
			last === '\\'
		) {
			candidate = candidate.slice(0, -1);
			continue;
		}
		if (last === ')' && countChar(candidate, ')') > countChar(candidate, '(')) {
			candidate = candidate.slice(0, -1);
			continue;
		}
		if (last === ']' && countChar(candidate, ']') > countChar(candidate, '[')) {
			candidate = candidate.slice(0, -1);
			continue;
		}
		if (last === '}' && countChar(candidate, '}') > countChar(candidate, '{')) {
			candidate = candidate.slice(0, -1);
			continue;
		}
		break;
	}
	return candidate;
}

function isValidUrl(candidate: string): boolean {
	try {
		const url = new URL(candidate);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
		if (!url.hostname) return false;
		const auth =
			url.password && url.username
				? `${url.username}:${url.password}@`
				: url.username
					? `${url.username}@`
					: '';
		const expectedPrefix = `${url.protocol}//${auth}${url.host}`;
		return candidate.toLowerCase().startsWith(expectedPrefix.toLowerCase());
	} catch {
		return false;
	}
}

function extractLinks(
	text: string,
	coords: CellCoord[],
	bufferLineNumber: number,
	activate: (event: MouseEvent, uri: string) => void
): ILink[] {
	const regex = new RegExp(URL_CANDIDATE_RE.source, URL_CANDIDATE_RE.flags);
	const links: ILink[] = [];
	let match: RegExpExecArray | null;

	while ((match = regex.exec(text)) !== null) {
		const candidate = trimTrailingUrlPunctuation(match[0]);
		if (!candidate || !isValidUrl(candidate)) continue;

		const startIdx = match.index;
		const endIdx = startIdx + candidate.length;
		const startCell = coords[startIdx];
		const endCell = coords[endIdx - 1];
		if (!startCell || !endCell) continue;

		const range: IBufferRange = {
			start: { x: startCell.startX, y: startCell.y },
			end: { x: endCell.endX, y: endCell.y }
		};

		if (range.start.y <= bufferLineNumber && bufferLineNumber <= range.end.y) {
			links.push({ range, text: candidate, activate });
		}
	}

	return links;
}

function findSoftWrappedLinks(
	term: BufferLike,
	targetIdx: number,
	bufferLineNumber: number,
	activate: (event: MouseEvent, uri: string) => void,
	cell: IBufferCell,
	tmpCell: IBufferCell
): ILink[] {
	const buf = term.buffer.active;
	const targetLine = readLineCells(buf, targetIdx, term.cols, cell, tmpCell);
	if (!targetLine) return [];

	const lines: LineCells[] = [targetLine];
	let totalChars = targetLine.text.length;

	let topIdx = targetIdx;
	while (
		lines[0].isWrapped &&
		topIdx > 0 &&
		lines.length < MAX_WINDOW_LINES &&
		totalChars < MAX_WINDOW_CHARS
	) {
		const prev = readLineCells(buf, topIdx - 1, term.cols, cell, tmpCell);
		if (!prev) break;
		topIdx--;
		lines.unshift(prev);
		totalChars += prev.text.length;
	}

	let bottomIdx = targetIdx;
	while (lines.length < MAX_WINDOW_LINES && totalChars < MAX_WINDOW_CHARS) {
		const next = readLineCells(buf, bottomIdx + 1, term.cols, cell, tmpCell);
		if (!next || !next.isWrapped) break;
		bottomIdx++;
		lines.push(next);
		totalChars += next.text.length;
	}

	let joinedText = '';
	const joinedCoords: CellCoord[] = [];
	for (const line of lines) {
		joinedText += line.text;
		for (const coord of line.coords) joinedCoords.push(coord);
	}

	return extractLinks(joinedText, joinedCoords, bufferLineNumber, activate);
}

function findHardWrappedLinks(
	term: BufferLike,
	targetIdx: number,
	targetLine: IBufferLine,
	bufferLineNumber: number,
	activate: (event: MouseEvent, uri: string) => void,
	cell: IBufferCell
): ILink[] {
	const buf = term.buffer.active;
	const segments = getSegments(targetLine, term.cols, cell);
	const links: ILink[] = [];

	for (const seg of segments) {
		const targetSeg = readSegment(buf, targetIdx, seg.start, seg.end, term.cols, cell);
		if (!targetSeg || !targetSeg.trimmed) continue;

		const segWidth = seg.end - seg.start;
		const slices: SegmentSlice[] = [targetSeg];
		let totalChars = targetSeg.trimmed.length;

		let topIdx = targetIdx;
		while (topIdx > 0 && slices.length < MAX_WINDOW_LINES && totalChars < MAX_WINDOW_CHARS) {
			const curLine = buf.getLine(topIdx);
			if (!curLine || curLine.isWrapped) break;
			const prevSeg = readSegment(buf, topIdx - 1, seg.start, seg.end, term.cols, cell);
			if (!prevSeg || !canHardWrapJoin(prevSeg, slices[0], segWidth)) break;
			topIdx--;
			slices.unshift(prevSeg);
			totalChars += prevSeg.trimmed.length;
		}

		let bottomIdx = targetIdx;
		while (slices.length < MAX_WINDOW_LINES && totalChars < MAX_WINDOW_CHARS) {
			const nextLine = buf.getLine(bottomIdx + 1);
			if (!nextLine || nextLine.isWrapped) break;
			const nextSeg = readSegment(buf, bottomIdx + 1, seg.start, seg.end, term.cols, cell);
			if (!nextSeg || !canHardWrapJoin(slices[slices.length - 1], nextSeg, segWidth)) break;
			bottomIdx++;
			slices.push(nextSeg);
			totalChars += nextSeg.trimmed.length;
		}

		let joinedText = '';
		const joinedCoords: CellCoord[] = [];
		for (const slice of slices) {
			joinedText += slice.trimmed;
			for (const coord of slice.cells) joinedCoords.push(coord);
		}

		for (const link of extractLinks(joinedText, joinedCoords, bufferLineNumber, activate)) {
			links.push(link);
		}
	}

	return links;
}

/**
 * Finds HTTP(S) links covering `bufferLineNumber` (1-based), across both soft-wrapped
 * (`isWrapped`) and hard-wrapped (TUI / tmux / indented / boxed) terminal lines.
 */
export function findLinksOnLine(
	term: BufferLike,
	bufferLineNumber: number,
	activate: (event: MouseEvent, uri: string) => void
): ILink[] {
	if (term.cols <= 0 || bufferLineNumber < 1) return [];
	const targetIdx = bufferLineNumber - 1;
	const buf = term.buffer.active;
	const targetLine = buf.getLine(targetIdx);
	if (!targetLine) return [];

	const cell = buf.getNullCell();
	const tmpCell = buf.getNullCell();
	const nextLine = buf.getLine(targetIdx + 1);

	if (targetLine.isWrapped || nextLine?.isWrapped) {
		return findSoftWrappedLinks(term, targetIdx, bufferLineNumber, activate, cell, tmpCell);
	}

	return findHardWrappedLinks(term, targetIdx, targetLine, bufferLineNumber, activate, cell);
}

/** Creates an xterm.js `ILinkProvider` backed by {@link findLinksOnLine}. */
export function createWebLinkProvider(term: Terminal, onOpen: (uri: string) => void): ILinkProvider {
	return {
		provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
			callback(findLinksOnLine(term, bufferLineNumber, (_event, uri) => onOpen(uri)));
		}
	};
}
