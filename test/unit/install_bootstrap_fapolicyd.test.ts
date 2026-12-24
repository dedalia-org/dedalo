/**
 * THE BOOTSTRAP UNDER FAPOLICYD (C6 campaign 2026-11-30, S4: RHEL 10.2, fapolicyd running). Measured:
 * the production install died with `bun-shared/<pin>/bun: Operation not permitted`, then 426 EPERM
 * package copies, and install.sh blamed the npm registry; trusting the work tree file by file
 * overflowed fapolicyd's database (MDB_MAP_FULL). Held here, against install.sh in library mode:
 *
 *   - its rule file IS fapolicyd_rules.ts's (constants and bytes — the shell twin cannot drift);
 *   - the file is written only when it changed, and a file of our name that is not ours is refused;
 *   - with fapolicyd running, root writes it and has fapolicyd read it (fapolicyd_load: a reload,
 *     the restart only its fallback — C11 S4b F3) — only for runtime directories
 *     that are root's alone, all the way up (root_only_dir: an execute rule lets every account run
 *     any program under the directory it names); another account is refused and told to run as
 *     root, with NO rule for the Bun under its own cache; with fapolicyd not running nothing happens;
 *   - a directory a rule cannot name stops the gate, whichever argument holds it (`die` inside
 *     $(…) ends only the subshell: each directory is resolved in an assignment of its own);
 *   - a failed dependency install is named as fapolicyd (EPERM) when it runs, as the network when not;
 *   - main() runs the gate BEFORE the dependency install (the first Bun that reads a .js file).
 *
 * fapolicyd itself is not here (macOS CI has none): a fake `systemctl` on PATH plays it, and the rules
 * directory is repointed after sourcing — the gate reads it through $FAPOLICYD_RULES_DIR.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	FAPOLICYD_RULES_DIR,
	FAPOLICYD_RULES_PREFIX,
	judgeRuntimeDir,
	type RootOnlyRuntime,
	renderFapolicydRules,
} from '../../publication/host_agent/src/provision/fapolicyd_rules.ts';
import {
	expectOldOrNewSet,
	failNth,
	killAfter,
	ShellDrill,
	snapshotSet,
} from '../helpers/shell_drill.ts';

/** A runtime directory as the renderer takes it: judged, here on a host where it is root's alone. */
function rootOnly(dir: string): RootOnlyRuntime {
	const verdict = judgeRuntimeDir(dir, () => ({ type: 'dir', uid: 0, mode: 0o755 }));
	if (!verdict.ok) throw new Error(verdict.reason);
	return verdict.runtime;
}

