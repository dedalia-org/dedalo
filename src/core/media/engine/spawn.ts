/**
 * SPAWN DISCIPLINE — the one place media binaries are executed.
 *
 * Every media transform shells out to an external binary (ImageMagick, ffmpeg,
 * pdftotext, …). PHP built shell strings and relied on escapeshellarg/cmd. This
 * rewrite uses `Bun.spawn` with ARGV ARRAYS and NO SHELL — arguments never
 * traverse a shell parser, so there is nothing to escape and injection is
 * structurally impossible (engineering/MEDIA_SPEC.md §5.3, categorically stronger than
 * PHP). No `sh -c`, no `.sh` files, no string interpolation of user values.
 *
 * `nice -n 19` is preserved (shared-host courtesy — the PHP server, the DB and
 * this process share the box). Outputs are written to a temp name and atomically
 * renamed by callers so a coexisting PHP reader never sees a partial derivative.
 *
 * INTEGRITY LAW (audit 2026-08 B2): a command that was killed — by the timeout
 * cap or by any signal — DID NOT SUCCEED. `SpawnResult.ok` is the single truth,
 * `assertSpawnOk` is the gate, and no caller may AND a timeout away to reach a
 * success path (gated in `test/unit/media_encode_integrity_native.test.ts`, and
 * widened to every media runner by invariant 7 of
 * `test/unit/media_writer_discipline_tripwire.test.ts`).
 *
 * TWO TIMEOUT POLICIES, because "long" and "hung" are different things.
 * A wall-clock budget is the right instrument for a BOUNDED command (a header
 * probe, a page count): it is expected to finish in milliseconds, so any minute
 * scale runtime is a wedge. It is the WRONG instrument for a TRANSCODE: this is
 * an oral-history archive whose masters are hour-long interviews, and how long a
 * two-pass x264 encode of one legitimately takes is a function of the source's
 * duration, the box and how many lanes are busy — no constant can separate "still
 * encoding" from "stuck". PHP capped nothing at all (it wrote a `.sh` and ran it
 * detached, class.Ffmpeg.php:786-793); making the 10-minute cap a HARD failure
 * without changing what it measures would have turned B2's silent corruption into
 * a guaranteed failure for exactly the content it was measured on.
 *
 * So a producer runs under `idleTimeoutMs`: the cap measures SILENCE, not work.
 * Every chunk on stdout or stderr re-arms it, and `engine/ffmpeg.ts` gives every
 * ffmpeg run its own `-progress pipe:1` liveness channel so a live encode is
 * never silent. An encode that emits nothing for ten minutes is wedged whatever
 * its source's duration; one that reports progress runs to completion.
 *
 * OUTPUT IS BOUNDED BY BYTES, AT THIS DOOR (RCY-019, owner ruling E2). A helper
 * that describes an UPLOADED file answers with a size the file chooses: ffprobe
 * writes a control-character metadata tag back as `\u0001` escapes, six bytes
 * out per byte in, and one ~300 MB upload made a 1.9 G-char answer that peaked
 * the one engine process at ~6 GB. So no stream is ever accumulated unbounded:
 *   - stdout in 'full' capture (the default — the caller PARSES it) is capped at
 *     `maxStdoutBytes` (default `config.media.childOutputMaxBytes`); the byte that
 *     crosses the cap KILLS the child and the run throws `media.too_large`, before
 *     anything is parsed. A truncated answer is never returned as if whole.
 *   - stdout in 'tail' capture (producers, whose stdout is the `-progress`
 *     liveness channel or noise) and stderr ALWAYS keep only the last
 *     `STREAM_TAIL_CHARS`: enough for `describeSpawnFailure`'s diagnosis, never
 *     the whole of an hours-long encode's chatter. Neither kills anything.
 * The cap is charged per chunk as bytes ARRIVE (before the chunk is appended),
 * so the held string never exceeds the cap plus one pipe chunk.
 */

