/**
 * WHERE LOG OUTPUT GOES — the ONE place the engine redirects its console (Q1.5).
 *
 * Four entry points used to monkey-patch `console.*` each in its own way: the MCP stdio
 * server (stdout is its protocol), the installer's step loop (every line redacted while
 * secrets are in memory), the install probe child (stdout is its one answer line) and
 * the installer UI (lines go to an on-screen ring, never onto the alternate screen).
 * Each patch was a private, uncomposed rewrite of a process-global object — the UI ring
 * and the redaction only stacked correctly because of the order two files happened to be
 * called in.
 *
 * Now there is one sink. A RECORD is either a structured event (`emit`, emit.ts) or a
 * legacy console call (the 890 `console.*` sites Q1.6 burns down): BOTH reach the current
 * sink, so redirecting output means `setLogSink(…)`, never `console.x = …`. Installing a
 * sink also bridges the console into it — that bridge is the only `console` assignment
 * in the engine — and the restorer it answers puts back exactly the previous sink (and
 * the console, when the last sink is released). Sinks compose: a sink receives the one it
 * replaced (`previous`), so redaction wraps the UI ring by construction.
 */

/** The console methods an engine module prints through. */
export const CONSOLE_METHODS = [
	'log',
	'info',
	'debug',
	'trace',
	'warn',
	'error',
	'table',
	'dir',
	'dirxml',
	'group',
	'groupCollapsed',
	'count',
	'timeLog',
	'timeEnd',
] as const;

/** The console methods that already write to STDERR (every other one writes to stdout). */
export const STDERR_CONSOLE_METHODS: ReadonlySet<ConsoleMethod> = new Set([
	'warn',
	'error',
	'trace',
]);
export type ConsoleMethod = (typeof CONSOLE_METHODS)[number];

/** A record's severity. */
export type LogSeverity = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** A value a field may carry. */
export type LogFieldValue = string | number | boolean | bigint | null | undefined;

/** One event, as a producer states it (emit.ts). */
export interface LogEvent {
	readonly severity: LogSeverity;
	/** The owning subsystem — a fixed label (`rag`, `api`, `install`). */
	readonly subsystem: string;
	/** What happened — a fixed label (`request.slow`, `degraded`, an error code). */
	readonly event: string;
	/** Coordinates and measures, in order: `k=v` pairs (keys obey the name grammar). */
	readonly fields?: Readonly<Record<string, LogFieldValue>>;
	/** The failure behind the event (logged beside the line: its stack survives). */
	readonly error?: unknown;
	/** The request this event belongs to — rendered as the line's ` [req <id>]` suffix. */
	readonly requestId?: string;
}

/** How an event is rendered: the text line, or a JSON-lines record (a documented machine contract). */
export type LogFormat = 'text' | 'json';

/** One structured event, already rendered: the line is sanitized and single. */
export interface EventRecord {
	readonly kind: 'event';
	readonly severity: LogSeverity;
	/** The rendered line (text or JSON, per the emit format) — never contains a line break. */
	readonly line: string;
	/** The error the event carries, for its stack (the sink decides whether to print it). */
	readonly error?: unknown;
	/**
	 * The event as emitted, BEFORE escaping and capping, with its format (emit always sets
	 * both): a sink that must change a value — the installer's secret redaction — changes it
	 * here and renders again, since an escaped or cut secret no longer matches its own text.
	 */
	readonly event?: LogEvent;
	readonly format?: LogFormat;
}

/** One legacy `console.<method>(…args)` call, as made. */
export interface ConsoleRecord {
	readonly kind: 'console';
	readonly method: ConsoleMethod;
	readonly args: readonly unknown[];
}

export type LogRecord = EventRecord | ConsoleRecord;

/** Where records go. */
export type LogSink = (record: LogRecord) => void;

type ConsoleFunction = (...args: unknown[]) => void;

/**
 * The console methods as they were when the bridge went in — written to while it is in
 * (the live ones ARE the bridge), and put back EXACTLY when it comes out (the same
 * function objects, so a test's spy, or another tool's wrapper, installed before survives).
 * Empty while no sink is installed. Process-global by nature, like `sinkStack`.
 */
const bridgedConsole = new Map<ConsoleMethod, ConsoleFunction>();
/** The console method a severity is written with. */
export function consoleMethodFor(severity: LogSeverity): ConsoleMethod {
	if (severity === 'debug') return 'debug';
	if (severity === 'info') return 'info';
	return severity === 'warn' ? 'warn' : 'error';
}

/**
 * The console a record is finally written to: the LIVE `console` while no sink bridges it
 * (so a test's spy on console.error still sees an emitted line), the methods saved when
 * the bridge went in while one does (the live one IS the bridge — writing to it would loop).
 */
