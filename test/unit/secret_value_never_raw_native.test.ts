/**
 * A SECRET VALUE IS NEVER SERVED RAW (owner ruling D3, 2026-11-30 — RC deep
 * audit RCX-134 read_raw, RCX-136 tool_export dedalo_raw;
 * WC-2026-09-30-password-hash-never-served, addendum 2026-11-30).
 *
 * The resolved read masked dd133; the doors that hand out a STORED SLICE did
 * not: read_raw (component and section) and the dedalo_raw export served the
 * Argon2id hash (or a v6 AES blob) to any profile holding a read grant on
 * (dd128, dd133). The rule now lives at one primitive
 * (security/secret_value.ts) every raw door passes through, keyed on the
 * ontology model's `secretValue` facet.
 *
 * Proven as the STRONGEST principal (root, level 3 everywhere): if root gets
 * the mask, no grant unmasks it. The hash is a fresh sentinel; the assertion
 * is that its bytes appear NOWHERE in any door's answer, and the mask does.
 * The secretValue model set is derived from the descriptor registry: a new
 * secret model fails the census until its door coverage is stated here.
 *
 * THE DOOR SET IS DERIVED (W4 review #5): every READ_DOOR_POSTURE door that can
 * emit component values (component / chokepoint / open / delegates) carries a
 * class here — STORED (it hands out stored slices: a leg below must probe it and
 * register it as it completes; the last test asserts the probed set EQUALS the
 * stored set) or a written reason it never hands out a stored slice. Export legs
 * iterate EXPORT_DATA_FORMATS, so a new format is probed before it ships. The
 * census found one more stored door: the SQO dev console
 * (convert_search_object_to_sql_query) served dd133 to every global admin.
 *
 * A DOOR IS NOT ONE EMISSION (RDA-1618): `read` resolves its columns and also puts a breadcrumb
 * and a fixed filter's clause on the wire straight from the row. So a second census counts the
 * LINES that redact, and each names the leg that read its mask.
 *
 * Situation: the ACL identity fixture's non-admin account on the suite DB, and zzsvr.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import type { ApiRequestContext } from '../../src/core/api/handler_context.ts';
import { readRaw } from '../../src/core/api/handlers/read_raw.ts';
import { allComponentModels } from '../../src/core/components/registry.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo, getModelByTipo } from '../../src/core/ontology/resolver.ts';
import { SECRET_MASK } from '../../src/core/resolve/component_data.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import { ARGON2_OPTIONS } from '../../src/core/security/argon2_params.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { READ_DOOR_POSTURE } from '../../src/core/security/read_door.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import type { ToolActionContext, ToolResponse } from '../../src/core/tools/module.ts';
import { EXPORT_DATA_FORMATS } from '../../src/diffusion/export/grid.ts';
import type { CompileOptions, ParserClassifier } from '../../src/diffusion/plan/compile.ts';
import { compileElementPlan, PlanCompileError } from '../../src/diffusion/plan/compile.ts';
import { compileRdfSection } from '../../src/diffusion/plan/rdf_compile.ts';
import type { ResolveStep } from '../../src/diffusion/plan/types.ts';
import type {
	OntologyIndex,
	RawOntologyNode,
	VirtualDiffusionTree,
	VirtualTreeNode,
} from '../../src/diffusion/plan/virtual_tree.ts';
import { createSvgTagPathMemo } from '../../src/diffusion/resolve/ddo_fns.ts';
import { defaultPublicationValue } from '../../src/diffusion/resolve/default_value.ts';
import { RdfNamespaceTable } from '../../src/diffusion/resolve/rdf_graph_ir.ts';
import { resolveComponentFnAtoms } from '../../src/diffusion/resolve/resolver.ts';
import { readMatrixRecords } from '../../src/diffusion/resolve/selection.ts';
import { handleRequest } from '../../src/server.ts';
import { toolExportGetExportGrid } from '../../tools/tool_export/server/tool_export.ts';
import {
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { engineServerFiles } from '../helpers/door_census.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import { stripComments } from '../helpers/strip_comments.ts';

registerSessionCleanup();

const USERS = 'dd128';
const PASSWORD = 'dd133';

let root!: Principal;
let sentinel = '';
const sqo = () => ({
	section_tipo: [USERS],
	limit: 0,
	offset: 0,
	filter_by_locators: [{ section_tipo: USERS, section_id: String(ACL_NON_ADMIN_USER_ID) }],
});

/** The digest half of the sentinel hash — unique bytes that must leak nowhere. */
function digestOf(hash: string): string {
	return hash.split('$').at(-1) as string;
}

function expectNoLeak(answer: unknown): void {
	const text = JSON.stringify(answer);
	expect(text).not.toContain(digestOf(sentinel));
	expect(text).not.toContain('$argon2');
	expect(text).toContain(SECRET_MASK);
}

async function quietly<T>(run: () => Promise<T>): Promise<T> {
	const warn = console.warn;
	console.warn = () => {};
	try {
		return await run();
	} finally {
		console.warn = warn;
	}
}

/** The postures under which a door can emit component values. */
const VALUE_POSTURES = new Set(['component', 'chokepoint', 'open', 'delegates']);
const RESOLVED =
	'resolved read: resolve/component_data.ts resolveComponentValue masks every secretValue model';
const NO_VALUE = 'emits no component value of a record';
/**
 * Every value-emitting door: 'stored' (probed below) or why it never hands out a
 * stored slice. Derived totality: a new door is red until it is classified.
 */
