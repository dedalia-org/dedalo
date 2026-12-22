/**
 * Permanent regression gate for SEC7 Wave 4 (AI, RAG, Agent & MCP):
 *   - SEC7-005 / SEC7-025: agent RAG tools gate isRagEnabled(), off-premises embedding egress
 *     (including local chat LLM), and query-embed metering.
 *   - SEC7-026 / SEC7-028: embed_source records emitted own-config pairs + targetRecords;
 *     GROUP_META_VERSION bumped to gmeta_v2; retrieval fails closed on cross-section rows
 *     lacking targetRecords metadata.
 *   - SEC7-027: loop.ts removes restricted_hits_removed oracle, gates forbidden/default-deny
 *     scope pre-query, and applies egress filter pre-limit via retrieval.ts extraFilter.
 *   - SEC7-029: contributorSectionTipos unions gated[].sectionTipo; ask_config and indexer
 *     resolve virtual sections via getRealSectionTipo for never-egress checks.
 *   - SEC7-030: path_read.ts omits table on frontierComponentAllowed and passes undefined
 *     sectionId for rsc832; frontier_scope.ts refuses rsc832 without explicit section grant.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildContributorEgressPolicy, buildEgressPolicy } from '../../src/ai/rag/ask_config.ts';
import { type EmbedSourceDeps, resolveEmbedDocs } from '../../src/ai/rag/embed_source.ts';
import { GROUP_META_VERSION } from '../../src/ai/rag/indexer.ts';
import { contributorSectionTipos, __test as retrievalTest } from '../../src/ai/rag/retrieval.ts';
import { TM_NOTES_SECTION_TIPO } from '../../src/core/concepts/section.ts';
import { buildDataItem } from '../../src/core/resolve/component_data.ts';
import { frontierRecordAllowed } from '../../src/core/security/frontier_scope.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7 Wave 4 — AI, RAG, Agent & MCP hardening', () => {
	test('SEC7-005/025/027: agent loop gates RAG enabled, off-premises embed egress, embed metering, pre-query scope, pre-limit filter, and drops restricted_hits_removed', () => {
		const loop = read('src/ai/agent/loop.ts');
		expect(loop).not.toContain('restricted_hits_removed');
		expect(loop).toContain('isRagEnabled()');
		expect(loop).toContain('chargeEmbed?(');
		expect(loop).toContain('meter?.chargeEmbed?.(name)');
		expect(loop).toContain('embedProvider.egress.offPremises');
		expect(loop).toContain('__unscoped_default__');
		expect(loop).toContain('hitIsPublic(egress,');
		expect(loop).toContain('extraFilter');

		const mcp = read('src/core/api/handlers/dd_mcp_api.ts');
		expect(mcp).toContain('chargeEmbed:');
		expect(mcp).toContain('chargeAiSpend(principal, { door: `${door}.${toolName}`, embeds: 1 })');

		const retrieval = read('src/ai/rag/retrieval.ts');
		expect(retrieval).toContain('extraFilter?: (candidate: Candidate) => Promise<boolean>');
		expect(retrieval).toContain('contributorTargetRecords(');
		expect(retrieval).toContain('hasCrossSection');
	});

	test('SEC7-026/028: resolveEmbedDocs captures emitted own-config pairs and non-host targetRecords, and GROUP_META_VERSION is gmeta_v2', async () => {
		expect(GROUP_META_VERSION).toBe('gmeta_v2');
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
		const sections = contributorSectionTipos({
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
