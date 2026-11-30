/**
 * GATE — AN ARCHIVE RESTORE REACHES THE RECORDS THAT OBSERVE WHAT IT RESTORES
 * (RCX-052; archive/restore.ts restoredObservation,
 * WC-2026-11-30-archive-restore-observed).
 *
 * The restore declared `observed: none` for every row, so a destination record
 * observing a restored one (here: a term's `inverse` mirror of the records that
 * index it) kept its pre-restore value until an operator ran the reconcile.
 *
 *   B. BIRTH — the referencer is gone from the destination and the term's mirror
 *      no longer lists it; the restore inserts it and the mirror lists it again.
 *   O. OVERWRITE — the referencer lives on with its index emptied (the mirror
 *      followed); the restore with `onExistingRecord: overwrite` puts the index
 *      back and the mirror follows again.
 *
 * Situation: the `zzot` observer term fixture (test/helpers/observer_term_seed.ts),
 * a runtime referencer, an archive of its section in a scratch dir; all dropped
 * after (fixture residue asserted 0).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { extractArchive } from '../../src/core/archive/extract.ts';
import { restoreArchive } from '../../src/core/archive/restore.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { awaitObligationDrains } from '../../src/core/section_record/obligation_ledger.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import {
	dropObserverTerm,
	ensureObserverTerm,
	INDEXER,
	MIRROR,
	REF_SECTION,
	TERM_SECTION,
} from '../helpers/observer_term_seed.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const TABLE = 'matrix_test';
const USER_ID = -1;
const TERM = 58;
const SCRATCH = scratchDir('archive_restore_observers');
let mediaRoot = '';
let referencer = 0;

async function mirrorOf(): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$3 AS value FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[TERM_SECTION, TERM, MIRROR],
	)) as { value: unknown }[];
	const bag = rows[0]?.value;
	return (Array.isArray(bag) ? bag : [])
		.filter((entry) => (entry as { section_tipo?: unknown }).section_tipo === REF_SECTION)
		.map((entry) => Number((entry as { section_id: unknown }).section_id));
}

async function saveIndex(terms: number[]): Promise<void> {
	const result = await saveComponentData({
		componentTipo: INDEXER,
		sectionTipo: REF_SECTION,
		sectionId: referencer,
		lang: 'lg-nolan',
		userId: USER_ID,
		changedData: [
			{
				action: 'set_data',
				value: terms.map((term) => ({
					type: 'dd96',
					section_tipo: TERM_SECTION,
					section_id: term,
					from_component_tipo: INDEXER,
				})),
			},
		],
	} as never);
	expect(result.ok, result.message).toBe(true);
	await awaitObligationDrains(Date.now() + 10_000);
}

async function restore(archive: string, overwrite: boolean): Promise<void> {
	await restoreArchive({
		archiveDir: archive,
		userId: USER_ID,
		mediaRoot,
		...(overwrite ? { onExistingRecord: 'overwrite' as const } : {}),
	});
	await awaitObligationDrains(Date.now() + 10_000);
}

describe('an archive restore recomputes what observes the restored records (RCX-052)', () => {
	beforeAll(async () => {
		rmSync(SCRATCH, { recursive: true, force: true });
		mediaRoot = resetMediaRoot(join(SCRATCH, 'media_root'));
		await ensureObserverTerm();
		await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1`, [REF_SECTION]);
		referencer = await createSectionRecord(REF_SECTION, USER_ID);
		await saveIndex([TERM]);
		expect(await mirrorOf()).toContain(referencer); // FLOOR: the fixture observes
	});
	afterAll(async () => {
		rmSync(SCRATCH, { recursive: true, force: true });
		expect(await dropObserverTerm()).toBe(0);
	});

	test('B. a restored BIRTH puts the referencer back in the term’s mirror', async () => {
		const archive = join(SCRATCH, 'birth');
		await extractArchive({ sectionTipos: [REF_SECTION], outDir: archive, mediaRoot });
		// the destination lost the referencer, and the mirror followed
		await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
			REF_SECTION,
			referencer,
		]);
		await sql.unsafe(
			`UPDATE "${TABLE}" SET relation = jsonb_set(relation, ARRAY[$3::text], '[]'::jsonb)
			  WHERE section_tipo = $1 AND section_id = $2`,
			[TERM_SECTION, TERM, MIRROR],
		);
		expect(await mirrorOf()).not.toContain(referencer); // FLOOR
		await restore(archive, false);
		expect(await mirrorOf()).toContain(referencer);
	}, 60_000);

	test('O. a restored OVERWRITE puts the index back and the mirror follows', async () => {
		const archive = join(SCRATCH, 'overwrite');
		await extractArchive({ sectionTipos: [REF_SECTION], outDir: archive, mediaRoot });
		await saveIndex([]);
		expect(await mirrorOf()).not.toContain(referencer); // FLOOR: the save door propagated
		await restore(archive, true);
		expect(await mirrorOf()).toContain(referencer);
	}, 60_000);
});
