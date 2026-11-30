/**
 * The Dédalo fapolicyd rule file (C6 campaign 2026-11-30, S4): directories, never trust entries; a
 * name only fapolicyd's ordering puts before its denials; only our files are replaced; the commands
 * init prints write exactly the rendered file, refuse an operator's file, and load it.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	FAPOLICYD_RULES_DIR,
	fapolicydRuleLines,
	fapolicydRulesCommands,
	fapolicydRulesCover,
	fapolicydRulesPath,
	isOurFapolicydRules,
	renderFapolicydRules,
} from '../src/provision/fapolicyd_rules';

const RULES = {
	name: 'instance-demo',
	writer: 'the test',
	runtimes: ['/opt/dedalo/bun'],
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

	test("its name sorts after fapolicyd's ELF guards and before every denial of the sample rules", () => {
		const path = fapolicydRulesPath('installer');
		expect(path).toBe(`${FAPOLICYD_RULES_DIR}/42-dedalo-installer.rules`);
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
		const sorted = [...sample, '42-dedalo-installer.rules'].sort((a, b) =>
			a.localeCompare(b, 'en', { numeric: true }),
		);
		const at = sorted.indexOf('42-dedalo-installer.rules');
		expect(sorted[at - 1]).toBe('41-shared-obj.rules');
		expect(sorted[at + 1]).toBe('42-trusted-elf.rules');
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
	const file = (rulesDir: string) => join(rulesDir, `42-dedalo-${RULES.name}.rules`);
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
