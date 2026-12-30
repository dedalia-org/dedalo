/**
 * THE ONE SPAWNER OF THE HOST STEPS (terminal installer phase 4, 2026-10-12) —
 * every command a host step runs goes through a CommandRunner, and nothing
 * under host/ spawns otherwise (model: publication/host_agent/src/exec.ts).
 *
 *  - ABSOLUTE BINARIES ONLY: argv[0] comes from the OS row's closed binary
 *    table (os_support.ts) or a path this install placed; the runner refuses a
 *    relative argv[0] — nothing is ever looked up on PATH.
 *  - A FIXED ENVIRONMENT: PATH, LANG, LC_ALL and HOME only (plus what the
 *    command names explicitly, e.g. DEBIAN_FRONTEND). The operator's
 *    environment — every DEDALO_INSTALL_* secret included — never reaches a
 *    child.
 *  - SECRETS ON STDIN, NEVER ARGV (a command's argv is printed on the Review and
 *    logged; stdin is not).
 *  - BOUNDED (RCY-201, RCY-204): a timeout per command (SIGKILL of the child's
 *    group), and the READS bounded too, not only the child: once the child has
 *    exited (by itself or killed at the timeout) its group is killed and its
 *    pipes get PIPE_DRAIN_GRACE_MS to drain, then the runner closes them and
 *    returns — a grandchild that left the group (setsid) and kept stdout open
 *    cannot hold root's run past timeout + grace. Output kept per stream is
 *    capped (OUTPUT_CAP_BYTES), and so is the line a listener is handed
 *    (LINE_CAP_CHARS: a longer one arrives cut, marked LINE_TRUNCATED_MARK, the
 *    rest of it dropped) — a newline-free stream never grows a buffer. Every
 *    child is registered in the run's child set so ctrl+c stops apt, dnf and
 *    certbot too (the executor kills the set on SIGINT/SIGTERM).
 *  - REDACTED: every supplied secret is masked in what comes back.
 *  - NO CONTROLLING TERMINAL (RCX-088): every child starts in a NEW SESSION
 *    (`detached`: Bun calls setsid() in the child), so a child — above all one
 *    the service user's tree supplies (`install.ts --status`, boot_status,
 *    `bun install`) — and every grandchild it forks cannot open root's
 *    /dev/tty: no read of the secret prompts, no escape sequences past
 *    sanitizeLine, no TIOCSTI into root's shell. The child leads its own
 *    process group, and that GROUP is killed when the command ends (exit or
 *    timeout), so a grandchild that closed its stdio does not outlive its step.
 *    (A grandchild that calls setsid itself leaves the group: it is the service
 *    user's own process, holding nothing of root's — its pipes are closed at the
 *    drain grace, so it does not hold the step either.) The ctrl+c path is the
 *    executor's explicit kill of the child set — a new session gets no
 *    terminal SIGINT.
 *
 * THE RECORDING RUNNER (gates, the scratch drill): answers each argv from a
 * response table — first matching prefix wins; a response may require an
 * earlier command in the log (`after`), which is how a scratch run's verify
 * sees the effect of its own run (`getent passwd ded_x` fails until `useradd`
 * ran) — and appends every request to a log. Armed in a subprocess by
 * DEDALO_INSTALL_HOST_ROOT (host/scratch.ts), injected directly in-process.
 */

import { createHash } from 'node:crypto';
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { Subprocess } from 'bun';
import { redactSecrets } from '../run_files_core.ts';
import { hostRefuse } from './refuse.ts';

export interface RunRequest {
	/** argv[0] absolute; a `runuser -u <user> --` prefix is already in it (host/execute.ts). */
	readonly argv: readonly string[];
	/** Text written to stdin (secrets travel only here). */
	readonly stdin?: string;
	/** A file this process holds open, as the child's stdin (project_files.ts); never with `stdin`. */
	readonly stdinFd?: number;
	/**
	 * The stdin AS THE REVIEW SHOWED IT (execute.ts stdinShown: a text verbatim, secrets
	 * by key) — never a secret value. Not fed to the child: the recording runner logs it,
	 * so a gate compares a run with its Review on (argv, stdin) — RCZ-284/302.
	 */
	readonly stdinShown?: string;
	readonly cwd?: string;
	/** Extra environment entries (never a secret). */
	readonly env?: Readonly<Record<string, string>>;
	readonly timeoutMs?: number;
	/** Called with each stdout line as it arrives (the engine child's event stream). */
	readonly onStdoutLine?: (line: string) => void;
	/** Called with each stderr line as it arrives (a BuildKit build's progress). */
	readonly onStderrLine?: (line: string) => void;
}

