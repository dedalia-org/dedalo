/**
 * C9 #5: `install.sh <instance> … -- --questions` CHANGES NOTHING on the host. It used to create the
 * state dir, the stage (a 168 MB source + Bun copy left under INIT_BASE, Ubuntu 24.04), the install
 * lock, Bun's caches under /root/.bun, and write + have fapolicyd read the guided install's rule file
 * (RHEL 10: fapolicyd restarted) before init — which only withdrew the rule.
 *
 * Measured by OUTCOME: main itself runs (library mode, support/install_sh_main.ts) a whole first run
 * — staged source, offline Bun verified, draft, digest — up to a stand-in init (the staged "Bun"),
 * and a snapshot of the tree under INIT_BASE (every path, type, mode and content), of the fapolicyd
 * rules directory, and of what fapolicyd has READ (the rules it loaded at its last restart: the
 * service's state) is taken before and after. Each is equal: on success, on init's failure, and on a
 * refusal half-way. What the run did in between is checked too (the stand-in init ran, as a child,
 * with a HOME inside the run's own stage) so equality is never vacuous.
 *
 * Review 8: the undo removes only what THIS run provably made, holding its install lock — another
 * instance's state that appears under INIT_BASE meanwhile survives, a run refused at the lock undoes
 * nothing, and every way out (INT, TERM, HUP; a terminal-confirmed digest) undoes.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { scratchDir } from '../../../test/helpers/scratch_dir';
import { INIT_HANDOVER_NAME, INIT_RULE_KEPT_NAME } from '../src/provision/cli';
import { sha256Hex } from '../src/provision/init/bun_asset';
import {
	EMPTY_BUNFIG_NAME,
	INSTALL_LOCK_NAME,
	RERUN_ARGS_NAME,
	STAGE_DIR_NAME,
	INSTALL_SH_TRAILER as TRAILER,
} from '../src/provision/init/constants';
import { shaTable, zipStore } from './fixtures/bun/zip_store';
import { bundle } from './fixtures/ustar_writer';
import {
	INSTALL_SH,
	LOCK_IDENTITY_SHIMS,
	mainArgv,
	rerunLineOf,
	runMain,
} from './support/install_sh_main';

const PIN = '9.9.9';
const ASSET = 'bun-linux-x64';
const SCRATCH = scratchDir('dd_install_sh_questions', { realpath: true });
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

let serial = 0;
/** Debian's /bin/sh: it runs no EXIT trap for a signal it does not trap — the shell that shows whether one is. */
const DASH = '/bin/dash';
const HAS_DASH = existsSync(DASH);
const BASH = '/bin/bash';
const HAS_BASH = existsSync(BASH);

/** A process holding an exclusive flock(2) on <file> until killed (perl: util-linux flock may be absent). */
async function holdLock(file: string) {
	const holder = Bun.spawn(
		[
			'perl',
			'-MFcntl=:flock',
			'-e',
			'open(my $h, ">>", $ARGV[0]) or die; flock($h, LOCK_EX) or die; $| = 1; print "locked\\n"; sleep 30',
			file,
		],
		{ stdout: 'pipe', stderr: 'pipe' },
	);
	expect(new TextDecoder().decode((await holder.stdout.getReader().read()).value)).toBe('locked\n');
	return async () => {
		holder.kill('SIGKILL');
		await holder.exited;
	};
}

/** A root:root-shaped (0700) directory tree another instance's run has under INIT_BASE. */
/**
 * The root-owned declaration a re-run, apply, check or --keep reads bun_bin and agent_dir from (owner
 * ruling 2026-12-17, Q12: no rerun.env): written under <root>/etc; returns the shell line pointing
 * install.sh's CONFIG_BASE at it.
 */
function declare(root: string, instance: string, bun: string, agent: string): string {
	const etc = join(root, 'etc');
	mkdirSync(etc, { recursive: true });
	writeFileSync(join(etc, `${instance}.json`), `{\n  "instance": "${instance}",\n  "agent_dir": "${agent}",\n  "bun_bin": "${bun}"\n}\n`, { mode: 0o644 });
	return `CONFIG_BASE='${etc}'`;
}

function otherInstance(base: string, name: string): void {
	const dir = join(base, name);
	mkdirSync(join(dir, STAGE_DIR_NAME), { recursive: true, mode: 0o700 });
	chmodSync(base, 0o700);
	chmodSync(dir, 0o700);
	writeFileSync(join(dir, INSTALL_LOCK_NAME), '');
	writeFileSync(join(dir, 'journal.jsonl'), '{"seq":1}\n', { mode: 0o600 });
	writeFileSync(join(dir, STAGE_DIR_NAME, 'staged.ts'), 'its stage\n');
}
const fresh = (name: string): string => {
	const dir = join(SCRATCH, `${name}_${serial++}`);
	mkdirSync(dir, { mode: 0o700 });
	return dir;
};

/** Every path under <root> with its type, mode and content (a link: its target) — sorted. */
function snapshot(root: string): string[] {
	if (!existsSync(root)) return ['(absent)'];
	const rows: string[] = [];
	const walk = (dir: string, rel: string): void => {
		for (const name of readdirSync(dir).sort()) {
			const path = join(dir, name);
			const at = rel === '' ? name : `${rel}/${name}`;
			const st = lstatSync(path);
			const mode = (st.mode & 0o7777).toString(8);
			if (st.isSymbolicLink()) rows.push(`L ${at} -> ${readlinkSync(path)}`);
			else if (st.isDirectory()) {
				rows.push(`D ${at} ${mode}`);
				walk(path, at);
			} else
				rows.push(
					`F ${at} ${mode} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`,
				);
		}
	};
	walk(root, '');
	return rows;
}

/**
 * One host: INIT_BASE, the fapolicyd rules dir, what fapolicyd has read (LOADED: the rules dir's
 * files at the last restart) and whether fapolicyd runs; a source checkout, an offline Bun archive
 * whose `bun` is the stand-in init, and a draft.
 */
function host(opts: {
	readonly fapolicyd: boolean;
	readonly fagenrules?:
		| 'reloads'
		| 'late'
		| 'missing'
		| 'fails'
		| 'ignored'
		| 'once'
		| 'onceThenIgnored';
	readonly restartFails?: boolean;
	readonly restartHangs?: boolean;
	readonly probeHangsAfterInit?: boolean;
	readonly initExit?: number;
	readonly hang?: boolean;
	readonly meanwhile?: (base: string) => string;
	readonly takesHandover?: boolean;
	readonly vanish?: boolean;
	readonly rule?: 'withdraws' | 'keeps' | 'keepsLinked' | 'keepsNoisy' | 'leaves';
	readonly staleVerdict?: boolean;
	readonly realInit?: { readonly entry: string; readonly preload: string };
}) {
	const root = fresh('host');
	const base = join(root, 'init_base');
	const rules = join(root, 'rules.d');
	const loaded = join(root, 'loaded');
	const log = join(root, 'log');
	mkdirSync(rules);
	const restart =
		opts.restartHangs === true
			? `echo 'restart hangs' >> '${log}'; exec sleep 600`
			: opts.restartFails === true
				? `echo 'restart failed' >> '${log}'; exit 1`
				: `echo restarted >> '${log}'; for _r in '${rules}'/*; do [ -e "$_r" ] || continue; printf '%s\\n' "\${_r##*/}"; cat "$_r"; done > '${loaded}'`;
	// EVERY call but is-active is logged as `systemctl <verb> …` (beta9 review of 8baab869cf #4): a
	// restart, stop, start, kill or reload-or-restart by ANY route is seen by systemctlCalls(), not
	// only the one verb the door's fallback uses
	writeFileSync(
		join(root, 'systemctl'),
		`#!/bin/sh\ncase "$1" in is-active) ;; *) echo "systemctl $*" >> '${log}' ;; esac\n[ "$*" = 'try-restart fapolicyd' ] || exit 2\n${restart}\n`,
		{ mode: 0o755 },
	);
	// fagenrules --load (C10 S4 F1, C11 S4 F1): the SAME process rereads rules.d — at once (reloads), or
	// as the real daemon does, LATER: 0.3 s after the signal — past the load's first probe (0.25 s
	// in), so a probe right away, or 20 without the wait between them, still sees the old rules
	// (late, review6 #2/#5); or it is not installed (missing:
	// FAPOLICYD_FAGENRULES names no file), fails, exits 0 and the daemon never reads (ignored), or works
	// once and then fails / is ignored (once, onceThenIgnored: the undo's load)
	const readRules = `for _r in '${rules}'/*; do [ -e "$_r" ] || continue; printf '%s\\n' "\${_r##*/}"; cat "$_r"; done > '${loaded}'`;
	const fagenrules = (
		{
			reloads: `echo reloaded >> '${log}'; ${readRules}`,
			late: `echo reloaded >> '${log}'; ( sleep 0.3; ${readRules} ) >/dev/null 2>&1 &`,
			missing: 'exit 127',
			fails: `echo 'fagenrules failed' >> '${log}'; exit 1`,
			ignored: `echo 'fagenrules ignored' >> '${log}'; exit 0`,
			once: `if [ -e '${root}/loaded_once' ]; then echo 'fagenrules failed' >> '${log}'; exit 1; fi; : > '${root}/loaded_once'; echo reloaded >> '${log}'; ${readRules}`,
			onceThenIgnored: `if [ -e '${root}/loaded_once' ]; then echo 'fagenrules ignored' >> '${log}'; exit 0; fi; : > '${root}/loaded_once'; echo reloaded >> '${log}'; ${readRules}`,
		} as const
	)[opts.fagenrules ?? 'reloads'];
	writeFileSync(
		join(root, 'fagenrules'),
		`#!/bin/sh\n[ "$1" = --load ] || exit 2\n${fagenrules}\n`,
		{ mode: 0o755 },
	);
	writeFileSync(join(rules, '10-languages.rules'), 'deny perm=any all : ftype=text/x-java\n');
	writeFileSync(log, '');
	// hang: init BECOMES one process that says 'hanging' and sleeps (exec perl), so a signal sent once
	// it said so ends it as it ends Bun. Not a shell loop of short sleeps: a non-interactive bash
	// (Darwin's /bin/sh) that gets SIGINT while it waits for a child that then exits normally keeps
	// running (wait-and-cooperative-exit) — the stand-in outlived Ctrl-C about 1 run in 20, and
	// install.sh rightly waited for it (stress 2026-11-30: ps at the deadline showed dash waiting on
	// the stand-in, the stand-in in `sleep 0.05`).
	// The stand-in init: `--version` as Bun answers it; else what a Bun running init leaves (a cache
	// under HOME, a file in its working directory), its HOME, cwd and argv logged — and init's status.
	// probeHangsAfterInit (review7 #3): the REAL fapolicyd_reads runs this Bun with -e (no stub): it
	// answers as fapolicyd would — allowed once a rule naming its directory was read — until init has
	// run; from then on it never answers (fapolicyd slow on the permission event, a hung Bun).
	const probe =
		opts.probeHangsAfterInit === true
			? `case " $* " in *" -e "*) [ -e '${root}/init_ran' ] && exec sleep 30; grep -Fq "allow perm=open dir=$(dirname "$0")/ : all" '${root}/loaded'; exit $? ;; esac\n`
			: '';
	// takesHandover (default): as cli.ts does at init's entry, the hand-over mark in its cwd (the
	// stage) is removed first thing; false: an init that dies before its first act.
	// vanish: the staged Bun is gone once fapolicyd lets it run (the gate passes, then `env -i <bun>`
	// finds no binary: 127) — a real failed start, not a stand-in's exit status.
	// rule (what init does with the staged rule when it ends normally): withdraws — removes it and
	// has fapolicyd read rules.d (fagenrules --load), as init's way out does; keeps — its verdict INIT_RULE_KEPT_NAME
	// with a reason (another run holds the instance lock); leaves (default) — neither.
	// realInit: not a stand-in — the REAL Bun runs <entry> (the real cli.ts, or a variant of it) in
	// place of the staged entry, with <preload>, under main's own env -i and flags.
	const ruleEnd = {
		withdraws: `rm -f '${rules}'/40-dedalo-pubhost-init-*.rules; '${root}/fagenrules' --load`,
		keeps: `printf 'another run of this instance holds its lock and may run by it\\n' > ./${INIT_RULE_KEPT_NAME}`,
		// a verdict that is a symbolic link (to a file holding a reason): not init's verdict
		keepsLinked: `printf 'a reason elsewhere\\n' > '${root}/elsewhere'; ln -s '${root}/elsewhere' ./${INIT_RULE_KEPT_NAME}`,
		// a reason carrying terminal control bytes (ESC sequence, BEL, DEL)
		keepsNoisy: `printf 'held \\033[31mby\\007 another\\177 run\\n' > ./${INIT_RULE_KEPT_NAME}`,
		leaves: '',
	}[opts.rule ?? 'leaves'];
	const real =
		opts.realInit === undefined
			? ''
			: `echo 'real init' >> '${log}'
for _a do shift; case "$_a" in */src/provision/cli.ts) set -- "$@" --preload '${opts.realInit.preload}' '${opts.realInit.entry}' ;; *) set -- "$@" "$_a" ;; esac; done
exec '${process.execPath}' "$@"
`;
	const bun = `#!/bin/sh
[ "$1" = --version ] && { printf '%s\\n' '${PIN}'; exit 0; }
${probe}${real}${
	opts.takesHandover === false
		? ''
		: `rm -f ./${INIT_HANDOVER_NAME}
`
}: > '${root}/init_ran'
printf 'init HOME=%s cwd=%s argv=%s\\n' "$HOME" "$(pwd -P)" "$*" >> '${log}'
[ -f ./${RERUN_ARGS_NAME} ] && cp -p ./${RERUN_ARGS_NAME} '${root}/rerun_args.seen'
[ -e ./${INIT_RULE_KEPT_NAME} ] && echo 'verdict seen by init' >> '${log}'
env | LC_ALL=C sort > '${root}/init.env'
${opts.meanwhile?.(base) ?? ''}
case "$HOME" in '${root}'/*) mkdir -p "$HOME/.bun/install/cache" && printf 'cache' > "$HOME/.bun/install/cache/x.ts" ;; esac
printf 'census' > ./census.tmp
${opts.hang === true ? `exec perl -e 'open(my $f, ">>", $ARGV[0]) or die; print $f "hanging\\n"; close $f; sleep 30' '${log}'` : ''}
${ruleEnd}
exit ${opts.initExit ?? 0}
`;
	const env = () => readFileSync(join(root, 'init.env'), 'utf8').split('\n').filter(Boolean);
	const zip = zipStore([{ name: `${ASSET}/bun`, data: bun }]);
	const zipPath = join(root, `${ASSET}.zip`);
	writeFileSync(zipPath, zip);
	const source = join(root, 'source');
	mkdirSync(join(source, 'publication', 'host_agent', 'src', 'provision'), { recursive: true });
	mkdirSync(join(source, 'publication', 'server_api', 'v2'), { recursive: true });
	writeFileSync(join(source, '.bun-version'), `${PIN}\n`);
	writeFileSync(join(source, '.bun-sha256'), shaTable(PIN, { [ASSET]: sha256Hex(zip) }));
	writeFileSync(
		join(source, 'publication', 'host_agent', 'src', 'provision', 'cli.ts'),
		'// init\n',
	);
	writeFileSync(join(source, 'publication', 'server_api', 'v2', '.env.example'), 'X=1\n');
	const draft = join(root, 'draft.json');
	writeFileSync(draft, '{}\n', { mode: 0o600 });
	chmodSync(draft, 0o600);
	// fapolicyd: running or not; a restart READS the rules dir (LOADED); the staged Bun may read its code
	// once a rule naming its directory was read.
	const extra = [
		'family_of() { echo debian; }',
		'refuse_kernel() { :; }',
		`pick_asset() { echo ${ASSET}; }`,
		'chown() { :; }',
		'closed_dir() { :; }',
		'root_only_dir() { :; }',
		`id() { if [ "$1" = -Z ]; then echo u:r:unconfined_t:s0; else command id "$@"; fi; }`,
		`fapolicyd_read_rules() { for _r in '${rules}'/*; do [ -e "$_r" ] || continue; printf '%s\\n' "\${_r##*/}"; cat "$_r"; done > '${loaded}'; }`,
		`systemctl() { case "$1" in is-active) ${opts.fapolicyd ? 'return 0' : 'return 3'} ;; *) echo "systemctl $*" >> '${log}' ;; esac; }`,
		// the restart runs bounded (timeout → FAPOLICYD_SYSTEMCTL, a program: main resets PATH, and
		// timeout runs no shell function): this stand-in restarts — the rules dir read — or fails, or
		// hangs (restartHangs: a restart systemd never finishes); the limit is 2 s here, 300 s shipped
		`FAPOLICYD_SYSTEMCTL='${root}/systemctl'`,
		...(opts.restartHangs === true ? ['FAPOLICYD_RESTART_LIMIT=2'] : []),
		// fagenrules --load (C10 S4 F1): the SAME process rereads rules.d — at once (reloads), or as the
		// real daemon does, LATER: 0.3 s after the signal (late, review6 #2/#5: a probe right away, or 20
		// without the wait between them, still sees the old rules); or it is not
		// installed (missing: no function, none on PATH), fails, exits 0 and the daemon never reads
		// (ignored), or works once and then fails (once: the undo's load fails)
		// a program, not a function: the door runs it bounded (timeout runs no shell function)
		...(opts.fagenrules === 'missing'
			? [`FAPOLICYD_FAGENRULES='${root}/no_fagenrules'`]
			: [`FAPOLICYD_FAGENRULES='${root}/fagenrules'`]),
		...(opts.probeHangsAfterInit === true
			? []
			: [
					`fapolicyd_reads() { grep -Fq "allow perm=open dir=$(dirname "$1")/ : all" '${loaded}' || return 1; ${opts.vanish === true ? 'rm -f "$1"; ' : ''}${opts.staleVerdict === true ? `printf 'kept by an earlier init\\n' > "$STAGE/${INIT_RULE_KEPT_NAME}" && echo 'stale verdict planted' >> '${log}'; ` : ''}}`,
				]),
		`FAPOLICYD_RULES_DIR='${rules}'`,
	].join('\n');
	const state = (instance: string) => join(base, instance);
	const argsOf = (instance: string, flags: readonly string[]) => [
		instance,
		'--source',
		source,
		'--offline',
		zipPath,
		'--draft',
		draft,
		...flags,
	];
	const run = (instance: string, ...flags: string[]) =>
		runMain(base, argsOf(instance, flags), extra);
	/**
	 * The run, detached in a process group of its own (a terminal's foreground group) — under dash
	 * where there is one (Debian's /bin/sh): dash, unlike bash, runs no EXIT trap for a signal it
	 * does not trap, so it is the shell that shows whether INT is.
	 */
	const spawn = (instance: string, ...flags: string[]) =>
		Bun.spawn(mainArgv(argsOf(instance, flags), extra, DASH), {
			env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', T_BASE: base },
			stdout: 'pipe',
			stderr: 'pipe',
			detached: true,
		});
	/** The host as a snapshot: the tree under INIT_BASE, the rules dir, what fapolicyd read. */
	const seen = () => ({
		base: snapshot(base),
		rules: snapshot(rules),
		loaded: readFileSync(loaded, 'utf8'),
	});
	const said = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
	/** Every systemctl call but is-active, by the function or the program: a restart by any route. */
	const systemctlCalls = () => said().filter((line) => line.startsWith('systemctl '));
	/** fapolicyd reads the rules dir as it is now (a restart before the run). */
	const loadNow = () =>
		writeFileSync(
			loaded,
			readdirSync(rules)
				.sort()
				.map((name) => `${name}\n${readFileSync(join(rules, name), 'utf8')}`)
				.join(''),
		);
	loadNow();
	/**
	 * The run on a TERMINAL (Bun's pty), so main asks its confirmation. <answer> null: confirm_terminal
	 * stands in to print the question and decline; else the REAL confirm_terminal (discard_typed_ahead,
	 * its traps) is answered <answer> once the question shows. Waits (bounded) for the run to end AND
	 * for <until> on the screen; returns the screen and the status.
	 */
	const terminal = async (
		args: readonly string[],
		answer:
			| string
			| null
			| { readonly signal: 'SIGTERM' | 'SIGHUP'; readonly to?: 'group' | 'pid' },
		until: RegExp,
		shell = 'sh',
		endsWithinMs = 25000,
	): Promise<{ screen: string; code: number }> => {
		let screen = '';
		let sent = 0;
		const stub =
			answer === null ? `\nconfirm_terminal() { printf 'QUESTION<%s>\\n' "$1"; return 1; }` : '';
		// The answer goes THE INSTANT the question shows — from the terminal's own data callback, not
		// a poll: a stop must end the run whenever after the question it lands (2026-12-01: a stop in
		// the reader's fork-to-exec window was lost, the run waited for a line; install.sh no longer
		// relies on the reader receiving it). A Ctrl-C is the byte the
		// terminal turns into SIGINT for its foreground group; a TERM or a HUP (a dropped session) is
		// sent to that group (the run leads its own, on the pty).
		const proc: ReturnType<typeof Bun.spawn> = Bun.spawn(
			['/bin/sh', '-c', SESSION, 'session', ...mainArgv(args, `${extra}${stub}`, shell)],
			{
				env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', T_BASE: base },
				terminal: {
					cols: 400,
					rows: 50,
					data(term, bytes) {
						screen += new TextDecoder().decode(bytes);
						if (answer === null || sent !== 0 || !screen.includes('Continue? [y/N] ')) return;
						sent = Date.now();
						if (typeof answer === 'object')
							process.kill(answer.to === 'pid' ? runPid(proc.pid) : -proc.pid, answer.signal);
						else term.write(answer === '\x03' ? answer : `${answer}\n`);
					},
				},
			},
		);
		const timer = setTimeout(() => proc.kill('SIGKILL'), 30000);
		try {
			const deadline = Date.now() + 25000;
			if (answer !== null) {
				while (sent === 0) {
					if (Date.now() > deadline)
						throw new Error(`the question never came: ${JSON.stringify(screen)}`);
					await Bun.sleep(5);
				}
			}
			// bounded, and a run that outlives it is shown as it stands (its processes), not as a bare timeout
			const bound = Math.min(deadline, (sent || Date.now()) + endsWithinMs) - Date.now();
			const code = await Promise.race([
				proc.exited,
				Bun.sleep(Math.max(0, bound)).then(() => null),
			]);
			if (code === null)
				throw new Error(
					`the run did not end within ${endsWithinMs} ms of the answer: ${descendants(proc.pid).join(' / ')} — screen ${JSON.stringify(screen.slice(-300))}`,
				);
			while (!until.test(screen.replace(/\r/g, ''))) {
				if (Date.now() > deadline)
					throw new Error(`never shown ${until}: ${JSON.stringify(screen)}`);
				await Bun.sleep(20);
			}
			return { screen: screen.replace(/\r/g, ''), code };
		} finally {
			clearTimeout(timer);
			if (proc.exitCode === null) proc.kill('SIGKILL');
			proc.terminal?.close();
		}
	};
	/** The source run on a terminal, declined at the question (the screen). */
	const onTerminal = async (instance: string, ...flags: string[]): Promise<string> => {
		const ended = await terminal(
			argsOf(instance, flags),
			null,
			/declined: nothing was (run|extracted)/,
		);
		expect(ended.code).toBe(3);
		return ended.screen;
	};
	/** Main with other arguments than the source run's (a kit, a re-run). */
	const runWith = (args: readonly string[], more = '', timeout?: number) =>
		runMain(base, args, `${extra}\n${more}`, {}, timeout);
	return {
		root,
		base,
		rules,
		state,
		run,
		runWith,
		spawn,
		terminal,
		onTerminal,
		seen,
		said,
		systemctlCalls,
		env,
		loadNow,
		source,
		draft,
		zipPath,
		extra,
		argsOf,
	};
}

