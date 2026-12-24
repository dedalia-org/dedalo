/**
 * THE IDENTIFY DOORS NEVER QUOTE A RECORD OUTSIDE THE CALLER'S PROJECTS —
 * driven through the PRODUCTION record-scope defaults (RCY-428).
 *
 * Every other identify gate injects the scope seam OPEN (`scopeRecords:
 * async (records) => records`, `filterAccessible: allowOnly(...)`) so its
 * scoring rules can be tested as pure logic, and the one gate that drives the
 * real defaults (identify_query_budget_native) builds its whole corpus INSIDE
 * the reader's project — it counts statements, so a mutant that drops the ACL
 * probe lowers the count and passes. Nothing asserted the OUTCOME: a record in
 * the same section but in ANOTHER project is absent from what a non-admin gets.
 * The pool query's projects filter is not enough on its own (match.ts: shared
 * vocabulary tables are exempt, and it ignores the section grant), so the
 * per-record scope is the guarantee, and this is its gate.
 *
 * Here the seams the scope does NOT depend on are injected (the profile — no
 * ontology descriptor may be written; the image encoder and the vector store;
 * the neighbour finder), and the scope seams are the production ones:
 *   - find_matches: `runMatches: findMatches` with its default
 *     `filterAccessible` (`filterReadableRecords`);
 *   - identify_by_image: `filterAccessible: aclFilterCandidates` on the hits and
 *     `scopeRecords: scopeRecordHits` on the Type records the answer quotes;
 *   - get_proposals: `proposeElements` with its default access filter on the
 *     voting neighbours, `proposeFromVision` with its own on the seed whose photograph
 *     is sent (RDA-1747), and (RCZ-290) the multi-hop target's `open_records`
 *     through `scopeRecords: scopeRecordHits`;
 *   - resolve_type_link (RCZ-290): `defaultTypeLinkDeps` whole but the profile and
 *     the label component — the typed-id check (`check_type_id`), the member
 *     survey and the Type survey each through `scopeRecords: scopeRecordHits`.
 * Each leg runs as the synthetic non-admin reader (one project) and as root,
 * whose answer CONTAINS the out-of-project record — the control that proves
 * the situation would have shown it.
 *
 * Situation: scratch `test3` records (the reader's grants: test3 + test92),
 * in the reader's project or in project 1, plus one `test2` record (no grant)
 * in the reader's project — the candidate only the per-record scope refuses —
 * swept after.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { AgentLlmProvider } from '../../src/ai/agent/llm_provider.ts';
import type { CatalogModel } from '../../src/ai/agent/model_catalog.ts';
import { endpointEgress } from '../../src/ai/egress_decision.ts';
import { proposeElements } from '../../src/ai/identify/propose.ts';
import { proposeFromVision } from '../../src/ai/identify/vision.ts';
import type { MultimodalEmbeddingProvider } from '../../src/ai/rag/multimodal_embedding_provider.ts';
import type { Candidate } from '../../src/ai/rag/types.ts';
import type { ApiRequestContext } from '../../src/core/api/dispatch.ts';
import {
	buildFindMatches,
	buildGetProposals,
	buildIdentifyByImage,
	buildResolveTypeLink,
	defaultIdentifyApiDeps,
	defaultIdentifyByImageDeps,
	defaultIdentifyProposalsDeps,
	defaultTypeLinkDeps,
} from '../../src/core/api/handlers/dd_identify_api.ts';
import { addTimeToDateItem } from '../../src/core/concepts/dd_date_time.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { findMatches, IdentifyAccessError } from '../../src/core/identify/match.ts';
import { createPathReadScope, readPathValues } from '../../src/core/identify/path_read.ts';
import type { Criterion, IdentificationProfile } from '../../src/core/identify/types.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	ACL_NON_ADMIN_PROFILE_ID,
	ACL_NON_ADMIN_USER_ID,
	ACL_PROJECT_ID,
	clearAclIdentityCaches,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import {
	cleanScratchRecord,
	createScratchRecord,
	ensureCanonicalTest3,
} from '../helpers/test_data.ts';

const SECTION = 'test3';
/** The one component the reader may read (acl_identity_fixture grants test3 + test3.test92). */
const LINK = 'test92';
const FILTER = 'test101';
/** A project the reader does not hold. */
const FOREIGN_PROJECT = 1;

