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
 *   - the widget door is the superuser's (perm.superuser_required) — driven
 *     with the slot REPOINTED into scratch, so even a red run never writes
 *     the installation's recovery file (W9 review2 S2-4);
 *   - the guard never fails OPEN (W9 review2 S3-13): a missing manifest falls
 *     back to the newest generation's, a torn one refuses; the manifest is
 *     written before the slot is touched (a failure leaves the slot as it was)
 *     and the slot is never absent (S3-14).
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
import { basename, join } from 'node:path';
import { widget } from '../../src/core/area_maintenance/widgets/build_database_version.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { connFromConfig } from '../../src/core/install/pg_exec.ts';
import { buildRecoveryVersionFile } from '../../src/core/ontology/recovery_file.ts';
import {
	previousCounts,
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
			'the dd TLD shrank from 100 to 10 rows',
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

	test('S3-13/14: a manifest that cannot be written leaves the slot, its manifest and the generations untouched', async () => {
		const dir = mkdtempSync(join(workDir, 'fail-'));
		const slot = join(dir, 'slot.sql.gz');
		const first = join(dir, 'built-1');
		writeFileSync(first, 'good');
		await publishRecoveryFile(first, slot, { dd: 100 });
		const built = join(dir, 'built-2');
		writeFileSync(built, 'new');
		// counts that cannot be serialized: the manifest step fails, and it is FIRST
		const unserializable = { dd: 1n } as unknown as RecoveryCounts;
		await expect(publishRecoveryFile(built, slot, unserializable)).rejects.toBeDefined();
		expect(readFileSync(slot, 'utf8')).toBe('good');
		expect(manifestCounts(slot)).toEqual({ dd: 100 });
		expect(recoveryGenerations(slot)).toEqual([]);
		expect(readdirSync(dir).sort()).toEqual(['built-2', 'slot.sql.gz', 'slot.sql.gz.counts.json']);
	});

	test('S3-14: the slot is never absent — a replacement that fails mid-publish leaves the old slot in place', async () => {
		const dir = mkdtempSync(join(workDir, 'window-'));
		const slot = join(dir, 'slot.sql.gz');
		const first = join(dir, 'built-1');
		writeFileSync(first, 'good');
		await publishRecoveryFile(first, slot, { dd: 100 });
		// the built file vanished before its rename: the replace step itself fails
		await expect(publishRecoveryFile(join(dir, 'gone'), slot, { dd: 200 })).rejects.toBeDefined();
		expect(readFileSync(slot, 'utf8')).toBe('good');
		expect(manifestCounts(slot)).toEqual({ dd: 100 });
	});

	// W9 review3 #14: a filesystem without link(2) (exFAT/FAT, some SMB/FUSE
	// mounts) — the generation is COPIED aside, never a publish that fails forever
	const noHardLinks = (code: string) => () => {
		throw Object.assign(new Error(`link: ${code}`), { code });
	};

	test('W9 review3 #14: no hard links (EPERM / ENOTSUP / EXDEV) — the replaced file is COPIED aside, the publish lands', async () => {
		for (const code of ['EPERM', 'ENOTSUP', 'EXDEV']) {
			const dir = mkdtempSync(join(workDir, `nolink-${code}-`));
			const slot = join(dir, 'slot.sql.gz');
			const first = join(dir, 'built-1');
			writeFileSync(first, 'good');
			await publishRecoveryFile(first, slot, { dd: 100 }, { link: noHardLinks(code) });
			const built = join(dir, 'built-2');
			writeFileSync(built, 'new');
			await publishRecoveryFile(built, slot, { dd: 200 }, { link: noHardLinks(code) });
			expect(readFileSync(slot, 'utf8')).toBe('new');
			expect(manifestCounts(slot)).toEqual({ dd: 200 });
			const generations = recoveryGenerations(slot);
			expect(generations).toHaveLength(1);
			expect(readFileSync(generations[0] as string, 'utf8')).toBe('good');
			const asideManifest = (generations[0] as string).replace(/\.prev$/, '.counts.json');
			expect(JSON.parse(readFileSync(asideManifest, 'utf8')).counts).toEqual({ dd: 100 });
			// a copy, never a temp file left behind: slot + manifest + one generation pair
			expect(readdirSync(dir).sort()).toEqual(
				[
					'slot.sql.gz',
					'slot.sql.gz.counts.json',
					basename(generations[0] as string),
					basename(asideManifest),
				].sort(),
			);
		}
	});

	test('W9 review3 #14: any OTHER link failure stops the publish before the slot is touched', async () => {
		const dir = mkdtempSync(join(workDir, 'linkfail-'));
		const slot = join(dir, 'slot.sql.gz');
		const first = join(dir, 'built-1');
		writeFileSync(first, 'good');
		await publishRecoveryFile(first, slot, { dd: 100 });
		const built = join(dir, 'built-2');
		writeFileSync(built, 'new');
		await expect(
			publishRecoveryFile(built, slot, { dd: 200 }, { link: noHardLinks('EIO') }),
		).rejects.toMatchObject({ code: 'EIO' });
		expect(readFileSync(slot, 'utf8')).toBe('good');
		expect(manifestCounts(slot)).toEqual({ dd: 100 });
		expect(recoveryGenerations(slot)).toEqual([]);
	});
});

