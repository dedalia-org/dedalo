/**
 * RCY-087 — a group chunk's DECLARED NESTED ddos are gated at their own section.
 *
 * A `rag:<group>` document is composed at index time under the system principal;
 * a nested entry of the group map (`{tipo:'dd812', section_tipo:'dd810',
 * parent:'rsc138'}`) pulls TARGET-section text into the host record's chunk. The
 * human read gates such a declared nested ddo at its declared section
 * (ddoIsAuthorized). The retrieval ACL checked only the host section and the
 * top-level components, so a role denied the nested component still matched the
 * target text lexically and read it as the hit's `snippet`.
 *
 * The law: the indexer records every declared nested pair in
 * `chunk_meta.contributors[].gated`; aclGate requires ddoIsAuthorized on each
 * (all or nothing); a group row without the record (indexed before the law)
 * is withheld from everyone until re-indexed.
 *
 * THE SITUATION (generic `test` TLD, no ontology node): test2 scratch records in
 * the read-door CONTROL persona's project. CONTROL reads test52, holds 0 on
 * test162 (asserted, so the gate cannot pass vacuously). Rows are planted in the
 * real store with the deterministic text provider; every row carries the same
 * lexical token, so the lexical leg matches all of them.
 *     OPEN    nested pair test52 @ test2   — readable
 *     DENIED  nested pair test162 @ test2  — CONTROL holds 0
 *     LEGACY  contributors without `gated` — a pre-law row
 *   CROSS-SECTION pairs (RCZ-291) — the pair's own section decides, not the host's:
 *     CROSS_DENIED   host test3, pair test54 @ test2 — 0 there, 1 on the host
 *     CROSS_OPEN     host test2, pair test54 @ test3 — 1 there, 0 on the host
 *
 * Mutants (red here): the nested check off → CONTROL matches DENIED; a row without
 * `gated` admitted → LEGACY; a pair judged at `candidate.sectionTipo` → both CROSS legs.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { DeterministicHashProvider } from '../../src/ai/rag/embedding_provider.ts';
import { semanticSearch } from '../../src/ai/rag/retrieval.ts';
import type { EmbeddingRow } from '../../src/ai/rag/types.ts';
import { deleteRecordChunks, upsertEmbeddingRows } from '../../src/ai/rag/vector_store.ts';
import {
	getPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	DOOR_CONTROL_USER_ID,
	doorProjectLocator,
	installReadDoorIdentityFixture,
	removeReadDoorIdentityFixture,
} from '../helpers/read_door_identity_fixture.ts';
import { cleanScratchRecord, createScratchRecord } from '../helpers/test_data.ts';

const PRIOR_RAG_ENABLED = process.env.DEDALO_RAG_ENABLED;
process.env.DEDALO_RAG_ENABLED = 'true';
const PRIOR_EMBEDDING_PROVIDER = process.env.DEDALO_RAG_EMBEDDING_PROVIDER;
process.env.DEDALO_RAG_EMBEDDING_PROVIDER = 'deterministic';

const SECTION = 'test2';
const FILTER = 'test41';
const TOP_LEVEL = 'test52'; // CONTROL = 1 — the group's top-level relation stand-in
const READABLE_NESTED = 'test52';
const DENIED_NESTED = 'test162'; // CONTROL = 0
const GROUP_TIPO = 'rag:zznested';
const TOKEN = 'zznestedaclglyph';

const OPEN = 946751;
const DENIED = 946752;
const LEGACY = 946753;
const ALL_IDS = [OPEN, DENIED, LEGACY];

/** A component CONTROL reads on test3 and holds 0 on at test2. */
const CROSS_COMPONENT = 'test54';
const CROSS_DENIED = { host: 'test3', hostFilter: 'test101', pairSection: 'test2', id: 946754 };
const CROSS_OPEN = { host: 'test2', hostFilter: FILTER, pairSection: 'test3', id: 946755 };
const CROSS = [CROSS_DENIED, CROSS_OPEN];

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const textProvider = new DeterministicHashProvider();
let control: Principal;

function contributorsFor(id: number): unknown[] {
	const base = { componentTipo: TOP_LEVEL, sectionTipos: [SECTION] };
	if (id === LEGACY) return [base];
	const nested = id === DENIED ? DENIED_NESTED : READABLE_NESTED;
	return [{ ...base, gated: [{ sectionTipo: SECTION, componentTipo: nested }] }];
}

/**
 * The cross-section rows: same text, the one nested pair on ANOTHER section, reached
 * through the other row's record. A cross-section chunk that does not name the records
 * it was resolved from is withheld from everyone (SEC7-026/028).
 */
function crossRow(cross: (typeof CROSS)[number], embedding: number[]): EmbeddingRow {
	return {
		...groupRow(cross.id, embedding),
		sectionTipo: cross.host,
		componentTipo: 'rag:zzcross',
		chunkMeta: {
			contributors: [
				{
					componentTipo: TOP_LEVEL,
					sectionTipos: [cross.host],
					gated: [{ sectionTipo: cross.pairSection, componentTipo: CROSS_COMPONENT }],
					targetRecords: CROSS.filter((other) => other.host === cross.pairSection).map((other) => ({
						sectionTipo: other.host,
						sectionId: other.id,
					})),
				},
			],
		},
	};
}

