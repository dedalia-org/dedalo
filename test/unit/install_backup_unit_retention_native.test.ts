/**
 * RCX-086 — THE INSTALLER'S OWN NIGHTLY UNIT PRUNES THE DUMP SERIES.
 *
 * db_backup_retention_native runs deploy/dedalo-db-backup.sh with its OWN argv, and
 * deploy_env_contract_tripwire leg G censuses deploy/** + compose — neither reads
 * the argv the installer RENDERS into every instance's `dedalo-backup@` unit
 * (src/core/install/host/systemd/render.ts backupStores). This gate takes the
 * matrix_db ExecStart line out of the EFFECTIVE rendered unit (template + the
 * instance's drop-in, as systemd merges them), for every supported OS row, and
 * RUNS it through the shipped script — only the machine-bound words swapped (the
 * script path, the settings file, the dump directory, the pg_dump/pg_restore binaries) — over a
 * planted series. Outcome measured: exit 0 and the oldest dumps pruned. A rendered
 * line without --keep exits 3 and prunes nothing: red.
 *
 * RCY-361: the same rendered argv over a series that also holds 14 dumps stamped
 * LATER than the run's clock (a clock that once ran ahead) — the failure the audit
 * described at exactly the shipped --keep 14: yesterday's genuine dump must survive.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { HostPlanCtx } from '../../src/core/install/host/contract.ts';
import { OS_ROWS } from '../../src/core/install/host/os_support.ts';
import { stampOf } from '../../src/core/install/host/production/common.ts';
import {
	instanceDropins,
	renderTemplate,
	type UnitTemplate,
} from '../../src/core/install/host/systemd/render.ts';
import { DEFAULT_BODY_CAPS } from '../../src/core/install/host/web/body_limits.ts';
import {
	mergedUnit,
	productionPlanCtx,
	REPO_ROOT,
	systemdWords,
} from '../helpers/install_host_scratch.ts';

const SCRIPT = resolve(REPO_ROOT, 'deploy/dedalo-db-backup.sh');
const ROOT = mkdtempSync(join(tmpdir(), 'dedalo-unit-retention-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const DB = 'scratch_museum';
const NOW = '2026-11-30_030000';

/** The effective unit of `template` for the instance of `ctx` (its drop-in, when it has one). */
function effective(ctx: HostPlanCtx, template: UnitTemplate): Map<string, string[]> {
	const dropins = instanceDropins(ctx.paths, ctx.row, ctx.answers, stampOf(ctx), DEFAULT_BODY_CAPS)
		.filter((dropin) =>
			dropin.path.includes(`/${template.replace('@', `@${ctx.paths.instance}`)}.d/`),
		)
		.map((dropin) => dropin.content);
	return mergedUnit(renderTemplate(template, ctx.row, ctx.source), dropins);
}

/** A fake toolchain: pg_dump writes a file, pg_restore accepts it, the clock is pinned. */
function toolchain(): { dump: string; restore: string; bin: string } {
	const bin = join(ROOT, 'bin');
	mkdirSync(bin, { recursive: true });
	const dump = join(bin, 'pg_dump');
	const restore = join(bin, 'pg_restore');
	const date = join(bin, 'date');
	writeFileSync(
		dump,
		'#!/bin/sh\nfor a in "$@"; do case "$a" in --file=*) f=${a#--file=};; esac; done\nprintf DUMP > "$f"\n',
	);
	writeFileSync(restore, '#!/bin/sh\nexit 0\n');
	writeFileSync(date, `#!/bin/sh\necho ${NOW}\n`);
	for (const file of [dump, restore, date]) chmodSync(file, 0o755);
	return { dump, restore, bin };
}

const series = (stamp: string) => `${stamp}.${DB}.postgresql_timer.custom.backup`;
/** 40 nightly dumps (Oct 22 → Nov 29): more than any sane --keep + monthly set. */
const PLANTED = Array.from({ length: 40 }, (_, i) => {
	const day = new Date(Date.UTC(2026, 10, 29 - i));
	return `${day.toISOString().slice(0, 10)}_020000`;
});

