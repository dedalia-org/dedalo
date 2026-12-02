/**
 * The Dédalo fapolicyd rule file (C6 campaign 2026-11-30, S4): directories, never trust entries; a
 * name only fapolicyd's ordering puts before its denials; only our files are replaced; the commands
 * init prints write exactly the rendered file, refuse an operator's file, and load it. An execute
 * rule is rendered only for a runtime directory judged root's alone, all the way up (review
 * 2c8d3d9bb9 F2): the renderer takes no bare path.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installerFapolicydRules } from '../src/provision/fapolicyd_instance';
import {
	FAPOLICYD_RULES_DIR,
	fapolicydRuleLines,
	fapolicydRulesCommands,
	fapolicydRulesCover,
	fapolicydRulesPath,
	isOurFapolicydRules,
	judgeClosedRuntimeDir,
	judgeRuntimeDir,
	RECOMMENDED_RUNTIME_ROOT,
	type RootOnlyRuntime,
	type RuntimeLstat,
	type RuntimePathFact,
	renderFapolicydRules,
	runtimeRefusedAdvice,
} from '../src/provision/fapolicyd_rules';

const ROOT_DIR: RuntimePathFact = { type: 'dir', uid: 0, mode: 0o755 };
/** A host where every directory is root's, 0755 — but for the rows given. */
const hostWith =
	(rows: Record<string, RuntimePathFact | null> = {}): RuntimeLstat =>
	(path) =>
		path in rows ? (rows[path] as RuntimePathFact | null) : ROOT_DIR;
function rootOnly(dir: string): RootOnlyRuntime {
	const verdict = judgeRuntimeDir(dir, hostWith());
	if (!verdict.ok) throw new Error(verdict.reason);
	return verdict.runtime;
}

const RULES = {
	name: 'instance-demo',
	writer: 'the test',
	runtimes: [rootOnly('/opt/dedalo/bun')],
	trees: ['/opt/dedalo/demo', '/srv/dedalo/demo'],
};
const scratch = mkdtempSync(join(tmpdir(), 'dedalo_fapolicyd_rules_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('the rule file', () => {
	test('execute for each runtime directory, open from each runtime to each tree — nothing else', () => {
		expect(fapolicydRuleLines(RULES)).toEqual([
			'allow perm=execute all : dir=/opt/dedalo/bun/',
			'allow perm=open dir=/opt/dedalo/bun/ : dir=/opt/dedalo/demo/',
			'allow perm=open dir=/opt/dedalo/bun/ : dir=/srv/dedalo/demo/',
		]);
		const text = renderFapolicydRules(RULES);
		const rules = text.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
		expect(rules).toEqual(fapolicydRuleLines(RULES));
		expect(rules.join('\n')).not.toMatch(/trust=|perm=any|: all$/m);
		expect(/^[\x20-\x7e\n]*$/.test(text)).toBe(true);
		expect(text.endsWith('\n')).toBe(true);
	});

	test("its name sorts after fapolicyd's bad-ELF guard and before every denial of the sample rules — 41-shared-obj included (C7 S4)", () => {
		const path = fapolicydRulesPath('installer');
		expect(path).toBe(`${FAPOLICYD_RULES_DIR}/40-dedalo-installer.rules`);
		// RHEL 10.2 fapolicyd 2.0.1's rules.d (fagenrules sorts with `sort -V`; these never tie).
		const sample = [
			'10-languages.rules',
			'20-dracut.rules',
			'21-updaters.rules',
			'30-patterns.rules',
			'40-bad-elf.rules',
			'41-shared-obj.rules',
			'42-trusted-elf.rules',
			'43-known-elf.rules',
			'70-trusted-lang.rules',
			'72-shell.rules',
			'90-deny-execute.rules',
			'91-deny-lang.rules',
			'95-allow-open.rules',
		];
		const sorted = [...sample, '40-dedalo-installer.rules'].sort((a, b) =>
			a.localeCompare(b, 'en', { numeric: true }),
		);
		const at = sorted.indexOf('40-dedalo-installer.rules');
		// 41-shared-obj denies EVERY subject an untrusted shared library and the first match decides:
		// a file read after it could not admit the bootstrap's one native package (measured, EPERM).
		expect(sorted[at - 1]).toBe('40-bad-elf.rules');
		expect(sorted[at + 1]).toBe('41-shared-obj.rules');
		// fagenrules' own order (`ls -1v` / `sort -V`) agrees with the comparison above.
		const versionSorted = spawnSync('sort', ['-V'], {
			input: `${[...sample, '40-dedalo-installer.rules'].join('\n')}\n`,
			encoding: 'utf8',
		});
		expect(versionSorted.status).toBe(0);
		expect(versionSorted.stdout.trim().split('\n')).toEqual(sorted);
	});

	test('a name or directory a rule cannot carry is refused', () => {
		expect(() => fapolicydRulesPath('../x')).toThrow();
		for (const bad of ['relative', '/with space', '/a/../b', '/a/./b', '/trail/', '/q"uote', '']) {
			expect(() => fapolicydRuleLines({ ...RULES, trees: [bad] }), bad).toThrow();
		}
		expect(() => fapolicydRuleLines({ ...RULES, trees: [] })).toThrow();
		expect(fapolicydRuleLines({ ...RULES, trees: ['/home/op/.bun/install/cache'] })[1]).toContain(
			'/.bun/install/cache/',
		);
	});
});

