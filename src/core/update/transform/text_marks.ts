/**
 * THE ADDRESSES INSIDE TEXT MARKS (RDA-070). A transcription mark carries the address of
 * the record it points at INSIDE the text — `[person-a-1-Ana-data:{'section_tipo':'rsc194',
 * 'section_id':'3','component_tipo':'oh24'}:data]`, and so note, svg and reference marks —
 * as JSON with single quotes and a string id. A jsonb walk sees one string, so no locator
 * rewrite ever reached it and the mark went on naming the vacated address (v6 had
 * transform_data::replace_locator_in_string for exactly this).
 *
 * The scan is LINEAR in the text: an unterminated `data:{` costs one look, never a rescan
 * (the tr_mark_scan.ts law).
 */

const OPENER = 'data:';
const CLOSER = ':data';

/** The payload that ends at `end` and starts after `from`: its start index, or -1. */
function payloadStart(text: string, from: number, end: number): number {
	const last = text[end - 1];
	if (last !== '}' && last !== ']') return -1;
	const opener = text.slice(from, end).lastIndexOf(`${OPENER}${last === '}' ? '{' : '['}`);
	return opener === -1 ? -1 : from + opener + OPENER.length;
}

/**
 * `text` with each mark payload `data:{…}:data` / `data:[…]:data` replaced by what
 * `rewrite` answers for it (null: unchanged).
 */
export function mapMarkPayloads(text: string, rewrite: (payload: string) => string | null): string {
	let out = '';
	let from = 0;
	for (;;) {
		const end = text.indexOf(CLOSER, from);
		if (end === -1) return out + text.slice(from);
		const start = payloadStart(text, from, end);
		const next = start === -1 ? null : rewrite(text.slice(start, end));
		out += next === null ? text.slice(from, end) : text.slice(from, start) + next;
		out += CLOSER;
		from = end + CLOSER.length;
	}
}

/** Rename a tipo inside one payload, in place in its text (single quotes, or JSON-escaped double). */
export function renameTipoInPayload(
	payload: string,
	oldTipo: string,
	newTipo: string,
): string | null {
	const renamed = payload
		.replaceAll(`'${oldTipo}'`, `'${newTipo}'`)
		.replaceAll(`\\"${oldTipo}\\"`, `\\"${newTipo}\\"`);
	return renamed === payload ? null : renamed;
}

/** What {@link moveMarkAddresses} did to one text. */
export interface MovedMarks {
	text: string;
	/** Payloads that name the moved tipo and could not be read: left as they were. */
	unreadable: number;
}

/**
 * Move the addresses inside every mark of one DECODED string. `move` re-addresses a
 * parsed payload in place and answers whether it did; the payload is written back in the
 * mark's own quotes, its id in its own (string) spelling.
 */
export function moveMarkAddresses(
	text: string,
	oldTipo: string,
	move: (payload: unknown) => boolean,
): MovedMarks {
	let unreadable = 0;
	const moved = mapMarkPayloads(text, (payload) => {
		if (!payload.includes(`'${oldTipo}'`) && !payload.includes(`"${oldTipo}"`)) return null;
		try {
			return movedPayload(payload, move);
		} catch {
			// swallow:probe a payload that is not JSON stays as it is, and is counted
			unreadable += 1;
			return null;
		}
	});
	return { text: moved, unreadable };
}

/** One payload re-addressed, in its own quotes; null: `move` changed nothing. Throws: not JSON. */
function movedPayload(payload: string, move: (payload: unknown) => boolean): string | null {
	const single = payload.includes("'");
	const parsed = JSON.parse(single ? payload.replaceAll("'", '"') : payload) as unknown;
	if (!move(parsed)) return null;
	const json = JSON.stringify(parsed);
	return single ? json.replaceAll('"', "'") : json;
}

/**
 * The two SQL patterns of a tipo inside a jsonb column's text: a LIKE any row that names
 * it passes (one cheap look at each column), and the regular expression that then asks for
 * the whole tipo in quotes — a key or value `"oh1"`, a mark's `'oh1'` — never `oh1` in `oh12`.
 */
export function tipoPatterns(tipo: string): [like: string, regex: string] {
	return [`%${tipo}%`, `["']${tipo}[\\\\"']`];
}
