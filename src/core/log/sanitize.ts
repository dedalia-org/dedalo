import type { LogFieldValue } from './sink.ts';

/**
 * WHAT MAY REACH A LOG LINE (Q1.5 / P3-3).
 *
 * A log line is read by people and parsed by tools one LINE at a time, so a value that
 * carries a newline forges a second entry (`\n[auth] login ok user=root`) and a value
 * that carries an ANSI escape rewrites what an operator's terminal shows. Every value a
 * producer hands the logger passes through here:
 *
 *   - names (subsystem, event, field key) obey ONE grammar, `[a-z0-9_:.-]+`;
 *   - a field VALUE is escaped (every C0/C1 control character, DEL, U+2028/U+2029 and the
 *     backslash itself — so an escape in the output is unambiguous) and length-capped;
 *   - a value that is an absolute URL is reduced to its ORIGIN (`originOf`): a query
 *     string or a path can carry a token, a password or a record the log has no business
 *     holding;
 *   - a caller-chosen IDENTIFIER — an API action before authentication — is printed only
 *     when it IS one (`actionIdentifier`): anything else is described, never echoed.
 */

/** The grammar of a subsystem, an event and a field key. */
export const LOG_NAME = /^[a-z0-9_:.-]+$/;

/** The longest field value a line carries; past it the value is cut and marked. */
export const FIELD_VALUE_MAX = 256;

/** The longest action identifier printed as itself. */
const ACTION_MAX = 64;

/** An action identifier as the API registry spells one. */
const ACTION_IDENTIFIER = /^[A-Za-z0-9_]+$/;

/** Is this a valid subsystem / event / field-key name? */
export function isLogName(name: string): boolean {
	return LOG_NAME.test(name);
}

/** A name that breaks the grammar, made safe AND visibly wrong (`_` for every bad character). */
export function logName(name: string): string {
	if (isLogName(name)) return name;
	const safe = name.toLowerCase().replace(/[^a-z0-9_:.-]/g, '_');
	return safe === '' ? 'invalid_name' : safe;
}

/** Characters that end, split or repaint a line. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters ARE what this matches
const UNSAFE_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\\]/g;

const NAMED_ESCAPES: Readonly<Record<string, string>> = {
	'\n': '\\n',
	'\r': '\\r',
	'\t': '\\t',
	'\\': '\\\\',
};

function escapeCharacter(character: string): string {
	const named = NAMED_ESCAPES[character];
	if (named !== undefined) return named;
	const code = character.charCodeAt(0);
	return code > 0xff
		? `\\u${code.toString(16).padStart(4, '0')}`
		: `\\x${code.toString(16).padStart(2, '0')}`;
}

/** The text with every line-breaking / terminal-control character escaped: always ONE line. */
export function escapeControl(text: string): string {
	return text.replace(UNSAFE_CHARACTER, escapeCharacter);
}

/** At most FIELD_VALUE_MAX characters, the cut marked with how much was dropped. */
export function capValue(text: string, max = FIELD_VALUE_MAX): string {
	return text.length <= max ? text : `${text.slice(0, max)}…[+${text.length - max}]`;
}

/**
 * Scheme + host of a URL — the ONLY part of a target that may be logged or stored on an
 * error. Returns `'<unparseable>'` rather than echoing the input, so a malformed value can
 * never smuggle a query string into a log.
 */
export function originOf(url: string | URL): string {
	if (typeof url === 'string' && !URL.canParse(url)) return '<unparseable>';
	const parsed = typeof url === 'string' ? new URL(url) : url;
	return `${parsed.protocol}//${parsed.host}`;
}

/** An absolute URL with a network host (`https://…`, `postgres://…`) — logged as its origin only. */
export const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/** One field value as it is written: URL → origin, then capped, then escaped. */
export function fieldValue(value: LogFieldValue): string {
	if (value === null || value === undefined) return String(value);
	const text = String(value);
	const shown = ABSOLUTE_URL.test(text) ? originOf(text) : text;
	return escapeControl(capValue(shown));
}

/**
 * A caller-chosen action identifier, printed only when it IS an identifier (the API
 * registry's spelling, at most 64 characters). Anything else — a newline, an escape, a
 * sentence — is DESCRIBED by its length, never echoed: the action an unauthenticated
 * caller sends is the one value an attacker fully controls.
 */
export function actionIdentifier(value: unknown): string {
	if (typeof value === 'string' && value.length <= ACTION_MAX && ACTION_IDENTIFIER.test(value)) {
		return value;
	}
	const length = typeof value === 'string' ? `${value.length} chars` : typeof value;
	return `<not-an-identifier:${length}>`;
}