const READER: Principal = {
	userId: ACL_NON_ADMIN_USER_ID,
	isGlobalAdmin: false,
	isDeveloper: false,
};
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

// find_matches: a seed and two candidates sharing one nonce value.
const MATCH_SEED = 946771;
const MATCH_IN = 946772;
const MATCH_OUT = 946773;
const MATCH_NONCE = { section_tipo: 'dd64', section_id: '946799' };
/**
 * A candidate the POOL admits and only the record scope refuses: a record of
 * `test2` — a section the reader holds no grant on — inside the reader's OWN
 * project (test2's filter is test41). The pool query's projects filter passes it
 * and says nothing about the section grant (match.ts filterReadableRecords).
 */
const OTHER_SECTION = 'test2';
const OTHER_FILTER = 'test41';
const MATCH_UNGRANTED = 946781;
// identify_by_image: two hits; the in-project hit links two Types.
const IMAGE_HIT_IN = 946774;
const TYPE_IN = 946775;
const TYPE_OUT = 946776;
const IMAGE_HIT_OUT = 946777;
// get_proposals: a seed with a gap, two neighbours voting different values.
const PROPOSE_SEED = 946778;
const PROPOSE_IN = 946779;
const PROPOSE_OUT = 946780;
const VOTE_IN = { section_tipo: 'dd64', section_id: '946791' };
const VOTE_OUT = { section_tipo: 'dd64', section_id: '946792' };

// resolve_type_link (RCZ-290): a foreign member linking a Type only it carries.
const TL_MEMBER_OUT = 946811;
const TL_TYPE_VIA_OUT = 946812;
// get_proposals multi-hop (RCZ-290): a seed linking an in-project and a foreign record.
const MH_SEED = 946813;
const MH_LINK_IN = 946814;
const MH_LINK_OUT = 946815;
const MH_VOTE = { section_tipo: 'dd64', section_id: '946816' };

/**
 * SEC7-129: the pool's window filled by a section the reader may not read. More `test2`
 * records than the cap's window (cap + 2) share a value with the seed, and sort before the
 * one readable match. The reader's profile grants the COMPONENT there and not the section
 * (`withComponentGrantOnly`): the search keys each filter leaf on the component grant, so
 * only the pool's own list of sections keeps those records out of the window.
 */
const CROWD_CAP = 1;
const CROWD_NONCE = { section_tipo: 'dd64', section_id: '946798' };
const CROWD_HIDDEN = [946821, 946822, 946823, 946824];
const CROWD_SEED = 946825;
const CROWD_IN = 946826;

/**
 * RDA-1654: one `test3` date component per date_mode, a value of it, and one that does not
 * agree. The seed and the candidate hold the first, `DATE_APART` the second.
 */
const DATE_SEED = 946831;
const DATE_SAME = 946832;
const DATE_APART = 946833;
const DATE_CASES = [
	{
		mode: 'date',
		tipo: 'test145',
		same: { start: { year: 1628 } },
		apart: { start: { year: 1700 } },
	},
	{
		mode: 'range',
		tipo: 'test172',
		same: { start: { year: 1628 }, end: { year: 1630 } },
		apart: { start: { year: 1700 }, end: { year: 1710 } },
	},
	{
		mode: 'period',
		tipo: 'test173',
		same: { period: { year: 5, month: 3 } },
		apart: { period: { year: 9 } },
	},
	{ mode: 'time', tipo: 'test174', same: { start: { hour: 14 } }, apart: { start: { hour: 16 } } },
] as const;

const ALL_IDS = [
	CROWD_SEED,
	CROWD_IN,
	DATE_SEED,
	DATE_SAME,
	DATE_APART,
	TL_MEMBER_OUT,
	TL_TYPE_VIA_OUT,
	MH_SEED,
	MH_LINK_IN,
	MH_LINK_OUT,
	MATCH_SEED,
	MATCH_IN,
	MATCH_OUT,
	IMAGE_HIT_IN,
	TYPE_IN,
	TYPE_OUT,
	IMAGE_HIT_OUT,
	PROPOSE_SEED,
	PROPOSE_IN,
	PROPOSE_OUT,
];

function linkCriterion(id: string, path: Criterion['path']): Criterion {
	return {
		id,
		label: id,
		path,
		role: 'identifying',
		weight: 1,
		mode: 'same_locator',
		required: false,
	};
}