const SECRET_DOOR_CLASS: Readonly<Record<string, 'stored' | string>> = {
	'dd_core_api:read': 'stored',
	'dd_core_api:read_raw': 'stored',
	'http:GET /dedalo/core/api/v1/raw': 'stored',
	'dd_utils_api:convert_search_object_to_sql_query': 'stored',
	'dd_core_api:start': `${NO_VALUE}: environment + structure context`,
	'dd_core_api:get_element_context': `${NO_VALUE}: one element's structure context`,
	'dd_core_api:get_section_elements_context': `${NO_VALUE}: the search panel's element list`,
	'dd_core_api:get_section_terms': `section_map display terms — ${RESOLVED}`,
	'dd_core_api:get_indexation_grid': 'stored',
	'dd_tools_api:tool_request':
		'delegates to tool handlers; the stored-slice tool (tool_export) is probed per EXPORT_DATA_FORMATS below',
	'dd_area_maintenance_api:widget_request':
		'admin widgets read NAMED, non-secret keys only (register_tools, export_hierarchy, user_stats); no row/column output',
	'dd_area_maintenance_api:get_widget_value': 'admin widgets: as widget_request',
	'dd_component_input_text_api:check_hidden_duplicate': `${NO_VALUE}: one boolean`,
	'dd_component_text_area_api:get_tags_info': `a text_area's tag payload — ${RESOLVED}`,
	'dd_component_av_api:get_media_streams': `${NO_VALUE}: ffprobe metadata of a media file`,
	'dd_component_av_api:download_fragment': `${NO_VALUE}: a media file fragment`,
	'dd_component_info:get_widget_data': `a computed widget over ${RESOLVED}`,
	'dd_ts_api:get_node_data': 'stored',
	'dd_ts_api:get_children_data': 'stored',
	'dd_utils_api:get_record_info': `${NO_VALUE} beyond the audit stamps dd199/dd200/dd201/dd197`,
	'dd_rag_api:semantic_search': `RAG chunks embed section_map rag groups — ${RESOLVED}`,
	'dd_rag_api:retrieve': `RAG passages — ${RESOLVED}`,
	'dd_rag_api:get_agent_context': `RAG passages — ${RESOLVED}`,
	'dd_rag_api:similar_to': `RAG neighbours — ${RESOLVED}`,
	'dd_rag_api:ask': `RAG passages — ${RESOLVED}`,
	'dd_rag_api:similar_objects': `RAG image neighbours — ${RESOLVED}`,
	'dd_rag_api:search_by_text_image': `RAG image hits — ${RESOLVED}`,
	'dd_rag_api:characterize_object': `RAG neighbour characterization — ${RESOLVED}`,
	'dd_identify_api:find_matches': `criteria through the path reader — ${RESOLVED}`,
	'dd_identify_api:identify_by_image': `labels + Type links — ${RESOLVED}`,
	'dd_identify_api:get_proposals': `neighbour values — ${RESOLVED}`,
	'dd_identify_api:resolve_type_link': `labels through readValues — ${RESOLVED}`,
	'dd_mcp_api:mcp_proxy': 'delegates to the mcp:<tool> rows classified here',
	'dd_mcp_api:agent_chat': 'delegates to the mcp:<tool> rows classified here',
	'dd_mcp_api:agent_chat_stream': 'delegates to the mcp:<tool> rows classified here',
	'mcp:dedalo_search_section': `${NO_VALUE}: locators + the section_map label`,
	'mcp:dedalo_search_records': `${NO_VALUE}: locators + the section_map label`,
	'mcp:dedalo_count_records': `${NO_VALUE}: a count`,
	'mcp:dedalo_read_record': `readSection — ${RESOLVED}`,
	'mcp:dedalo_get_media_info': `${NO_VALUE}: media file info`,
	'http:GET /dedalo/core/component_text_area/tag': `${NO_VALUE}: a 302 to a media path`,
	'http:GET /dedalo/core/api/v1/map_tile': `${NO_VALUE}: tile bytes`,
};
/** The stored-slice doors whose leg ran to completion (registered at the END of each leg). */
const probed = new Set<string>();
/**
 * EVERY LINE THAT REDACTS A STORED SLICE (redactStoredSlice / redactStoredColumns), by file: how
 * many, and in which leg above the mask they put there is read. One door may hold several.
 */
const REDACTION_SITES: Readonly<Record<string, number>> = {
	'src/core/api/handlers/read_raw.ts': 1,
	'src/core/relations/component_data_walk.ts': 1,
	'src/core/resolve/dd_info.ts': 1,
	'src/core/section/indexation_grid.ts': 1,
	'src/core/security/read_door.ts': 2, // the row columns, with a reader and without one
	'src/core/ts_object/ts_object.ts': 1,
	'src/diffusion/export/grid.ts': 1,
};
/** The files whose lines a leg above read the mask of (registered at the END of each leg). */
const masked = new Set<string>();

function rootContext(): ApiRequestContext {
	const token = createSession(-1, 'root', true);
	const session = getSession(token);
	return {
		requestId: 'secret_value_never_raw',
		clientIp: '127.0.0.1',
		session,
		sessionToken: token,
		csrfCandidate: session?.csrfToken ?? null,
		principal: root,
	} as unknown as ApiRequestContext;
}

