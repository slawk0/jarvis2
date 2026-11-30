import type { IBufferCell, IBufferLine, ILink } from '@xterm/xterm';
import { describe, expect, it } from 'vitest';
import { findLinksOnLine, type BufferLike } from './links';

interface MockCellSpec {
	chars: string;
	width: number;
}

interface MockLineSpec {
	text: string;
	isWrapped?: boolean;
	cells?: MockCellSpec[];
	lineLength?: number;
}

function makeCell(chars = '', width = 1): IBufferCell {
	let currentChars = chars;
	let currentWidth = width;
	const cell = {
		getWidth: () => currentWidth,
		getChars: () => currentChars,
		getCode: () => (currentChars ? (currentChars.codePointAt(0) ?? 0) : 0),
		set(nextChars: string, nextWidth: number) {
			currentChars = nextChars;
			currentWidth = nextWidth;
		}
	};
	return cell as unknown as IBufferCell;
}

function makeTerm(cols: number, rows: MockLineSpec[]): BufferLike {
	const lines: IBufferLine[] = rows.map((row) => {
		const cellSpecs: MockCellSpec[] =
			row.cells ??
			Array.from({ length: row.lineLength ?? cols }, (_, i) => ({
				chars: i < row.text.length ? row.text[i] : '',
				width: 1
			}));

		const line = {
			isWrapped: Boolean(row.isWrapped),
			length: cellSpecs.length,
			getCell(x: number, target?: IBufferCell): IBufferCell | undefined {
				if (x < 0 || x >= cellSpecs.length) return undefined;
				const spec = cellSpecs[x];
				const out = target ?? makeCell();
				(out as unknown as { set(c: string, w: number): void }).set(spec.chars, spec.width);
				return out;
			},
			translateToString(trimRight?: boolean, startColumn = 0, endColumn = cellSpecs.length): string {
				const raw = cellSpecs
					.slice(startColumn, endColumn)
					.map((c) => (c.width === 0 ? '' : c.chars || ' '))
					.join('');
				return trimRight ? raw.replace(/ +$/, '') : raw;
			}
		};
		return line as unknown as IBufferLine;
	});

	return {
		cols,
		buffer: {
			active: {
				getLine(y: number): IBufferLine | undefined {
					return lines[y];
				},
				getNullCell(): IBufferCell {
					return makeCell();
				}
			}
		}
	};
}

const noop = (): void => {};

function linksOn(term: BufferLike, lineNumber: number): Pick<ILink, 'text' | 'range'>[] {
	return findLinksOnLine(term, lineNumber, noop).map(({ text, range }) => ({ text, range }));
}

