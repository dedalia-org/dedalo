/**
 * THE RELATION LINK LAW — two classes, one gate file.
 *
 * RCY-045 — an add_new_element link was built by hand (`{type: 'dd151', …}`),
 * skipping the one relation normalizer. On a component whose
 * `config_relation.relation_type` names another type (the dd96 indexation
 * portals) the '+' link was invisible to every type-keyed reader; a
 * translatable relation's link carried no lang; the cap (`data_limit`) and the
 * monovalue law were never asked. Now relations/save.ts addNewElementLinkLaw
 * routes the link through normalizeRelationInsert, replaces on a monovalue
 * model and judges the cap BEFORE the record is created.
 *   A  dd96 portal: stored `type` is dd96 AND the inverse reader
 *      (findInverseReferences, type dd96) finds the host.
 *   B  data_limit 1 holding 1: refused relation.insert_refused 400, NO target
 *      record created, host bytes unchanged; control (empty host) links.
 *   C  monovalue (component_select): the new link REPLACES the held one.
 *   C′ the same on a TRANSLATABLE select holding another lang's link: still
 *      replaced (a relation key is not lane-sliced — the save door's rule), so
 *      the new link is element 0, the one that is read.
 *   D  translatable relation: the link carries the save's lang.
 *
 * RCY-170 — the set_data re-persist short-circuit (gate 0) compared the
 * ADDRESS only, so a net-new locator sharing a stored target skipped every
 * constraint gate, data_limit included. Gate 0 and the dedup now ask ONE
 * predicate (sameRelationLink: type, tag_id, lang, frame id_key).
 *   E  set_data [X, X+tag_id] on a data_limit-1 portal holding X → refused 400,
 *      stored unchanged; controls: [X] re-persists; [X, Y] held over a limit
 *      tightened after the fact re-persists (no data loss).
 *      E′ a stored link a re-judgement WOULD refuse (off its target sections),
 *      replayed with a string section_id → accepted, bytes kept (gate 0 holds).
 *   F  the batch door, import shape (pairing null), data_limit 1 PER MAIN ITEM:
 *      a frame sharing a stored frame's target but for an item that already
 *      holds another frame is net-new → judged → refused; a frame for an item
 *      that holds none is accepted even when its target is shared (the cap
 *      scope is the frame's own main item, not the slot — review of RCY-170).
 *   G  the CSV append's batch door (validateRelationAppendVerdicts, review-diff
 *      2026-12-17 #12), driven for real: [A, A again, S] onto a portal holding
 *      S — verdicts in input order, A's repeat names A's ACCEPTED value by
 *      reference (duplicateOf toBe), S's repeat names the stored item; the
 *      real merge maps both repeats' ids onto those very items.
 *
 * MUTANTS (each red here, recorded in the commit):
 *   M1 withLinkTo stores `{type:'dd151', …}` raw (old builder)        → A
 *   M2 assertLinkWithinCap skipped                                    → B
 *   M3 monovalue branch appends                                       → C
 *   M4 save door stops passing `lang` (falls to the request data lang) → D
 *   M5 isAlreadyStored back to address-only                           → E, F
 *   M6 isAlreadyStored always false (no re-persist exemption)         → E′
 *   M8 monovalue keeps other-lang links whenever translatable       → C′
 *   M7 cap scope = the slot for a pairing-less frame (capScopeOf → null) → F
 *   M9 the batch door answers a COPY of the matched item as duplicateOf   → G
 *
 * SITUATION: zz scratch caller nodes (TLD zzanl) box-parked under test3's
 * test34 (stored keys of test3 records, reached by no section walk), host +
 * targets are scratch test3 rows; every node, row, TM/activity row the run
 * creates is swept in afterAll.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import {
	validateRelationAppendVerdicts,
	validateRelationInserts,
} from '../../src/core/relations/save.ts';
import { findInverseReferences } from '../../src/core/search/search_related.ts';
import { mergeAppend } from '../../src/core/section/record/append_merge.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

registerSessionCleanup();

const TLD = 'zzanl';
/** component_portal, config_relation.relation_type dd96, targets test3. */
const INDEX_PORTAL = 'zzanl1';
/** component_portal, data_limit 1, targets test3. */
const CAPPED = 'zzanl2';
/** component_select (monovalue), targets test3. */
const MONO = 'zzanl3';
/** component_portal, is_translatable, targets test3. */
const TRANSLATABLE = 'zzanl4';
/** A frame slot (component_dataframe), data_limit 1, targets test3. */
const FRAMED = 'zzanl5';
/** component_select (monovalue), is_translatable, targets test3. */
const MONO_TRANSLATABLE = 'zzanl6';

