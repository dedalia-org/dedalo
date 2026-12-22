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
 * Situation: the ACL identity fixture's non-admin account on the suite DB.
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
import { ARGON2_OPTIONS } from '../../src/core/security/argon2_params.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { READ_DOOR_POSTURE } from '../../src/core/security/read_door.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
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
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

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
	'dd_core_api:read': RESOLVED,
	'dd_core_api:read_raw': 'stored',
	'http:GET /dedalo/core/api/v1/raw': 'stored',
	'dd_utils_api:convert_search_object_to_sql_query': 'stored',
	'dd_core_api:start': `${NO_VALUE}: environment + structure context`,
	'dd_core_api:get_element_context': `${NO_VALUE}: one element's structure context`,
	'dd_core_api:get_section_elements_context': `${NO_VALUE}: the search panel's element list`,
	'dd_core_api:get_section_terms': `section_map display terms — ${RESOLVED}`,
	'dd_core_api:get_indexation_grid': `quoted text_area rows — ${RESOLVED}; componentItems redacted via redactStoredSlice (SEC7-090)`,
	'dd_tools_api:tool_request':
		'delegates to tool handlers; the stored-slice tool (tool_export) is probed per EXPORT_DATA_FORMATS below',
	'dd_area_maintenance_api:widget_request':
		'admin widgets read NAMED, non-secret keys only (register_tools, export_hierarchy, user_stats); no row/column output',
	'dd_area_maintenance_api:get_widget_value': 'admin widgets: as widget_request',
	'dd_component_text_area_api:get_tags_info': `a text_area's tag payload — ${RESOLVED}`,
	'dd_component_av_api:get_media_streams': `${NO_VALUE}: ffprobe metadata of a media file`,
	'dd_component_av_api:download_fragment': `${NO_VALUE}: a media file fragment`,
	'dd_component_info:get_widget_data': `a computed widget over ${RESOLVED}`,
	'dd_ts_api:get_node_data': `thesaurus terms through the resolver — ${RESOLVED}; getComponentDataLang redacted via redactStoredSlice (SEC7-093)`,
	'dd_ts_api:get_children_data': `thesaurus terms through the resolver — ${RESOLVED}; getComponentDataLang redacted via redactStoredSlice (SEC7-093)`,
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

	test('every STORED door was probed above, to completion (runs last)', () => {
		const stored = Object.entries(SECRET_DOOR_CLASS)
			.filter(([, verdict]) => verdict === 'stored')
			.map(([key]) => key)
			.sort();
		expect([...probed].sort()).toEqual(stored);
	});
});