describe('findLinksOnLine', () => {
	describe('single-line URLs', () => {
		it('matches basic http/https URLs with query and fragment', () => {
			const term = makeTerm(80, [
				{ text: 'Open https://example.com/a/b?foo=1&bar=two#frag and http://localhost:3000/ok' }
			]);
			expect(linksOn(term, 1)).toEqual([
				{
					text: 'https://example.com/a/b?foo=1&bar=two#frag',
					range: { start: { x: 6, y: 1 }, end: { x: 47, y: 1 } }
				},
				{
					text: 'http://localhost:3000/ok',
					range: { start: { x: 53, y: 1 }, end: { x: 76, y: 1 } }
				}
			]);
		});

		it('matches uppercase HTTPS:// schemes', () => {
			const term = makeTerm(80, [{ text: 'HTTPS://EXAMPLE.COM/Path?X=1' }]);
			expect(linksOn(term, 1)).toEqual([
				{
					text: 'HTTPS://EXAMPLE.COM/Path?X=1',
					range: { start: { x: 1, y: 1 }, end: { x: 28, y: 1 } }
				}
			]);
		});

		it('handles quotes, brackets, trailing punctuation, and balanced parentheses', () => {
			const term = makeTerm(120, [
				{
					text: 'See "https://example.com/a", [https://example.com/b], (https://en.wikipedia.org/wiki/Rust_(programming_language)).'
				}
			]);
			expect(linksOn(term, 1)).toEqual([
				{
					text: 'https://example.com/a',
					range: { start: { x: 6, y: 1 }, end: { x: 26, y: 1 } }
				},
				{
					text: 'https://example.com/b',
					range: { start: { x: 31, y: 1 }, end: { x: 51, y: 1 } }
				},
				{
					text: 'https://en.wikipedia.org/wiki/Rust_(programming_language)',
					range: { start: { x: 56, y: 1 }, end: { x: 112, y: 1 } }
				}
			]);
		});

		it('strips trailing .,;:!? punctuation and supports IPv6 hosts', () => {
			const term = makeTerm(80, [{ text: 'Health: http://[::1]:8080/health?!;,' }]);
			expect(linksOn(term, 1)).toEqual([
				{
					text: 'http://[::1]:8080/health',
					range: { start: { x: 9, y: 1 }, end: { x: 32, y: 1 } }
				}
			]);
		});

		it('ignores invalid URLs', () => {
			const term = makeTerm(80, [{ text: 'bad https:// https:///nohost http://:8080 ftp://example.com' }]);
			expect(linksOn(term, 1)).toEqual([]);
		});
	});

	describe('soft-wrapped URLs (isWrapped = true)', () => {
		it('matches 2-line and 3-line soft-wrapped URLs from any line', () => {
			const term = makeTerm(40, [
				{ text: 'Visit: https://example.com/aaaaaaaaaaaaa', isWrapped: false },
				{ text: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', isWrapped: true },
				{ text: 'cccccccccccccccccccc end', isWrapped: true }
			]);
			const expected = [
				{
					text: 'https://example.com/aaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbcccccccccccccccccccc',
					range: { start: { x: 8, y: 1 }, end: { x: 20, y: 3 } }
				}
			];
			expect(linksOn(term, 1)).toEqual(expected);
			expect(linksOn(term, 2)).toEqual(expected);
			expect(linksOn(term, 3)).toEqual(expected);
		});

		it('preserves cell alignment when a preceding wrapped line ends with spaces', () => {
			const term = makeTerm(40, [
				{ text: 'Open this link:                         ', isWrapped: false },
				{ text: 'https://example.com/aaaaaaaaaaaaaaaaaaaa', isWrapped: true },
				{ text: 'bbbbbbbbbbbbbbbbbbbb', isWrapped: true }
			]);
			const expected = [
				{
					text: 'https://example.com/aaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbb',
					range: { start: { x: 1, y: 2 }, end: { x: 20, y: 3 } }
				}
			];
			expect(linksOn(term, 1)).toEqual([]);
			expect(linksOn(term, 2)).toEqual(expected);
			expect(linksOn(term, 3)).toEqual(expected);
		});

		it('maps a URL ending at exact column cols to { x: cols, y: line }', () => {
			const term = makeTerm(40, [
				{ text: 'https://example.com/aaaaaaaaaaaaaaaaaaaa', isWrapped: false },
				{ text: ' next word', isWrapped: true }
			]);
			expect(linksOn(term, 1)).toEqual([
				{
					text: 'https://example.com/aaaaaaaaaaaaaaaaaaaa',
					range: { start: { x: 1, y: 1 }, end: { x: 40, y: 1 } }
				}
			]);
			expect(linksOn(term, 2)).toEqual([]);
		});

		it('handles URLs starting at buffer line 0 and lines where line.length > cols', () => {
			const term = makeTerm(30, [
				{ text: 'https://example.com/aaaaaaaaaa', isWrapped: false, lineLength: 45 },
				{ text: 'bbbbbbbbbb', isWrapped: true, lineLength: 45 }
			]);
			expect(linksOn(term, 1)).toEqual([
				{
					text: 'https://example.com/aaaaaaaaaabbbbbbbbbb',
					range: { start: { x: 1, y: 1 }, end: { x: 10, y: 2 } }
				}
			]);
		});

		it('handles early-wrapped wide (2-cell) characters at the end of a wrapped line', () => {
			// Line 1 (cols = 10): "See: " (cols 0..4) + "" padded at col 9? Here wide char wraps at col 9:
			// cols 0..8 = "See:     " (with col 9 empty pad because next line starts with 2-cell char "中")
			const line1Cells: MockCellSpec[] = [
				{ chars: 'S', width: 1 },
				{ chars: 'e', width: 1 },
				{ chars: 'e', width: 1 },
				{ chars: ':', width: 1 },
				{ chars: ' ', width: 1 },
				{ chars: ' ', width: 1 },
				{ chars: ' ', width: 1 },
				{ chars: ' ', width: 1 },
				{ chars: ' ', width: 1 },
				{ chars: '', width: 1 }
			];
			const line2Cells: MockCellSpec[] = [
				{ chars: '中', width: 2 },
				{ chars: '', width: 0 },
				{ chars: ' ', width: 1 },
				{ chars: 'h', width: 1 },
				{ chars: 't', width: 1 },
				{ chars: 't', width: 1 },
				{ chars: 'p', width: 1 },
				{ chars: 's', width: 1 },
				{ chars: ':', width: 1 },
				{ chars: '/', width: 1 }
			];
			const line3Cells: MockCellSpec[] = [
				{ chars: '/', width: 1 },
				{ chars: 'a', width: 1 },
				{ chars: '.', width: 1 },
				{ chars: 'c', width: 1 },
				{ chars: 'o', width: 1 },
				{ chars: 'm', width: 1 },
				{ chars: '', width: 1 },
				{ chars: '', width: 1 },
				{ chars: '', width: 1 },
				{ chars: '', width: 1 }
			];
			const term = makeTerm(10, [
				{ text: '', isWrapped: false, cells: line1Cells },
				{ text: '', isWrapped: true, cells: line2Cells },
				{ text: '', isWrapped: true, cells: line3Cells }
			]);
			const expected = [
				{
					text: 'https://a.com',
					range: { start: { x: 4, y: 2 }, end: { x: 6, y: 3 } }
				}
			];
			expect(linksOn(term, 2)).toEqual(expected);
			expect(linksOn(term, 3)).toEqual(expected);
		});
	});

	describe('hard-wrapped URLs (isWrapped = false)', () => {
		it('matches flush hard-wrapped URLs at terminal cols (tmux / screen style)', () => {
			const term = makeTerm(40, [
				{ text: 'https://example.com/aaaaaaaaaaaaaaaaaaaa', isWrapped: false },
				{ text: 'bbbbbbbbbbbbbbbbbbbb?foo=1&bar=2', isWrapped: false }
			]);
			const expected = [
				{
					text: 'https://example.com/aaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbb?foo=1&bar=2',
					range: { start: { x: 1, y: 1 }, end: { x: 32, y: 2 } }
				}
			];
			expect(linksOn(term, 1)).toEqual(expected);
			expect(linksOn(term, 2)).toEqual(expected);
		});

		it('matches indented 4-line OAuth URLs in both 80-col and 140-col terminals', () => {
			const lines: MockLineSpec[] = [
				{ text: '  https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-9' },
				{ text: '  0c8-59745309e586&response_type=code&redirect_uri=https%3A%2F%2Fplatform.cl' },
				{ text: '  aude.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile' },
				{ text: '  +user%3Ainference&code_challenge=xyz123' }
			];
			const fullUrl =
				'https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-9' +
				'0c8-59745309e586&response_type=code&redirect_uri=https%3A%2F%2Fplatform.cl' +
				'aude.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile' +
				'+user%3Ainference&code_challenge=xyz123';
			const expected = [{ text: fullUrl, range: { start: { x: 3, y: 1 }, end: { x: 41, y: 4 } } }];

			for (const cols of [80, 140]) {
				const term = makeTerm(cols, lines);
				for (const row of [1, 2, 3, 4]) {
					expect(linksOn(term, row)).toEqual(expected);
				}
			}
		});

		it('matches indented hard-wrapped URLs with leading text aligned to line or URL column', () => {
			const termLineIndent = makeTerm(80, [
				{ text: '  Open: https://example.com/oauth/authorize?client_id=1234567890abcdef12345' },
				{ text: '  &redirect_uri=https%3A%2F%2Fexample.com%2Fcb' }
			]);
			expect(linksOn(termLineIndent, 2)).toEqual([
				{
					text: 'https://example.com/oauth/authorize?client_id=1234567890abcdef12345&redirect_uri=https%3A%2F%2Fexample.com%2Fcb',
					range: { start: { x: 9, y: 1 }, end: { x: 46, y: 2 } }
				}
			]);

			const termUrlIndent = makeTerm(80, [
				{ text: '  Open: https://example.com/oauth/authorize?client_id=1234567890abcdef12345' },
				{ text: '        &redirect_uri=https%3A%2F%2Fexample.com%2Fcb' }
			]);
			expect(linksOn(termUrlIndent, 1)).toEqual([
				{
					text: 'https://example.com/oauth/authorize?client_id=1234567890abcdef12345&redirect_uri=https%3A%2F%2Fexample.com%2Fcb',
					range: { start: { x: 9, y: 1 }, end: { x: 52, y: 2 } }
				}
			]);
		});

		it('matches boxed TUI wrapped URLs across 3 lines', () => {
			const term = makeTerm(60, [
				{ text: '┌──────────────────────────────────────────────────────────┐' },
				{ text: '│ https://example.com/oauth/authorize?client_id=1234567890 │' },
				{ text: '│ 1234567890&redirect_uri=https%3A%2F%2Fexample.com%2Fcb   │' },
				{ text: '│ &scope=read+write                                        │' },
				{ text: '└──────────────────────────────────────────────────────────┘' }
			]);
			const expected = [
				{
					text: 'https://example.com/oauth/authorize?client_id=12345678901234567890&redirect_uri=https%3A%2F%2Fexample.com%2Fcb&scope=read+write',
					range: { start: { x: 3, y: 2 }, end: { x: 19, y: 4 } }
				}
			];
			expect(linksOn(term, 2)).toEqual(expected);
			expect(linksOn(term, 3)).toEqual(expected);
			expect(linksOn(term, 4)).toEqual(expected);
		});

		it('does not bleed across tmux vertical split panes', () => {
			const term = makeTerm(60, [
				{ text: 'https://example.com/aaaaaaaaaa│other pane text on line one' },
				{ text: 'bbbbbbbbbb/end                │more text on line two      ' }
			]);
			const expectedLeft = {
				text: 'https://example.com/aaaaaaaaaabbbbbbbbbb/end',
				range: { start: { x: 1, y: 1 }, end: { x: 14, y: 2 } }
			};
			expect(linksOn(term, 1)).toEqual([expectedLeft]);
			expect(linksOn(term, 2)).toEqual([expectedLeft]);
		});
	});

	describe('false-positive protection', () => {
		it('does not merge two consecutive URLs on separate lines', () => {
			const term = makeTerm(120, [
				{ text: 'https://example.com/first/very/long/url/that/exceeds/sixty/characters' },
				{ text: 'https://example.com/second/url' }
			]);
			expect(linksOn(term, 1)).toEqual([
				{
					text: 'https://example.com/first/very/long/url/that/exceeds/sixty/characters',
					range: { start: { x: 1, y: 1 }, end: { x: 69, y: 1 } }
				}
			]);
			expect(linksOn(term, 2)).toEqual([
				{
					text: 'https://example.com/second/url',
					range: { start: { x: 1, y: 2 }, end: { x: 30, y: 2 } }
				}
			]);
		});

		it('does not merge a short URL with indented text below it', () => {
			const term = makeTerm(80, [{ text: '  https://example.com/login' }, { text: '  token123' }]);
			expect(linksOn(term, 1)).toEqual([
				{
					text: 'https://example.com/login',
					range: { start: { x: 3, y: 1 }, end: { x: 27, y: 1 } }
				}
			]);
			expect(linksOn(term, 2)).toEqual([]);
		});

		it('does not merge a long URL with following indented prose or standalone capitalized word', () => {
			const termProse = makeTerm(140, [
				{ text: '  https://example.com/oauth/authorize?client_id=1234567890abcdef1234567890' },
				{ text: '  Paste code here:' }
			]);
			expect(linksOn(termProse, 1)).toEqual([
				{
					text: 'https://example.com/oauth/authorize?client_id=1234567890abcdef1234567890',
					range: { start: { x: 3, y: 1 }, end: { x: 74, y: 1 } }
				}
			]);

			const termWord = makeTerm(140, [
				{ text: '  https://example.com/oauth/authorize?client_id=1234567890abcdef1234567890' },
				{ text: '  Done.' }
			]);
			expect(linksOn(termWord, 1)).toEqual([
				{
					text: 'https://example.com/oauth/authorize?client_id=1234567890abcdef1234567890',
					range: { start: { x: 3, y: 1 }, end: { x: 74, y: 1 } }
				}
			]);
		});

		it('stops continuation at blank lines and box bottom borders', () => {
			const term = makeTerm(80, [
				{ text: '  https://example.com/oauth/authorize?client_id=1234567890abcdef1234567890' },
				{ text: '' },
				{ text: '  &should_not_join=1' },
				{ text: '└────────────────────────────────────────────────────────────────────────┘' }
			]);
			expect(linksOn(term, 1)).toEqual([
				{
					text: 'https://example.com/oauth/authorize?client_id=1234567890abcdef1234567890',
					range: { start: { x: 3, y: 1 }, end: { x: 74, y: 1 } }
				}
			]);
			expect(linksOn(term, 3)).toEqual([]);
		});
	});
});