export interface RunResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

export interface CommandRunner {
	run(request: RunRequest): Promise<RunResult>;
}

/** The environment every child gets (and nothing else from this process). */
export const FIXED_CHILD_ENV: Readonly<Record<string, string>> = Object.freeze({
	PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
	LANG: 'C.UTF-8',
	LC_ALL: 'C.UTF-8',
	HOME: '/root',
});

/** Per-stream cap: an `nginx -T` of a busy host fits; a runaway child does not. */
export const OUTPUT_CAP_BYTES = 4 * 1024 * 1024;

/** The default bound of one command (a package transaction can be long). */
export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

/** argv[0] must be absolute: the runner never searches PATH. */
function assertAbsolute(argv: readonly string[]): void {
	if (!isAbsolute(argv[0] ?? '')) {
		hostRefuse(
			'install.step_failed',
			`host command '${argv[0] ?? ''}' is not an absolute path — the installer never searches PATH`,
		);
	}
}

/**
 * After the child exited (or was killed at its timeout), how long its pipes may
 * still drain before the runner closes them (RCY-201). Output already written is
 * read at once; only a writer OUTSIDE the killed group (a setsid grandchild) can
 * keep a pipe open past this — and it is not waited for.
 */
export const PIPE_DRAIN_GRACE_MS = 2_000;

/** The longest line a listener is handed (RCY-204): a JSONL event of the engine fits. */
export const LINE_CAP_CHARS = 64 * 1024;

/** Ends a line cut at LINE_CAP_CHARS (the rest of that line is dropped, never buffered). */
export const LINE_TRUNCATED_MARK = ' [... line cut by the installer: longer than 64 KiB]';

/** Appended to stderr when the runner closed a pipe that a process outside the step held open. */
export const STREAM_HELD_NOTE =
	"[the installer closed this command's output: a process outside the step's process group still held it open after the command ended]";

type LineListener = (line: string) => void;

/** The line state of one stream: the open line (never past the cap) and whether it was cut. */
interface OpenLine {
	text: string;
	cut: boolean;
}

/** Add `segment` (no newline in it) to the open line; past the cap: hand it over cut, drop the rest. */
function appendSegment(line: OpenLine, segment: string, onLine: LineListener): void {
	if (line.cut) return;
	const room = LINE_CAP_CHARS - line.text.length;
	if (segment.length <= room) {
		line.text += segment;
		return;
	}
	onLine(`${line.text}${segment.slice(0, room)}${LINE_TRUNCATED_MARK}`);
	line.text = '';
	line.cut = true;
}

/** A newline closed the open line: hand it over (unless it already went, cut). */
function closeLine(line: OpenLine, onLine: LineListener): void {
	if (!line.cut) onLine(line.text);
	line.text = '';
	line.cut = false;
}

/**
 * Splits arriving text into complete lines for a listener. Only the ARRIVING
 * piece is split (never the open line again: linear, not quadratic), and the
 * open line never exceeds LINE_CAP_CHARS (RCY-204).
 */
function lineSplitter(onLine: LineListener | undefined): {
	push(piece: string): void;
	end(): void;
} {
	if (onLine === undefined) return { push: () => undefined, end: () => undefined };
	const line: OpenLine = { text: '', cut: false };
	return {
		push: (piece) => {
			const segments = piece.split('\n');
			const last = segments.length - 1;
			for (let i = 0; i < last; i++) {
				appendSegment(line, segments[i] as string, onLine);
				closeLine(line, onLine);
			}
			appendSegment(line, segments[last] as string, onLine);
		},
		end: () => {
			if (!line.cut && line.text !== '') onLine(line.text);
		},
	};
}