describe('previousCounts never fails OPEN (S3-13)', () => {
	async function slotWithGeneration(): Promise<string> {
		const dir = mkdtempSync(join(workDir, 'prev-'));
		const slot = join(dir, 'slot.sql.gz');
		for (const [n, dd] of [
			[0, 100],
			[1, 120],
		] as const) {
			const built = join(dir, `built-${n}`);
			writeFileSync(built, `build ${n}`);
			await publishRecoveryFile(built, slot, { dd });
			const t = new Date(Date.UTC(2026, 0, 1, 0, 0, n));
			utimesSync(slot, t, t);
		}
		return slot;
	}

	test('the slot manifest is read when present', async () => {
		const slot = await slotWithGeneration();
		expect(await previousCounts(slot)).toEqual({ counts: { dd: 120 }, unreadable: null });
	});

	test('a DELETED slot manifest falls back to the newest generation’s', async () => {
		const slot = await slotWithGeneration();
		rmSync(recoveryManifestPath(slot));
		expect(await previousCounts(slot)).toEqual({ counts: { dd: 100 }, unreadable: null });
	});

	test('a TORN (zero-byte) manifest is unreadable — never "a first build"', async () => {
		const slot = await slotWithGeneration();
		writeFileSync(recoveryManifestPath(slot), '');
		const previous = await previousCounts(slot);
		expect(previous.counts).toBeNull();
		expect(previous.unreadable).not.toBeNull();
		// P2-23: the refusal names the path and an engine reason; the parser's own
		// text (Bun: "JSON Parse error: …") went to the server log, never the line.
		expect(previous.unreadable).toBe(
			`${recoveryManifestPath(slot)}: not valid JSON (the cause is in the server log)`,
		);
		expect(String(previous.unreadable)).not.toContain('Parse error');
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

	test('a torn manifest REFUSES the build (accept_shrink waives it)', async () => {
		const dir = mkdtempSync(join(workDir, 'torn-'));
		const slot = join(dir, 'recovery.sql.gz');
		expect((await buildRecoveryVersionFile(connFromConfig(), slot)).ok).toBe(true);
		const before = readFileSync(slot);
		writeFileSync(recoveryManifestPath(slot), '{"built":');
		const torn = await buildRecoveryVersionFile(connFromConfig(), slot);
		expect(torn.ok).toBe(false);
		expect(
			torn.errors.some(
				(line) =>
					typeof line === 'string' && line.includes('the previous counts manifest cannot be read'),
			),
		).toBe(true);
		expect(torn.shrink).toHaveLength(1);
		expect(readFileSync(slot).equals(before)).toBe(true);
		const accepted = await buildRecoveryVersionFile(connFromConfig(), slot, { acceptShrink: true });
		expect(accepted.ok).toBe(true);
	}, 180_000);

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
		expect(
			shrunk.errors.some(
				(line) => typeof line === 'string' && line.includes('the dd TLD shrank from'),
			),
		).toBe(true);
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
		expect(emptied.shrink).toBeUndefined();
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

/** Run the panel's action with the slot repointed into scratch; the thrown error, or null. */
async function runDoor(
	slot: string,
	options: Record<string, unknown>,
	principal: Principal,
): Promise<{ code?: string; details?: unknown } | null> {
	const saved = process.env.DEDALO_ONTOLOGY_RECOVERY_PATH;
	process.env.DEDALO_ONTOLOGY_RECOVERY_PATH = slot;
	try {
		await widget.apiActions?.build_recovery_version_file?.(options, principal);
		return null;
	} catch (error) {
		return error as { code?: string; details?: unknown };
	} finally {
		if (saved === undefined) delete process.env.DEDALO_ONTOLOGY_RECOVERY_PATH;
		else process.env.DEDALO_ONTOLOGY_RECOVERY_PATH = saved;
	}
}

describe('the widget door', () => {
	test('RDA-1399: only a refusal the waiver lifts answers recovery_shrink, naming what is lost', async () => {
		const root: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
		const slot = join(mkdtempSync(join(workDir, 'shrink-')), 'recovery.sql.gz');
		expect(await runDoor(slot, {}, root)).toBeNull();
		const real = manifestCounts(slot);
		const dd = real.dd ?? 0;

		// a shrink and an emptied TLD together: the waiver would not help
		setManifest(slot, { ...real, dd: dd * 10, zzgone: 7 });
		expect((await runDoor(slot, {}, root))?.code).toBe('maintenance.action_failed');

		setManifest(slot, { ...real, dd: dd * 10 });
		const refused = await runDoor(slot, {}, root);
		expect(refused?.code).toBe('maintenance.recovery_shrink');
		expect(refused?.details).toEqual({ lost: `the dd TLD shrank from ${dd * 10} to ${dd} rows` });
		expect(recoveryGenerations(slot)).toEqual([]);

		expect(await runDoor(slot, { accept_shrink: true }, root)).toBeNull();
		expect(manifestCounts(slot)).toEqual(real);
	}, 180_000);

	test('build_recovery_version_file is the superuser’s', async () => {
		const admin: Principal = { userId: 2, isGlobalAdmin: true, isDeveloper: true };
		// The door resolves its slot from the config key: pointed into scratch, so
		// a regressed check writes there — never the installation's safety net.
		const slot = join(mkdtempSync(join(workDir, 'door-')), 'recovery.sql.gz');
		expect((await runDoor(slot, {}, admin))?.code).toBe('perm.superuser_required');
		expect(existsSync(slot)).toBe(false);
		const slice = await sql.unsafe("SELECT to_regclass('dd_ontology_recovery')::text AS t", []);
		expect((slice as unknown as { t: string | null }[])[0]?.t).toBeNull();
	});
});
