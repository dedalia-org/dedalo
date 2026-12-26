/**
 * GATE — THE RELATED-READS FAMILY IS NEVER UNPAGED, AND WEIGHS ITS WORK FIRST
 * (RCY-130; resolve/related_sections.ts, resolve/relation_list.ts,
 * component_text_area/tags_info.ts + emit.ts, WC-2026-12-13-related-feed-bounded).
 *
 * get_tags_info's persons branch and the text_area EDIT emit called
 * buildRelatedSections with `limit:false` — every referencing record × every
 * relation_list column read on the request thread, no page, no notice — while
 * the sibling related_search door was bounded under READ-4. And get_tags_info
 * resolved note marks once per MARK: N copies of one note = N scope probes, N
 * record reads, N copies served.
 *
 * Pinned (ceiling = CLIENT_MAX_LIMIT = 3, ISOLATED_GATE_ENV):
 *   W. WINDOW LAW: buildRelatedSections and buildRelationList refuse
 *      false / 0 / -1 / 1.5 / absent (internal.invariant) — "all" cannot be asked.
 *   F. FEED (get_tags_info persons, the real handler): a host with FOUR
 *      referencing records serves persons of at most THREE and carries ONE
 *      `search.page_clamped`; a host with exactly THREE serves all three and NO
 *      notice (the cut is said exactly when it happened).
 *   E. EMIT (the edit read through dispatchRqo): the same four-record host's
 *      `related_sections` holds three records + the notice; the three-record
 *      host none.
 *   N. NOTES: 40 copies of one note mark + one other note → TWO notes served,
 *      each once.
 *   B. BUDGET (D2 — weighed before the work): the note resolution, the
 *      related cells, the relation-list grid and the persons feed (owner reads, then labels) charge the
 *      request budget BEFORE the work; a budget one unit short refuses with
 *      request.budget_exceeded having done NONE of the charged work (spied:
 *      note/owner record reads, cell resolutions, person labels = 0), the exact
 *      budget serves.
 *   T. TERMS (RCZ-105): index tags resolve each DISTINCT term once (31 locators,
 *      2 terms), charged before the first resolution; one element per stored
 *      locator still.
 *
 * Mutants (each red, run 2026-12-13):
 *   - relatedRecordsFeed without the ceiling slice → F, E red;
 *   - tags_info feed notice dropped → F red; emit notice dropped → E red;
 *   - positiveWindowLimit passes `false` through → W red;
 *   - distinctNoteLocators without the seen-set → N red;
 *   - either chargeRequestBudget removed → B red;
 *   - (RCZ-105) tags_info.terms charge after the resolutions → T red (terms > 0);
 *     the distinct-term map keyed per locator → T red (31 resolutions);
 *   - (review fold) notes charge moved after the loop → B red (note reads > 0);
 *     cells charge moved after the loop → B red (cell resolutions > 0); persons
 *     owner charge after the reads → B red (owner reads > 0); persons label
 *     charge after the labels → B red (labels > 0); buildRelationList charge
 *     after the grid → B red (grid cells > 0), before the grid but after the
 *     prefetch → B red (hit batches > 0), dropped → B red.
 *
 * SITUATION: the `zzrfb` scratch ontology (host section + text_area declaring
 * tags_persons/tags_notes, a referencing section with a persons portal, a title
 * and a relation_list); records seeded by the situation, swept with residue 0.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { isIsolatedGateChild, mirrorIsolatedGate } from '../helpers/isolated_gate.ts';

// ISOLATED GATE (test/helpers/isolated_gate.ts): CLIENT_MAX_LIMIT is read once at
// module load — this file needs it pinned to 3 at boot (ISOLATED_GATE_ENV).
if (!isIsolatedGateChild(import.meta.path)) mirrorIsolatedGate(import.meta.path);
else {
	const { registerSessionCleanup } = await import('../helpers/session_cleanup.ts');
	const { dispatchRqo } = await import('../../src/core/api/dispatch.ts');
	const { componentTextAreaApiActions } = await import(
		'../../src/core/api/handlers/dd_component_text_area_api.ts'
	);
	const { RequestBudget, runWithRequestBudget } = await import(
		'../../src/core/api/request_budget.ts'
	);
	const { buildTagsInfo, NOTE_RESOLUTION_UNITS, TAG_TERM_UNITS } = await import(
		'../../src/core/components/component_text_area/tags_info.ts'
	);
	const { CLIENT_MAX_LIMIT } = await import('../../src/core/concepts/sqo.ts');
	const { DedaloError } = await import('../../src/core/errors/dedalo_error.ts');
	const { buildRelatedSections, RELATED_CELL_UNITS } = await import(
		'../../src/core/resolve/related_sections.ts'
	);
	const relationListModule = await import('../../src/core/resolve/relation_list.ts');
	const { buildRelationList } = relationListModule;
	const matrixModule = await import('../../src/core/db/matrix.ts');
	const termResolverModule = await import('../../src/core/ts_object/term_resolver.ts');
	const { buildTagsPersons, PERSON_LABEL_UNITS, PERSON_OWNER_UNITS } = await import(
		'../../src/core/components/component_text_area/tags_persons.ts'
	);
	const { resolvePrincipal, SUPERUSER_ID } = await import('../../src/core/security/permissions.ts');
	const { createSession, getSession } = await import('../../src/core/security/session_store.ts');
	const { dropSituation, ensureSituation, situation } = await import(
		'../../src/core/test_data/situations/situation.ts'
	);
	const { assertTestDatabase } = await import('../../src/core/test_data/test_database_marker.ts');

	registerSessionCleanup();

	const CEILING = 3;
	const LANG = 'lg-spa';
	const HOST = 'zzrfb1';
	const TEXT = 'zzrfb2';
	const REF = 'zzrfb4';
	const TITLE = 'zzrfb5';
	const PERSONS = 'zzrfb9';
	const HOST_CUT = 1; // four referencing records — one past the ceiling
	const HOST_WHOLE = 2; // exactly the ceiling
	const CUT_REFS = [11, 12, 13, 14];
	const WHOLE_REFS = [21, 22, 23];
	const NOTE_A = 31;
	const NOTE_B = 32;
	const TAG_PORTAL = 'zzrfb14'; // the host's tags_index pointer (RCZ-105)
	/** 30 copies of one index term + one other: TWO distinct term resolutions. */
	const tagLocator = (id: number, sectionId: number) => ({
		id,
		type: 'dd151',
		section_tipo: REF,
		section_id: sectionId,
		from_component_tipo: TAG_PORTAL,
		tag_id: String(id),
	});
	const INDEX_LOCATORS = [
		...Array.from({ length: 30 }, (_, i) => tagLocator(i + 1, NOTE_A)),
		tagLocator(99, NOTE_B),
	];

	const link = (sectionTipo: string, sectionId: number, id = 1) => ({
		id,
		type: 'dd151',
		section_tipo: sectionTipo,
		section_id: sectionId,
		from_component_tipo: PERSONS,
	});
	const noteMark = (tagId: number, sectionId: number) =>
		`[note-a-${tagId}-data:{'section_tipo':'${REF}','section_id':'${sectionId}'}:data]`;
	const NOTES_TEXT = `<p>${Array.from({ length: 40 }, (_, i) => noteMark(i + 1, NOTE_A)).join(' ')} ${noteMark(99, NOTE_B)}</p>`;

	const refRecord = (id: number, hostId: number) => ({
		section_tipo: REF,
		section_id: id,
		columns: {
			string: { [TITLE]: [{ id: 1, lang: 'lg-nolan', value: `ref ${id}` }] },
			relation: { [PERSONS]: [link(HOST, hostId, 1), link(HOST, 900 + id, 2)] },
		},
	});

	const S = situation({
		tld: 'zzrfb',
		name: 'related feed bounded',
		nodes: [
			{ tipo: HOST, model: 'section', parent: 'dd14' },
			{
				tipo: TEXT,
				model: 'component_text_area',
				parent: HOST,
				is_translatable: true,
				properties: {
					tags_notes: {
						[REF]: [{ id: 'title', type: 'text', section_tipo: REF, component_tipo: TITLE }],
					},
					tags_persons: {
						[REF]: [{ state: 'a', section_tipo: REF, component_tipo: PERSONS }],
					},
					tags_index: { tipo: TAG_PORTAL },
				},
			},
			{ tipo: TAG_PORTAL, model: 'component_portal', parent: HOST },
			{ tipo: REF, model: 'section', parent: 'dd14' },
			{ tipo: TITLE, model: 'component_input_text', parent: REF },
			{ tipo: PERSONS, model: 'component_portal', parent: REF },
			{ tipo: 'zzrfb12', model: 'relation_list', parent: REF, relations: [{ tipo: TITLE }] },
		],
		records: [
			{
				section_tipo: HOST,
				section_id: HOST_CUT,
				columns: {
					string: { [TEXT]: [{ id: 1, lang: LANG, value: NOTES_TEXT }] },
					relation: { [TAG_PORTAL]: INDEX_LOCATORS },
				},
			},
			{ section_tipo: HOST, section_id: HOST_WHOLE, columns: { data: {} } },
			...CUT_REFS.map((id) => refRecord(id, HOST_CUT)),
			...WHOLE_REFS.map((id) => refRecord(id, HOST_WHOLE)),
			{
				section_tipo: REF,
				section_id: NOTE_A,
				columns: { string: { [TITLE]: [{ id: 1, lang: 'lg-nolan', value: 'note A' }] } },
			},
			{
				section_tipo: REF,
				section_id: NOTE_B,
				columns: { string: { [TITLE]: [{ id: 1, lang: 'lg-nolan', value: 'note B' }] } },
			},
		],
	});

	async function adminContext(): Promise<Record<string, unknown>> {
		const token = createSession(SUPERUSER_ID, 'zzrfb_admin', true);
		const session = getSession(token) as Record<string, unknown> | null;
		return {
			requestId: 'rcy130',
			clientIp: '127.0.0.1',
			session,
			csrfCandidate: session?.csrfToken ?? null,
			principal: await resolvePrincipal(SUPERUSER_ID),
		};
	}

	const codes = (body: unknown) =>
		((body as { notices?: { code: string }[] }).notices ?? []).map((notice) => notice.code);

	/** get_tags_info persons through the real handler. */
	async function tagsInfoPersons(hostId: number): Promise<{ owners: number[]; body: unknown }> {
		const action = componentTextAreaApiActions.get_tags_info;
		if (action === undefined) throw new Error('get_tags_info is not registered');
		const response = await action(
			{
				action: 'get_tags_info',
				dd_api: 'dd_component_text_area_api',
				source: { tipo: TEXT, section_tipo: HOST, section_id: hostId, lang: LANG },
				options: { ar_type: ['person'] },
			} as never,
			(await adminContext()) as never,
		);
		const data = (response.body as { data?: { tags_persons?: { section_id: unknown }[] } }).data;
		const owners = [...new Set((data?.tags_persons ?? []).map((p) => Number(p.section_id)))];
		return { owners: owners.sort((a, b) => a - b), body: response.body };
	}

	/** The text_area's edit read through dispatchRqo: its related_sections records + the notices. */
	async function editRead(hostId: number): Promise<{ records: number[]; body: unknown }> {
		const response = await dispatchRqo(
			{
				action: 'read',
				dd_api: 'dd_core_api',
				source: {
					action: 'get_data',
					model: 'component_text_area',
					tipo: TEXT,
					section_tipo: HOST,
					section_id: hostId,
					mode: 'edit',
					lang: LANG,
				},
			} as never,
			(await adminContext()) as never,
		);
		expect(response.status).toBe(200);
		const items =
			(response.body as { data?: { data?: Record<string, unknown>[] } }).data?.data ?? [];
		const item = items.find((entry) => entry.tipo === TEXT);
		const related = item?.related_sections as { data?: { typo?: string; value?: unknown[] }[] };
		const sections = related?.data?.find((entry) => entry.typo === 'sections');
		const records = ((sections?.value ?? []) as { section_id: unknown }[]).map((l) =>
			Number(l.section_id),
		);
		return { records, body: response.body };
	}

	/** Runs `call` under a budget of `units`; the outcome + how often each spied door was entered. */
	/** Units for the bytes of these few small records and cells (loaded + emitted). */
	const CELL_WEIGHT_ROOM = 500;

	async function weighed(
		units: number,
		call: () => Promise<unknown>,
	): Promise<{
		outcome: string;
		refReads: number;
		refBatches: number;
		cells: number;
		labels: number;
		terms: number;
	}> {
		const reads = spyOn(matrixModule, 'readMatrixRecord');
		const batches = spyOn(matrixModule, 'readMatrixRecordBatchWithin');
		const cells = spyOn(relationListModule, 'resolveCellValue');
		const labels = spyOn(termResolverModule, 'getTermTipos');
		const terms = spyOn(termResolverModule, 'getTermByLocator');
		try {
			const outcome = await refusalOf(() => runWithRequestBudget(new RequestBudget(units), call));
			return {
				outcome,
				refReads: reads.mock.calls.filter((args) => args[1] === REF).length,
				refBatches: batches.mock.calls.filter((args) => args[1] === REF).length,
				cells: cells.mock.calls.length,
				labels: labels.mock.calls.length,
				terms: terms.mock.calls.length,
			};
		} finally {
			terms.mockRestore();
			reads.mockRestore();
			batches.mockRestore();
			cells.mockRestore();
			labels.mockRestore();
		}
	}

	async function refusalOf(call: () => Promise<unknown>): Promise<string> {
		try {
			await call();
		} catch (error) {
			if (error instanceof DedaloError) return error.code;
			throw error;
		}
		return 'served';
	}

	beforeAll(async () => {
		await assertTestDatabase('related_feed_bounded_native');
		expect(CLIENT_MAX_LIMIT, 'the child booted with the pinned ceiling').toBe(CEILING);
		await ensureSituation(S);
	}, 60_000);

	afterAll(async () => {
		expect(await dropSituation(S)).toBe(0);
	});

	describe('RCY-130 — the related-reads family is never unpaged and weighs its work first', () => {
		test('W. a window that means "all" is refused on both builders', async () => {
			const host = [{ section_tipo: HOST, section_id: HOST_CUT }];
			for (const limit of [false, 0, -1, 1.5, undefined]) {
				expect(
					await refusalOf(() =>
						buildRelatedSections(host, { callerTipo: HOST, limit: limit as never }),
					),
					`buildRelatedSections limit ${String(limit)}`,
				).toBe('internal.invariant');
				expect(
					await refusalOf(() => buildRelationList(HOST, HOST_CUT, { limit: limit as never })),
					`buildRelationList limit ${String(limit)}`,
				).toBe('internal.invariant');
			}
			// Control: a real window is served.
			const served = await buildRelatedSections(host, { callerTipo: HOST, limit: 2 });
			expect((served.data[0] as { value: unknown[] }).value).toHaveLength(2);
		}, 30_000);

		test('F. get_tags_info persons: cut at the ceiling + one notice; whole = no notice', async () => {
			const cut = await tagsInfoPersons(HOST_CUT);
			expect(cut.owners).toHaveLength(CEILING);
			expect(cut.owners.every((id) => CUT_REFS.includes(id))).toBe(true);
			expect(codes(cut.body)).toEqual(['search.page_clamped']);
			const whole = await tagsInfoPersons(HOST_WHOLE);
			expect(whole.owners).toEqual(WHOLE_REFS);
			expect(codes(whole.body)).toEqual([]);
		}, 30_000);

		test('E. the edit emit: related_sections cut at the ceiling + the notice; whole = none', async () => {
			const cut = await editRead(HOST_CUT);
			expect(cut.records).toHaveLength(CEILING);
			expect(codes(cut.body)).toContain('search.page_clamped');
			const whole = await editRead(HOST_WHOLE);
			expect(whole.records.sort((a, b) => a - b)).toEqual(WHOLE_REFS);
			expect(codes(whole.body)).not.toContain('search.page_clamped');
		}, 30_000);

		test('N. 40 copies of one note mark + another → two notes, each once', async () => {
			const { tags_info } = await buildTagsInfo(
				['note'],
				{ tipo: TEXT, section_tipo: HOST, section_id: HOST_CUT },
				LANG,
				undefined,
			);
			const notes = (tags_info.tags_notes ?? []) as { data: { section_id: unknown } }[];
			expect(notes.map((note) => Number(note.data.section_id))).toEqual([NOTE_A, NOTE_B]);
		}, 30_000);

		test('B. notes, related cells and persons are charged BEFORE the work (one unit short refuses, nothing read)', async () => {
			const notesCall = () =>
				buildTagsInfo(
					['note'],
					{ tipo: TEXT, section_tipo: HOST, section_id: HOST_CUT },
					LANG,
					undefined,
				);
			const notesCost = 2 * NOTE_RESOLUTION_UNITS;
			const notesShort = await weighed(notesCost - 1, notesCall);
			expect(notesShort.outcome).toBe('request.budget_exceeded');
			expect(notesShort.refReads, 'no note record read before the charge').toBe(0);
			const notesExact = await weighed(notesCost, notesCall);
			expect(notesExact.outcome).toBe('served');
			expect(notesExact.refReads, 'non-vacuity: the notes are read').toBeGreaterThan(0);

			const host = [{ section_tipo: HOST, section_id: HOST_WHOLE }];
			const cellsCall = () => buildRelatedSections(host, { callerTipo: HOST, limit: 10 });
			const cellsCost = WHOLE_REFS.length * 1 * RELATED_CELL_UNITS; // one relation_list column
			const cellsShort = await weighed(cellsCost - 1, cellsCall);
			expect(cellsShort.outcome).toBe('request.budget_exceeded');
			expect(cellsShort.cells, 'no cell resolved before the charge').toBe(0);
			// the rows are weighed before they load (RDA-579): the read price alone buys no cell
			const cellsUnweighed = await weighed(cellsCost, cellsCall);
			expect(cellsUnweighed.outcome).toBe('request.budget_exceeded');
			expect(cellsUnweighed.cells, 'no cell resolved before its row is paid').toBe(0);
			// the resolved cells are weighed as they enter the answer (RDA-044): with the rows
			// paid, some budget resolves a cell and still refuses its place in the response
			let room = 1;
			while ((await weighed(cellsCost + room, cellsCall)).cells === 0) room++;
			expect(room).toBeLessThan(CELL_WEIGHT_ROOM);
			expect((await weighed(cellsCost + room, cellsCall)).outcome).toBe('request.budget_exceeded');
			const cellsExact = await weighed(cellsCost + CELL_WEIGHT_ROOM, cellsCall);
			expect(cellsExact.outcome).toBe('served');
			expect(cellsExact.cells, 'non-vacuity: every cell resolved').toBe(WHOLE_REFS.length);

			// The relation-list grid (read_facade's door): the same cells, charged
			// before the hit prefetch and the cell loop.
			const gridCall = () => buildRelationList(HOST, HOST_WHOLE, { limit: 10 });
			const gridShort = await weighed(cellsCost - 1, gridCall);
			expect(gridShort.outcome).toBe('request.budget_exceeded');
			expect(gridShort.cells, 'no grid cell resolved before the charge').toBe(0);
			expect(gridShort.refBatches, 'no hit record prefetched before the charge').toBe(0);
			const gridUnweighed = await weighed(cellsCost, gridCall);
			expect(gridUnweighed.outcome).toBe('request.budget_exceeded');
			const gridExact = await weighed(cellsCost + CELL_WEIGHT_ROOM, gridCall);
			expect(gridExact.outcome).toBe('served');
			expect(gridExact.cells, 'non-vacuity: every grid cell resolved').toBe(WHOLE_REFS.length);
			expect(gridExact.refBatches, 'non-vacuity: the hits are prefetched').toBe(1);

			// Persons: three owners (21-23) read, four distinct persons labelled
			// (HOST/2 shared by all three, deduped, + 921/922/923).
			const personsCall = () =>
				buildTagsPersons(
					{ [REF]: [{ state: 'a', section_tipo: REF, component_tipo: PERSONS }] },
					{ section_tipo: HOST, section_id: HOST_WHOLE },
					null,
					WHOLE_REFS.map((id) => ({ section_tipo: REF, section_id: id })),
					undefined,
				);
			const ownersCost = WHOLE_REFS.length * PERSON_OWNER_UNITS;
			const personsCost = ownersCost + 4 * PERSON_LABEL_UNITS;
			const ownersShort = await weighed(ownersCost - 1, personsCall);
			expect(ownersShort.outcome).toBe('request.budget_exceeded');
			expect(ownersShort.refReads, 'no owner record read before the charge').toBe(0);
			const labelsShort = await weighed(personsCost - 1, personsCall);
			expect(labelsShort.outcome).toBe('request.budget_exceeded');
			expect(labelsShort.refReads, 'the owners are read (their charge paid)').toBe(3);
			expect(labelsShort.labels, 'no person label resolved before the charge').toBe(0);
			const personsExact = await weighed(personsCost, personsCall);
			expect(personsExact.outcome).toBe('served');
			expect(personsExact.labels, 'non-vacuity: four labels').toBe(4);
		}, 30_000);

		test('T. index tags: each DISTINCT term resolved once, charged before the work (RCZ-105)', async () => {
			let served: unknown;
			const termsCall = async () => {
				served = await buildTagsInfo(
					['index'],
					{ tipo: TEXT, section_tipo: HOST, section_id: HOST_CUT },
					LANG,
					undefined,
				);
			};
			const termsCost = 2 * TAG_TERM_UNITS; // two distinct terms under 31 locators
			const short = await weighed(termsCost - 1, termsCall);
			expect(short.outcome).toBe('request.budget_exceeded');
			expect(short.terms, 'no term resolved before the charge').toBe(0);
			const exact = await weighed(termsCost, termsCall);
			expect(exact.outcome).toBe('served');
			expect(exact.terms, 'each distinct term once').toBe(2);
			const index = (served as { tags_info: { tags_index?: { data: { tag_id?: string } }[] } })
				.tags_info.tags_index;
			// the wire is unchanged: one element per stored locator, in stored order
			expect(index?.map((element) => element.data.tag_id)).toEqual(
				INDEX_LOCATORS.map((locator) => locator.tag_id),
			);
		}, 30_000);
	});
}