/** One stream as read: its capped text, and whether the runner had to close it (RCY-201). */
interface StreamRead {
	text: string;
	held: boolean;
}

/** Every chunk of `reader` to `onChunk`, until the end of the stream. */
async function drain(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	onChunk: (chunk: Uint8Array) => void,
): Promise<void> {
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return;
		onChunk(value);
	}
}

/**
 * A stream read to text, capped; each complete line handed to `onLine`. Ends at
 * the stream's end or at `closeAt`, whichever comes first — then the reader is
 * cancelled (the pipe closed) and what was read is kept.
 */
async function readCapped(
	stream: ReadableStream<Uint8Array>,
	closeAt: Promise<void>,
	onLine?: LineListener,
): Promise<StreamRead> {
	const decoder = new TextDecoder();
	const lines = lineSplitter(onLine);
	const reader = stream.getReader();
	let text = '';
	let ended = false;
	const reading = drain(reader, (chunk) => {
		const piece = decoder.decode(chunk, { stream: true });
		if (text.length < OUTPUT_CAP_BYTES) text += piece.slice(0, OUTPUT_CAP_BYTES - text.length);
		lines.push(piece);
	}).then(() => {
		ended = true;
	});
	await Promise.race([reading, closeAt]);
	// Decided BEFORE the cancel: a cancelled read also ends `reading`.
	const held = !ended;
	if (held) await reader.cancel().catch(() => undefined);
	lines.end();
	return { text, held };
}

/** The child's environment: the fixed one plus the command's own entries. */
function childEnv(request: RunRequest): Record<string, string> {
	return { ...FIXED_CHILD_ENV, ...(request.env ?? {}) };
}

/**
 * SIGKILL the child's whole process group (the child leads it: `detached`).
 * After the child exited, its id stays reserved as a group id while any member
 * lives; an empty group answers ESRCH, which is the normal case.
 */
export function killProcessGroup(pid: number): void {
	try {
		process.kill(-pid, 'SIGKILL');
	} catch {
		// ESRCH: nothing left in the group
	}
}

/** Write stdin (if any) and close it. */
function feedStdin(child: Subprocess, text: string | undefined): void {
	// A file is the child's own stdin already.
	if (typeof child.stdin !== 'object' || child.stdin === null) return;
	if (text !== undefined) child.stdin.write(text);
	child.stdin.end();
}

/** The command's timeout: SIGKILL the group and the child; `fired()` says whether it did. */
function armTimeout(child: Subprocess, timeoutMs: number): { fired(): boolean; clear(): void } {
	let fired = false;
	const timer = setTimeout(() => {
		fired = true;
		killProcessGroup(child.pid);
		child.kill('SIGKILL');
	}, timeoutMs);
	return { fired: () => fired, clear: () => clearTimeout(timer) };
}

/**
 * When the pipes are closed whatever holds them (RCY-201): the child exited (by
 * itself or at its timeout) → its group is killed at once (every in-group
 * writer gone, so their pipe ends close) → PIPE_DRAIN_GRACE_MS for the output
 * already written to be read. `clear()` (the run is over) drops the grace timer,
 * so no finished command keeps the process alive.
 */
function drainDeadline(child: Subprocess): { at: Promise<void>; clear(): void } {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let cleared = false;
	const at = child.exited.then(() => {
		killProcessGroup(child.pid);
		return new Promise<void>((resolve) => {
			if (!cleared) timer = setTimeout(resolve, PIPE_DRAIN_GRACE_MS);
		});
	});
	return {
		at,
		clear: () => {
			cleared = true;
			clearTimeout(timer);
		},
	};
}

/** stderr as returned: a note appended when a pipe had to be closed (the operator sees why). */
function stderrWithNote(stdout: StreamRead, stderr: StreamRead): string {
	if (!stdout.held && !stderr.held) return stderr.text;
	return `${stderr.text}${stderr.text === '' || stderr.text.endsWith('\n') ? '' : '\n'}${STREAM_HELD_NOTE}\n`;
}

