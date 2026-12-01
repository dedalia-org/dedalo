/**
 * bun_admit.ts — C8 campaign 2026-11-30, S4 F1 (RHEL 10.2, default fapolicyd): the Bun
 * `bun.install` extracts and the one it installs are admitted by the guided install's own rule
 * file, READ by fapolicyd before either runs — by the reload (`fagenrules --load`), its outcome
 * probed; the restart only as the fallback, said (C11 S4 F1). The closed directories
 * (the stage's Bun, the extract directory) run and open every file; dirname(bun_bin) only runs,
 * and only when it is root's alone and holds nothing but the Bun. A file of that name that is not
 * Dédalo's is never replaced.
 */
import { describe, expect, test } from 'bun:test';
import type { ExecResult } from '../src/provision/exec_contract';
import { fapolicydRulesCover } from '../src/provision/fapolicyd_rules';
import { admitBunInstall, type BunAdmitPorts } from '../src/provision/init/bun_admit';
import { BunInstallFailed, BunInstallRefused } from '../src/provision/init/bun_install';

const INIT = '/var/lib/dedalo_publication_host_init/inst';
const STAGE_BUN = `${INIT}/stage/bun`;
const EXTRACT = `${INIT}/bun_extract`;
const TARGET = '/home/www/vhosts/site/.bun/bin/bun';
const RULES = '/etc/fapolicyd/rules.d/40-dedalo-pubhost-init-inst.rules';
const OK: ExecResult = { code: 0, stdout: '1.4.5\n', stderr: '' };
/** fapolicyd's denial: the loader could not open libc (exit 127, as RHEL 10.2 answered). */
const DENIED: ExecResult = {
	code: 127,
	stdout: '',
	stderr: 'error while loading shared libraries: Operation not permitted',
};
/** The door's bound killed it (exec.ts provisionSpawner). */
const TIMED_OUT: ExecResult = { code: 124, stdout: '', stderr: 'bun: timed out after 5000 ms' };
const RESTART = 'systemctl try-restart fapolicyd';

interface Fact {
	type: string;
	uid: number;
	mode: number;
}

interface World {
	facts: Map<string, Fact>;
	files: Map<string, string>;
	listings: Map<string, string[] | null>;
	calls: string[];
	said: string[];
	restart: ExecResult;
	/** what `fagenrules --load` answers, and whether the daemon then rereads (reads), never (ignored) */
	load: ExecResult;
	rereads: boolean;
	/** what the daemon has read of the rule file: a program it admits runs */
	read: boolean;
}

function world(): World {
	const facts = new Map<string, Fact>();
	for (const dir of [
		'/',
		'/var',
		'/var/lib',
		'/var/lib/dedalo_publication_host_init',
		'/home',
		'/home/www',
		'/home/www/vhosts',
		'/home/www/vhosts/site',
		'/etc',
		'/etc/fapolicyd',
		'/etc/fapolicyd/rules.d',
	]) {
		facts.set(dir, { type: 'dir', uid: 0, mode: 0o755 });
	}
	for (const dir of [INIT, `${INIT}/stage`, STAGE_BUN, EXTRACT])
		facts.set(dir, { type: 'dir', uid: 0, mode: 0o700 });
	facts.set(`${EXTRACT}/bun`, { type: 'file', uid: 0, mode: 0o755 });
	return {
		facts,
		files: new Map(),
		listings: new Map(),
		calls: [],
		said: [],
		restart: { code: 0, stdout: '', stderr: '' },
		load: { code: 0, stdout: '', stderr: '' },
		rereads: true,
		read: false,
	};
}

function ports(w: World): BunAdmitPorts {
	return {
		instance: 'inst',
		initDir: INIT,
		lstat: (path) => w.facts.get(path) ?? null,
		list: (dir) => (w.listings.has(dir) ? (w.listings.get(dir) ?? null) : []),
		io: {
			readOperatorFile: (path) => {
				const text = w.files.get(path);
				if (text === undefined) throw new Error(`ENOENT ${path}`);
				return { bytes: new TextEncoder().encode(text), uid: 0, gid: 0, mode: 0o644, sha: 'x' };
			},
			writeBytesAtomic: (path, bytes, mode, uid, gid) => {
				w.calls.push(`write ${path} ${mode.toString(8)} ${uid}:${gid}`);
				w.files.set(path, new TextDecoder().decode(bytes));
				w.facts.set(path, { type: 'file', uid, mode });
			},
		},
		load: () => {
			w.calls.push('fagenrules --load');
			if (w.load.code === 0 && w.rereads) w.read = true;
			return w.load;
		},
		probe: (bin) => {
			w.calls.push(`run ${bin}`);
			return w.read ? OK : DENIED;
		},
		wait: (ms) => w.calls.push(`wait ${ms}`),
		restart: () => {
			w.calls.push('systemctl try-restart fapolicyd');
			if (w.restart.code === 0) w.read = true;
			return w.restart;
		},
		say: (line) => w.said.push(line),
	};
}