beforeAll(async () => {
	await assertTestDatabase('secret_value_never_raw_native');
	await installAclIdentityFixture();
	root = await resolvePrincipal(-1);
	sentinel = await Bun.password.hash(`sentinel-${crypto.randomUUID()}`, ARGON2_OPTIONS);
	const rows = (await sql.unsafe(
		`UPDATE matrix_users
		    SET string = COALESCE(string, '{}'::jsonb) || jsonb_build_object('dd133', $2::text::jsonb)
		  WHERE section_tipo = 'dd128' AND section_id = $1 RETURNING section_id`,
		[ACL_NON_ADMIN_USER_ID, JSON.stringify([{ id: 1, lang: 'lg-nolan', value: sentinel }])],
	)) as unknown[];
	expect(rows).toHaveLength(1);
});

afterAll(async () => {
	await removeAclIdentityFixture();
});

describe('the secretValue census (derived from the descriptor registry)', () => {
	test('every secret model is covered here — today component_password, dd133', async () => {
		const secret = allComponentModels()
			.filter((model) => model.secretValue === true)
			.map((model) => model.model);
		expect(secret).toEqual(['component_password']);
		expect(await getModelByTipo(PASSWORD)).toBe('component_password');
	});
});

describe('read_raw', () => {
	test("type 'component': the mask, never the stored hash", async () => {
		const answer = await readRaw(
			{ sectionTipo: USERS, tipo: PASSWORD, type: 'component', sqo: sqo() },
			root,
		);
		expect(answer.result).toHaveLength(1);
		expect(answer.result[0]).toEqual([{ id: 1, lang: 'lg-nolan', value: SECRET_MASK }]);
		expectNoLeak(answer);
		probed.add('dd_core_api:read_raw');
		masked.add('src/core/api/handlers/read_raw.ts');
	});

	test('a caller-supplied model cannot dodge it (keyed on the ontology model)', async () => {
		const answer = await readRaw(
			{
				sectionTipo: USERS,
				tipo: PASSWORD,
				model: 'component_input_text',
				type: 'component',
				sqo: sqo(),
			},
			root,
		);
		expectNoLeak(answer);
	});

	test("type 'section': the row's string column carries the mask under dd133", async () => {
		const answer = await readRaw(
			{ sectionTipo: USERS, tipo: USERS, type: 'section', sqo: sqo() },
			root,
		);
		expect(answer.result).toHaveLength(1);
		const row = answer.result[0] as { string: Record<string, unknown> };
		expect(row.string[PASSWORD]).toEqual([{ id: 1, lang: 'lg-nolan', value: SECRET_MASK }]);
		expectNoLeak(answer);
	});

	test('an internal (principal-less) raw read is a door too: masked', async () => {
		expectNoLeak(
			await readRaw({ sectionTipo: USERS, tipo: PASSWORD, type: 'component', sqo: sqo() }),
		);
		expectNoLeak(await readRaw({ sectionTipo: USERS, tipo: USERS, type: 'section', sqo: sqo() }));
		// with the legs above, both exits of the row reader: a reader, and none
		masked.add('src/core/security/read_door.ts');
	});
});

describe('tool_export — EVERY data_format (derived: EXPORT_DATA_FORMATS)', () => {
	for (const dataFormat of EXPORT_DATA_FORMATS) {
		test(`'${dataFormat}': a dd133 column exports the mask, never the hash`, async () => {
			const context = {
				principal: root,
				userId: -1,
				background: false,
				options: {
					section_tipo: USERS,
					model: 'section',
					data_format: dataFormat,
					breakdown: 'default',
					ar_ddo_to_export: [
						{ path: [{ section_tipo: USERS, component_tipo: PASSWORD, name: PASSWORD }] },
					],
					sqo: sqo(),
				},
			} as ToolActionContext;
			const response: ToolResponse = await toolExportGetExportGrid(context);
			const data = response.data as { rows: unknown[]; columns: { model?: string }[] };
			expect(data.rows).toHaveLength(1); // the record IS exported — the leg is not vacuous
			// the dd133 path was REACHED: a column of its model, or named unresolved
			const reached = [
				...data.columns.map((column) => column.model),
				...((data as { unresolved?: string[] }).unresolved ?? []),
			];
			expect(reached).toContain('component_password');
			if (dataFormat === 'dedalo_raw') {
				expectNoLeak(data); // the stored slice, redacted: the mask in its place
				masked.add('src/diffusion/export/grid.ts');
			} else {
				// a resolved format: the mask or no cell at all — never the bytes
				const text = JSON.stringify(data);
				expect(text).not.toContain(digestOf(sentinel));
				expect(text).not.toContain('$argon2');
			}
		});
	}
});

describe('GET /dedalo/core/api/v1/raw (the raw view)', () => {
	/** test3's own component_password (test152): a secret slice OUTSIDE the denylist. */
	const PLAYGROUND = 'test3';
	const PLAYGROUND_PASSWORD = 'test152';
	let table = '';
	let recordId = 0;

	beforeAll(async () => {
		expect(await getModelByTipo(PLAYGROUND_PASSWORD)).toBe('component_password');
		table = (await getMatrixTableFromTipo(PLAYGROUND)) ?? '';
		expect(table).not.toBe('');
		recordId = await insertMatrixRecordWithCounter(table, PLAYGROUND, {
			string: { [PLAYGROUND_PASSWORD]: [{ id: 1, lang: 'lg-nolan', value: sentinel }] },
		});
	});

	afterAll(async () => {
		if (recordId === 0) return;
		const gone = (await sql.unsafe(
			`DELETE FROM "${table}" WHERE section_tipo = $1 AND section_id = $2 RETURNING section_id`,
			[PLAYGROUND, recordId],
		)) as unknown[];
		expect(gone).toHaveLength(1);
	});

	async function rawView(sectionTipo: string, sectionId: number): Promise<Response> {
		const token = createSession(-1, 'root', true);
		return await handleRequest(
			new Request(
				`http://localhost/dedalo/core/api/v1/raw?section_tipo=${sectionTipo}&section_id=${sectionId}`,
				{ headers: { Cookie: `dedalo_ts_session=${token}` } },
			),
			{ requestId: 'secret-raw-view', startedAt: 0 },
		);
	}

	test('DENYLIST PROBE: the users section is refused 403 perm.denied, even to root', async () => {
		const response = await quietly(() => rawView(USERS, ACL_NON_ADMIN_USER_ID));
		expect(response.status).toBe(403);
		const text = await response.text();
		expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe('perm.denied');
		expect(text).not.toContain(digestOf(sentinel));
	});

	test('REDACTION PROBE: a secret slice outside the denylist is served masked', async () => {
		const response = await rawView(PLAYGROUND, recordId);
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toContain(PLAYGROUND_PASSWORD); // the slice IS in the row — not vacuous
		expectNoLeak(text);
		probed.add('http:GET /dedalo/core/api/v1/raw');
	});
});

