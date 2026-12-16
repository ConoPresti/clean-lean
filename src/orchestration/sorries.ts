// find each sorry in lean code

export interface Sorry { // one sorry found in a file
	file: string; // file the sorry is in
	line: number; // line number starting at one
	name: string; // name of the enclosing declaration
	context: string; // declaration text before the sorry
	fileLength: number; // total characters in the file
}

// matches the start of a declaration
const DECL =
	/^[ \t]*(?:@\[[^\]]*\]\s*)?(?:(?:private|protected|noncomputable|partial|unsafe)\s+)*(theorem|lemma|example|def|abbrev|instance)\b[ \t]*([^\s:({\[]*)/gm;

// hide comments and strings behind spaces
export function blankCommentsAndStrings(src: string): string {
	const out = src.split(''); // characters we can overwrite
	const blank = (from: number, to: number) => { // turn a range into spaces
		for (let k = from; k < to; k++) { // walk each character
			if (out[k] !== '\n') { // keep newlines so lines match
				out[k] = ' '; // replace with a space
			}
		}
	};
	let i = 0; // current position in the file
	while (i < src.length) { // scan the whole file
		if (src.startsWith('/-', i)) { // block comment starts here
			let depth = 1; // lean block comments can nest
			let j = i + 2; // skip the opening marker
			while (j < src.length && depth > 0) { // look for the matching close
				if (src.startsWith('/-', j)) { // a nested comment opens
					depth++; // one level deeper
					j += 2; // skip the marker
				} else if (src.startsWith('-/', j)) { // a comment closes
					depth--; // one level up
					j += 2; // skip the marker
				} else {
					j++; // ordinary character
				}
			}
			blank(i, j); // hide the whole comment
			i = j; // carry on after it
		} else if (src.startsWith('--', i)) { // line comment starts here
			const end = src.indexOf('\n', i); // find the end of line
			const j = end < 0 ? src.length : end; // or the end of file
			blank(i, j); // hide the comment
			i = j; // carry on after it
		} else if (src.startsWith(`'"'`, i)) { // a quote character literal
			i += 3; // skip it so no string starts
		} else if (src.startsWith(`'\\"'`, i)) { // an escaped quote literal
			i += 4; // skip it too
		} else if (src[i] === '"') { // a string starts here
			let j = i + 1; // first character inside
			while (j < src.length && src[j] !== '"') { // find the closing quote
				j += src[j] === '\\' ? 2 : 1; // jump over escaped characters
			}
			const end = Math.min(j + 1, src.length); // include the closing quote
			blank(i, end); // hide the whole string
			i = end; // carry on after it
		} else {
			i++; // ordinary code character
		}
	}
	return out.join(''); // same length with comments hidden
}

// list every sorry with its declaration
export function findSorries(source: string, file = ''): Sorry[] {
	const src = blankCommentsAndStrings(source); // ignore comments and strings
	const decls = [...src.matchAll(DECL)]; // every declaration start
	const found: Sorry[] = []; // results to return
	for (const m of src.matchAll(/\bsorry\b/g)) { // each sorry in the code
		const at = m.index; // where this sorry is
		let decl: RegExpExecArray | undefined; // nearest declaration above it
		for (const d of decls) { // declarations in file order
			if (d.index >= at) { // past the sorry so stop
				break;
			}
			decl = d; // closest one so far
		}
		found.push({
			file, // file name as given
			line: countNewlines(src, at) + 1, // line of the sorry
			name: decl ? decl[2] || decl[1] : '?', // name or keyword or unknown
			context: src.slice(decl ? decl.index : 0, at), // text from declaration to sorry
			fileLength: src.length, // size of the whole file
		});
	}
	return found; // all sorries in file order
}

// count line breaks before a position
function countNewlines(s: string, end: number): number {
	let n = 0; // line breaks seen
	for (let i = 0; i < end; i++) { // walk up to the position
		if (s.charCodeAt(i) === 10) { // character ten is newline
			n++; // one more line
		}
	}
	return n; // total line breaks
}
