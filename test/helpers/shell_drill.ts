/**
 * SHELL DRILL — run a tracked shell script for real, with stub commands first on PATH and
 * failures INJECTED into the commands it calls (code-quality plan Q9.2, 2026-12-20).
 *
 * Extracted from the stub-PATH harness of test/unit/image_update_script_native.test.ts,
 * which every other ops-script gate had re-grown by hand (tls_local_ca_native's
 * systemctl/docker stubs, code_update's rollback leg). One harness, so a drill is cheap to
 * write and the census (test/unit/shell_discipline_tripwire.test.ts) can read what a drill
 * IS from its structure:
 *
 *   const drill = new ShellDrill({ subject: 'deploy/dedalo-x.sh', root: SCRATCH }); // the script drilled;
 *                                               // root: the CALLER's scratch dir (its afterAll removes it)
 *   drill.stub('docker', '#!/bin/bash\n…');     // a fake, first on PATH
 *   drill.wrap('mv');                            // the REAL mv, observed and injectable
 *   drill.inject(killAfter('mv', { match: { lastArg: 'live.conf' } }));
 *   const run = drill.run(['--flag']);           // spawns the subject's exact bytes
 *   expectOldOrNewSet(snapshotSet(dir, ['live.conf', 'live.key']), { old, new: next });
 *
 * THE INJECTION PRIMITIVES (each an `Injection` armed with `drill.inject`):
 *   failNth(cmd, {nth})     the Nth matching call of `cmd` fails (exit 1 by default)
 *                           WITHOUT running it — a rename that never happened;
 *   killAfter(cmd, {nth})   the Nth matching call RUNS, then the drilled script is
 *                           SIGKILLed — a power cut right after that line (the marker);
 *   signalAfter(cmd, sig)   the same with any signal (TERM, INT, HUP: the trap paths);
 *   enospc(cmd, {nth})      the Nth matching call writes HALF its source into its
 *                           destination and fails "No space left on device" — a full disk
 *                           mid-copy (cp, install, mv across devices).
 * A match narrows which calls count: `lastArg` (a bash glob over the last argument — the
 * destination of cp/mv/ln) and/or `argv` (an ERE over the whole argument string). Rules are
 * ONE-SHOT unless `repeat: true`, and every fired rule is recorded: `drill.fired(id)` is how
 * a gate proves its kill point was reached (a drill whose injection never fired is vacuous).
 *
 * WHY "AFTER A CALL" AND NOT "AFTER AN OUTPUT LINE". A kill keyed on the script's printed
 * output races it: the script runs on while the reader sees the line. A kill issued by the
 * wrapped command itself, synchronously, before it returns to the script, lands at exactly
 * one point every time — the only kind of drill whose verdict is reproducible.
 *
 * THE SUBJECT'S BYTES. `run()` executes the subject from the repository, or a copy of it (a
 * scratch stack): a copy must be BYTE-IDENTICAL to the tracked file, so a drill can never
 * pass by running something else. `as` names another tracked script for a run that drives
 * a second script of the same stack (the image updater beside the image update).
 *
 * The wrappers are bash; their own helpers (rm, head, wc, grep) are resolved to absolute
 * system paths when the drill is made, so wrapping `rm` or `mv` cannot recurse.
 */

import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export const REPO_ROOT = join(import.meta.dir, '..', '..');

export interface DrillMatch {
	/** A bash glob over the LAST argument (cp/mv/ln: the destination). */
	lastArg?: string;
	/** An extended regular expression over the arguments joined by spaces. */
	argv?: string;
}

/** Where a signal goes: the drilled script itself, or the pid a file holds (a lock holder). */
export type SignalTarget = 'script' | { pidFile: string };

export interface Injection {
	id: string;
	command: string;
	kind: 'fail' | 'signal' | 'enospc';
	nth: number;
	repeat: boolean;
	match: DrillMatch;
	exitCode: number;
	signal: string;
	target: SignalTarget;
}