import { existsSync, rmSync } from 'node:fs';
import { basename, delimiter } from 'node:path';
import { config } from '../../../config/config.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';

/** Result of a spawned command. */
export interface SpawnResult {
	/** Process exit code, or null when a SIGNAL killed the child (timeout included). */
	exitCode: number | null;
	/**
	 * The signal that killed the child — `SIGKILL` when a cap fired — or null on a
	 * normal exit. (Signal names are written in backticks here, never single-quoted
	 * after a word and an open paren: the shared env-key scanner in
	 * `test/helpers/env_key_scan.ts` deliberately over-collects any uppercase-snake
	 * literal in first-argument position — prose included — so a quoted signal name
	 * reads as an undocumented config key and reddens both config census gates.
	 * Kept out of that scanner's suppression list on purpose: the list is what
	 * stands between the scanner and a genuinely undocumented key.) A signal with no
	 * name (a Linux real-time signal) is its number — Bun 1.4.3 reports it so.
	 */
	signal: string | number | null;
	/**
	 * The ONE truth about whether the command did its job: exit 0, no signal, no
	 * timeout. Every runner that produces a FILE must branch on this — audit
	 * 2026-08 B2: the ffmpeg runners asked `exitCode !== 0 && !timedOut`, so the
	 * 10-minute cap became the excuse that SKIPPED the failure branch, and the
	 * partial, moov-less temp was renamed over the master derivative while the job
	 * reported 'done'. A timeout is the worst outcome a media command has, never a
	 * pass. Read-only probes may still degrade on their own terms (probe.ts returns
	 * 'unknown'), but they must not claim an output exists.
	 */
	ok: boolean;
	/** Captured stdout (utf-8). */
	stdout: string;
	/** Captured stderr (utf-8). */
	stderr: string;
	/** True when the TIMEOUT is what killed the command (a subset of `signal`). */
	timedOut: boolean;
	/**
	 * WHICH cap fired: 'total' (a wall-clock budget was spent) or 'idle' (the
	 * command produced no output for the whole inactivity window), null when it
	 * was not a timeout. The distinction is the operator's first diagnosis — a
	 * spent budget means "raise it or split the work", silence means "wedged".
	 */
	timeoutKind: 'total' | 'idle' | null;
}

/** Options for a single spawn. */
export interface SpawnOptions {
	/**
	 * TOTAL wall-clock cap in ms (default 10 min). For BOUNDED commands only —
	 * probes, header reads, page counts. Mutually exclusive with `idleTimeoutMs`;
	 * passing both throws, because a command cannot be governed by two policies
	 * and silently picking one is how a policy decision goes unmade.
	 */
	timeoutMs?: number;
	/**
	 * INACTIVITY cap in ms: the child is killed only after this long with NO byte
	 * on stdout OR stderr. THE policy for anything that produces a file (see the
	 * module header) — it bounds a wedge without bounding the work.
	 */
	idleTimeoutMs?: number;
	/** Prefix the command with `nice -n 19` (default true; matches PHP). */
	nice?: boolean;
	/** Working directory. */
	cwd?: string;
	/** The run's own spill directory (engine/spill_dir.ts), removed with it at shutdown. */
	scratchDir?: string;
	/**
	 * Called with each stdout chunk (for ffmpeg -progress streaming). A streamed
	 * stdout is consumed by the callback, so the result keeps only its TAIL — the
	 * same as `stdoutCapture: 'tail'`.
	 */
	onStdout?: (chunk: string) => void;
	/** Called with each stderr chunk — for a line the kept TAIL could have lost by the end. */
	onStderr?: (chunk: string) => void;
	/**
	 * How stdout is kept (module header, RCY-019). 'full' (default): the caller
	 * parses it, so it is kept whole up to `maxStdoutBytes`, and one byte past
	 * that kills the child and throws `media.too_large`. 'tail': only the last
	 * `STREAM_TAIL_CHARS` are kept and nothing is killed — for producers, whose
	 * stdout is a progress channel nobody parses after the run.
	 */
	stdoutCapture?: 'full' | 'tail';
	/** The 'full' capture's byte cap (default `config.media.childOutputMaxBytes`). */
	maxStdoutBytes?: number;
	/** Extra environment variables merged OVER process.env (e.g. MAGICK_CONFIGURE_PATH). */
	env?: Record<string, string>;
	/**
	 * A directory put FIRST on the child's inherited PATH (the rest kept), so a
	 * binary the child itself looks up resolves to the configured one — ocrmypdf
	 * finds `tesseract` by PATH, and must find the one system_info probed
	 * (config.media.binaries.tesseract, T0-11). Composed HERE because this is the
	 * one allowlisted reader of the inherited env.
	 */
	pathPrepend?: string;
	/**
	 * Stops the command: on abort its process group is killed and the run THROWS the
	 * signal's reason, so no caller reads a stopped command as one that failed.
	 */
	signal?: AbortSignal;
}

