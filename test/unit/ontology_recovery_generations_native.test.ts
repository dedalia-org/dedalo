/**
 * RCX-296 gate — the dd_ontology recovery slot is a SAFETY NET: a rebuild may
 * neither destroy the last good file nor replace it with a damaged one
 * (src/core/ontology/recovery_generations.ts, recovery_file.ts).
 *
 *   - a rebuild keeps the file it replaces as a generation (+ its manifest),
 *     the newest RECOVERY_GENERATIONS kept;
 *   - a slice judged degraded against the previous manifest (an emptied TLD, a
 *     shrink below the floor) is REFUSED and the slot is left byte-identical;
 *   - accept_shrink lets a shrink through, never an emptied TLD;
 *   - the widget door is the superuser's (perm.superuser_required).
 *
 * Mutations (each red): publish renames over the slot (no generation) → the
 * generation leg; sliceRefusalLines ignores the previous manifest → the
 * refusal legs; acceptShrink also waives an emptied TLD → the emptied leg;
 * the superuser check removed → the door leg.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { widget } from '../../src/core/area_maintenance/widgets/build_database_version.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { connFromConfig } from '../../src/core/install/pg_exec.ts';
import { buildRecoveryVersionFile } from '../../src/core/ontology/recovery_file.ts';
import {
	publishRecoveryFile,
	RECOVERY_GENERATIONS,
	type RecoveryCounts,
	recoveryGenerations,
	recoveryManifestPath,
	sliceRefusalLines,
} from '../../src/core/ontology/recovery_generations.ts';
import type { Principal } from '../../src/core/security/permissions.ts';

let workDir = '';

beforeAll(() => {
	workDir = mkdtempSync(join(tmpdir(), 'recovery-generations-'));
});

afterAll(async () => {
	rmSync(workDir, { recursive: true, force: true });
	await sql.unsafe('DROP TABLE IF EXISTS "dd_ontology_recovery" CASCADE', []);
	expect(existsSync(workDir)).toBe(false);
});

/** Replace a slot's manifest with chosen counts (what the previous build "held"). */
function setManifest(slot: string, counts: RecoveryCounts): void {
	writeFileSync(
		recoveryManifestPath(slot),
		JSON.stringify({ built: new Date().toISOString(), counts }),
	);
}

function manifestCounts(slot: string): RecoveryCounts {
	return (
		JSON.parse(readFileSync(recoveryManifestPath(slot), 'utf8')) as { counts: RecoveryCounts }
	).counts;
}

describe('sliceRefusalLines', () => {
	test('a healthy slice against its previous counts may replace the file', () => {
		expect(sliceRefusalLines({ dd: 100, rsc: 50 }, { dd: 100, rsc: 50 }, 0, false)).toEqual([]);
		expect(sliceRefusalLines({ dd: 100 }, null, 0, false)).toEqual([]);
	});

	test('left-out rows, an empty dd, an emptied TLD and a deep shrink each refuse', () => {
		expect(sliceRefusalLines({ dd: 100 }, null, 2, false)).toEqual([
			'2 row(s) would be left out (run reconcile ontology_identifiers first)',
		]);
		expect(sliceRefusalLines({ rsc: 5 }, null, 0, false)).toEqual(['the dd TLD has no rows']);
		expect(sliceRefusalLines({ dd: 100 }, { dd: 100, rsc: 40 }, 0, false)).toEqual([
			'the rsc TLD has no rows (the previous recovery file held 40)',
		]);
		expect(sliceRefusalLines({ dd: 10 }, { dd: 100 }, 0, false)).toEqual([
			'the dd TLD shrank from 100 to 10 rows (accept_shrink to rebuild anyway)',
		]);
	});

	test('accept_shrink waives a shrink, never an emptied TLD nor left-out rows', () => {
		expect(sliceRefusalLines({ dd: 10 }, { dd: 100 }, 0, true)).toEqual([]);
		expect(sliceRefusalLines({ dd: 10 }, { dd: 100, rsc: 3 }, 0, true)).toEqual([
			'the rsc TLD has no rows (the previous recovery file held 3)',
		]);
		expect(sliceRefusalLines({ dd: 10 }, null, 1, true)).toHaveLength(1);
	});
});