/**
 * The terminal's session, as an operator's login shell holds it: the run is its FOREGROUND child
 * (same group), and the session outlives the run — so a reader the run leaves behind is not ended
 * by the hang-up the kernel sends when a session leader exits (it would be, were the run the
 * leader, and a leftover could not be seen). Its traps are handlers (`:`), which a child does not
 * inherit (an ignored signal it would). Once the run ended, a process still in the group is said
 * on the screen (`LEFT ON THE TERMINAL:`) and the session ends 99; a group listing that failed
 * ends it 98 (`SESSION CHECK FAILED`); else it ends with the run's status.
 */
const SESSION = `trap : INT TERM HUP
"$@"; s=$?
left=''
for _ in 1 2 3 4 5 6 7 8 9 10; do
  # The group from ps (pgrep differs: macOS leaves out its ancestors, the session among them). The
  # session itself is always in its group: ps failing, or not listing it, is a check that did not
  # run — said and red (98), never read as "nothing left". The ps itself is the one member left out.
  # A ZOMBIE is not a process left on the terminal (install_host_runner_session.test.ts' rule: a
  # killed child of a reaping-less PID 1 — a container's init — sits as Z for ever; it reads nothing).
  if ! ps -A -o pid= -o pgid= -o stat= -o comm= >"\${TMPDIR:-/tmp}/dd_session.$$" || ! awk -v g="$$" '$1 == g && $2 == g { found = 1 } END { exit !found }' "\${TMPDIR:-/tmp}/dd_session.$$"; then
    printf '\nSESSION CHECK FAILED: ps did not list the session %s in its group\n' "$$"; rm -f "\${TMPDIR:-/tmp}/dd_session.$$"; exit 98
  fi
  if ! left=$(awk -v g="$$" '$2 == g && $1 != g && substr($3, 1, 1) != "Z" && substr($3, 1, 1) != "X" && $4 != "ps" && substr($4, length($4) - 2) != "/ps" { printf "%s ", $1 }' "\${TMPDIR:-/tmp}/dd_session.$$"); then
    printf '\nSESSION CHECK FAILED: the group of %s could not be read\n' "$$"; rm -f "\${TMPDIR:-/tmp}/dd_session.$$"; exit 98
  fi
  [ -z "$left" ] && break
  sleep 0.1
done
if [ -n "$left" ]; then printf '\nLEFT ON THE TERMINAL: %s\n' "$(ps -o pid=,command= -p "$(printf '%s' "$left" | tr ' ' ',' | sed 's/,$//')")"; rm -f "\${TMPDIR:-/tmp}/dd_session.$$"; exit 99; fi
rm -f "\${TMPDIR:-/tmp}/dd_session.$$"
exit "$s"`;

/** install.sh's own pid: the session's one child (a TERM or HUP sent to it ALONE). */
function runPid(session: number): number {
	const child = spawnSync('pgrep', ['-P', String(session)], { encoding: 'utf8' })
		.stdout.trim()
		.split('\n')[0];
	if (!child) throw new Error(`no run under the session ${session}`);
	return Number(child);
}

/** The processes under <pid> (itself first): `pid command`, from ps. */
function descendants(pid: number): string[] {
	const rows = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
		.stdout.split('\n')
		.map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
		.filter((row) => row !== null);
	const ids = new Set([String(pid)]);
	for (let grew = true; grew; ) {
		grew = false;
		for (const row of rows)
			if (ids.has(row[2] as string) && !ids.has(row[1] as string)) {
				ids.add(row[1] as string);
				grew = true;
			}
	}
	return rows
		.filter((row) => ids.has(row[1] as string))
		.map((row) => `${row[1]} ${(row[3] as string).slice(0, 80)}`);
}

// C11 S4b F5, option A (a deliberate contract edit, beta9 2026-12-01): the status-2 re-run line is
// INIT's, in its own voice, on the exec and the child path alike (init/rerun_args.ts); install.sh's
// own 'install.sh: init refused this command …' line and its sh builder are gone.
const REFUSED =
	'provision init: this command was refused (what it named is above): correct it after --, then run it again';
const SH_REFUSED = 'install.sh: init refused this command';
const WITHOUT_DECIDE =
	'the command below is this one without --decide: the run asks those questions instead';
/** The re-run line of main run with <args> from this cwd (its $0 is `sh`: mainArgv), safe words only. */
const rerunLine = (args: readonly string[]) => rerunLineOf(realpathSync(process.cwd()), 'sh', args);

/** The digest main asks for (no terminal): taken from its own refusal — a refusal that, too, must leave nothing. */
function digestOf(h: ReturnType<typeof host>, instance: string): string {
	const before = h.seen();
	const refused = h.run(instance, '--', '--questions');
	expect(refused.code, refused.err).toBe(3);
	const match = /--source-digest ([0-9a-f]{64})/.exec(refused.err);
	expect(match, refused.err).not.toBeNull();
	expect(h.seen()).toEqual(before); // a refusal half-way leaves nothing either
	return (match as RegExpExecArray)[1] as string;
}

/**
 * The same digest, by install.sh's OWN tree_digest (library mode) over the host's source: the fixture's
 * source holds exactly the manifest's paths, so main's staged copy is this tree. One process, no refused
 * run (digestOf's refusal-leaves-nothing is proved by every other caller) — for a test whose budget is
 * its fapolicyd waits. A digest that drifted from main's is loud: the run refuses it (status 3).
 */