/**
 * The default TOTAL budget — for the bounded commands that take it (`ffprobe`,
 * `identify`, `pdfinfo`). Deliberately generous: `probeMetaChannels` is measured
 * at 7.23 s on a 40000x30000 TIFF and an OCR pass is minutes, so a tight number
 * here would fail real work. It is not, and must never become, a transcode's cap
 * (module header).
 */
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The child's environment: the inherited env (allowlisted passthrough,
 * config_env_tripwire S2-21), per-call overrides on top, and `pathPrepend` put
 * first on PATH with the rest kept.
 */
function childEnv(options: SpawnOptions): Record<string, string> {
	const baseEnv = process.env as Record<string, string>;
	const merged = options.env !== undefined ? { ...baseEnv, ...options.env } : baseEnv;
	const prepend = options.pathPrepend;
	if (prepend === undefined || prepend === '') return merged;
	const inherited = merged.PATH ?? '';
	return { ...merged, PATH: inherited === '' ? prepend : `${prepend}${delimiter}${inherited}` };
}

/**
 * Run a binary with an argv array. `argv[0]` is the absolute binary path; the
 * rest are literal arguments (never shell-parsed). Returns the captured output.
 * Never throws on a non-zero exit — the caller inspects `ok`/`stderr` (PHP's
 * media commands treat some non-zero exits as advisory, keying on output text),
 * and a caller that produces a FILE uses `assertSpawnOk`.
 */
/** Active media subprocesses tracked so shutdown and stream errors never orphan children (SEC7-015), each with its spill directory. */
const activeMediaSubprocesses = new Map<ReturnType<typeof Bun.spawn>, string | undefined>();

function tryKillGroup(pid: number): true | null {
	try {
		process.kill(-pid, 'SIGKILL');
		return true;
	} catch {
		// swallow:probe process group already exited or runtime lacks pgroup isolation
		return null;
	}
}

function tryKillSubprocess(child: ReturnType<typeof Bun.spawn>): true | null {
	try {
		child.kill(9);
		return true;
	} catch {
		// swallow:probe child process already exited before kill
		return null;
	}
}

/** Kill a subprocess and its detached process group (SEC7-134: avoids orphaning ocrmypdf workers). */
function killProcessGroup(child: ReturnType<typeof Bun.spawn>): true | null {
	const pid = child.pid;
	if (typeof pid === 'number' && pid > 0 && tryKillGroup(pid) === true) {
		return true;
	}
	return tryKillSubprocess(child);
}

/** Force-kill every currently running media subprocess (called during graceful shutdown). */
export function killActiveMediaSubprocesses(): number {
	let killed = 0;
	for (const [child, scratchDir] of activeMediaSubprocesses) {
		if (child.exitCode === null && child.signalCode === null && killProcessGroup(child) === true) {
			killed += 1;
		}
		// The process exits before the run's own cleanup could (engine/spill_dir.ts).
		if (scratchDir !== undefined) rmSync(scratchDir, { recursive: true, force: true });
	}
	activeMediaSubprocesses.clear();
	return killed;
}

