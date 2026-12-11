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
 *     alone ON THE HOST (review 2c8d3d9bb9 F2): otherwise the step is refused before any write —
 *     measured on the REAL step (the executor over a scratch host whose /opt/dedalo is spoiled
 *     after host_identity): it fails, no rule file lands, fagenrules never runs (RCY-412).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
import type { CommandRunner, RecordedResponse } from '../../src/core/install/host/runner.ts';
import { emptyHostCreated } from '../../src/core/install/host/state_types.ts';
import {
	freshRequest,
	HOST_VARIANTS,
	hostFiles,
	hostResponses,
	loggedCommands,
	plantOwned,
	productionPlan,
	productionPlanCtx,
	runHost,
	SCRATCH_DIR,
	type ScratchHost,
	scratchFilePaths,
	sourceFiles,
} from '../helpers/install_host_scratch.ts';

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
});

// ── the REAL step on a scratch host (RCY-412) ────────────────────────────────
//
// The legs above judge assertRuntimeRootOnly alone; these run host_runtime ITSELF, through the
// executor and the recording runner, so what is measured is what the step DID: on a host whose
// /opt/dedalo stopped being root's alone between host_identity and host_runtime (a resume after
// someone chowned or chmodded it), the step fails with the refusal and neither the rule file nor
// fagenrules ever reaches the host. A judgement commented out, branch-guarded or moved after the
// write turns these red; the control proves the same probe sees the write when the host is sound.

const scratchBase = mkdtempSync(join(tmpdir(), 'dedalo_install_host_fapolicyd_'));
afterAll(() => rmSync(scratchBase, { recursive: true, force: true }));

const EL10_NGINX_LE =
	HOST_VARIANTS.find(
		(variant) => variant.os === 'el10' && variant.web === 'nginx' && variant.tls === 'letsencrypt',
	) ?? (HOST_VARIANTS[0] as never);

/** Write `files` under `base` (a path ending in `/` is a directory) — this gate writes, the helper answers bytes. */
function plant(base: string, files: ReadonlyMap<string, string>): void {
	for (const [path, content] of files) {
		const real = join(base, path);
		if (path.endsWith('/')) {
			mkdirSync(real, { recursive: true });
			continue;
		}
		mkdirSync(dirname(real), { recursive: true });
		writeFileSync(real, content);
	}
}

/** rpm answers fapolicyd as installed, before and after the package transaction (the preflight's fact). */
function withFapolicydPackage(response: RecordedResponse): RecordedResponse {
	if (response.match !== '/usr/bin/rpm -qa') return response;
	return { ...response, stdout: `${response.stdout ?? ''}\nfapolicyd\n` };
}

let hostCounter = 0;

/** A planted EL 10 scratch host with the fapolicyd package installed. */
function fapolicydHost(): ScratchHost {
	hostCounter += 1;
	const base = join(scratchBase, `h${hostCounter}`);
	const root = join(base, 'root');
	const source = join(base, 'source');
	plant(root, hostFiles(EL10_NGINX_LE));
	plant(source, sourceFiles());
	mkdirSync(join(root, SCRATCH_DIR), { recursive: true });
	writeFileSync(
		join(root, SCRATCH_DIR, 'responses.json'),
		JSON.stringify(hostResponses(EL10_NGINX_LE).map(withFapolicydPackage)),
	);
	return { root, source };
}

/** host_runtime's first runner call: the cached-zip probe of its download (nothing written yet). */
const RUNTIME_FIRST_PROBE = '/usr/bin/test -s /var/lib/dedalo-install/bun/';

/**
 * A fresh run on `host` where `spoil` changes the host the moment host_runtime starts (after
 * host_identity made /opt/dedalo root's 0755). Answers the outcome, how often the host was
 * spoiled, every logged command and every file under /etc/fapolicyd/.
 */
async function runSpoiled(host: ScratchHost, spoil: ((root: string) => void) | null) {
	let spoiled = 0;
	const wrapRunner = (inner: CommandRunner): CommandRunner => ({
		run: async (request) => {
			if (spoil !== null && request.argv.join(' ').startsWith(RUNTIME_FIRST_PROBE)) {
				spoil(host.root);
				spoiled += 1;
			}
			return inner.run(request);
		},
	});
	const { planFile } = productionPlan(EL10_NGINX_LE);
	const { outcome } = await runHost(host, freshRequest(planFile), { wrapRunner });
	const rulesDir = join(host.root, '/etc/fapolicyd');
	return {
		outcome,
		spoiled,
		log: loggedCommands(host.root),
		ruleFiles: existsSync(rulesDir) ? scratchFilePaths(rulesDir) : [],
	};
}

describe('host_runtime itself refuses an unsafe runtime root before it writes (RCY-412)', () => {
	test('control — a sound host: the same run writes the rule file and reloads fapolicyd', async () => {
		const run = await runSpoiled(fapolicydHost(), null);
		const ctx = withFapolicyd(EL10_NGINX_LE);
		expect(run.outcome.result, run.outcome.message ?? '').toBe('complete');
		expect(run.ruleFiles).toHaveLength(1);
		expect(run.ruleFiles[0]?.endsWith(fapolicydRulesFile(ctx))).toBe(true);
		expect(run.log.some((line) => line.startsWith('/usr/sbin/fagenrules --load'))).toBe(true);
	});

	const unsafe: [string, (root: string) => void, RegExp][] = [
		[
			'/opt/dedalo owned by another account',
			(root) => plantOwned(root, '/opt/dedalo', { owner: 'dedalo', group: 'dedalo', mode: 0o755 }),
			/\/opt\/dedalo is not root's \(another owner\)/,
		],
		[
			'/opt/dedalo group-writable (0775)',
			(root) => plantOwned(root, '/opt/dedalo', { owner: 'root', group: 'root', mode: 0o775 }),
			/\/opt\/dedalo is writable by group or others \(0775\)/,
		],
	];
	for (const [name, spoil, reason] of unsafe) {
		test(`${name}: the step fails with the refusal; no rule file, no fagenrules`, async () => {
			const run = await runSpoiled(fapolicydHost(), spoil);
			// The host really changed under the step (a run that never reached it proves nothing).
			expect(run.spoiled).toBeGreaterThan(0);
			expect(run.outcome.failedStep).toBe('host_runtime');
			expect(run.outcome.message ?? '').toMatch(/no rule is written/);
			expect(run.outcome.message ?? '').toMatch(reason);
			expect(run.ruleFiles).toEqual([]);
			expect(run.log.filter((line) => line.includes('fagenrules'))).toEqual([]);
		});
	}
});
