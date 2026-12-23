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
 *   L. LOCKED BEFORE-IMAGE (W5 review G) — the archive holds the referencer
 *      with an EMPTY index; a save commits between the restore's plan and its
 *      write (a writer holds the referencer's row, puts the term in its index
 *      and the referencer in the mirror — the save and its propagation — and
 *      commits once the restore waits on the row). Read unlocked, the
 *      before-image was the empty index: nothing removed, the mirror kept a
 *      referencer whose restored row indexes nothing. Read under the row lock,
 *      the restore sees the saved term and declares its removal.
 *   C. COVERED MIRROR (W5 review H) — the term row itself is restored with a
 *      PHANTOM in its mirror (a record that indexes nothing, planted before the
 *      extract). A mirror is derived: overwrite AND birth recompute it from
 *      truth after COMMIT (selfRecompute) — the phantom is gone, the real
 *      referencer stays. Old body: the archive's phantom stood.
 *
 *   M. MIRROR OF A MIRROR (W5 review 3 #1) — an overwrite whose archive mirror
 *      lacks B (B's index was emptied behind the mirror's back: truth {A},
 *      live mirror {A,B}). The overwrite PINS the live covered unit, so the
 *      post-COMMIT recompute drifts {A,B} -> {A} and its hop announces B's
 *      removal: B's own observer of the mirror (the terms listing it) empties.
 *      Old body: the archive's {A} was stored, the recompute saw no drift, no
 *      hop — B's observer kept the term forever.
 *      Situation: scratch TLD zzmmo (built here, dropped after).
 *
 * Situation: the `zzot` observer term fixture (test/helpers/observer_term_seed.ts),
 * runtime referencers, archives in a scratch dir; all dropped after (fixture
 * residue asserted 0, activity rows swept and counted 0).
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
import {
	dropSituation,
	ensureSituation,
	residueOf,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import {
	countActivityRows,
	countRecordActivityRows,
	sweepActivityRows,
	sweepRecordActivityRows,
} from '../helpers/activity_rows.ts';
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
const made: number[] = [];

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
		made.push(referencer);
		await saveIndex([TERM]);
		expect(await mirrorOf()).toContain(referencer); // FLOOR: the fixture observes
	});
	afterAll(async () => {
		rmSync(SCRATCH, { recursive: true, force: true });
		await sweepActivityRows(REF_SECTION);
		await sweepRecordActivityRows(REF_SECTION, made);
		expect(await countActivityRows(REF_SECTION)).toBe(0);
		expect(await countRecordActivityRows(REF_SECTION, made)).toBe(0);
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

	test('N. an OVERWRITE never lowers an item counter of the live row (RDA-206)', async () => {
		const setMeta = (meta: string | null) =>
			sql.unsafe(
				`UPDATE "${TABLE}" SET meta = $3::text::jsonb WHERE section_tipo = $1 AND section_id = $2`,
				[REF_SECTION, referencer, meta],
			);
		const metaOf = async () =>
			(
				(await sql.unsafe(
					`SELECT meta FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
					[REF_SECTION, referencer],
				)) as { meta: unknown }[]
			)[0]?.meta;
		const [before] = (await sql.unsafe(
			`SELECT meta::text AS meta FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[REF_SECTION, referencer],
		)) as { meta: string | null }[];
		const live = `{"${INDEXER}": [{"count": 41}], "${MIRROR}": [{"count": 2}]}`;
		// archived lower (and one the archive holds higher), then archived with no meta at all
		for (const [name, archived, expected] of [
			[
				'counters',
				`{"${INDEXER}": [{"count": 3}], "${MIRROR}": [{"count": 7}]}`,
				{ [INDEXER]: [{ count: 41 }], [MIRROR]: [{ count: 7 }] },
			],
			['no_meta', null, { [INDEXER]: [{ count: 41 }], [MIRROR]: [{ count: 2 }] }],
		] as const) {
			await setMeta(archived);
			const archive = join(SCRATCH, name);
			await extractArchive({ sectionTipos: [REF_SECTION], outDir: archive, mediaRoot });
			await setMeta(live);
			await restore(archive, true);
			expect(await metaOf()).toEqual(expected);
		}
		await setMeta(before?.meta ?? null);
	}, 60_000);

	test('L. the before-image is read under the row lock: a save landing mid-restore is seen', async () => {
		expect(await mirrorOf()).toContain(referencer); // FLOOR: indexed, mirrored
		const savedIndex = await storedSlot(REF_SECTION, referencer, INDEXER);
		const savedMirror = await storedSlot(TERM_SECTION, TERM, MIRROR);
		await saveIndex([]);
		expect(await mirrorOf()).not.toContain(referencer); // FLOOR
		const archive = join(SCRATCH, 'locked');
		await extractArchive({ sectionTipos: [REF_SECTION], outDir: archive, mediaRoot });
		const holder = await sql.reserve();
		let restoring: Promise<void> | null = null;
		try {
			await holder.unsafe('BEGIN', []);
			const [row] = (await holder.unsafe('SELECT pg_backend_pid() AS pid', [])) as {
				pid: number;
			}[];
			const pid = Number(row?.pid);
			// the concurrent save of the term into the index, and its propagation
			await holder.unsafe(
				`UPDATE "${TABLE}" SET relation = jsonb_set(relation, ARRAY[$3::text], $4::text::jsonb)
				  WHERE section_tipo = $1 AND section_id = $2`,
				[REF_SECTION, referencer, INDEXER, savedIndex],
			);
			await holder.unsafe(
				`UPDATE "${TABLE}" SET relation = jsonb_set(relation, ARRAY[$3::text], $4::text::jsonb)
				  WHERE section_tipo = $1 AND section_id = $2`,
				[TERM_SECTION, TERM, MIRROR, savedMirror],
			);
			restoring = restore(archive, true);
			await waitUntilBlockedBy(pid);
			await holder.unsafe('COMMIT', []);
		} catch (error) {
			await holder.unsafe('ROLLBACK', []).catch(() => undefined);
			throw error;
		} finally {
			holder.release();
		}
		await restoring;
		// the restored row indexes nothing: the save's term was declared removed
		expect(await mirrorOf()).not.toContain(referencer);
		await saveIndex([TERM]); // the next leg's starting state
		expect(await mirrorOf()).toContain(referencer);
	}, 60_000);

	test('C. a restored term’s covered mirror is recomputed from truth (overwrite AND birth)', async () => {
		const phantom = await createSectionRecord(REF_SECTION, USER_ID);
		made.push(phantom);
		await plantInMirror(phantom);
		expect(await mirrorOf()).toEqual(expect.arrayContaining([referencer, phantom])); // FLOOR
		const archive = join(SCRATCH, 'covered');
		await extractArchive({ sectionTipos: [TERM_SECTION], outDir: archive, mediaRoot });
		// overwrite: the live row carries the phantom, the archive too
		await restore(archive, true);
		expect(await mirrorOf()).toContain(referencer);
		expect(await mirrorOf()).not.toContain(phantom);
		// birth: the term row is gone; the archive brings the phantom back
		await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
			TERM_SECTION,
			TERM,
		]);
		await restore(archive, true);
		expect(await mirrorOf()).toContain(referencer);
		expect(await mirrorOf()).not.toContain(phantom);
	}, 60_000);
});