/**
 * STORED SLICES INSIDE RESOLVED ANSWERS (RDA-1515, RDA-1618). A door may resolve its columns
 * and still read one value straight from the row: the breadcrumb of a term, the clause of a
 * fixed filter, a grid cell, a tree element. Each masks by its own line, so each has its leg.
 *
 * Situation (zzsvr): a section S with a password, a portal → the thesaurus H that shows its
 * parents, and a portal whose fixed filter reads S's own password; H names its password as its
 * term; one record of S quotes H/2, and S's grid row shows the password.
 */
describe('a stored slice inside a resolved answer', () => {
	const TLD = 'zzsvr';
	const S = `${TLD}1`;
	const SW = `${TLD}2`;
	const SH = `${TLD}3`;
	const SF = `${TLD}4`;
	const ST = `${TLD}5`; // the transcription that quotes H/2
	const SX = `${TLD}6`; // its index
	const SI = `${TLD}7`;
	const H = `${TLD}8`;
	const HW = `${TLD}9`;
	const HP = `${TLD}10`;
	const HC = `${TLD}11`;
	const HM = `${TLD}12`;
	const HL = `${TLD}13`;
	const SECTION_NODE = { model: 'section', parent: 'test1', relations: [{ tipo: 'test24' }] };
	const text = (value: string, lang = 'lg-nolan') => [{ id: 1, lang, value }];
	const link = (tipo: string, id: number, type = 'dd151') => ({
		id: 1,
		type,
		section_tipo: H,
		section_id: id,
		from_component_tipo: tipo,
	});
	const toThesaurus = (shown: Record<string, unknown>, sqo: Record<string, unknown> = {}) => ({
		source: {
			request_config: [
				{
					sqo: { section_tipo: [{ value: [H], source: 'section' }], ...sqo },
					show: { ddo_map: [{ parent: 'self', section_tipo: H, tipo: HW, ...shown }] },
				},
			],
		},
	});
	/** Built in beforeAll: its records hold the sentinel. */
	let built: ReturnType<typeof situation> | undefined;

	beforeAll(async () => {
		built = situation({
			name: 'a stored slice inside a resolved answer',
			tld: TLD,
			nodes: [
				{ tipo: S, ...SECTION_NODE },
				{ tipo: SW, parent: S, model: 'component_password' },
				{
					tipo: SH,
					parent: S,
					model: 'component_autocomplete_hi',
					properties: toThesaurus({ value_with_parents: true }),
				},
				{
					tipo: SF,
					parent: S,
					model: 'component_portal',
					properties: toThesaurus(
						{},
						{
							fixed_filter: [
								{
									source: 'component_data',
									value: [{ q: SW, path: [{ section_tipo: H, component_tipo: HW }] }],
								},
							],
						},
					),
				},
				{ tipo: ST, parent: S, model: 'component_text_area' },
				{
					tipo: SX,
					parent: S,
					model: 'component_relation_index',
					relations: [{ tipo: ST }],
				},
				{
					tipo: SI,
					parent: S,
					model: 'indexation_list',
					properties: {
						row: { show: { ddo_map: [{ tipo: SW, section_tipo: S, parent: S }] } },
					},
				},
				{ tipo: H, ...SECTION_NODE },
				{ tipo: HW, parent: H, model: 'component_password' },
				{
					tipo: HP,
					parent: H,
					model: 'component_relation_parent',
					relations: [{ tipo: HC }],
					properties: toThesaurus({}),
				},
				{
					tipo: HC,
					parent: H,
					model: 'component_relation_children',
					relations: [{ tipo: HP }],
					properties: toThesaurus({}),
				},
				{
					tipo: HM,
					parent: H,
					model: 'section_map',
					properties: { thesaurus: { term: HW, parent: HP, children: HC } },
				},
				{
					tipo: HL,
					parent: H,
					model: 'section_list_thesaurus',
					properties: { show: { ddo_map: [{ tipo: HW, type: 'text' }] } },
				},
			],
			records: [
				{
					section_tipo: S,
					section_id: 1,
					columns: {
						string: {
							[SW]: text(sentinel),
							[ST]: text(
								'[index-n-1-zz-data::data]quoted here[/index-n-1-zz-data::data]',
								'lg-spa',
							),
						},
						relation: {
							[SH]: [link(SH, 2)],
							[SX]: [
								{
									...link(SX, 2, 'dd96'),
									tag_id: '1',
									section_top_id: 1,
									section_top_tipo: S,
									tag_component_tipo: ST,
								},
							],
						},
					},
				},
				{ section_tipo: H, section_id: 1, columns: { string: { [HW]: text(sentinel) } } },
				{
					section_tipo: H,
					section_id: 2,
					columns: {
						string: { [HW]: text(sentinel) },
						relation: { [HP]: [link(HP, 1, 'dd47')] },
					},
				},
			],
		});
		await ensureSituation(built);
	}, 60_000);

	afterAll(async () => {
		if (built !== undefined) expect(await dropSituation(built)).toBe(0);
	}, 60_000);

	/** One request as root, through the dispatch every client uses. */
	async function served(rqo: Record<string, unknown>): Promise<Record<string, unknown>[]> {
		const outcome = await runWithRequestLangs(
			{ applicationLang: 'lg-spa', dataLang: 'lg-spa' },
			() => dispatchRqo({ prevent_lock: true, ...rqo } as unknown as Rqo, rootContext()),
		);
		expect(outcome.status).toBe(200);
		return outcome.body.data as Record<string, unknown>[];
	}
	const read = async (tipo: string, mode: 'edit' | 'list') =>
		(await served({
			dd_api: 'dd_core_api',
			action: 'read',
			source: { action: 'search', model: 'section', tipo: S, section_tipo: S, mode },
			sqo: { section_tipo: [S], limit: 1 },
			show: { ddo_map: [{ tipo, parent: 'self', section_tipo: S }] },
		})) as unknown as { context: Record<string, unknown>[]; data: Record<string, unknown>[] };

	test('dd_core_api:read — the breadcrumb of a picked term (dd_info)', async () => {
		const { data } = await read(SH, 'list');
		const crumbs = data.filter((item) => item.tipo === 'ddinfo');
		expect(crumbs).toHaveLength(1);
		expect(crumbs[0]?.value).toContain(SECRET_MASK);
		expectNoLeak(data);
		masked.add('src/core/resolve/dd_info.ts');
	});

	test('dd_core_api:read — the clause of a fixed filter (component_data_walk)', async () => {
		const answer = await read(SF, 'edit');
		const own = answer.context.find((entry) => entry.tipo === SF);
		expect(JSON.stringify((own as { request_config?: unknown }).request_config)).toContain(
			SECRET_MASK,
		);
		expectNoLeak(answer);
		masked.add('src/core/relations/component_data_walk.ts');
		probed.add('dd_core_api:read');
	});

	test('dd_core_api:get_indexation_grid — a password column', async () => {
		const source = { section_tipo: H, section_id: '2', tipo: 'hierarchy40' };
		const grid = await served({
			dd_api: 'dd_core_api',
			action: 'get_indexation_grid',
			source: { ...source, value: null },
			sqo: {
				mode: 'related',
				section_tipo: ['all'],
				total: null,
				limit: 10,
				offset: 0,
				filter_by_locators: [source],
			},
		});
		expect(JSON.stringify(grid)).toContain(`${S}_${SW}`); // the column IS there
		expectNoLeak(grid);
		masked.add('src/core/section/indexation_grid.ts');
		probed.add('dd_core_api:get_indexation_grid');
	});

	test('dd_ts_api — a tree element, of the node and of its children', async () => {
		const node = await served({
			dd_api: 'dd_ts_api',
			action: 'get_node_data',
			source: { section_tipo: H, section_id: 1 },
		});
		expectNoLeak(node);
		probed.add('dd_ts_api:get_node_data');
		const children = await served({
			dd_api: 'dd_ts_api',
			action: 'get_children_data',
			source: { section_tipo: H, section_id: 1, children_tipo: HC, model: 'ts_object' },
		});
		expectNoLeak(children);
		probed.add('dd_ts_api:get_children_data');
		masked.add('src/core/ts_object/ts_object.ts');
	});
});