describe('admitBunInstall', () => {
	test('writes the rule, THEN has fapolicyd READ it by the reload — probed, no restart (MainPID unchanged): the stage and the extract directory run and open every file; the bun_bin directory only runs', () => {
		const w = world();
		expect(admitBunInstall(EXTRACT, TARGET, ports(w))).toBe(RULES);
		expect(w.calls).toEqual([
			`write ${RULES} 644 0:0`,
			'fagenrules --load',
			'wait 250',
			`run ${EXTRACT}/bun`,
		]);
		const text = w.files.get(RULES) ?? '';
		expect(text.split('\n')[0]).toBe('# dedalo-fapolicyd-rules: pubhost-init-inst');
		const rules = text.split('\n').filter((line) => line.startsWith('allow'));
		expect(rules).toEqual([
			`allow perm=execute all : dir=${STAGE_BUN}/`,
			`allow perm=execute all : dir=${EXTRACT}/`,
			'allow perm=execute all : dir=/home/www/vhosts/site/.bun/bin/',
			`allow perm=open dir=${STAGE_BUN}/ : all`,
			`allow perm=open dir=${EXTRACT}/ : all`,
		]);
		// the installed Bun's directory opens nothing by this file
		expect(fapolicydRulesCover([text], TARGET, '/etc/shadow')).toBe(false);
		expect(fapolicydRulesCover([text], `${EXTRACT}/bun`, '/etc/shadow')).toBe(true);
		expect(w.said).toEqual([
			`fapolicyd is running: wrote ${RULES} (the Bun being installed may run from ${EXTRACT} and /home/www/vhosts/site/.bun/bin, by directory: no trust entry) and had fapolicyd read it without a restart (fagenrules --load); it goes when this run ends — the instance's own rule file admits ${TARGET} from then on`,
		]);
	});

	test('the daemon rereads LATER than the signal: probed until it shows, still no restart', () => {
		const w = world();
		w.rereads = false;
		let probes = 0;
		const port = ports(w);
		admitBunInstall(EXTRACT, TARGET, {
			...port,
			probe: (bin) => {
				port.probe(bin);
				probes += 1;
				return probes >= 3 ? OK : DENIED;
			},
		});
		expect(probes).toBe(3);
		expect(w.calls).not.toContain('systemctl try-restart fapolicyd');
	});

	for (const [what, change, why] of [
		[
			'the reload fails',
			(w: World) => (w.load = { code: 1, stdout: '', stderr: '' }),
			'fagenrules --load failed (exit 1)',
		],
		[
			'the reload is never seen (the extracted Bun never runs)',
			(w: World) => (w.rereads = false),
			`fapolicyd did not show it read ${RULES} within 5 s of fagenrules --load (${EXTRACT}/bun is still denied)`,
		],
		[
			'the reload does not finish within its bound (exit 124)',
			(w: World) => (w.load = TIMED_OUT),
			'fagenrules --load did not finish within 5 s',
		],
	] as const)
		test(`${what}: ONE restart, the fallback said in a line with why`, () => {
			const w = world();
			change(w);
			admitBunInstall(EXTRACT, TARGET, ports(w));
			expect(w.calls.filter((call) => call === 'systemctl try-restart fapolicyd')).toHaveLength(1);
			expect(w.calls.filter((call) => call.startsWith('run ')).length).toBe(
				w.load.code === 0 ? 20 : 0,
			);
			expect(w.said[0]).toBe(
				`bun: ${why}: RESTARTING fapolicyd instead to read ${RULES} (it stops and starts: while it is down, nothing on this host is checked)`,
			);
			expect(w.said[1]).toContain(
				'and RESTARTED fapolicyd to read it (fagenrules --load did not make it)',
			);
		});

	test('no stage (a run of the installed Bun): the extract directory and the bun_bin directory alone', () => {
		const w = world();
		w.facts.delete(STAGE_BUN);
		admitBunInstall(EXTRACT, TARGET, ports(w));
		expect((w.files.get(RULES) ?? '').includes('/stage/')).toBe(false);
	});

	test('the same bytes already there: not rewritten, fapolicyd made to read it all the same (a file written by a run that died is not proof it was read)', () => {
		const w = world();
		admitBunInstall(EXTRACT, TARGET, ports(w));
		w.calls.length = 0;
		admitBunInstall(EXTRACT, TARGET, ports(w));
		expect(w.calls).toEqual(['fagenrules --load', 'wait 250', `run ${EXTRACT}/bun`]);
	});

	test("install.sh's own bytes (the stage alone) are replaced by the run's", () => {
		const w = world();
		w.files.set(
			RULES,
			`# dedalo-fapolicyd-rules: pubhost-init-inst\nallow perm=execute all : dir=${STAGE_BUN}/\nallow perm=open dir=${STAGE_BUN}/ : all\n`,
		);
		w.facts.set(RULES, { type: 'file', uid: 0, mode: 0o644 });
		admitBunInstall(EXTRACT, TARGET, ports(w));
		expect(w.files.get(RULES)).toContain(`dir=${EXTRACT}/`);
	});

	test("a file of that name that is not Dédalo's is left as it is, and nothing runs", () => {
		const w = world();
		w.files.set(RULES, 'allow perm=any all : all\n');
		w.facts.set(RULES, { type: 'file', uid: 0, mode: 0o644 });
		expect(() => admitBunInstall(EXTRACT, TARGET, ports(w))).toThrow(BunInstallRefused);
		expect(w.files.get(RULES)).toBe('allow perm=any all : all\n');
		expect(w.calls).toEqual([]);
	});

	test("a link or a directory at the rule file's path: refused as not Dédalo's, before anything reads it", () => {
		for (const type of ['symlink', 'dir']) {
			const w = world();
			w.facts.set(RULES, { type, uid: 0, mode: 0o777 });
			const port = ports(w);
			const reads: string[] = [];
			const io = {
				...port.io,
				readOperatorFile: (path: string) => {
					reads.push(path);
					throw new Error(`refusing '${path}': not a regular file`);
				},
			};
			expect(() => admitBunInstall(EXTRACT, TARGET, { ...port, io })).toThrow(BunInstallRefused);
			expect(reads).toEqual([]);
			expect(w.calls).toEqual([]);
		}
	});

	test('an extract directory others can enter is refused (a rule that opens every file is only for a closed directory)', () => {
		const w = world();
		w.facts.set(EXTRACT, { type: 'dir', uid: 0, mode: 0o755 });
		expect(() => admitBunInstall(EXTRACT, TARGET, ports(w))).toThrow(/0700/);
		expect(w.calls).toEqual([]);
	});

	test("the bun_bin directory: an account's level above it, a stranger in it, or unlistable — refused, nothing written", () => {
		const owned = world();
		owned.facts.set('/home/www/vhosts/site', { type: 'dir', uid: 1001, mode: 0o711 });
		expect(() => admitBunInstall(EXTRACT, TARGET, ports(owned))).toThrow(/not root's/);
		const stranger = world();
		stranger.facts.set('/home/www/vhosts/site/.bun', { type: 'dir', uid: 0, mode: 0o755 });
		stranger.facts.set('/home/www/vhosts/site/.bun/bin', { type: 'dir', uid: 0, mode: 0o755 });
		stranger.listings.set('/home/www/vhosts/site/.bun/bin', ['bun', 'bunx', 'evil']);
		expect(() => admitBunInstall(EXTRACT, TARGET, ports(stranger))).toThrow(/also holds evil/);
		const blind = world();
		blind.facts.set('/home/www/vhosts/site/.bun', { type: 'dir', uid: 0, mode: 0o755 });
		blind.facts.set('/home/www/vhosts/site/.bun/bin', { type: 'dir', uid: 0, mode: 0o755 });
		blind.listings.set('/home/www/vhosts/site/.bun/bin', null);
		expect(() => admitBunInstall(EXTRACT, TARGET, ports(blind))).toThrow(/could not be listed/);
		for (const w of [owned, stranger, blind]) expect(w.calls).toEqual([]);
	});

	test('a bun_bin directory init creates itself (absent levels) is admitted; the levels that exist are still judged', () => {
		const w = world();
		admitBunInstall(EXTRACT, '/opt/dedalo/bun/1.4.5/bun', ports(w));
		expect(w.files.get(RULES)).toContain('allow perm=execute all : dir=/opt/dedalo/bun/1.4.5/');
	});

	// beta9 review of 8baab869cf #1: a probe the bound stopped (a wedged daemon holds the exec in
	// its permission wait) ends the probing — NOT confirmed, and the daemon is NOT restarted on a
	// guess (install.sh's fapolicyd_load status 3). Before: read as "not yet", 20 × 60 s, then a restart.
	test('a probe that does not answer within its bound (124): probing stops at once, NOT confirmed, NO restart', () => {
		for (const at of [1, 3]) {
			const w = world();
			w.rereads = false;
			let probes = 0;
			const port = ports(w);
			let message = '';
			try {
				admitBunInstall(EXTRACT, TARGET, {
					...port,
					probe: (bin) => {
						port.probe(bin);
						probes += 1;
						return probes === at ? TIMED_OUT : DENIED;
					},
				});
			} catch (error) {
				expect(error).toBeInstanceOf(BunInstallFailed);
				message = (error as Error).message;
			}
			expect(message).toBe(
				`bun: wrote ${RULES} and told fapolicyd to read it (fagenrules --load), but whether it lets ${EXTRACT}/bun run is NOT confirmed: its --version did not answer within 5 s — fapolicyd was NOT restarted (a daemon that does not answer is not restarted on a guess); read why: systemctl status fapolicyd; ausearch -m fanotify -ts recent; bun_bin unchanged`,
			);
			expect(probes).toBe(at); // none after the one that timed out
			expect(w.calls).not.toContain(RESTART);
			expect(w.calls.at(-1)).toBe(`run ${EXTRACT}/bun`);
			expect(w.said).toEqual([]);
		}
	});

	// #6: a Bun that RAN and failed (glibc too old: exit 1; a signal: -1) was let run by fapolicyd —
	// its failure is the version check's to say (bun_install.ts versionOf), never a reason to restart.
	test('the extracted Bun runs but fails on its own (not the denial signature): admitted, NO restart, one probe', () => {
		for (const code of [1, 2, -1]) {
			const w = world();
			const port = ports(w);
			const path = admitBunInstall(EXTRACT, TARGET, {
				...port,
				probe: (bin) => {
					port.probe(bin);
					return { code, stdout: '', stderr: 'GLIBC_2.27 not found' };
				},
			});
			expect(path).toBe(RULES);
			expect(w.calls.filter((call) => call.startsWith('run '))).toHaveLength(1);
			expect(w.calls).not.toContain(RESTART);
			expect(w.said.join('\n')).not.toContain('RESTART');
		}
	});

	test('a denial (126 or 127) is read as "not read yet": probed again', () => {
		for (const code of [126, 127]) {
			const w = world();
			let probes = 0;
			const port = ports(w);
			admitBunInstall(EXTRACT, TARGET, {
				...port,
				probe: (bin) => {
					port.probe(bin);
					probes += 1;
					return probes < 2 ? { code, stdout: '', stderr: '' } : OK;
				},
			});
			expect(probes).toBe(2);
			expect(w.calls).not.toContain(RESTART);
		}
	});

	test('the restart (the fallback) does not finish (124): NOT confirmed, said as such', () => {
		const w = world();
		w.load = { code: 1, stdout: '', stderr: '' };
		w.restart = TIMED_OUT;
		expect(() => admitBunInstall(EXTRACT, TARGET, ports(w))).toThrow(
			/restart to read .* did not finish \(whether it read the file is NOT confirmed\)/,
		);
	});

	// #6: the extracted Bun root may not run (a link, an account's file) is refused BEFORE anything is
	// written or loaded — as BunInstallRefused, never the exec door's plain Error out of a probe.
	test("an extracted Bun that is not root's alone: refused before the rule file, the load or a probe", () => {
		for (const fact of [
			{ type: 'symlink', uid: 0, mode: 0o777 },
			{ type: 'file', uid: 1001, mode: 0o755 },
			{ type: 'file', uid: 0, mode: 0o777 },
		]) {
			const w = world();
			w.facts.set(`${EXTRACT}/bun`, fact);
			expect(() => admitBunInstall(EXTRACT, TARGET, ports(w))).toThrow(BunInstallRefused);
			expect(() => admitBunInstall(EXTRACT, TARGET, ports(w))).toThrow(
				/was not run \(root runs only a program that is root's alone\)/,
			);
			expect(w.calls).toEqual([]);
		}
	});

	test('neither the reload nor the restart: FAILED, naming the file and where to read why', () => {
		const w = world();
		w.load = { code: 1, stdout: '', stderr: '' };
		w.restart = { code: 1, stdout: '', stderr: '' };
		expect(() => admitBunInstall(EXTRACT, TARGET, ports(w))).toThrow(BunInstallFailed);
		expect(() => admitBunInstall(EXTRACT, TARGET, ports(w))).toThrow(/systemctl status fapolicyd/);
	});
});