const HOST = 'test3';
const HOST_ID = 926601;
const TARGETS = [926602, 926603];
/** Never an install default data lang, so leg D cannot pass by falling back to one. */
const SAVE_LANG = ['lg-cat', 'lg-ita', 'lg-fra'].find(
	(lang) => lang !== config.menu.dataLang && lang !== config.lang.dataLangDefault,
) as string;

/** Target records the run's add_new_element saves created (swept). */
const created: number[] = [];

const targetConfig = {
	request_config: [{ sqo: { section_tipo: [{ value: [HOST], source: 'section' }] } }],
};

async function buildNode(
	tipo: string,
	model: string,
	properties: Record<string, unknown>,
	translatable = false,
): Promise<void> {
	await sql.unsafe(
		`INSERT INTO dd_ontology (tipo, parent, model, tld, term, is_model, is_translatable, is_main, properties)
		 VALUES ($1, 'test34', $2, $3, $4::text::jsonb, false, $5, false, $6::text::jsonb)`,
		[
			tipo,
			model,
			TLD,
			JSON.stringify({ 'lg-spa': `scratch link-law caller ${tipo}` }),
			translatable,
			JSON.stringify(properties),
		],
	);
}

function link(
	componentTipo: string,
	sectionId: number,
	id: number,
	extra: Record<string, unknown> = {},
) {
	return {
		id,
		type: 'dd151',
		section_id: sectionId,
		section_tipo: HOST,
		from_component_tipo: componentTipo,
		...extra,
	};
}

async function resetHost(relation: Record<string, unknown[]> = {}): Promise<void> {
	await cleanScratchRecord(HOST, HOST_ID);
	await createScratchRecord(HOST, HOST_ID, { relation });
}

async function stored(componentTipo: string): Promise<Record<string, unknown>[]> {
	const record = await readMatrixRecord('matrix_test', HOST, HOST_ID);
	return ((record?.columns.relation as Record<string, unknown[]> | null)?.[componentTipo] ??
		[]) as Record<string, unknown>[];
}