function buildSpawnResult(
	child: ReturnType<typeof Bun.spawn>,
	capExpired: boolean,
	policyKind: TimeoutPolicy['kind'],
	stdout: string,
	stderr: string,
): SpawnResult {
	// Read the OUTCOME off the child, never the timer flag alone: `child.exited`
	// resolves 128+n for a signalled process (137 for SIGKILL), which is
	// indistinguishable from a real exit code, and a cap that expires in the
	// gap between a clean exit and this line must not turn a good encode into a
	// failure. `exitCode` is null exactly when a signal ended the process.
	const exitCode = child.exitCode;
	const signal = child.signalCode;
	const timedOut = capExpired && signal !== null;
	return {
		exitCode,
		signal,
		ok: exitCode === 0 && signal === null,
		stdout,
		stderr,
		timedOut,
		timeoutKind: timedOut ? policyKind : null,
	};
}

function killChildQuietly(child: ReturnType<typeof Bun.spawn>): void {
	if (child.exitCode === null && child.signalCode === null) {
		killProcessGroup(child);
	}
}

function createWatchdog(child: ReturnType<typeof Bun.spawn>, policy: TimeoutPolicy) {
	let capExpired = false;
	let settled = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	// ARM/RE-ARM. Under the 'total' policy this runs exactly once, so the cap is a
	// wall-clock budget. Under 'idle' every output chunk re-arms it, so the cap
	// measures the longest SILENCE — see the module header for why a transcode may
	// only ever be governed that way.
	const arm = (): void => {
		if (settled) return;
		clearTimeout(timer);
		timer = setTimeout(() => {
			capExpired = true;
			killProcessGroup(child);
		}, policy.ms);
	};
	arm();
	return {
		tick: policy.kind === 'idle' ? arm : undefined,
		expired: () => capExpired,
		stop: () => {
			settled = true;
			clearTimeout(timer);
		},
	};
}

/** Kill `child` when `signal` aborts; returns how to stop listening. */
function killOnAbort(
	child: ReturnType<typeof Bun.spawn>,
	signal: AbortSignal | undefined,
): () => void {
	const kill = (): void => killChildQuietly(child);
	signal?.addEventListener('abort', kill, { once: true });
	return () => signal?.removeEventListener('abort', kill);
}

export async function runBinary(
	argv: readonly string[],
	options: SpawnOptions = {},
): Promise<SpawnResult> {
	assertSafeArgv(argv);
	options.signal?.throwIfAborted();
	// `nice -n 19 <binary> <args…>` — nice is a real argv prefix, not a shell string.
	const finalArgv = (options.nice ?? true) ? ['nice', '-n', '19', ...argv] : [...argv];
	const policy = resolveTimeoutPolicy(options);

	// Subprocess env passthrough (allowlisted, config_env_tripwire S2-21): media
	// binaries inherit the whole env, plus any per-call overrides (MAGICK_CONFIGURE_PATH).
	const child = Bun.spawn(
		finalArgv as string[],
		{
			stdout: 'pipe',
			stderr: 'pipe',
			cwd: options.cwd,
			env: childEnv(options),
			detached: true,
		} as Parameters<typeof Bun.spawn>[1],
	);
	activeMediaSubprocesses.set(child, options.scratchDir);
	const watchdog = createWatchdog(child, policy);
	const stopListening = killOnAbort(child, options.signal);
	const stdoutSink = new OutputSink(stdoutCapLimit(options));
	const stderrSink = new OutputSink(null);
	try {
		const stdoutPromise = readAll(
			child.stdout as ReadableStream<Uint8Array>,
			stdoutSink,
			(text) => {
				watchdog.tick?.();
				if (text !== '') options.onStdout?.(text);
			},
			() => killProcessGroup(child),
		);
		const stderrPromise = readAll(
			child.stderr as ReadableStream<Uint8Array>,
			stderrSink,
			(text) => {
				watchdog.tick?.();
				if (text !== '') options.onStderr?.(text);
			},
		);
		await Promise.all([stdoutPromise, stderrPromise]);
		await child.exited;
		options.signal?.throwIfAborted();
		if (stdoutSink.overflowed) throw outputTooLarge(argv[0] as string, stdoutSink.capBytes);
		return buildSpawnResult(
			child,
			watchdog.expired(),
			policy.kind,
			stdoutSink.value(),
			stderrSink.value(),
		);
	} finally {
		watchdog.stop();
		stopListening();
		activeMediaSubprocesses.delete(child);
		killChildQuietly(child);
	}
}

