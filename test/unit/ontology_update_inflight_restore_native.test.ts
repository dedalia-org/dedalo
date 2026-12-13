/**
 * GATE — A THROW MID-FILE RESTORES THE IN-FLIGHT FILE'S SLICE TOO (RCY-225).
 *
 * Phase C imports one staged file at a time (scoped DELETE+COPY of its
 * matrix_ontology slice, then normalization, counters…). A RETURNED failure went
 * to failImport(file, …), which restores the slices already replaced plus the
 * current one. A THROWN failure went to restoreAfterThrow with `mutated` only —
 * the in-flight file was not in it yet — so a throw after that file's DELETE+COPY
 * committed left its rows replaced and unrestored, while the report said the
 * rollback was done (and with the FIRST file in flight nothing was restored).
 *
 * Now importStagedFile is ONE failure door: a throw goes to failImport(file, …).
 *
 * Situation: a scratch slice `zzoif0` in matrix_ontology (two rows, term OLD),
 * snapshotted exactly as Phase B does; the injected per-file body REPLACES the
 * slice (one NEW row, committed) and then throws. Expect: false, the slice is
 * the two OLD rows again, the operator line claims the restore and the error is
 * named. Swept before/after.
 */

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from '../../src/core/db/postgres.ts';
import { connFromConfig } from '../../src/core/install/pg_exec.ts';
import {
	importStagedFile,
	type StagedImportResult,
	snapshotTableRows,
} from '../../src/core/ontology/ontology_update.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const TLD = 'zzoif';
const SECTION = `${TLD}0`;
let workDir = '';

async function sweep(): Promise<void> {
	await sql`DELETE FROM matrix_ontology WHERE section_tipo = ${SECTION}`;
}

async function sliceTerms(): Promise<string[]> {
	const rows = (await sql`SELECT section_id, string->'ontology5'->0->>'value' AS term
		FROM matrix_ontology WHERE section_tipo = ${SECTION} ORDER BY section_id`) as {
		section_id: number;
		term: string;
	}[];
	return rows.map((row) => `${row.section_id}:${row.term}`);
}

async function plant(id: number, term: string): Promise<void> {
	await sql.unsafe(
		`INSERT INTO matrix_ontology (section_tipo, section_id, string) VALUES ($1, $2, $3::text::jsonb)`,
		[SECTION, id, JSON.stringify({ ontology5: [{ id: 1, lang: 'lg-spa', value: term }] })],
	);
}

beforeAll(async () => {
	await assertTestDatabase('ontology_update_inflight_restore_native');
	workDir = mkdtempSync(join(tmpdir(), 'zzoif-'));
	await sweep();
});

afterAll(async () => {
	await sweep();
	rmSync(workDir, { recursive: true, force: true });
	expect(await sliceTerms()).toEqual([]);
});

test('a throw after the in-flight file replaced its slice: the slice is restored, the error named', async () => {
	await plant(1, 'OLD');
	await plant(2, 'OLD');
	const conn = connFromConfig();
	// Phase B, exactly as snapshotStagedSlice writes it.
	expect(
		await snapshotTableRows('matrix_ontology', SECTION, join(workDir, `${TLD}.copy`), conn),
	).toBe(true);
	const file = { tld: TLD, sectionTipo: SECTION, stagedPath: join(workDir, 'unused.copy') };
	const result: StagedImportResult = {
		completed: false,
		msg: null,
		messages: [],
		errors: [],
		provisioned: [],
		mutated: [],
	};
	const ok = await importStagedFile(
		file,
		{ conn, userId: -1, recoveryDir: workDir },
		result,
		async () => {
			// The file's DELETE+COPY committed (the new package's slice)…
			await sweep();
			await plant(9, 'NEW');
			// …then a later step of the same file throws (a spawn, the normalization).
			throw new Error('zzoif: psql spawn failed (EMFILE)');
		},
	);
	expect(ok).toBe(false);
	expect(await sliceTerms()).toEqual(['1:OLD', '2:OLD']);
	// the raw exception text stays in the log (SEC-18, error_taxonomy A6)
	expect(result.errors).toContain('zzoif: the import failed (see the server log)');
	expect(result.errors.join('\n')).not.toContain('EMFILE');
	expect(result.msg).toBe('Error. Import failed — previous state restored');
}, 60_000);
