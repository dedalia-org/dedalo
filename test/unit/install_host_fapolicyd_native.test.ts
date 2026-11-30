/**
 * host_runtime UNDER FAPOLICYD (C6 campaign 2026-11-30, S4: RHEL 10.2, fapolicyd running). Measured:
 * the work system's production install died at the first Bun the service user ran (`Operation not
 * permitted`, then EPERM copying every package). Held on the real plan of every production variant:
 *
 *   - with the fapolicyd package installed, ONE rule file is written BEFORE the first command the
 *     instance's Bun runs, and fapolicyd is reloaded right after it;
 *   - the file lets that Bun run and open the release, its node_modules, its package cache and the
 *     published client — and names directories only (no trust entry, no `perm=any`, no `all : all`);
 *   - without fapolicyd the plan carries none of it;
 *   - an operator's file of that name refuses the step and is kept; --abort removes ours;
 *   - the execute rule is written only when /opt/dedalo/bun and every directory above it is root's
 *     alone ON THE HOST (review 2c8d3d9bb9 F2): otherwise the step is refused before any write.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fapolicydRulesCover } from '../../publication/host_agent/src/provision/fapolicyd_rules.ts';
import type { HostCommand, HostCtx } from '../../src/core/install/host/contract.ts';
import {
	assertFapolicydFileOurs,
	assertRuntimeRootOnly,
	fapolicydRulesFile,
	fapolicydRulesText,
	RUNTIME_ROOT,
	undoFapolicyd,
} from '../../src/core/install/host/production/fapolicyd.ts';
import { host_runtime } from '../../src/core/install/host/production/runtime.ts';
import { emptyHostCreated } from '../../src/core/install/host/state_types.ts';
import { HOST_VARIANTS, productionPlanCtx } from '../helpers/install_host_scratch.ts';

function withFapolicyd(variant: (typeof HOST_VARIANTS)[number]) {
	const ctx = productionPlanCtx(variant);
	return { ...ctx, facts: { ...ctx.facts, packages: [...ctx.facts.packages, 'fapolicyd'] } };
}

const runsBun = (command: HostCommand, bun: string) =>
	command.kind === 'exec' && command.argv[0] === bun;

describe('host_runtime writes the fapolicyd rules before the first Bun the instance runs', () => {
	for (const variant of HOST_VARIANTS) {
		test(`${variant.os} ${variant.web} ${variant.tls}`, () => {
			const ctx = withFapolicyd(variant);
			const commands = host_runtime.commands(ctx);
			const write = commands.findIndex(
				(command) => command.kind === 'write' && command.path === fapolicydRulesFile(ctx),
			);
			const firstBun = commands.findIndex((command) => runsBun(command, ctx.paths.bun));
			expect(write).toBeGreaterThan(-1);
			expect(firstBun).toBeGreaterThan(write);
			const reload = commands[write + 1];
			expect(reload?.kind === 'exec' && reload.argv).toEqual(['/usr/sbin/fagenrules', '--load']);
			const text = (commands[write] as Extract<HostCommand, { kind: 'write' }>).content;
			for (const path of [
				`${ctx.paths.tree}/scripts/install.ts`,
				`${ctx.paths.tree}/node_modules/zod/index.js`,
				`${ctx.paths.tree}/.bun-install-cache/zod@4/index.js`,
				`${ctx.paths.clientPublish}/common/js/app.js`,
			]) {
				expect(fapolicydRulesCover([text], ctx.paths.bun, path), path).toBe(true);
			}
			expect(fapolicydRulesCover([text], ctx.paths.bun, '/etc/shadow')).toBe(false);
			const rules = text.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
			expect(rules.join('\n')).not.toMatch(/trust=|perm=any|: all$/m);

			// No fapolicyd: none of it.
			const plain = host_runtime.commands(productionPlanCtx(variant));
			expect(
				plain.some(
					(command) => command.kind === 'write' && command.path.startsWith('/etc/fapolicyd/'),
				),
			).toBe(false);
			expect(
				plain.some((command) => command.kind === 'exec' && command.argv[0]?.endsWith('fagenrules')),
			).toBe(false);
		});
	}
});

describe('only our file is replaced, and --abort removes it', () => {
	function fakeCtx(
		files: Map<string, string>,
		created = emptyHostCreated(),
	): { ctx: HostCtx; ran: string[][] } {
		const ran: string[][] = [];
		const base = withFapolicyd(
			HOST_VARIANTS.find((variant) => variant.os === 'el10') ?? (HOST_VARIANTS[0] as never),
		);
		const ctx = {
			...base,
			created,
			fs: {
				exists: (path: string) => files.has(path),
				readText: (path: string) => files.get(path) ?? null,
				remove: (path: string) => void files.delete(path),
			},
			runner: {
				run: async (argv: string[]) => {
					ran.push(argv);
					return { code: 0, stdout: '', stderr: '' };
				},
			},
		} as unknown as HostCtx;
		return { ctx, ran };
	}

	test("an operator's file of that name refuses the step", () => {
		const files = new Map<string, string>();
		const { ctx } = fakeCtx(files);
		expect(() => assertFapolicydFileOurs(ctx)).not.toThrow();
		files.set(fapolicydRulesFile(ctx), fapolicydRulesText(ctx));
		expect(() => assertFapolicydFileOurs(ctx)).not.toThrow();
		files.set(fapolicydRulesFile(ctx), 'allow perm=any all : all\n');
		expect(() => assertFapolicydFileOurs(ctx)).toThrow(/is not Dedalo's/);
	});

	test('--abort removes the file this install wrote', async () => {
		const files = new Map<string, string>();
		const created = emptyHostCreated();
		const { ctx } = fakeCtx(files, created);
		host_runtime.intent?.(ctx);
		expect(created.fapolicyd_rules).toBe(fapolicydRulesFile(ctx));
		files.set(fapolicydRulesFile(ctx), fapolicydRulesText(ctx));
		await undoFapolicyd(ctx).catch(() => undefined);
		expect(files.has(fapolicydRulesFile(ctx))).toBe(false);
	});
});

describe("the execute rule is written only for a runtime root that is root's alone on the host (review 2c8d3d9bb9 F2)", () => {
	type Row = { owner?: string; mode?: number; link?: boolean; file?: boolean } | null;
	function ctxWith(rows: Record<string, Row>, fapolicyd = true): HostCtx {
		const variant = HOST_VARIANTS.find((row) => row.os === 'el10') ?? (HOST_VARIANTS[0] as never);
		const base = fapolicyd ? withFapolicyd(variant) : productionPlanCtx(variant);
		return {
			...base,
			fs: {
				stat: (path: string) => {
					const row = path in rows ? rows[path] : {};
					if (row === null || row === undefined) return null;
					return {
						mode: row.mode ?? 0o755,
						owner: row.owner ?? 'root',
						group: 'root',
						isDirectory: row.link !== true && row.file !== true,
						isFile: row.file === true,
						isSymlink: row.link === true,
						mtimeMs: 0,
					};
				},
			},
		} as unknown as HostCtx;
	}

	test("root's alone all the way up (and levels the step will create): written", () => {
		expect(RUNTIME_ROOT).toBe('/opt/dedalo/bun');
		expect(() => assertRuntimeRootOnly(ctxWith({}))).not.toThrow();
		expect(() =>
			assertRuntimeRootOnly(ctxWith({ '/opt/dedalo': null, '/opt/dedalo/bun': null })),
		).not.toThrow();
	});

	test('another owner, group/other-writable, or a symbolic link at any level: refused, naming the level', () => {
		const cases: [Record<string, Row>, RegExp][] = [
			[{ '/opt/dedalo': { owner: 'dedalo' } }, /\/opt\/dedalo is not root's \(another owner\)/],
			[
				{ '/opt/dedalo/bun': { mode: 0o775 } },
				/\/opt\/dedalo\/bun is writable by group or others \(0775\)/,
			],
			[{ '/opt': { mode: 0o777 } }, /\/opt is writable by group or others/],
			[{ '/opt': { link: true } }, /\/opt is a symbolic link/],
			[{ '/': { owner: 'admin' } }, /\/ is not root's/],
		];
		for (const [rows, reason] of cases) {
			expect(() => assertRuntimeRootOnly(ctxWith(rows))).toThrow(reason);
			expect(() => assertRuntimeRootOnly(ctxWith(rows))).toThrow(/no rule is written/);
			// No fapolicyd on the host: no rule, nothing to refuse.
			expect(() => assertRuntimeRootOnly(ctxWith(rows, false))).not.toThrow();
		}
	});

	test('the step asks before it writes: the judgement precedes every command of the step after the download', () => {
		const source = readFileSync(
			join(import.meta.dir, '../../src/core/install/host/production/runtime.ts'),
			'utf8',
		);
		const body = source.slice(source.indexOf('async function runRuntime('));
		const judged = body.indexOf('assertRuntimeRootOnly(ctx);');
		expect(judged).toBeGreaterThan(-1);
		expect(judged).toBeLessThan(body.indexOf('executeCommands(afterFetch(ctx), ctx)'));
	});
});