/**
 * Refuse an empty argv, and the MEDIA-05 argument-as-flag case: every media file arg is
 * an ABSOLUTE path under MEDIA_ROOT today, so a positional file never starts with '-'. If
 * a future caller ever passes a '-'-leading path that actually exists, a converter would
 * parse it as an OPTION (e.g. ImageMagick -write, ffmpeg -vf). Real flags ('-density',
 * '-i') do not exist as files, so this never fires for them.
 */
function assertSafeArgv(argv: readonly string[]): void {
	if (argv.length === 0) {
		throw new Error('runBinary: empty argv');
	}
	const flagPath = argv.slice(1).find((token) => token.startsWith('-') && existsSync(token));
	if (flagPath !== undefined) {
		throw new Error(
			`runBinary: refusing a '-'-leading argv token that is an existing path (argument-injection guard): ${flagPath}`,
		);
	}
}

/** The one cap governing a spawn — see `SpawnOptions` for why they are exclusive. */
interface TimeoutPolicy {
	kind: 'total' | 'idle';
	ms: number;
}

/**
 * Pick the ONE cap for this spawn. Both caps at once is a caller bug, not a
 * precedence question: it means two policies were written for one command and
 * nobody decided which governs, so it throws instead of quietly choosing.
 */
function resolveTimeoutPolicy(options: SpawnOptions): TimeoutPolicy {
	if (options.timeoutMs !== undefined && options.idleTimeoutMs !== undefined) {
		throw new Error(
			'runBinary: timeoutMs and idleTimeoutMs are mutually exclusive — a total wall-clock budget and an inactivity cap are different policies, pick one',
		);
	}
	if (options.idleTimeoutMs !== undefined) return { kind: 'idle', ms: options.idleTimeoutMs };
	return { kind: 'total', ms: options.timeoutMs ?? DEFAULT_TIMEOUT_MS };
}

/**
 * Throw unless the command actually succeeded. THE gate for every runner that
 * produces a file: `context` names the operation, and the message carries the
 * full diagnosis (exit code / signal / timeout / stderr tail) so a failed job is
 * readable from the panel without going to the server log.
 */
export function assertSpawnOk(result: SpawnResult, context: string): void {
	if (result.ok) return;
	throw new Error(`${context}: ${describeSpawnFailure(result)}`);
}

/** One-line diagnosis of a failed spawn (exit/signal/timeout + stderr tail). */
export function describeSpawnFailure(result: SpawnResult): string {
	const cause = result.timedOut
		? `TIMED OUT — ${
				result.timeoutKind === 'idle'
					? 'produced no output for the whole inactivity window (wedged, not slow)'
					: 'the wall-clock budget was spent'
			} (killed with ${result.signal ?? 'a signal'})`
		: result.signal !== null
			? `killed by ${result.signal}`
			: `exit ${String(result.exitCode)}`;
	const stderr = result.stderr.trim();
	return stderr === '' ? cause : `${cause}: ${stderr.slice(-2000)}`;
}

/**
 * How much of a 'tail' stream (stderr, a producer's stdout) is kept: the last 64 Ki
 * chars. `describeSpawnFailure` shows the last 2000; the margin is for callers
 * that grep a tail for an error line (ImageMagick's `ERROR:`).
 */