describe('the SQO dev console (convert_search_object_to_sql_query)', () => {
	test("a global admin's console rows carry the mask under dd133, never the hash", async () => {
		const result = await dispatchRqo(
			{
				action: 'convert_search_object_to_sql_query',
				dd_api: 'dd_utils_api',
				prevent_lock: true,
				source: {},
				options: sqo(),
			} as unknown as Rqo,
			rootContext(),
		);
		const body = result.body as {
			ok: boolean;
			data: { db_data: { string?: Record<string, unknown> }[] };
		};
		expect(body.ok).toBe(true);
		expect(body.data.db_data).toHaveLength(1); // the row is served — the leg is not vacuous
		expect(body.data.db_data[0]?.string?.[PASSWORD]).toEqual([
			{ id: 1, lang: 'lg-nolan', value: SECRET_MASK },
		]);
		expectNoLeak(body);
		probed.add('dd_utils_api:convert_search_object_to_sql_query');
	});
});

/**
 * THE TIME MACHINE VALUE FILTER AND SORT (RCY-025). Not a value door — a
 * PREDICATE door: dd1574 (Value) compares the RAW snapshot, so an ILIKE on a
 * dd133 row's `data` answered "does the stored hash start with <prefix>?" by its
 * count (the hash recovered a character at a time), and a Value sort ranked a
 * hash among known ones. The strongest principal (root) is the probe: a
 * per-component dd133 row AND a record-level (delete) snapshot carrying dd133,
 * both holding the sentinel; the same filter on a non-secret row counts 1 (the
 * leg is not vacuous). Mutants: secretFreeSnapshotText → raw CAST (count 2);
 * the record-level clause dropped (count 1); buildTmOrderSql on raw tm.data
 * (the sort follows the hash, not the id).
 */