function profile(
	id: string,
	criteria: Criterion[],
	typeSectionTipo: string | null = null,
): IdentificationProfile {
	return {
		id,
		label: id,
		sectionTipos: [SECTION],
		typeSectionTipo,
		previewComponent: null,
		criteria,
		thresholds: { sameType: 0.9, candidate: 0.5 },
		exactSetIdentity: false,
	};
}

const OWN_LINK = [{ section_tipo: SECTION, component_tipo: LINK }];
const MATCH_PROFILE: IdentificationProfile = {
	...profile('scope_match', [linkCriterion('link', OWN_LINK)]),
	sectionTipos: [SECTION, OTHER_SECTION],
};
/** A Type is another test3 record, reached through test92 (typeLinkCandidates' rule). */
const TYPE_PROFILE = profile(
	'scope_type',
	[linkCriterion('type', [...OWN_LINK, { section_tipo: SECTION, component_tipo: LINK }])],
	SECTION,
);
const PROPOSE_PROFILE = profile('scope_propose', [linkCriterion('link', OWN_LINK)]);

function projectFilter(projectId: number, filterTipo = FILTER) {
	return [
		{
			id: 1,
			type: 'dd675',
			section_id: String(projectId),
			section_tipo: 'dd153',
			from_component_tipo: filterTipo,
		},
	];
}

function links(targets: { section_tipo: string; section_id: string }[]) {
	return targets.map((target, index) => ({
		id: index + 1,
		type: 'dd151',
		...target,
		from_component_tipo: LINK,
	}));
}

async function record(
	sectionId: number,
	projectId: number,
	linked: { section_tipo: string; section_id: string }[] = [],
): Promise<void> {
	const relation: Record<string, unknown> = { [FILTER]: projectFilter(projectId) };
	if (linked.length > 0) relation[LINK] = links(linked);
	await createScratchRecord(SECTION, sectionId, { relation });
}

const own = (sectionId: number) => ({ section_tipo: SECTION, section_id: String(sectionId) });

beforeAll(async () => {
	if (DB_READY) {
		await ensureCanonicalTest3();
		await installAclIdentityFixture();
		for (const id of ALL_IDS) await cleanScratchRecord(SECTION, id);
		await cleanScratchRecord(OTHER_SECTION, MATCH_UNGRANTED);
		await createScratchRecord(OTHER_SECTION, MATCH_UNGRANTED, {
			relation: {
				[OTHER_FILTER]: projectFilter(ACL_PROJECT_ID, OTHER_FILTER),
				[LINK]: links([MATCH_NONCE]),
			},
		});
		for (const id of CROWD_HIDDEN) {
			await cleanScratchRecord(OTHER_SECTION, id);
			await createScratchRecord(OTHER_SECTION, id, {
				relation: {
					[OTHER_FILTER]: projectFilter(ACL_PROJECT_ID, OTHER_FILTER),
					[LINK]: links([CROWD_NONCE]),
				},
			});
		}
		await record(CROWD_SEED, ACL_PROJECT_ID, [CROWD_NONCE]);
		await record(CROWD_IN, ACL_PROJECT_ID, [CROWD_NONCE]);
		const dated = (which: 'same' | 'apart', range?: object) => ({
			date: Object.fromEntries(
				DATE_CASES.map((one) => {
					const value = one.mode === 'range' && range !== undefined ? range : one[which];
					const item = structuredClone({ id: 1, ...value });
					addTimeToDateItem(item); // the stamp every save writes
					return [one.tipo, [item]];
				}),
			),
		});
		await createScratchRecord(SECTION, DATE_SEED, dated('same'));
		// its span holds the seed's and starts long before it: an overlap all the same
		await createScratchRecord(
			SECTION,
			DATE_SAME,
			dated('same', { start: { year: 1500 }, end: { year: 1650 } }),
		);
		await createScratchRecord(SECTION, DATE_APART, dated('apart'));
		await record(MATCH_SEED, ACL_PROJECT_ID, [MATCH_NONCE]);
		await record(MATCH_IN, ACL_PROJECT_ID, [MATCH_NONCE]);
		await record(MATCH_OUT, FOREIGN_PROJECT, [MATCH_NONCE]);
		await record(IMAGE_HIT_IN, ACL_PROJECT_ID, [own(TYPE_IN), own(TYPE_OUT)]);
		await record(TYPE_IN, ACL_PROJECT_ID);
		await record(TYPE_OUT, FOREIGN_PROJECT);
		await record(IMAGE_HIT_OUT, FOREIGN_PROJECT);
		await record(PROPOSE_SEED, ACL_PROJECT_ID);
		await record(PROPOSE_IN, ACL_PROJECT_ID, [VOTE_IN]);
		await record(PROPOSE_OUT, FOREIGN_PROJECT, [VOTE_OUT]);
		await record(TL_TYPE_VIA_OUT, ACL_PROJECT_ID);
		await record(TL_MEMBER_OUT, FOREIGN_PROJECT, [own(TL_TYPE_VIA_OUT)]);
		await record(MH_LINK_IN, ACL_PROJECT_ID);
		await record(MH_LINK_OUT, FOREIGN_PROJECT);
		await record(MH_SEED, ACL_PROJECT_ID, [own(MH_LINK_IN), own(MH_LINK_OUT)]);
	}
}, 60_000);