function terminalConsole(method: ConsoleMethod): ConsoleFunction {
	const saved = bridgedConsole.get(method);
	const target = saved ?? (console[method] as ConsoleFunction);
	return (...args) => target.apply(console, args);
}

/**
 * Strip/escape C0/C1/DEL/ANSI/line-separator control characters from a text-mode
 * error argument so caller-controlled DedaloError.message cannot forge log lines
 * or terminal escape sequences (SEC7-019).
 */
function sanitizeErrorText(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally matches C0/C1/DEL/line-sep controls to escape them
	return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (ch) => {
		if (ch === '\n') return '\\n';
		if (ch === '\r') return '\\r';
		if (ch === '\t') return '\\t';
		return `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
	});
}

/** How many `cause` links a printed error follows (the converter's chain is shallow). */
export const CAUSE_DEPTH = 4;

/** One text link's budget: a cause may carry a whole statement or a response body. */
const TEXT_LINK_MAX = 8192;

/** The `cause` chain below an error, CAUSE_DEPTH links at most (both formats follow it). */
export function causeChain(error: unknown): unknown[] {
	const causes: unknown[] = [];
	let cause = error instanceof Error ? error.cause : undefined;
	while (cause !== undefined && causes.length < CAUSE_DEPTH) {
		causes.push(cause);
		cause = cause instanceof Error ? cause.cause : undefined;
	}
	return causes;
}

function linkText(error: unknown): string {
	if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
	return typeof error === 'string' ? error : Bun.inspect(error);
}

/** One link, bounded, with every control character escaped. */
function sanitizedLink(error: unknown): string {
	const text = linkText(error);
	const cut = text.length > TEXT_LINK_MAX ? `${text.slice(0, TEXT_LINK_MAX)}…` : text;
	return sanitizeErrorText(cut);
}

/**
 * The error and what caused it: a wrapping DedaloError says only its registry sentence, so
 * without the chain the line names no failure (G2 install-host#1-2).
 */
function formatErrorForConsole(error: unknown): string {
	return [error, ...causeChain(error)].map(sanitizedLink).join(' [cause] ');
}

/** Write a record to the console (an event: its line, then its sanitized error). */
export function writeToConsole(record: LogRecord, method?: ConsoleMethod): void {
	if (record.kind === 'console') {
		terminalConsole(method ?? record.method)(...record.args);
		return;
	}
	const write = terminalConsole(method ?? consoleMethodFor(record.severity));
	if (record.error === undefined) write(record.line);
	else write(record.line, formatErrorForConsole(record.error));
}

/** The sink when nothing redirected output: the console. */
export const consoleSink: LogSink = (record) => writeToConsole(record);

/**
 * The installed sinks, innermost first. PROCESS-GLOBAL BY NATURE: a process has one
 * stdout / stderr, and redirecting it is an entry point's decision (module_state_tripwire
 * allowlist) — never per request, no user, session or lang.
 */
const sinkStack: LogSink[] = [];

/** The sink records go to now. */
export function currentLogSink(): LogSink {
	return sinkStack.at(-1) ?? consoleSink;
}

/** Hand one record to the current sink. */
export function writeRecord(record: LogRecord): void {
	currentLogSink()(record);
}

function bridgeConsole(): void {
	for (const method of CONSOLE_METHODS) {
		bridgedConsole.set(method, console[method] as ConsoleFunction);
		console[method] = (...args: unknown[]) => writeRecord({ kind: 'console', method, args });
	}
}

function restoreConsole(): void {
	for (const [method, original] of bridgedConsole) {
		console[method] = original;
	}
	bridgedConsole.clear();
}

/**
 * Route every record — structured events AND console calls — into the sink `make`
 * builds from the one it replaces. Answers the restorer: it takes THIS sink out, and
 * puts the original console back once no sink is left. Restorers normally run in reverse
 * order of installation; one that runs early (a UI closed before the run it wraps) only
 * removes its own sink — a sink installed after it keeps forwarding to the one it wrapped,
 * so output is never dropped, and a restorer never throws from the `finally` it runs in.
 */
export function setLogSink(make: (previous: LogSink) => LogSink): () => void {
	const sink = make(currentLogSink());
	sinkStack.push(sink);
	if (sinkStack.length === 1) bridgeConsole();
	return () => {
		const at = sinkStack.lastIndexOf(sink);
		if (at === -1) return;
		sinkStack.splice(at, 1);
		if (sinkStack.length === 0) restoreConsole();
	};
}

/** Every record to STDERR — for a process whose stdout is a protocol or one answer line. */
export const stderrSink: LogSink = (record) =>
	writeToConsole(
		record,
		record.kind === 'console' && STDERR_CONSOLE_METHODS.has(record.method) ? undefined : 'error',
	);
