export const PARSER_VERSION = '1.0.0';

/** Collapse whitespace and trim; returns null for empty results. */
export function cleanText(input: string | null | undefined): string | null {
	if (!input) return null;
	const cleaned = input.replace(/\s+/g, ' ').trim();
	return cleaned.length > 0 ? cleaned : null;
}

/** Extracts a query parameter's value from a URL. */
export function getQueryParam(url: string, key: string): string | null {
	try {
		return new URL(url).searchParams.get(key);
	} catch {
		// swallow:probe unparseable URL yields no query parameter
		return null;
	}
}

/** OAI-PMH `dc:date` is typically "YYYY", "YYYY-MM" or "YYYY-MM-DD" - never a full timestamp.
 * Only the parts the source gives: a year alone is a year, never its first of January (RDA-766). */
export interface ParsedDcDate {
	year: number;
	month?: number;
	day?: number;
}

function isBetween(part: number, last: number): boolean {
	return part >= 1 && part <= last;
}

export function parseDcDate(text: string | null | undefined): ParsedDcDate | null {
	const cleaned = cleanText(text);
	if (!cleaned) return null;
	const match = cleaned.match(/^(\d{4})(?:-(\d{2})(?!\d))?(?:-(\d{2})(?!\d))?/);
	if (!match) return null;
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	// "00", "13", a 31 June: no such part, so the date ends before it (NaN when absent)
	if (!isBetween(month, 12)) return { year };
	const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
	return isBetween(day, lastDay) ? { year, month, day } : { year, month };
}

const ISSN_PATTERN = /^\d{4}-\d{3}[\dXx]$/;

export function isIssn(text: string): boolean {
	return ISSN_PATTERN.test(text.trim());
}

export interface ParsedCitation {
	seriesName: string | null;
	/** The volume; the whole issue text when it names neither a volume nor an issue. */
	seriesNumber: string | null;
	/** The issue ("No. 3") inside the volume. */
	issueNumber: string | null;
	pages: string | null;
	/** A last part that is no page range and names nothing else: shown, never stored. */
	unread: string | null;
}

/** THE LABELLED NUMBERS (volume, issue): a whole-word label, then digits ("43", "12-13", "4bis") or a roman numeral.
 * A roman numeral needs a dot or a space before it: "VII" is no "V" + "II".
 * A label never matches inside a word ("Volume 12" is not "Vol" + "ume" - RDA-765). */
const VOLUME_NUMBER =
	/(?:^|[^\p{L}\p{N}])(?:(?:volumen|volume|volum|vol|tomo|tome|tom|band|bd)(?:(?:\.\s*|\s+)?(\d[^\s(),;:]*)|(?:\.\s*|\s+)([ivxlcdm]+)(?:$|[^\p{L}\p{N}]))|[vt]\.\.?\s*(?:(\d[^\s(),;:]*)|([ivxlcdm]+)(?:$|[^\p{L}\p{N}])))/iu;
const ISSUE_NUMBER =
	/(?:^|[^\p{L}\p{N}])(?:(?:número|numero|number|numéro|núm|num|nº|n°|n\.\s?[º°]|nro|nr|no|issue|iss|fascículo|fascicolo|fascicule|fasc|heft)(?:(?:\.\s*|\s+)?(\d[^\s(),;:]*)|(?:\.\s*|\s+)([ivxlcdm]+)(?:$|[^\p{L}\p{N}]))|n\.\.?\s*(?:(\d[^\s(),;:]*)|([ivxlcdm]+)(?:$|[^\p{L}\p{N}])))/iu;
/** "43(2)": the issue in brackets right after the volume (a year stands apart, "43 (2011)"). */
const BRACKETED_ISSUE = /\d\((\d{1,3})\)/;

const PAGES = /^(?:pp?\.?\s*)?([a-z]?\d+(?:\s*[-\u2010-\u2015]\s*[a-z]?\d+)?)$/i;
const PAGE_RANGE = /\d\s*[-\u2010-\u2015]\s*[a-z]?\d/;

/** What the pattern's one matched group holds. */
function captured(text: string, pattern: RegExp): string | null {
	return (
		text
			.match(pattern)
			?.slice(1)
			.find((group) => group !== undefined) ?? null
	);
}

/** The volume and issue of a citation's middle text. */
function volumeAndIssue(text: string): Pick<ParsedCitation, 'seriesNumber' | 'issueNumber'> {
	const volume = captured(text, VOLUME_NUMBER);
	const issue = captured(text, ISSUE_NUMBER) ?? captured(text, BRACKETED_ISSUE);
	if (volume === null && issue === null) return { seriesNumber: text || null, issueNumber: null };
	return { seriesNumber: volume, issueNumber: issue };
}

/** The last part as pages, when it is one: a range anywhere, a lone number only after an issue. */
function pagesOf(parts: readonly string[]): string | null {
	const last = parts.at(-1) ?? '';
	const pages = last.match(PAGES)?.[1] ?? null;
	return parts.length > 1 || PAGE_RANGE.test(last) ? pages : null;
}

/** The last part, after an issue text, when it is no pages and names no volume or issue. */
function unreadOf(parts: readonly string[]): string | null {
	const last = parts.at(-1) ?? '';
	const labelled = VOLUME_NUMBER.test(last) || ISSUE_NUMBER.test(last);
	return parts.length > 1 && !labelled ? last : null;
}

/** OJS's `dc:source` packs journal name, volume/issue, and page range into one semicolon-separated
 * string, e.g. "SAGVNTVM. Papeles...; Vol. 43 (2011); 177-192". A journal's ISSN sometimes arrives
 * as its own separate `dc:source` value instead - `isIssn` lets the caller skip those. */
export function parseDcSourceCitation(text: string | null | undefined): ParsedCitation | null {
	const cleaned = cleanText(text);
	if (!cleaned || isIssn(cleaned)) return null;

	const parts = cleaned
		.split(';')
		.map((p) => p.trim())
		.filter(Boolean);
	const [seriesName = null, ...rest] = parts;
	const pages = pagesOf(rest);
	const unread = pages === null ? unreadOf(rest) : null;
	const middle = pages === null && unread === null ? rest : rest.slice(0, -1);
	return { seriesName, ...volumeAndIssue(middle.join('; ')), pages, unread };
}

/** OAI-PMH `dc:creator` values are already "Surname, Given name" - Dédalo's own People convention. */
export function splitAuthorName(raw: string): { surname: string; givenName: string | null } {
	const cleaned = cleanText(raw) ?? raw.trim();
	const commaIdx = cleaned.indexOf(',');
	if (commaIdx === -1) return { surname: cleaned, givenName: null };
	return {
		surname: cleaned.slice(0, commaIdx).trim(),
		givenName: cleaned.slice(commaIdx + 1).trim() || null,
	};
}