async function test3RowCount(): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_test WHERE section_tipo = $1`,
		[HOST],
	)) as { n: number }[];
	return rows[0]?.n ?? 0;
}

/** The real save door, as root. Answers the wire status, error code and created id. */
async function save(
	componentTipo: string,
	model: string,
	changedData: Record<string, unknown>[],
	lang = 'lg-nolan',
): Promise<{ status: number; code: string | null; createdId: number | null }> {
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	const dispatched = await dispatchRqo(
		{
			action: 'save',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			source: {
				typo: 'source',
				type: 'component',
				model,
				tipo: componentTipo,
				section_tipo: HOST,
				section_id: HOST_ID,
				mode: 'edit',
				lang,
				action: null,
			},
			data: {
				section_id: HOST_ID,
				section_tipo: HOST,
				tipo: componentTipo,
				lang,
				changed_data: changedData,
			},
		} as never,
		{
			requestId: 'relation_link_law_gate',
			clientIp: '127.0.0.1',
			session,
			csrfCandidate: session?.csrfToken ?? null,
			principal: await resolvePrincipal(-1),
		} as never,
	);
	const body = dispatched.body as {
		error?: { code?: string };
		data?: { created_section_id?: unknown };
	};
	const createdRaw = body.data?.created_section_id;
	const createdId = createdRaw === undefined || createdRaw === null ? null : Number(createdRaw);
	if (createdId !== null) created.push(createdId);
	return { status: dispatched.status, code: body.error?.code ?? null, createdId };
}

const addNew = [{ action: 'add_new_element', id: null, value: HOST }];

async function purge(): Promise<void> {
	await sql.unsafe('DELETE FROM dd_ontology WHERE tld = $1', [TLD]);
	for (const id of [...created, ...TARGETS, HOST_ID]) await cleanScratchRecord(HOST, id);
	await sql.unsafe(
		`DELETE FROM matrix_activity
		 WHERE section_tipo = 'dd542'
		   AND misc->'dd551'->0->'value'->>'section_tipo' = $1
		   AND (misc->'dd551'->0->'value'->>'section_id')::int = ANY($2::int[])`,
		[HOST, [...created, ...TARGETS, HOST_ID]],
	);
	await clearOntologyDerivedCaches();
}

beforeAll(async () => {
	await assertTestDatabase('relation_link_law_native');
	await purge();
	await buildNode(INDEX_PORTAL, 'component_portal', {
		config_relation: { relation_type: 'dd96' },
		source: targetConfig,
	});
	await buildNode(CAPPED, 'component_portal', { data_limit: 1, source: targetConfig });
	await buildNode(MONO, 'component_select', { source: targetConfig });
	await buildNode(TRANSLATABLE, 'component_portal', { source: targetConfig }, true);
	await buildNode(FRAMED, 'component_dataframe', { data_limit: 1, source: targetConfig });
	await buildNode(MONO_TRANSLATABLE, 'component_select', { source: targetConfig }, true);
	await clearOntologyDerivedCaches();
	for (const id of TARGETS) await createScratchRecord(HOST, id);
}, 60000);

afterAll(async () => {
	await purge();
}, 60000);

describe('RCY-045 — the add_new_element link is a relation insert', () => {
	test('A: a dd96 portal stores type dd96, and the inverse reader sees the link', async () => {
		await resetHost();
		const outcome = await save(INDEX_PORTAL, 'component_portal', addNew);
		expect(outcome.code).toBeNull();
		expect(outcome.createdId).not.toBeNull();
		const links = await stored(INDEX_PORTAL);
		expect(links.length).toBe(1);
		expect(links[0]?.type).toBe('dd96');
		expect(links[0]?.from_component_tipo).toBe(INDEX_PORTAL);
		expect(Number(links[0]?.section_id)).toBe(outcome.createdId as number);
		const hits = await findInverseReferences(
			[{ section_tipo: HOST, section_id: outcome.createdId as number, type: 'dd96' }],
			{ limit: false },
		);
		expect(hits.map((hit) => [hit.section_tipo, Number(hit.section_id)])).toContainEqual([
			HOST,
			HOST_ID,
		]);
	}, 60000);

	test('B: the cap refuses BEFORE the create; an empty host links (control)', async () => {
		await resetHost({ [CAPPED]: [link(CAPPED, TARGETS[0] as number, 1)] });
		const before = await test3RowCount();
		const bytes = JSON.stringify(await stored(CAPPED));
		const refused = await save(CAPPED, 'component_portal', addNew);
		expect([refused.status, refused.code]).toEqual([400, 'relation.insert_refused']);
		expect(await test3RowCount()).toBe(before);
		expect(JSON.stringify(await stored(CAPPED))).toBe(bytes);

		await resetHost();
		const granted = await save(CAPPED, 'component_portal', addNew);
		expect(granted.code).toBeNull();
		expect((await stored(CAPPED)).length).toBe(1);
	}, 60000);

	test('C: a monovalue model REPLACES the held link', async () => {
		await resetHost({ [MONO]: [link(MONO, TARGETS[0] as number, 1)] });
		const outcome = await save(MONO, 'component_select', addNew);
		expect(outcome.code).toBeNull();
		const links = await stored(MONO);
		expect(links.map((item) => Number(item.section_id))).toEqual([outcome.createdId as number]);
	}, 60000);

	test('C′: a TRANSLATABLE monovalue relation replaces every held link (not lane-sliced)', async () => {
		await resetHost({
			[MONO_TRANSLATABLE]: [link(MONO_TRANSLATABLE, TARGETS[0] as number, 1, { lang: 'lg-spa' })],
		});
		const outcome = await save(MONO_TRANSLATABLE, 'component_select', addNew, SAVE_LANG);
		expect(outcome.code).toBeNull();
		const links = await stored(MONO_TRANSLATABLE);
		expect(links.map((item) => Number(item.section_id))).toEqual([outcome.createdId as number]);
	}, 60000);

	test("D: a translatable relation's link carries the save lang", async () => {
		await resetHost();
		const outcome = await save(TRANSLATABLE, 'component_portal', addNew, SAVE_LANG);
		expect(outcome.code).toBeNull();
		const links = await stored(TRANSLATABLE);
		expect(links.length).toBe(1);
		expect(links[0]?.lang).toBe(SAVE_LANG);
	}, 60000);
});

describe('RCY-170 — gate 0 asks the link identity, not the address', () => {
	const X = TARGETS[0] as number;
	const Y = TARGETS[1] as number;

	test('E: set_data growing a capped portal through an address-sharing variant is refused', async () => {
		await resetHost({ [CAPPED]: [link(CAPPED, X, 1)] });
		const bytes = JSON.stringify(await stored(CAPPED));
		const refused = await save(CAPPED, 'component_portal', [
			{
				action: 'set_data',
				id: null,
				value: [link(CAPPED, X, 1), link(CAPPED, X, 2, { tag_id: '1' })],
			},
		]);
		expect([refused.status, refused.code]).toEqual([400, 'relation.insert_refused']);
		expect(JSON.stringify(await stored(CAPPED))).toBe(bytes);
	}, 60000);

	test('E″: a net-new link listed BEFORE the stored one is refused all the same (RDA-230)', async () => {
		await resetHost({ [CAPPED]: [link(CAPPED, X, 1)] });
		const bytes = JSON.stringify(await stored(CAPPED));
		const refused = await save(CAPPED, 'component_portal', [
			{ action: 'set_data', id: null, value: [link(CAPPED, Y, 2), link(CAPPED, X, 1)] },
		]);
		expect([refused.status, refused.code]).toEqual([400, 'relation.insert_refused']);
		expect(JSON.stringify(await stored(CAPPED))).toBe(bytes);
		// control: the new one INSTEAD of the stored one is a swap, whatever the cap
		const swapped = await save(CAPPED, 'component_portal', [
			{ action: 'set_data', id: null, value: [link(CAPPED, Y, 2)] },
		]);
		expect(swapped.code).toBeNull();
		expect((await stored(CAPPED)).map((item) => Number(item.section_id))).toEqual([Y]);
	}, 60000);

	test('E control: a pure re-persist passes, even over a limit tightened after the fact', async () => {
		await resetHost({ [CAPPED]: [link(CAPPED, X, 1)] });
		const same = await save(CAPPED, 'component_portal', [
			{ action: 'set_data', id: null, value: [link(CAPPED, X, 1)] },
		]);
		expect(same.code).toBeNull();
		expect((await stored(CAPPED)).length).toBe(1);

		const over = [link(CAPPED, X, 1), link(CAPPED, Y, 2)];
		await resetHost({ [CAPPED]: over });
		// a string-shaped address IS the same record (the locator law's loose section_id)
		const replay = await save(CAPPED, 'component_portal', [
			{
				action: 'set_data',
				id: null,
				value: [link(CAPPED, X, 1), { ...link(CAPPED, Y, 2), section_id: String(Y) }],
			},
		]);
		expect(replay.code).toBeNull();
		expect((await stored(CAPPED)).map((item) => Number(item.section_id))).toEqual([X, Y]);
	}, 60000);

	test('E′: a stored link a re-judgement would refuse is re-persisted, string section_id and all', async () => {
		// test0 is not among CAPPED's target sections: gate 1 refuses it as net-new
		const offTarget = { ...link(CAPPED, 5, 1), section_tipo: 'test0' };
		await resetHost({ [CAPPED]: [offTarget] });
		const bytes = JSON.stringify(await stored(CAPPED));
		const replay = await save(CAPPED, 'component_portal', [
			{ action: 'set_data', id: null, value: [{ ...offTarget, section_id: '5' }] },
		]);
		expect(replay.code).toBeNull();
		expect(JSON.stringify(await stored(CAPPED))).toBe(bytes);
	}, 60000);

	test('E‴: a frame sent to a portal is refused: it would escape the cap (RDA-1787)', async () => {
		await resetHost({ [CAPPED]: [link(CAPPED, X, 1)] });
		const bytes = JSON.stringify(await stored(CAPPED));
		const { id: _id, ...forged } = link(CAPPED, Y, 0, { main_component_tipo: 'test52', id_key: 7 });
		for (const value of [{ ...forged, type: 'dd490' }, forged]) {
			const refused = await save(CAPPED, 'component_portal', [
				{ action: 'insert', id: null, value },
			]);
			expect([refused.status, refused.code]).toEqual([400, 'relation.insert_refused']);
			expect(JSON.stringify(await stored(CAPPED))).toBe(bytes);
			// refused for what it is, not by the cap: a portal without one refuses it too
			const { outcomes } = await validateRelationInserts([value], {
				componentTipo: CAPPED,
				model: 'component_portal',
				hostSectionTipo: HOST,
				hostSectionId: HOST_ID,
				translatable: false,
				lang: 'lg-nolan',
				existingItems: [],
				storedItems: [],
			});
			expect(outcomes[0]?.code).toBe('frame_on_other_model');
		}
		// one an earlier version stored is written back, not lost by an unrelated save
		const old = { ...forged, id: 2, type: 'dd490' };
		await resetHost({ [CAPPED]: [link(CAPPED, X, 1), old] });
		const replay = await save(CAPPED, 'component_portal', [
			{ action: 'set_data', id: null, value: [link(CAPPED, X, 1), old] },
		]);
		expect(replay.code).toBeNull();
		expect((await stored(CAPPED)).length).toBe(2);
	}, 60000);

	test('F: an import frame is judged in ITS main item’s cap scope', async () => {
		const frame = (idKey: number, target: number = X) => ({
			type: 'dd490',
			section_id: target,
			section_tipo: HOST,
			from_component_tipo: FRAMED,
			main_component_tipo: CAPPED,
			id_key: idKey,
		});
		const context = {
			componentTipo: FRAMED,
			model: 'component_dataframe',
			hostSectionTipo: HOST,
			hostSectionId: HOST_ID,
			translatable: false,
			lang: 'lg-nolan',
			// item 1 holds a frame to Y, item 2 a frame to X
			existingItems: [frame(1, Y), frame(2)],
			storedItems: [frame(1, Y), frame(2)],
			pairing: null,
		};
		await resetHost({
			[FRAMED]: [
				{ id: 1, ...frame(1, Y) },
				{ id: 2, ...frame(2) },
			],
		});
		const statuses = async (values: Record<string, unknown>[], over = {}) =>
			(await validateRelationInserts(values, { ...context, ...over })).outcomes.map((outcome) => [
				outcome.status,
				outcome.code ?? null,
			]);
		// a second frame for item 1 (target X is stored, but for item 2): judged → refused
		expect(await statuses([frame(1)])).toEqual([['refused', 'selection_limit']]);
		// item 3 holds no frame: its frame to the shared target X is accepted
		expect(await statuses([frame(3)])).toEqual([['accepted', null]]);
		// the same frame listed before the stored one it would sit beside, in a replace
		// (existing = none): refused, in ITS place of the answer (RDA-230)
		expect(await statuses([frame(1), frame(1, Y), frame(3)], { existingItems: [] })).toEqual([
			['refused', 'selection_limit'],
			['accepted', null],
			['accepted', null],
		]);
		// control: the stored frames themselves re-persist unjudged
		expect(await statuses([frame(1, Y), frame(2)], { existingItems: [] })).toEqual([
			['accepted', null],
			['accepted', null],
		]);
	}, 60000);
});

describe('review-diff #12 — the append batch door pairs a duplicate by reference', () => {
	test('G: [A, A again, S] onto S — verdicts in order, duplicateOf IS the matched item', async () => {
		const [A, S] = TARGETS as [number, number];
		const stored = [{ id: 1, type: 'dd151', section_id: S, section_tipo: HOST }];
		const context = {
			componentTipo: TRANSLATABLE,
			model: 'component_portal',
			hostSectionTipo: HOST,
			hostSectionId: HOST_ID,
			translatable: false,
			lang: 'lg-nolan',
			existingItems: [...stored],
			pairing: null,
		};
		const raws = [
			{ section_id: A, section_tipo: HOST },
			{ section_id: String(A), section_tipo: HOST },
			{ section_id: String(S), section_tipo: HOST },
		];
		const verdicts = await validateRelationAppendVerdicts(raws, context);
		expect(verdicts.map((verdict) => verdict.code ?? 'accepted')).toEqual([
			'accepted',
			'duplicate',
			'duplicate',
		]);
		expect(verdicts[0]?.value).not.toBeNull(); // FLOOR
		expect(verdicts[1]?.duplicateOf).toBe(verdicts[0]?.value);
		expect(verdicts[2]?.duplicateOf).toBe(stored[0]);
		// the real merge, with the real door: both repeats map onto those items
		const result = await mergeAppend({
			policy: 'items',
			family: 'relation',
			stored,
			incoming: raws.map((raw, index) => ({ id: 100 + index, ...raw })),
			lang: 'lg-nolan',
			langSliced: false,
			componentTipo: TRANSLATABLE,
			validateRelation: (items, storedItems) =>
				validateRelationAppendVerdicts(items, { ...context, existingItems: [...storedItems] }),
		});
		const plan = new Map(result.idMapPlan.map((entry) => [entry.incomingId, entry.target]));
		expect(result.items.length).toBe(2);
		const first = plan.get('100');
		expect(first?.kind).toBe('new');
		const firstItem = first?.kind === 'new' ? first.item : undefined;
		const repeat = plan.get('101');
		expect(repeat?.kind === 'new' ? repeat.item : undefined).toBe(firstItem); // …same object
		expect(result.items).toContain(firstItem);
		expect(plan.get('102')).toEqual({ kind: 'existing', id: 1 });
	}, 60000);
});