interface InjectionOptions {
	/** Stable id (default: `<kind>-<command>-<n>`), for `fired` / `disarm`. */
	id?: string;
	/** Which matching call fires (1-based, default 1). */
	nth?: number;
	/** Keep firing on every matching call from the nth on (default: one-shot). */
	repeat?: boolean;
	match?: DrillMatch;
}

let injectionSerial = 0;
function makeInjection(
	command: string,
	kind: Injection['kind'],
	options: InjectionOptions,
	extra: Partial<Pick<Injection, 'exitCode' | 'signal' | 'target'>> = {},
): Injection {
	injectionSerial += 1;
	const id = options.id ?? `${kind}-${command}-${injectionSerial}`;
	if (!/^[A-Za-z0-9_.-]+$/.test(id))
		throw new Error(`shell_drill: injection id '${id}' is not a plain name`);
	return {
		id,
		command,
		kind,
		nth: options.nth ?? 1,
		repeat: options.repeat ?? false,
		match: options.match ?? {},
		exitCode: extra.exitCode ?? 1,
		signal: extra.signal ?? 'KILL',
		target: extra.target ?? 'script',
	};
}

/** The Nth matching call of `command` fails with `exitCode` (default 1) and does nothing. */
export function failNth(
	command: string,
	options: InjectionOptions & { exitCode?: number } = {},
): Injection {
	return makeInjection(command, 'fail', options, { exitCode: options.exitCode ?? 1 });
}

/** The Nth matching call of `command` runs, then `signal` goes to the target. */
export function signalAfter(
	command: string,
	signal: string,
	options: InjectionOptions & { target?: SignalTarget } = {},
): Injection {
	if (!/^[A-Z0-9]+$/.test(signal)) throw new Error(`shell_drill: '${signal}' is not a signal name`);
	return makeInjection(command, 'signal', options, { signal, target: options.target ?? 'script' });
}

/** The Nth matching call of `command` runs, then the target is SIGKILLed (a power cut). */
export function killAfter(
	command: string,
	options: InjectionOptions & { target?: SignalTarget } = {},
): Injection {
	return signalAfter(command, 'KILL', options);
}

/** The Nth matching call writes half its source to its destination and fails ENOSPC. */
export function enospc(command: string, options: InjectionOptions = {}): Injection {
	return makeInjection(command, 'enospc', options);
}

export interface DrillCall {
	command: string;
	args: string[];
}

export interface DrillRun {
	code: number | null;
	signal: string | null;
	stdout: string;
	stderr: string;
}

export interface RunOptions {
	cwd?: string;
	/** Extra environment (the drill's PATH and SHELL_DRILL_DIR are set on top). */
	env?: Record<string, string | undefined>;
	/** Start from this process's environment (default: an empty one). */
	inheritEnv?: boolean;
	/** PATH after the stub dir (default: the inherited PATH with `inheritEnv`, else `/usr/bin:/bin`). */
	pathTail?: string[];
	/** Put the stubs first on PATH (default true; false runs the script with no stub). */
	stubs?: boolean;
	/** The script to run: the subject (default), or a byte-identical copy of it. */
	script?: string;
	/** Run another TRACKED script (repo-relative) instead of the subject — its copy or itself. */
	as?: string;
	/** The interpreter (default bash). */
	interpreter?: string;
	/** stdin text. */
	input?: string;
	/**
	 * The run's budget (default {@link RUN_TIMEOUT_MS}). spawnSync blocks the event loop, so
	 * bun's per-test timeout cannot fire during a run: this is the only limit, and a run that
	 * reaches it THROWS — a hung drill reds loudly instead of wedging the suite.
	 */
	timeoutMs?: number;
}

/** The default budget of one drilled run. */
export const RUN_TIMEOUT_MS = 120_000;

/** Absolute system paths of the wrappers' own helpers (never the stubs). */
function systemTool(name: string): string {
	const found = Bun.which(name, { PATH: '/usr/bin:/bin' });
	if (found === null) throw new Error(`shell_drill: /usr/bin or /bin has no '${name}'`);
	return found;
}