afterAll(async () => {
	if (DB_READY) {
		for (const id of ALL_IDS) await cleanScratchRecord(SECTION, id);
		await cleanScratchRecord(OTHER_SECTION, MATCH_UNGRANTED);
		for (const id of CROWD_HIDDEN) await cleanScratchRecord(OTHER_SECTION, id);
		await removeAclIdentityFixture();
	}
}, 60_000);

const rqo = (options: Record<string, unknown>): Rqo => ({ options }) as unknown as Rqo;
const ctx = (principal: Principal): ApiRequestContext =>
	({
		requestId: 'identify_scope_native',
		clientIp: '127.0.0.1',
		session: null,
		csrfCandidate: null,
		principal,
	}) as ApiRequestContext;

/** The answer's `data`, asserted to be a success first. */
function dataOf(result: unknown): Record<string, unknown> {
	const { body } = result as { body: { ok?: boolean; data?: Record<string, unknown> } };
	expect(body.ok, JSON.stringify(result).slice(0, 400)).toBe(true);
	return body.data ?? {};
}

const idsOf = (rows: unknown): number[] =>
	((rows as { section_id: number }[] | undefined) ?? []).map((row) => Number(row.section_id));

/* ── find_matches ─────────────────────────────────────────────────────────── */

const findMatchesAs = (principal: Principal) =>
	buildFindMatches({
		...defaultIdentifyApiDeps(),
		loadProfile: async () => MATCH_PROFILE,
		resolveThumbs: async () => new Map(),
	})(rqo({ section_tipo: SECTION, section_id: MATCH_SEED }), ctx(principal));

/* ── identify_by_image ────────────────────────────────────────────────────── */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString(
	'base64',
);

function imageHit(sectionId: number, distance: number): Candidate {
	return {
		sectionTipo: SECTION,
		sectionId,
		componentTipo: LINK,
		lang: 'lg-nolan',
		chunkIndex: 0,
		sourceText: 'a coin',
		sourceKind: 'image_visual',
		modality: 'image',
		egressClass: 'public',
		parentKey: `${SECTION}_${sectionId}`,
		chunkMeta: { contributors: [{ componentTipo: LINK, sectionTipos: [SECTION], gated: [] }] },
		distance,
	};
}

const fakeEncoder: MultimodalEmbeddingProvider = {
	embedImage: async () => [[1, 0, 0]],
	embedTextForImageSearch: async () => [],
	dimension: () => 3,
	model: () => 'fake-multimodal',
	provider: () => 'local',
	egress: () => endpointEgress(''),
};

const identifyByImageAs = (principal: Principal) => {
	const production = defaultIdentifyByImageDeps();
	return buildIdentifyByImage({
		...production,
		ragEnabled: () => true,
		mediaEnabled: () => true,
		config: () => ({ ...production.config(), mediaEnabled: true, imageEgressPolicy: 'local_only' }),
		buildProvider: () => fakeEncoder,
		queryImagePartition: async () => [imageHit(IMAGE_HIT_IN, 0.1), imageHit(IMAGE_HIT_OUT, 0.2)],
		labelComponent: async () => null,
		loadProfile: async () => TYPE_PROFILE,
		requireToolGrant: async () => {},
		chargeVision: async () => {},
	})(rqo({ image: PNG, section_tipo: SECTION }), ctx(principal));
};

/* ── get_proposals ────────────────────────────────────────────────────────── */

