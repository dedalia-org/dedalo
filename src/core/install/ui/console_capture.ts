/**
 * THE CONSOLE WHILE THE FULL-SCREEN UI IS UP (terminal installer phase 3,
 * 2026-10-12) — every log record (every console method an engine module can
 * print through, and every structured event) goes to a bounded ring of
 * SANITIZED lines (the Install screen's `l` log), never onto the alternate
 * screen. A log SINK (core/log/sink.ts) installed when the UI opens, so the
 * executor's own redaction (step_loop.ts redactConsole), installed after it,
 * wraps THIS capture: its lines are redacted before they reach the ring.
 */

import { causeChain, type LogRecord, setLogSink } from '../../log/sink.ts';
import { sanitizeLine } from '../display_text.ts';

/** The ring's size (the newest lines are kept). */
export const LOG_RING_SIZE = 500;

export interface LogRing {
	push(text: string): void;
	lines(): readonly string[];
}

export function logRing(size = LOG_RING_SIZE): LogRing {
	const kept: string[] = [];
	return {
		push: (text: string) => {
			for (const line of text.split('\n')) kept.push(sanitizeLine(line));
			if (kept.length > size) kept.splice(0, kept.length - size);
		},
		lines: () => kept,
	};
}

/** One console argument as text (an Error: its message — the stack is no use on a screen). */
function argText(arg: unknown): string {
	if (typeof arg === 'string') return arg;
	if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
	try {
		return JSON.stringify(arg) ?? String(arg);
	} catch {
		return String(arg);
	}
}

/** One log record as one ring entry: a console call's arguments, or an event's line (and its error). */
export function recordText(record: LogRecord): string {
	const parts =
		record.kind === 'console'
			? record.args
			: [record.line, record.error].filter((part) => part !== undefined);
	return parts.map(argText).join(' ');
}

/** The most error records kept for the exit notice (the newest are kept). */
export const KEPT_ERRORS = 20;

/** Is a record an error the operator may be sent to stderr for? */
function isErrorRecord(record: LogRecord): boolean {
	return record.kind === 'console' ? record.method === 'error' : record.severity === 'error';
}

/** One value whole: an Error's stack and those of its causes, anything else its text. */
function fullText(value: unknown): string {
	if (!(value instanceof Error)) return argText(value);
	return [value, ...causeChain(value)]
		.map((link) => (link instanceof Error ? (link.stack ?? argText(link)) : argText(link)))
		.join('\ncaused by: ');
}

/** An error record as stderr shows it: every line, the stack and the causes included. */
function errorLines(record: LogRecord): string[] {
	const parts = record.kind === 'console' ? record.args : [record.line, record.error];
	return parts
		.filter((part) => part !== undefined)
		.map(fullText)
		.join(' ')
		.split('\n');
}

/** What the capture hands back: the restorer, and the errors stderr is still owed. */
export interface ConsoleCapture {
	restore(): void;
	/** The error records' lines, once (a second call answers none). */
	takeErrors(): string[];
}

/**
 * Route every log record — console calls and structured events — into `ring` (a sink,
 * core/log/sink.ts). The ERROR records are also kept for the exit notice: a failed run's
 * sentence says "the full error is on stderr", and under the UI nothing reaches stderr
 * until the screen is restored (RDA-270; ui/app.ts prints them then).
 */
export function captureConsole(ring: LogRing): ConsoleCapture {
	const errors: string[][] = [];
	const restore = setLogSink(() => (record) => {
		ring.push(recordText(record));
		if (!isErrorRecord(record)) return;
		errors.push(errorLines(record));
		if (errors.length > KEPT_ERRORS) errors.shift();
	});
	return { restore, takeErrors: () => errors.splice(0).flat() };
}

/** No capture (a gate that keeps its own console). */
export const NO_CAPTURE: ConsoleCapture = { restore: () => undefined, takeErrors: () => [] };