/** A row-lock wait on the holder `pid` (the restore reached the row). */
async function waitUntilBlockedBy(pid: number): Promise<void> {
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`,
			[pid],
		)) as { n: number }[];
		if ((rows[0]?.n ?? 0) > 0) return;
		await Bun.sleep(25);
	}
	throw new Error('the restore never waited on the held row');
}

/** One slot's stored value as JSON text (its row must carry it). */
async function storedSlot(sectionTipo: string, sectionId: number, tipo: string): Promise<string> {
	const rows = (await sql.unsafe(
		`SELECT (relation->$3)::text AS value FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId, tipo],
	)) as { value: string | null }[];
	const value = rows[0]?.value;
	if (value == null) throw new Error(`${sectionTipo}/${sectionId} stores no ${tipo}`);
	return value;
}

/** Append a referencer that indexes nothing to the term's stored mirror (the phantom). */
async function plantInMirror(id: number): Promise<void> {
	const item = JSON.stringify([
		{
			type: 'dd96',
			section_tipo: REF_SECTION,
			section_id: String(id),
			from_component_tipo: MIRROR,
		},
	]);
	await sql.unsafe(
		`UPDATE "${TABLE}" SET relation = jsonb_set(relation, ARRAY[$3::text],
		        COALESCE(relation->$3, '[]'::jsonb) || $4::text::jsonb)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[TERM_SECTION, TERM, MIRROR, item],
	);
}

// ── M. mirror of a mirror (W5 review 3 #1) ──────────────────────────────────
const MM_TERM = 'zzmmo1';
const MM_MIRROR = 'zzmmo2'; // the term's covered mirror of its referencers
const MM_REF = 'zzmmo5';
const MM_INDEX = 'zzmmo6'; // a referencer's index of terms (observed by MM_MIRROR)
const MM_BACK = 'zzmmo7'; // a referencer's view of the terms whose mirror lists it (observes MM_MIRROR); `_hi`: indexed
const MM_PARENT = 'zzmmo3'; // the term's parent — gives MM_BACK's targets ancestors to index
const MM_MAP = 'zzmmo4';
const MM_NOTE = 'zzmmo8'; // a plain unobserved slot on the referencer: the overwrite must change it

const externalObserve = (observed: string) => [
	{
		component_tipo: observed,
		server: {
			config: { use_self_section: false, use_observable_dato: true },
			perform: {
				function: 'set_dato_external',
				params: { save: true, changed: false, current_dato: false, references_limit: 0 },
			},
		},
	},
];

const MM = situation({
	tld: 'zzmmo',
	name: 'archive restore mirror of a mirror',
	nodes: [
		{ tipo: MM_TERM, model: 'section', parent: 'dd14' },
		{ tipo: MM_PARENT, model: 'component_relation_parent', parent: MM_TERM },
		{
			tipo: MM_MAP,
			model: 'section_map',
			parent: MM_TERM,
			properties: { thesaurus: { parent: MM_PARENT, term: MM_PARENT } },
		},
		{
			tipo: MM_MIRROR,
			model: 'component_autocomplete',
			parent: MM_TERM,
			properties: {
				source: { mode: 'external', section_to_search: [MM_REF], component_to_search: [MM_INDEX] },
				observe: externalObserve(MM_INDEX),
				observers: [{ section_tipo: MM_REF, component_tipo: MM_BACK }],
			},
		},
		{ tipo: MM_REF, model: 'section', parent: 'dd14' },
		{ tipo: MM_NOTE, model: 'component_input_text', parent: MM_REF },
		{
			tipo: MM_INDEX,
			model: 'component_autocomplete_hi',
			parent: MM_REF,
			properties: {
				config_relation: { relation_type: 'dd96' },
				observers: [{ section_tipo: MM_TERM, component_tipo: MM_MIRROR }],
			},
		},
		{
			tipo: MM_BACK,
			model: 'component_autocomplete_hi',
			parent: MM_REF,
			properties: {
				source: {
					mode: 'external',
					section_to_search: [MM_TERM],
					component_to_search: [MM_MIRROR],
				},
				observe: externalObserve(MM_MIRROR),
			},
		},
	],
	records: [],
});

/** The section ids a slot's stored bag points at (of `pointed` section). */
async function idsIn(
	sectionTipo: string,
	id: number,
	tipo: string,
	pointed: string,
): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT relation->$3 AS value FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, id, tipo],
	)) as { value: unknown }[];
	const bag = rows[0]?.value;
	return (Array.isArray(bag) ? bag : [])
		.filter((entry) => (entry as { section_tipo?: unknown }).section_tipo === pointed)
		.map((entry) => Number((entry as { section_id: unknown }).section_id))
		.sort((a, b) => a - b);
}

/** One slot of one column as jsonb text (null when absent). */
async function slotText(
	sectionTipo: string,
	id: number,
	column: 'relation' | 'relation_search' | 'string',
	tipo: string,
): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT (${column}->$3)::text AS value FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, id, tipo],
	)) as { value: string | null }[];
	return rows[0]?.value ?? null;
}

/** Set the referencer's plain note (string column, no propagation). */
async function setNote(ref: number, value: string): Promise<void> {
	await sql.unsafe(
		`UPDATE "${TABLE}" SET string = COALESCE(string, '{}'::jsonb) || $3::text::jsonb
		  WHERE section_tipo = $1 AND section_id = $2`,
		[MM_REF, ref, JSON.stringify({ [MM_NOTE]: [{ id: 1, lang: 'lg-nolan', value }] })],
	);
}

async function indexTerms(ref: number, terms: number[]): Promise<void> {
	const result = await saveComponentData({
		componentTipo: MM_INDEX,
		sectionTipo: MM_REF,
		sectionId: ref,
		lang: 'lg-nolan',
		userId: USER_ID,
		changedData: [
			{
				action: 'set_data',
				value: terms.map((term) => ({
					type: 'dd96',
					section_tipo: MM_TERM,
					section_id: term,
					from_component_tipo: MM_INDEX,
				})),
			},
		],
	} as never);
	expect(result.ok, result.message).toBe(true);
	await awaitObligationDrains(Date.now() + 10_000);
}

describe('M. an overwrite keeps the live mirror, so its recompute tells the mirror’s observers (W5 review 3 #1)', () => {
	const mmScratch = join(SCRATCH, 'mirror_of_mirror');
	let term = 0;
	let refA = 0;
	let refB = 0;
	beforeAll(async () => {
		await dropSituation(MM);
		await ensureSituation(MM);
		mediaRoot = resetMediaRoot(join(mmScratch, 'media_root'));
		term = await createSectionRecord(MM_TERM, USER_ID);
		refA = await createSectionRecord(MM_REF, USER_ID);
		refB = await createSectionRecord(MM_REF, USER_ID);
	}, 60_000);
	afterAll(async () => {
		rmSync(mmScratch, { recursive: true, force: true });
		for (const section of [MM_TERM, MM_REF]) await sweepActivityRows(section);
		expect(await countActivityRows(MM_TERM)).toBe(0);
		expect(await countActivityRows(MM_REF)).toBe(0);
		expect(await dropSituation(MM)).toBe(0);
		expect(await residueOf(MM)).toBe(0);
	});

	test('the archive lacks B: B leaves the mirror AND B’s observer of the mirror', async () => {
		await indexTerms(refA, [term]);
		expect(await idsIn(MM_TERM, term, MM_MIRROR, MM_REF)).toEqual([refA]); // FLOOR
		const archive = join(mmScratch, 'archive');
		await extractArchive({ sectionTipos: [MM_TERM], outDir: archive, mediaRoot });
		await indexTerms(refB, [term]);
		expect(await idsIn(MM_TERM, term, MM_MIRROR, MM_REF)).toEqual([refA, refB]); // FLOOR
		const backBefore = await idsIn(MM_REF, refB, MM_BACK, MM_TERM);
		expect(backBefore.length).toBe(1); // FLOOR: the 2nd hop fires
		expect(backBefore).toEqual([term]);
		// truth goes back to {A} behind the mirror (no propagation)
		await sql.unsafe(
			`UPDATE "${TABLE}" SET relation = relation - $3 WHERE section_tipo = $1 AND section_id = $2`,
			[MM_REF, refB, MM_INDEX],
		);
		await restoreArchive({
			archiveDir: archive,
			userId: USER_ID,
			mediaRoot,
			onExistingRecord: 'overwrite',
		});
		await awaitObligationDrains(Date.now() + 10_000);
		expect(await idsIn(MM_TERM, term, MM_MIRROR, MM_REF)).toEqual([refA]);
		expect(await idsIn(MM_REF, refB, MM_BACK, MM_TERM)).toEqual([]);
		expect(await idsIn(MM_REF, refA, MM_BACK, MM_TERM)).toEqual([term]); // control
	}, 60_000);

	test('H. the overwrite re-derives the `_hi` index of the pinned mirror (W5 review 4 #1/#2)', async () => {
		// a broader term: `term` gets a parent, so MM_BACK's targets have ancestors
		const broader = await createSectionRecord(MM_TERM, USER_ID);
		await sql.unsafe(
			`UPDATE "${TABLE}" SET relation = COALESCE(relation, '{}'::jsonb) || $3::text::jsonb
			  WHERE section_tipo = $1 AND section_id = $2`,
			[
				MM_TERM,
				term,
				JSON.stringify({
					[MM_PARENT]: [
						{
							id: 1,
							type: 'dd47',
							section_tipo: MM_TERM,
							section_id: broader,
							from_component_tipo: MM_PARENT,
						},
					],
				}),
			],
		);
		await indexTerms(refA, []); // a fresh derive under the new chain
		await indexTerms(refA, [term]);
		const liveBack = await slotText(MM_REF, refA, 'relation', MM_BACK);
		const liveIndex = await slotText(MM_REF, refA, 'relation_search', MM_BACK);
		expect(await idsIn(MM_REF, refA, MM_BACK, MM_TERM)).toEqual([term]); // FLOOR: mirrored
		expect(liveIndex).toContain(`"section_id": ${broader}`); // FLOOR: the broader term is indexed
		// the archive holds refA with a STALE back-view (no mirror, no index) and
		// its own note — the slot the overwrite must change
		await sql.unsafe(
			`UPDATE "${TABLE}" SET relation = relation - $3, relation_search = relation_search - $3
			  WHERE section_tipo = $1 AND section_id = $2`,
			[MM_REF, refA, MM_BACK],
		);
		await setNote(refA, 'archived');
		const archive = join(mmScratch, 'hi_index');
		await extractArchive({ sectionTipos: [MM_REF], outDir: archive, mediaRoot });
		// live again: the mirror and its index (the truth the recompute will agree with)
		await sql.unsafe(
			`UPDATE "${TABLE}" SET relation = jsonb_set(relation, ARRAY[$3::text], $4::text::jsonb),
			        relation_search = jsonb_set(COALESCE(relation_search, '{}'::jsonb), ARRAY[$3::text], $5::text::jsonb)
			  WHERE section_tipo = $1 AND section_id = $2`,
			[MM_REF, refA, MM_BACK, liveBack, liveIndex],
		);
		await setNote(refA, 'live');
		const outcome = await restoreArchive({
			archiveDir: archive,
			userId: USER_ID,
			mediaRoot,
			onExistingRecord: 'overwrite',
		});
		await awaitObligationDrains(Date.now() + 10_000);
		// the overwrite RAN: both archived referencers (refA, refB) replaced, and the
		// archive's note landed over the live one
		expect(outcome.records.overwritten).toBe(2);
		expect(await slotText(MM_REF, refA, 'string', MM_NOTE)).toContain('"archived"');
		expect(await idsIn(MM_REF, refA, MM_BACK, MM_TERM)).toEqual([term]); // the live unit, pinned
		// the index paired with it: a broader-term search still finds refA
		expect(await slotText(MM_REF, refA, 'relation_search', MM_BACK)).toBe(liveIndex);
	}, 60_000);
});