const getProposalsAs = (principal: Principal) =>
	buildGetProposals({
		...defaultIdentifyProposalsDeps(),
		loadProfile: async () => PROPOSE_PROFILE,
		// The neighbours are handed in (no vector store); their ACCESS is proposeElements'
		// own default filter — the seam under test.
		runNeighbourVote: (input) =>
			proposeElements({
				...input,
				findNeighbours: async () => ({
					source: 'structural',
					reason: 'injected neighbours (identify_scope_native)',
					neighbours: [
						{ sectionTipo: SECTION, sectionId: PROPOSE_IN, weight: 1, thumbUrl: null },
						{ sectionTipo: SECTION, sectionId: PROPOSE_OUT, weight: 1, thumbUrl: null },
					],
				}),
			}),
	})(rqo({ section_tipo: SECTION, section_id: PROPOSE_SEED }), ctx(principal));

/** One vision proposal, over a fake model and photograph: `reached` says what was asked of them. */
async function visionProposalAs(principal: Principal, sectionId: number) {
	const reached: string[] = [];
	const provider: AgentLlmProvider = {
		name: 'fake',
		createTurn: async () => {
			reached.push('model');
			return { text: '[]', tool_uses: [], stop_reason: 'end_turn' };
		},
	};
	const model: CatalogModel = {
		id: 'house-vision',
		label: 'House vision model',
		provider: 'openai_compatible',
		model: 'm',
		endpoint: 'http://127.0.0.1:1/v1',
		egress: 'local',
		vision: true,
	};
	const outcome = await buildGetProposals({
		...defaultIdentifyProposalsDeps(),
		loadProfile: async () => ({ ...PROPOSE_PROFILE, previewComponent: LINK }),
		requireToolGrant: async () => {},
		chargeVision: async () => {},
		// The model and the photograph are handed in; the record gate before them is
		// proposeFromVision's own default filter — the seam under test.
		runVision: (input) =>
			proposeFromVision({
				...input,
				resolveModel: async () => ({ ok: true, model, provider }),
				resolveVocabulary: async () => [
					{ key: 'one', label: 'one', value: { kind: 'locators', locators: [VOTE_IN] } },
				],
				extractImage: async () => {
					reached.push('photograph');
					return {
						base64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70]).toString('base64'),
						quality: 'default',
						thumbPath: '/thumb/1.jpg',
						thumbUrl: 'media/thumb/1.jpg',
						width: 8,
						height: 6,
						bytesHash: 'hash',
					};
				},
			}),
	})(
		rqo({ section_tipo: SECTION, section_id: sectionId, source: 'vision_model' }),
		ctx(principal),
	).then(
		() => 'answered',
		(error: { code?: string }) => error.code,
	);
	return { outcome, reached };
}

/* ── resolve_type_link (RCZ-290) ──────────────────────────────────────────── */

const resolveTypeLinkAs = (principal: Principal, options: Record<string, unknown>) =>
	buildResolveTypeLink({
		...defaultTypeLinkDeps(),
		loadProfile: async () => TYPE_PROFILE,
		labelComponent: async () => null,
	})(rqo({ section_tipo: SECTION, ...options }), ctx(principal));

/* ── get_proposals, a MULTI-HOP target (RCZ-290) ──────────────────────────── */

/** A criterion two hops deep: the value lives on the record the seed links through test92. */
const MULTI_HOP_PROFILE = profile('scope_multi_hop', [
	linkCriterion('deep', [...OWN_LINK, { section_tipo: SECTION, component_tipo: LINK }]),
]);

const multiHopProposalsAs = (principal: Principal) =>
	buildGetProposals({
		...defaultIdentifyProposalsDeps(),
		loadProfile: async () => MULTI_HOP_PROFILE,
		// The VOTE is handed in (not under test here); the target's open_records are read
		// and scoped by the production deps — the seam under test.
		runNeighbourVote: async () => ({
			seed: { sectionTipo: SECTION, sectionId: MH_SEED },
			profileId: MULTI_HOP_PROFILE.id,
			neighbourSource: 'structural',
			neighbourSourceReason: 'injected vote (identify_scope_native)',
			neighboursConsidered: 1,
			proposals: [
				{
					criterionId: 'deep',
					label: 'deep',
					role: 'identifying',
					votes: 1,
					voters: 1,
					evidence: [],
					confidence: 1,
					kind: 'categorical',
					display: 'deep',
					value: { kind: 'locators', locators: [MH_VOTE] },
					distribution: [],
				},
			],
			skipped: [],
		}),
	})(rqo({ section_tipo: SECTION, section_id: MH_SEED }), ctx(principal));