describe('publishRecoveryFile', () => {
	test('the replaced file is kept as a generation with its manifest; the newest N survive', async () => {
		const dir = mkdtempSync(join(workDir, 'gen-'));
		const slot = join(dir, 'slot.sql.gz');
		for (let i = 0; i < RECOVERY_GENERATIONS + 2; i += 1) {
			const built = join(dir, 'slot.sql.gz.part');
			writeFileSync(built, `build ${i}`);
			await publishRecoveryFile(built, slot, { dd: 100 + i });
			// distinct mtimes → distinct generation stamps
			const t = new Date(Date.UTC(2026, 0, 1, 0, 0, i));
			utimesSync(slot, t, t);
		}
		expect(readFileSync(slot, 'utf8')).toBe(`build ${RECOVERY_GENERATIONS + 1}`);
		expect(manifestCounts(slot)).toEqual({ dd: 100 + RECOVERY_GENERATIONS + 1 });
		const generations = recoveryGenerations(slot);
		expect(generations).toHaveLength(RECOVERY_GENERATIONS);
		// newest first: the build just replaced, then the one before
		expect(readFileSync(generations[0] as string, 'utf8')).toBe(`build ${RECOVERY_GENERATIONS}`);
		for (const generation of generations) {
			expect(existsSync(generation.replace(/\.prev$/, '.counts.json'))).toBe(true);
		}
		// nothing else lingers: slot + manifest + N × (prev + manifest)
		expect(readdirSync(dir)).toHaveLength(2 + 2 * RECOVERY_GENERATIONS);
	});
});

describe('buildRecoveryVersionFile (judged against the previous manifest)', () => {
	test('a rebuild keeps the previous file as a generation', async () => {
		const dir = mkdtempSync(join(workDir, 'build-'));
		const slot = join(dir, 'recovery.sql.gz');
		const first = await buildRecoveryVersionFile(connFromConfig(), slot);
		expect(first.errors).toEqual([]);
		expect(first.ok).toBe(true);
		const firstBytes = readFileSync(slot);
		const counts = manifestCounts(slot);
		expect(counts.dd ?? 0).toBeGreaterThan(0);

		const second = await buildRecoveryVersionFile(connFromConfig(), slot);
		expect(second.ok).toBe(true);
		const generations = recoveryGenerations(slot);
		expect(generations).toHaveLength(1);
		expect(readFileSync(generations[0] as string).equals(firstBytes)).toBe(true);
	}, 120_000);

	test('a degraded slice is REFUSED and the slot is untouched; accept_shrink lets a shrink through', async () => {
		const dir = mkdtempSync(join(workDir, 'refuse-'));
		const slot = join(dir, 'recovery.sql.gz');
		expect((await buildRecoveryVersionFile(connFromConfig(), slot)).ok).toBe(true);
		const real = manifestCounts(slot);
		const before = readFileSync(slot);

		// The previous file "held" ten times the current dd rows: a deep shrink.
		setManifest(slot, { ...real, dd: (real.dd ?? 0) * 10 });
		const shrunk = await buildRecoveryVersionFile(connFromConfig(), slot);
		expect(shrunk.ok).toBe(false);
		expect(shrunk.msg).toBe(
			'Error. The recovery file was NOT rebuilt: the current ontology looks degraded',
		);
		expect(shrunk.errors.some((line) => line.includes('the dd TLD shrank from'))).toBe(true);
		expect(readFileSync(slot).equals(before)).toBe(true);
		expect(recoveryGenerations(slot)).toEqual([]);
		const slice = await sql.unsafe("SELECT to_regclass('dd_ontology_recovery')::text AS t", []);
		expect((slice as unknown as { t: string | null }[])[0]?.t).toBeNull();

		// The previous file held a TLD that is now gone: refused even when accepting a shrink.
		setManifest(slot, { ...real, zzgone: 7 });
		const emptied = await buildRecoveryVersionFile(connFromConfig(), slot, {
			acceptShrink: true,
		});
		expect(emptied.ok).toBe(false);
		expect(emptied.errors).toContain(
			'dd_ontology_recovery: the zzgone TLD has no rows (the previous recovery file held 7)',
		);
		expect(readFileSync(slot).equals(before)).toBe(true);

		// The operator accepts the shrink: rebuilt, the previous file kept.
		setManifest(slot, { ...real, dd: (real.dd ?? 0) * 10 });
		const accepted = await buildRecoveryVersionFile(connFromConfig(), slot, {
			acceptShrink: true,
		});
		expect(accepted.errors).toEqual([]);
		expect(accepted.ok).toBe(true);
		expect(recoveryGenerations(slot)).toHaveLength(1);
		expect(manifestCounts(slot)).toEqual(real);
	}, 180_000);
});

describe('the widget door', () => {
	test('build_recovery_version_file is the superuser’s', async () => {
		const admin: Principal = { userId: 2, isGlobalAdmin: true, isDeveloper: true };
		const action = widget.apiActions?.build_recovery_version_file;
		expect(action).toBeDefined();
		let code = '';
		try {
			await action?.({}, admin);
		} catch (error) {
			code = String((error as { code?: string }).code);
		}
		expect(code).toBe('perm.superuser_required');
		const slice = await sql.unsafe("SELECT to_regclass('dd_ontology_recovery')::text AS t", []);
		expect((slice as unknown as { t: string | null }[])[0]?.t).toBeNull();
	});
});