/**
 * The umask of a ROOT installer process and every child it starts (RDA-079). What root
 * makes without a mode of its own — the release archive, the parent directories of the
 * runtime — must be readable by the service user, whatever umask the administrator's login
 * carries: under 027 or 077 the service user could not read `release.tar` and the install
 * could not finish. The secrets carry explicit modes and never rely on it.
 */
const ROOT_UMASK = 0o022;

/**
 * THE REAL RUNNER: Bun.spawn, async (the front end stays responsive to
 * ctrl+c), every child in `children` while it lives. As root it pins the process
 * umask first (ROOT_UMASK), inherited by every child; `uid` is its gate's seam.
 */
export function systemRunner(options: {
	children: Set<Subprocess>;
	redactions: () => readonly string[];
	uid?: number;
}): CommandRunner {
	if ((options.uid ?? process.getuid?.()) === 0) process.umask(ROOT_UMASK);
	return {
		run: async (request) => {
			assertAbsolute(request.argv);
			const child = Bun.spawn([...request.argv], {
				cwd: request.cwd ?? '/',
				env: childEnv(request),
				stdin: request.stdinFd ?? 'pipe',
				stdout: 'pipe',
				stderr: 'pipe',
				// setsid(): no controlling terminal, own process group (RCX-088).
				detached: true,
			});
			options.children.add(child);
			feedStdin(child, request.stdin);
			const timeout = armTimeout(child, request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
			const deadline = drainDeadline(child);
			try {
				const [stdout, stderr, exitCode] = await Promise.all([
					readCapped(child.stdout, deadline.at, request.onStdoutLine),
					readCapped(child.stderr, deadline.at, request.onStderrLine),
					child.exited,
				]);
				const secrets = options.redactions();
				return {
					exitCode,
					stdout: redactSecrets(stdout.text, secrets),
					stderr: redactSecrets(stderrWithNote(stdout, stderr), secrets),
					timedOut: timeout.fired(),
				};
			} finally {
				timeout.clear();
				deadline.clear();
				// No grandchild outlives its step (RCX-088).
				killProcessGroup(child.pid);
				options.children.delete(child);
			}
		},
	};
}

/** One bounded root command run SYNCHRONOUSLY (a verb whose seams are synchronous). */
export interface BoundedSyncResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

/**
 * THE SYNCHRONOUS DOOR (RCY-186): the same law as systemRunner for a caller that
 * cannot await (the --refresh-units verb). The child starts in a NEW SESSION
 * (`detached`: no controlling terminal, its own process group), and when
 * Bun.spawnSync returns — exited, or SIGKILLed at `timeoutMs` — the whole GROUP
 * is killed: a grandchild (a script's `cat`) never runs on orphaned as root, which
 * a SIGKILL of the child alone would leave. Bun.spawnSync itself returns at the
 * timeout even when a grandchild still holds a pipe (measured, Bun 1.4.5). The
 * environment is FIXED_CHILD_ENV. Throws when the binary cannot be started (the
 * caller names it).
 */
export function runBoundedSync(
	argv: readonly string[],
	options: { timeoutMs: number; output: 'pipe' | 'inherit' },
): BoundedSyncResult {
	const run = Bun.spawnSync([...argv], {
		cwd: '/',
		env: { ...FIXED_CHILD_ENV },
		stdin: 'ignore',
		stdout: options.output,
		stderr: options.output,
		timeout: options.timeoutMs,
		killSignal: 'SIGKILL',
		detached: true,
	});
	killProcessGroup(run.pid);
	return {
		exitCode: run.exitCode ?? 1,
		stdout: run.stdout?.toString() ?? '',
		stderr: run.stderr?.toString() ?? '',
		timedOut: run.exitedDueToTimeout === true,
	};
}

// ── the recording runner ─────────────────────────────────────────────────────

/** One canned answer of the recording runner. */
export interface RecordedResponse {
	/** The joined argv must START with this. */
	match: string;
	/** Applies only once a logged command started with this (the effect of an earlier run). */
	after?: string;
	/** Applies only while NO logged command started with this (the effect is undone). */
	until?: string;
	/**
	 * Applies only once a logged command EQUALED this — for a command whose argv
	 * is a prefix of a probe's (psql's CREATE on stdin vs its `-c SELECT` probes),
	 * which `after` cannot tell apart.
	 */
	afterExact?: string;
	/**
	 * Applies only while this HOST path exists (scratch root) — a command whose
	 * real counterpart reads a file (a2ensite refuses a site that is not written).
	 */
	whenPath?: string;
	/** Applies only once `match` itself was logged at least this many times before (a retried probe). */
	afterCount?: number;
	exit?: number;
	stdout?: string;
	stderr?: string;
	/** The command was killed at its timeout (a registry that never answers — C3i-F2). */
	timedOut?: boolean;
	/**
	 * Host paths the command "creates" (scratch root only): a path ending in `/`
	 * becomes a directory, any other an empty file — how a scratch run's verify
	 * sees a real command's effect on the filesystem (`tar -x` → package.json).
	 * `mode`: the file's mode as the real command leaves it (a generated key's
	 * 0600 — what a verify checks); absent = the process umask's.
	 */
	creates?: (string | { path: string; content: string; mode?: number })[];
}

/**
 * One logged request. The FED stdin is never kept (it may carry secrets): only whether
 * there was one, and what the Review showed of it (`stdinShown` — a text stdin verbatim,
 * secrets by key; null for a request built outside the Review's commands).
 */
export interface RecordedRequest {
	argv: string[];
	cwd: string | null;
	env: Record<string, string>;
	stdin: boolean;
	stdinShown: string | null;
	/**
	 * sha256 of a TEXT stdin actually FED (null: none, or a secrets stdin — never hashed)
	 * — never the bytes. With `stdinShown` a gate proves a text stdin ran as the Review
	 * showed it, not only that both came from one command (RCZ-302).
	 */
	stdinSha256: string | null;
}

/** The joined form a response's `match` / `after` / `until` is compared with. */
export function joinedArgv(argv: readonly string[]): string {
	return argv.join(' ');
}

/** Did a logged command start with `prefix` (absent prefix: the condition is void → `absent`)? */
function logged(log: readonly string[], prefix: string | undefined, absent: boolean): boolean {
	return prefix === undefined ? absent : log.some((line) => line.startsWith(prefix));
}

/** The log conditions of a response: after / until / afterExact. */
function logAllows(response: RecordedResponse, log: readonly string[]): boolean {
	const exact = response.afterExact;
	return (
		logged(log, response.after, true) &&
		!logged(log, response.until, false) &&
		(exact === undefined || log.includes(exact))
	);
}

/** The scratch conditions of a response: whenPath (the root's paths) and afterCount (retries). */
function stateAllows(
	response: RecordedResponse,
	log: readonly string[],
	pathExists: (path: string) => boolean,
): boolean {
	const count = response.afterCount ?? 0;
	return (
		(response.whenPath === undefined || pathExists(response.whenPath)) &&
		log.filter((line) => line.startsWith(response.match)).length >= count
	);
}

/** Does `response` apply to `joined`, given the log so far (and the scratch root's paths)? */
function applies(
	response: RecordedResponse,
	joined: string,
	log: readonly string[],
	pathExists: (path: string) => boolean,
): boolean {
	return (
		joined.startsWith(response.match) &&
		logAllows(response, log) &&
		stateAllows(response, log, pathExists)
	);
}

/** A request as the log keeps it (the fed stdin only as a yes/no; the Review's form of it). */
function logEntry(request: RunRequest): RecordedRequest {
	return {
		argv: [...request.argv],
		cwd: request.cwd ?? null,
		env: { ...(request.env ?? {}) },
		stdin: request.stdin !== undefined || request.stdinFd !== undefined,
		stdinShown: request.stdinShown ?? null,
		stdinSha256: textStdinSha256(request),
	};
}

/**
 * sha256 of a stdin the Review showed VERBATIM (a JSON-quoted text) — null otherwise. A
 * secrets stdin is never hashed: a hash of a low-entropy password is a dictionary away
 * from the password, and the Review shows it by key only, so there is nothing to compare.
 */
function textStdinSha256(request: RunRequest): string | null {
	if (request.stdin === undefined || !request.stdinShown?.startsWith('"')) return null;
	return createHash('sha256').update(request.stdin).digest('hex');
}

/** Hand a canned output to a line listener, line by line. */
function replayLines(listener: ((line: string) => void) | undefined, text: string): void {
	if (listener === undefined) return;
	for (const line of text.split('\n')) if (line !== '') listener(line);
}

/** The canned answer as a run result (default: exit 0, no output). */
function resultOf(response: RecordedResponse | undefined): RunResult {
	return {
		exitCode: response?.exit ?? 0,
		stdout: response?.stdout ?? '',
		stderr: response?.stderr ?? '',
		timedOut: response?.timedOut ?? false,
	};
}

/**
 * A runner that executes nothing: each request is logged, and answered from
 * `responses` (default: exit 0, no output). `onLog` sees every logged request.
 */
export function recordingRunner(options: {
	responses: () => readonly RecordedResponse[];
	onLog?: (entry: RecordedRequest) => void;
	/** Applies a matched response's `creates` (the scratch runner's root). */
	onCreates?: (paths: NonNullable<RecordedResponse['creates']>) => void;
	/** Answers a response's `whenPath` (absent: no path exists). */
	pathExists?: (path: string) => boolean;
}): CommandRunner & { log: RecordedRequest[] } {
	const log: RecordedRequest[] = [];
	return {
		log,
		run: async (request) => {
			assertAbsolute(request.argv);
			const joined = joinedArgv(request.argv);
			const seen = log.map((item) => joinedArgv(item.argv));
			const entry = logEntry(request);
			log.push(entry);
			options.onLog?.(entry);
			const exists = options.pathExists ?? (() => false);
			const response = options.responses().find((item) => applies(item, joined, seen, exists));
			if (response?.creates !== undefined) options.onCreates?.(response.creates);
			const result = resultOf(response);
			replayLines(request.onStdoutLine, result.stdout);
			replayLines(request.onStderrLine, result.stderr);
			return result;
		},
	};
}

/**
 * The scratch root's recording runner (a SUBPROCESS armed by
 * DEDALO_INSTALL_HOST_ROOT — host/scratch.ts): responses from
 * `<marker dir>/responses.json`, every request appended to `<marker dir>/argv.log`
 * (one JSON line each) — and every EARLIER run's log counts for `after`/`until`,
 * so a resumed process sees what the killed one did.
 */
/** One created path under a scratch root: a directory for `…/`, else a file (empty, or `content`). */
function createOne(
	root: string,
	item: string | { path: string; content: string; mode?: number },
): void {
	const path = typeof item === 'string' ? item : item.path;
	const real = join(root, path);
	if (path.endsWith('/')) {
		mkdirSync(real, { recursive: true });
		return;
	}
	mkdirSync(dirname(real), { recursive: true });
	writeFileSync(real, typeof item === 'string' ? '' : item.content);
	if (typeof item !== 'string' && item.mode !== undefined) chmodSync(real, item.mode);
}

/** A scratch root's `creates` (under the root only). */
function createUnder(root: string, items: NonNullable<RecordedResponse['creates']>): void {
	for (const item of items) createOne(root, item);
}

export function scratchRunner(markerDir: string): CommandRunner {
	const responsesPath = `${markerDir}/responses.json`;
	const logPath = `${markerDir}/argv.log`;
	const earlier = existsSync(logPath)
		? readFileSync(logPath, 'utf8')
				.split('\n')
				.filter((line) => line !== '')
				.map((line) => JSON.parse(line) as RecordedRequest)
		: [];
	const runner = recordingRunner({
		responses: () =>
			existsSync(responsesPath)
				? (JSON.parse(readFileSync(responsesPath, 'utf8')) as RecordedResponse[])
				: [],
		onLog: (entry) => appendFileSync(logPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 }),
		onCreates: (paths) => createUnder(dirname(markerDir), paths),
		pathExists: (path) => existsSync(join(dirname(markerDir), path)),
	});
	runner.log.push(...earlier);
	return runner;
}
