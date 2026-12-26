/**
 * Permanent regression gate for SEC7 Wave 4 (AI, RAG, Agent & MCP):
 *   - SEC7-026 / SEC7-028: embed_source records emitted own-config pairs + targetRecords;
 *     GROUP_META_VERSION past gmeta_v1; retrieval fails closed on cross-section rows
 *     lacking targetRecords metadata.
 *   - SEC7-029: contributorSectionTipos unions gated[].sectionTipo; ask_config and indexer
 *     resolve virtual sections via getRealSectionTipo for never-egress checks.
 *   - SEC7-030: path_read.ts omits table on frontierComponentAllowed and passes undefined
 *     sectionId for rsc832; frontier_scope.ts refuses rsc832 without explicit section grant.
 *
 * SEC7-005 / 025 / 027 (the agent loop's RAG tools) are proved by running the loop:
 * agent_loop.test.ts, 'what leaves for a provider is judged before the search'.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildContributorEgressPolicy, buildEgressPolicy } from '../../src/ai/rag/ask_config.ts';
import { type EmbedSourceDeps, resolveEmbedDocs } from '../../src/ai/rag/embed_source.ts';
import { GROUP_META_VERSION } from '../../src/ai/rag/indexer.ts';
import { __test as retrievalTest } from '../../src/ai/rag/retrieval.ts';
import { TM_NOTES_SECTION_TIPO, TM_NOTES_TEXT } from '../../src/core/concepts/section.ts';
import { updateMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { createPathReadScope, readPathValues } from '../../src/core/identify/path_read.ts';
import { buildDataItem } from '../../src/core/resolve/component_data.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { frontierRecordAllowed } from '../../src/core/security/frontier_scope.ts';
import {
	getRecordComponentPermission,
	type Principal,
} from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { createTmNote } from '../../src/core/tm_record/tm_note_create.ts';
import { sweepActivityRows } from '../helpers/activity_rows.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { type Grant, profileIdentities } from '../helpers/profile_identities.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';
import {
	clearTmNoteCaches,
	installTmNoteFixture,
	mintTmRow,
	removeTmNoteFixture,
	resolveTmNoteIdentities,
	TM_NOTE_SECTION,
	TM_NOTE_TM_LIST,
	trackTmNoteRecord,
} from '../helpers/tm_note_fixture.ts';

const ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7 Wave 4 — AI, RAG, Agent & MCP hardening', () => {
	test('SEC7-005: the assistant door gives the loop its embed charge (a source pin: no gate runs the door with a searching model)', () => {
		expect(read('src/core/api/handlers/dd_mcp_api.ts')).toContain(
			'chargeEmbed: (toolName) => chargeAiSpend(principal,',
		);
	});

	test('SEC7-026/028: resolveEmbedDocs captures emitted own-config pairs and non-host targetRecords, and GROUP_META_VERSION moved past gmeta_v1', async () => {
		expect(GROUP_META_VERSION).toBe('gmeta_v3');
		const deps: EmbedSourceDeps = {
			resolveMatrixTable: async () => 'matrix_test',
			readRecord: async () => ({ section_id: 10, section_tipo: 'test100' }) as never,
			isRelation: async () => true,
			entryUsesLangs: async () => false,
			labelOf: async (t) => t,
			emitDdo: async (_ddo, _map, _rec, _row, _mode, lang, _ctx, emission) => {
				// Simulate an undeclared own-config / inverse-relation child from another section/record.
				emission.items.push(
					buildDataItem('test999', 'test200', 77, 'list', lang, [{ value: 'secret child text' }]),
				);
			},
		};
		const docs = await resolveEmbedDocs(
			{
				sectionTipo: 'test100',
				sectionId: 10,
				groups: [
					{
						id: 'grp',
						ddoMap: [{ tipo: 'test101', section_tipo: 'self', mode: 'list' }],
					},
				],
				langs: ['lg-eng'],
				nolan: 'lg-nolan',
			},
			deps,
		);
		expect(docs).toHaveLength(1);
		expect(docs[0]?.contributors).toEqual([
			{
				componentTipo: 'test101',
				sectionTipos: ['test200'],
				gated: [{ sectionTipo: 'test200', componentTipo: 'test999' }],
				targetRecords: [{ sectionTipo: 'test200', sectionId: 77 }],
			},
		]);
		expect(retrievalTest.contributorTargetRecords({ contributors: docs[0]?.contributors })).toEqual(
			[{ sectionTipo: 'test200', sectionId: 77 }],
		);
		expect(
			retrievalTest.contributorTargetRecords({
				contributors: [{ componentTipo: 'test101', sectionTipos: ['test200'], gated: [] }],
			}),
		).toBeNull();
	});

	test('SEC7-029: contributorSectionTipos unions gated[].sectionTipo and egress policies are virtual-section-aware', async () => {
		const sections = retrievalTest.contributorSectionTipos({
			contributors: [
				{
					componentTipo: 'test101',
					sectionTipos: ['test100'],
					gated: [{ sectionTipo: 'test_forbidden', componentTipo: 'test900' }],
				},
			],
		});
		expect(sections).toEqual(['test100', 'test_forbidden']);

		const cfg = {
			contextTokenBudget: 4000,
			maxOutputTokens: 256,
			allowExternalDefault: true,
			forbiddenSections: new Set(['test_real']),
		};
		const resolveReal = async (t: string) => (t === 'test_virtual' ? 'test_real' : t);
		const policy = buildEgressPolicy(cfg, undefined, resolveReal);
		const contribPolicy = buildContributorEgressPolicy(cfg, resolveReal);
		expect(await policy('test_virtual', 1)).toBe('restricted');
		expect(await policy('test_public', 1)).toBe('public');
		expect(await contribPolicy('test_virtual')).toBe('restricted');
		expect(await contribPolicy('test_public')).toBe('public');
	});
});

/**
 * SEC7-030 on a REAL note. Three identities that differ only in their grants on the notes
 * section; all three may see the history of the change the note annotates, so a reader that
 * asked the note's own path (a grant on nothing) would serve them the text.
 */