export const STREAM_TAIL_CHARS = 64 * 1024;

/** The 'full' stdout cap for this spawn, or null for a tail-only capture. */
function stdoutCapLimit(options: SpawnOptions): number | null {
	if (options.onStdout !== undefined || options.stdoutCapture === 'tail') return null;
	return options.maxStdoutBytes ?? config.media.childOutputMaxBytes;
}

/**
 * Where one stream's decoded text is kept — the ONE place a child's output is
 * accumulated (module header). `capBytes` null = tail mode: keep the last
 * `STREAM_TAIL_CHARS`, never refuse. A number = full mode: keep everything up to
 * that many BYTES; the chunk that crosses it is not appended, the sink empties
 * and reports the overflow so the caller kills the child.
 */
class OutputSink {
	private text = '';
	private bytes = 0;
	overflowed = false;
	constructor(readonly capBytes: number | null) {}

	/** Account `byteLength` and keep `text`; true exactly once, when the cap is crossed. */
	push(text: string, byteLength: number): boolean {
		if (this.overflowed) return false;
		if (this.capBytes === null) {
			this.text += text;
			// Amortised trim: cut back to the tail only once twice its size is held.
			if (this.text.length > 2 * STREAM_TAIL_CHARS) this.text = this.text.slice(-STREAM_TAIL_CHARS);
			return false;
		}
		this.bytes += byteLength;
		if (this.bytes > this.capBytes) {
			this.overflowed = true;
			this.text = '';
			return true;
		}
		this.text += text;
		return false;
	}

	value(): string {
		return this.capBytes === null ? this.text.slice(-STREAM_TAIL_CHARS) : this.text;
	}
}

/** The typed refusal of an answer past the cap. The binary's NAME only, never a path. */
function outputTooLarge(binary: string, capBytes: number | null): DedaloError {
	return new DedaloError('media.too_large', {
		message: `runBinary: ${basename(binary)} wrote more than ${String(capBytes)} bytes to stdout — killed before its answer was read (DEDALO_MEDIA_CHILD_OUTPUT_MAX_BYTES / the caller's maxStdoutBytes)`,
		publicMessage:
			'The file could not be processed: the description the media helper produced for it is larger than the allowed maximum.',
	});
}

/**
 * Read a whole readable stream into `sink`, invoking `onChunk` per decoded chunk.
 * BOTH streams are read through here, and the chunk callback is what feeds the
 * idle watchdog — a command is "alive" when it says anything at all, on either
 * channel, which is why this is one function and not a stdout-only progress
 * hook. `onOverflow` runs once when the sink's cap is crossed (the caller kills
 * the child); the stream is still DRAINED to its end afterwards, discarding, so
 * the dead child's pipe never blocks its exit.
 */
async function readAll(
	stream: ReadableStream<Uint8Array>,
	sink: OutputSink,
	onChunk?: (chunk: string) => void,
	onOverflow?: () => void,
): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value) feedChunk(value, decoder, sink, onChunk, onOverflow);
	}
	if (sink.overflowed) return;
	const tail = decoder.decode();
	if (tail !== '') {
		sink.push(tail, 0);
		onChunk?.(tail);
	}
}

/** One chunk of readAll: decoded into the sink (nothing once it overflowed). */
function feedChunk(
	value: Uint8Array,
	decoder: TextDecoder,
	sink: OutputSink,
	onChunk?: (chunk: string) => void,
	onOverflow?: () => void,
): void {
	// BYTES ARRIVED is the liveness fact, not "decoded to a non-empty string":
	// a chunk that splits a multi-byte character decodes to '' and would
	// otherwise look like silence to the watchdog.
	if (sink.overflowed) return;
	const text = decoder.decode(value, { stream: true });
	if (sink.push(text, value.byteLength)) onOverflow?.();
	else onChunk?.(text);
}
