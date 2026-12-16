/**
 * Find each `sorry` in a Lean file and the declaration it sits in.
 *
 * Ported from Patrick's lean_cost.py (Notion: "Measuring & Predicting Cost -
 * Patrick"). Two changes: nested block comments are handled, and string
 * literals are blanked too, so a "sorry" or "--" inside a string is ignored.
 */

export interface Sorry {
	file: string;
	/** 1-based line of the sorry. */
	line: number;
	/** The enclosing declaration's name, its keyword when it has none ("example", "instance"), or "?". */
	name: string;
	/** Source from the start of the enclosing declaration up to the sorry, with comments and strings blanked. */
	context: string;
	/** Length of the whole file in characters. */
	fileLength: number;
}

const DECL =
	/^[ \t]*(?:@\[[^\]]*\]\s*)?(?:(?:private|protected|noncomputable|partial|unsafe)\s+)*(theorem|lemma|example|def|abbrev|instance)\b[ \t]*([^\s:({\[]*)/gm;

/**
 * Replace comments and string literals with spaces, keeping length and
 * newlines so offsets and line numbers still point at the original source.
 */
export function blankCommentsAndStrings(src: string): string {
	const out = src.split('');
	const blank = (from: number, to: number) => {
		for (let k = from; k < to; k++) {
			if (out[k] !== '\n') {
				out[k] = ' ';
			}
		}
	};
	let i = 0;
	while (i < src.length) {
		if (src.startsWith('/-', i)) {
			// Lean block comments nest: /- outer /- inner -/ still outer -/
			let depth = 1;
			let j = i + 2;
			while (j < src.length && depth > 0) {
				if (src.startsWith('/-', j)) {
					depth++;
					j += 2;
				} else if (src.startsWith('-/', j)) {
					depth--;
					j += 2;
				} else {
					j++;
				}
			}
			blank(i, j);
			i = j;
		} else if (src.startsWith('--', i)) {
			const end = src.indexOf('\n', i);
			const j = end < 0 ? src.length : end;
			blank(i, j);
			i = j;
		} else if (src.startsWith(`'"'`, i)) {
			i += 3; // the character literal '"' does not open a string
		} else if (src.startsWith(`'\\"'`, i)) {
			i += 4;
		} else if (src[i] === '"') {
			let j = i + 1;
			while (j < src.length && src[j] !== '"') {
				j += src[j] === '\\' ? 2 : 1;
			}
			const end = Math.min(j + 1, src.length);
			blank(i, end);
			i = end;
		} else {
			i++;
		}
	}
	return out.join('');
}

export function findSorries(source: string, file = ''): Sorry[] {
	const src = blankCommentsAndStrings(source);
	const decls = [...src.matchAll(DECL)];
	const found: Sorry[] = [];
	for (const m of src.matchAll(/\bsorry\b/g)) {
		const at = m.index;
		let decl: RegExpExecArray | undefined;
		for (const d of decls) {
			if (d.index >= at) {
				break;
			}
			decl = d;
		}
		found.push({
			file,
			line: countNewlines(src, at) + 1,
			name: decl ? decl[2] || decl[1] : '?',
			context: src.slice(decl ? decl.index : 0, at),
			fileLength: src.length,
		});
	}
	return found;
}

function countNewlines(s: string, end: number): number {
	let n = 0;
	for (let i = 0; i < end; i++) {
		if (s.charCodeAt(i) === 10) {
			n++;
		}
	}
	return n;
}