/** The matrix_db store's argv as the rendered unit carries it (after `run [--last] matrix_db`). */
function matrixDbArgv(execs: readonly string[]): string[] {
	for (const line of execs) {
		const words = systemdWords(line.replace(/^[-+]/, ''));
		const at = words.indexOf('matrix_db');
		if (at > 0 && words[at - 1] !== undefined && /run|--last/.test(words[at - 1] as string)) {
			return words.slice(at + 1);
		}
	}
	throw new Error('no matrix_db ExecStart line in the rendered dedalo-backup@ unit');
}

/** Swap the machine-bound words only: the script, --env-file (the database name), --dir, --pg-dump, --pg-restore. */
function localized(argv: readonly string[], dir: string, tools: ReturnType<typeof toolchain>) {
	const out = [...argv];
	expect(out[0]).toMatch(/\/dedalo-db-backup\.sh$/);
	out[0] = SCRIPT;
	const swap = (flag: string, value: string) => {
		const at = out.indexOf(flag);
		expect(at, flag).toBeGreaterThan(0);
		out[at + 1] = value;
	};
	const settings = join(ROOT, 'settings.env');
	writeFileSync(settings, `DB_NAME=${DB}\n`);
	swap('--env-file', settings);
	swap('--dir', dir);
	swap('--pg-dump', tools.dump);
	swap('--pg-restore', tools.restore);
	return out;
}

describe('the installer-rendered dedalo-backup@ unit prunes the dump series (RCX-086)', () => {
	for (const row of OS_ROWS) {
		test(`${row.id}: the rendered matrix_db argv, run through the shipped script, exits 0 and prunes`, () => {
			const ctx = productionPlanCtx({ os: row.id, web: 'nginx', tls: 'letsencrypt' });
			const execs = effective(ctx, 'dedalo-backup@.service').get('Service.ExecStart') ?? [];
			const dir = join(ROOT, row.id);
			mkdirSync(dir, { recursive: true });
			for (const stamp of PLANTED) writeFileSync(join(dir, series(stamp)), 'OLD');
			const tools = toolchain();
			const argv = localized(matrixDbArgv(execs), dir, tools);
			const result = spawnSync('sh', argv, {
				encoding: 'utf8',
				env: { PATH: `${tools.bin}:/usr/bin:/bin` },
			});
			expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
			const files = readdirSync(dir);
			expect(files).toContain(series(NOW));
			const kept = PLANTED.filter((stamp) => files.includes(series(stamp)));
			// The newest planted dump survives; the series shrank.
			expect(kept).toContain(PLANTED[0] as string);
			expect(kept.length).toBeLessThan(PLANTED.length);
			expect(kept.length).toBeGreaterThan(0);
		});

		test(`${row.id}: 14 future-stamped dumps take no slot — yesterday's genuine dump survives (RCY-361)`, () => {
			const ctx = productionPlanCtx({ os: row.id, web: 'nginx', tls: 'letsencrypt' });
			const execs = effective(ctx, 'dedalo-backup@.service').get('Service.ExecStart') ?? [];
			const dir = join(ROOT, `${row.id}_future`);
			mkdirSync(dir, { recursive: true });
			for (const stamp of PLANTED) writeFileSync(join(dir, series(stamp)), 'OLD');
			const FUTURE = Array.from(
				{ length: 14 },
				(_, i) => `2027-02-${String(i + 1).padStart(2, '0')}_020000`,
			);
			for (const stamp of FUTURE) writeFileSync(join(dir, series(stamp)), 'FUTURE');
			const tools = toolchain();
			const result = spawnSync('sh', localized(matrixDbArgv(execs), dir, tools), {
				encoding: 'utf8',
				env: { PATH: `${tools.bin}:/usr/bin:/bin` },
			});
			expect(result.status).toBe(0);
			const files = readdirSync(dir);
			expect(files).toContain(series(PLANTED[0] as string));
			for (const stamp of FUTURE) expect(files).toContain(series(stamp));
			expect(result.stderr).toContain("stamped LATER than this run's clock");
		});
	}
});