function treeDigestOf(h: ReturnType<typeof host>): string {
	const run = spawnSync(
		'/bin/sh',
		['-c', 'script=$1; dir=$2; set -- --lib; . "$script"; resolve_sha256; tree_digest "$dir"', 'sh', INSTALL_SH, h.source],
		{ encoding: 'utf8', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' } },
	);
	expect(run.status, run.stderr).toBe(0);
	const digest = run.stdout.trim();
	expect(digest).toMatch(/^[0-9a-f]{64}$/);
	return digest;
}

describe('install.sh --questions changes nothing on the host (C9 #5)', () => {
	test('a first run on a host where fapolicyd runs: init asked as a child; then INIT_BASE, the rules and what fapolicyd read are as before', () => {
		const h = host({ fapolicyd: true });
		const before = h.seen();
		expect(before.base).toEqual(['(absent)']);
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--questions');
		expect(run.code, run.err).toBe(0);
		// it DID run: the stand-in init with --questions, from the run's own stage, HOME inside it
		const ran = h.said().filter((line) => line.startsWith('init '));
		expect(ran).toHaveLength(1);
		const [, home, cwd] = /^init HOME=(\S+) cwd=(\S+) /.exec(ran[0] as string) ?? [];
		expect(cwd).toMatch(new RegExp(`^${h.state('museo')}/questions\\.\\d+$`));
		expect(home).toBe(`${cwd}/home`);
		expect(ran[0]).toContain(' init museo ');
		expect(ran[0]).toContain('--questions');
		// fapolicyd read the rule for the staged Bun, then the rules as they were — WITHOUT a restart
		// (C10 S4 F1: MainPID changed twice): fagenrules --load, the same process rereads rules.d
		expect(h.said().filter((line) => line === 'reloaded')).toHaveLength(2);
		expect(h.said()).not.toContain('restarted');
		expect(h.systemctlCalls()).toEqual([]);
		expect(run.out).toContain(
			'had fapolicyd read it without a restart (fagenrules --load); --questions puts the rules back as they were',
		);
		expect(run.err).toContain(
			'and fapolicyd has read its rules again, without a restart (fagenrules --load)',
		);
		expect(h.seen()).toEqual(before);
	});

	// review6 #2/#5: the real daemon rereads AFTER fagenrules returns — the probe loop waits for it,
	// never restarting on the first denied probe.
	test('fagenrules late (the daemon rereads on a later probe): read without a restart, both ways; everything as before', () => {
		const h = host({ fapolicyd: true, fagenrules: 'late' });
		const before = h.seen();
		const run = h.run('museo', '--source-digest', treeDigestOf(h), '--', '--questions');
		expect(run.code, run.err).toBe(0);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
		expect(h.said().filter((line) => line === 'reloaded')).toHaveLength(2);
		expect(h.said()).not.toContain('restarted');
		expect(h.systemctlCalls()).toEqual([]);
		expect(run.out).toContain('had fapolicyd read it without a restart (fagenrules --load)');
		expect(run.err).toContain(
			'and fapolicyd has read its rules again, without a restart (fagenrules --load)',
		);
		expect(h.seen()).toEqual(before);
	});

	// C10 S4 F1: a restart only where the reload does not make fapolicyd read the file — said so; and
	// review6 #1/#7: once the setup needed a restart, the undo restarts too — EVERY case ends as before.
	for (const how of ['missing', 'fails', 'ignored'] as const) {
		test(`fagenrules ${how}: the staged Bun's rule read by a restart, the rules as they were by another; everything as before`, () => {
			const h = host({ fapolicyd: true, fagenrules: how });
			const before = h.seen();
			const run = h.run('museo', '--source-digest', digestOf(h, 'museo'), '--', '--questions');
			expect(run.code, run.err).toBe(0);
			expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
			expect(run.out).toContain(
				'RESTARTED fapolicyd to read it (fagenrules --load did not make it read the file)',
			);
			expect(h.said().filter((line) => line === 'restarted')).toHaveLength(2);
			expect(h.systemctlCalls()).toEqual(Array(2).fill('systemctl try-restart fapolicyd'));
			// ignored: tried once at the setup only — the undo does not trust it again
			expect(h.said().filter((line) => line === 'fagenrules ignored')).toHaveLength(
				how === 'ignored' ? 1 : 0,
			);
			expect(run.err).toContain(
				'and fapolicyd was RESTARTED to read its rules again (fagenrules --load did not make it read them)',
			);
			expect(h.seen()).toEqual(before);
		}, 30000);
	}

	// review6 #3/#6: the restart fails too — the setup dies saying so (and everything is put back);
	// an undo whose loads both fail says the daemon may still let the run's Bun run, and a remedy
	// that is not the step that just failed.
	test('fagenrules and the restart both fail at the setup: refused, said, everything as before', () => {
		const h = host({ fapolicyd: true, fagenrules: 'fails', restartFails: true });
		const before = h.seen();
		const run = h.run('museo', '--source-digest', digestOf(h, 'museo'), '--', '--questions');
		expect(run.code).toBe(3);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(0);
		expect(run.err).toMatch(
			/install\.sh: fapolicyd did not read \S+40-dedalo-pubhost-init-museo\.rules: fagenrules --load did not make it, and it did not restart — read why: systemctl status fapolicyd; fagenrules --check/,
		);
		expect(run.err).toContain(
			"but fapolicyd did not read its rules again: it may still let this run's Bun run. As root: systemctl restart fapolicyd — and read why it did not: systemctl status fapolicyd; fagenrules --check",
		);
		expect(h.seen()).toEqual(before);
	});

	// review7 #2: the setup reloaded; at the undo the reload fails (once) or exits 0 and is never
	// answered (onceThenIgnored: the deny probe times out) — a restart, said, and everything as before.
	for (const how of ['once', 'onceThenIgnored'] as const) {
		test(`the undo's reload ${how === 'once' ? 'fails' : 'is never answered'}: fapolicyd restarted for the putting back, said; everything as before`, () => {
			const h = host({ fapolicyd: true, fagenrules: how });
			const before = h.seen();
			const run = h.run('museo', '--source-digest', digestOf(h, 'museo'), '--', '--questions');
			expect(run.code, run.err).toBe(0);
			expect(run.out).toContain('had fapolicyd read it without a restart (fagenrules --load)');
			expect(h.said().filter((line) => line === 'reloaded')).toHaveLength(1);
			expect(h.said().filter((line) => line === 'restarted')).toHaveLength(1);
			expect(h.systemctlCalls()).toEqual(Array(1).fill('systemctl try-restart fapolicyd'));
			expect(run.err).toContain(
				'is as it was, and fapolicyd was RESTARTED to read its rules again (fagenrules --load did not make it read them)',
			);
			expect(h.seen()).toEqual(before);
		}, 30000);
	}

	// review7 #3: the undo probes inside the EXIT trap — a probe that never answers is stopped by its
	// bound (5 s, then KILL), the run ends, the line says the reread is NOT confirmed with the remedy,
	// and the host is as before. Unbounded, the 20 probes would hang ~10 min (the leg's bound is 25 s).
	test('the undo\'s probe never answers: stopped by its bound, the run ends, "not confirmed" + the remedy; everything as before', () => {
		const h = host({ fapolicyd: true, probeHangsAfterInit: true });
		const before = h.seen();
		const digest = digestOf(h, 'museo');
		const started = Date.now();
		const run = h.runWith(
			h.argsOf('museo', ['--source-digest', digest, '--', '--questions']),
			'',
			25000,
		);
		const took = Date.now() - started;
		expect(took).toBeLessThan(20000);
		expect(run.code, run.err).toBe(0);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
		expect(run.out).toContain('had fapolicyd read it without a restart (fagenrules --load)');
		expect(run.err).toContain(
			'is as it was, and fapolicyd was told to read its rules again (fagenrules --load), but that it did is NOT confirmed: the check did not answer within 5 s. As root, to be sure: systemctl restart fapolicyd — and read why the check hung: systemctl status fapolicyd; ausearch -m fanotify -ts recent',
		);
		expect(h.said()).not.toContain('restarted');
		expect(h.systemctlCalls()).toEqual([]);
		expect(h.seen()).toEqual(before);
	}, 30000);

	// the restart is bounded like the work system's installer's (FAPOLICYD_RESTART_LIMIT, 300 s
	// shipped, 2 s here): a restart that never finishes stops the setup, saying so; the undo's own
	// restart is bounded too, says "NOT confirmed" with the remedy; the host as before.
	test('a restart that never finishes: bounded at the setup (refused, said) and at the undo (not confirmed, said); everything as before', () => {
		const h = host({ fapolicyd: true, fagenrules: 'fails', restartHangs: true });
		const before = h.seen();
		const digest = digestOf(h, 'museo');
		const started = Date.now();
		const run = h.runWith(
			h.argsOf('museo', ['--source-digest', digest, '--', '--questions']),
			'',
			25000,
		);
		expect(Date.now() - started).toBeLessThan(15000);
		expect(run.code, run.err).toBe(3);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(0);
		expect(h.said().filter((line) => line === 'restart hangs')).toHaveLength(2);
		expect(run.err).toMatch(
			/install\.sh: fapolicyd did not read \S+40-dedalo-pubhost-init-museo\.rules: fagenrules --load did not make it, and its restart did not finish within 2 s \(whether it read the file is NOT confirmed\) — read why: systemctl status fapolicyd; journalctl -u fapolicyd; fagenrules --check/,
		);
		expect(run.err).toContain(
			"is as it was, but fapolicyd's restart did not finish within 2 s: that it read its rules again is NOT confirmed, and it may still let this run's Bun run. As root: systemctl restart fapolicyd — and read why: systemctl status fapolicyd; journalctl -u fapolicyd",
		);
		expect(h.seen()).toEqual(before);
	}, 30000);

	test('the undo cannot load the rules (fagenrules fails, the restart fails): the files as before, the daemon said to still hold them, the remedy a restart', () => {
		const h = host({ fapolicyd: true, fagenrules: 'once', restartFails: true });
		const before = h.seen();
		const run = h.run('museo', '--source-digest', digestOf(h, 'museo'), '--', '--questions');
		expect(run.code, run.err).toBe(0);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
		expect(run.err).toContain(
			"is as it was, but fapolicyd did not read its rules again: it may still let this run's Bun run. As root: systemctl restart fapolicyd — and read why it did not: systemctl status fapolicyd; fagenrules --check",
		);
		const after = h.seen();
		expect({ base: after.base, rules: after.rules }).toEqual({
			base: before.base,
			rules: before.rules,
		});
		// what the daemon holds is the run's rule — exactly what the line says
		expect(after.loaded).toContain('40-dedalo-pubhost-init-museo.rules');
	});

	test("an instance with a state already (an earlier run's stage, lock, kept answers): every file as it was, the earlier stage untouched", () => {
		const h = host({ fapolicyd: false });
		const state = h.state('museo');
		mkdirSync(join(state, STAGE_DIR_NAME, 'source'), { recursive: true, mode: 0o700 });
		chmodSync(h.base, 0o700);
		chmodSync(state, 0o700);
		writeFileSync(join(state, STAGE_DIR_NAME, 'source', 'kept.ts'), 'an earlier run staged this\n');
		writeFileSync(join(state, INSTALL_LOCK_NAME), '');
		writeFileSync(join(state, 'answers_pending.json'), '{"v":1}\n', { mode: 0o600 });
		const before = h.seen();
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--questions');
		expect(run.code, run.err).toBe(0);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
		expect(h.said()).not.toContain('restarted'); // fapolicyd not running: never restarted
		expect(h.systemctlCalls()).toEqual([]);
		expect(h.seen()).toEqual(before);
	});

	test('a rule file a dead run left: put back byte for byte, and fapolicyd reads the rules as they were', () => {
		const h = host({ fapolicyd: true });
		const left = join(h.rules, '40-dedalo-pubhost-init-museo.rules');
		writeFileSync(
			left,
			'# dedalo-fapolicyd-rules: pubhost-init-museo\nallow perm=execute all : dir=/elsewhere/\n',
		);
		h.loadNow(); // the dead run had fapolicyd read it
		const before = h.seen();
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--questions');
		expect(run.code, run.err).toBe(0);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
		expect(h.seen()).toEqual(before);
	});

	test('init fails: its status kept, everything undone all the same', () => {
		const h = host({ fapolicyd: true, initExit: 4 });
		const before = h.seen();
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--questions');
		expect(run.code).toBe(4);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
		expect(h.seen()).toEqual(before);
	});

	// review8 #3/#14: every way out undoes — Ctrl-C, a TERM (systemctl stop, kill) and a HUP (an ssh
	// session dropped). Under dash only: bash runs the EXIT trap for an untrapped signal anyway.
	for (const [signal, status] of [
		['SIGINT', 130],
		['SIGTERM', 143],
		['SIGHUP', 129],
	] as const) {
		test.if(HAS_DASH)(
			`${signal} while init lists the questions: the run ends ${status}, everything undone (dash; skipped without /bin/dash: bash runs the EXIT trap for an untrapped signal, so it cannot show one is trapped)`,
			async () => {
				const h = host({ fapolicyd: true, hang: true });
				const before = h.seen();
				const digest = digestOf(h, 'museo');
				const child = h.spawn('museo', '--source-digest', digest, '--', '--questions');
				const kill = () => {
					try {
						process.kill(-child.pid, 'SIGKILL');
					} catch {
						// ESRCH: the group is gone
					}
				};
				try {
					const until = Date.now() + 15000;
					while (!h.said().includes('hanging') && Date.now() < until) await Bun.sleep(20);
					expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
					expect(h.said()).toContain('hanging'); // init is the sleeping process now: the signal reaches it, not a shell
					process.kill(-child.pid, signal); // the whole foreground group, as a terminal or a session end does
					// at the deadline: where every process of the group stands, in the failure itself
					let stuck = '';
					const timer = setTimeout(() => {
						stuck = spawnSync(
							'ps',
							['-o', 'pid,ppid,stat,etime,command', '-g', String(child.pid)],
							{ encoding: 'utf8' },
						).stdout;
						kill();
					}, 10000);
					const code = await child.exited;
					clearTimeout(timer);
					expect({ code, stuck }).toEqual({ code: status, stuck: '' });
					// nothing of the run outlives it (init, a sleep of its own)
					expect(() => process.kill(-child.pid, 0)).toThrow();
					expect(h.seen()).toEqual(before);
				} finally {
					kill();
				}
			},
			30000,
		);
	}

	// C9 #7: --questions still asks before it runs the code as root (the real risk), and says what it does.
	test('on a terminal the source is confirmed all the same; under --questions the question says it only lists, changing nothing', async () => {
		const h = host({ fapolicyd: false });
		const before = h.seen();
		const asked = (screen: string) => /QUESTION<([^>]*)>/.exec(screen)?.[1];
		const listing = await h.onTerminal('museo', '--', '--questions');
		expect(asked(listing)).toMatch(
			new RegExp(
				`^Code from ${h.source} \\(digest [0-9a-f]{64}\\) will run as root to list the questions; it changes nothing on this host \\(what it stages is removed when it ends\\)\\. Continue\\? \\[y/N\\] $`,
			),
		);
		expect(listing).toContain('declined: nothing was run');
		expect(h.seen()).toEqual(before);
		const installing = await h.onTerminal('museo', '--', '--dry-run');
		expect(asked(installing)).toMatch(
			new RegExp(
				`^Code from ${h.source} \\(digest [0-9a-f]{64}\\) will run as root\\. Continue\\? \\[y/N\\] $`,
			),
		);
	}, 60000);

	// review9 #1-#3: the kit's question too, by outcome (any file: the question comes before extraction).
	test('on a terminal the kit is confirmed all the same; under --questions its question says it only lists, changing nothing', async () => {
		const h = host({ fapolicyd: false });
		const kit = join(h.root, 'museo-kit.tar.gz');
		writeFileSync(kit, 'not looked into before the question\n');
		const sha = sha256Hex(new Uint8Array(readFileSync(kit)));
		const before = h.seen();
		const asked = (screen: string) => /QUESTION<([^>]*)>/.exec(screen)?.[1];
		const listing = await h.terminal(
			['museo', '--kit', kit, '--', '--questions'],
			null,
			/declined: nothing was extracted/,
		);
		expect(listing.code).toBe(3);
		expect(asked(listing.screen)).toBe(
			`Kit ${kit} (sha256 ${sha}): compare it with the sha256 the work host printed. Its code will run as root to list the questions; it changes nothing on this host (what it stages is removed when it ends). Continue? [y/N] `,
		);
		expect(h.seen()).toEqual(before);
		const installing = await h.terminal(
			['museo', '--kit', kit, '--', '--dry-run'],
			null,
			/declined: nothing was extracted/,
		);
		expect(installing.code).toBe(3);
		expect(asked(installing.screen)).toBe(
			`Kit ${kit} (sha256 ${sha}): compare it with the sha256 the work host printed. Its code will run as root. Continue? [y/N] `,
		);
	}, 60000);

	// review8 #8: the digest confirmed AT A TERMINAL (the real confirm_terminal → discard_typed_ahead,
	// which sets and lifts its own traps): the undo is still armed after it.
	test('the digest confirmed at a terminal: init runs, then everything is undone', async () => {
		const h = host({ fapolicyd: true });
		const before = h.seen();
		const ended = await h.terminal(
			h.argsOf('museo', ['--', '--questions']),
			'y',
			/fapolicyd has read its rules again/,
		);
		expect(ended.code, ended.screen).toBe(0);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
		expect(h.seen()).toEqual(before);
	}, 60000);

	// review8 #8: discard_typed_ahead sets and lifts its own traps; under a --questions run it hands
	// back the undo's (on a terminal: without one it returns before touching any).
	test("after discard_typed_ahead on a terminal the undo's traps are armed again (EXIT, INT, TERM, HUP)", async () => {
		let screen = '';
		const proc = Bun.spawn(
			[
				'sh',
				'-c',
				'script=$0; set -- --lib; . "$script"; Q_ARMED=1; arm_exit; discard_typed_ahead; echo TRAPS-BEGIN; trap; echo TRAPS-END',
				INSTALL_SH,
			],
			{
				env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
				terminal: {
					cols: 200,
					rows: 50,
					data(_terminal, bytes) {
						screen += new TextDecoder().decode(bytes);
					},
				},
			},
		);
		const timer = setTimeout(() => proc.kill('SIGKILL'), 15000);
		try {
			await proc.exited;
			const deadline = Date.now() + 10000;
			while (!screen.includes('TRAPS-END') && Date.now() < deadline) await Bun.sleep(20);
			const traps =
				(screen.replace(/\r/g, '').split('TRAPS-BEGIN\n')[1] ?? '').split('TRAPS-END')[0] ?? '';
			expect(traps).toMatch(/trap -- '?on_exit'? EXIT/);
			expect(traps).toMatch(/trap -- 'exit 130' (SIG)?INT/);
			expect(traps).toMatch(/trap -- 'exit 143' (SIG)?TERM/);
			expect(traps).toMatch(/trap -- 'exit 129' (SIG)?HUP/);
		} finally {
			clearTimeout(timer);
			proc.terminal?.close();
		}
	}, 30000);

	// review8 #4/#6: INIT_BASE is every instance's. Another instance's run (its own lock) puts its
	// state there while this one lists: it survives, and so does INIT_BASE, said.
	test("another instance appears under INIT_BASE during the listing: its state survives; only this run's is gone", () => {
		const h = host({
			fapolicyd: true,
			meanwhile: (base) =>
				`mkdir -m 0700 '${base}/archive' && printf 'j\\n' > '${base}/archive/journal.jsonl'`,
		});
		expect(h.seen().base).toEqual(['(absent)']);
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--questions');
		expect(run.code, run.err).toBe(0);
		expect(snapshot(h.base)).toEqual([
			'D archive 700',
			`F archive/journal.jsonl 600 ${createHash('sha256').update('j\n').digest('hex')}`,
		]);
		expect(run.err).toContain(
			`--questions left ${h.base}: another instance has its state there now`,
		);
	});

	// review8 #4/#6: what another process puts in the state dir this run made is not this run's.
	test('something else put in the state dir this run made: kept, and said', () => {
		const h = host({
			fapolicyd: false,
			meanwhile: (base) => `printf 'x' > '${base}/museo/other.lock'`,
		});
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--questions');
		expect(run.code, run.err).toBe(0);
		expect(snapshot(h.base).map((row) => row.split(' ').slice(0, 2).join(' '))).toEqual([
			'D museo',
			'F museo/other.lock',
		]);
		expect(run.err).toContain(
			`--questions left ${h.state('museo')}: it holds what another process put there (other.lock)`,
		);
	});

	// review8 #7: INIT_BASE there (another instance), this instance's state not: as before, byte for byte.
	test('a host serving another instance: INIT_BASE and that instance as they were, no state left for this one', () => {
		const h = host({ fapolicyd: true });
		otherInstance(h.base, 'archive');
		const before = h.seen();
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--questions');
		expect(run.code, run.err).toBe(0);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
		expect(h.seen()).toEqual(before);
		expect(run.err).not.toContain('--questions left');
	});

	// review8 #5 / review10 #1: a run of THIS instance holds the install lock: the listing is refused
	// and undoes nothing — not even what the holder writes into its state as this run is refused (the
	// flock stand-in: the holder's write, then the refusal).
	test('the install lock held by another run of this instance: exit 3, its state untouched, what it writes meanwhile kept', async () => {
		const h = host({ fapolicyd: true });
		const state = h.state('museo');
		otherInstance(h.base, 'museo'); // its state, lock file, journal and stage
		const before = h.seen();
		const release = await holdLock(join(state, INSTALL_LOCK_NAME));
		try {
			const run = h.runWith(
				h.argsOf('museo', ['--', '--questions']),
				`flock() { printf 'holder\\n' > '${state}/holder.new'; return 1; }`,
			);
			expect(run.code).toBe(3);
			expect(run.err).toContain('another install.sh (or its init) is running for this instance');
			expect(readFileSync(join(state, 'holder.new'), 'utf8')).toBe('holder\n');
			const after = h.seen();
			const entry = after.base.filter((row) => row.startsWith('F museo/holder.new '));
			expect(entry).toEqual([
				expect.stringMatching(
					new RegExp(` ${createHash('sha256').update('holder\n').digest('hex')}$`),
				),
			]);
			expect({
				...after,
				base: after.base.filter((row) => !row.startsWith('F museo/holder.new ')),
			}).toEqual(before);
		} finally {
			await release();
		}
	});

	// review10 #6: a --questions run of this instance ends as this run takes the state: it removes its
	// lock file, then its state dir (and INIT_BASE, when it made that too), still holding the lock —
	// under this run, between root_dir's look and the lock's open. Taken again from the top: the run
	// completes, and what it made is undone in turn.
	for (const [what, at, vanish, after] of [
		['the state dir', 'state', 'state', []],
		['the state dir and INIT_BASE', 'base', 'base', ['(absent)']],
	] as const satisfies readonly (readonly [
		string,
		'state' | 'base',
		'state' | 'base',
		readonly string[],
	])[]) {
		test(`${what} removed under the run as it takes the lock (a --questions run that made it just ended): taken again, the run completes`, () => {
			const h = host({ fapolicyd: false });
			const state = h.state('museo');
			mkdirSync(state, { recursive: true, mode: 0o700 });
			chmodSync(h.base, 0o700);
			writeFileSync(join(state, INSTALL_LOCK_NAME), '');
			const done = join(h.root, 'ended');
			const target = at === 'state' ? state : h.base;
			const remove = `rm -f '${state}/${INSTALL_LOCK_NAME}'; rmdir '${state}'${vanish === 'base' ? `; rmdir '${h.base}'` : ''}`;
			// root_dir's own stat of <target>, answered; then the ending run's removal (once).
			const hook = `${(LOCK_IDENTITY_SHIMS.split('\n')[0] as string).replace(/^stat\(\)/, 'shim_stat()')}
stat() { _hooked=$(shim_stat "$@"); _rc=$?; if [ "$3" = '${target}' ] && [ ! -e '${done}' ]; then : > '${done}'; ${remove}; fi; [ -z "$_hooked" ] || printf '%s\\n' "$_hooked"; return $_rc; }`;
			const digest = digestOf(h, 'museo');
			expect(existsSync(done)).toBe(false);
			const run = h.runWith(
				h.argsOf('museo', ['--source-digest', digest, '--', '--questions']),
				hook,
			);
			expect(run.code, run.err).toBe(0);
			expect(existsSync(done)).toBe(true);
			expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
			expect(run.err).not.toContain('went away');
			expect(h.seen().base).toEqual([...after]);
		});
	}

	/** flock(2) on the inherited fd 9, after <before> (shell) — util-linux flock's own call, on every host. */
	const flockAfter = (before: string) =>
		`flock() { ${before}; perl -MFcntl=:flock -e 'open(my $h, "<&=", 9) or exit 1; flock($h, LOCK_EX|LOCK_NB) ? exit 0 : exit 1'; }`;

	// review12 #3: what this run made on ANY turn is undone — INIT_BASE made on the first turn, found
	// there (its own) on the second.
	test('INIT_BASE made on the first turn, the state dir and lock removed under it: taken again, and INIT_BASE removed at the end', () => {
		const h = host({ fapolicyd: false });
		const state = h.state('museo');
		const done = join(h.root, 'ended');
		const hook = flockAfter(
			`if [ ! -e '${done}' ]; then : > '${done}'; rm -f '${state}/${INSTALL_LOCK_NAME}'; rmdir '${state}'; fi`,
		);
		const digest = digestOf(h, 'museo');
		expect(h.seen().base).toEqual(['(absent)']);
		const run = h.runWith(
			h.argsOf('museo', ['--source-digest', digest, '--', '--questions']),
			hook,
		);
		expect(run.code, run.err).toBe(0);
		expect(existsSync(done)).toBe(true);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
		expect(h.seen().base).toEqual(['(absent)']);
		expect(run.err).not.toContain('--questions left');
	});

	// review12 #2/#8: the lock file replaced every time it is locked — after 3 turns the run ends,
	// init never started, the host as it was.
	test('the lock file replaced every time it is locked: exit 3 after 3 turns, init never started, nothing changed', () => {
		const h = host({ fapolicyd: true });
		const state = h.state('museo');
		otherInstance(h.base, 'museo');
		const lock = join(state, INSTALL_LOCK_NAME);
		const hook = flockAfter(`cp -p '${lock}' '${lock}.x' && mv -f '${lock}.x' '${lock}'`);
		const digest = digestOf(h, 'museo');
		const before = h.seen();
		const run = runMain(
			h.base,
			h.argsOf('museo', ['--source-digest', digest, '--', '--questions']),
			`${h.extra}\n${hook}`,
			{},
			20000,
		);
		expect(run.code, run.err).toBe(3);
		expect(run.err).toBe(
			`install.sh: ${state} or its install lock went away 3 times as this run took it (runs of this instance starting and ending together): run install.sh again\n`,
		);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(0);
		expect(h.seen()).toEqual(before);
	});

	// review8 #12: the lock before the stage is cleared, by outcome — a run that installs, refused at
	// the lock, never clears the stage the holder's init reads.
	test('a run that installs, refused at the install lock: the stage of the run holding it is left as it is', async () => {
		const h = host({ fapolicyd: false });
		const state = h.state('museo');
		otherInstance(h.base, 'museo');
		const before = h.seen();
		const release = await holdLock(join(state, INSTALL_LOCK_NAME));
		try {
			const run = h.run('museo', '--', '--dry-run');
			expect(run.code).toBe(3);
			expect(run.err).toContain('another install.sh (or its init) is running for this instance');
			expect(readFileSync(join(state, STAGE_DIR_NAME, 'staged.ts'), 'utf8')).toBe('its stage\n');
			expect(h.seen()).toEqual(before);
		} finally {
			await release();
		}
	});

	// review8 #1/#2/#9: a re-run (the INSTALLED Bun) whose instance rule file fapolicyd has not loaded:
	// loading it would change the host — refused, nothing restarted, nothing left.
	test('a re-run whose instance rule file fapolicyd has not loaded: refused, fapolicyd not restarted, nothing left', () => {
		const h = host({ fapolicyd: true });
		const state = h.state('museo');
		otherInstance(h.base, 'museo');
		const bun = join(h.root, 'opt', 'bun');
		mkdirSync(bun, { recursive: true });
		writeFileSync(join(bun, 'bun'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
		chmodSync(join(bun, 'bun'), 0o755);
		const agent = join(h.root, 'opt', 'agent');
		mkdirSync(agent, { recursive: true });
		const decl = declare(h.root, 'museo', join(bun, 'bun'), agent);
		writeFileSync(
			join(h.rules, '40-dedalo-pubhost-museo.rules'),
			'# dedalo-fapolicyd-rules: pubhost-museo\nallow perm=execute all : dir=/opt/x/\n',
		);
		const before = h.seen();
		const run = h.runWith(
			['museo', '--draft', h.draft, '--', '--questions'],
			// the tree is this uid's: the re-run trust walk (RCZ-053) judges it as root's
			`trusted_chain() { :; }\nTREE_OWNER_UID=${process.getuid?.()}\n${decl}`,
		);
		expect(run.code).toBe(3);
		expect(run.err).toContain('loading it changes this host, which --questions never does');
		expect(h.said()).not.toContain('restarted');
		expect(h.systemctlCalls()).toEqual([]);
		expect(h.seen()).toEqual(before);
	});

	/*
	 * RCZ-053 (owner ruling 2026-12-16): a re-run runs root's own copy of install.sh, which walks the
	 * installed agent tree in shell BEFORE Bun starts: any entry not root's (TREE_OWNER_UID: this uid
	 * stands for root here), group/other-writable, or a symlink that leaves the tree refuses it whole
	 * — the stand-in Bun never runs. A clean tree runs it (the walk is not a blanket refusal).
	 */
	/*
	 * Q10 (owner ruling 2026-12-17): the manual install's last step, `sh <agent_dir>/deploy/install.sh
	 * <instance> --keep`, writes what init.keep_ref keeps for a re-run — root's kept install.sh, root
	 * 0600 (no rerun.env: Q12) — only after the same trust walk of the declared bun_bin/agent_dir.
	 * Review finding 8: a later --keep REFRESHES a copy whose bytes differ (old/new sha256 printed),
	 * leaves an identical one alone (said so); finding 6: the copy is written whole (its last line the
	 * trailer) and durable (synced before the rename, the directory after). TREE_OWNER_UID/the stat
	 * shim: this uid stands for root; trusted_chain has its own legs (`the paths root is told to run`).
	 */
	describe('--keep: the manual install keeps root\'s install.sh (Q10)', () => {
		// Darwin's sync ignores its argument and flushes every disk (seconds a call): a no-op there; on
		// Linux (CI) coreutils' own runs, fsync of the named file. The order leg logs its calls.
		const DARWIN_SYNC = process.platform === 'linux' ? '' : 'sync() { :; }';
		const sha = (text: string) => createHash('sha256').update(text).digest('hex');
		const agentScript = (body = "# the agent tree's install.sh") => `#!/bin/sh\n${body}\n${TRAILER}\n`;
		const keep = (plant: (agent: string) => void = () => {}, times = 1, between: (agent: string, run: number) => void = () => {}, more = '') => {
			const h = host({ fapolicyd: false });
			const root = realpathSync(h.root);
			const agent = join(root, 'opt', 'agent');
			mkdirSync(join(agent, 'deploy'), { recursive: true });
			mkdirSync(join(agent, 'src', 'provision'), { recursive: true });
			writeFileSync(join(agent, 'deploy', 'install.sh'), agentScript(), { mode: 0o644 });
			writeFileSync(join(agent, 'src', 'provision', 'cli.ts'), 'export {};\n', { mode: 0o644 });
			const bun = join(root, 'opt', 'bun', 'bun');
			mkdirSync(join(root, 'opt', 'bun'), { recursive: true });
			writeFileSync(bun, '#!/bin/sh\ntouch bun_ran\n', { mode: 0o755 });
			const etc = join(root, 'etc');
			mkdirSync(etc);
			writeFileSync(join(etc, 'museo.json'), `{\n  "instance": "museo",\n  "agent_dir": "${agent}",\n  "bun_bin": "${bun}"\n}\n`, { mode: 0o644 });
			plant(agent);
			const extra = `trusted_chain() { :; }\nTREE_OWNER_UID=${process.getuid?.()}\nCONFIG_BASE='${etc}'\nscript_path() { printf '%s\\n' '${agent}/deploy/install.sh'; }\n${DARWIN_SYNC}\n${more}`;
			const runs = Array.from({ length: times }, (_, run) => {
				between(agent, run);
				return h.runWith(['museo', '--keep'], extra);
			});
			const state = join(h.base, 'museo');
			return { runs, agent, bun, state, kept: join(state, 'kept', 'install.sh'), rerunEnv: join(state, 'rerun.env') };
		};
		const meta = (path: string) => {
			const st = lstatSync(path);
			return `${st.uid} ${(st.mode & 0o7777).toString(8)}`;
		};

		test('a clean tree: kept/install.sh (agent_dir\'s own bytes), root 0600, and no rerun.env (Q12); no Bun runs', () => {
			const { runs, agent, kept, rerunEnv, state } = keep();
			expect(runs[0]?.err).toBe('');
			expect(runs[0]?.code).toBe(0);
			expect(readFileSync(kept, 'utf8')).toBe(readFileSync(join(agent, 'deploy', 'install.sh'), 'utf8'));
			expect(existsSync(rerunEnv)).toBe(false);
			expect(meta(kept)).toBe(`${process.getuid?.()} 600`);
			expect(meta(state)).toBe(`${process.getuid?.()} 700`);
			expect(runs[0]?.out).toContain(`from now on, provision apply: sh ${kept} museo apply`);
			expect(existsSync(join(state, 'bun_ran'))).toBe(false);
		});

		test('an untrusted tree is refused before anything is written', () => {
			const { runs, kept, rerunEnv, state } = keep(agent => chmodSync(join(agent, 'src', 'provision', 'cli.ts'), 0o664));
			expect(runs[0]?.code).toBe(3);
			expect(runs[0]?.err).toContain('cli.ts is group- or other-writable (re-run trust)');
			expect(existsSync(kept)).toBe(false);
			expect(existsSync(rerunEnv)).toBe(false);
			expect(existsSync(state)).toBe(false);
		});

		test('a second --keep with the same bytes changes nothing and says so (finding 8)', () => {
			const { runs, kept } = keep(undefined, 2);
			expect(runs[0]?.code).toBe(0);
			const before = [readFileSync(kept, 'utf8'), lstatSync(kept).mtimeMs];
			expect(runs[1]?.code).toBe(0);
			expect(runs[1]?.out).toContain(`the kept copy ${kept} is already agent_dir's install.sh (sha256 ${sha(before[0] as string)}): nothing to replace`);
			expect([readFileSync(kept, 'utf8'), lstatSync(kept).mtimeMs]).toEqual(before);
		});

		test('a stale kept copy and a newer agent_dir install.sh: --keep replaces it, old and new sha256 printed (finding 8)', () => {
			const newer = agentScript('# the upgraded tree');
			const { runs, kept, agent } = keep(undefined, 2, (dir, run) => {
				if (run === 1) writeFileSync(join(dir, 'deploy', 'install.sh'), newer, { mode: 0o644 });
			});
			expect(runs[1]?.err).toBe('');
			expect(runs[1]?.code).toBe(0);
			expect(readFileSync(kept, 'utf8')).toBe(newer);
			expect(readFileSync(join(agent, 'deploy', 'install.sh'), 'utf8')).toBe(newer);
			expect(runs[1]?.out).toContain(`replaced the kept copy ${kept}: sha256 ${sha(agentScript())} (old) -> ${sha(newer)} (new)`);
			expect(meta(kept)).toBe(`${process.getuid?.()} 600`);
			expect(readdirSync(join(kept, '..'))).toEqual(['install.sh']);
		});

		test('a refresh still walks the tree first: an untrusted tree leaves the stale copy as it is (finding 8)', () => {
			const { runs, kept } = keep(undefined, 2, (dir, run) => {
				if (run !== 1) return;
				writeFileSync(join(dir, 'deploy', 'install.sh'), agentScript('# the upgraded tree'), { mode: 0o644 });
				chmodSync(join(dir, 'src', 'provision', 'cli.ts'), 0o664);
			});
			expect(runs[1]?.code).toBe(3);
			expect(runs[1]?.err).toContain('cli.ts is group- or other-writable (re-run trust)');
			expect(readFileSync(kept, 'utf8')).toBe(agentScript());
		});

		test('a refresh happens under the instance\'s install lock: held by another run, the stale copy stays (finding 8)', () => {
			// The flock stand-in answers "held" on the second run only (the first keeps the stale copy).
			const { runs, kept } = keep(
				undefined,
				2,
				(dir, run) => {
					if (run === 1) writeFileSync(join(dir, 'deploy', 'install.sh'), agentScript('# the upgraded tree'), { mode: 0o644 });
				},
				`[ ! -e "$T_BASE/museo/kept/install.sh" ] || flock() { return 1; }`,
			);
			expect(runs[0]?.code).toBe(0);
			expect(runs[1]?.code).toBe(3);
			expect(runs[1]?.err).toContain('another install.sh (or its init) is running for this instance');
			expect(readFileSync(kept, 'utf8')).toBe(agentScript());
		});

		test('the copy is synced before its rename and its directory after (finding 6)', () => {
			const log = join(SCRATCH, `keep_sync_${serial++}.log`);
			const shims = `sync() { printf 'sync %s\\n' "$*" >>'${log}'; }\nmv() { printf 'mv %s\\n' "$*" >>'${log}'; command mv "$@"; }`;
			const { runs, kept } = keep(undefined, 1, undefined, shims);
			expect(runs[0]?.code).toBe(0);
			const dir = join(kept, '..');
			expect(readFileSync(log, 'utf8')).toBe(`sync ${dir}/.install.sh.tmp\nmv -f ${dir}/.install.sh.tmp ${kept}\nsync ${dir}\n`);
			rmSync(log, { force: true });
		});

		test('an agent_dir install.sh cut short (or empty) is never kept, and the kept copy stays (finding 6)', () => {
			for (const cut of ['#!/bin/sh\n# the agent tree\'s install.sh\n', '']) {
				const { runs, kept } = keep(undefined, 2, (dir, run) => {
					if (run === 1) writeFileSync(join(dir, 'deploy', 'install.sh'), cut, { mode: 0o644 });
				});
				expect(runs[0]?.code).toBe(0);
				expect(runs[1]?.code).toBe(3);
				expect(runs[1]?.err).toContain('does not end with its last line (# dedalo-publication-host install.sh: end of file): a copy cut short is never kept');
				expect(readFileSync(kept, 'utf8')).toBe(agentScript());
				expect(readdirSync(join(kept, '..'))).toEqual(['install.sh']);
			}
		});

		test('an install.sh that is not the declared agent_dir\'s, or a declaration that does not spell the paths plainly: refused, nothing written', () => {
			const elsewhere = keep(agent => writeFileSync(join(agent, '..', 'decoy'), ''));
			expect(elsewhere.runs[0]?.code).toBe(0); // control: the plain case keeps
			const h = keep(agent => {
				const etc = join(agent, '..', '..', 'etc', 'museo.json');
				writeFileSync(etc, readFileSync(etc, 'utf8').replace(/"agent_dir": "[^"]*"/, '"agent_dir": "/srv/other_agent"'));
			});
			expect(h.runs[0]?.code).toBe(3);
			expect(h.runs[0]?.err).toContain('not the declared agent_dir: run sh /srv/other_agent/deploy/install.sh museo --keep');
			expect(existsSync(h.kept)).toBe(false);
			const twice = keep(agent => {
				const etc = join(agent, '..', '..', 'etc', 'museo.json');
				writeFileSync(etc, readFileSync(etc, 'utf8').replace('"bun_bin"', '"bun_bin_old": "/x",\n  "bun_bin"'));
			});
			expect(twice.runs[0]?.code).toBe(0); // "bun_bin_old" is another key
			const dup = keep(agent => {
				const etc = join(agent, '..', '..', 'etc', 'museo.json');
				writeFileSync(etc, readFileSync(etc, 'utf8').replace('{', '{ "bun_bin": "/a", '));
			});
			expect(dup.runs[0]?.code).toBe(3);
			expect(dup.runs[0]?.err).toContain('must name "bun_bin" exactly once, on a line of its own');
			expect(existsSync(dup.kept)).toBe(false);
		});
	});

	/*
	 * RDA-1614: trusted_chain as shipped, through main. It alone judges the declaration, the installed
	 * Bun and every directory above them and above agent_dir, so its verdict is measured on each of
	 * them and in each run that starts Bun or writes as root. `stat` answers root's for every path but
	 * the named one; the paths, the links and the walk to / are real.
	 */
	describe('the paths root is told to run are root\'s alone, up to / (trusted_chain, RDA-1614)', () => {
		type Paths = Readonly<Record<'etc' | 'decl' | 'opt' | 'bunDir' | 'bun' | 'agent', string>>;
		const VERBS = { apply: ['museo', 'apply'], check: ['museo', 'check'], keep: ['museo', '--keep'], rerun: null } as const;
		const judged = (verb: keyof typeof VERBS, bad: (paths: Paths) => { path?: string; meta?: string }) => {
			const h = host({ fapolicyd: false });
			h.state('museo');
			otherInstance(h.base, 'museo');
			const root = realpathSync(h.root);
			const opt = join(root, 'opt');
			const agent = join(opt, 'agent');
			const bunDir = join(root, 'bun_tree', 'bin');
			const bun = join(bunDir, 'bun');
			const ran = join(root, 'bun_ran');
			mkdirSync(join(agent, 'src', 'provision'), { recursive: true });
			mkdirSync(join(agent, 'deploy'));
			writeFileSync(join(agent, 'src', 'provision', 'cli.ts'), 'export {};\n', { mode: 0o644 });
			writeFileSync(join(agent, 'deploy', 'install.sh'), `#!/bin/sh\n${TRAILER}\n`, { mode: 0o644 });
			mkdirSync(bunDir, { recursive: true });
			writeFileSync(bun, `#!/bin/sh\n: > '${ran}'\n`, { mode: 0o755 });
			const config = declare(root, 'museo', bun, agent);
			const { path = '', meta = '' } = bad({ etc: join(root, 'etc'), decl: join(root, 'etc', 'museo.json'), opt, bunDir, bun, agent });
			const run = h.runWith(VERBS[verb] ?? ['museo', '--draft', h.draft], [
				(LOCK_IDENTITY_SHIMS.split('\n')[0] as string).replace(/^stat\(\)/, 'shim_stat()'),
				`stat() { if [ "$2" != '%u %a' ]; then shim_stat "$@"; return; fi; [ -e "$3" ] || return 1; if [ "$3" = '${path}' ]; then echo '${meta}'; else echo '0 755'; fi; }`,
				`TREE_OWNER_UID=${process.getuid?.()}`,
				config,
				`script_path() { printf '%s\\n' '${agent}/deploy/install.sh'; }`,
				process.platform === 'linux' ? '' : 'sync() { :; }',
			].join('\n'));
			return { code: run.code, err: run.err, acted: existsSync(ran) || existsSync(join(h.base, 'museo', 'kept')) };
		};

		test.each(Object.keys(VERBS) as (keyof typeof VERBS)[])('%s: every path root\'s: it goes on', (verb) => {
			const { err, acted } = judged(verb, () => ({}));
			expect([err.includes('re-run trust'), acted]).toEqual([false, true]);
		});

		const OWNERS: readonly (readonly [string, (paths: Paths) => string])[] = [
			['the declaration', paths => paths.decl],
			['the installed Bun', paths => paths.bun],
			['agent_dir', paths => paths.agent],
		];
		test.each(
			(Object.keys(VERBS) as (keyof typeof VERBS)[]).flatMap(verb => OWNERS.map(([what, of]) => [verb, what, of] as const)),
		)('%s: %s belongs to another account: refused, nothing runs, nothing is kept', (verb, _what, of) => {
			let named = '';
			const { code, err, acted } = judged(verb, (paths) => {
				named = of(paths);
				return { path: named, meta: '1001 755' };
			});
			expect([code, acted]).toEqual([3, false]);
			expect(err).toContain(`${named} is not root-owned (re-run trust)`);
		});

		test.each<readonly [string, (paths: Paths) => string]>([
			['the declaration\'s directory', paths => paths.etc],
			['Bun\'s directory', paths => paths.bunDir],
			['the directory above Bun\'s', paths => join(paths.bunDir, '..')],
			['the directory above agent_dir', paths => paths.opt],
			['/', () => '/'],
		])('%s: another owner, a group\'s write bit, everybody\'s: each refused', (_what, of) => {
			for (const [meta, why] of [
				['1001 755', 'is not root-owned'],
				['0 775', 'is group- or other-writable'],
				['0 757', 'is group- or other-writable'],
				['0 1777', 'is group- or other-writable'],
			] as const) {
				let named = '';
				const { code, err, acted } = judged('apply', (paths) => {
					named = of(paths);
					return { path: named, meta };
				});
				expect([meta, code, acted]).toEqual([meta, 3, false]);
				expect(err).toContain(`${named} ${why} (re-run trust)`);
			}
		});

		test.each<readonly [string, (paths: Paths) => string]>([
			['the declaration', paths => paths.decl],
			['Bun', paths => paths.bun],
			['Bun\'s directory', paths => paths.bunDir],
			['the directory above agent_dir', paths => paths.opt],
		])('%s as a symlink, whoever owns its target: refused', (_what, of) => {
			let named = '';
			const { code, err, acted } = judged('apply', (paths) => {
				named = of(paths);
				renameSync(named, `${named}.real`);
				symlinkSync(`${named}.real`, named);
				return {};
			});
			expect([code, acted]).toEqual([3, false]);
			expect(err).toContain(`${named} is a symlink (re-run trust)`);
		});

		test('a declared Bun that is not there: refused by name', () => {
			let named = '';
			const { code, err } = judged('apply', (paths) => {
				named = paths.bun;
				rmSync(named);
				return {};
			});
			expect(code).toBe(3);
			expect(err).toContain(`${named} does not exist (re-run trust)`);
		});
	});

	describe('a re-run walks the installed agent tree before Bun starts (RCZ-053)', () => {
		const rerun = (plant: (agent: string) => void, owner = process.getuid?.() as number, args?: readonly string[], fapolicyd?: 'no file' | 'not loaded') => {
			const h = host({ fapolicyd: fapolicyd !== undefined });
			const state = h.state('museo');
			otherInstance(h.base, 'museo');
			const ran = join(h.root, 'bun_ran');
			const bun = join(h.root, 'opt', 'bun');
			mkdirSync(bun, { recursive: true });
			writeFileSync(join(bun, 'bun'), `#!/bin/sh\nprintf '%s\\n' "$*" > '${ran}'\nexit 0\n`, { mode: 0o755 });
			chmodSync(join(bun, 'bun'), 0o755);
			const agent = join(h.root, 'opt', 'agent');
			const deep = join(agent, 'src', 'provision', 'init');
			mkdirSync(deep, { recursive: true });
			writeFileSync(join(agent, 'src', 'provision', 'cli.ts'), 'export {};\n', { mode: 0o644 });
			writeFileSync(join(deep, 'run.ts'), 'export {};\n', { mode: 0o644 });
			symlinkSync('run.ts', join(deep, 'alias.ts')); // a relative link inside the tree: fine
			plant(agent);
			if (fapolicyd === 'not loaded') {
				writeFileSync(join(h.root, 'rules.d', '40-dedalo-pubhost-museo.rules'), `# dedalo-fapolicyd-rules: pubhost-museo\nallow perm=open dir=${bun}/ : all\n`);
			}
			const decl = declare(h.root, 'museo', join(bun, 'bun'), agent);
			const run = h.runWith(args ?? ['museo', '--draft', h.draft], `trusted_chain() { :; }\nTREE_OWNER_UID=${owner}\n${decl}`);
			return { run, ran: existsSync(ran), argv: existsSync(ran) ? readFileSync(ran, 'utf8').trim() : '', agent, deep, state, said: h.said() };
		};

		test('a clean tree: Bun runs', () => {
			const { run, ran } = rerun(() => {});
			expect(run.err).not.toContain('re-run trust');
			expect(ran).toBe(true);
		});

		test('a group-writable file deep in src/: refused, naming it, before Bun runs', () => {
			const { run, ran, deep } = rerun((agent) => chmodSync(join(agent, 'src', 'provision', 'init', 'run.ts'), 0o664));
			expect(run.code).toBe(3);
			expect(run.err).toContain(`${deep}/run.ts is group- or other-writable (re-run trust)`);
			expect(ran).toBe(false);
		});

		test('a world-writable directory: refused before Bun runs', () => {
			const { run, ran, deep } = rerun((agent) => chmodSync(join(agent, 'src', 'provision', 'init'), 0o777));
			expect(run.code).toBe(3);
			expect(run.err).toContain(`${deep} is group- or other-writable (re-run trust)`);
			expect(ran).toBe(false);
		});

		test("a tree not root's (judged against another owner than this uid's): refused before Bun runs", () => {
			const { run, ran, agent } = rerun(() => {}, (process.getuid?.() as number) + 1);
			expect(run.code).toBe(3);
			expect(run.err).toContain(`${agent} is not root-owned (re-run trust): chown -R root:root ${agent}`);
			expect(ran).toBe(false);
		});

		/*
		 * Q8 (owner ruling 2026-12-17): `<kept install.sh> <instance> apply` is root's entry for
		 * `provision apply` — the same walk before Bun, then Bun with no env file, no install and an
		 * empty bunfig on the installed agent's cli.ts `apply <instance>`, from the state directory.
		 */
		test('apply: a clean tree runs cli.ts apply through the installed Bun, judged first', () => {
			const { run, argv, agent, state } = rerun(() => {}, undefined, ['museo', 'apply']);
			expect(run.err).toBe('');
			expect(argv).toBe(`--no-env-file --no-install --config=${state}/empty.bunfig.toml ${agent}/src/provision/cli.ts apply museo`);
		});

		test('apply: an untrusted tree is refused before Bun runs; apply takes nothing after it', () => {
			const bad = rerun((agent) => chmodSync(join(agent, 'src', 'provision', 'init', 'run.ts'), 0o664), undefined, ['museo', 'apply']);
			expect(bad.run.code).toBe(3);
			expect(bad.run.err).toContain(`${bad.deep}/run.ts is group- or other-writable (re-run trust)`);
			expect(bad.ran).toBe(false);
			const foreign = rerun(() => {}, (process.getuid?.() as number) + 1, ['museo', 'apply']);
			expect(foreign.run.err).toContain('is not root-owned (re-run trust)');
			expect(foreign.ran).toBe(false);
			const extra = rerun(() => {}, undefined, ['museo', 'apply', '--draft', 'x']);
			expect(extra.run.code).toBe(3);
			expect(extra.run.err).toContain('apply takes nothing after it');
			expect(extra.ran).toBe(false);
		});

		/*
		 * Q12 (owner ruling 2026-12-17, one source): bun_bin and agent_dir come from the declaration
		 * on EVERY run — after the declaration's bun_bin changes, the next kept apply runs the new Bun.
		 */
		test('apply: after the declaration\'s bun_bin changes, the next apply runs the NEW Bun (no copy of the path to go stale)', () => {
			const h = host({ fapolicyd: false });
			const state = h.state('museo');
			otherInstance(h.base, 'museo');
			const agent = join(h.root, 'opt', 'agent');
			mkdirSync(join(agent, 'src', 'provision'), { recursive: true });
			writeFileSync(join(agent, 'src', 'provision', 'cli.ts'), 'export {};\n', { mode: 0o644 });
			const stub = (version: string) => {
				const dir = join(h.root, 'opt', `bun-${version}`, 'bin');
				mkdirSync(dir, { recursive: true });
				writeFileSync(join(dir, 'bun'), `#!/bin/sh\necho ${version} >> '${join(h.root, 'ran')}'\nexit 0\n`, { mode: 0o755 });
				chmodSync(join(dir, 'bun'), 0o755);
				return join(dir, 'bun');
			};
			const [oldBun, newBun] = [stub('1.4.3'), stub('1.4.5')];
			const extra = `trusted_chain() { :; }\nTREE_OWNER_UID=${process.getuid?.()}\n${declare(h.root, 'museo', oldBun, agent)}`;
			expect(h.runWith(['museo', 'apply'], extra).code).toBe(0);
			declare(h.root, 'museo', newBun, agent); // the operator upgrades Bun: a new bun_bin in the declaration
			expect(h.runWith(['museo', 'apply'], extra).code).toBe(0);
			expect(readFileSync(join(h.root, 'ran'), 'utf8')).toBe('1.4.3\n1.4.5\n');
			expect(existsSync(join(state, 'rerun.env'))).toBe(false);
		});

		test('no declaration: apply and a source-less re-run name the first run, nothing runs', () => {
			const h = host({ fapolicyd: false });
			h.state('museo');
			otherInstance(h.base, 'museo');
			const extra = `trusted_chain() { :; }\nCONFIG_BASE='${join(h.root, 'no_etc')}'`;
			for (const args of [['museo', 'apply'], ['museo', 'check']]) {
				const run = h.runWith(args, extra);
				expect(run.code).toBe(3);
				expect(run.err).toContain(`no --source and no declaration ${join(h.root, 'no_etc')}/museo.json: the first run needs --source <dir> (or --kit <file>)`);
			}
		});

		// `check` (owner decision 2026-12-17: one entry for every host): the same shape as apply.
		test('check: a clean tree runs cli.ts check through the installed Bun, judged first', () => {
			const { run, argv, agent, state } = rerun(() => {}, undefined, ['museo', 'check']);
			expect(run.err).toBe('');
			expect(argv).toBe(`--no-env-file --no-install --config=${state}/empty.bunfig.toml ${agent}/src/provision/cli.ts check museo`);
		});

		test('check: an untrusted tree is refused before Bun runs; check takes nothing after it', () => {
			const bad = rerun((agent) => chmodSync(join(agent, 'src', 'provision', 'init', 'run.ts'), 0o664), undefined, ['museo', 'check']);
			expect(bad.run.code).toBe(3);
			expect(bad.run.err).toContain(`${bad.deep}/run.ts is group- or other-writable (re-run trust)`);
			expect(bad.ran).toBe(false);
			for (const more of [['--draft'], ['--exit-code', '--exit-code'], ['--exit-code', 'x']]) {
				const extra = rerun(() => {}, undefined, ['museo', 'check', ...more]);
				expect(extra.run.code).toBe(3);
				expect(extra.run.err).toContain('check takes nothing after it but --exit-code');
				expect(extra.ran).toBe(false);
			}
			expect(rerun(() => {}, undefined, ['museo', 'apply', '--exit-code']).ran).toBe(false);
		});

		// Owner ruling 2026-12-24: the same entry takes the instance away again.
		test('uninstall: the installed Bun, judged first, runs cli.ts uninstall; nothing is taken after it', () => {
			const { run, argv, agent } = rerun(() => {}, undefined, ['museo', 'uninstall']);
			expect(run.err).toBe('');
			expect(argv).toEndWith(` ${agent}/src/provision/cli.ts uninstall museo`);
			const extra = rerun(() => {}, undefined, ['museo', 'uninstall', '--yes']);
			expect([extra.run.code, extra.ran]).toEqual([3, false]);
			const bad = rerun((tree) => chmodSync(join(tree, 'src', 'provision', 'init', 'run.ts'), 0o664), undefined, ['museo', 'uninstall']);
			expect([bad.run.code, bad.ran]).toEqual([3, false]);
		});

		// RDA-525: the scheduled certificate check needs the status that says "something is to do".
		test('check --exit-code: the flag reaches cli.ts, after the same walk', () => {
			const { run, argv, agent } = rerun(() => {}, undefined, ['museo', 'check', '--exit-code']);
			expect(run.err).toBe('');
			expect(argv).toEndWith(` ${agent}/src/provision/cli.ts check museo --exit-code`);
		});

		// RDA-491: a Bun in a directory no loaded rule names could not read the code, and died raw.
		describe('fapolicyd running and denying the installed Bun', () => {
			test('apply: a rule file written and never loaded is loaded, then Bun runs', () => {
				const { run, argv, said } = rerun(() => {}, undefined, ['museo', 'apply'], 'not loaded');
				expect(run.err).toBe('');
				expect(said).toContain('reloaded');
				expect(argv).toEndWith('cli.ts apply museo');
			});
			test('check: changes nothing, says what would, Bun never runs', () => {
				const { run, ran, said } = rerun(() => {}, undefined, ['museo', 'check'], 'not loaded');
				expect(run.code).toBe(3);
				expect(run.err).toContain('nothing was checked, and check changes nothing');
				expect(run.err).toContain(' museo apply');
				expect([ran, said]).toEqual([false, []]);
			});
			test('no rule names the new bun_bin: both stop and name the kit', () => {
				for (const verb of ['apply', 'check']) {
					const { run, ran, said } = rerun(() => {}, undefined, ['museo', verb], 'no file');
					expect(run.code).toBe(3);
					expect(run.err).toContain('with the kit (--kit, or --source)');
					expect([ran, said]).toEqual([false, []]);
				}
			});
		});

		test('a symlink leaving the tree: refused before Bun runs', () => {
			const { run, ran, deep } = rerun((agent) => symlinkSync('/etc/passwd', join(agent, 'src', 'provision', 'init', 'leak.ts')));
			expect(run.code).toBe(3);
			expect(run.err).toContain(`${deep}/leak.ts is a symlink that is absolute, dangling or leaves`);
			expect(ran).toBe(false);
		});
	});

	// review8 #13: the rule file is put back beside itself and renamed over — a copy that fails leaves
	// the live file whole (never half-written), no temporary, and says where the copy is.
	/**
	 * A --questions run whose restore of the rule file fails (the copy beside it cannot be written):
	 * the live file holds the run's rules whole, the stage stays as the copy. <meanwhile>: what other
	 * processes put under INIT_BASE during the listing.
	 */
	const failedRestore = (meanwhile?: (base: string) => string) => {
		const h = host({ fapolicyd: true, ...(meanwhile === undefined ? {} : { meanwhile }) });
		const live = join(h.rules, '40-dedalo-pubhost-init-museo.rules');
		const original =
			'# dedalo-fapolicyd-rules: pubhost-init-museo\nallow perm=execute all : dir=/elsewhere/\n';
		writeFileSync(live, original);
		h.loadNow();
		const digest = digestOf(h, 'museo');
		const failing = `cp() { if [ "$1" = -pP ]; then case "$2" in */rules.before) head -c 12 "$2" > "$3"; return 1 ;; esac; fi; command cp "$@"; }`;
		const run = h.runWith(
			h.argsOf('museo', ['--source-digest', digest, '--', '--questions']),
			failing,
		);
		expect(run.code, run.err).toBe(0);
		expect(run.err).toMatch(
			/--questions could not put \S+ back as it was \(a copy: \S+\/rules\.before\)/,
		);
		// review10 #2/#5: the copy holds the file exactly as it was, and every line says so truthfully.
		const copy = (/a copy: (\S+)\)/.exec(run.err) as RegExpExecArray)[1] as string;
		expect(readFileSync(copy, 'utf8')).toBe(original);
		const kept = copy.slice(0, -'/rules.before'.length);
		expect(kept.startsWith(`${h.state('museo')}/`)).toBe(true);
		// review12 #4: the printed restore is the undo's own (beside + rename), each step after the last.
		const restore = `cp -pP ${copy} ${live}.new && mv -f ${live}.new ${live} && systemctl try-restart fapolicyd && rm -rf ${kept}`;
		expect(run.err).toContain(
			`--questions: ${live} still holds this run's rules — as root: ${restore}, and fapolicyd was told to read its rules again, without a restart (fagenrules --load)\n`,
		);
		expect(run.err).not.toContain('is as it was');
		expect(readdirSync(h.rules).sort()).toEqual([
			'10-languages.rules',
			'40-dedalo-pubhost-init-museo.rules',
		]);
		const text = readFileSync(live, 'utf8');
		expect(text.startsWith('# dedalo-fapolicyd-rules: pubhost-init-museo\n')).toBe(true);
		expect(text).toContain('allow perm=open dir='); // the run's own file, whole
		expect(text.endsWith('\n')).toBe(true);
		return { h, run, live, original, copy, kept, restore };
	};

	test('the rule file cannot be put back: the live file is left whole, no temporary, the copy named', () => {
		const { h, run, live, original, copy, kept, restore } = failedRestore();
		expect(run.err).toContain(
			`--questions left ${h.state('museo')}: it holds this run's copy of the rule file as it was (${copy})\n`,
		);
		expect(run.err).toContain(`--questions left ${h.base}: it holds ${h.state('museo')} (above)\n`);
		expect(run.err).not.toContain('another process');
		expect(run.err).not.toContain('another instance');
		// the printed command, run as printed (systemctl: the host's stand-in), puts the file back
		const ran = spawnSync('sh', ['-c', `systemctl() { printf 'restart\\n'; }\n${restore}`], {
			encoding: 'utf8',
		});
		expect([ran.status, ran.stdout, ran.stderr]).toEqual([0, 'restart\n', '']);
		expect(readFileSync(live, 'utf8')).toBe(original);
		expect(readdirSync(h.rules).sort()).toEqual([
			'10-languages.rules',
			'40-dedalo-pubhost-init-museo.rules',
		]);
		expect(existsSync(kept)).toBe(false);
	});

	// review12 #10: the kept-copy wording beside what others put there — both said, neither blamed.
	test('the rule file cannot be put back while others put things under INIT_BASE: the state line names both, INIT_BASE names the other instance', () => {
		const { h, run, copy } = failedRestore(
			(base) => `printf 'x' > '${base}/museo/other.lock'; mkdir -m 0700 '${base}/archive'`,
		);
		expect(run.err).toContain(
			`--questions left ${h.state('museo')}: it holds this run's copy of the rule file as it was (${copy}), and what another process put there (other.lock)\n`,
		);
		expect(run.err).toContain(
			`--questions left ${h.base}: another instance has its state there now\n`,
		);
		expect(run.err).not.toContain('(above)');
	});

	// review8 #10: the child init's environment and argv, as it receives them (not the line's spelling).
	test('init is started as the hand-over starts it: env -i (PATH, HOME, LC_ALL), the Bun flags, the empty bunfig', () => {
		const h = host({ fapolicyd: false });
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--questions');
		expect(run.code, run.err).toBe(0);
		const [line] = h.said().filter((each) => each.startsWith('init '));
		const [, cwd, argv] = /^init HOME=\S+ cwd=(\S+) argv=(.*)$/.exec(line as string) ?? [];
		expect(
			argv?.startsWith(
				`--no-env-file --no-install --config=${cwd}/${EMPTY_BUNFIG_NAME} ${cwd}/source/publication/host_agent/src/provision/cli.ts init museo `,
			),
		).toBe(true);
		const keys = h.env().map((row) => row.slice(0, row.indexOf('=')));
		expect(keys.filter((key) => !['PWD', 'SHLVL', '_', 'OLDPWD'].includes(key))).toEqual([
			'HOME',
			'LC_ALL',
			'PATH',
		]);
		expect(h.env()).toContain('PATH=/usr/sbin:/usr/bin:/sbin:/bin');
		expect(h.env()).toContain('LC_ALL=C');
		expect(h.env()).toContain(`HOME=${cwd}/home`);
	});

	test('without --questions the run still installs: the stage stays for init, init is handed the shell (exec)', () => {
		const h = host({ fapolicyd: false });
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
		expect(run.code, run.err).toBe(0);
		const [line] = h.said().filter((each) => each.startsWith('init '));
		expect(line).toContain(`HOME=/root cwd=${h.state('museo')}/${STAGE_DIR_NAME} `);
		expect(existsSync(join(h.state('museo'), STAGE_DIR_NAME, 'census.tmp'))).toBe(true);
	});
});

// C11 S4b F5 follow-up (beta9): the run's own re-run command, RERUN_TEXT, in the stage as
// RERUN_ARGS_NAME — for init to quote. Fresh every run (an earlier run's file never stands for this
// run), whole (written aside, renamed over the name: no temporary left), root:root 0600.
describe("install.sh writes the run's re-run command into the stage (rerun_args)", () => {
	const stageOf = (h: ReturnType<typeof host>) => join(h.state('museo'), STAGE_DIR_NAME);
	const rerunText = (args: readonly string[]) =>
		`${rerunLine(args).slice('then re-run: '.length)}\n`;
	const fileOf = (path: string) => ({
		text: readFileSync(path, 'utf8'),
		mode: lstatSync(path).mode & 0o777,
		regular: lstatSync(path).isFile(),
	});

	// main's own `umask 077` turned into 022 (a function in its place): the file is 0600 by its own
	// chmod, not by the run's umask alone
	test('an installing run: the re-run command exactly as the re-run line quotes it, every --decide kept, 0600 under any umask, no temporary left', () => {
		const h = host({ fapolicyd: false });
		const flags = [
			'--source-digest',
			digestOf(h, 'museo'),
			'--',
			'--dry-run',
			'--decide',
			'a.b=c',
			"it's $(id)",
		];
		const run = h.runWith(h.argsOf('museo', flags), 'umask() { command umask 022; }');
		expect(run.code, run.err).toBe(0);
		expect(fileOf(join(stageOf(h), RERUN_ARGS_NAME))).toEqual({
			text: rerunText(h.argsOf('museo', flags)),
			mode: 0o600,
			regular: true,
		});
		expect(readdirSync(stageOf(h)).filter((name) => name.includes(RERUN_ARGS_NAME))).toEqual([
			RERUN_ARGS_NAME,
		]);
	});

	test("an earlier run's file, a link in its place, its temporary: none survives into this run; the link's target untouched", () => {
		const h = host({ fapolicyd: false });
		const stage = stageOf(h);
		mkdirSync(stage, { recursive: true, mode: 0o700 });
		chmodSync(h.base, 0o700);
		chmodSync(h.state('museo'), 0o700);
		writeFileSync(join(stage, RERUN_ARGS_NAME), 'cd /elsewhere && sh install.sh earlier\n', {
			mode: 0o644,
		});
		const outside = join(h.root, 'outside');
		writeFileSync(outside, "not the stage's\n");
		for (const pid of ['1', '99999'])
			symlinkSync(outside, join(stage, `.${RERUN_ARGS_NAME}.${pid}`));
		const flags = ['--source-digest', digestOf(h, 'museo'), '--', '--dry-run'];
		const run = h.run('museo', ...flags);
		expect(run.code, run.err).toBe(0);
		expect(fileOf(join(stage, RERUN_ARGS_NAME))).toEqual({
			text: rerunText(h.argsOf('museo', flags)),
			mode: 0o600,
			regular: true,
		});
		expect(readdirSync(stage).filter((name) => name.includes(RERUN_ARGS_NAME))).toEqual([
			RERUN_ARGS_NAME,
		]);
		expect(readFileSync(outside, 'utf8')).toBe("not the stage's\n");
	});

	test("a link in place of the file itself: replaced by this run's file, its target untouched", () => {
		const h = host({ fapolicyd: false });
		const stage = stageOf(h);
		mkdirSync(stage, { recursive: true, mode: 0o700 });
		chmodSync(h.base, 0o700);
		chmodSync(h.state('museo'), 0o700);
		const outside = join(h.root, 'outside');
		writeFileSync(outside, 'cd /elsewhere && sh install.sh earlier\n');
		symlinkSync(outside, join(stage, RERUN_ARGS_NAME));
		const flags = ['--source-digest', digestOf(h, 'museo'), '--', '--dry-run'];
		const run = h.run('museo', ...flags);
		expect(run.code, run.err).toBe(0);
		expect(fileOf(join(stage, RERUN_ARGS_NAME))).toEqual({
			text: rerunText(h.argsOf('museo', flags)),
			mode: 0o600,
			regular: true,
		});
		expect(readFileSync(outside, 'utf8')).toBe('cd /elsewhere && sh install.sh earlier\n');
	});

	test('a --questions run (its own stage): init finds the same command there, --questions and all, 0600', () => {
		const h = host({ fapolicyd: false });
		const flags = [
			'--source-digest',
			digestOf(h, 'museo'),
			'--',
			'--questions',
			'--decide',
			'a.b=c',
		];
		const run = h.run('museo', ...flags);
		expect(run.code, run.err).toBe(0);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
		expect(fileOf(join(h.root, 'rerun_args.seen'))).toEqual({
			text: rerunText(h.argsOf('museo', flags)),
			mode: 0o600,
			regular: true,
		});
	});
});

// C10 S3 #4: a run stopped at the confirmation of its source or kit — declined, or not confirmed off a
// terminal — said "nothing was run" yet left its stage and install lock. It leaves nothing it made:
// its own stage, the lock file / state dir / INIT_BASE only when it made them (dirs by rmdir).
describe('install.sh stopped at its confirmation leaves nothing it made (C10 S3 #4)', () => {
	test('declined at a terminal, first run: INIT_BASE as before (absent)', async () => {
		const h = host({ fapolicyd: false });
		const before = h.seen();
		expect(before.base).toEqual(['(absent)']);
		const screen = await h.onTerminal('museo', '--', '--dry-run');
		expect(screen).toContain('declined: nothing was run');
		expect(h.seen()).toEqual(before);
	}, 60000);

	test('not a terminal and no --source-digest: refused, INIT_BASE as before', () => {
		const h = host({ fapolicyd: false });
		const before = h.seen();
		const run = h.run('museo', '--', '--dry-run');
		expect(run.code).toBe(3);
		expect(run.err).toContain('not a terminal: confirm the source with --source-digest');
		expect(h.seen()).toEqual(before);
	});

	test('a kit declined at a terminal, or its sha256 not the one given: INIT_BASE as before', async () => {
		const h = host({ fapolicyd: false });
		const kit = join(h.root, 'museo-kit.tar.gz');
		writeFileSync(kit, 'not looked into before the question\n');
		const before = h.seen();
		const declined = await h.terminal(
			['museo', '--kit', kit, '--', '--dry-run'],
			null,
			/declined: nothing was extracted/,
		);
		expect(declined.code).toBe(3);
		expect(h.seen()).toEqual(before);
		const wrong = h.runWith([
			'museo',
			'--kit',
			kit,
			'--kit-sha256',
			'b'.repeat(64),
			'--',
			'--dry-run',
		]);
		expect(wrong.code).toBe(3);
		expect(wrong.err).toContain('refusing it (nothing was extracted)');
		expect(h.seen()).toEqual(before);
	}, 60000);

	// RCY-370: the kit's trust anchor, by OUTCOME. The third branch — no terminal, no --kit-sha256 —
	// is a refusal that extracts nothing (nothing else ran it); and the order of the guards is proven
	// by which one speaks on a REAL archive, not by where their spellings sit in the script: a kit
	// whose sha256 is the one given but which holds a '..' member is stopped by the name check, one
	// holding a symlink member by the type check — each guard's own words, exit 3, nothing extracted
	// (were a guard a no-op, tar or verify_kit would speak instead); and a '..' kit whose sha256 is
	// NOT the one given is stopped by the hash, before tar reads a byte.
	const hostileKit = (h: ReturnType<typeof host>, name: string, entries: Parameters<typeof bundle>[0]) => {
		const kit = join(h.root, name);
		const bytes = bundle(entries);
		writeFileSync(kit, bytes);
		return { kit, sha: createHash('sha256').update(bytes).digest('hex') };
	};
	const MANIFEST_ENTRY = { path: 'MANIFEST', data: '# dedalo publication-host kit 1\n' } as const;

	test('a kit off a terminal without --kit-sha256: refused, nothing extracted, INIT_BASE as before (RCY-370)', () => {
		const h = host({ fapolicyd: false });
		const { kit, sha } = hostileKit(h, 'museo-kit.tar.gz', [MANIFEST_ENTRY]);
		const before = h.seen();
		const run = h.runWith(['museo', '--kit', kit, '--', '--dry-run']);
		expect(run.code).toBe(3);
		expect(run.err).toContain(`not a terminal: confirm the kit with --kit-sha256 <the sha256 the work host printed> (this file is ${sha})`);
		expect(run.err).not.toContain('MANIFEST verified');
		expect(run.out).not.toContain('MANIFEST verified');
		expect(h.seen()).toEqual(before);
	});

	// RCZ-274: which guard SPEAKS is not enough — a reordered guard can still speak its own words
	// after the harm (tar parsing an unconfirmed archive as root; tar extracting a symlink member
	// before the type check). So tar runs through a recording seam (a shell function, as the stat
	// and flock seams are): on the wrong-sha run tar is never called at all (the hash is the first
	// thing that reads the kit), on the '..' and symlink runs no `tar -x` is called (names and types
	// are judged on listings, before extraction); and INIT_BASE is compared before and after each
	// refused run: nothing of the kit is ever extracted (no `<stage>/kit` entry), and the hash
	// refusal (nothing_ran) leaves it exactly as before.
	const recordingTar = (log: string) => `tar() { printf 'tar %s\\n' "$*" >> '${log}'; command tar "$@"; }`;
	const tarCalls = (log: string): string[] => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);

	test("the kit's guards in order, each by its own refusal on a real archive (RCY-370, RCZ-274)", () => {
		const h = host({ fapolicyd: false });
		/** Extracted kit entries: anything at or under `<instance>/stage/kit` (the listings are siblings). */
		const extracted = (base: readonly string[]) => base.filter(line => /^\S+ museo\/stage\/kit(\/| )/.test(line));
		/** Each run on a host of its own: its INIT_BASE before and after are its own. */
		const guarded = (kit: string, sha: string, log: string) => {
			const g = host({ fapolicyd: false });
			const before = g.seen();
			const run = g.runWith(['museo', '--kit', kit, '--kit-sha256', sha, '--', '--dry-run'], recordingTar(log));
			return { ...run, before, after: g.seen() };
		};
		const dots = hostileKit(h, 'dots.tar.gz', [MANIFEST_ENTRY, { path: 'source/../escape', data: 'x\n' }]);
		const namedLog = join(h.root, 'tar.named.log');
		const named = guarded(dots.kit, dots.sha, namedLog);
		expect(named.code).toBe(3);
		expect(named.err).toContain("the kit holds a member with a '.' or '..' segment: 'source/../escape'");
		expect(tarCalls(namedLog).length).toBeGreaterThan(0); // the seam is reached: the leg is not vacuous
		expect(tarCalls(namedLog).filter(call => /^tar -x/.test(call))).toEqual([]);
		expect(extracted(named.after.base)).toEqual([]);
		const linked = hostileKit(h, 'link.tar.gz', [MANIFEST_ENTRY, { path: 'draft.json', type: '2', linkname: '/etc/passwd' }]);
		const typedLog = join(h.root, 'tar.typed.log');
		const typed = guarded(linked.kit, linked.sha, typedLog);
		expect(typed.code).toBe(3);
		expect(typed.err).toContain('the kit holds a member that is not a regular file or directory:');
		expect(typed.err).toContain('draft.json');
		expect(tarCalls(typedLog).some(call => /^tar -tvzf /.test(call))).toBe(true);
		expect(tarCalls(typedLog).filter(call => /^tar -x/.test(call))).toEqual([]);
		expect(extracted(typed.after.base)).toEqual([]);
		// Names and types clean, the sha256 the one given, a file its MANIFEST does not list:
		// verify_kit speaks, before anything of the kit is staged as the source.
		const unlisted = hostileKit(h, 'unlisted.tar.gz', [
			MANIFEST_ENTRY,
			{ path: 'draft.json', data: '{}\n' },
			{ path: 'source/', type: '5' },
			{ path: 'source/extra.ts', data: 'export {};\n' },
		]);
		const verifiedLog = join(h.root, 'tar.verified.log');
		const verified = guarded(unlisted.kit, unlisted.sha, verifiedLog);
		expect(verified.code).toBe(3);
		expect(verified.err).toContain("the kit holds 'draft.json', which its MANIFEST does not list");
		// extraction IS reached here (the control: the seam and `extracted` see an extraction)
		expect(tarCalls(verifiedLog).some(call => /^tar -xzf /.test(call))).toBe(true);
		expect(extracted(verified.after.base).length).toBeGreaterThan(0);
		// The hash speaks first: the same '..' kit, its sha256 not the one given — and tar never runs.
		const hashedLog = join(h.root, 'tar.hashed.log');
		const hashed = guarded(dots.kit, 'c'.repeat(64), hashedLog);
		expect(hashed.code).toBe(3);
		expect(hashed.err).toContain('refusing it (nothing was extracted)');
		expect(hashed.err).not.toContain('segment');
		expect(tarCalls(hashedLog)).toEqual([]);
		expect(hashed.after).toEqual(hashed.before);
		for (const run of [named, typed, verified, hashed]) expect(`${run.out}${run.err}`).not.toContain('MANIFEST verified');
	});

	test('an instance with a state already (lock, journal): declined — its files as they were, no stage left', async () => {
		const h = host({ fapolicyd: false });
		const state = h.state('museo');
		mkdirSync(state, { recursive: true, mode: 0o700 });
		chmodSync(h.base, 0o700);
		writeFileSync(join(state, INSTALL_LOCK_NAME), '');
		writeFileSync(join(state, 'journal.jsonl'), '{"seq":1}\n', { mode: 0o600 });
		const before = h.seen();
		await h.onTerminal('museo', '--', '--dry-run');
		expect(h.seen()).toEqual(before);
	}, 60000);

	test('declined while another process put something in the state dir this run made: that kept, and said', async () => {
		const h = host({ fapolicyd: false });
		const state = h.state('museo');
		const ended = await h.terminal(
			h.argsOf('museo', ['--', '--dry-run']),
			null,
			/declined: nothing was run/,
		);
		expect(ended.code).toBe(3);
		expect(h.seen().base).toEqual(['(absent)']); // first: nothing left
		// the stand-in question: another process writes into the state dir as the operator says no
		const extra = `confirm_terminal() { printf 'x' > '${state}/other.lock'; printf 'QUESTION<%s>\\n' "$1"; return 1; }`;
		let screen = '';
		const proc = Bun.spawn(
			mainArgv(h.argsOf('museo', ['--', '--dry-run']), `${h.extra}\n${extra}`),
			{
				env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C', T_BASE: h.base },
				terminal: {
					cols: 400,
					rows: 50,
					data(_terminal, bytes) {
						screen += new TextDecoder().decode(bytes);
					},
				},
			},
		);
		try {
			expect(await proc.exited).toBe(3);
			const deadline = Date.now() + 10000;
			while (!screen.includes('declined: nothing was run') && Date.now() < deadline)
				await Bun.sleep(20);
		} finally {
			proc.terminal?.close();
		}
		const text = screen.replace(/\r/g, '');
		expect(text).toContain(
			`install.sh: left ${state}: it holds what another process put there (other.lock)\n`,
		);
		expect(text).toContain(`install.sh: left ${h.base}: it holds ${state} (above)\n`);
		expect(snapshot(h.base).map((row) => row.split(' ').slice(0, 2).join(' '))).toEqual([
			'D museo',
			'F museo/other.lock',
		]);
	}, 60000);

	// C11 S2 F4 / S1 F5: a stop at the question says the exact command that runs it again; a Ctrl-C there
	// (it printed nothing and left a stage holding the whole source) is a stop like a "no": nothing
	// this run made is left, it is said, and the run ends of 130.
	const rerunOf = (args: readonly string[]) => `${rerunLine(args)}\n`;

	test('declined: the exact re-run command follows', async () => {
		const h = host({ fapolicyd: false });
		const args = h.argsOf('museo', ['--', '--dry-run']);
		const ended = await h.terminal(args, null, /then re-run: /);
		expect(ended.code).toBe(3);
		expect(ended.screen).toContain(`install.sh: declined: nothing was run\n${rerunOf(args)}`);
	}, 60000);

	// Under BASH, the shell that shows the defect (review5 #3: CI's /bin/sh is dash, whose `read` a
	// trapped signal interrupts — bash restarts its own `read`, and the question waited on): the
	// answer's read must end at the signal whatever /bin/sh is. TERM (a service stop) and HUP (a
	// dropped session) are stops like Ctrl-C (review5 #5).
	// One stop of each kind, the instant the question shows (bash): the contract read one run at a
	// time. The gap that lost such a stop (a bash child catches a signal between its fork and its
	// exec, and drops it at the exec) is measured by THE GATE below, under load, many runs. A TERM or
	// HUP goes to the run's group (a service stop, a dropped session) or to install.sh's pid ALONE
	// (`kill <pid>` from a second terminal — C11 S4b F1: it reached only the main shell, which ran its
	// trap only after a typed line); either way the run ends and leaves no reader on the terminal.
	for (const [stop, signal, status, to] of [
		['Ctrl-C', 'SIGINT', 130, 'group'],
		['TERM', 'SIGTERM', 143, 'group'],
		['HUP', 'SIGHUP', 129, 'group'],
		['TERM to the pid alone', 'SIGTERM', 143, 'pid'],
		['HUP to the pid alone', 'SIGHUP', 129, 'pid'],
	] as const) {
		test.if(HAS_BASH)(
			`${stop} at the source question (bash; skipped without /bin/bash): stopped, said with the re-run command, nothing left, status ${status}`,
			async () => {
				const h = host({ fapolicyd: false });
				const before = h.seen();
				const args = h.argsOf('museo', ['--', '--dry-run']);
				const ended = await h.terminal(
					args,
					signal === 'SIGINT' ? '\x03' : { signal, to },
					/then re-run: /,
					BASH,
				);
				expect(ended.code).toBe(status);
				expect(ended.screen).toContain(
					`install.sh: stopped at the question (${signal}): nothing was run\n${rerunOf(args)}`,
				);
				expect(h.seen()).toEqual(before);
			},
			60000,
		);
	}

	// THE GATE for the reader's gap (2026-12-01, beta9 ruling): a stop sent the instant the question
	// shows ends the run, every time — measured where the gap was widest (bash, the run forking
	// under load: the exec of the reader is slow). In-test fork load (FORK_LOAD loops forking
	// /usr/bin/true, their group killed after), STOP_REPS runs, each bounded (5 s after the stop; a
	// normal one ends in ~20 ms) and named by its processes when it does not end, or when it ends
	// but leaves a process in its group (the reader orphaned on the terminal). The stops rotate:
	// Ctrl-C, TERM and HUP to the group, TERM and HUP to install.sh's pid alone. Measured
	// 2026-12-01 (macOS, bash 3.2): green 0/50 three times, ~19 s; red with the reader exec'd from the
	// subshell (57e43bb95e) 22/50, with `trap -` in that subshell 22/50, with the trap ending the
	// reader by TERM instead of KILL 24/50.
	//
	// 2026-12-04, the CI runner (50 reps, the image's own bash 5.2): one run ended 99 — a process in
	// the group the session still found. Not reproduced here (3 200 runs, the CI image, a
	// reaping-less PID 1 and 16 fork loops), so both ends of it are closed: install.sh REAPS the
	// reader it kills (never left for a machine whose PID 1 does not reap), and the group check
	// counts no zombie (a killed child is dead: it reads nothing — the rule of
	// test/unit/install_host_runner_session.test.ts). A leftover is now named with WHY it was
	// red ("status 99 … LEFT ON THE TERMINAL: <pid> <command>"), never a bare status. The reap is
	// gated on its own below ('confirm_stopped REAPS …'): the group check here cannot see it.
	const STOP_REPS = Number(process.env.DD_STOP_REPS ?? 50);
	const FORK_LOAD = 6;
	// One loop of the load. It has its own process group, so a test run killed from outside (Ctrl-C,
	// a timeout) never reaches the `finally` that ends it: the loop asks for its runner at every
	// turn and counts its own seconds, and ends when the runner is gone or the bound is over.
	const forkLoop = (runner: number, boundSeconds: number) =>
		Bun.spawn(
			[
				'/bin/sh',
				'-c',
				'end=$(($(/bin/date +%s) + $2)); while kill -0 "$1" 2>/dev/null && [ "$(/bin/date +%s)" -lt "$end" ]; do /usr/bin/true; done',
				'fork-load',
				String(runner),
				String(boundSeconds),
			],
			{ stdout: 'ignore', stderr: 'ignore', detached: true },
		);

	test('a loop of the fork load ends by itself: when its runner is killed, and at its bound', async () => {
		const runner = Bun.spawn(['/bin/sleep', '60']);
		const orphan = forkLoop(runner.pid, 60);
		const bounded = forkLoop(process.pid, 1);
		const endedIn = (loop: ReturnType<typeof forkLoop>, ms: number) =>
			Promise.race([loop.exited.then(() => 'ended'), Bun.sleep(ms).then(() => 'running')]);
		try {
			expect(await endedIn(orphan, 300)).toBe('running'); // it does load while its runner lives
			runner.kill('SIGKILL');
			await runner.exited;
			expect(await endedIn(orphan, 10000)).toBe('ended');
			expect(await endedIn(bounded, 10000)).toBe('ended');
		} finally {
			for (const process of [runner, orphan, bounded]) process.kill('SIGKILL');
		}
	}, 30000);

	test.if(HAS_BASH)(
		`a stop the instant the question shows ends the run — ${STOP_REPS} runs under fork load (bash; skipped without /bin/bash)`,
		async () => {
			const load = Array.from({ length: FORK_LOAD }, () =>
				forkLoop(process.pid, STOP_REPS * 7 + 30),
			);
			const hung: string[] = [];
			try {
				const h = host({ fapolicyd: false });
				const args = h.argsOf('museo', ['--', '--dry-run']);
				const stops = [
					['\x03', 130],
					[{ signal: 'SIGTERM' }, 143],
					[{ signal: 'SIGHUP' }, 129],
					[{ signal: 'SIGTERM', to: 'pid' }, 143],
					[{ signal: 'SIGHUP', to: 'pid' }, 129],
				] as const;
				for (let rep = 0; rep < STOP_REPS; rep++) {
					const [answer, status] = stops[rep % stops.length] as (typeof stops)[number];
					try {
						const ended = await h.terminal(args, answer, /then re-run: /, BASH, 5000);
						if (ended.code !== status) {
							const why =
								/LEFT ON THE TERMINAL:[^\n]*|SESSION CHECK FAILED:[^\n]*/.exec(ended.screen)?.[0] ??
								'';
							hung.push(`run ${rep}: status ${ended.code}, not ${status} — ${why}`);
						}
					} catch (error) {
						hung.push(`run ${rep}: ${(error as Error).message.slice(0, 400)}`);
					}
				}
				expect(hung).toEqual([]);
				expect(h.seen().base).toEqual(['(absent)']); // each run that stopped left nothing
			} finally {
				for (const loader of load) {
					try {
						process.kill(-loader.pid, 'SIGKILL');
					} catch {
						// already gone
					}
				}
			}
		},
		STOP_REPS * 7000 + 30000,
	);

	test.if(HAS_BASH)(
		'Ctrl-C at the question under --questions (bash; skipped without /bin/bash): the same, its own command re-run (--questions kept), nothing left',
		async () => {
			const h = host({ fapolicyd: false });
			const before = h.seen();
			const args = h.argsOf('museo', ['--', '--questions']);
			const ended = await h.terminal(args, '\x03', /then re-run: /, BASH);
			expect(ended.code).toBe(130);
			expect(ended.screen).toContain(
				`install.sh: stopped at the question (SIGINT): nothing was run\n${rerunOf(args)}`,
			);
			expect(h.seen()).toEqual(before);
		},
		60000,
	);

	test.if(HAS_BASH)(
		'Ctrl-C at the kit question (bash; skipped without /bin/bash): "nothing was extracted", nothing left, status 130',
		async () => {
			const h = host({ fapolicyd: false });
			const kit = join(h.root, 'museo-kit.tar.gz');
			writeFileSync(kit, 'not looked into before the question\n');
			const before = h.seen();
			const args = ['museo', '--kit', kit, '--', '--dry-run'];
			const ended = await h.terminal(args, '\x03', /then re-run: /, BASH);
			expect(ended.code).toBe(130);
			expect(ended.screen).toContain(
				`install.sh: stopped at the question (SIGINT): nothing was extracted\n${rerunOf(args)}`,
			);
			expect(h.seen()).toEqual(before);
		},
		60000,
	);

	// beta9 review of c2ec420fc2..7530f1ecb1: confirm_stopped REAPS the reader it KILLs (`wait "$CONFIRM_READER"`),
	// never leaving it for the machine's PID 1 (a container's init does not reap). The session check
	// above counts no zombie, and after the run a reaping PID 1 (launchd) removes the evidence — so
	// the reap is read HERE: install.sh's own children, listed from outside while it is halted at the
	// last step before its exit (nothing_ran_undo). The halt is an EXEC — the same pid, so the same
	// children — into a program that never waits (perl: it ends when the test has listed, status 7).
	// Never a halt in the shell: dash reaps a finished child at its next foreground wait (any
	// fork), between the commands of a loop, and when the child's SIGCHLD interrupts a blocking
	// fifo read (measured 2026-12-04: a planted zombie gone 8/30, the mutant green 1/30) — each
	// hides a missing reap. Under dash (Debian's /bin/sh) only: bash also reaps on SIGCHLD at no
	// fixed moment, so it cannot show a missing `wait` every time. Measured with the exec halt:
	// green 30/30, that `wait` deleted red 30/30, the planted zombie seen 30/30.
	const HALTED_RUN = `script=$0; dir=$1; plant=$2; set -- --lib; . "$script"
arm_exit() { :; }
nothing_ran_undo() {
  exec perl -e 'open(my $h, ">", "$ARGV[0]/halted") or die; print $h "$$\\n"; close $h; for (1 .. 2000) { last if -e "$ARGV[0]/go"; select(undef, undef, undef, 0.01) } exit 7' "$dir"
}
CONFIRM_LEAVES='nothing was run'; RERUN_TEXT='sh install.sh museo'
sleep 30 </dev/null >/dev/null 2>&1 &
if [ "$plant" = plant ]; then kill -s KILL "$!"; nothing_ran_undo; exit 0; fi
CONFIRM_READER=$!
confirm_stopped 143 TERM`;

	test('a second signal, or a late tick, while a stopped run tidies up does not end it before its undo', () => {
		const stopped = `script=$0; set -- --lib; . "$script"
arm_exit() { :; }
nothing_ran_undo() { kill -s USR1 "$$"; echo undone; }
CONFIRM_LEAVES='nothing was run'; RERUN_TEXT='sh install.sh museo'
sleep 0.5 </dev/null >/dev/null 2>&1 &
CONFIRM_TICK=$!
(sleep 0.1; kill -s INT "$$"; kill -s TERM "$$") </dev/null >/dev/null 2>&1 &
confirm_stopped 143 TERM`;
		for (const shell of [HAS_BASH ? BASH : '/bin/sh', HAS_DASH ? DASH : '/bin/sh']) {
			const run = spawnSync(shell, ['-c', stopped, INSTALL_SH], { encoding: 'utf8', timeout: 20000 });
			expect([shell, run.status, run.signal, run.stdout]).toEqual([shell, 143, null, 'undone\n']);
		}
	});

	/** The run halted before its exit: its children (pid + ps state), listed until `settled` holds. */
	async function childrenWhenHalted(plant: 'plant' | 'reader', settled: (states: string[]) => boolean) {
		const dir = join(SCRATCH, `halted.${++serial}`);
		mkdirSync(dir);
		const run = Bun.spawn([DASH, '-c', HALTED_RUN, INSTALL_SH, dir, plant], {
			env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const timer = setTimeout(() => run.kill('SIGKILL'), 20000);
		try {
			const deadline = Date.now() + 10000;
			while (!existsSync(join(dir, 'halted')) && Date.now() < deadline) await Bun.sleep(10);
			const pid = readFileSync(join(dir, 'halted'), 'utf8').trim();
			let children: string[] = [];
			for (let poll = 0; poll < 40; poll++) {
				const ps = spawnSync('ps', ['-A', '-o', 'ppid=', '-o', 'pid=', '-o', 'stat='], { encoding: 'utf8' });
				expect(ps.status, ps.stderr).toBe(0);
				// ps must list the halted run itself: a listing without it reads nothing
				expect(ps.stdout.split('\n').some((line) => line.trim().split(/\s+/)[1] === pid)).toBe(true);
				children = ps.stdout
					.split('\n')
					.map((line) => line.trim().split(/\s+/))
					.filter((cols) => cols[0] === pid)
					.map((cols) => `${cols[1]} ${(cols[2] ?? '').slice(0, 1)}`);
				if (settled(children)) break;
				await Bun.sleep(50);
			}
			writeFileSync(join(dir, 'go'), '');
			const code = await run.exited;
			return { children, code, err: await new Response(run.stderr).text() };
		} finally {
			clearTimeout(timer);
		}
	}

	test.if(HAS_DASH)(
		'confirm_stopped REAPS the reader it KILLs: no child of install.sh left at its exit (dash; skipped without /bin/dash)',
		async () => {
			const halted = await childrenWhenHalted('reader', (states) => states.length > 0);
			expect(halted.children).toEqual([]); // not a zombie, not a reader: nothing
			expect(halted.code, halted.err).toBe(7); // halted, listed, then ended by the test
		},
		60000,
	);

	test.if(HAS_DASH)(
		'the check sees a killed child left unreaped (a planted zombie; dash; skipped without /bin/dash)',
		async () => {
			const halted = await childrenWhenHalted(
				'plant',
				(states) => states.length === 1 && states[0]?.endsWith(' Z') === true,
			);
			expect(halted.children).toHaveLength(1);
			expect(halted.children[0]).toMatch(/^\d+ Z$/);
			expect(halted.code, halted.err).toBe(7);
		},
		60000,
	);
});

// review4 of 802b6157df (S2): main `exec`ed init while its fapolicyd rule was staged — no trap survives
// an exec, so an init that never started (a Bun fapolicyd still denies, ENOEXEC, a missing binary:
// 126/127) left the rule in rules.d, said by nothing. main runs init as a CHILD while the window is
// held. review5 (S2): the hand-over mark proves init STARTED, never that it cleaned up (killed by a
// TERM/HUP, an early USAGE) — after init returns, any status or signal, a rule of this run (or this
// run's copy of an earlier file) still there is undone, unless init left its verdict that it keeps
// it (init/handover.ts INIT_RULE_KEPT_NAME). MAIN itself driven, its real gate (fapolicyd
// stand-ins), a real `env -i`.
describe('install.sh leaves no staged fapolicyd rule behind init unless init keeps it (review4 802b6157df, review5)', () => {
	const RULE = '40-dedalo-pubhost-init-museo.rules';
	const EARLIER =
		'# dedalo-fapolicyd-rules: pubhost-init-museo\nallow perm=execute all : dir=/elsewhere/\n';
	const ruleState = (h: ReturnType<typeof host>) => {
		const { rules, loaded } = h.seen();
		return { rules, loaded };
	};
	const hasRule = (h: ReturnType<typeof host>) =>
		h.seen().rules.some((row) => row.includes(` ${RULE} `));
	const notStarted = (err: string) =>
		err.split('\n').filter((line) => line.startsWith('install.sh: init did not start'));
	const notKept = (err: string) =>
		err.split('\n').filter((line) => line.startsWith('install.sh: init ended ('));
	const kept = (err: string) =>
		err.split('\n').filter((line) => line.startsWith('install.sh: init kept '));
	const withdrew = (err: string) =>
		err.split('\n').filter((line) => line.startsWith('install.sh: init withdrew its rule '));
	/** An earlier run's file of that name, read by fapolicyd: what this run's copy must put back. */
	const earlier = (h: ReturnType<typeof host>) => {
		writeFileSync(join(h.rules, RULE), EARLIER);
		h.loadNow();
	};
	const killGroup = (pid: number) => {
		try {
			process.kill(-pid, 'SIGKILL');
		} catch {
			// ESRCH: the group is gone
		}
	};

	test('the staged Bun cannot be started (env -i finds no binary, 127): the rule undone, fapolicyd reads rules.d as before, said once', () => {
		const h = host({ fapolicyd: true, vanish: true });
		const before = ruleState(h);
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
		expect(run.code, run.err).toBe(127);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(0);
		expect(ruleState(h)).toEqual(before);
		expect(h.said()).not.toContain('restarted'); // C11 S4 F1: fapolicyd's MainPID unchanged — reloads only
		expect(h.systemctlCalls()).toEqual([]);
		expect(notStarted(run.err)).toEqual([
			`install.sh: init did not start (status 127) with ${join(h.rules, RULE)} written. ${join(h.rules, RULE)} was removed again, and fapolicyd read rules.d without this run's rule (fagenrules --load, no restart)`,
		]);
		// C11 S4 F4: the stage is this run's, and nothing in it must stay: removed
		expect(existsSync(join(h.state('museo'), STAGE_DIR_NAME))).toBe(false);
	});

	// C11 S4 F2 (beta9 ruling: a stated limit): a --decide VALUE init does not offer is init's to refuse
	// — after it observed the host, so after the stage and one rule reload; never a second copy of
	// its grammar in sh. What the run owes then: exit 2, the command to run again, fapolicyd never
	// restarted (MainPID unchanged), the stage removed, rules.d as before.
	test('a --decide value init refuses (status 2, after it took the rule): then re-run, no restart, the stage removed, rules.d as before', () => {
		const h = host({ fapolicyd: true, rule: 'withdraws', initExit: 2 });
		const before = ruleState(h);
		const digest = digestOf(h, 'museo');
		const run = h.run(
			'museo',
			'--source-digest',
			digest,
			'--',
			'--decide',
			'account.engine_group=nonsense',
		);
		expect(run.code, run.err).toBe(2);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
		// C11 S4b F5 option A: the re-run line is init's (a stand-in here, which prints none); install.sh adds none
		expect(run.err).not.toContain(SH_REFUSED);
		expect(run.err).not.toContain('then re-run:');
		expect(h.said()).not.toContain('restarted');
		expect(h.systemctlCalls()).toEqual([]);
		expect(h.said().filter((line) => line === 'reloaded')).toHaveLength(2); // the rule read, then withdrawn
		expect(existsSync(join(h.state('museo'), STAGE_DIR_NAME))).toBe(false);
		expect(ruleState(h)).toEqual(before);
	});

	test('init that never started with status 2 (its USAGE): the same — then re-run, the stage removed', () => {
		const h = host({ fapolicyd: true, takesHandover: false, initExit: 2 });
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--decide', 'bogus');
		expect(run.code, run.err).toBe(2);
		expect(notStarted(run.err)).toHaveLength(1);
		// C11 S4b F5 option A: an init that never started says nothing, and install.sh no longer speaks for it
		expect(run.err).not.toContain(SH_REFUSED);
		expect(run.err).not.toContain('then re-run:');
		expect(existsSync(join(h.state('museo'), STAGE_DIR_NAME))).toBe(false);
		// the undo (the backstop: init never took the hand-over) by the reload: no systemctl verb but is-active
		expect(h.said().filter((line) => line === 'reloaded')).toHaveLength(2);
		expect(h.systemctlCalls()).toEqual([]);
	});

	test('init never started and the undo is NOT confirmed (fapolicyd does not reread): said, the run ends 3', () => {
		const h = host({ fapolicyd: true, vanish: true, fagenrules: 'once', restartFails: true });
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
		expect(run.code, run.err).toBe(3);
		expect(notStarted(run.err)).toHaveLength(1);
		expect(notStarted(run.err)[0]).toContain('(status 127)');
		expect(notStarted(run.err)[0]).toContain('NOT confirmed');
		expect(existsSync(join(h.state('museo'), STAGE_DIR_NAME))).toBe(true); // an undo NOT confirmed: the stage stays
	});

	test("an earlier run's file, init never started: put back byte for byte from what this run kept", () => {
		const h = host({ fapolicyd: true, vanish: true });
		earlier(h);
		const left = join(h.rules, RULE);
		const before = ruleState(h);
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
		expect(run.code, run.err).toBe(127);
		expect(ruleState(h)).toEqual(before);
		expect(h.said()).not.toContain('restarted');
		expect(h.systemctlCalls()).toEqual([]);
		expect(notStarted(run.err)).toEqual([
			`install.sh: init did not start (status 127) with ${left} written. ${left} was put back as it was, and fapolicyd read rules.d without this run's rule (fagenrules --load, no restart)`,
		]);
	});

	test('a process that exits without taking the hand-over (no mark removed): undone, though its status is 0', () => {
		const h = host({ fapolicyd: true, takesHandover: false, rule: 'leaves' });
		const before = ruleState(h);
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
		expect(run.code, run.err).toBe(0);
		expect(ruleState(h)).toEqual(before);
		expect(notStarted(run.err)).toHaveLength(1);
		expect(notStarted(run.err)[0]).toStartWith('install.sh: init did not start (status 0) with ');
	});

	test("init started and withdrew the rule itself: nothing undone here, nothing said, the status init's", () => {
		const h = host({ fapolicyd: true, initExit: 5, rule: 'withdraws' });
		const before = ruleState(h);
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
		expect(run.code, run.err).toBe(5);
		expect(h.said().filter((line) => line.startsWith('init '))).toHaveLength(1);
		expect([...notStarted(run.err), ...notKept(run.err), ...kept(run.err)]).toEqual([]);
		expect(ruleState(h)).toEqual(before);
		expect(existsSync(join(h.state('museo'), STAGE_DIR_NAME, INIT_HANDOVER_NAME))).toBe(false);
	});

	// review5 S2: the mark taken is NOT a clean-up — init that ends leaving the rule (exit 0 here)
	test("init started and ended leaving the rule, no verdict: undone here once, said, the status init's", () => {
		const h = host({ fapolicyd: true, rule: 'leaves' });
		const before = ruleState(h);
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
		expect(run.code, run.err).toBe(0);
		expect(ruleState(h)).toEqual(before);
		expect(notStarted(run.err)).toEqual([]);
		expect(h.said()).not.toContain('restarted');
		expect(h.systemctlCalls()).toEqual([]);
		expect(notKept(run.err)).toEqual([
			`install.sh: init ended (status 0) without keeping ${join(h.rules, RULE)} (no ${INIT_RULE_KEPT_NAME} from init): ${join(h.rules, RULE)} was removed again, and fapolicyd read rules.d without this run's rule (fagenrules --load, no restart)`,
		]);
	});

	// init withdrew this run's rule, but an earlier run's file was there before: this run's copy puts it back
	test("an earlier run's file, init withdrew the rule: the earlier file put back from this run's copy", () => {
		const h = host({ fapolicyd: true, rule: 'withdraws' });
		earlier(h);
		const before = ruleState(h);
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
		expect(run.code, run.err).toBe(0);
		expect(ruleState(h)).toEqual(before);
		expect(notKept(run.err)).toEqual([]); // init did withdraw it: never said as "without keeping"
		expect(h.said()).not.toContain('restarted');
		expect(h.systemctlCalls()).toEqual([]);
		expect(withdrew(run.err)).toEqual([
			`install.sh: init withdrew its rule (status 0); the earlier ${join(h.rules, RULE)}: ${join(h.rules, RULE)} was put back as it was, and fapolicyd read rules.d without this run's rule (fagenrules --load, no restart)`,
		]);
	});

	// review f0931a3ea7 #3: an undo that is NOT confirmed is never a success — init's 0 or not
	for (const [what, opts, withEarlier] of [
		['init left the rule', { rule: 'leaves' }, false],
		["init withdrew it, the earlier file's put-back", { rule: 'withdraws' }, true],
	] as const) {
		test(`${what}, the undo NOT confirmed (fapolicyd does not reread): the line says so, the run ends 3 though init's status is 0`, () => {
			const h = host({ fapolicyd: true, fagenrules: 'once', restartFails: true, ...opts });
			if (withEarlier) earlier(h);
			const digest = digestOf(h, 'museo');
			const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
			expect(run.code, run.err).toBe(3);
			const lines = withEarlier ? withdrew(run.err) : notKept(run.err);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain('(status 0)');
			expect(lines[0]).toContain('NOT confirmed');
		});
	}

	// the verdict (init/run.ts: another run holds the instance lock at init's way out and may run by
	// the file): the rule is init's — kept, said with init's reason, no earlier copy put back over it
	for (const withEarlier of [false, true]) {
		test(`init's verdict that it keeps the rule${withEarlier ? " (an earlier run's file was there)" : ''}: kept, said with its reason, nothing put back over it`, () => {
			const h = host({ fapolicyd: true, rule: 'keeps' });
			if (withEarlier) earlier(h);
			const digest = digestOf(h, 'museo');
			const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
			expect(run.code, run.err).toBe(0);
			expect(kept(run.err)).toEqual([
				`install.sh: init kept ${join(h.rules, RULE)} (${INIT_RULE_KEPT_NAME}): another run of this instance holds its lock and may run by it`,
			]);
			expect([...notStarted(run.err), ...notKept(run.err)]).toEqual([]);
			expect(hasRule(h)).toBe(true);
			expect(readFileSync(join(h.rules, RULE), 'utf8')).not.toBe(EARLIER); // this run's rule, not the copy
			expect(existsSync(join(h.state('museo'), STAGE_DIR_NAME, 'rules.before'))).toBe(false);
			// the verdict's stage outlives the run (the kept rule may name it): never removed here
			expect(existsSync(join(h.state('museo'), STAGE_DIR_NAME, INIT_RULE_KEPT_NAME))).toBe(true);
		});
	}

	test("init's verdict as a symbolic link is not a verdict: the rule undone, nothing said as kept", () => {
		const h = host({ fapolicyd: true, rule: 'keepsLinked' });
		const before = ruleState(h);
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
		expect(run.code, run.err).toBe(0);
		expect(
			lstatSync(join(h.state('museo'), STAGE_DIR_NAME, INIT_RULE_KEPT_NAME)).isSymbolicLink(),
		).toBe(true); // planted
		expect(kept(run.err)).toEqual([]);
		expect(run.err).not.toContain('a reason elsewhere');
		expect(notKept(run.err)).toHaveLength(1);
		expect(ruleState(h)).toEqual(before);
	});

	test("init's reason reaches the terminal without its control bytes", () => {
		const h = host({ fapolicyd: true, rule: 'keepsNoisy' });
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
		expect(run.code, run.err).toBe(0);
		expect(kept(run.err)).toEqual([
			`install.sh: init kept ${join(h.rules, RULE)} (${INIT_RULE_KEPT_NAME}): held [31mby another run`,
		]);
		const control = [...run.err].filter(
			(char) => char !== '\n' && (char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f),
		);
		expect(control).toEqual([]);
	});

	test("a verdict a PREVIOUS init left in the stage is not this init's: removed before init starts, the rule undone", () => {
		const h = host({ fapolicyd: true, rule: 'leaves', staleVerdict: true });
		const before = ruleState(h);
		const digest = digestOf(h, 'museo');
		const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
		expect(run.code, run.err).toBe(0);
		expect(h.said()).toContain('stale verdict planted'); // the plant succeeded…
		expect(h.said()).not.toContain('verdict seen by init'); // …and was gone before init started
		expect(kept(run.err)).toEqual([]);
		expect(notKept(run.err)).toHaveLength(1);
		expect(ruleState(h)).toEqual(before);
	});

	test('init started on a terminal: its standard input is the terminal (it can ask)', async () => {
		const h = host({
			fapolicyd: true,
			rule: 'withdraws',
			meanwhile: (base) => `[ -t 0 ] && echo 'init stdin tty' >> '${base}/../log'`,
		});
		const digest = digestOf(h, 'museo');
		const ended = await h.terminal(
			h.argsOf('museo', ['--source-digest', digest, '--', '--dry-run']),
			'y',
			/./,
		);
		expect(ended.code, ended.screen).toBe(0);
		expect(h.said()).toContain('init stdin tty');
		expect(ended.screen).not.toContain('install.sh: init ');
	}, 60000);

	// A TERM to the SHELL alone while init runs (kill <pid of sh>): the shell is not killed under init —
	// init runs to its end (its census written, the rule withdrawn), then the run dies of the TERM it
	// noted, never of init's 0. Synced on markers, not a sleep (review5 #4): init waits for the test's
	// release, which the test writes only once the TERM was sent and the shell is still there.
	test('TERM to the shell alone while init runs: init finishes, then the run ends of the TERM', async () => {
		const h = host({
			fapolicyd: true,
			rule: 'withdraws',
			meanwhile: (base) =>
				`echo 'init waits' >> '${base}/../log'; while [ ! -e '${base}/../release' ]; do sleep 0.05; done`,
		});
		const before = ruleState(h);
		const digest = digestOf(h, 'museo');
		const child = h.spawn('museo', '--source-digest', digest, '--', '--dry-run');
		try {
			const until = Date.now() + 15000;
			while (!h.said().includes('init waits') && Date.now() < until) await Bun.sleep(20);
			expect(h.said()).toContain('init waits');
			process.kill(child.pid, 'SIGTERM');
			await Bun.sleep(100);
			expect(() => process.kill(child.pid, 0)).not.toThrow(); // the shell waits on init: not killed under it
			writeFileSync(join(h.root, 'release'), '');
			const code = await child.exited;
			const err = await new Response(child.stderr).text();
			expect(code, err).toBe(143);
			// init ran to its end: its withdrawal (a reload) came after the wait was released
			expect(h.said().lastIndexOf('reloaded')).toBeGreaterThan(h.said().indexOf('init waits'));
			expect(existsSync(join(h.state('museo'), STAGE_DIR_NAME))).toBe(false); // C11 S4 F4: then the stage removed
			expect([...notStarted(err), ...notKept(err)]).toEqual([]);
			expect(ruleState(h)).toEqual(before);
		} finally {
			killGroup(child.pid);
		}
	}, 30000);

	// A TERM or HUP to the run's group while init runs (a service stop, a dropped session): it reaches
	// init itself, which dies with no clean-up (a stand-in with default dispositions); the shell then
	// undoes exactly once — after the hand-over (review5 S2: the leak 662a641cba pinned as correct) as
	// before it — and dies of the signal.
	for (const [signal, status] of [
		['SIGTERM', 143],
		['SIGHUP', 129],
	] as const) {
		for (const takes of [true, false]) {
			test(`${signal} to the group while ${takes ? 'init runs (hand-over taken)' : 'a process that never took the hand-over runs'}: reaches it, the earlier file put back once, the run ends ${status}`, async () => {
				const h = host({ fapolicyd: true, hang: true, takesHandover: takes, rule: 'withdraws' });
				earlier(h);
				const before = ruleState(h);
				const digest = digestOf(h, 'museo');
				const child = h.spawn('museo', '--source-digest', digest, '--', '--dry-run');
				try {
					const until = Date.now() + 15000;
					while (!h.said().includes('hanging') && Date.now() < until) await Bun.sleep(20);
					expect(h.said()).toContain('hanging');
					process.kill(-child.pid, signal);
					const timer = setTimeout(() => killGroup(child.pid), 10000);
					const code = await child.exited;
					clearTimeout(timer);
					const err = await new Response(child.stderr).text();
					expect(code, err).toBe(status);
					const lines = takes ? notKept(err) : notStarted(err);
					expect(lines).toHaveLength(1);
					expect(lines[0]).toContain(`, ${signal} noted)`);
					expect(err.split('was put back as it was')).toHaveLength(2);
					expect(ruleState(h)).toEqual(before);
					expect(existsSync(join(h.state('museo'), STAGE_DIR_NAME))).toBe(false); // C11 S4 F4
				} finally {
					killGroup(child.pid);
				}
			}, 30000);
		}
	}
});

// review5 S2, by the REAL init: the real Bun runs the real cli.ts under main's staged_handover — and a
// variant that takes the mark at its very entry (662a641cba's order) and then runs the real runInit,
// so a start that took the mark and then dies (a TERM/HUP) or ends early (USAGE, a refusal) is
// measured whatever init's own order and handlers are: install.sh's backstop alone leaves rules.d as
// before. A preload stalls the process right after it removed the mark (the window in which a signal
// finds init started and not cleaned up).
describe('install.sh under the REAL init: no staged rule outlives the run (review5 S2)', () => {
	const RULE = '40-dedalo-pubhost-init-museo.rules';
	const EARLIER =
		'# dedalo-fapolicyd-rules: pubhost-init-museo\nallow perm=execute all : dir=/elsewhere/\n';
	const CLI = join(import.meta.dir, '..', 'src', 'provision', 'cli.ts');
	const RUN = join(import.meta.dir, '..', 'src', 'provision', 'init', 'run.ts');
	/** <dir>/entry.ts: take the mark first thing (the CLI-entry order), then the real runInit. */
	const takesAtEntry = (dir: string) => {
		const entry = join(dir, 'entry.ts');
		writeFileSync(
			entry,
			`import { takeInitHandover } from '${CLI}';\nimport { runInit } from '${RUN}';\ntakeInitHandover(process.cwd(), line => process.stderr.write(line + '\\n'));\nprocess.exit(await runInit(process.argv.slice(3)));\n`,
		);
		return entry;
	};
	/** <dir>/stall.ts: once the mark is removed, say so (<dir>/taken) and stall 30 s. */
	const stall = (dir: string) => {
		const preload = join(dir, 'stall.ts');
		writeFileSync(
			preload,
			`const fs = require('node:fs');\nconst unlink = fs.unlinkSync;\nfs.unlinkSync = (path: string) => {\n  unlink(path);\n  if (String(path).endsWith('/${INIT_HANDOVER_NAME}')) {\n    fs.writeFileSync('${join(dir, 'taken')}', '');\n    Bun.sleepSync(30000);\n  }\n};\n`,
		);
		return preload;
	};
	/** <dir>/none.ts: a preload that does nothing (the run as it is). */
	const noPreload = (dir: string) => {
		const preload = join(dir, 'none.ts');
		writeFileSync(preload, 'export {};\n');
		return preload;
	};
	const ruleState = (h: ReturnType<typeof host>) => {
		const { rules, loaded } = h.seen();
		return { rules, loaded };
	};

	const ROOT = process.geteuid?.() === 0;
	const realOf = (variant: 'cli.ts' | 'takes at entry', dir: string, stalled: boolean) => ({
		entry: variant === 'cli.ts' ? CLI : takesAtEntry(dir),
		preload: stalled ? stall(dir) : noPreload(dir),
	});
	/** The host with an earlier run's file of the rule's name, read by fapolicyd. */
	const hostWithEarlier = (realInit: { readonly entry: string; readonly preload: string }) => {
		const h = host({ fapolicyd: true, realInit });
		writeFileSync(join(h.rules, RULE), EARLIER);
		h.loadNow();
		return h;
	};

	// C11 S4b F5 (beta9 ruling, option A): the re-run line after a refused command (status 2) is
	// INIT's, built from install.sh's own rerun_args: no --decide — whichever part init refused (an
	// item it does not have, a pair it cannot read, the = spelling) — every other word as given, and
	// said; a command with no --decide repeated whole. The REAL init, on BOTH of install.sh's paths:
	// EXEC (no fapolicyd) and CHILD (fapolicyd running: init's line comes BEFORE install.sh's settle
	// lines, and install.sh prints no status-2 line of its own). (A value init does not offer is
	// refused past its guards, which refuse off root: init_run.test.ts gates that refusal.)
	/** <dir>/plant.ts: replaces the stage's rerun_args with <text> (another run's, another instance's) before init runs. */
	const plantRerunArgs = (dir: string, text: string) => {
		const preload = join(dir, 'plant.ts');
		writeFileSync(
			preload,
			`require('node:fs').writeFileSync(process.cwd() + '/${RERUN_ARGS_NAME}', ${JSON.stringify(text)});\n`,
		);
		return preload;
	};
	const realRefusal = (path: 'exec' | 'child') =>
		host({
			fapolicyd: path === 'child',
			realInit: { entry: CLI, preload: noPreload(fresh('real')) },
		});
	for (const path of ['exec', 'child'] as const) {
		for (const [what, decide] of [
			['an unknown item', ['--decide', 'nosuch.item=yes']],
			['a malformed pair', ['--decide', 'bogus']],
			['the = spelling', ['--decide=host.web=apache']],
		] as const) {
			test(`${path} path, status 2 with ${what}: init's re-run line has no --decide, every other word intact, and says so`, () => {
				const h = realRefusal(path);
				const digest = digestOf(h, 'museo');
				const run = h.run(
					'museo',
					'--source-digest',
					digest,
					'--',
					'--dry-run',
					...decide,
					'--yes',
				);
				expect(h.said()).toContain('real init');
				expect(run.code, run.err).toBe(2);
				const lines = run.err.split('\n');
				const at = lines.indexOf(`${REFUSED} — ${WITHOUT_DECIDE}`);
				expect(at, run.err).toBeGreaterThan(-1);
				expect(lines[at + 1]).toBe(
					rerunLine(h.argsOf('museo', ['--source-digest', digest, '--', '--dry-run', '--yes'])),
				);
				expect(lines.filter((line) => line.startsWith('then re-run: '))).toHaveLength(1);
				expect(run.err).not.toContain(SH_REFUSED);
				// the child path: install.sh's settle line (the rule put back) comes AFTER init's
				if (path === 'child')
					expect(
						lines.findIndex((line) =>
							/^install\.sh: init (did not start|ended) \(status 2\)/.test(line),
						),
					).toBeGreaterThan(at + 1);
			}, 60000);
		}
		test(`${path} path, status 2 with no --decide: init's line and the whole command`, () => {
			const h = realRefusal(path);
			const digest = digestOf(h, 'museo');
			const run = h.run('museo', '--source-digest', digest, '--', '--dry-run', '--bogus');
			expect(run.code, run.err).toBe(2);
			const lines = run.err.split('\n');
			const at = lines.indexOf(REFUSED);
			expect(at, run.err).toBeGreaterThan(-1);
			expect(lines[at + 1]).toBe(
				rerunLine(h.argsOf('museo', ['--source-digest', digest, '--', '--dry-run', '--bogus'])),
			);
			expect(run.err).not.toContain(WITHOUT_DECIDE);
			expect(run.err).not.toContain(SH_REFUSED);
		}, 60000);
	}
	// beta9 condition 2: a rerun_args that is not THIS run's — another run's words, another instance —
	// gives no re-run line, and says why (never a wrong command). The REAL init reads the file the
	// stand-in Bun planted in the stage before it execs init.
	for (const [what, planted, why] of [
		[
			"another run's words",
			(cwd: string) => `cd ${cwd} && sh install.sh museo -- --dry-run --resume\n`,
			"the words after its -- are not the ones this init was given: another run's",
		],
		[
			'another instance',
			(cwd: string) => `cd ${cwd} && sh install.sh other_org -- --dry-run --decide bogus\n`,
			"it names the instance 'other_org', not 'museo'",
		],
	] as const) {
		test(`a stage file that is not this run's (${what}): no re-run line, said why`, () => {
			const h = host({
				fapolicyd: false,
				realInit: { entry: CLI, preload: plantRerunArgs(fresh('real'), planted('/x')) },
			});
			const digest = digestOf(h, 'museo');
			const run = h.run('museo', '--source-digest', digest, '--', '--dry-run', '--decide', 'bogus');
			expect(run.code, run.err).toBe(2);
			expect(run.err).not.toContain('then re-run:');
			expect(run.err).toContain(`provision init: no command to run again is shown: `);
			expect(run.err).toContain(why);
		}, 60000);
	}

	for (const variant of ['cli.ts', 'takes at entry'] as const) {
		test(`${variant}: an early USAGE after the start (an unknown --decide) — rules.d as before`, () => {
			const h = hostWithEarlier(realOf(variant, fresh('real'), false));
			const before = ruleState(h);
			const digest = digestOf(h, 'museo');
			const run = h.run(
				'museo',
				'--source-digest',
				digest,
				'--',
				'--dry-run',
				'--decide',
				'no.such.item=x',
			);
			expect(h.said()).toContain('real init');
			expect(run.code, run.err).toBe(2); // init's own USAGE
			expect(run.err).toContain('provision init: --decide no.such.item: no such item');
			// the entry variant took the mark (started, did not clean up); init's own order (5d5736d463)
			// takes it only past its guards, after the arguments: the mark is still there
			expect(run.err).toContain(
				variant === 'takes at entry'
					? 'install.sh: init ended (status 2) without keeping '
					: 'install.sh: init did not start (status 2) ',
			);
			expect(run.err.split('was put back as it was')).toHaveLength(2);
			expect(ruleState(h)).toEqual(before);
			// C11 S4 F2/F4: the command to run again; the stage this run made, removed. C11 S4b F5 (option
			// A): init's line, without the refused --decide (the run asks instead), said so — BEFORE
			// install.sh's settle line, which adds no status-2 line of its own
			const lines = run.err.split('\n');
			const at = lines.indexOf(`${REFUSED} — ${WITHOUT_DECIDE}`);
			expect(at, run.err).toBeGreaterThan(-1);
			expect(lines[at + 1]).toBe(
				rerunLine(h.argsOf('museo', ['--source-digest', digest, '--', '--dry-run'])),
			);
			expect(lines.findIndex((line) => line.includes('was put back as it was'))).toBeGreaterThan(
				at + 1,
			);
			expect(run.err).not.toContain(SH_REFUSED);
			expect(existsSync(join(h.state('museo'), STAGE_DIR_NAME))).toBe(false);
		}, 60000);
	}

	// A signal once init took the mark: the stall preload holds the process right after the take, the
	// signal is sent to the group, the run dies of it and rules.d is as before. The REAL cli.ts takes
	// the mark only past its guards, which refuse off root (the euid guard) — there it is measured on
	// root only (skipped elsewhere, said in the name); off root its honest leg is the refusal below.
	const signalAfterTake = async (
		variant: 'cli.ts' | 'takes at entry',
		signal: 'SIGTERM' | 'SIGHUP',
		status: number,
	) => {
		const dir = fresh('real');
		const h = hostWithEarlier(realOf(variant, dir, true));
		const before = ruleState(h);
		const digest = digestOf(h, 'museo');
		const child = h.spawn('museo', '--source-digest', digest, '--', '--dry-run');
		const kill = () => {
			try {
				process.kill(-child.pid, 'SIGKILL');
			} catch {
				// ESRCH: the group is gone
			}
		};
		try {
			let ended = false;
			void child.exited.then(() => {
				ended = true;
			});
			const until = Date.now() + 20000;
			while (!existsSync(join(dir, 'taken')) && !ended && Date.now() < until) await Bun.sleep(20);
			expect(existsSync(join(dir, 'taken'))).toBe(true);
			process.kill(-child.pid, signal);
			const timer = setTimeout(kill, 15000);
			const code = await child.exited;
			clearTimeout(timer);
			const err = await new Response(child.stderr).text();
			expect(code, err).toBe(status);
			expect(err.split('was put back as it was')).toHaveLength(2);
			expect(ruleState(h)).toEqual(before);
		} finally {
			kill();
		}
	};
	for (const [signal, status] of [
		['SIGTERM', 143],
		['SIGHUP', 129],
	] as const) {
		test(
			`takes at entry: ${signal} to the group once init took the mark — the earlier file put back, rules.d as before`,
			() => signalAfterTake('takes at entry', signal, status),
			60000,
		);
		test.if(ROOT)(
			`cli.ts (root only; skipped off root, where init's guards refuse before the take): ${signal} to the group once init took the mark — rules.d as before`,
			() => signalAfterTake('cli.ts', signal, status),
			60000,
		);
	}

	test.if(!ROOT)(
		"cli.ts off root: init's guards refuse before the take — the mark kept, no signal sent, the did-not-start undo, rules.d as before",
		() => {
			const dir = fresh('real');
			const h = hostWithEarlier(realOf('cli.ts', dir, true));
			const before = ruleState(h);
			const digest = digestOf(h, 'museo');
			const run = h.run('museo', '--source-digest', digest, '--', '--dry-run');
			expect(h.said()).toContain('real init');
			expect(existsSync(join(dir, 'taken'))).toBe(false);
			expect(run.code, run.err).toBe(3); // REFUSED by the guards
			expect(run.err).toContain('install.sh: init did not start (status 3) ');
			expect(run.err.split('was put back as it was')).toHaveLength(2);
			expect(ruleState(h)).toEqual(before);
		},
		60000,
	);
});