function groupRow(sectionId: number, embedding: number[]): EmbeddingRow {
	return {
		sectionTipo: SECTION,
		sectionId,
		componentTipo: GROUP_TIPO,
		lang: 'lg-eng',
		chunkIndex: 0,
		provider: textProvider.name,
		model: textProvider.model,
		dimension: embedding.length,
		embedding,
		sourceHash: `rcy087-${sectionId}`,
		sourceText: `## Mint\nCeca nested target text ${TOKEN}`,
		tokenCount: 6,
		modality: 'text',
		sourceKind: 'text',
		egressClass: 'public',
		parentKey: null,
		chunkMeta: { contributors: contributorsFor(sectionId) },
	};
}

async function sweep(): Promise<void> {
	for (const id of ALL_IDS) {
		await deleteRecordChunks(SECTION, id);
		await cleanScratchRecord(SECTION, id);
	}
	for (const { host, id } of CROSS) {
		await deleteRecordChunks(host, id);
		await cleanScratchRecord(host, id);
	}
}

beforeAll(async () => {
	await assertTestDatabase('rag_group_nested_acl_native');
	await installReadDoorIdentityFixture();
	await sweep();
	for (const id of ALL_IDS) {
		await createScratchRecord(SECTION, id, {
			relation: { [FILTER]: [{ ...doorProjectLocator(), from_component_tipo: FILTER }] },
		});
	}
	for (const { host, hostFilter, id } of CROSS) {
		await createScratchRecord(host, id, {
			relation: { [hostFilter]: [{ ...doorProjectLocator(), from_component_tipo: hostFilter }] },
		});
	}
	const [vector] = await textProvider.embed([`Ceca nested target text ${TOKEN}`]);
	if (!vector) throw new Error('rcy087 fixture: provider returned no vector');
	await upsertEmbeddingRows([
		...ALL_IDS.map((id) => groupRow(id, vector)),
		...CROSS.map((cross) => crossRow(cross, vector)),
	]);
	control = await resolvePrincipal(DOOR_CONTROL_USER_ID);
});

afterAll(async () => {
	await sweep();
	await removeReadDoorIdentityFixture();
	if (PRIOR_RAG_ENABLED === undefined) delete process.env.DEDALO_RAG_ENABLED;
	else process.env.DEDALO_RAG_ENABLED = PRIOR_RAG_ENABLED;
	if (PRIOR_EMBEDDING_PROVIDER === undefined) delete process.env.DEDALO_RAG_EMBEDDING_PROVIDER;
	else process.env.DEDALO_RAG_EMBEDDING_PROVIDER = PRIOR_EMBEDDING_PROVIDER;
});

const idsOf = async (principal: Principal) =>
	(await semanticSearch(principal, TOKEN, 10, [SECTION], 'zznested'))
		.map((hit) => hit.section_id)
		.sort();

describe('RCY-087 — declared nested ddos gate a group chunk', () => {
	test('the situation is real: CONTROL reads the host + top-level component, holds 0 on the denied nested one', async () => {
		expect(await getPermissions(control, SECTION, SECTION)).toBeGreaterThanOrEqual(1);
		expect(await getPermissions(control, SECTION, TOP_LEVEL)).toBeGreaterThanOrEqual(1);
		expect(await getPermissions(control, SECTION, DENIED_NESTED)).toBe(0);
	});

	test('the superuser matches every post-law row (the fixture is searchable) — and never a pre-law one', async () => {
		expect(await idsOf(SUPERUSER)).toEqual([OPEN, DENIED]);
	});

	test('CONTROL matches the readable nested row only: no hit, no snippet, from the denied target component', async () => {
		const hits = await semanticSearch(control, TOKEN, 10, [SECTION], 'zznested');
		expect(hits.map((hit) => hit.section_id)).toEqual([OPEN]);
		expect(hits.every((hit) => hit.section_id !== DENIED)).toBe(true);
	});

	test('a nested pair is judged at ITS section: a grant on the host neither opens nor closes it', async () => {
		// the contrast is live, both ways round
		expect(await getPermissions(control, 'test3', CROSS_COMPONENT)).toBeGreaterThanOrEqual(1);
		expect(await getPermissions(control, 'test2', CROSS_COMPONENT)).toBe(0);
		const crossIds = async (principal: Principal) =>
			(await semanticSearch(principal, TOKEN, 10, ['test2', 'test3'], 'zzcross'))
				.map((hit) => hit.section_id)
				.sort();
		expect(await crossIds(SUPERUSER)).toEqual([CROSS_DENIED.id, CROSS_OPEN.id]);
		expect(await crossIds(control)).toEqual([CROSS_OPEN.id]);
	});

	test('a group row indexed before the law (no `gated` record) is withheld from everyone', async () => {
		expect(await idsOf(SUPERUSER)).not.toContain(LEGACY);
		expect(await idsOf(control)).not.toContain(LEGACY);
	});
});
