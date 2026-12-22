/**
 * THE CONSOLE WHILE THE FULL-SCREEN UI IS UP (terminal installer phase 3,
 * 2026-10-12) — every log record (every console method an engine module can
 * print through, and every structured event) goes to a bounded ring of
 * SANITIZED lines (the Install screen's `l` log), never onto the alternate
 * screen. A log SINK (core/log/sink.ts) installed when the UI opens, so the
 * executor's own redaction (step_loop.ts redactConsole), installed after it,
 * wraps THIS capture: its lines are redacted before they reach the ring.
 */

import { type LogRecord, setLogSink } from '../../log/sink.ts';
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

/**
 * Route every log record — console calls and structured events — into `ring` (a sink,
 * core/log/sink.ts); answers the function that puts the previous sink back.
 */
export function captureConsole(ring: LogRing): () => void {
	return setLogSink(() => (record) => ring.push(recordText(record)));
}