/** Single-quote for bash. */
function shq(text: string): string {
	return `'${text.replace(/'/g, `'\\''`)}'`;
}

export class ShellDrill {
	/** Repo-relative path of the script under drill (the census reads it). */
	readonly subject: string;
	/** The stub dir put first on PATH. */
	readonly bin: string;
	/** A state dir for the stubs' own flags and logs (the drill never writes in it). */
	readonly state: string;
	/** The drill's private dir: rules, fired rules, the call log, the target pid. */
	readonly dir: string;

	/**
	 * `root` is REQUIRED: the caller owns the scratch dir and removes it (a default mkdtemp
	 * nobody removed would pile up one dir per drill per run — review 2 of Q9.2).
	 */
	constructor(options: { subject: string; root: string; bin?: string; state?: string }) {
		if (!existsSync(join(REPO_ROOT, options.subject))) {
			throw new Error(`shell_drill: subject '${options.subject}' is not a file of this repository`);
		}
		this.subject = options.subject;
		const root = options.root;
		this.bin = options.bin ?? join(root, 'bin');
		this.state = options.state ?? join(root, 'state');
		this.dir = join(root, 'drill');
		for (const dir of [
			this.bin,
			this.state,
			join(this.dir, 'rules'),
			join(this.dir, 'fired'),
			join(this.dir, 'impl'),
		]) {
			mkdirSync(dir, { recursive: true });
		}
		writeFileSync(join(this.dir, 'calls'), '');
	}

	/** A fake `name` first on PATH: `body` is a complete script (with its shebang). */
	stub(name: string, body: string): void {
		const impl = join(this.dir, 'impl', name);
		writeFileSync(impl, body);
		chmodSync(impl, 0o755);
		this.writeWrapper(name, impl);
	}

	/** The REAL `name` (from /usr/bin:/bin, or `real`), observed and injectable. */
	wrap(name: string, real?: string): void {
		this.writeWrapper(name, real ?? systemTool(name));
	}

	/** Arming order: when two rules fire on one call, the one armed first acts. */
	private armedSerial = 0;

	/** Arm injections. Each command named must be stubbed or wrapped. */
	inject(...injections: Injection[]): void {
		for (const injection of injections) {
			if (!existsSync(join(this.bin, injection.command))) {
				throw new Error(
					`shell_drill: '${injection.command}' is neither stubbed nor wrapped — an injection into it could never fire`,
				);
			}
			const rule = join(this.dir, 'rules', injection.id);
			if (existsSync(rule))
				throw new Error(`shell_drill: injection '${injection.id}' is already armed`);
			mkdirSync(rule);
			const write = (file: string, value: string) => writeFileSync(join(rule, file), value);
			write('command', injection.command);
			write('kind', injection.kind);
			write('nth', String(injection.nth));
			write('exit', String(injection.exitCode));
			write('signal', injection.signal);
			write('seen', '0');
			this.armedSerial += 1;
			write('serial', String(this.armedSerial));
			if (injection.repeat) write('repeat', '');
			if (injection.match.lastArg !== undefined) write('last', injection.match.lastArg);
			if (injection.match.argv !== undefined) write('argv', injection.match.argv);
			if (injection.target !== 'script') write('pidfile', injection.target.pidFile);
		}
	}

	/** Disarm an injection (a repeat rule, or one that must not fire on the next run). */
	disarm(id: string): void {
		spawnSync(systemTool('rm'), ['-rf', join(this.dir, 'rules', id)]);
	}

	/** Still armed: never fired (one-shot), or a repeat rule not disarmed. */
	armed(id: string): boolean {
		return existsSync(join(this.dir, 'rules', id));
	}

	/** Fired at least once. */
	fired(id: string): boolean {
		return existsSync(join(this.dir, 'fired', id));
	}

	/** Every call of a stubbed or wrapped command, in order, across runs. */
	calls(): DrillCall[] {
		return readFileSync(join(this.dir, 'calls'), 'utf8')
			.split('\x1e')
			.filter((record) => record !== '')
			.map((record) => {
				const [command, ...args] = record.split('\x1f').slice(0, -1);
				return { command: command as string, args };
			});
	}

	/** Run the subject (or `as`), its exact tracked bytes, with the stubs first on PATH. */
	run(args: string[], options: RunOptions = {}): DrillRun {
		const tracked = options.as ?? this.subject;
		const trackedPath = join(REPO_ROOT, tracked);
		const script = options.script ?? trackedPath;
		if (script !== trackedPath) {
			const same = readFileSync(script).equals(readFileSync(trackedPath));
			if (!same) {
				throw new Error(
					`shell_drill: ${script} is not byte-identical to ${tracked} — a drill runs the tracked script, never another`,
				);
			}
		}
		const env: Record<string, string> = {};
		if (options.inheritEnv === true) {
			for (const [key, value] of Object.entries(process.env))
				if (value !== undefined) env[key] = value;
		}
		const tail =
			options.pathTail ?? (env.PATH !== undefined ? env.PATH.split(':') : ['/usr/bin', '/bin']);
		const path = [...(options.stubs === false ? [] : [this.bin]), ...tail];
		for (const [key, value] of Object.entries(options.env ?? {}))
			if (value !== undefined) env[key] = value;
		env.PATH = path.join(':');
		env.SHELL_DRILL_DIR = this.dir;
		// `exec` keeps the pid: the file names the drilled script itself, the kill target.
		const launcher = 'printf %s "$$" >"$SHELL_DRILL_DIR/target.pid"; exec "$@"';
		const run = spawnSync(
			systemTool('sh'),
			['-c', launcher, 'shell_drill', options.interpreter ?? 'bash', script, ...args],
			{
				cwd: options.cwd,
				env,
				input: options.input,
				encoding: 'utf8',
				maxBuffer: 1 << 26,
				timeout: options.timeoutMs ?? RUN_TIMEOUT_MS,
				killSignal: 'SIGKILL',
			},
		);
		if (run.error !== undefined) {
			throw new Error(
				`shell_drill: ${tracked} did not finish (${run.error.message}) within ${options.timeoutMs ?? RUN_TIMEOUT_MS} ms`,
			);
		}
		return {
			code: run.status,
			signal: run.signal,
			stdout: run.stdout ?? '',
			stderr: run.stderr ?? '',
		};
	}

	private writeWrapper(name: string, impl: string): void {
		if (!/^[A-Za-z0-9_.+-]+$/.test(name))
			throw new Error(`shell_drill: '${name}' is not a command name`);
		const rm = shq(systemTool('rm'));
		const head = shq(systemTool('head'));
		const wc = shq(systemTool('wc'));
		const grep = shq(systemTool('grep'));
		const mkdirTool = shq(systemTool('mkdir'));
		const body = `#!/bin/bash
# shell_drill wrapper for ${name} (test/helpers/shell_drill.ts)
D="$SHELL_DRILL_DIR"
IMPL=${shq(impl)}
NAME=${shq(name)}
{ printf '%s\\037' "$NAME" "$@"; printf '\\036'; } >>"$D/calls"
last=''
[ "$#" -gt 0 ] && last="\${!#}"
# Pass 1: EVERY rule that matches this call counts it (a rule that acts does not hide the
# call from the others). Pass 2: of the rules due (seen >= nth), the one ARMED first acts.
act=''
best=''
for r in "$D"/rules/*/; do
	[ -d "$r" ] || continue
	[ "$(<"$r/command")" = "$NAME" ] || continue
	if [ -e "$r/last" ]; then
		pat="$(<"$r/last")"
		# shellcheck disable=SC2053 # the pattern is a glob on purpose
		[[ $last == $pat ]] || continue
	fi
	if [ -e "$r/argv" ]; then
		printf '%s' "$*" | ${grep} -Eq -- "$(<"$r/argv")" || continue
	fi
	seen=$(( $(<"$r/seen") + 1 ))
	printf '%s' "$seen" >"$r/seen"
	[ "$seen" -ge "$(<"$r/nth")" ] || continue
	serial="$(<"$r/serial")"
	if [ -z "$best" ] || [ "$serial" -lt "$best" ]; then
		best="$serial"
		act="$r"
	fi
done
if [ -n "$act" ]; then
	id="\${act%/}"; id="\${id##*/}"
	${mkdirTool} -p "$D/fired/$id"
	kind="$(<"$act/kind")"
	code="$(<"$act/exit")"
	sig="$(<"$act/signal")"
	pidfile=''
	[ -e "$act/pidfile" ] && pidfile="$(<"$act/pidfile")"
	[ -e "$act/repeat" ] || ${rm} -rf "$act"
	case "$kind" in
	fail)
		printf 'shell_drill: injected failure of %s\\n' "$NAME" >&2
		exit "$code"
		;;
	enospc)
		dest="$last"
		src=''
		if [ "$#" -gt 1 ]; then
			for a in "\${@:1:$#-1}"; do
				if [ -f "$a" ]; then src="$a"; break; fi
			done
		fi
		if [ -n "$src" ]; then
			[ -d "$dest" ] && dest="$dest/\${src##*/}"
			size=$(${wc} -c <"$src")
			${head} -c "$(( size / 2 ))" "$src" >"$dest"
		fi
		printf '%s: %s: No space left on device\\n' "$NAME" "$dest" >&2
		exit 1
		;;
	signal)
		"$IMPL" "$@"
		rc=$?
		if [ -n "$pidfile" ]; then target="$(<"$pidfile")"; else target="$(<"$D/target.pid")"; fi
		kill -"$sig" "$target"
		exit "$rc"
		;;
	esac
