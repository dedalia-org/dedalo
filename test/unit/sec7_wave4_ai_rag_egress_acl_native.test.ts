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
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildContributorEgressPolicy, buildEgressPolicy } from '../../src/ai/rag/ask_config.ts';
import { type EmbedSourceDeps, resolveEmbedDocs } from '../../src/ai/rag/embed_source.ts';
import { GROUP_META_VERSION } from '../../src/ai/rag/indexer.ts';
import { __test as retrievalTest } from '../../src/ai/rag/retrieval.ts';
import { TM_NOTES_SECTION_TIPO } from '../../src/core/concepts/section.ts';
import { buildDataItem } from '../../src/core/resolve/component_data.ts';
import { frontierRecordAllowed } from '../../src/core/security/frontier_scope.ts';
import { DB_READY } from '../helpers/db_ready.ts';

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

	test('SEC7-030: path_read omits frontier table and TM notes sectionId', () => {
		const pathRead = read('src/core/identify/path_read.ts');
		expect(pathRead).not.toContain('frontierTable');
		expect(pathRead).toContain(
			'sectionId: record.sectionTipo === TM_NOTES_SECTION_TIPO ? undefined : record.sectionId',
		);
	});

	test.if(DB_READY)(
		'SEC7-030: frontierRecordAllowed refuses TM notes section without an explicit section grant',
		async () => {
			const noGrant = {
				userId: 999_999_942,
				isGlobalAdmin: false,
				isDeveloper: false,
			};
			const allowed = await frontierRecordAllowed(
				{
					principal: noGrant,
					surface: 'door',
					door: 'sec7_wave4_tm_notes_probe',
				},
				TM_NOTES_SECTION_TIPO,
				1,
			);
			expect(allowed).toBe(false);
		},
	);
});