describe('the Time Machine Value filter + sort never compare a secret (RCY-025)', () => {
	const tmIds: number[] = [];
	const control = `zz-tm-control-${crypto.randomUUID()}`;
	const namesSecret = `zz-tm-names-secret-${crypto.randomUUID()}`;
	let orderedIds: number[] = [];

	async function insertTm(tipo: string, data: unknown): Promise<number> {
		const rows = (await sql.unsafe(
			`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
			 VALUES ($1, $2, $3, 'lg-nolan', now(), -1, $4::text::jsonb) RETURNING id`,
			[ACL_NON_ADMIN_USER_ID, USERS, tipo, JSON.stringify(data)],
		)) as { id: number | string }[];
		const id = Number(rows[0]?.id);
		tmIds.push(id);
		return id;
	}

	beforeAll(async () => {
		const item = (value: string) => [{ id: 1, lang: 'lg-nolan', value }];
		await insertTm(PASSWORD, item(sentinel));
		await insertTm(USERS, { string: { [PASSWORD]: item(sentinel) } });
		await insertTm('dd132', item(control));
		// A whole-record snapshot WITHOUT a secret slice whose TEXT names the secret
		// tipo (a profile's access entry, a preset's config): never redacted.
		await insertTm(USERS, { relation: { dd1725: [{ tipo: PASSWORD, value: namesSecret }] } });
		// Two secret rows whose HASH order is the reverse of their id order.
		const tag = crypto.randomUUID();
		orderedIds = [
			await insertTm(PASSWORD, item(`$argon2id$zzzz-${tag}`)),
			await insertTm(PASSWORD, item(`$argon2id$aaaa-${tag}`)),
		];
	});

	afterAll(async () => {
		for (const id of tmIds) await sql.unsafe('DELETE FROM matrix_time_machine WHERE id = $1', [id]);
		const left = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_time_machine WHERE id = ANY($1::int8[])',
			[tmIds],
		)) as { n: number }[];
		expect(left[0]?.n).toBe(0);
	});

	const leaf = (componentTipo: string, q: string, operator = '') => ({
		path: [{ section_tipo: 'dd15', component_tipo: componentTipo }],
		q: [q],
		q_operator: operator,
	});

	function tmRqo(
		action: 'read' | 'count',
		leaves: object[],
		order?: string,
		direction: 'ASC' | 'DESC' = 'ASC',
	): Rqo {
		return {
			action,
			source: {
				model: 'section',
				tipo: 'dd15',
				section_tipo: 'dd15',
				mode: 'list',
				lang: 'lg-eng',
				session_save: false,
			},
			sqo: {
				id: 'secret_value_tm_probe',
				mode: 'tm',
				section_tipo: ['dd15'],
				limit: 10,
				offset: 0,
				...(order === undefined
					? {}
					: { order: [{ direction, path: [{ component_tipo: order }] }] }),
				filter: { $and: [leaf('dd1772', USERS, '=='), ...leaves] },
			},
			show: {},
		} as unknown as Rqo;
	}

	async function tmCount(value: string): Promise<number> {
		const result = await dispatchRqo(tmRqo('count', [leaf('dd1574', value)]), rootContext());
		const body = result.body as { ok: boolean; data: { total?: unknown } };
		expect(body.ok).toBe(true);
		return Number(body.data.total);
	}

	test('a dd1574 ILIKE on the stored hash counts 0 — per-component AND record-level rows', async () => {
		expect(await tmCount(`*${digestOf(sentinel).slice(0, 12)}*`)).toBe(0);
		expect(await tmCount('*$argon2id$*')).toBe(0);
		// The same filter on a non-secret row of the same section finds it.
		expect(await tmCount(`*${control}*`)).toBe(1);
	});

	test('RDA-1672: a backslash or a quote typed in Value is that character; a final backslash is no error', async () => {
		const tag = crypto.randomUUID();
		await insertTm('dd132', [{ id: 1, lang: 'lg-nolan', value: `${tag} C:\\fotos\\ "alta"` }]);
		for (const typed of [`${tag} C:\\fotos\\`, `*${tag} C:\\*`, `*C:\\fotos\\ "alta"*`]) {
			expect(await tmCount(typed), typed).toBe(1);
		}
		expect(await tmCount(`${tag} C:fotos`)).toBe(0);
		expect(await tmCount(`*${tag}\\`)).toBe(0); // was Postgres' 22025
	});

	test('RDA-1608: a typed clock time bounds the minute it names on the When column', async () => {
		const id = await insertTm('dd132', [{ id: 1, lang: 'lg-nolan', value: 'zz clock' }]);
		await sql.unsafe(
			"UPDATE matrix_time_machine SET timestamp = '2026-05-03 14:31:10' WHERE id = $1",
			[id],
		);
		const counted = async (clock: Record<string, number>, operator: string) => {
			const when = {
				...leaf('dd559', '', operator),
				q: [{ start: { year: 2026, month: 5, day: 3, ...clock } }],
			};
			const { body } = await dispatchRqo(
				tmRqo('count', [when, leaf('dd1573', String(id), '=')]),
				rootContext(),
			);
			return Number((body as { data: { total?: unknown } }).data.total);
		};
		expect(await counted({ hour: 14, minute: 30 }, '>')).toBe(1); // was the next day
		expect(await counted({ hour: 14, minute: 30 }, '=')).toBe(0); // was the whole day
		expect(await counted({ hour: 14, minute: 31 }, '=')).toBe(1);
		expect(await counted({ hour: 14 }, '=')).toBe(1);
		expect(await counted({ hour: 15 }, '<')).toBe(1); // was before midnight of the 3rd
		expect(await counted({}, '=')).toBe(1); // control: no clock, the day
	});

	test('a whole-record row that only NAMES the secret tipo is still an operand (no over-redaction)', async () => {
		expect(await tmCount(`*${namesSecret}*`)).toBe(1);
	});

	test('a DESC Value sort puts the secret (NULL) rows LAST, not first', async () => {
		const tag = crypto.randomUUID();
		const plain = await insertTm('dd132', [{ id: 1, lang: 'lg-nolan', value: `plain-${tag}` }]);
		const secret = await insertTm(PASSWORD, [
			{ id: 1, lang: 'lg-nolan', value: `$argon2id$${tag}` },
		]);
		const leaves = [leaf('dd1573', `>=${plain}`)];
		const rqo = tmRqo('read', leaves, 'dd1574', 'DESC');
		const result = await dispatchRqo(rqo, rootContext());
		const body = result.body as {
			ok: boolean;
			data: { data?: { typo?: string; entries?: { section_id?: unknown; id?: unknown }[] }[] };
		};
		expect(body.ok).toBe(true);
		const rows = (await sql.unsafe(
			'SELECT id FROM matrix_time_machine WHERE id = ANY($1::int8[]) ORDER BY id',
			[[plain, secret]],
		)) as { id: number }[];
		expect(rows.length).toBe(2); // FLOOR: both rows exist
		const entries = body.data.data?.find((item) => item.typo === 'sections')?.entries ?? [];
		expect(entries.length).toBe(2);
		expect(entries.map((entry) => Number(entry.section_id))).toEqual([plain, secret]);
		expectNoLeak(body);
	});

	test('a Value (dd1574) sort never ranks a secret: secret rows tie, the id decides', async () => {
		const leaves = [
			leaf('dd577', PASSWORD, '=='),
			leaf('dd1573', `>=${orderedIds[0]}`),
			leaf('dd1573', `<=${orderedIds[1]}`),
		];
		const result = await dispatchRqo(tmRqo('read', leaves, 'dd1574'), rootContext());
		const body = result.body as {
			ok: boolean;
			data: { data?: { typo?: string; entries?: { section_id?: unknown }[] }[] };
		};
		expect(body.ok).toBe(true);
		const entries = body.data.data?.find((item) => item.typo === 'sections')?.entries ?? [];
		expect(entries.map((entry) => Number(entry.section_id))).toEqual(orderedIds);
		expectNoLeak(body);
	});
});