fi
exec "$IMPL" "$@"
`;
		const path = join(this.bin, name);
		writeFileSync(path, body);
		chmodSync(path, 0o755);
	}
}

// ── The verdict a live-state drill asserts ────────────────────────────────────

/** A set of live paths: each one's content, `null` when absent, `dir:<names>` for a directory. */
export type LiveSet = Record<string, string | null>;

/** Read the named paths (relative to `dir`) as a LiveSet. */
export function snapshotSet(dir: string, paths: readonly string[]): LiveSet {
	const out: LiveSet = {};
	for (const path of paths) {
		const absolute = join(dir, path);
		if (!existsSync(absolute)) {
			out[path] = null;
			continue;
		}
		out[path] = statSync(absolute).isDirectory()
			? `dir:${readdirSync(absolute).sort().join(',')}`
			: readFileSync(absolute, 'latin1');
	}
	return out;
}

/**
 * THE LIVE-STATE VERDICT: after an injected failure the live set is EXACTLY the old one or
 * EXACTLY the new one — never a mix (a new key beside an old certificate, a half-moved
 * tree, no file at the served name). Returns which, so a drill can then assert the
 * direction it expects (a refused step must leave `old`).
 */
export function expectOldOrNewSet(
	actual: LiveSet,
	sets: { old: LiveSet; new: LiveSet },
	label = 'live set',
): 'old' | 'new' {
	const keys = new Set([...Object.keys(sets.old), ...Object.keys(sets.new)]);
	// A verdict that cannot tell the two sets apart proves nothing: no paths, or an old set
	// equal to the new one on every path, would call any outcome (even a destroyed one) 'old'.
	if (keys.size === 0) throw new Error(`${label}: expectOldOrNewSet over no paths judges nothing`);
	if ([...keys].every((key) => (sets.old[key] ?? null) === (sets.new[key] ?? null))) {
		throw new Error(
			`${label}: the old and new sets are identical — the verdict cannot tell them apart`,
		);
	}
	expect(
		Object.keys(actual).sort(),
		`${label}: the snapshot names other paths than the sets`,
	).toEqual([...keys].sort());
	const equal = (set: LiveSet) =>
		[...keys].every((key) => (actual[key] ?? null) === (set[key] ?? null));
	if (equal(sets.old)) return 'old';
	if (equal(sets.new)) return 'new';
	const mixed = [...keys].map((key) => {
		const now = actual[key] ?? null;
		const side =
			now === (sets.old[key] ?? null) ? 'old' : now === (sets.new[key] ?? null) ? 'new' : 'neither';
		return `${key}: ${side}`;
	});
	expect(mixed, `${label} is MIXED — neither the old set nor the new one`).toEqual([]);
	throw new Error('unreachable');
}