/** Run `work` while the reader's profile also grants `test2.test92`, without `test2` itself. */
async function withComponentGrantOnly<T>(work: () => Promise<T>): Promise<T> {
	await assertTestDatabase('identify_scope_native withComponentGrantOnly');
	const profileRow = "section_tipo = 'dd234' AND section_id = $1";
	const [before] = (await sql.unsafe(
		`SELECT misc::text AS misc FROM matrix_profiles WHERE ${profileRow}`,
		[ACL_NON_ADMIN_PROFILE_ID],
	)) as { misc: string }[];
	const setMisc = async (misc: string) => {
		await sql.unsafe(`UPDATE matrix_profiles SET misc = $2::text::jsonb WHERE ${profileRow}`, [
			ACL_NON_ADMIN_PROFILE_ID,
			misc,
		]);
		clearAclIdentityCaches();
	};
	const misc = JSON.parse(before?.misc ?? '{}') as { dd774: object[] };
	const grant = { id: 99, tipo: LINK, section_tipo: OTHER_SECTION, value: 1 };
	await setMisc(JSON.stringify({ ...misc, dd774: [...misc.dd774, grant] }));
	try {
		return await work();
	} finally {
		await setMisc(before?.misc ?? '{}');
	}
}

describe.if(DB_READY)('identify doors: the production record scope (RCY-428)', () => {
	test('find_matches: an out-of-project candidate and one in an ungranted section are absent for the reader; root sees both', async () => {
		const reader = dataOf(await findMatchesAs(READER));
		const root = dataOf(await findMatchesAs(ROOT));
		// the controls: the situation does put both in front of a caller who may read them
		expect(idsOf(root.results)).toEqual(expect.arrayContaining([MATCH_OUT, MATCH_UNGRANTED]));
		expect(idsOf(reader.results)).toContain(MATCH_IN); // the reader does score
		const body = JSON.stringify(reader);
		for (const hidden of [MATCH_OUT, MATCH_UNGRANTED]) {
			expect(idsOf(reader.results)).not.toContain(hidden);
			expect(body).not.toContain(String(hidden));
		}
	}, 30_000);

	test('find_matches: an ungranted section never fills the pool window of the readable one (SEC7-129)', async () => {
		const crowd = (principal: Principal) =>
			findMatches({
				profile: MATCH_PROFILE,
				seed: { sectionTipo: SECTION, sectionId: CROWD_SEED },
				principal,
				poolCap: CROWD_CAP,
			});
		// the control: for a caller who reads both sections the hidden ones do fill the window
		const root = await crowd(ROOT);
		expect(root.results.map((row) => row.sectionTipo)).toEqual([OTHER_SECTION]);
		expect(root.moreAvailable).toBe(true);
		const reader = await withComponentGrantOnly(() => crowd(READER));
		expect(reader.results.map((row) => row.sectionId)).toEqual([CROWD_IN]);
		expect(reader.moreAvailable).toBe(false);
	}, 30_000);

	for (const { mode, tipo } of DATE_CASES) {
		for (const required of [false, true]) {
			test(`find_matches: a ${required ? 'required ' : ''}date_overlap criterion on a '${mode}' date finds its match (RDA-1654)`, async () => {
				const report = await findMatches({
					profile: profile('dates', [
						{
							...linkCriterion('dated', [{ section_tipo: SECTION, component_tipo: tipo }]),
							mode: 'date_overlap',
							required,
						},
					]),
					seed: { sectionTipo: SECTION, sectionId: DATE_SEED },
					principal: ROOT,
				});
				const agreeing = report.results.filter((row) => row.outcomes[0]?.agreed === true);
				expect(agreeing.map((row) => row.sectionId)).toContain(DATE_SAME);
				expect(agreeing.map((row) => row.sectionId)).not.toContain(DATE_APART);
			}, 30_000);
		}
	}

	test('identify_by_image: neither an out-of-project hit nor an out-of-project Type is quoted', async () => {
		const reader = dataOf(await identifyByImageAs(READER));
		const root = dataOf(await identifyByImageAs(ROOT));
		const typesOf = (data: Record<string, unknown>) =>
			((data.results as { section_id: number; types: { section_id: number }[] }[]) ?? [])
				.filter((row) => row.section_id === IMAGE_HIT_IN)
				.flatMap((row) => row.types.map((type) => type.section_id));
		// the controls: root gets both hits and both Types
		expect(idsOf(root.results)).toEqual(expect.arrayContaining([IMAGE_HIT_IN, IMAGE_HIT_OUT]));
		expect(typesOf(root)).toEqual(expect.arrayContaining([TYPE_IN, TYPE_OUT]));
		// the reader: the in-project hit and Type only
		expect(idsOf(reader.results)).toEqual([IMAGE_HIT_IN]);
		expect(typesOf(reader)).toEqual([TYPE_IN]);
		const body = JSON.stringify(reader);
		expect(body).not.toContain(String(IMAGE_HIT_OUT));
		expect(body).not.toContain(String(TYPE_OUT));
	}, 30_000);

	test('resolve_type_link: a typed id of an out-of-project Type is not_found for the reader; root finds it (RCZ-290)', async () => {
		const typeRecord = async (principal: Principal, id: number) =>
			dataOf(await resolveTypeLinkAs(principal, { check_type_id: id })).type_record as {
				exists: boolean;
				reason: string;
				label: unknown;
			};
		expect(await typeRecord(ROOT, TYPE_OUT)).toMatchObject({ exists: true }); // the control
		expect(await typeRecord(READER, TYPE_IN)).toMatchObject({ exists: true }); // the reader does check
		expect(await typeRecord(READER, TYPE_OUT)).toMatchObject({
			exists: false,
			reason: 'not_found',
			label: null,
		});
	}, 30_000);

	test('resolve_type_link: the survey neither reads an out-of-project member nor quotes an out-of-project Type (RCZ-290)', async () => {
		const survey = async (principal: Principal) =>
			dataOf(
				await resolveTypeLinkAs(principal, {
					records: [own(IMAGE_HIT_IN), own(TL_MEMBER_OUT)],
				}),
			);
		const typeIds = (data: Record<string, unknown>) => idsOf(data.existing_types).sort();
		const root = await survey(ROOT);
		const reader = await survey(READER);
		// the controls: root surveys both members and sees all three Types
		expect(root.members_surveyed).toBe(2);
		expect(typeIds(root)).toEqual([TYPE_IN, TYPE_OUT, TL_TYPE_VIA_OUT].sort());
		// the reader: one member; its out-of-project Type dropped, and the in-project Type
		// only the foreign member links never surveyed
		expect(reader.members_surveyed).toBe(1);
		expect(typeIds(reader)).toEqual([TYPE_IN]);
		const body = JSON.stringify(reader);
		for (const hidden of [TYPE_OUT, TL_TYPE_VIA_OUT, TL_MEMBER_OUT]) {
			expect(body).not.toContain(String(hidden));
		}
	}, 30_000);

	test('get_proposals: a multi-hop target offers only the in-project linked record to open; root gets both (RCZ-290)', async () => {
		const openRecords = async (principal: Principal) => {
			const data = dataOf(await multiHopProposalsAs(principal));
			const proposals = data.proposals as { target: { open_records: unknown } }[];
			expect(proposals.length).toBe(1);
			return idsOf(proposals[0]?.target.open_records).sort();
		};
		expect(await openRecords(ROOT)).toEqual([MH_LINK_IN, MH_LINK_OUT].sort()); // the control
		expect(await openRecords(READER)).toEqual([MH_LINK_IN]);
		expect(JSON.stringify(dataOf(await multiHopProposalsAs(READER)))).not.toContain(
			String(MH_LINK_OUT),
		);
	}, 30_000);

	test('get_proposals: the photograph of an out-of-project record reaches no vision model; root’s does (RDA-1747)', async () => {
		const asked = ['photograph', 'model'];
		expect(await visionProposalAs(READER, MH_LINK_OUT)).toEqual({
			outcome: 'perm.denied',
			reached: [],
		});
		expect(await visionProposalAs(ROOT, MH_LINK_OUT)).toEqual({
			outcome: 'answered',
			reached: asked,
		});
		expect(await visionProposalAs(READER, MH_LINK_IN)).toEqual({
			outcome: 'answered',
			reached: asked,
		});
	}, 30_000);

	test('get_proposals: an out-of-project neighbour casts no vote; root counts it', async () => {
		const reader = JSON.stringify(dataOf(await getProposalsAs(READER)));
		const root = JSON.stringify(dataOf(await getProposalsAs(ROOT)));
		expect(root).toContain(VOTE_OUT.section_id); // the control
		expect(reader).toContain(VOTE_IN.section_id); // the reader does get a proposal
		expect(reader).not.toContain(VOTE_OUT.section_id);
		expect(reader).not.toContain(String(PROPOSE_OUT));
	}, 30_000);
});