const INSTALL_SH = join(import.meta.dir, '../../install.sh');
const scratch = mkdtempSync(join(tmpdir(), 'dedalo_bootstrap_fapolicyd_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let serial = 0;
const dir = (name: string) => {
	const path = join(scratch, `${name}_${serial++}`);
	mkdirSync(path, { recursive: true });
	return path;
};

/** A fake systemctl: `is-active` answers <active>, every call is logged. */
function fakeSystemctl(active: boolean): { bin: string; log: string } {
	const bin = dir('bin');
	const log = join(bin, 'calls.log');
	writeFileSync(
		join(bin, 'systemctl'),
		`#!/bin/sh\necho "$*" >> "${log}"\ncase "$1" in is-active) exit ${active ? 0 : 3} ;; esac\nexit 0\n`,
	);
	chmodSync(join(bin, 'systemctl'), 0o755);
	return { bin, log };
}

/**
 * util-linux `flock` and coreutils `timeout` where the host has them (Linux, CI); on Darwin (neither)
 * stand-ins with the same semantics for the forms install.sh uses:
 *   - `flock [-s|-x] [-n|-w <s>] <fd>`: perl's flock(2) on the INHERITED descriptor, so the lock sits
 *     on the shell's open file description and outlives the stand-in, exactly as with util-linux;
 *   - `timeout [--foreground] [-k <k>] <s> <cmd…>`: <cmd> killed (TERM, then KILL <k> s later, 1 by default) after <s> seconds, status
 *     124; without --foreground it leaves the caller's process group first, as coreutils' does (the
 *     terminal's Ctrl-C then never reaches <cmd>: review6 #5);
 *   - `flock -w <s>`: a BLOCKING flock(2) cut by an alarm, as util-linux (the kernel wakes a waiter).
 * Null when the host has both.
 */
const FLOCK_DIR = (() => {
	const host = '/usr/bin:/bin:/usr/sbin:/sbin';
	const needFlock = Bun.which('flock', { PATH: host }) === null;
	const needTimeout = Bun.which('timeout', { PATH: host }) === null;
	if (!needFlock && !needTimeout) return null;
	const bin = join(scratch, 'flock_bin');
	mkdirSync(bin, { recursive: true });
	if (needFlock) {
		writeFileSync(
			join(bin, 'flock'),
			`#!/bin/sh
exec perl -MFcntl=:flock -e 'my ($m,$n,$fd,$w)=(LOCK_EX,0,undef,undef); while (@ARGV) { my $a=shift @ARGV; if ($a eq "-s") {$m=LOCK_SH} elsif ($a eq "-x") {$m=LOCK_EX} elsif ($a eq "-n") {$n=LOCK_NB} elsif ($a eq "-w") {$w=shift @ARGV} elsif ($a =~ /^\\d+$/) {$fd=$a} else { die "flock stand-in: $a\\n" } } open(my $h, ">>&=", $fd) or die "fd $fd: $!\\n"; if (defined $w) { $SIG{ALRM}=sub { exit 1 }; alarm $w; flock($h,$m) ? exit 0 : exit 1 } flock($h, $m|$n) ? exit 0 : exit 1' -- "$@"
`,
		);
		chmodSync(join(bin, 'flock'), 0o755);
	}
	if (needTimeout) {
		writeFileSync(
			join(bin, 'timeout'),
			`#!/bin/sh
exec perl -e 'my ($fg,$k)=(0,1); while (@ARGV && $ARGV[0] =~ /^-/) { my $o=shift @ARGV; if ($o eq "--foreground") {$fg=1} elsif ($o eq "-k") {$k=shift @ARGV} else { die "timeout stand-in: $o\\n" } } my $s=shift @ARGV; setpgrp(0,0) unless $fg; my $pid=fork; if (!$pid) { exec @ARGV or exit 127 } $SIG{ALRM}=sub { kill "TERM",$pid; sleep $k; kill "KILL",$pid; waitpid($pid,0); exit 124 }; alarm $s; waitpid($pid,0); exit(($? & 127) ? 128+($? & 127) : $? >> 8)' -- "$@"
`,
		);
		chmodSync(join(bin, 'timeout'), 0o755);
	}
	return bin;
})();
let holds = 0;

/**
 * Runs <body> with install.sh sourced in library mode. FAPOLICYD_HOLD_LOCK is a fresh file of the
 * scratch tree per call (never /run), unless <body> sets its own after it.
 */
function lib(body: string, path = '/usr/bin:/bin:/usr/sbin:/sbin', timeoutMs?: number) {
	const hold = join(scratch, `hold_${holds++}.lock`);
	const child = Bun.spawnSync(
		// fagenrules pinned to a name that cannot exist (review of e7c43aa163 #8): a leg that wants one
		// sets its own stand-in — never whatever the host's PATH resolves
		[
			'sh',
			'-c',
			`set -- --lib; . "${INSTALL_SH}"; FAPOLICYD_HOLD_LOCK='${hold}'; FAPOLICYD_FAGENRULES=/nonexistent/fagenrules; ${body}`,
		],
		{
			cwd: scratch,
			...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
			env: { PATH: FLOCK_DIR === null ? path : `${FLOCK_DIR}:${path}`, HOME: scratch },
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);
	return {
		code: child.exitCode ?? -1,
		stdout: child.stdout.toString(),
		stderr: child.stderr.toString(),
	};
}

describe("the bootstrap's rule file is fapolicyd_rules.ts's", () => {
	test('the constants are equal', () => {
		const said = lib('printf "%s|%s" "$FAPOLICYD_RULES_DIR" "$FAPOLICYD_RULES_PREFIX"');
		expect(said.stdout).toBe(`${FAPOLICYD_RULES_DIR}|${FAPOLICYD_RULES_PREFIX}`);
	});

	test('the bytes are equal (one and several runtimes and trees)', () => {
		const cases = [
			{ runtimes: ['/var/lib/dedalo-install/bun'], trees: ['/home/op/dedalo'] },
			{
				runtimes: ['/var/lib/dedalo-install/bun', '/var/lib/dedalo-install/bun-shared'],
				trees: ['/home/op/dedalo', '/var/lib/dedalo-install', '/home/op/.bun/install/cache'],
			},
		];
		for (const { runtimes, trees } of cases) {
			const writer = "install.sh (the installer's bootstrap)";
			const shell = lib(
				`fapolicyd_rules_text installer "${writer}" '${runtimes.join(' ')}' '${trees.join(' ')}'`,
			);
			expect(shell.code).toBe(0);
			expect(shell.stdout).toBe(
				renderFapolicydRules({
					name: 'installer',
					writer,
					runtimes: runtimes.map(rootOnly),
					trees,
				}),
			);
		}
	});

	test('a directory a rule cannot name unquoted is refused; a symbolic link is named resolved', () => {
		const spaced = dir('with space');
		const refused = lib(`rule_dir '${spaced}'`);
		expect(refused.code).toBe(3);
		expect(refused.stderr).toContain('cannot be named in a rule');
		const real = dir('real');
		const link = join(scratch, `link_${serial++}`);
		symlinkSync(real, link);
		const resolved = lib(`rule_dir '${link}'`);
		expect(resolved.stdout.trim()).toBe(lib(`cd '${real}' && pwd -P`).stdout.trim());
	});
});

describe('the file is written once, and only ours is replaced', () => {
	const TEXT = renderFapolicydRules({
		name: 'installer',
		writer: 'w',
		runtimes: [rootOnly('/r')],
		trees: ['/t'],
	}).trimEnd();

	test('written, then unchanged (status 1), then rewritten when the text changes', () => {
		const rules = dir('rules');
		const file = join(rules, `${FAPOLICYD_RULES_PREFIX}installer.rules`);
		expect(
			lib(`fapolicyd_write_rules '${rules}' installer '${TEXT}'; echo "status $?"`).stdout,
		).toBe('status 0\n');
		expect(readFileSync(file, 'utf8')).toBe(`${TEXT}\n`);
		expect(
			lib(`fapolicyd_write_rules '${rules}' installer '${TEXT}' || echo "status $?"`).stdout,
		).toBe('status 1\n');
		const next = TEXT.replace('dir=/t/', 'dir=/u/');
		expect(
			lib(`fapolicyd_write_rules '${rules}' installer '${next}'; echo "status $?"`).stdout,
		).toBe('status 0\n');
		expect(readFileSync(file, 'utf8')).toBe(`${next}\n`);
		expect(existsSync(`${file}.new`)).toBe(false);
	});

	// The one rename install.sh does to live state (Q9.3): the rule file fapolicyd reads is the OLD
	// one or the NEW one, whole, whatever happens at that rename. The tracked script's exact bytes
	// in library mode (a runner sources it and calls the function), its real `mv` wrapped.
	function rulesDrill(): { drill: ShellDrill; runner: string } {
		const root = dir('rules_drill');
		const runner = join(root, 'lib_runner.sh');
		writeFileSync(
			runner,
			'#!/bin/sh\nscript=$1 fn=$2 a1=$3 a2=$4 a3=$5\nset -- --lib\n. "$script"\n"$fn" "$a1" "$a2" "$a3"\n',
		);
		chmodSync(runner, 0o755);
		const drill = new ShellDrill({ subject: 'install.sh', root: join(root, 'drill') });
		drill.wrap('mv');
		return { drill, runner };
	}

	test('drill: the rule file rename FAILS or is KILLED — the file fapolicyd reads is old or new, whole', () => {
		const NEXT = TEXT.replace('dir=/t/', 'dir=/v/');
		const name = `${FAPOLICYD_RULES_PREFIX}installer.rules`;
		const sets = { old: { [name]: `${TEXT}\n` }, new: { [name]: `${NEXT}\n` } };
		for (const mode of ['fail', 'kill'] as const) {
			const rules = dir('rules');
			const file = join(rules, name);
			writeFileSync(file, `${TEXT}\n`);
			const { drill, runner } = rulesDrill();
			drill.inject(
				mode === 'fail'
					? failNth('mv', { id: 'rules_rename', match: { lastArg: file } })
					: killAfter('mv', { id: 'rules_rename', match: { lastArg: file } }),
			);
			const run = drill.run(['fapolicyd_write_rules', rules, 'installer', NEXT], {
				interpreter: runner,
			});
			expect(drill.fired('rules_rename'), `${mode}: the rename was reached`).toBe(true);
			// a failed rename keeps the old file (and says so); a kill after it leaves the new one
			expect(expectOldOrNewSet(snapshotSet(rules, [name]), sets)).toBe(
				mode === 'fail' ? 'old' : 'new',
			);
			if (mode === 'fail') {
				expect(run.code, run.stderr).toBe(3);
				expect(run.stderr).toContain(`cannot write ${file}`);
			} else expect(run.signal).toBe('SIGKILL');
		}
	});

	test("an operator's file of that name is refused and kept", () => {
		const rules = dir('rules');
		const file = join(rules, `${FAPOLICYD_RULES_PREFIX}installer.rules`);
		writeFileSync(file, 'allow perm=any all : all\n');
		const refused = lib(`fapolicyd_write_rules '${rules}' installer '${TEXT}'`);
		expect(refused.code).toBe(3);
		expect(refused.stderr).toContain("is not Dédalo's");
		expect(readFileSync(file, 'utf8')).toBe('allow perm=any all : all\n');
	});
});

describe('fapolicyd_gate', () => {
	const cache = dir('cache');
	const tree = dir('tree');

	test('fapolicyd not running: nothing is written, nothing restarted', () => {
		const rules = dir('rules');
		const fake = fakeSystemctl(false);
		const run = lib(
			`FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_gate 0 '${cache}' '${tree}' Darwin; echo done`,
			`${fake.bin}:/usr/bin:/bin`,
		);
		expect(run.stdout).toBe('done\n');
		expect(existsSync(join(rules, `${FAPOLICYD_RULES_PREFIX}installer.rules`))).toBe(false);
		expect(readFileSync(fake.log, 'utf8')).not.toContain('restart');
	});

	/** The gate's own test: the scratch directories are this account's, never root's — stubbed HERE only. */
	const ROOTS_ALONE = 'root_only_dir() { :; }; ';
	const restartsIn = (log: string) =>
		readFileSync(log, 'utf8')
			.split('\n')
			.filter((line) => line === 'try-restart fapolicyd').length;

	test('fapolicyd running, root: the file names the bootstrap runtimes and trees; fapolicyd is restarted once', () => {
		const rules = dir('rules');
		const fake = fakeSystemctl(true);
		const gate = `${ROOTS_ALONE}FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_gate 0 '${cache}' '${tree}' Darwin`;
		// The file as it stands WHILE the run holds it (it is withdrawn when the run ends).
		const run = lib(
			`${gate}; cat '${join(rules, `${FAPOLICYD_RULES_PREFIX}installer.rules`)}'`,
			`${fake.bin}:/usr/bin:/bin`,
		);
		expect(run.code, run.stderr).toBe(0);
		expect(run.stderr).toContain('fapolicyd is running: wrote');
		expect(run.stderr).toContain('removed when the last run of it ends');
		const real = (path: string) => lib(`cd '${path}' && pwd -P`).stdout.trim();
		const text = run.stdout;
		expect(text.startsWith('# dedalo-fapolicyd-rules: installer\n')).toBe(true);
		expect(text).toContain(`allow perm=execute all : dir=${real(cache)}/bun/\n`);
		expect(text).toContain(`allow perm=execute all : dir=${real(cache)}/bun-shared/\n`);
		expect(text).toContain(`allow perm=open dir=${real(cache)}/bun/ : dir=${real(tree)}/\n`);
		expect(text).toContain(`allow perm=open dir=${real(cache)}/bun/ : dir=${real(cache)}/\n`);
		expect(
			text
				.split('\n')
				.filter((line) => !line.startsWith('#'))
				.join('\n'),
		).not.toMatch(/trust|perm=any/);
	});

	test('a staged release: the cache names its tree, so two runs of one release hold the SAME text (RDA-1722)', () => {
		// Each run stages the release in a directory of its own; naming it would refuse the second run.
		const rules = dir('rules');
		const texts = ['run.1.aaaaaa', 'run.2.bbbbbb'].map((name) => {
			const staged = join(cache, 'release', 'f'.repeat(64), 'tree', name);
			mkdirSync(staged, { recursive: true });
			const run = lib(
				`${ROOTS_ALONE}FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_gate 0 '${cache}' '${staged}' Darwin; cat '${join(rules, `${FAPOLICYD_RULES_PREFIX}installer.rules`)}'`,
				`${fakeSystemctl(true).bin}:/usr/bin:/bin`,
			);
			expect(run.code, run.stderr).toBe(0);
			return run.stdout;
		});
		const real = lib(`cd '${cache}' && pwd -P`).stdout.trim();
		expect(texts[0]).toContain(`allow perm=open dir=${real}/bun/ : dir=${real}/\n`);
		expect(texts[0]).toBe(texts[1] as string);
	});

	test('a file already holding the same text is not rewritten and fapolicyd not restarted for it', () => {
		const rules = dir('rules');
		const fake = fakeSystemctl(true);
		// Two gates in ONE run (the file is withdrawn when a run ends): the second finds it unchanged.
		const gate = `${ROOTS_ALONE}FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_gate 0 '${cache}' '${tree}' Darwin`;
		const run = lib(
			`${gate}; cp '${fake.log}' '${fake.log}.one'; ${gate}; cp '${fake.log}' '${fake.log}.two'`,
			`${fake.bin}:/usr/bin:/bin`,
		);
		expect(run.code).toBe(0);
		expect(restartsIn(`${fake.log}.one`)).toBe(1);
		expect(restartsIn(`${fake.log}.two`)).toBe(1);
	});

	test('fapolicyd running, another account: refused and told to run as root — no rule for a Bun under its own cache (review 2c8d3d9bb9 F2)', () => {
		const rules = dir('rules');
		const fake = fakeSystemctl(true);
		const run = lib(
			`FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_gate 1000 '${cache}' '${tree}' Darwin; echo went-on`,
			`${fake.bin}:/usr/bin:/bin`,
		);
		expect(run.code).toBe(3);
		expect(run.stdout).toBe('');
		expect(run.stderr).toContain('fapolicyd is running on this host');
		expect(run.stderr).toContain('run this bootstrap as root');
		expect(run.stderr).toContain('/var/lib/dedalo-install');
		// Nothing an operator could paste as a rule: no rule line, no marker line.
		expect(run.stderr).not.toMatch(/allow perm=|# dedalo-fapolicyd-rules:/);
		expect(existsSync(join(rules, `${FAPOLICYD_RULES_PREFIX}installer.rules`))).toBe(false);
	});

	test("root, a runtime directory that is not root's alone: no rule file, the bootstrap stops (review 2c8d3d9bb9 F2)", () => {
		// The scratch cache is this account's own, under a temp tree that is another account's or
		// writable by all (so the case holds whoever runs the suite, root included).
		const rules = dir('rules');
		const fake = fakeSystemctl(true);
		const run = lib(
			`FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_gate 0 '${cache}' '${tree}' Darwin; echo went-on`,
			`${fake.bin}:/usr/bin:/bin`,
		);
		expect(run.code).toBe(3);
		expect(run.stdout).toBe('');
		expect(run.stderr).toContain("is not root's alone");
		expect(run.stderr).toContain('no rule is written');
		expect(existsSync(join(rules, `${FAPOLICYD_RULES_PREFIX}installer.rules`))).toBe(false);
		expect(readFileSync(fake.log, 'utf8')).not.toContain('restart');
	});

	test("root_only_dir: root's own tree passes, an absent leaf too", () => {
		// /usr/lib: root-owned, 0755, under root-owned / and /usr on every supported host and on macOS.
		expect(lib('root_only_dir /usr/lib; echo ok').stdout).toBe('ok\n');
		expect(lib('root_only_dir /usr/lib/dedalo_absent_x/bun; echo ok').stdout).toBe('ok\n');
	});

	test("root_only_dir: a directory under an account's or a world-writable tree, and a symbolic link, are refused", () => {
		const own = dir('own');
		const refused = lib(`root_only_dir '${own}/bun'; echo went-on`);
		expect([refused.code, refused.stdout]).toEqual([3, '']);
		expect(refused.stderr).toContain("is not root's alone");
		const link = join(scratch, `runtime_link_${serial++}`);
		symlinkSync('/usr/lib', link);
		const linked = lib(`root_only_dir '${link}'; echo went-on`);
		expect([linked.code, linked.stdout]).toEqual([3, '']);
		expect(linked.stderr).toContain('is a symbolic link');
	});

	test('a directory a rule cannot name stops the gate, whichever argument holds it (review 2c8d3d9bb9 F5)', () => {
		// Measured before the fix: `_trees="$(rule_dir <tree>) $(rule_dir <cache>)"` — the refusal was
		// printed by the first substitution's subshell, the assignment took the LAST one's status (0),
		// and the bootstrap went on to write a rule file with a hole in it.
		const spacedTree = dir('tree with space');
		const spacedCache = dir('cache with space');
		for (const [cacheArg, treeArg] of [
			[cache, spacedTree],
			[spacedCache, tree],
		]) {
			const rules = dir('rules');
			const fake = fakeSystemctl(true);
			const run = lib(
				`${ROOTS_ALONE}FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_gate 0 '${cacheArg}' '${treeArg}' Darwin; echo went-on`,
				`${fake.bin}:/usr/bin:/bin`,
			);
			expect([run.code, run.stdout]).toEqual([3, '']);
			expect(run.stderr).toContain('cannot be named in a rule');
			expect(existsSync(join(rules, `${FAPOLICYD_RULES_PREFIX}installer.rules`))).toBe(false);
			expect(readFileSync(fake.log, 'utf8')).not.toContain('restart');
		}
	});

	test('no assignment in install.sh holds two command substitutions that can refuse (the shape of F5)', () => {
		const source = readFileSync(INSTALL_SH, 'utf8');
		const twice = source
			.split('\n')
			.filter((line) =>
				/^\s*_?[A-Za-z_]+="?[^#]*\$\((rule_dir|deps_user|cache_root)\b.*\$\(/.test(line),
			);
		expect(twice).toEqual([]);
	});
});

/**
 * Kills a process group (a child spawned `detached` leads its own). Called after the leader was
 * awaited too, to sweep what it left: ESRCH (nothing left) is the clean case.
 */
function killGroup(pid: number): void {
	try {
		process.kill(-pid, 'SIGKILL');
	} catch {
		// ESRCH: the group is empty.
	}
}

/** Polls <ready> (bounded) — a leg waits for what it OBSERVES, never for a guessed time. */
async function waitFor(ready: () => boolean, what: string, ms = 15000): Promise<void> {
	const until = Date.now() + ms;
	while (!ready()) {
		if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(20);
	}
}

/** The util-linux flock, or this file's stand-in where the host has none. */
const REAL_FLOCK =
	Bun.which('flock', { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }) ??
	join(FLOCK_DIR as string, 'flock');

/**
 * A leg's own lock-and-restart rig (review4 #1–#5): ONE event log, in the order things happened, written by
 *   - a `flock` that logs `<shell pid> want <args>` BEFORE the call (so "queued" is observed, never
 *     slept for) and `<shell pid> got|refused <args>` after it, then answers as the real one;
 *   - a `systemctl` (fapolicyd running) that logs `<shell pid> restarted` once a try-restart is done
 *     (the shell is its grandparent: install.sh runs it under `timeout`), and, when <arm>ed, blocks
 *     the FIRST try-restart after it until <unblock>: a run held in its restart, with every lock it
 *     holds; when <hang>ed, the first try-restart after it never returns (review5 #2).
 * The blocking forms take the lock as `-x -w <s> 8` (after a `-x -n 8` that failed): `queued` and
 * `gotWrite` match those spellings.
 */
function lockRig() {
	const bin = dir('rig');
	const events = join(bin, 'events.log');
	const armed = join(bin, 'arm');
	const hung = join(bin, 'hang');
	const blocked = join(bin, 'blocked');
	const unblocked = join(bin, 'unblock');
	writeFileSync(
		join(bin, 'flock'),
		`#!/bin/sh\necho "$PPID want $*" >> "${events}"\n"${REAL_FLOCK}" "$@"; rc=$?\nif [ $rc = 0 ]; then echo "$PPID got $*" >> "${events}"; else echo "$PPID refused $*" >> "${events}"; fi\nexit $rc\n`,
	);
	writeFileSync(
		join(bin, 'systemctl'),
		`#!/bin/sh\ncase "$1" in is-active) exit 0 ;; esac\nshell=$(ps -o ppid= -p "$PPID" | tr -d ' ')\nif [ "$1" = try-restart ] && mv "${hung}" "${hung}.$$" 2>/dev/null; then\n\t: > "${blocked}"; exec sleep 60\nfi\nif [ "$1" = try-restart ] && mv "${armed}" "${armed}.$$" 2>/dev/null; then\n\t: > "${blocked}"; n=0\n\twhile [ ! -e "${unblocked}" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done\nfi\necho "$shell restarted" >> "${events}"\nexit 0\n`,
	);
	chmodSync(join(bin, 'flock'), 0o755);
	chmodSync(join(bin, 'systemctl'), 0o755);
	const lines = () => (existsSync(events) ? readFileSync(events, 'utf8').split('\n') : []);
	const is = (line: string | RegExp) => (each: string) =>
		typeof line === 'string' ? each === line : line.test(each);
	return {
		/** The PATH of a run on this rig: its flock and systemctl first (then the stand-ins, if any). */
		path: `${bin}:${FLOCK_DIR === null ? '' : `${FLOCK_DIR}:`}/usr/bin:/bin`,
		lines,
		/** Where <line> first stands in the log (-1: absent). */
		at: (line: string | RegExp) => lines().findIndex(is(line)),
		/** Where <line> last stands in the log (-1: absent). */
		last: (line: string | RegExp) => {
			const all = lines();
			for (let index = all.length - 1; index >= 0; index--)
				if (is(line)(all[index] as string)) return index;
			return -1;
		},
		/** How many times <line> stands in the log. */
		count: (line: string | RegExp) => lines().filter(is(line)).length,
		/** <pid> asked for the write lock WAITING (it found it held). */
		queued: (pid: number) => new RegExp(`^${pid} want -x -w \\d+ 8$`),
		/** <pid> got the write lock, at once or after waiting. */
		gotWrite: (pid: number) => new RegExp(`^${pid} got -x (-n|-w \\d+) 8$`),
		arm: () => writeFileSync(armed, ''),
		hang: () => writeFileSync(hung, ''),
		isBlocked: () => existsSync(blocked),
		unblock: () => writeFileSync(unblocked, ''),
	};
}

/**
 * C8 S4 F8 (RHEL 10.2):/**
 * C8 S4 F8 (RHEL 10.2): `40-dedalo-installer.rules` stayed on the host after the work install,
 * unannounced, naming the checkout owner's package cache. It is for the bootstrap's own run: the
 * run that holds it removes it, however it ends, and says so. Measured on the FILE and on what
 * fapolicyd was asked (the fake systemctl's log), through the real gate + start_installer.
 */
describe("the bootstrap's rule file is withdrawn by the run that held it", () => {
	const cache = dir('w_cache');
	const tree = dir('w_tree');
	const ROOTS_ALONE = 'root_only_dir() { :; }; ';
	const setup = () => {
		const rules = dir('w_rules');
		const fake = fakeSystemctl(true);
		const file = join(rules, `${FAPOLICYD_RULES_PREFIX}installer.rules`);
		const gate = `${ROOTS_ALONE}FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_gate 0 '${cache}' '${tree}' Darwin`;
		const restarts = () =>
			readFileSync(fake.log, 'utf8')
				.split('\n')
				.filter((line) => line === 'try-restart fapolicyd').length;
		return { rules, file, gate, restarts, path: `${fake.bin}:/usr/bin:/bin` };
	};

	test("the installer runs WITH the file in place, its status is the run's, then the file is gone, fapolicyd re-read, and it is said", () => {
		const at = setup();
		const run = lib(
			`${at.gate}; start_installer sh -c 'test -e "$1" && echo held; cat; exit 7' installer '${at.file}' </dev/null`,
			at.path,
		);
		expect(run.stdout).toBe('held\n');
		expect(run.code).toBe(7);
		expect(existsSync(at.file)).toBe(false);
		expect(at.restarts()).toBe(2); // read when written, read again when removed
		expect(run.stderr).toContain(`fapolicyd: removed ${at.file}`);
		expect(run.stderr).toContain("only let this installer's own Bun run");
	});

	test('a refusal after the gate (exit 3) withdraws it too', () => {
		const at = setup();
		const run = lib(
			`${at.gate}; test -e '${at.file}' && echo held; die 'a later step refused'; echo went-on`,
			at.path,
		);
		expect([run.code, run.stdout]).toEqual([3, 'held\n']);
		expect(existsSync(at.file)).toBe(false);
		expect(at.restarts()).toBe(2);
	});

	test('Ctrl-C before the installer starts: exit 130, withdrawn', () => {
		const at = setup();
		const run = lib(`${at.gate}; kill -INT $$; sleep 1; echo went-on`, at.path);
		expect([run.code, run.stdout]).toEqual([130, '']);
		expect(existsSync(at.file)).toBe(false);
		expect(at.restarts()).toBe(2);
	});

	test('TERM: exit 143, withdrawn', () => {
		const at = setup();
		const run = lib(`${at.gate}; kill -TERM $$; sleep 1; echo went-on`, at.path);
		expect([run.code, run.stdout]).toEqual([143, '']);
		expect(existsSync(at.file)).toBe(false);
	});

	test("Ctrl-C while the installer runs is the installer's: the shell waits, exits with ITS status, then withdraws", () => {
		const at = setup();
		// The signal goes to the bootstrap shell BY PID (never $PPID: were the shell replaced, that is the test runner).
		const run = lib(
			`${at.gate}; start_installer sh -c '[ "$2" = "$$" ] || kill -INT "$2"; sleep 0.3; test -e "$1" && echo still-held; exit 5' installer '${at.file}' $$`,
			at.path,
		);
		expect([run.code, run.stdout]).toEqual([5, 'still-held\n']);
		expect(existsSync(at.file)).toBe(false);
	});

	test('fapolicyd not running: nothing held — the shell is REPLACED by the installer (same pid), nothing removed or restarted', () => {
		const rules = dir('w_rules_off');
		const fake = fakeSystemctl(false);
		const yours = join(rules, `${FAPOLICYD_RULES_PREFIX}installer.rules`);
		writeFileSync(
			yours,
			'# dedalo-fapolicyd-rules: installer\nleft from a run this one does not own\n',
		);
		const run = lib(
			`FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_gate 0 '${cache}' '${tree}' Darwin; echo $$; start_installer sh -c 'echo $$; exit 4'`,
			`${fake.bin}:/usr/bin:/bin`,
		);
		const [shell, installer] = run.stdout.trim().split('\n');
		expect(run.code).toBe(4);
		expect(shell).toMatch(/^\d+$/);
		expect(installer).toBe(shell as string);
		expect(existsSync(yours)).toBe(true);
		expect(readFileSync(fake.log, 'utf8')).not.toContain('restart');
	});

	test('holding the file the installer is a CHILD (another pid): the shell outlives it to withdraw', () => {
		const at = setup();
		const run = lib(`${at.gate}; echo $$; start_installer sh -c 'echo $$'`, at.path);
		const [shell, installer] = run.stdout.trim().split('\n');
		expect(run.code).toBe(0);
		expect(installer).not.toBe(shell as string);
		expect(existsSync(at.file)).toBe(false);
	});

	test("a file of that name that stopped being Dédalo's during the run is left alone", () => {
		const at = setup();
		const run = lib(
			`${at.gate}; printf '%s\\n' '# mine' 'allow perm=any all : all' > '${at.file}'`,
			at.path,
		);
		expect(run.code).toBe(0);
		expect(readFileSync(at.file, 'utf8')).toBe('# mine\nallow perm=any all : all\n');
		expect(at.restarts()).toBe(1);
	});

	/**
	 * Run A of a two-run leg: the gate (<gate>), then an installer that runs until <go> exists, then
	 * says whether the rule file is still there. Returned with `go()` (tell it to end, without
	 * waiting) and an `end()` the leg's `finally` calls: whatever assertion goes red mid-leg, A is told
	 * to end, killed if it does not, and awaited — never a child left polling a scratch path afterAll
	 * deletes (pubhost review2 #6). A runs in a process group of its own and `end()` kills the WHOLE
	 * group (review4): a stub systemctl, an installer or a flock it started holds the lock
	 * descriptors it inherited, and killing the shell alone left them holding.
	 * <opts.path> replaces the PATH (a leg's own flock / systemctl first); <opts.afterGate> runs
	 * between the gate and the installer (a leg's own EXIT trap).
	 */
	async function holdingRun(
		at: ReturnType<typeof setup>,
		gate: string,
		hold = join(scratch, `shared_${serial++}.lock`),
		opts: { readonly path?: string; readonly afterGate?: string } = {},
	) {
		const go = join(scratch, `go_${serial++}`);
		const env = {
			PATH: opts.path ?? (FLOCK_DIR === null ? at.path : `${FLOCK_DIR}:${at.path}`),
			HOME: scratch,
		};
		const first = Bun.spawn(
			[
				'sh',
				'-c',
				`set -- --lib; . "${INSTALL_SH}"; FAPOLICYD_HOLD_LOCK='${hold}'; ${gate}; ${opts.afterGate ?? ':'}; start_installer sh -c 'echo started; n=0; while [ ! -e "$1" ] && [ $n -lt 1200 ]; do sleep 0.05; n=$((n+1)); done; test -e "$2" && echo still-held' installer '${go}' '${at.file}'`,
			],
			{ cwd: scratch, env, stdout: 'pipe', stderr: 'pipe', detached: true },
		);
		const reader = first.stdout.getReader();
		const tell = () => {
			if (!existsSync(go)) writeFileSync(go, '');
		};
		const end = async () => {
			tell();
			const timer = setTimeout(() => killGroup(first.pid), 5000);
			try {
				return await first.exited;
			} finally {
				clearTimeout(timer);
				killGroup(first.pid); // what the shell left running in its group (none when it ended cleanly)
			}
		};
		return { first, reader, hold, go: tell, end };
	}

	// Review 5efca2cddb..1f2927897d #2: the file is SHARED by every bootstrap run on the host. A second
	// run that found it in place withdrew it as that run ended, under a first run still installing.
	test('two runs: the one that ends first while the other still holds it leaves the file — the last one to end removes it', async () => {
		const at = setup();
		const a = await holdingRun(at, at.gate);
		try {
			const firstLine = new TextDecoder().decode((await a.reader.read()).value);
			expect(firstLine).toBe('started\n');
			// Run B: same host, same lock; finds the file in place, ends while A still installs.
			const second = lib(
				`FAPOLICYD_HOLD_LOCK='${a.hold}'; ${at.gate}; start_installer sh -c 'exit 0'`,
				at.path,
			);
			expect(second.code).toBe(0);
			expect(existsSync(at.file)).toBe(true);
			expect(second.stderr).toContain(
				`fapolicyd: left ${at.file} in place — another run of this installer is still using it`,
			);
			expect(second.stderr).not.toContain('fapolicyd: removed');
			// A ends: it is the last, it removes the file.
			expect(await a.end()).toBe(0);
			const rest = new TextDecoder().decode((await a.reader.read()).value ?? new Uint8Array());
			expect(rest).toBe('still-held\n');
			expect(existsSync(at.file)).toBe(false);
			expect(await new Response(a.first.stderr).text()).toContain(`fapolicyd: removed ${at.file}`);
			expect(readdirSync(at.rules)).toEqual([]); // no temporary of either run left behind
		} finally {
			await a.end();
		}
	});

	// Pubhost review2 #4: the rule text is per RUN (its tree, its cache, its owner's package cache). A
	// concurrent run from another checkout rewrote the shared file with ITS directories and restarted
	// fapolicyd — the first run's Bun lost its own release half-way ('Operation not permitted').
	test('two runs from different trees: the second refuses while the first holds its text — never overwrites it', async () => {
		const at = setup();
		const otherTree = dir('w_tree_other');
		const a = await holdingRun(at, at.gate);
		try {
			expect(new TextDecoder().decode((await a.reader.read()).value)).toBe('started\n');
			const held = readFileSync(at.file, 'utf8');
			const restartsBefore = at.restarts();
			const otherGate = at.gate.replace(`'${tree}'`, `'${otherTree}'`);
			expect(otherGate).not.toBe(at.gate);
			const second = lib(`FAPOLICYD_HOLD_LOCK='${a.hold}'; ${otherGate}; echo went-on`, at.path);
			expect([second.code, second.stdout]).toEqual([3, '']);
			expect(second.stderr).toContain('another run of this installer, still running, holds');
			expect(readFileSync(at.file, 'utf8')).toBe(held); // A's directories, byte for byte
			expect(at.restarts()).toBe(restartsBefore); // fapolicyd never re-read B's text
			expect(second.stderr).not.toContain('fapolicyd: removed');
			// A ends as it would have: its file was in place the whole run, and it removes it.
			expect(await a.end()).toBe(0);
			expect(new TextDecoder().decode((await a.reader.read()).value ?? new Uint8Array())).toBe(
				'still-held\n',
			);
			expect(existsSync(at.file)).toBe(false);
			expect(readdirSync(at.rules)).toEqual([]);
		} finally {
			await a.end();
		}
	});

	test("a file another run left (no run holds it) with other directories is rewritten with this run's", () => {
		const at = setup();
		writeFileSync(
			at.file,
			'# dedalo-fapolicyd-rules: installer\nallow perm=open dir=/x/ : dir=/left/\n',
		);
		const run = lib(`${at.gate}; cat '${at.file}'`, at.path);
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).not.toContain('dir=/left/');
		expect(run.stdout.startsWith('# dedalo-fapolicyd-rules: installer\n')).toBe(true);
		expect(at.restarts()).toBe(2); // read when written, read again when removed
		expect(existsSync(at.file)).toBe(false);
	});

	/** The first line a run prints, or null when it ends (or <ms> pass) without one. */
	async function firstLine(
		reader: ReadableStreamDefaultReader<Uint8Array>,
		ms = 15000,
	): Promise<string | null> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<null>((done) => {
			timer = setTimeout(() => done(null), ms);
		});
		try {
			const read = await Promise.race([reader.read(), late]);
			return read === null || read.value === undefined
				? null
				: new TextDecoder().decode(read.value);
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * X: holds the compare-and-write lock (<lock>, descriptor 8) until `release()` (bounded), in a
	 * process group of its own — `release()` awaits it and sweeps the group.
	 */
	function holdingX(lock: string) {
		const release = join(scratch, `release_${serial++}`);
		const env = {
			PATH: FLOCK_DIR === null ? '/usr/bin:/bin' : `${FLOCK_DIR}:/usr/bin:/bin`,
			HOME: scratch,
		};
		const x = Bun.spawn(
			[
				'sh',
				'-c',
				`exec 8>>"$1"; flock -x 8 && echo locked; n=0; while [ ! -e "$2" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done`,
				'x',
				lock,
				release,
			],
			{ cwd: scratch, env, stdout: 'pipe', stderr: 'pipe', detached: true },
		);
		return {
			reader: x.stdout.getReader(),
			release: async () => {
				if (!existsSync(release)) writeFileSync(release, '');
				const timer = setTimeout(() => killGroup(x.pid), 5000);
				try {
					return await x.exited;
				} finally {
					clearTimeout(timer);
					killGroup(x.pid);
				}
			},
		};
	}

	const STALE = '# dedalo-fapolicyd-rules: installer\nallow perm=open dir=/x/ : dir=/left/\n';

	// Review3 #3/#5: after a stale rewrite the run took descriptor 7 EXCLUSIVELY; nothing proved it
	// turns shared again. Kept exclusive, every later run from the same tree would stop at its own
	// hold for as long as this one sits at a prompt. A second run must get past the gate at once.
	test("a stale file rewritten: the run's hold turns shared again — a second run from the same tree goes on at once", async () => {
		const at = setup();
		writeFileSync(at.file, STALE);
		const a = await holdingRun(at, at.gate);
		try {
			expect(await firstLine(a.reader)).toBe('started\n');
			expect(readFileSync(at.file, 'utf8')).not.toContain('dir=/left/'); // A took the stale branch
			const second = lib(
				`FAPOLICYD_HOLD_LOCK='${a.hold}'; ${at.gate}; start_installer sh -c 'exit 0'`,
				at.path,
				10000,
			);
			expect([second.code, second.stderr.includes('cannot take a shared lock')]).toEqual([
				0,
				false,
			]);
			expect(second.stderr).toContain(
				`fapolicyd: left ${at.file} in place — another run of this installer is still using it`,
			);
			expect(await a.end()).toBe(0);
			expect(existsSync(at.file)).toBe(false);
			expect(readdirSync(at.rules)).toEqual([]);
		} finally {
			await a.end();
		}
	});

	// Review3 #4: a dead run's stale file; two runs start together and one is still QUEUED for the
	// compare-and-write lock. A queued run has written nothing, so it must not count as a live
	// holder of the file's text: the other upgrades the stale file, and both go on (same tree).
	test('a stale file and two runs queued for the write lock: neither is refused — a queued run holds nothing yet', async () => {
		const at = setup();
		const rig = lockRig();
		writeFileSync(at.file, STALE);
		const hold = join(scratch, `shared_${serial++}.lock`);
		const x = holdingX(`${hold}.write`);
		const runs: Awaited<ReturnType<typeof holdingRun>>[] = [];
		try {
			expect(await firstLine(x.reader)).toBe('locked\n');
			runs.push(await holdingRun(at, at.gate, hold, { path: rig.path }));
			runs.push(await holdingRun(at, at.gate, hold, { path: rig.path }));
			const [b, c] = runs as [(typeof runs)[0], (typeof runs)[0]];
			// Both OBSERVED queued behind X (review4 #5/#7: was a fixed 600 ms sleep). The old order had
			// each take its shared hold BEFORE this call: then both hold it from here on, certainly.
			await waitFor(
				() => rig.count(rig.queued(b.first.pid)) >= 1 && rig.count(rig.queued(c.first.pid)) >= 1,
				'both runs to queue for the write lock',
			);
			expect(readFileSync(at.file, 'utf8')).toBe(STALE);
			expect(await x.release()).toBe(0);
			expect([await firstLine(b.reader), await firstLine(c.reader)]).toEqual([
				'started\n',
				'started\n',
			]);
			expect(readFileSync(at.file, 'utf8')).not.toContain('dir=/left/');
			const ends = [await b.end(), await c.end()];
			expect(ends).toEqual([0, 0]);
			const said = [
				await new Response(b.first.stderr).text(),
				await new Response(c.first.stderr).text(),
			].join('\n');
			expect(said).not.toContain('another run of this installer, still running, holds');
			expect(existsSync(at.file)).toBe(false);
			expect(readdirSync(at.rules)).toEqual([]);
		} finally {
			await x.release();
			for (const run of runs) await run.end();
		}
	});

	// Review4 #1/#2/#4: the withdrawal decides and removes UNDER the write lock — held by the outcome,
	// not by how the exec lines are spelled. Without it, a run ending removes the file in the window
	// between another run's write and that run's shared hold.
	test('a withdrawal waits for the write lock: while another holds it the file stays and the run has not ended; released, the run removes it and exits 0', async () => {
		const at = setup();
		const rig = lockRig();
		const a = await holdingRun(at, at.gate, undefined, { path: rig.path });
		let x: ReturnType<typeof holdingX> | undefined;
		try {
			expect(await firstLine(a.reader)).toBe('started\n');
			x = holdingX(`${a.hold}.write`);
			expect(await firstLine(x.reader)).toBe('locked\n');
			a.go();
			await waitFor(
				() => rig.count(rig.queued(a.first.pid)) >= 1 || a.first.exitCode !== null,
				"A's withdrawal to ask for the write lock (or A to end)",
			);
			expect(a.first.exitCode).toBeNull();
			expect(existsSync(at.file)).toBe(true);
			expect(rig.count(rig.gotWrite(a.first.pid))).toBe(1); // the gate's; the withdrawal waits
			expect(await x.release()).toBe(0);
			expect(await a.end()).toBe(0);
			expect(existsSync(at.file)).toBe(false);
			const said = await new Response(a.first.stderr).text();
			expect(said).toContain(
				`fapolicyd: waiting for another run of this installer to finish with ${at.file}`,
			);
			expect(said).toContain(`fapolicyd: removed ${at.file}`);
		} finally {
			await x?.release();
			await a.end();
		}
	});

	/**
	 * A's shell outlives its withdrawal until <exit> exists (bounded): the moment between the
	 * withdrawal's last lock and the shell's exit, stretched so a leg sees it every time.
	 */
	const lingering = () => {
		const withdrawn = join(scratch, `withdrawn_${serial++}`);
		const exit = join(scratch, `exit_${serial++}`);
		return {
			withdrawn,
			trap: `trap 'fapolicyd_withdraw; : > "${withdrawn}"; n=0; while [ ! -e "${exit}" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done' EXIT`,
			exit: () => {
				if (!existsSync(exit)) writeFileSync(exit, '');
			},
		};
	};

	// Review4 #3: the withdrawal kept descriptor 7 EXCLUSIVE after giving up descriptor 8, across an
	// uncapped fapolicyd restart and until its shell exited. A run starting then wrote its rules, died
	// at its shared hold ('cannot take a shared lock'), and its own withdrawal, seeing the first still
	// holding, left the file — no run was left to remove it.
	test('a run starts while another ends (held in its fapolicyd restart): it waits for the re-read, is not refused, and the file is its own until IT ends', async () => {
		const at = setup();
		const rig = lockRig();
		const tail = lingering();
		const a = await holdingRun(at, at.gate, undefined, { path: rig.path, afterGate: tail.trap });
		const runs = [a];
		try {
			expect(await firstLine(a.reader)).toBe('started\n');
			rig.arm();
			a.go();
			await waitFor(rig.isBlocked, "A's withdrawal to be held in its fapolicyd restart");
			expect(existsSync(at.file)).toBe(false); // A removed it, under the write lock
			const b = await holdingRun(at, at.gate, a.hold, { path: rig.path });
			runs.push(b);
			await waitFor(() => rig.count(rig.queued(b.first.pid)) >= 1, 'B to queue for the write lock');
			rig.unblock();
			await waitFor(
				() => existsSync(tail.withdrawn) || a.first.exitCode !== null,
				"A's withdrawal to end",
			);
			expect(a.first.exitCode).toBeNull(); // A's shell is still there: its locks must not be
			expect(await firstLine(b.reader)).toBe('started\n'); // B is not refused
			// B took the write lock only once fapolicyd had re-read A's removal.
			expect(rig.at(rig.gotWrite(b.first.pid))).toBeGreaterThan(
				rig.last(`${a.first.pid} restarted`),
			);
			expect(
				readFileSync(at.file, 'utf8').startsWith('# dedalo-fapolicyd-rules: installer\n'),
			).toBe(true);
			tail.exit();
			expect(await a.end()).toBe(0);
			expect(existsSync(at.file)).toBe(true); // B's, B still runs
			expect(await b.end()).toBe(0);
			expect(existsSync(at.file)).toBe(false);
			expect(await new Response(b.first.stderr).text()).not.toContain('cannot take a shared lock');
		} finally {
			tail.exit();
			for (const run of runs) await run.end();
		}
	});

	// Review4 #3 (the other way out): a run that leaves the file to another still holds its shared
	// hold until its shell exits; that other run, ending meanwhile, saw it and left the file too.
	test('two runs ending together: the one that leaves the file to the other gives its hold up first — the other removes it', async () => {
		const at = setup();
		const rig = lockRig();
		const tail = lingering();
		const a = await holdingRun(at, at.gate, undefined, { path: rig.path, afterGate: tail.trap });
		const runs = [a];
		try {
			expect(await firstLine(a.reader)).toBe('started\n');
			const c = await holdingRun(at, at.gate, a.hold, { path: rig.path });
			runs.push(c);
			expect(await firstLine(c.reader)).toBe('started\n');
			a.go();
			await waitFor(
				() => existsSync(tail.withdrawn) || a.first.exitCode !== null,
				"A's withdrawal to end",
			);
			expect(a.first.exitCode).toBeNull();
			expect(existsSync(at.file)).toBe(true); // left to C
			expect(await c.end()).toBe(0); // A's shell still there
			expect(existsSync(at.file)).toBe(false);
			expect(await new Response(c.first.stderr).text()).toContain(`fapolicyd: removed ${at.file}`);
		} finally {
			tail.exit();
			for (const run of runs) await run.end();
		}
	});

	// Review4 #3 (the gate's side of the same rule): whoever holds the write lock changes the file AND
	// has fapolicyd read it. A run finding the same text writes and restarts nothing, so it may go on
	// only after the writer's restart is done — never while fapolicyd still denies its Bun.
	test('a run finding the file another run just wrote waits until fapolicyd has read it', async () => {
		const at = setup();
		const rig = lockRig();
		rig.arm();
		const a = await holdingRun(at, at.gate, undefined, { path: rig.path });
		const runs = [a];
		try {
			await waitFor(rig.isBlocked, "A's gate to be held in its fapolicyd restart");
			const b = await holdingRun(at, at.gate, a.hold, { path: rig.path });
			runs.push(b);
			await waitFor(() => rig.count(rig.queued(b.first.pid)) >= 1, 'B to queue for the write lock');
			rig.unblock();
			expect([await firstLine(a.reader), await firstLine(b.reader)]).toEqual([
				'started\n',
				'started\n',
			]);
			expect(rig.at(rig.gotWrite(b.first.pid))).toBeGreaterThan(rig.at(`${a.first.pid} restarted`));
			expect(rig.count(`${b.first.pid} restarted`)).toBe(0); // the same text: B wrote nothing
			expect(await b.end()).toBe(0);
			expect(await a.end()).toBe(0);
			expect(existsSync(at.file)).toBe(false);
		} finally {
			for (const run of runs) await run.end();
		}
	});

	// Review4 #9: the write lock cannot be opened as the run ends — the file is left, said with the two commands, the status is the installer's.
	test('a write lock the withdrawal cannot open: the file is left, the two commands are given, the status is unchanged', () => {
		const at = setup();
		const run = lib(
			`${at.gate}; rm -f "$FAPOLICYD_HOLD_LOCK.write"; mkdir "$FAPOLICYD_HOLD_LOCK.write"; start_installer sh -c 'exit 6'`,
			at.path,
		);
		expect(run.code).toBe(6);
		expect(existsSync(at.file)).toBe(true);
		expect(run.stderr).toMatch(
			new RegExp(
				`fapolicyd: left ${at.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} in place — \\S+\\.write cannot be opened`,
			),
		);
		expect(run.stderr).toContain(`as root: rm -f ${at.file} && fagenrules --load`);
		expect(run.stderr).not.toContain('fapolicyd: removed');
		expect(at.restarts()).toBe(1); // the write's only: nothing was withdrawn
		rmSync(at.file);
	});

	// Review6 #3: the two bounds as SHIPPED (the legs below set them small through the library seam).
	test('the shipped bounds: a restart outlasts systemd stop + start; a wait outlasts one holder (two restarts + its write)', () => {
		const shipped = lib('printf "%s %s" "$FAPOLICYD_RESTART_LIMIT" "$FAPOLICYD_LOCK_WAIT"');
		const [limit, wait] = shipped.stdout.split(' ').map(Number) as [number, number];
		expect(limit).toBeGreaterThanOrEqual(180); // systemd's default 90 s stop + 90 s start
		expect(wait).toBe(2 * limit + 30);
	});

	// Review5 #2 / review6 #6: a run waiting for the write lock says so and waits FAPOLICYD_LOCK_WAIT at
	// most for ONE holder that does not let go — here A, held in its gate restart until the test lets it
	// go, AFTER B ended: no wall-clock headroom between the two bounds. The leg sets the bound small
	// through the library-mode seam every leg here uses (constants reassigned after sourcing).
	test('a holder that does not let go: a second run says it waits, then stops with the named cause; its withdrawal too', async () => {
		const at = setup();
		const rig = lockRig();
		rig.arm();
		const a = await holdingRun(at, at.gate, undefined, { path: rig.path });
		const runs = [a];
		try {
			await waitFor(rig.isBlocked, "A's gate to be held in its fapolicyd restart");
			const b = await holdingRun(at, `FAPOLICYD_LOCK_WAIT=1; ${at.gate}`, a.hold, {
				path: rig.path,
			});
			runs.push(b);
			expect(await b.end()).toBe(3); // ended by its own bound — killed at 5 s it would not be 3
			const told = await new Response(b.first.stderr).text();
			expect(told).toContain(
				'fapolicyd: waiting for another run of this installer — it is changing',
			);
			const holder = `another run of this installer (pid ${a.first.pid}) held ${a.hold}.write for 1 s`;
			expect(told).toContain(`fapolicyd: ${holder}`);
			// B's own withdrawal (its EXIT trap) waited too, bounded: the file is A's, left, with the remedy.
			expect(told).toContain(`fapolicyd: left ${at.file} in place — ${holder}`);
			expect(told).toContain(`as root: rm -f ${at.file} && fagenrules --load`);
			expect(existsSync(at.file)).toBe(true);
			rig.unblock();
			expect(await firstLine(a.reader)).toBe('started\n');
			expect(await a.end()).toBe(0);
			expect(existsSync(at.file)).toBe(false);
		} finally {
			rig.unblock();
			for (const run of runs) await run.end();
		}
	}, 20000);

	// Review5 #2 / review6 #6: A's own restart bound, alone.
	test("the gate's restart never returns: the run stops at its restart limit, and withdraws the file fapolicyd never read", async () => {
		const at = setup();
		const rig = lockRig();
		rig.hang();
		const a = await holdingRun(at, `FAPOLICYD_RESTART_LIMIT=2; ${at.gate}`, undefined, {
			path: rig.path,
		});
		try {
			await waitFor(rig.isBlocked, "A's gate to be held in a restart that never returns");
			expect(await a.end()).toBe(3);
			const said = await new Response(a.first.stderr).text();
			expect(said).toContain(
				'its restart did not finish within 2 s (whether it read it is NOT confirmed)',
			);
			expect(said).toContain(`fapolicyd: removed ${at.file} and restarted fapolicyd`);
			expect(existsSync(at.file)).toBe(false);
		} finally {
			await a.end();
		}
	}, 20000);

	// Review6 #1/#2: the withdrawal's restart is bounded too. Hung AFTER the gate's restart was done.
	test("the withdrawal's restart never returns: the run ends within its restart limit, its status kept — the file removed, said not re-read", async () => {
		const at = setup();
		const rig = lockRig();
		const a = await holdingRun(at, `FAPOLICYD_RESTART_LIMIT=2; ${at.gate}`, undefined, {
			path: rig.path,
		});
		try {
			expect(await firstLine(a.reader)).toBe('started\n');
			rig.hang();
			expect(await a.end()).toBe(0); // not killed by end()'s 5 s timer
			expect(rig.isBlocked()).toBe(true); // it was the withdrawal's restart that hung
			expect(rig.count(`${a.first.pid} restarted`)).toBe(1); // the gate's only: never re-read
			expect(existsSync(at.file)).toBe(false);
			const said = await new Response(a.first.stderr).text();
			expect(said).toContain(
				`fapolicyd: ${at.file} is removed, but fapolicyd did not read rules.d without it: fagenrules --load did not make it, and its restart did not finish within 2 s`,
			);
			expect(said).toContain('As root: fagenrules --load');
			expect(said).not.toContain('fapolicyd: removed');
		} finally {
			await a.end();
		}
	}, 20000);

	// Review6 #4: the gate's restart ran out with the file written; dying, the run withdrew it after
	// RE-OPENING descriptor 8 — the lock dropped, and a queued run with the same text took the file as
	// read (no write, no restart) though fapolicyd never read it. Withdrawn under the SAME hold now.
	test('a restart that ran out: the file fapolicyd never read is withdrawn under the same hold — a queued run writes and restarts itself', async () => {
		const at = setup();
		const rig = lockRig();
		rig.hang();
		const a = await holdingRun(at, `FAPOLICYD_RESTART_LIMIT=2; ${at.gate}`, undefined, {
			path: rig.path,
		});
		const runs = [a];
		try {
			await waitFor(rig.isBlocked, "A's gate to be held in a restart that never returns");
			const b = await holdingRun(at, at.gate, a.hold, { path: rig.path });
			runs.push(b);
			await waitFor(() => rig.count(rig.queued(b.first.pid)) >= 1, 'B to queue for the write lock');
			expect(await a.end()).toBe(3);
			expect(await firstLine(b.reader)).toBe('started\n');
			expect(rig.count(`${b.first.pid} restarted`)).toBe(1); // B had fapolicyd read its own write
			expect(rig.at(rig.gotWrite(b.first.pid))).toBeGreaterThan(
				rig.last(`${a.first.pid} restarted`),
			);
			expect(await b.end()).toBe(0);
			expect(existsSync(at.file)).toBe(false);
		} finally {
			for (const run of runs) await run.end();
		}
	}, 20000);

	// Review6 #5: Ctrl-C reaches a restart that hangs (`timeout --foreground`): the run ends 130 at
	// once, and withdraws — never after the whole restart limit.
	test('Ctrl-C while fapolicyd restarts: the run ends 130 at once and withdraws the file', async () => {
		const at = setup();
		const rig = lockRig();
		rig.hang();
		const a = await holdingRun(at, `FAPOLICYD_RESTART_LIMIT=30; ${at.gate}`, undefined, {
			path: rig.path,
		});
		try {
			await waitFor(rig.isBlocked, "A's gate to be held in a restart that never returns");
			process.kill(-a.first.pid, 'SIGINT'); // the terminal's Ctrl-C: the foreground process group
			expect(await a.end()).toBe(130); // killed by end()'s 5 s timer it would not be 130
			expect(existsSync(at.file)).toBe(false);
		} finally {
			await a.end();
		}
	}, 20000);

	/**
	 * X: holds the write lock (<hold>.write, descriptor 8) as the leg drives it: locks, says 'locked'
	 * (after writing <first mark>, when one is given), then on <turn> writes <next mark>, then holds
	 * until <release> (each bounded). In its own process group; `end()` sweeps it.
	 */
	function markingX(hold: string, firstMark: string | null, nextMark: string) {
		const turn = join(scratch, `turn_${serial++}`);
		const release = join(scratch, `release_${serial++}`);
		const env = {
			PATH: FLOCK_DIR === null ? '/usr/bin:/bin' : `${FLOCK_DIR}:/usr/bin:/bin`,
			HOME: scratch,
		};
		const first = firstMark === null ? ':' : `printf '${firstMark}\\n' > "$1"`;
		const x = Bun.spawn(
			[
				'sh',
				'-c',
				`exec 8>>"$1"; flock -x 8 && ${first} && echo locked; n=0; while [ ! -e "$2" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done; printf '${nextMark}\\n' > "$1"; n=0; while [ ! -e "$3" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done`,
				'x',
				`${hold}.write`,
				turn,
				release,
			],
			{ cwd: scratch, env, stdout: 'pipe', stderr: 'pipe', detached: true },
		);
		const touch = (path: string) => {
			if (!existsSync(path)) writeFileSync(path, '');
		};
		return {
			x,
			turn: () => touch(turn),
			release: () => touch(release),
			end: async () => {
				touch(turn);
				touch(release);
				const timer = setTimeout(() => killGroup(x.pid), 5000);
				try {
					await x.exited;
				} finally {
					clearTimeout(timer);
					killGroup(x.pid);
				}
			},
		};
	}

	// Review6 #7: the wait is bounded PER HOLDER. Two healthy holders in turn (the holder mark changes
	// while the lock stays held) outlast one bound: the waiting run waits again, and goes on.
	// Review7 #8: C starts only once X HOLDS the lock (its 'locked' awaited first), so C cannot take it
	// at once and pass vacuously. The wait is counted in one-second slices (`flock -x -w 1 8`, one
	// `want` each): C is seen still waiting PAST the bound counted from its start, then goes on.
	test('runs holding the write lock in turn are outwaited: the bound is per holder, not for the whole queue', async () => {
		const at = setup();
		const rig = lockRig();
		const hold = join(scratch, `shared_${serial++}.lock`);
		const x = markingX(hold, '1.1', '2.1');
		let c: Awaited<ReturnType<typeof holdingRun>> | undefined;
		try {
			expect(await firstLine(x.x.stdout.getReader())).toBe('locked\n');
			c = await holdingRun(at, `FAPOLICYD_LOCK_WAIT=3; ${at.gate}`, hold, { path: rig.path });
			const cPid = c.first.pid;
			await waitFor(() => rig.count(rig.queued(cPid)) >= 2, 'C to wait a first slice');
			x.turn(); // the next run takes its turn: the holder changes
			// Four slices: past a bound of 3 s counted from C's start — a whole-queue bound has refused by now.
			await waitFor(
				() => rig.count(rig.queued(cPid)) >= 5 || c?.first.exitCode !== null,
				'C to wait past one bound from its start',
			);
			expect(c.first.exitCode).toBeNull();
			x.release();
			expect(await firstLine(c.reader)).toBe('started\n');
			expect(await c.end()).toBe(0);
			expect(await new Response(c.first.stderr).text()).not.toContain('held');
		} finally {
			await x.end();
			await c?.end();
		}
	}, 20000);

	// Review7 #6: a holder whose mark appears AFTER the waiter read it (empty: the holder had not
	// marked yet) is counted from when its mark is first seen — never given a second whole bound
	// (the old wait read the mark once, ran out, saw it changed, and waited the whole bound again).
	test('a holder that marks late is bounded from its mark: refused within one bound of it, never two', async () => {
		const at = setup();
		const rig = lockRig();
		const hold = join(scratch, `shared_${serial++}.lock`);
		const x = markingX(hold, null, '41.1');
		let c: Awaited<ReturnType<typeof holdingRun>> | undefined;
		try {
			expect(await firstLine(x.x.stdout.getReader())).toBe('locked\n');
			c = await holdingRun(at, `FAPOLICYD_LOCK_WAIT=4; ${at.gate}`, hold, { path: rig.path });
			const cPid = c.first.pid;
			await waitFor(() => rig.count(rig.queued(cPid)) >= 1, 'C to queue for the write lock');
			const started = Date.now();
			x.turn(); // the holder marks now: C read the file empty
			// Its own bound ends it (end() would kill it at 5 s, before two bounds could show).
			expect(
				await Promise.race([c.first.exited, Bun.sleep(12000).then(() => 'still waiting')]),
			).toBe(3);
			const took = (Date.now() - started) / 1000;
			// Within one bound (4 s) of the mark + one slice to see it; two bounds would be 8 s.
			expect(took).toBeGreaterThanOrEqual(4);
			expect(took).toBeLessThan(6.5);
			expect(await new Response(c.first.stderr).text()).toContain(
				`fapolicyd: another run of this installer (pid 41) held ${hold}.write for 4 s`,
			);
		} finally {
			await x.end();
			await c?.end();
		}
	}, 25000);

	// Review7 #6: a run that dies holding descriptor 8 with no file to withdraw takes its mark off.
	test('a withdrawal with no file, under the held write lock: the mark comes off', () => {
		const hold = join(scratch, `shared_${serial++}.lock`);
		writeFileSync(`${hold}.write`, '999.1\n');
		const rules = dir('w_rules_nofile');
		const run = lib(
			`FAPOLICYD_HOLD_LOCK='${hold}'; FAPOLICYD_RULES_DIR='${rules}'; FAPOLICYD_HELD=1; FAPOLICYD_WLOCK_HELD=1; fapolicyd_withdraw; printf '%s' "$FAPOLICYD_WLOCK_HELD"`,
		);
		expect([run.code, run.stdout, run.stderr]).toEqual([0, '', '']);
		expect(readFileSync(`${hold}.write`, 'utf8')).toBe('');
		// Not held: the mark is another run's — left as it is.
		writeFileSync(`${hold}.write`, '999.1\n');
		expect(
			lib(
				`FAPOLICYD_HOLD_LOCK='${hold}'; FAPOLICYD_RULES_DIR='${rules}'; FAPOLICYD_HELD=1; fapolicyd_withdraw`,
			).code,
		).toBe(0);
		expect(readFileSync(`${hold}.write`, 'utf8')).toBe('999.1\n');
	});

	test('a withdrawal that waits past its bound leaves the file, says so with the two commands, and keeps the status', async () => {
		const at = setup();
		const rig = lockRig();
		const a = await holdingRun(at, `FAPOLICYD_LOCK_WAIT=1; ${at.gate}`, undefined, {
			path: rig.path,
		});
		let x: ReturnType<typeof holdingX> | undefined;
		try {
			expect(await firstLine(a.reader)).toBe('started\n');
			x = holdingX(`${a.hold}.write`);
			expect(await firstLine(x.reader)).toBe('locked\n');
			expect(await a.end()).toBe(0);
			expect(existsSync(at.file)).toBe(true);
			const said = await new Response(a.first.stderr).text();
			expect(said).toContain(
				`fapolicyd: waiting for another run of this installer to finish with ${at.file}`,
			);
			expect(said).toContain(
				`fapolicyd: left ${at.file} in place — another run of this installer held ${a.hold}.write for 1 s`,
			);
			expect(said).toContain(`as root: rm -f ${at.file} && fagenrules --load`);
			expect(said).not.toContain('fapolicyd: removed');
		} finally {
			await x?.release();
			await a.end();
			rmSync(at.file, { force: true });
		}
	});

	test('a withdrawal that fails never changes the status, and gives the two commands', () => {
		const rules = dir('w_rules_fail');
		const bin = dir('bin_fail');
		// is-active: running; the first try-restart (after the write) works, the second fails.
		writeFileSync(
			join(bin, 'systemctl'),
			`#!/bin/sh\ncase "$1" in is-active) exit 0 ;; esac\n[ -e "${bin}/once" ] && exit 1\n: > "${bin}/once"\nexit 0\n`,
		);
		chmodSync(join(bin, 'systemctl'), 0o755);
		const run = lib(
			`${ROOTS_ALONE}FAPOLICYD_RULES_DIR='${rules}'; fapolicyd_gate 0 '${cache}' '${tree}' Darwin; start_installer sh -c 'exit 0'`,
			`${bin}:/usr/bin:/bin`,
		);
		expect(run.code).toBe(0);
		expect(run.stderr).toContain(
			'is removed, but fapolicyd did not read rules.d without it: fagenrules --load did not make it, and it did not restart',
		);
		expect(run.stderr).toContain('As root: fagenrules --load');
		expect(run.stderr).not.toContain('fapolicyd: removed');
	});

	test('install.sh hands over through start_installer, and nowhere else execs the installer', () => {
		const source = readFileSync(INSTALL_SH, 'utf8');
		const code = source.split('\n').filter((line) => !line.trimStart().startsWith('#'));
		expect(code.filter((line) => /scripts\/install\.ts" "\$@"/.test(line))).toEqual([
			'start_installer "$BUN" --no-env-file --no-install --config="$CONFIG" "$SRC/scripts/install.ts" "$@"',
		]);
		// The execs that are not a program (redirections only): the shared hold's descriptor, and the
		// compare-and-write lock's, opened and closed around the write (never inherited by the installer).
		// A secondary census only: what these descriptors DO is held by the legs above (review4 #1–#4).
		expect(code.filter((line) => /^\s*exec \d+[<>]/.test(line))).toEqual([
			'\texec 7>>"$FAPOLICYD_HOLD_LOCK"',
			'\texec 8>>"$_wlock"',
			'\texec 8>&-',
			// fapolicyd_withdraw decides and removes under the same compare-and-write lock (review3 #4),
			// and gives descriptor 7 up before descriptor 8 on every way out (review4 #3).
			// Under a hold the gate left (it died under it), no re-open (review6 #4).
			'\t\t\texec 7>&-',
			'\t\texec 8>>"$_wlock"',
			'\t\t\texec 7>&-', // the write lock not had within FAPOLICYD_LOCK_WAIT (review5 #2)
			'\t\t\texec 8>&-',
			'\t\texec 7>&-',
			'\t\texec 8>&-',
			'\t\texec 7>&-',
			'\t\texec 8>&-',
			'\texec 7>&-',
			'\texec 8>&-',
		]);
		expect(code.filter((line) => /^\s*(\[.*\|\| )?exec (?!\d+[<>])/.test(line)).length).toBe(1);
	});
});

/**
 * C11 S4b F3 (beta9 ruling): the work-system bootstrap RESTARTED fapolicyd twice per install (its rule
 * file written, then removed; MainPID=0 sampled, ~1.5 s each, RHEL 10) — nothing on the host checked
 * meanwhile. Now ONE door, fapolicyd_load: `fagenrules --load` (bounded), the outcome probed (the
 * bootstrap's Bun reading the installer's entry), the restart ONLY as the fallback, said with why.
 * A fake fapolicyd: rules.d is READ (a snapshot, `loaded`) by fagenrules — at once, or LATE (0.6 s
 * after it answered, as the real daemon does: 37ec020fc4) — or by a restart. The probe stand-in
 * (review of e7c43aa163 #1) takes ONLY the probe's command — run from /, `--no-env-file`, an empty
 * `--config=`, `-e` reading <tree>/scripts/install.ts, which exists — and RUNS IT with the real Bun
 * FIRST, whatever it was given (the JS, its quoting, and what Bun reads from its directory are the
 * real ones: a preload the command lets run, runs); only then does it
 * answer as fapolicyd would: allowed while the snapshot names this run's Bun directory, else 42 (the
 * open refused). Anything else: 97 — no answer the door takes for allowed or denied. Every verb logged.
 */
describe('fapolicyd reads the rule file by a reload, never a restart, when the reload works (C11 S4b F3)', () => {
	const cache = dir('r_cache');
	const tree = dir('r_tree');
	mkdirSync(join(tree, 'scripts'));
	writeFileSync(join(tree, 'scripts', 'install.ts'), '// the installer\n');
	const OURS = `allow perm=execute all : dir=${realpathSync(cache)}/bun/`;
	const ROOTS_ALONE = 'root_only_dir() { :; }; ';
	type Fagenrules = 'reads' | 'late' | 'fails' | 'reads-nothing' | 'absent';
	type Probe =
		| 'by-rules'
		| 'always'
		| 'hangs-after-first'
		| 'deny-then-hang'
		| 'hangs'
		| 'fails'
		| 'slow';
	const HANGING_PROBES: ReadonlySet<Probe> = new Set<Probe>([
		'hangs',
		'hangs-after-first',
		'deny-then-hang',
	]);
	const rig = (
		opts: {
			readonly fagenrules?: Fagenrules;
			readonly bun?: Probe;
			readonly probeS?: number;
			readonly showS?: number;
		} = {},
	) => {
		const bin = dir('r_bin');
		const rules = dir('r_rules');
		const log = join(bin, 'calls.log');
		const loaded = join(bin, 'loaded');
		writeFileSync(loaded, '');
		const snapshot = `cat '${rules}'/*.rules > '${loaded}' 2>/dev/null || : > '${loaded}'`;
		writeFileSync(
			join(bin, 'systemctl'),
			`#!/bin/sh\ncase "$1" in is-active) exit 0 ;; esac\necho "systemctl $*" >> '${log}'\n[ "$1" = try-restart ] && ${snapshot}\nexit 0\n`,
		);
		const fagenrules = opts.fagenrules ?? 'reads';
		const body = {
			reads: `${snapshot}; exit 0`,
			late: `(sleep 0.6; ${snapshot}) >/dev/null 2>&1 &\nexit 0`,
			fails: 'exit 1',
			'reads-nothing': 'exit 0',
			absent: 'exit 0',
		}[fagenrules];
		writeFileSync(
			join(bin, 'fagenrules'),
			`#!/bin/sh\necho "fagenrules $*" >> '${log}'\n${body}\n`,
		);
		const bunMode = opts.bun ?? 'by-rules';
		const answer = bunMode === 'always' ? 'exit 0' : `grep -Fq '${OURS}' '${loaded}' || exit 42`;
		const before = {
			'by-rules': '',
			always: '',
			slow: 'sleep 1\n',
			hangs: 'exec sleep 60\n',
			fails: 'exit 5\n',
			'hangs-after-first': `[ -e '${bin}/probed' ] && exec sleep 60\n: > '${bin}/probed'\n`,
			// the check before the write and the first after the load answer (denied); the next hangs
			'deny-then-hang': `n=$(cat '${bin}/count' 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > '${bin}/count'; [ "$n" -ge 3 ] && exec sleep 60\n`,
		}[bunMode];
		const entry = join(realpathSync(tree), 'scripts', 'install.ts'); // as the gate names it (rule_dir)
		writeFileSync(
			join(bin, 'bun'),
			`#!/bin/sh
# the other root Bun runs (review2 #2): the dependency install, the installer — each a real Bun
# started where and as install.sh starts it (its directory, its --config), on no code
case "$1" in install) echo "bun install in $(pwd -P)" >> '${log}'; exec '${process.execPath}' -e 1 ;; esac
case " $* " in *" --no-install "*)
	echo installer >> '${log}'; flags=''
	for a do case $a in --no-env-file | --config=*) flags="$flags $a" ;; esac; done
	exec '${process.execPath}' $flags -e 1 ;;
esac
echo probe >> '${log}'
echo "$0" >> '${bin}/probed_by'
refuse() { echo "probe refused: $1" >> '${log}'; exit 97; }
real=0; '${process.execPath}' "$@" || real=$?
[ "$(pwd -P)" = / ] || refuse "cwd $(pwd -P)"
[ $# -eq 4 ] && [ "$1" = --no-env-file ] && [ "$3" = -e ] || refuse "argv $*"
case "$2" in --config=/*) ;; *) refuse "config $2" ;; esac
[ -f "\${2#--config=}" ] && [ ! -s "\${2#--config=}" ] || refuse "config $2"
case "$4" in *"readFileSync('${entry}')"*) ;; *) refuse "target $4" ;; esac
[ -f '${entry}' ] || refuse 'no target'
[ "$real" -eq 0 ] || refuse "the real Bun said $real"
${before}${answer}
`,
		);
		for (const name of ['systemctl', 'fagenrules', 'bun']) chmodSync(join(bin, name), 0o755);
		const file = join(rules, `${FAPOLICYD_RULES_PREFIX}installer.rules`);
		// FAPOLICYD_PROBE_S bounds every probe AND every `fagenrules --load`. A leg whose probe HANGS
		// needs it short (that bound is what it measures, and the run would otherwise wait out the
		// 60 s sleep); every other leg answers at once, and a 1 s wall bound on its stand-ins measured
		// the runner, not install.sh: GitHub db run 48293072306 (cf9fcc50f4, 2026-12-09) timed out the
		// stub `fagenrules --load` (sh + cat) of the bun:'always' leg and took the restart path —
		// 'systemctl try-restart fapolicyd' appended, ASSERTIONS FELL 373 → 370. Those legs get a
		// bound no answering stand-in reaches; a leg may still pass its own.
		const probeS = opts.probeS ?? (HANGING_PROBES.has(bunMode) ? 1 : 30);
		const seams = `${ROOTS_ALONE}FAPOLICYD_RULES_DIR='${rules}'; FAPOLICYD_PROBE_S=${probeS}; FAPOLICYD_SHOW_S=${opts.showS ?? 5}; ${fagenrules === 'absent' ? '' : `FAPOLICYD_FAGENRULES='${bin}/fagenrules'; `}`;
		const gate = `${seams}fapolicyd_gate 0 '${cache}' '${tree}' Darwin '${bin}/bun'`;
		const calls = () =>
			existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
		const probedBy = () => readFileSync(join(bin, 'probed_by'), 'utf8').trim().split('\n');
		return {
			bin,
			rules,
			file,
			seams,
			gate,
			calls,
			probedBy,
			snapshot,
			loaded,
			path: `${bin}:/usr/bin:/bin`,
		};
	};
	const restarts = (calls: readonly string[]) =>
		calls.filter((line) => line === 'systemctl try-restart fapolicyd').length;
	const loads = (calls: readonly string[]) =>
		calls.filter((line) => line === 'fagenrules --load').length;
	const RELOADED = 'had fapolicyd read its rules again (fagenrules --load, no restart)';
	const RESTARTING =
		'RESTARTING fapolicyd instead to read rules.d (it stops and starts: while it is down, nothing on this host is checked)';

	test('the reload works: written and read, removed and read again — fapolicyd never restarted; each change seen by the probe', () => {
		const at = rig();
		const run = lib(
			`${at.gate}; start_installer sh -c 'test -e "$1" && echo held' installer '${at.file}'`,
			at.path,
		);
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toBe('held\n');
		expect(existsSync(at.file)).toBe(false);
		const calls = at.calls();
		expect(restarts(calls)).toBe(0);
		expect(calls.filter((line) => line.startsWith('systemctl '))).toEqual([]); // no verb at all but is-active
		expect(loads(calls)).toBe(2);
		// the probe: denied before the file; read after its load; denied again after the removal's
		expect(calls).toEqual(['probe', 'fagenrules --load', 'probe', 'fagenrules --load', 'probe']);
		expect(run.stderr).toContain(`fapolicyd is running: wrote ${at.file}`);
		expect(run.stderr).toContain(`${RELOADED} to read it`);
		expect(run.stderr).toContain(`fapolicyd: removed ${at.file} and ${RELOADED}`);
		expect(run.stderr).not.toContain('RESTARTING');
	});

	// review of e7c43aa163 #2: the probe is a ROOT Bun run before the installer — from the directory
	// root runs install.sh in, a bunfig.toml there would be read and its preload run as root
	test('run from a directory holding a bunfig.toml with a preload: the preload never runs, and the reload is still seen', () => {
		const at = rig();
		const here = dir('r_cwd_bunfig');
		const marker = join(here, 'PRELOAD_RAN');
		writeFileSync(join(here, 'bunfig.toml'), 'preload = ["./p.js"]\n');
		writeFileSync(
			join(here, 'p.js'),
			`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran as the probe')\n`,
		);
		const run = lib(`cd '${here}' && ${at.gate}; start_installer sh -c 'exit 0'`, at.path);
		expect(run.code, run.stderr).toBe(0);
		expect(existsSync(marker)).toBe(false);
		expect(at.calls()).toEqual([
			'probe',
			'fagenrules --load',
			'probe',
			'fagenrules --load',
			'probe',
		]);
		expect(run.stderr).toContain(`${RELOADED} to read it`);
	});

	// review of e7c43aa163 #1: the probe's command proven by outcome with the REAL Bun — its JS and
	// its status words (fapolicyd_seen). A path with a quote never reaches it: rule_dir refuses the
	// tree first (the leg after these).
	const realProbe = (here: string) => (file: string) => {
		const run = lib(
			`FAPOLICYD_PROBE_BUN='${process.execPath}'; FAPOLICYD_PROBE_CONFIG=$(empty_bunfig '${here}'); FAPOLICYD_PROBE_FILE='${file}'; FAPOLICYD_PROBE_S=20; _rc=0; fapolicyd_reads || _rc=$?; fapolicyd_seen "$_rc"`,
		);
		expect(run.stderr).toBe('');
		return run.stdout.trim();
	};
	test('the probe, run by the real Bun: a file it reads → allow; a file that is not there → unknown (never a denial)', () => {
		const here = dir('r_real_probe');
		writeFileSync(join(here, 'there.ts'), 'x\n');
		expect(realProbe(here)(join(here, 'there.ts'))).toBe('allow');
		expect(realProbe(here)(join(here, 'not_there.ts'))).toBe('unknown');
	});

	// review2 #3: as root a mode does not refuse the open (fapolicyd does, which no gate here can be):
	// the runner says this leg is skipped, never a silent pass
	test.if(process.getuid?.() !== 0)(
		'the probe, run by the real Bun: an open refused (mode 000) → deny (non-root only: root reads past a mode)',
		() => {
			const here = dir('r_real_probe_shut');
			const shut = join(here, 'shut.ts');
			writeFileSync(shut, 'x\n');
			chmodSync(shut, 0);
			expect(realProbe(here)(shut)).toBe('deny');
		},
	);

	test("a tree whose path holds a quote: refused before any probe (rule_dir) — the probe's JS never sees it", () => {
		const at = rig();
		const quoted = dir("r_tree_it's");
		const run = lib(
			`${at.seams}fapolicyd_gate 0 '${cache}' "${quoted}" Darwin '${at.bin}/bun'; echo went-on`,
			at.path,
		);
		expect([run.code, run.stdout]).toEqual([3, '']);
		expect(run.stderr).toContain('cannot be named in a rule');
		expect(at.calls()).toEqual([]);
	});

	test('fapolicyd_seen: 0 allow, 42/126 deny, 124/137 timeout, anything else unknown', () => {
		const run = lib(
			'for s in 0 42 126 124 137 1 2 97 127; do printf "%s=%s " "$s" "$(fapolicyd_seen "$s")"; done',
		);
		expect(run.stdout).toBe(
			'0=allow 42=deny 126=deny 124=timeout 137=timeout 1=unknown 2=unknown 97=unknown 127=unknown ',
		);
	});

	test('a Bun the rules already let read its code: nothing to tell apart — the loads are not probed, still no restart, and said as TOLD, not read', () => {
		const at = rig({ bun: 'always' });
		const run = lib(`${at.gate}; start_installer sh -c 'exit 0'`, at.path);
		expect(run.code, run.stderr).toBe(0);
		expect(at.calls()).toEqual(['probe', 'fagenrules --load', 'fagenrules --load']);
		expect(run.stderr).toContain(
			'and told fapolicyd to read its rules again (fagenrules --load, no restart) to read it',
		);
		expect(run.stderr).toContain(
			`fapolicyd: removed ${at.file} and told fapolicyd to read its rules again`,
		);
		expect(run.stderr).not.toContain(RELOADED);
	});

	// review of e7c43aa163 #3: an earlier run's file still there (killed before it withdrew it) with
	// ANOTHER run's directories, a fapolicyd that applies the reload late: the gate returned once
	// fagenrules answered — before the daemon read the new text
	test("another run's stale file rewritten, fapolicyd reading it LATE: the gate returns only once this run's Bun may read its code", () => {
		const at = rig({ fagenrules: 'late' });
		writeFileSync(
			at.file,
			'# dedalo-fapolicyd-rules: installer\nallow perm=execute all : dir=/elsewhere/cache/bun/\nallow perm=open dir=/elsewhere/cache/bun/ : dir=/elsewhere/tree/\n',
		);
		const run = lib(
			`${at.snapshot}; ${at.gate}; if grep -Fq '${OURS}' '${at.loaded}'; then echo allowed-at-return; fi; start_installer sh -c 'exit 0'`,
			at.path,
		);
		expect(run.code, run.stderr).toBe(0);
		expect(run.stdout).toBe('allowed-at-return\n');
		expect(restarts(at.calls())).toBe(0);
		expect(run.stderr).toContain(`${RELOADED} to read it`);
	});

	for (const [bun, why] of [
		['fails', 'the check failed otherwise'],
		['hangs', 'the check did not finish'],
	] as const) {
		test(`the check before the write gives no answer (${why}): never a reload taken on fagenrules' word — fapolicyd RESTARTED, said with why`, () => {
			const at = rig({ bun });
			const run = lib(`${at.gate}; start_installer sh -c 'exit 0'`, at.path, 30000);
			expect(run.code, run.stderr).toBe(0);
			expect(loads(at.calls())).toBe(0);
			expect(restarts(at.calls())).toBe(2);
			expect(run.stderr).toContain(
				`install.sh: whether this run's Bun could read its code before the change is not known (the check gave no answer), so a reload could not be shown to have worked: ${RESTARTING}`,
			);
			expect(run.stderr).toContain(`fapolicyd: removed ${at.file} and restarted fapolicyd`);
		}, 30000);
	}

	for (const [fagenrules, why] of [
		['fails', 'fagenrules --load failed (status 1)'],
		['absent', 'fagenrules is not installed'],
		['reads-nothing', 'fapolicyd did not show it read rules.d within 5 s of fagenrules --load'],
	] as const) {
		test(`the reload does not work (${fagenrules}): fapolicyd RESTARTED instead, said with why — and the removal restarts it too`, () => {
			const at = rig({ fagenrules });
			const started = Date.now();
			const run = lib(`${at.gate}; start_installer sh -c 'exit 0'`, at.path, 30000);
			// review of e7c43aa163 #6 / review2 #7 / review3 #2: the write's load waits at most
			// SHOW_S + PROBE_S + 1 = 7 s (the removal restarts at once); 20 s leaves room for a loaded
			// machine. This bound catches a HANG only — a load that polled its whole cap (20) without a
			// clock window still fits in it: the slow leg's probe count is what proves the window. Here:
			// the window WAS polled (reads-nothing: at least one probe after the load), never past its cap.
			expect(Date.now() - started).toBeLessThan(20000);
			if (fagenrules === 'reads-nothing') {
				const probes = at.calls().filter((line) => line === 'probe').length;
				expect(probes).toBeGreaterThanOrEqual(2); // the check before the write + the window's
				expect(probes).toBeLessThanOrEqual(1 + 5 * 4);
			}
			expect(run.code, run.stderr).toBe(0);
			expect(restarts(at.calls())).toBe(2);
			expect(run.stderr).toContain(`install.sh: ${why}: ${RESTARTING}`);
			expect(run.stderr).toContain(
				'install.sh: fagenrules --load did not make fapolicyd read rules.d earlier in this run: RESTARTING fapolicyd instead',
			);
			expect(run.stderr).toContain(`fapolicyd: removed ${at.file} and restarted fapolicyd`);
		}, 30000);
	}

	// review of e7c43aa163 #7: the window is the CLOCK's — a probe that answers slowly (1 s each) is
	// not tried 20 times (~25 s); the run goes on to the restart once the 5 s are over. Measured by the
	// probe COUNT (review2 #7: no wall bound to flake): the check before the write + at most 5 in the
	// window (one started per ≥ 1.25 s); the loose wall bound only catches a hang.
	test('a slow probe (1 s per answer): the outcome window stays 5 s by the clock, then the restart', () => {
		const at = rig({ fagenrules: 'reads-nothing', bun: 'slow', probeS: 3 });
		const started = Date.now();
		const run = lib(`${at.gate}; start_installer sh -c 'exit 0'`, at.path, 60000);
		expect(Date.now() - started).toBeLessThan(30000);
		expect(run.code, run.stderr).toBe(0);
		expect(at.calls().filter((line) => line === 'probe').length).toBeLessThanOrEqual(6);
		expect(run.stderr).toContain(
			`install.sh: fapolicyd did not show it read rules.d within 5 s of fagenrules --load: ${RESTARTING}`,
		);
	}, 60000);

	test('a probe that does not answer after the reload: the run stops, NOT confirmed — no restart; the removal says it is not confirmed either', () => {
		const at = rig({ bun: 'hangs-after-first' });
		const started = Date.now();
		const run = lib(`${at.gate}; echo went-on`, at.path, 30000);
		expect(Date.now() - started).toBeLessThan(15000); // each probe bounded (FAPOLICYD_PROBE_S=1)
		expect([run.code, run.stdout]).toEqual([3, '']);
		expect(restarts(at.calls())).toBe(0);
		expect(run.stderr).toContain(
			`install.sh: fapolicyd was told to read ${at.file} (fagenrules --load), but whether it did is NOT confirmed`,
		);
		expect(run.stderr).toContain(
			`fapolicyd: ${at.file} is removed, but fapolicyd was told to read rules.d without it (fagenrules --load), but whether it did is NOT confirmed`,
		);
		expect(existsSync(at.file)).toBe(false);
	}, 30000);

	// review2 #1: at the SHIPPED ratio (SHOW_S = PROBE_S; here both 2 s, scaled) a probe that hangs is
	// still NO answer — status 3, no restart — whenever in the window it started: the window never
	// shortens a probe's own bound (a whole-second clock made almost every hung probe a "window over").
	// review3 #3: deterministic — the window's clock is a file that never advances (FAPOLICYD_UPTIME),
	// so the window ends only at its poll cap (SHOW_S * 4 = 8) and the hanging probe always starts in
	// it; the run reached status 3 THROUGH that probe (the stand-in counted it).
	for (const [bun, hangsAt] of [
		['hangs-after-first', 2],
		['deny-then-hang', 3],
	] as const) {
		test(`at the shipped ratio, a probe that hangs (${bun}): NOT confirmed, status 3 — never a restart`, () => {
			const at = rig({
				bun,
				fagenrules: bun === 'deny-then-hang' ? 'reads-nothing' : 'reads',
				probeS: 2,
				showS: 2,
			});
			const clock = join(at.bin, 'uptime');
			writeFileSync(clock, '1000.00 1.00\n');
			const run = lib(`FAPOLICYD_UPTIME='${clock}'; ${at.gate}; echo went-on`, at.path, 30000);
			expect([run.code, run.stdout]).toEqual([3, '']);
			// the hanging probe was the last of the gate's; the withdrawal (EXIT trap) then makes one more
			// (it hangs too: its removal is NOT confirmed either)
			expect(at.calls().filter((line) => line === 'probe').length).toBe(hangsAt + 1);
			expect(restarts(at.calls())).toBe(0);
			expect(run.stderr).not.toContain('RESTARTING');
			expect(run.stderr).toContain(
				`install.sh: fapolicyd was told to read ${at.file} (fagenrules --load), but whether it did is NOT confirmed`,
			);
		}, 30000);
	}

	// review2 #5: the window does not stretch when the clock steps BACK (a wall clock, off Linux), and
	// a clock that stands still still ends it after SHOW_S * 4 polls
	for (const [clock, script] of [
		[
			'steps back an hour',
			`if [ -e '$BIN/stepped' ]; then echo $(( $(/bin/date +%s) - 3600 )); else : > '$BIN/stepped'; /bin/date +%s; fi`,
		],
		['stands still', 'echo 1000000000'],
	] as const) {
		test(`the clock ${clock}: the window still ends — the restart, not an hour of polling`, () => {
			const at = rig({ fagenrules: 'reads-nothing', showS: 1 });
			writeFileSync(join(at.bin, 'date'), `#!/bin/sh\n${script.replaceAll('$BIN', at.bin)}\n`);
			chmodSync(join(at.bin, 'date'), 0o755);
			const run = lib(
				`FAPOLICYD_UPTIME=/nonexistent; ${at.gate}; start_installer sh -c 'exit 0'`,
				at.path,
				30000,
			);
			expect(run.code, run.stderr).toBe(0);
			const probes = at.calls().filter((line) => line === 'probe').length;
			// the check before the write; then 0 polls probed (stepped back), or at most SHOW_S * 4 = 4
			expect(probes).toBeLessThanOrEqual(clock === 'stands still' ? 5 : 1);
			expect(run.stderr).toContain(
				`install.sh: fapolicyd did not show it read rules.d within 1 s of fagenrules --load: ${RESTARTING}`,
			);
		}, 30000);
	}

	test('fapolicyd_now_cs reads /proc/uptime (seconds since boot) in hundredths', () => {
		const here = dir('r_uptime');
		const at = (text: string) => {
			writeFileSync(join(here, 'uptime'), text);
			return lib(`FAPOLICYD_UPTIME='${join(here, 'uptime')}'; fapolicyd_now_cs`).stdout;
		};
		expect(at('12345.67 99999.01\n')).toBe('1234567\n');
		expect(at('5.0 1.00\n')).toBe('500\n');
		expect(at('7.5 0.5\n')).toBe('750\n');
	});

	// review of e7c43aa163 #9: a probe that FAILS (its Bun gone) is no denial — the removal is not
	// claimed read
	test("the probe's Bun gone before the removal: the removal says NOT confirmed, never that fapolicyd read rules.d", () => {
		const at = rig();
		const run = lib(`${at.gate}; rm -f '${at.bin}/bun'; exit 0`, at.path);
		expect(run.code, run.stderr).toBe(0);
		expect(existsSync(at.file)).toBe(false);
		expect(run.stderr).toContain(
			`fapolicyd: ${at.file} is removed, but fapolicyd was told to read rules.d without it (fagenrules --load), but whether it did is NOT confirmed`,
		);
		expect(run.stderr).not.toContain(`removed ${at.file} and`);
		expect(restarts(at.calls())).toBe(0);
	});

	// review of e7c43aa163 #4: by outcome — main's own run, every step around the gate a stand-in but
	// the gate itself and the Bun provide_bun hands back
	// every step of main around the gate a stand-in, but those named in <real> (main's own code)
	const mainStubs = (at: ReturnType<typeof rig>, real: readonly string[] = []) => {
		const log = join(at.bin, 'calls.log');
		return [
			'uname() { echo Darwin; }',
			'refuse_kernel() { :; }',
			'refuse_musl() { :; }',
			'os_release_file() { echo /nonexistent; }',
			'production_os_gate() { :; }',
			'resolve_sha256() { :; }',
			'require_tool() { :; }',
			'id() { echo 0; }',
			`cache_root() { echo '${cache}'; }`,
			'prepare_cache() { :; }',
			`RELEASE=r; stage_release() { echo '${tree}'; }`,
			'check_tree() { :; }',
			'read_pin() { echo 1.0.0; }',
			'host_asset() { echo a; }',
			'hash_table() { echo t; }',
			`provide_bun() { echo provide_bun >> '${log}'; echo '${at.bin}/bun'; }`,
			`install_deps() { echo "install_deps $1" >> '${log}'; }`,
			'bun_config() { echo /nonexistent; }',
			'root_bun_env() { :; }',
		]
			.filter((stub) => !real.some((name) => stub.startsWith(`${name}() `)))
			.join('; ');
	};
	// main is defined past library mode's return: its OWN text, taken from the file, is run
	const MAIN = `eval "$(sed -n '/^main() {$/,/^}$/p' '${INSTALL_SH}')"`;

	test('main probes with the Bun provide_bun returned, before the first load', () => {
		const at = rig();
		const run = lib(`${mainStubs(at)}; ${at.seams}${MAIN}; main`, at.path);
		expect(run.code, run.stderr).toBe(0);
		expect(at.calls()).toEqual([
			'provide_bun',
			'probe',
			'fagenrules --load',
			'probe',
			`install_deps ${at.bin}/bun`,
			'fagenrules --load',
			'probe',
		]);
		expect(new Set(at.probedBy())).toEqual(new Set([`${at.bin}/bun`]));
	});

	// review2 #2: the rule the probe broke — a root Bun never reads a bunfig from the directory root ran
	// install.sh in — held for EVERY root Bun run, by outcome: main's own text and its last line (the
	// installer), the dependency install and the installer real Bun runs (the stand-in starts the real
	// Bun where and with the --config install.sh gives it), run from a directory whose bunfig.toml
	// preload writes a marker
	test('main and the installer it starts, from a directory holding a bunfig.toml preload: no root Bun run reads it', () => {
		const at = rig();
		const here = dir('r_cwd_main');
		const marker = join(here, 'PRELOAD_RAN');
		writeFileSync(join(here, 'bunfig.toml'), 'preload = ["./p.js"]\n');
		writeFileSync(
			join(here, 'p.js'),
			`require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'ran\\n')\n`,
		);
		const last = `eval "$(sed -n '/^start_installer "\\$BUN" /p' '${INSTALL_SH}')"`;
		const run = lib(
			`cd '${here}' && ${mainStubs(at, ['install_deps', 'bun_config', 'root_bun_env'])}; ${at.seams}${MAIN}; set --; main && ${last}`,
			at.path,
		);
		expect(run.code, run.stderr).toBe(0);
		expect(existsSync(marker)).toBe(false);
		expect(at.calls()).toEqual([
			'provide_bun',
			'probe',
			'fagenrules --load',
			'probe',
			`bun install in ${realpathSync(tree)}`,
			'installer',
			'fagenrules --load',
			'probe',
		]);
	});

	// review2 #2, the floor under it: every root Bun run in install.sh is one of these six, and each
	// pins its bunfig (--config= after the Bun), runs inside the verified release (install_deps'
	// `cd "$2"`), or is a named exemption (`--version` reads no bunfig). A new Bun run fails here until
	// it is classed. review3 #1: the Bun is found the way the script hands it on, not by its name —
	// every variable assigned from provide_bun / shared_bun / unpack_bun / another Bun variable, every
	// function parameter a Bun is passed to, and any path ending in /bun; in any spelling ($V, "$V",
	// ${V}, "${V}", ${V:-…}) at the start of a command.
	test('census: every root Bun run pins its bunfig, runs in the verified release, or is a named exemption', () => {
		const lines = readFileSync(INSTALL_SH, 'utf8').split('\n');
		const code = lines
			.map((line, at) => ({ at: at + 1, text: line.trim() }))
			.filter((line) => line.text !== '' && !line.text.startsWith('#'));
		// the function each line is in (sh functions here open with `name() {` and close with `}`)
		const fnAt = new Map<number, string>();
		const functions = new Set<string>();
		let inside: string | null = null;
		lines.forEach((line, at) => {
			const open = /^([a-z_][a-z0-9_]*)\(\) \{$/.exec(line);
			if (open) {
				inside = open[1] as string;
				functions.add(inside);
			} else if (line === '}') inside = null;
			else if (inside !== null) fnAt.set(at + 1, inside);
		});
		const bunVars = new Set<string>();
		const bunParams = new Map<string, Set<string>>();
		const namesAt = (at: number) => [...bunVars, ...(bunParams.get(fnAt.get(at) ?? '') ?? [])];
		const ref = (names: readonly string[]) =>
			names.length === 0
				? '(?!)'
				: `"?\\$(?:(?:${names.join('|')})\\b|\\{(?:${names.join('|')})(?::-[^}]*)?\\})"?`;
		const BUN_PATH = '"?\\$\\{?\\w+\\}?\\/bun"?';
		const isBun = (word: string, at: number) =>
			new RegExp(`^(?:${ref(namesAt(at))}|${BUN_PATH})$`).test(word);
		// shell words, quotes kept
		const words = (text: string) => text.match(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'])+/g) ?? [];
		for (let changed = true; changed; ) {
			changed = false;
			for (const line of code) {
				const assigned = /^([A-Za-z_]\w*)=(.*)$/.exec(line.text);
				// the value: one shell word (an `|| …` after it is the assignment's own fallback)
				const value = words((assigned?.[2] ?? '').replace(/\s+\|\|.*$/, ''));
				if (
					assigned &&
					!bunVars.has(assigned[1] as string) &&
					(/^"?\$\((?:provide_bun|shared_bun|unpack_bun)\b/.test(assigned[2] as string) ||
						(value.length === 1 && isBun(value[0] as string, line.at)))
				) {
					bunVars.add(assigned[1] as string);
					changed = true;
				}
				for (const command of line.text.split(/;|&&|\|\||\$\(|\(/)) {
					const [name, ...args] = words(command.trim());
					if (name === undefined || !functions.has(name)) continue;
					args.forEach((arg, index) => {
						if (!isBun(arg, line.at)) return;
						const params = bunParams.get(name) ?? new Set<string>();
						if (!params.has(String(index + 1))) {
							params.add(String(index + 1));
							bunParams.set(name, params);
							changed = true;
						}
					});
				}
			}
		}
		const COMMAND_START =
			'(?:^|[(;&|]\\s*|\\$\\(\\s*|\\bexec\\s+|\\bstart_installer\\s+|\\s--\\s+|\\s-c\\s+"\\$OWNER_ENV_READER"\\s+sh\\s+)(?:[A-Za-z_]\\w*=(?:"[^"]*"|[^\\s;&|()$"]+)\\s+)*';
		const runs = code.flatMap((line) => {
			const found = new RegExp(
				`${COMMAND_START}(?:${ref(namesAt(line.at))}|${BUN_PATH})\\s+[^\\s|&;<>)]`,
			).exec(line.text);
			return found ? [{ ...line, after: line.text.slice(found.index) }] : [];
		});
		// a Bun spelled in a way the walk above did not follow still carries one of Bun's own words:
		// each such line is a run above (quoted text emptied first — a message may name them)
		const BUNNISH = /--no-env-file|install --frozen-lockfile|"" --version|--no-install/;
		const BUN_WORD = /\bbun\w*\}?"?\s+(?:run|x|exec|-e)\b/i;
		// the line with every quoted span emptied, sh's way ('…' literal, "…" with \ escapes)
		const unquoted = (text: string) => {
			let out = '';
			let quote: string | null = null;
			for (let at = 0; at < text.length; at++) {
				const char = text[at] as string;
				if (quote === null) {
					if (char === "'" || char === '"') quote = char;
					out += char;
				} else if (quote === '"' && char === '\\') at++;
				else if (char === quote) {
					quote = null;
					out += char;
				}
			}
			return out;
		};
		const singleQuotedEmptied = (text: string) => unquoted(text.replace(/"(\$\{?\w+\}?)"/g, '$1'));
		for (const line of code.filter(
			(each) => BUNNISH.test(unquoted(each.text)) || BUN_WORD.test(singleQuotedEmptied(each.text)),
		))
			expect(
				runs.map((run) => run.at),
				line.text,
			).toContain(line.at);
		const classes = runs.map((run) =>
			run.after.includes('--config=')
				? 'pinned'
				: (run.text.startsWith('(cd "$2" && ') && fnAt.get(run.at) === 'install_deps') ||
						// the checkout owner's install (P2-5): the same cd into the tree, under env -i
						(run.text.startsWith('(cd "$_ob_tree" && ') && fnAt.get(run.at) === 'owner_bun_install')
					? 'verified release'
					: /^\$\(\s*"\$\d\/bun" --version\b/.test(run.after)
						? 'exempt: --version'
						: `UNCLASSED: ${run.text}`,
		);
		// the walk found the Bun where it is handed on (never an empty walk passing)
		expect([...bunVars].sort()).toEqual(['BUN', 'FAPOLICYD_PROBE_BUN', '_ob_run', '_run']);
		expect(classes.sort()).toEqual([
			'exempt: --version',
			'pinned',
			'pinned',
			'verified release',
			'verified release',
			'verified release',
		]);
	});

	test('census: fapolicyd is restarted only by fapolicyd_restart, called only by fapolicyd_load; `fagenrules --load` runs only there, bounded', () => {
		const source = readFileSync(INSTALL_SH, 'utf8');
		// the code: no comment lines, and every quoted text blanked (a message may name a command) but
		// the four variables the doors run with
		const KEPT = new Set([
			'"$FAPOLICYD_FAGENRULES"',
			'"$FAPOLICYD_SYSTEMCTL"',
			'"$FAPOLICYD_RESTART_LIMIT"',
			'"$FAPOLICYD_PROBE_S"',
		]);
		const code = source
			.split('\n')
			.filter((line) => !line.trimStart().startsWith('#'))
			.map((line) =>
				line
					.replace(/'[^']*'/g, "''")
					.replace(/"(?:[^"\\]|\\.)*"/g, (quoted) => (KEPT.has(quoted) ? quoted : '""')),
			)
			.join('\n');
		const body = (name: string) => {
			const start = code.indexOf(`\n${name}() {`);
			expect(start, name).toBeGreaterThan(-1);
			return code.slice(start, code.indexOf('\n}\n', start));
		};
		// review of e7c43aa163 #5: a verb by the bare word OR through the seam — exactly one, the door's
		const verbs =
			/(\bsystemctl|"\$FAPOLICYD_SYSTEMCTL")\s+(restart|stop|start|reload|try-restart)\b/g;
		expect(code.match(verbs)).toEqual(['"$FAPOLICYD_SYSTEMCTL" try-restart']);
		expect(code.match(/try-restart/g)?.length).toBe(1);
		expect(body('fapolicyd_restart')).toContain(
			'timeout --foreground "$FAPOLICYD_RESTART_LIMIT" "$FAPOLICYD_SYSTEMCTL" try-restart fapolicyd',
		);
		expect(code.match(/\bfapolicyd_restart\b(?!\(\))/g)?.length).toBe(1);
		expect(body('fapolicyd_load')).toMatch(/\bfapolicyd_restart\b/);
		// the seam's default is the one other bare word (the program it names)
		expect(code).toContain('\nFAPOLICYD_FAGENRULES=fagenrules\n');
		expect(
			code
				.replace('\nFAPOLICYD_FAGENRULES=fagenrules\n', '\n')
				.match(/fagenrules|FAPOLICYD_FAGENRULES" --load/g),
		).toEqual(['FAPOLICYD_FAGENRULES" --load']);
		expect(body('fapolicyd_load')).toContain(
			'timeout --foreground -k 1 "$FAPOLICYD_PROBE_S" "$FAPOLICYD_FAGENRULES" --load',
		);
	});
});

describe('a failed dependency install is named by its cause', () => {
	test('fapolicyd running: EPERM is fapolicyd, not the network', () => {
		const fake = fakeSystemctl(true);
		const run = lib('deps_failed', `${fake.bin}:/usr/bin:/bin`);
		expect(run.code).toBe(3);
		expect(run.stderr).toContain('fapolicyd is running on this host');
		expect(run.stderr).toContain('Operation not permitted');
		expect(run.stderr).not.toContain('npm registry');
	});

	// C7 S4: the hint sent the operator to check a rule file that was there and loaded, while the
	// denial was a rule read before it. The message says which of the two it is, from the disk.
	test('fapolicyd running, our rule file in place: the cause is a rule read before it — never "check it is there"', () => {
		const fake = fakeSystemctl(true);
		const rules = dir('hint_present');
		writeFileSync(
			join(rules, `${FAPOLICYD_RULES_PREFIX}installer.rules`),
			'# dedalo-fapolicyd-rules: installer\n',
		);
		const run = lib(`FAPOLICYD_RULES_DIR='${rules}'; deps_failed`, `${fake.bin}:/usr/bin:/bin`);
		expect(run.code).toBe(3);
		expect(run.stderr).toContain(`${rules}/${FAPOLICYD_RULES_PREFIX}installer.rules is in place`);
		expect(run.stderr).toContain('a rule fapolicyd reads BEFORE it');
		expect(run.stderr).toContain('fapolicyd-cli --list');
		expect(run.stderr).toContain('ausearch -m fanotify');
		expect(run.stderr).not.toContain('is NOT there');
		expect(run.stderr).not.toContain('check it is there');
	});

	test('fapolicyd running, no rule file: said so, with who writes it', () => {
		const fake = fakeSystemctl(true);
		const rules = dir('hint_absent');
		const run = lib(`FAPOLICYD_RULES_DIR='${rules}'; deps_failed`, `${fake.bin}:/usr/bin:/bin`);
		expect(run.code).toBe(3);
		expect(run.stderr).toContain(`${rules}/${FAPOLICYD_RULES_PREFIX}installer.rules is NOT there`);
		expect(run.stderr).toContain('run this bootstrap as root');
		expect(run.stderr).not.toContain('is in place');
	});

	test('fapolicyd not running: the registry, as before', () => {
		const fake = fakeSystemctl(false);
		const run = lib('deps_failed', `${fake.bin}:/usr/bin:/bin`);
		expect(run.stderr).toContain('npm registry');
		expect(run.stderr).not.toContain('fapolicyd');
	});

	test('every dependency-install failure goes through deps_failed', () => {
		const source = readFileSync(INSTALL_SH, 'utf8');
		const body = source.slice(
			source.indexOf('install_deps() {'),
			source.indexOf('\n}\n', source.indexOf('install_deps() {')),
		);
		// two installs here, the owner's through owner_bun_install (P2-5) — each answered by deps_failed
		expect(body.match(/" install --frozen-lockfile/g)?.length).toBe(2);
		expect(body.match(/\bowner_bun_install "/g)?.length).toBe(1);
		expect(body.match(/\|\| deps_failed/g)?.length).toBe(3);
	});
});

test('main() runs the fapolicyd gate before the first Bun that reads a .js file (the dependency install)', () => {
	const source = readFileSync(INSTALL_SH, 'utf8');
	const main = source.slice(source.indexOf('\nmain() {'));
	const gate = main.indexOf('fapolicyd_gate "$_uid" "$CACHE" "$SRC" "$KERNEL"');
	expect(gate).toBeGreaterThan(-1);
	expect(gate).toBeLessThan(main.indexOf('install_deps "$BUN"'));
});
