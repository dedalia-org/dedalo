/**
 * RCY-186 / RCY-202 — host_backup_verify reads the SERVICE USER's LAST_OK as untrusted.
 *
 * The backup unit runs as the instance's service user and writes its verdict dir
 * (`<backup_dir>/state`); the ROOT installer's host_backup_verify then reads LAST_OK
 * there. A compromised service account can plant a FIFO (a plain read blocks root
 * forever), a link to /dev/zero (a plain read never ends) or an oversized file. The
 * step reads it through HostFs.readUntrustedText (no link, no FIFO, ≤ 64 KiB), so each
 * of those is judged "no LAST_OK" — the verdict is RED and it comes back in bounded
 * time, never a hang and never a pass.
 *
 * Driven by OUTCOME: the step's own verify() runs in a CHILD process (a hang on the
 * unbounded read must not freeze this test runner), against a scratch root through the
 * real HostFs and a recording runner answering the two systemctl probes. The child is
 * killed with its group at 20 s; a killed child is a red leg. CONTROL: a well-formed
 * LAST_OK listing every store passes — the read is real.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	HOST_VARIANTS,
	type HostVariant,
	productionPlanCtx,
} from '../helpers/install_host_scratch.ts';

const DIR = mkdtempSync(join(tmpdir(), 'zz-backup-verify-bounded-'));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const REPO = resolve(import.meta.dir, '../..');

/** The production plan context the child's step runs with (data only: paths, row, answers). */
const PLAN_FILE = join(DIR, 'plan_ctx.json');
writeFileSync(PLAN_FILE, JSON.stringify(productionPlanCtx(HOST_VARIANTS[0] as HostVariant)));

type Planted = 'regular' | 'fifo' | 'link-dev-zero' | 'oversized';

/**
 * The child: one scratch root, LAST_OK planted as `kind`, host_backup_verify.verify()
 * run; prints `{ ok, detail }` as its last line.
 */
function childScript(root: string, kind: Planted): string {
	const at = (rel: string) => JSON.stringify(join(REPO, rel));
	return `
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostFs } from ${at('src/core/install/host/fs.ts')};
import { recordingRunner } from ${at('src/core/install/host/runner.ts')};
import { host_backup_verify } from ${at('src/core/install/host/production/backup_verify.ts')};
import { backupStores, expectedStores } from ${at('src/core/install/host/systemd/render.ts')};

const root = ${JSON.stringify(root)};
// the plan context, built by the parent (its helper needs the test runner): plain data
const plan = JSON.parse(await Bun.file(${JSON.stringify(PLAN_FILE)}).text());
const state = join(root, plan.paths.backupStateDir);
mkdirSync(state, { recursive: true });
const stores = backupStores(plan.paths, plan.row);
const lastOk = join(state, 'LAST_OK');
const body = stores.map((line) => '  ' + line.store + ': exit 0').join('\\n') + '\\n';
const kind = ${JSON.stringify(kind)};
if (kind === 'regular') writeFileSync(lastOk, body);
else if (kind === 'fifo') Bun.spawnSync(['mkfifo', lastOk]);
else if (kind === 'link-dev-zero') symlinkSync('/dev/zero', lastOk);
else writeFileSync(lastOk, body + ' '.repeat(70_000) + '\\n');
const runner = recordingRunner({
	responses: () => [
		{ match: '', stdout: 'DEDALO_BACKUP_EXPECTED_STORES=' + expectedStores(stores) + '\\n' },
	],
});
const ctx = { ...plan, fs: hostFs(root), runner, secrets: {}, say() {}, warn() {}, now: () => Date.now() };
const verdict = await host_backup_verify.verify(ctx);
console.log(JSON.stringify({ ok: verdict.ok, detail: verdict.detail }));
`;
}

interface Run {
	verdict: { ok: boolean; detail: string } | null;
	ms: number;
	/** The child's stderr tail (why there is no verdict). */
	err: string;
}

/** One planted kind in its own scratch root and child process, bounded at 20 s (then red). */
function runPlanted(kind: Planted): Run {
	const root = join(DIR, kind);
	mkdirSync(root, { recursive: true });
	const script = join(DIR, `${kind}.ts`);
	writeFileSync(script, childScript(root, kind));
	const started = performance.now();
	const child = Bun.spawnSync([process.execPath, script], {
		cwd: REPO,
		env: { ...Bun.env, DEDALO_TEST_DB_DISABLE: 'true' },
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 20_000,
		killSignal: 'SIGKILL',
		detached: true,
	});
	const ms = performance.now() - started;
	try {
		process.kill(-child.pid, 'SIGKILL');
	} catch {
		// ESRCH: the group is empty (the bounded case)
	}
	const last = child.stdout.toString().trim().split('\n').at(-1) ?? '';
	let verdict: Run['verdict'] = null;
	try {
		verdict = JSON.parse(last) as Run['verdict'];
	} catch {
		verdict = null; // killed, or crashed: no verdict line
	}
	return { verdict, ms, err: child.stderr.toString().slice(-2000) };
}

/** Bounded = far under the 20 s kill, above a loaded tier's process start-up. */
const BOUND_MS = 15_000;

describe('host_backup_verify: a hostile LAST_OK is no verdict, in bounded time (RCY-186/202)', () => {
	test('CONTROL: a well-formed LAST_OK listing every store at exit 0 passes', () => {
		const run = runPlanted('regular');
		expect(run.verdict?.ok, run.err).toBe(true);
	}, 30_000);

	for (const kind of ['fifo', 'link-dev-zero', 'oversized'] as const) {
		test(`${kind}: red ("no LAST_OK written by this run"), never a hang, never a pass`, () => {
			const run = runPlanted(kind);
			expect(
				run.verdict,
				`${kind}: no verdict within the bound (hung or crashed) ${run.err}`,
			).not.toBeNull();
			expect(run.verdict?.ok).toBe(false);
			expect(run.verdict?.detail).toContain('no LAST_OK written by this run');
			expect(run.ms).toBeLessThan(BOUND_MS);
		}, 30_000);
	}
});