/**
 * THE MATCHER'S OWN RECORD FILTER, UNMASKED (C9 leftover of RCY-428). The leg
 * above drives find_matches whole, and there FOUR gates stand between a reader
 * and a foreign candidate: the pool query's projects filter, the per-component
 * gate (an ungranted section's criteria are restricted, so it scores nothing),
 * the criterion reader's SEC-12 frontier (path_read.ts drops a landed record
 * the scope refuses), and `findMatches`' default `filterAccessible`
 * (`filterReadableRecords`, the per-record scope). A mutant turning the last
 * into identity stayed GREEN — the others hid it. Defence in depth is the
 * design, so no layer may be another's only proof.
 *
 * Here the three other layers are held OPEN, each through its own seam: the
 * pool hands in the three records (as an exempt vocabulary table would reach
 * it — match.ts says the projects filter is not the guarantee), the component
 * grant answers full read, and the production reader runs with its scope bound
 * to root. `filterAccessible` is the production default: the per-record filter
 * is all that stands, so it is what these legs measure. The open-filter control
 * proves the open situation really quotes both foreign candidates.
 */
describe.if(DB_READY)(
	'findMatches: the default record filter stands alone (other layers held open)',
	() => {
		type Rec = { sectionTipo: string; sectionId: number };
		const openReader = () => {
			const scope = createPathReadScope({ principal: ROOT, door: 'identify_scope_native.open' });
			return (record: Rec, path: Criterion['path']) =>
				readPathValues(record, path, { lang: 'lg-nolan', scope });
		};
		const openPool = async (): Promise<Rec[]> => [
			{ sectionTipo: SECTION, sectionId: MATCH_IN },
			{ sectionTipo: SECTION, sectionId: MATCH_OUT },
			{ sectionTipo: OTHER_SECTION, sectionId: MATCH_UNGRANTED },
		];
		const matchAs = (
			seedId: number,
			filterAccessible?: (principal: Principal, records: readonly Rec[]) => Promise<Rec[]>,
		) =>
			findMatches({
				profile: MATCH_PROFILE,
				seed: { sectionTipo: SECTION, sectionId: seedId },
				principal: READER,
				lang: 'lg-nolan',
				readValues: openReader(),
				findPool: openPool,
				componentGrant: async () => 2,
				...(filterAccessible === undefined ? {} : { filterAccessible }),
			});
		const ids = (report: { results: Rec[] }) =>
			report.results.map((result) => Number(result.sectionId));

		test('CONTROL: with the filter open, the open situation quotes both foreign candidates', async () => {
			const open = await matchAs(MATCH_SEED, async (_principal, records) => [...records]);
			expect(ids(open)).toEqual(expect.arrayContaining([MATCH_IN, MATCH_OUT, MATCH_UNGRANTED]));
		}, 30_000);

		test('the production filter alone drops the out-of-project and the ungranted-section candidate', async () => {
			const report = await matchAs(MATCH_SEED);
			expect(ids(report)).toEqual([MATCH_IN]);
			const body = JSON.stringify(report);
			expect(body).not.toContain(String(MATCH_OUT));
			expect(body).not.toContain(String(MATCH_UNGRANTED));
		}, 30_000);

		test("a seed outside the reader's projects, or in a section they hold no grant on, is a TYPED refusal (IdentifyAccessError)", async () => {
			const refusal = async (seed: Rec) => {
				try {
					await findMatches({
						profile: MATCH_PROFILE,
						seed,
						principal: READER,
						lang: 'lg-nolan',
						readValues: openReader(),
						findPool: openPool,
						componentGrant: async () => 2,
					});
					return null;
				} catch (error) {
					return error;
				}
			};
			// out of project (test3 in project 1), and in the reader's project but in an ungranted section (test2)
			for (const seed of [
				{ sectionTipo: SECTION, sectionId: MATCH_OUT },
				{ sectionTipo: OTHER_SECTION, sectionId: MATCH_UNGRANTED },
			])
				expect({ seed, typed: (await refusal(seed)) instanceof IdentifyAccessError }).toEqual({
					seed,
					typed: true,
				});
		}, 30_000);
	},
);