describe.if(DB_READY)('SEC7-030: a criterion path that lands on a Time Machine note', () => {
	const TM_ACCESS: Grant[] = [
		[TM_NOTE_SECTION, TM_NOTE_SECTION, 2],
		[TM_NOTE_SECTION, TM_NOTE_TM_LIST, 1],
	];
	const SECTION_GRANT: Grant = [TM_NOTES_SECTION_TIPO, TM_NOTES_SECTION_TIPO, 1];
	const TEXT_GRANT: Grant = [TM_NOTES_SECTION_TIPO, TM_NOTES_TEXT, 1];
	const SEED_GRANTS: Grant[] = [
		['test3', 'test3', 1],
		['test3', 'test80', 1],
	];
	const base = [...SEED_GRANTS, ...TM_ACCESS];
	const identities = profileIdentities('zzwfour', {
		granted: { userId: 975_671, project: 975_679, grants: [...base, SECTION_GRANT, TEXT_GRANT] },
		textOnly: { userId: 975_672, project: 975_679, grants: [...base, TEXT_GRANT] },
		sectionOnly: { userId: 975_673, project: 975_679, grants: [...base, SECTION_GRANT] },
	});
	const NOTE_TEXT = 'zzwfour note text';
	let people: Awaited<ReturnType<typeof identities.install>>;
	let note = 0;
	let seed = 0;
	const createdSubjects: number[] = [];

	beforeAll(async () => {
		await assertTestDatabase('sec7_wave4_ai_rag_egress_acl_native');
		await installTmNoteFixture();
		people = await identities.install();
		const { author } = await resolveTmNoteIdentities();
		const row = await mintTmRow(author.userId, 'zzwfour annotated');
		createdSubjects.push(row.sectionId);
		note = (await createTmNote(author, row.tmRowId)).sectionId;
		trackTmNoteRecord(TM_NOTES_SECTION_TIPO, note);
		const saved = await saveComponentData({
			componentTipo: TM_NOTES_TEXT,
			sectionTipo: TM_NOTES_SECTION_TIPO,
			sectionId: note,
			lang: 'lg-eng',
			changedData: [
				{
					action: 'set_data',
					key: null,
					value: [{ id: 1, lang: 'lg-eng', value: `<p>${NOTE_TEXT}</p>` }],
				} as never,
			],
			userId: author.userId,
		});
		expect(saved.ok).toBe(true);
		seed = await createSectionRecord('test3', author.userId);
		await updateMatrixRecord('matrix_test', 'test3', seed, {
			relation: {
				test80: [
					{
						id: 1,
						type: 'dd151',
						section_tipo: TM_NOTES_SECTION_TIPO,
						section_id: note,
						from_component_tipo: 'test80',
					},
				],
			},
		});
		clearTmNoteCaches();
	}, 60_000);

	afterAll(async () => {
		await assertTestDatabase('sec7_wave4_ai_rag_egress_acl_native: sweep');
		if (seed !== 0) await cleanScratchRecord('test3', seed);
		await sweepActivityRows('test3', [seed]);
		await sweepActivityRows(TM_NOTES_SECTION_TIPO, [note]);
		await sweepActivityRows(TM_NOTE_SECTION, createdSubjects);
		await removeTmNoteFixture();
		await identities.sweep();
	}, 60_000);

	const door = 'gate.sec7_wave4';
	const readNote = (principal: Principal) =>
		readPathValues(
			{ sectionTipo: 'test3', sectionId: seed },
			[
				{ section_tipo: 'test3', component_tipo: 'test80' },
				{ section_tipo: TM_NOTES_SECTION_TIPO, component_tipo: TM_NOTES_TEXT },
			],
			{ lang: 'lg-eng', scope: createPathReadScope({ door, principal }) },
		);

	test('the record: refused without a grant on the notes section, allowed with one', async () => {
		const allowed = (principal: Principal) =>
			frontierRecordAllowed({ principal, surface: 'door', door }, TM_NOTES_SECTION_TIPO, note);
		expect(await allowed(people.textOnly)).toBe(false);
		expect(await allowed(people.granted)).toBe(true);
		expect(await allowed(people.sectionOnly)).toBe(true);
	});

	test('the text: read only with a grant on the section AND on the text', async () => {
		expect(JSON.stringify(await readNote(people.granted))).toContain(NOTE_TEXT);
		expect(await readNote(people.textOnly), 'no grant on the section').toBeNull();
		// The two shortcuts the component step must not take: the notes table's public list,
		// and the note's own (Time Machine) path, which this identity would pass.
		expect(
			await getRecordComponentPermission(
				people.sectionOnly,
				TM_NOTES_SECTION_TIPO,
				TM_NOTES_TEXT,
				note,
			),
		).toBe(1);
		expect(await readNote(people.sectionOnly), 'no grant on the text').toBeNull();
	});
});