/**
 * THE PUBLICATION PATH (RCY-319). READ_DOOR_POSTURE lists the API's read doors;
 * diffusion is not one of them, yet it is the door to an ANONYMOUS reader (the
 * MariaDB target, the public API). A secretValue model is not masked there —
 * it is REFUSED: the element does not compile, and a plan that reaches the
 * resolver anyway throws at both value doors (defaultPublicationValue — every
 * stored slice the resolver publishes — and resolveComponentFnAtoms — the ddo
 * fn door). Probed with the REAL dd133 row (the sentinel), for EVERY secretValue
 * model of the registry.
 */
describe('diffusion publication: a secret value is refused, never published (RCY-319)', () => {
	const secretModels = () =>
		allComponentModels()
			.filter((model) => model.secretValue === true)
			.map((model) => model.model);

	/** One sql element → db → table → one field whose ddo_map names `tipo`. */
	function treeWith(fieldDdoTipo: string): VirtualDiffusionTree {
		const field: RawOntologyNode = {
			tipo: 'zzsv_f1',
			parent: 'zzsv_tb',
			model: 'field_text',
			term: { 'lg-spa': 'password' },
			properties: {
				process: { ddo_map: [{ tipo: fieldDdoTipo, section_tipo: 'self', parent: 'self' }] },
			},
			relations: null,
		};
		const index: OntologyIndex = {
			nodeOf: async (tipo) => (tipo === field.tipo ? field : null),
			childTipos: async () => [],
			relatedByModel: async () => [],
			relationTipos: async () => [],
			resolveAlias: async () => null,
		};
		const parents: VirtualTreeNode['parents'] = [
			{ tipo: 'zzsv_el', model: 'diffusion_element', label: 'el', realTipo: null, type: 'sql' },
		];
		const node = (
			tipo: string,
			model: string,
			label: string,
			children: string[],
			extra: Partial<VirtualTreeNode> = {},
		): VirtualTreeNode => ({
			tipo,
			model,
			label,
			properties: null,
			realTipo: null,
			isAlias: false,
			parents,
			childrenTipos: children,
			directChildrenTipos: children,
			relatedSections: [],
			...extra,
		});
		const nodes = [
			node('zzsv_el', 'diffusion_element', 'el', ['zzsv_db'], {
				properties: { diffusion: { type: 'sql' } },
				parents: [],
				childrenTipos: [],
			}),
			node('zzsv_db', 'database', 'web_test', ['zzsv_tb'], { childrenTipos: [] }),
			node('zzsv_tb', 'table', 'users', [field.tipo], { relatedSections: [USERS] }),
		];
		return { domainName: 'test', domainTipo: 'zzsv_dom', nodes, index };
	}
	const compileWith = (tipo: string, model: string): CompileOptions => ({
		tree: treeWith(tipo),
		classifyParserFn: (() => 'unknown') as ParserClassifier,
		resolveModelByTipo: async (asked) => (asked === tipo ? model : null),
	});

	test('PLAN COMPILE: an element mapping dd133 (each secret model) does not compile', async () => {
		expect(secretModels().length).toBeGreaterThan(0);
		for (const model of secretModels()) {
			const promise = compileElementPlan('zzsv_el', compileWith(PASSWORD, model));
			await expect(promise).rejects.toThrow(PlanCompileError);
			await expect(compileElementPlan('zzsv_el', compileWith(PASSWORD, model))).rejects.toThrow(
				/secret value is never published/,
			);
		}
		// control: the same element over a non-secret model compiles
		const plan = await compileElementPlan(
			'zzsv_el',
			compileWith('zzsv_c1', 'component_input_text'),
		);
		expect(plan.sections[0]?.fields.map((field) => field.columnName)).toContain('password');
	});

	test('PLAN COMPILE (rdf): a class whose process.var_uri names dd133 (each secret model) does not compile', async () => {
		// The rdf subject IRI is a published value too: rdf_compile.ts uriSpecOf
		// refuses a secret var_uri component (RCY-319 review S3 — the sql chain
		// leg above never reaches this site).
		const compileClass = async (componentTipo: string, model: string) => {
			const errors: string[] = [];
			const plan = await compileRdfSection(
				{
					index: {} as never,
					namespaces: new RdfNamespaceTable([['ex', 'http://example.test/ns#']]),
					resolveModel: async (tipo) => (tipo === componentTipo ? model : null),
					compileChain: async () => [],
					errors,
					warnings: [],
				},
				{
					tipo: 'zzsv_cls',
					model: 'owl:Class',
					label: 'ex:Thing',
					properties: {
						process: {
							type: 'entity_publication_uri',
							base_uri_entity: { section_tipo: 'dd1010', component_tipo: 'dd1016', title: 'self' },
							var_uri: { id: componentTipo },
						},
					},
					realTipo: null,
					isAlias: false,
					parents: [],
					children: [],
					directChildrenTipos: [],
				} as never,
				USERS,
			);
			return { plan, errors };
		};
		expect(secretModels().length).toBeGreaterThan(0);
		for (const model of secretModels()) {
			const { plan, errors } = await compileClass(PASSWORD, model);
			expect(plan).toBeNull();
			expect(errors.join(' ')).toMatch(/var_uri .*secret value is never published/);
		}
		// control: the same class over a non-secret model compiles, var_uri kept
		const control = await compileClass('zzsv_c1', 'component_input_text');
		expect(control.errors).toEqual([]);
		expect(control.plan?.rdfClass?.subject.varUri).toEqual([
			{ componentTipo: 'zzsv_c1', model: 'component_input_text' },
		]);
	});

	test('VALUE DOORS: the stored dd133 row throws at both doors; the hash leaks nowhere', async () => {
		const table = await getMatrixTableFromTipo(USERS);
		const [record] = await readMatrixRecords(table as string, USERS, [ACL_NON_ADMIN_USER_ID]);
		expect(JSON.stringify(record)).toContain(digestOf(sentinel)); // the row IS the sentinel
		for (const model of secretModels()) {
			let leaked: unknown = null;
			try {
				leaked = defaultPublicationValue(record as never, PASSWORD, model, { tipo: PASSWORD });
			} catch (error) {
				expect(String(error)).toMatch(/secret value is never published/);
				expect(String(error)).not.toContain(digestOf(sentinel));
			}
			expect(leaked).toBeNull();
			for (const fn of ['parse_tag_to_html', 'get_diffusion_v5_references_html']) {
				const step: Extract<ResolveStep, { kind: 'component' }> = {
					kind: 'component',
					tipo: PASSWORD,
					model,
					sectionTipo: USERS,
					fn,
				};
				const env = {
					langs: ['lg-eng'],
					pairedGeolocationTipo: async () => null,
					svgTagPathMemo: createSvgTagPathMemo(),
					targetSectionTableOf: () => null,
				};
				await expect(resolveComponentFnAtoms(env, record as never, step)).rejects.toThrow(
					/secret value is never published/,
				);
			}
		}
	});
});

