/**
 * The HTML `<meta charset>` sniff of the harvesting door's body decoder (moved out
 * of harvest.ts so the door's export surface stays exactly its listed names —
 * ssrf_one_guard_tripwire). Pure: no I/O, no state.
 */

/** Can `char` be part of a charset label (`[\w.:-]`, ASCII `\w`)? */
function isCharsetLabelChar(char: string): boolean {
	return /^[\w.:-]$/.test(char);
}

/** The label at `at` after an optional quote (`["']?([\w.:-]+)`), or undefined. */
function charsetLabelAt(text: string, at: number): string | undefined {
	const start = text.charAt(at) === '"' || text.charAt(at) === "'" ? at + 1 : at;
	let end = start;
	while (end < text.length && isCharsetLabelChar(text.charAt(end))) end += 1;
	return end > start ? text.slice(start, end) : undefined;
}

/** The charset of ONE `<meta` at `open` whose tag ends at `close`: the LAST `charset=` with a label wins. */
function metaTagCharset(
	text: string,
	folded: string,
	open: number,
	close: number,
): string | undefined {
	// Searched in the tag's own slice: a lastIndexOf over the whole text would walk
	// back past `open` on every tag without a `charset=` — quadratic again.
	const regionStart = open + 6;
	const region = folded.slice(regionStart, close);
	for (
		let at = region.lastIndexOf('charset=');
		at !== -1;
		at = at === 0 ? -1 : region.lastIndexOf('charset=', at - 1)
	) {
		const label = charsetLabelAt(text, regionStart + at + 8);
		if (label !== undefined) return label;
	}
	return undefined;
}

/**
 * The `<meta … charset=` label: the retired
 * `exec(/<meta[^>]+charset=["']?([\w.:-]+)/i)?.[1]`, linear (W3 ReDoS lint, G2
 * class: `[^>]+` retried `charset=` from every `<meta` — quadratic on a remote
 * page repeating the opener). Leftmost `<meta`; inside it the greedy `[^>]+`
 * picks the LAST `charset=` before the first `>` that still has a label; the
 * `i` fold is ASCII-only, as a non-unicode regex's. `<meta`s before the same
 * `>` share the same candidates, so each region is walked once.
 */
export function metaCharset(text: string): string | undefined {
	const folded = text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
	let walkedUntil = -1;
	for (let open = folded.indexOf('<meta'); open !== -1; open = folded.indexOf('<meta', open + 1)) {
		if (open < walkedUntil) continue;
		const gt = text.indexOf('>', open + 5);
		const close = gt === -1 ? text.length : gt;
		walkedUntil = close;
		const label = metaTagCharset(text, folded, open, close);
		if (label !== undefined) return label;
	}
	return undefined;
}
