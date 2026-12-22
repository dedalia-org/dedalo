/**
 * emit — THE STRUCTURED LOGGER (Q1.5 / P3-3; engineering/CONVENTIONS.md §1).
 *
 *   emit({ severity, subsystem, event, fields?, error? })
 *
 * renders ONE line — `[<subsystem>] <event> k=v k=v … [req <id>]`, or one JSON object when
 * the operator chose `DEDALO_LOG_FORMAT=json` — and hands it to the current sink
 * (sink.ts). Every name obeys `[a-z0-9_:.-]+`; every field value is escaped, capped and,
 * when it is a URL, reduced to its origin (sanitize.ts) — so no value a caller controls
 * can split the line, forge a second one, or repaint the operator's terminal. In the text
 * form the `error` rides beside the line, for its stack (its MESSAGE is never folded into
 * the line); in the JSON form it is a field of the record (name, code, stack), escaped.
 *
 * Counters (`/api/v1/counters`): `log_events_total`, `log_<severity>_total` and
 * `log_event_<event>`. An EVENT is a fixed label (an error code, `degraded`, `request.slow`
 * — never an id or a tipo: those are FIELDS), and eventCounter ENFORCES it: an event
 * that is no label counts under `log_event_unlabelled`, so the counter set stays closed. The subsystem is NOT in a counter name: logError's subsystem can carry the
 * caller's (grammar-checked) action, and a counter per action an anonymous caller
 * invents would grow without bound.
 *
 * Producers: errors/log.ts `logError`, api/access_log.ts `logApiAccess`, errors/swallow.ts
 * `reportDegraded`. The remaining `console.*` sites are burned down onto it subsystem by
 * subsystem (Q1.6; console_ratchet freezes them, shrink-only).
 */

import { readEnv } from '../../config/env.ts';
import { incrementCounter } from '../api/counter_store.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { ABSOLUTE_URL, capValue, fieldValue, logName, originOf } from './sanitize.ts';
import { type LogEvent, type LogFieldValue, type LogFormat, writeRecord } from './sink.ts';

export type { LogEvent } from './sink.ts';

/** The `k=v …` tail of a line, every key and value sanitized. */
export function renderFields(fields: Readonly<Record<string, LogFieldValue>> | undefined): string {
	if (fields === undefined) return '';
	return Object.entries(fields)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => ` ${logName(key)}=${fieldValue(value)}`)
		.join('');
}

/** The event's one line: `[<subsystem>] <event> k=v …`. Never contains a line break. */
export function renderLine(event: LogEvent): string {
	const request = event.requestId === undefined ? '' : ` [req ${fieldValue(event.requestId)}]`;
	return `[${logName(event.subsystem)}] ${logName(event.event)}${renderFields(event.fields)}${request}`;
}

/** A field in a JSON line: numbers, booleans and null stay typed; text is capped (URL → origin). */
function jsonValue(value: LogFieldValue): string | number | boolean | null {
	if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
	return jsonText(String(value));
}

function jsonText(text: string): string {
	return capValue(ABSOLUTE_URL.test(text) ? originOf(text) : text);
}

/** The keys every JSON line carries itself — a field of that name is renamed, never let overwrite one. */
const JSON_RESERVED: ReadonlySet<string> = new Set([
	'ts',
	'severity',
	'subsystem',
	'event',
	'request_id',
	'error',
]);

function jsonKey(key: string): string {
	const name = logName(key);
	return JSON_RESERVED.has(name) ? `field_${name}` : name;
}

/**
 * JSON escapes C0 controls itself; these it leaves raw, and a terminal or a log viewer acts
 * on them — DEL, the C1 block (8-bit CSI U+009B repaints a terminal) and U+2028 / U+2029
 * (some viewers break a line on them).
 */
const JSON_RAW_CONTROLS = /[\u007f-\u009f\u2028\u2029]/g;

