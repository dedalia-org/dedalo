/**
 * bun_admit.ts — C8 campaign 2026-11-30, S4 F1 (RHEL 10.2, default fapolicyd): the Bun
 * `bun.install` extracts and the one it installs are admitted by the guided install's own rule
 * file, READ by fapolicyd (a restart, not a signal) before either runs. The closed directories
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
	return {
		facts,
		files: new Map(),
		listings: new Map(),
		calls: [],
		said: [],
		restart: { code: 0, stdout: '', stderr: '' },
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
		restart: () => {
			w.calls.push('systemctl try-restart fapolicyd');
			return w.restart;
		},
		say: (line) => w.said.push(line),
	};
}

describe('admitBunInstall', () => {
	test('writes the rule, THEN restarts fapolicyd: the stage and the extract directory run and open every file; the bun_bin directory only runs', () => {
		const w = world();
		expect(admitBunInstall(EXTRACT, TARGET, ports(w))).toBe(RULES);
		expect(w.calls).toEqual([`write ${RULES} 644 0:0`, 'systemctl try-restart fapolicyd']);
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
		expect(w.said.join('\n')).toContain(
			`restarted fapolicyd to read it; it goes when this run ends`,
		);
	});

	test('no stage (a run of the installed Bun): the extract directory and the bun_bin directory alone', () => {
		const w = world();
		w.facts.delete(STAGE_BUN);
		admitBunInstall(EXTRACT, TARGET, ports(w));
		expect((w.files.get(RULES) ?? '').includes('/stage/')).toBe(false);
	});

	test('the same bytes already there: not rewritten, fapolicyd restarted all the same (a file written by a run that died is not proof it was read)', () => {
		const w = world();
		admitBunInstall(EXTRACT, TARGET, ports(w));
		w.calls.length = 0;
		admitBunInstall(EXTRACT, TARGET, ports(w));
		expect(w.calls).toEqual(['systemctl try-restart fapolicyd']);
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

	test('fapolicyd that does not restart: FAILED, naming the file and where to read why', () => {
		const w = world();
		w.restart = { code: 1, stdout: '', stderr: '' };
		expect(() => admitBunInstall(EXTRACT, TARGET, ports(w))).toThrow(BunInstallFailed);
		expect(() => admitBunInstall(EXTRACT, TARGET, ports(w))).toThrow(/systemctl status fapolicyd/);
	});
});