describe("an execute rule only for a runtime directory that is root's alone (review 2c8d3d9bb9 F2)", () => {
	const BUN_DIR = '/home/dedalo/.bun/bin';

	test('root-owned, not group/other-writable, no symbolic link — the directory AND every one above it', () => {
		expect(judgeRuntimeDir('/opt/dedalo/bun', hostWith()).ok).toBe(true);
		const refusals: [string, Record<string, RuntimePathFact | null>, RegExp][] = [
			[
				"the account's own .bun",
				{ '/home/dedalo': { type: 'dir', uid: 1001, mode: 0o750 } },
				/\/home\/dedalo is not root's \(uid 1001\)/,
			],
			[
				'the directory itself user-owned',
				{ [BUN_DIR]: { type: 'dir', uid: 1001, mode: 0o755 } },
				/\.bun\/bin is not root's/,
			],
			[
				'group-writable',
				{ [BUN_DIR]: { type: 'dir', uid: 0, mode: 0o775 } },
				/writable by group or others \(0775\)/,
			],
			[
				'other-writable ancestor (sticky too)',
				{ '/home': { type: 'dir', uid: 0, mode: 0o1777 } },
				/\/home is writable by group or others \(01777\)/,
			],
			[
				'a symbolic link above',
				{ '/home/dedalo/.bun': { type: 'symlink', uid: 0, mode: 0o777 } },
				/\/home\/dedalo\/\.bun is a symbolic link/,
			],
			[
				'the root directory itself',
				{ '/': { type: 'dir', uid: 0, mode: 0o777 } },
				/^\/ is writable/,
			],
			[
				'a file in the way',
				{ '/home/dedalo/.bun': { type: 'file', uid: 0, mode: 0o644 } },
				/is not a directory/,
			],
			['a level that cannot be read', { [BUN_DIR]: null }, /could not be read/],
		];
		for (const [label, rows, reason] of refusals) {
			const verdict = judgeRuntimeDir(BUN_DIR, hostWith(rows));
			expect(verdict.ok, label).toBe(false);
			expect(verdict.ok ? '' : verdict.reason, label).toMatch(reason);
		}
		expect(judgeRuntimeDir('/with space/bin', hostWith()).ok).toBe(false);
		expect(judgeRuntimeDir('/a/../b', hostWith()).ok).toBe(false);
	});

	test("root_creates: a missing level is the root writer's to create; one that exists is still judged", () => {
		const absent = { '/opt/dedalo': null, '/opt/dedalo/bun': null };
		expect(judgeRuntimeDir('/opt/dedalo/bun', hostWith(absent)).ok).toBe(false);
		expect(
			judgeRuntimeDir('/opt/dedalo/bun', hostWith(absent), { absent: 'root_creates' }).ok,
		).toBe(true);
		const loose = { ...absent, '/opt': { type: 'dir', uid: 0, mode: 0o777 } };
		expect(judgeRuntimeDir('/opt/dedalo/bun', hostWith(loose), { absent: 'root_creates' }).ok).toBe(
			false,
		);
	});

	test('the renderer refuses a runtime it did not judge: a bare path, a look-alike object, a cast', () => {
		const forged = [
			'/home/dedalo/.bun/bin',
			{ dir: '/home/dedalo/.bun/bin' },
			Object.freeze({ dir: '/opt/dedalo/bun' }),
			{ ...rootOnly('/opt/dedalo/bun') },
		] as unknown as RootOnlyRuntime[];
		for (const runtime of forged) {
			const rules = { ...RULES, runtimes: [runtime] };
			expect(() => fapolicydRuleLines(rules)).toThrow(/was not judged root's alone/);
			expect(() => renderFapolicydRules(rules)).toThrow(/was not judged root's alone/);
			expect(() => fapolicydRulesCommands(rules)).toThrow(/was not judged root's alone/);
		}
		// One unjudged runtime among judged ones refuses the whole file.
		expect(() =>
			fapolicydRuleLines({ ...RULES, runtimes: [...RULES.runtimes, forged[1] as RootOnlyRuntime] }),
		).toThrow();
	});

	test("a user-writable directory ON DISK is refused, and the advice names root's layout — never a rule", () => {
		// The real thing: a scratch directory this account owns, read with lstat.
		const real: RuntimeLstat = (path) => {
			try {
				const stats = lstatSync(path);
				return {
					type: stats.isSymbolicLink() ? 'symlink' : stats.isDirectory() ? 'dir' : 'file',
					uid: stats.uid,
					mode: stats.mode & 0o7777,
				};
			} catch {
				return null;
			}
		};
		const verdict = judgeRuntimeDir(realpathSync(scratch), real);
		if (process.getuid?.() !== 0) expect(verdict.ok).toBe(false);
		const advice = runtimeRefusedAdvice(
			'/home/dedalo/.bun/bin/bun',
			"/home/dedalo is not root's (uid 1001)",
		);
		expect(advice).toContain(`${RECOMMENDED_RUNTIME_ROOT}/<version>/`);
		expect(advice).toContain('no rule is printed');
		expect(advice).not.toMatch(/allow perm=/);
	});
});

describe('reading rule files back', () => {
	test('ours by the first line only', () => {
		expect(isOurFapolicydRules(renderFapolicydRules(RULES), RULES.name)).toBe(true);
		expect(isOurFapolicydRules(renderFapolicydRules(RULES), 'other')).toBe(false);
		expect(
			isOurFapolicydRules(`allow perm=any all : all\n${renderFapolicydRules(RULES)}`, RULES.name),
		).toBe(false);
	});

	test('cover: the runtime may run AND open the path, through one runtime directory, in our files only', () => {
		const ours = renderFapolicydRules(RULES);
		expect(
			fapolicydRulesCover(
				[ours],
				'/opt/dedalo/bun/1.4.5/bun',
				'/opt/dedalo/demo/dedalo/scripts/x.ts',
			),
		).toBe(true);
		expect(fapolicydRulesCover([ours], '/opt/dedalo/bun/1.4.5/bun', '/srv/dedalo/demo')).toBe(true);
		expect(fapolicydRulesCover([ours], '/opt/dedalo/bun/1.4.5/bun', '/opt/dedalo/demo2/x')).toBe(
			false,
		);
		expect(fapolicydRulesCover([ours], '/usr/local/bin/bun', '/opt/dedalo/demo/x')).toBe(false);
		expect(
			fapolicydRulesCover(
				[ours.split('\n').slice(1).join('\n')],
				'/opt/dedalo/bun/1.4.5/bun',
				'/opt/dedalo/demo/x',
			),
		).toBe(false);
		const noExecute = ours.replace(/^allow perm=execute.*\n/m, '');
		expect(
			fapolicydRulesCover([noExecute], '/opt/dedalo/bun/1.4.5/bun', '/opt/dedalo/demo/x'),
		).toBe(false);
	});
});

describe('the commands init prints', () => {
	/** The write command, run by sh against a scratch rules directory. */
	function write(rulesDir: string): { code: number; stderr: string; stdout: string } {
		const [command] = fapolicydRulesCommands(RULES);
		const child = Bun.spawnSync(
			['sh', '-c', (command as string).replaceAll(FAPOLICYD_RULES_DIR, rulesDir)],
			{ stdout: 'pipe', stderr: 'pipe' },
		);
		return {
			code: child.exitCode ?? -1,
			stdout: child.stdout.toString(),
			stderr: child.stderr.toString(),
		};
	}
	const file = (rulesDir: string) => join(rulesDir, `40-dedalo-${RULES.name}.rules`);
	const expected = (rulesDir: string) =>
		renderFapolicydRules(RULES).replaceAll(FAPOLICYD_RULES_DIR, rulesDir);

	test('write exactly the rendered file (new, and over ours), then load it', () => {
		const rulesDir = mkdtempSync(join(scratch, 'rules_'));
		expect(write(rulesDir).code).toBe(0);
		expect(readFileSync(file(rulesDir), 'utf8')).toBe(expected(rulesDir));
		writeFileSync(file(rulesDir), `${expected(rulesDir)}# stale\n`);
		expect(write(rulesDir).code).toBe(0);
		expect(readFileSync(file(rulesDir), 'utf8')).toBe(expected(rulesDir));
		expect(fapolicydRulesCommands(RULES)[1]).toBe('fagenrules --load');
	});

	test("refuse an operator's file of that name, and leave it", () => {
		const rulesDir = mkdtempSync(join(scratch, 'rules_'));
		writeFileSync(file(rulesDir), 'allow perm=any all : all\n');
		const run = write(rulesDir);
		expect(run.code).not.toBe(0);
		expect(run.stdout).toContain("is not Dedalo's");
		expect(readFileSync(file(rulesDir), 'utf8')).toBe('allow perm=any all : all\n');
	});
});

/** C7 campaign 2026-11-30, S4 F6: the guided install's own staged Bun, by rule (no hand-run trust entry). */
describe("the installer's own runtime: every file, for a directory closed to every account but root", () => {
	const STAGE_BUN = '/var/lib/dedalo_publication_host_init/museum_org/stage/bun';
	const closedHost = (mode: number) => (path: string) =>
		({ type: 'dir', uid: 0, mode: path === STAGE_BUN ? mode : 0o755 }) as RuntimePathFact;
	const closed = (): RootOnlyRuntime => {
		const verdict = judgeClosedRuntimeDir(STAGE_BUN, closedHost(0o700));
		if (!verdict.ok) throw new Error(verdict.reason);
		return verdict.runtime;
	};

	test('the two lines: the directory may run, and open every file', () => {
		const rules = installerFapolicydRules('museum_org', closed());
		expect(rules.name).toBe('pubhost-init-museum_org');
		expect(fapolicydRuleLines(rules)).toEqual([
			`allow perm=execute all : dir=${STAGE_BUN}/`,
			`allow perm=open dir=${STAGE_BUN}/ : all`,
		]);
		const text = renderFapolicydRules(rules);
		expect(text.split('\n')[0]).toBe('# dedalo-fapolicyd-rules: pubhost-init-museum_org');
		expect(text).toContain('closed to every account');
		expect(text).not.toContain('open the named');
		expect(isOurFapolicydRules(text, 'pubhost-init-museum_org')).toBe(true);
	});

	test.each([0o750, 0o710, 0o701, 0o755, 0o704])(
		'a directory group or others can enter or read (0%o) is refused',
		(mode) => {
			const verdict = judgeClosedRuntimeDir(STAGE_BUN, closedHost(mode));
			expect(verdict.ok).toBe(false);
			if (!verdict.ok)
				expect(verdict.reason).toContain(
					`${STAGE_BUN} can be entered or read by group or others (0${mode.toString(8)})`,
				);
		},
	);

	test("a closed directory that is not root's all the way up is refused as any runtime is", () => {
		const verdict = judgeClosedRuntimeDir(STAGE_BUN, (path) => ({
			type: 'dir',
			uid: path === '/var/lib' ? 1000 : 0,
			mode: path === STAGE_BUN ? 0o700 : 0o755,
		}));
		expect(verdict).toEqual({ ok: false, reason: "/var/lib is not root's (uid 1000)" });
	});

	test("every-file is rendered only for a runtime judged CLOSED: root's alone is not enough", () => {
		expect(() =>
			fapolicydRuleLines({
				name: 'x',
				writer: 'w',
				runtimes: [rootOnly(STAGE_BUN)],
				trees: [],
				everyFile: true,
			}),
		).toThrow(/was not judged closed to every account but root/);
	});

	test('every-file names no tree and no file beside it, and at least one runtime', () => {
		const runtime = closed();
		expect(() =>
			fapolicydRuleLines({
				name: 'x',
				writer: 'w',
				runtimes: [runtime],
				trees: ['/srv/x'],
				everyFile: true,
			}),
		).toThrow(/no tree or file/);
		expect(() =>
			fapolicydRuleLines({
				name: 'x',
				writer: 'w',
				runtimes: [runtime],
				trees: [],
				openFiles: ['/etc/x'],
				everyFile: true,
			}),
		).toThrow(/no tree or file/);
		expect(() =>
			fapolicydRuleLines({ name: 'x', writer: 'w', runtimes: [], trees: [], everyFile: true }),
		).toThrow(/at least one runtime/);
	});

	test('a rule set without every-file never gains an ": all" object for a runtime, closed or not', () => {
		const lines = fapolicydRuleLines({
			name: 'x',
			writer: 'w',
			runtimes: [closed()],
			trees: ['/srv/x'],
		});
		expect(lines).toEqual([
			`allow perm=execute all : dir=${STAGE_BUN}/`,
			`allow perm=open dir=${STAGE_BUN}/ : dir=/srv/x/`,
		]);
	});
});