function escapeJsonControl(character: string): string {
	return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

/** The stack budget of one JSON error link: far under journald's LineMax, cut with its marker. */
export const JSON_STACK_MAX = 8192;

/** How many `cause` links a JSON error record follows (the converter's chain is shallow). */
export const JSON_CAUSE_DEPTH = 4;

/** One link of a JSON error record. */
interface JsonErrorLink {
	name: string;
	code?: string;
	stack: string;
}

/**
 * Any thrown value as text, without calling its own toString (a null-prototype object has
 * none, a hostile one throws): a string as is, anything else through Bun.inspect.
 */
function safeText(value: unknown): string {
	return typeof value === 'string' ? value : Bun.inspect(value);
}

function jsonLink(error: unknown): JsonErrorLink {
	if (!(error instanceof Error))
		return { name: 'non_error', stack: capValue(safeText(error), JSON_STACK_MAX) };
	const code = (error as { code?: unknown }).code;
	return {
		name: error.name,
		...(typeof code === 'string' ? { code } : {}),
		stack: capValue(error.stack ?? `${error.name}: ${error.message}`, JSON_STACK_MAX),
	};
}

/**
 * The error INSIDE a JSON record — never a second console argument: its name, code and
 * bounded stack, then its `cause` chain (bounded the same way, JSON_CAUSE_DEPTH links), so
 * the original failure behind a wrapping DedaloError is not lost.
 */
function jsonError(error: unknown): JsonErrorRecord | undefined {
	if (error === undefined) return undefined;
	const causes = causeLinks(error);
	return { ...jsonLink(error), ...(causes.length === 0 ? {} : { causes }) };
}

/** The `cause` chain below an error, JSON_CAUSE_DEPTH links at most. */
function causeLinks(error: unknown): JsonErrorLink[] {
	const causes: JsonErrorLink[] = [];
	let cause = error instanceof Error ? error.cause : undefined;
	while (cause !== undefined && causes.length < JSON_CAUSE_DEPTH) {
		causes.push(jsonLink(cause));
		cause = cause instanceof Error ? cause.cause : undefined;
	}
	return causes;
}

/**
 * The same event as ONE JSON object — a JSON-lines record, its error inside it. Every
 * control character is escaped, so the line stays single; text is capped and URLs reduced
 * to their origin as in the text form.
 */
export function renderJson(event: LogEvent, at: Date = new Date()): string {
	const base = jsonBase(event, at);
	for (const error of errorShrinks(jsonError(event.error))) {
		const line = jsonLine({ ...base, error });
		if (Buffer.byteLength(line) <= JSON_RECORD_MAX_BYTES) return line;
	}
	// Even the bare error does not fit: the fields are what is too large — keep the fixed keys.
	const { ts, severity, subsystem, event: name, request_id } = base;
	const error = jsonError(event.error);
	const bare = error === undefined ? undefined : { name: error.name, code: error.code };
	return jsonLine({
		ts,
		severity,
		subsystem,
		event: name,
		request_id,
		error: bare,
		truncated: true,
	});
}

/**
 * One JSON record's byte budget, measured AFTER escaping: journald splits a line over its
 * LineMax (48 KiB by default), so one event stays one record far under it.
 */
export const JSON_RECORD_MAX_BYTES = 32 * 1024;

/** The stack budget of a record that did not fit whole (its causes already dropped). */
const JSON_STACK_SHRUNK = 2048;

type JsonErrorRecord = JsonErrorLink & { causes?: JsonErrorLink[]; truncated?: true };

/** The error, then ever smaller spellings of it: no causes, a short stack, name and code. */
function errorShrinks(error: JsonErrorRecord | undefined): (JsonErrorRecord | undefined)[] {
	if (error === undefined) return [undefined];
	const { causes: _causes, ...link } = error;
	const shortStack = capValue(link.stack, JSON_STACK_SHRUNK);
	return [
		error,
		{ ...link, truncated: true },
		{ ...link, stack: shortStack, truncated: true },
		{ name: link.name, code: link.code, stack: '', truncated: true },
	];
}

function jsonBase(event: LogEvent, at: Date): Record<string, unknown> {
	const fields = Object.fromEntries(
		Object.entries(event.fields ?? {})
			.filter(([, value]) => value !== undefined)
			.map(([key, value]) => [jsonKey(key), jsonValue(value)]),
	);
	return {
		ts: at.toISOString(),
		severity: event.severity,
		subsystem: logName(event.subsystem),
		event: logName(event.event),
		request_id: event.requestId === undefined ? undefined : jsonText(event.requestId),
		...fields,
	};
}

function jsonLine(record: Record<string, unknown>): string {
	return JSON.stringify(record).replace(JSON_RAW_CONTROLS, escapeJsonControl);
}

/**
 * What an event's own counter may be called: a fixed LABEL (an error code, `degraded`,
 * `request.slow`) — letters and `_ : . -`, no digit, at most 64 characters. Anything else
 * (an id or a tipo folded into the name) counts under `log_event_unlabelled`, so a caller
 * can never mint counters without bound; the line still carries the normalized name.
 */
const EVENT_LABEL = /^[a-z][a-z_:.-]{0,63}$/;

export function eventCounter(event: string): string {
	const name = logName(event);
	return EVENT_LABEL.test(name)
		? `log_event_${name.replace(/[^a-z_]/g, '_')}`
		: 'log_event_unlabelled';
}

export type { LogFormat } from './sink.ts';

/** One event in a format: the text line or the JSON record. */
export function renderEvent(event: LogEvent, format: LogFormat): string {
	return format === 'json' ? renderJson(event) : renderLine(event);
}

/**
 * The operator's line format (DEDALO_LOG_FORMAT, src/config/catalog/ops.ts). Read ONCE, when
 * the logger loads — every engine process loads it at start, so a value outside the
 * catalog's choices stops the process there, naming the key, never inside a log call.
 */
function readLogFormat(): LogFormat {
	const raw = readEnv('DEDALO_LOG_FORMAT');
	if (raw === undefined || raw.trim() === '') return 'text';
	const value = raw.trim().toLowerCase();
	if (value === 'text' || value === 'json') return value;
	throw new DedaloError('internal.invariant', {
		message: `Invalid DEDALO_LOG_FORMAT=${JSON.stringify(raw)}: expected 'text' or 'json'`,
	});
}

export const CONFIGURED_LOG_FORMAT: LogFormat = readLogFormat();

/** Log one structured event: counted, rendered as one sanitized line, handed to the sink. */
export function emit(event: LogEvent, format: LogFormat = CONFIGURED_LOG_FORMAT): void {
	incrementCounter('log_events_total');
	incrementCounter(`log_${event.severity}_total`);
	incrementCounter(eventCounter(event.event));
	// JSON carries its error INSIDE the record; text hands it to the console beside the line.
	writeRecord({
		kind: 'event',
		severity: event.severity,
		line: renderEvent(event, format),
		...(format === 'json' ? {} : { error: event.error }),
		event,
		format,
	});
}