describe('the door census (derived from READ_DOOR_POSTURE)', () => {
	test('every value-emitting door is classified; no stale entry', () => {
		const valueDoors = [...READ_DOOR_POSTURE]
			.filter(([, posture]) => VALUE_POSTURES.has(posture.posture))
			.map(([key]) => key);
		expect(valueDoors.length).toBeGreaterThan(30); // FLOOR: the map was read
		expect(valueDoors.filter((key) => SECRET_DOOR_CLASS[key] === undefined)).toEqual([]);
		expect(Object.keys(SECRET_DOOR_CLASS).filter((key) => !valueDoors.includes(key))).toEqual([]);
	});

	test('every line that redacts a stored slice has a leg that read its mask', () => {
		const found: Record<string, number> = {};
		const files = engineServerFiles();
		expect(files.length).toBeGreaterThan(500); // FLOOR: the walk found the engine
		for (const { file, source } of files) {
			const calls = stripComments(source).match(/(?<!function )\bredactStored(?:Slice|Columns)\(/g);
			if (calls !== null && file !== 'src/core/security/secret_value.ts') {
				found[file] = calls.length;
			}
		}
		expect(found, 'a new redaction needs a leg above that reads its mask').toEqual(REDACTION_SITES);
		expect([...masked].sort()).toEqual(Object.keys(REDACTION_SITES).sort());
	});

	test('every STORED door was probed above, to completion (runs last)', () => {
		const stored = Object.entries(SECRET_DOOR_CLASS)
			.filter(([, verdict]) => verdict === 'stored')
			.map(([key]) => key)
			.sort();
		expect([...probed].sort()).toEqual(stored);
	});
});
