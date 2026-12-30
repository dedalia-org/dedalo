/**
 * THE ONE RECORD-SCOPE RULE, MEASURED — RC deep audit W2 (G1b).
 * WC-2026-12-06-record-scope-primitive.
 *
 * Three halves, one file:
 *
 *  A. THE PROBES that fire the runtime checks (security/scope_ledger.ts), so a
 *     check that silently stopped judging is red here, not "green everywhere":
 *       - assertEmissionScoped refuses a record the predicate never admitted to
 *         a scoped principal; passes it once admitted; passes a global admin
 *         and a request with no ledger;
 *       - scopeRecords is the admission: what it returns is admitted, what it
 *         drops is not;
 *       - the dispatch door refuses an `ok` from a `scoped` door whose handler
 *         never consulted the predicate, and an `ok` from an `admin_only` door
 *         to a non-admin (a probe handler swapped into the live registry).
 *
 *  B. THE BEHAVIOURAL MATRIX per fixed door, as a NON-ADMIN persona scoped to
 *     project A (root hides these bugs — every leg has its root/in-scope
 *     control so a refusal is the rule's, not an empty fixture's):
 *       - get_record_jobs (RCX-034): out-of-project record ≡ missing id → 403;
 *       - get_lock_status / update_lock_components_state (RCX-161): out-of-
 *         project → 403; an unreadable component → 403; `focus` needs WRITE;
 *       - get_widget_data (RCX-004): a foreign info component (dd128's
 *         user_activity dd1537) hosted on the tools register → 403, root too;
 *       - get_activity_metric (RCX-108): only the child sections the reader
 *         reads, and no per-user split for a non-Activity reader;
 *       - relation_related references (RCX-020 class): every pointer and the
 *         total (inverse relations are always complete), a LABEL only for an
 *         in-scope record.
 *
 *  C. Tree doors (RCX-012) are measured in subdatum_permission_native /
 *     ts_api_children_data_native; the census of every door lives in
 *     record_scope_doors_tripwire.
 *
 * Situation `zzsrd` (scratch TLD, torn down): section zzsrd1 project-gated by
 * component_filter zzsrd3; records 1 (persona's project) and 2 (another);
 * sibling section zzsrd5 the persona holds NO grant on. Persona (user + profile
 * at explicit ids) minted and swept; activity rows tagged by a TEST-NET IP.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { actionTableFor, dispatchRqo } from '../../src/core/api/dispatch.ts';
import { logActivity } from '../../src/core/api/handlers/activity_log.ts';
import { RequestBudget, runWithRequestBudget } from '../../src/core/api/request_budget.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { ok } from '../../src/core/errors/index.ts';
import { applyDataframeDeletePolicy } from '../../src/core/relations/dataframe.ts';
import { getCalculatedReferencesPage } from '../../src/core/relations/related.ts';
import * as relationCoreModule from '../../src/core/relations/relation_core.ts';
import {
	buildStructureContext,
	structureContextCacheSize,
} from '../../src/core/resolve/structure_context.ts';
import * as aggregateAcl from '../../src/core/search/builders/aggregate_acl.ts';
import { DUPLICATE_AGGREGATE_UNITS } from '../../src/core/search/conform.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import * as recordScopeModule from '../../src/core/security/record_scope.ts';
import { scopeRecords } from '../../src/core/security/record_scope.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	assertEmissionScoped,
	newRecordScopeLedger,
	type RecordScopeLedger,
} from '../../src/core/security/scope_ledger.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const SECTION = 'zzsrd1';
const TEXT = 'zzsrd2';
const FILTER = 'zzsrd3';
const EDITABLE = 'zzsrd4';
const DENIED_SECTION = 'zzsrd5';
const RELATED = 'zzsrd6';
const UNREADABLE = 'zzsrd7';
const JSON_COMPONENT = 'zzsrd8';
const CHILDREN = 'zzsrd9';
const PARENT = 'zzsrd10';
const INDEX = 'zzsrd11';
const DENIED_TEXT = 'zzsrd12';
/**
 * RCY-035 deep, the TWO-SECTION related field: RELATED_B (on SECTION) points into
 * SECTION_B — a second project-gated section of its own (FILTER_B, EDITABLE_B), so
 * the deep '!!' row's section (the hop's ADMITTED SECTION_B) differs from any
 * section a client may declare on the last step. EXEMPT_SECTION shares the table
 * and has no component_filter: declaring it must not lift SECTION_B's restriction.
 */
const SECTION_B = 'zzsrd13';
const FILTER_B = 'zzsrd14';
const EDITABLE_B = 'zzsrd15';
const RELATED_B = 'zzsrd16';
const EXEMPT_SECTION = 'zzsrd17';
/** SECTION_B/1 (in project) and /2 (out of project) share SHARED_B: a duplicate only across the line. */
const SHARED_B = 'ZZSRD_SHARED_B_ACROSS';
/** SECTION_B/3 and /4, both in project, share SHARED_B_IN: a duplicate the persona may see. */
const SHARED_B_IN = 'ZZSRD_SHARED_B_INSIDE';
/**
 * SECTION_C: RELATED_B's SECOND gated target (its own FILTER_C, so its own record
 * predicate) — the hop ADMITS two sections, each judged on its own key. C/1 and
 * C/2, both in project, share SHARED_C_IN (a visible pair).
 */
const SECTION_C = 'zzsrd18';
const FILTER_C = 'zzsrd19';
/**
 * RCY-033: a CONFIGURED relation_index on SECTION (its own request_config, the
 * portal-machinery strategy). Every child record also indexes HOST (dd96 in
 * INDEX_SLOT), so HOST's index pointers are 4 (in) · 6 (in) · 7 (out of
 * project) · DENIED_SECTION/8 (unreadable section).
 */
const CONF_INDEX = 'zzsrd20';
/**
 * RCZ-108: SECTION's relation_list — the related_list cells the UNCONFIGURED
 * INDEX's section-read pool emits per pointing record (emitRelatedListChildren).
 */
const SECTION_RELATION_LIST = 'zzsrd21';
const INDEX_SLOT = 'zzsrd_index_probe';
const SHARED_C_IN = 'ZZSRD_SHARED_C_INSIDE';
/** SECTION pointers through RELATED_B: to SECTION_B/1 (hidden twin), SECTION_B/3 (visible twin), SECTION_B/2 (the hidden record itself), SECTION_C/1 (visible twin). */
const POINTER_B_ACROSS_ID = 10;
const POINTER_B_INSIDE_ID = 11;
const POINTER_B_HIDDEN_ID = 12;
const POINTER_C_INSIDE_ID = 13;
/** RCX-274: children of HOST — in project, out of project, in the unreadable section. */
const CHILD_IN_ID = 6;
const CHILD_OUT_ID = 7;
const CHILD_DENIED_ID = 8;
/** An in-project record whose RELATED points at IN_SCOPE_ID — the deep '!!' probe's row (RCY-035). */
const DEEP_POINTER_ID = 9;
/** Record 4 is a child of DENIED_SECTION/1 (same id as SECTION/1, another tipo) and indexes SECTION/3. */
const CHILD_OF_OTHER_ID = 4;
/** Record 5 is a genuine child of SECTION/3. */
const CHILD_OF_HOST_ID = 5;
/** The value records 1 (in scope) and 2 (out of scope) share — the '!!' probe. */
const SHARED_VALUE = 'ZZSRD_SHARED_DUPLICATE';
const AREA = 'test1';
const IN_SCOPE_ID = 1;
const OUT_OF_SCOPE_ID = 2;
/** The related HOST record both referrers point at (in scope). */
const HOST_ID = 3;
const MISSING_ID = 987653;
const IN_PROJECT_ID = 958831;
const OUT_PROJECT_ID = 958832;
const USER_ID = 958803;
const PROFILE_ID = 958813;
const CLIENT_IP = '203.0.113.91';

const filterLocator = (projectId: number) => ({
	id: 1,
	type: 'dd151',
	section_tipo: 'dd153',
	section_id: projectId,
	from_component_tipo: FILTER,
});

const relatedLocator = (sectionId: number) => ({
	id: 1,
	type: 'dd151',
	section_tipo: SECTION,
	section_id: sectionId,
	from_component_tipo: RELATED,
});

const scopedRecord = (sectionId: number, projectId: number, relatedTo?: number) => ({
	section_tipo: SECTION,
	section_id: sectionId,
	columns: {
		string: {
			[TEXT]: [{ id: 1, lang: 'lg-nolan', value: `ZZSRD_VALUE_${sectionId}` }],
			// Records 1 and 2 share it: a duplicate ONLY across the project line.
			...(sectionId === HOST_ID
				? {}
				: { [EDITABLE]: [{ id: 1, lang: 'lg-nolan', value: SHARED_VALUE }] }),
		},
		...(sectionId === HOST_ID
			? {}
			: { misc: { [JSON_COMPONENT]: [{ id: 1, lang: 'lg-nolan', value: { k: SHARED_VALUE } }] } }),
		relation: {
			[FILTER]: [filterLocator(projectId)],
			...(relatedTo === undefined ? {} : { [RELATED]: [relatedLocator(relatedTo)] }),
		},
	},
});

/** A project-gated record carrying only the given relation pointers (no shared '!!' value). */
const pointerRecord = (sectionId: number, pointers: Record<string, unknown[]>) => ({
	section_tipo: SECTION,
	section_id: sectionId,
	columns: { relation: { [FILTER]: [filterLocator(IN_PROJECT_ID)], ...pointers } },
});

/** A record of a RELATED_B target gated by its own filter, carrying `value` on EDITABLE_B. */
const relatedTargetRecord =
	(sectionTipo: string, filterTipo: string) =>
	(sectionId: number, projectId: number, value: string) => ({
		section_tipo: sectionTipo,
		section_id: sectionId,
		columns: {
			string: { [EDITABLE_B]: [{ id: 1, lang: 'lg-nolan', value }] },
			relation: {
				[filterTipo]: [{ ...filterLocator(projectId), from_component_tipo: filterTipo }],
			},
		},
	});
const sectionBRecord = relatedTargetRecord(SECTION_B, FILTER_B);
const sectionCRecord = relatedTargetRecord(SECTION_C, FILTER_C);

/** A SECTION pointer through RELATED_B to `sectionTipo`/`sectionId`. */
const relatedBPointer = (pointerId: number, sectionTipo: string, sectionId: number) =>
	pointerRecord(pointerId, {
		[RELATED_B]: [
			{ ...relatedLocator(sectionId), section_tipo: sectionTipo, from_component_tipo: RELATED_B },
		],
	});

/** A child of SECTION/HOST (its parent pointer) carrying a sentinel text `ZZSRD_CHILD_<id>`. */
const childRecord = (
	sectionTipo: string,
	sectionId: number,
	projectId: number,
	textTipo: string,
) => ({
	section_tipo: sectionTipo,
	section_id: sectionId,
	columns: {
		string: { [textTipo]: [{ id: 1, lang: 'lg-nolan', value: `ZZSRD_CHILD_${sectionId}` }] },
		relation: {
			[FILTER]: [filterLocator(projectId)],
			[PARENT]: [{ ...relatedLocator(HOST_ID), from_component_tipo: PARENT }],
			[INDEX_SLOT]: [{ ...relatedLocator(HOST_ID), type: 'dd96', from_component_tipo: INDEX_SLOT }],
		},
	},
});

const SITUATION = situation({
	name: 'record scope primitive',
	tld: 'zzsrd',
	nodes: [
		{ tipo: SECTION, parent: AREA, model: 'section', term: { 'lg-eng': 'zzsrd scoped' } },
		{ tipo: TEXT, parent: SECTION, model: 'component_input_text', order_number: 1 },
		{
			tipo: FILTER,
			parent: SECTION,
			model: 'component_filter',
			order_number: 2,
			term: { 'lg-eng': 'Projects' },
			relations: [{ tipo: 'dd153' }],
		},
		{ tipo: EDITABLE, parent: SECTION, model: 'component_input_text', order_number: 3 },
		{ tipo: DENIED_SECTION, parent: AREA, model: 'section', term: { 'lg-eng': 'zzsrd denied' } },
		{
			tipo: RELATED,
			parent: SECTION,
			model: 'component_relation_related',
			order_number: 4,
			relations: [{ tipo: SECTION }],
			properties: { config_relation: { relation_type_rel: 'dd467' } },
		},
		{ tipo: UNREADABLE, parent: SECTION, model: 'component_input_text', order_number: 5 },
		{ tipo: JSON_COMPONENT, parent: SECTION, model: 'component_json', order_number: 6 },
		{
			tipo: CHILDREN,
			parent: SECTION,
			model: 'component_relation_children',
			order_number: 7,
			relations: [{ tipo: PARENT }],
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: [SECTION, DENIED_SECTION], source: 'section' }] },
							show: {
								ddo_map: [
									{ tipo: TEXT, parent: CHILDREN, section_tipo: SECTION },
									{ tipo: DENIED_TEXT, parent: CHILDREN, section_tipo: DENIED_SECTION },
								],
							},
						},
					],
				},
			},
		},
		{
			tipo: PARENT,
			parent: SECTION,
			model: 'component_relation_parent',
			order_number: 8,
			// The edit read resolves it (a parent has no implicit config).
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: [SECTION], source: 'section' }] },
							show: { ddo_map: [{ tipo: TEXT, parent: PARENT, section_tipo: SECTION }] },
						},
					],
				},
			},
		},
		{ tipo: INDEX, parent: SECTION, model: 'component_relation_index', order_number: 9 },
		{
			tipo: SECTION_RELATION_LIST,
			parent: SECTION,
			model: 'relation_list',
			relations: [{ tipo: TEXT }],
		},
		{
			tipo: CONF_INDEX,
			parent: SECTION,
			model: 'component_relation_index',
			order_number: 10,
			properties: {
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: [SECTION, DENIED_SECTION], source: 'section' }] },
							show: {
								ddo_map: [
									{ tipo: TEXT, parent: CONF_INDEX, section_tipo: SECTION },
									{ tipo: DENIED_TEXT, parent: CONF_INDEX, section_tipo: DENIED_SECTION },
								],
							},
						},
					],
				},
			},
		},
		{ tipo: DENIED_TEXT, parent: DENIED_SECTION, model: 'component_input_text', order_number: 1 },
		{ tipo: SECTION_B, parent: AREA, model: 'section', term: { 'lg-eng': 'zzsrd second' } },
		{
			tipo: FILTER_B,
			parent: SECTION_B,
			model: 'component_filter',
			order_number: 1,
			term: { 'lg-eng': 'Projects' },
			relations: [{ tipo: 'dd153' }],
		},
		{ tipo: EDITABLE_B, parent: SECTION_B, model: 'component_input_text', order_number: 2 },
		{
			tipo: RELATED_B,
			parent: SECTION,
			model: 'component_relation_related',
			order_number: 10,
			// TWO targets need an explicit config: the implicit walk targets the LAST
			// section relation only (implicit.ts, T2-RC-4)
			properties: {
				config_relation: { relation_type_rel: 'dd467' },
				source: {
					request_config: [
						{
							sqo: { section_tipo: [{ value: [SECTION_B, SECTION_C], source: 'section' }] },
							show: {
								ddo_map: [
									{ tipo: EDITABLE_B, parent: RELATED_B, section_tipo: SECTION_B },
									{ tipo: EDITABLE_B, parent: RELATED_B, section_tipo: SECTION_C },
								],
							},
						},
					],
				},
			},
		},
		{ tipo: EXEMPT_SECTION, parent: AREA, model: 'section', term: { 'lg-eng': 'zzsrd exempt' } },
		{ tipo: SECTION_C, parent: AREA, model: 'section', term: { 'lg-eng': 'zzsrd third' } },
		{
			tipo: FILTER_C,
			parent: SECTION_C,
			model: 'component_filter',
			order_number: 1,
			term: { 'lg-eng': 'Projects' },
			relations: [{ tipo: 'dd153' }],
		},
	],
	records: [
		scopedRecord(IN_SCOPE_ID, IN_PROJECT_ID, HOST_ID),
		scopedRecord(OUT_OF_SCOPE_ID, OUT_PROJECT_ID, HOST_ID),
		scopedRecord(HOST_ID, IN_PROJECT_ID),
		// RCX-130/281 probes: row identity is (section_tipo, section_id).
		pointerRecord(CHILD_OF_OTHER_ID, {
			[PARENT]: [
				{ ...relatedLocator(1), section_tipo: DENIED_SECTION, from_component_tipo: PARENT },
			],
			zzsrd_index_probe: [
				{ ...relatedLocator(HOST_ID), type: 'dd96', from_component_tipo: 'zzsrd_index_probe' },
			],
		}),
		pointerRecord(CHILD_OF_HOST_ID, {
			[PARENT]: [{ ...relatedLocator(HOST_ID), from_component_tipo: PARENT }],
		}),
		pointerRecord(DEEP_POINTER_ID, { [RELATED]: [relatedLocator(IN_SCOPE_ID)] }),
		{ section_tipo: DENIED_SECTION, section_id: HOST_ID, columns: {} },
		childRecord(SECTION, CHILD_IN_ID, IN_PROJECT_ID, TEXT),
		childRecord(SECTION, CHILD_OUT_ID, OUT_PROJECT_ID, TEXT),
		childRecord(DENIED_SECTION, CHILD_DENIED_ID, IN_PROJECT_ID, DENIED_TEXT),
		sectionBRecord(1, IN_PROJECT_ID, SHARED_B),
		sectionBRecord(2, OUT_PROJECT_ID, SHARED_B),
		sectionBRecord(3, IN_PROJECT_ID, SHARED_B_IN),
		sectionBRecord(4, IN_PROJECT_ID, SHARED_B_IN),
		sectionCRecord(1, IN_PROJECT_ID, SHARED_C_IN),
		sectionCRecord(2, IN_PROJECT_ID, SHARED_C_IN),
		relatedBPointer(POINTER_B_ACROSS_ID, SECTION_B, 1),
		relatedBPointer(POINTER_B_INSIDE_ID, SECTION_B, 3),
		relatedBPointer(POINTER_B_HIDDEN_ID, SECTION_B, 2),
		relatedBPointer(POINTER_C_INSIDE_ID, SECTION_C, 1),
	],
});

const userLocator = (from: string, sectionTipo: string, sectionId: number) => ({
	id: 1,
	type: 'dd151',
	section_id: sectionId,
	section_tipo: sectionTipo,
	from_component_tipo: from,
});

async function insertRow(table: string, sectionTipo: string, sectionId: number, columns: object) {
	const entries = Object.entries(columns);
	const names = entries.map(([name]) => `"${name}"`).join(', ');
	const values = entries.map((_, index) => `$${index + 3}::text::jsonb`).join(', ');
	await sql.unsafe(
		`INSERT INTO "${table}" (section_tipo, section_id, ${names}) VALUES ($1, $2, ${values})`,
		[sectionTipo, sectionId, ...entries.map(([, value]) => encodeForJsonb(value))],
	);
}

/** One activity row naming `whereTipo`, written by `whoId`, tagged by CLIENT_IP for the sweep. */
async function insertActivity(whereTipo: string, whoId: number) {
	await sql.unsafe(
		// Two days back: the metric's window is [today - N, today), today excluded.
		`INSERT INTO matrix_activity (section_tipo, timestamp, relation, string)
		 VALUES ('dd542', (CURRENT_DATE - 2) + TIME '12:00', $1::text::jsonb, $2::text::jsonb)`,
		[
			JSON.stringify({ dd543: [userLocator('dd543', 'dd128', whoId)] }),
			JSON.stringify({
				dd546: [{ lang: 'lg-nolan', value: whereTipo }],
				dd544: [{ lang: 'lg-nolan', value: CLIENT_IP }],
			}),
		],
	);
}

function clearSecurityCaches() {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
}

async function sweep() {
	await assertTestDatabase('scope_records_native sweep');
	await deleteMatrixRecord('matrix_users', 'dd128', USER_ID);
	await deleteMatrixRecord('matrix_profiles', 'dd234', PROFILE_ID);
	await sql.unsafe("DELETE FROM matrix_activity WHERE string->'dd544'->0->>'value' = $1", [
		CLIENT_IP,
	]);
	await sql
		.unsafe('DELETE FROM matrix_component_locks WHERE user_id = $1', [USER_ID])
		.catch(() => undefined);
	clearSecurityCaches();
}

async function contextFor(userId: number) {
	const session = getSession(createSession(userId, `zzsrd_${userId}`, userId === -1));
	return {
		requestId: 'scope_records_native',
		clientIp: CLIENT_IP,
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal: await resolvePrincipal(userId),
	};
}

async function call(userId: number, rqo: Record<string, unknown>) {
	return dispatchRqo(rqo as never, (await contextFor(userId)) as never);
}

const codeOf = (body: Record<string, unknown>) =>
	(body.error as { code?: string } | undefined)?.code;

/** Run `fn` as `principal` inside a dispatched-shaped request WITH a scope ledger. */
function judged<T>(principal: Principal, fn: () => Promise<T>): Promise<T> {
	const ledger: RecordScopeLedger = newRecordScopeLedger();
	return runWithRequestContext(
		{
			principal,
			session: null,
			requestId: 'scope_records_probe',
			clientIp: CLIENT_IP,
			recordScope: ledger,
		},
		fn,
	);
}

const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

describe.if(DB_READY)('the one record-scope rule (W2)', () => {
	let persona: Principal;

	beforeAll(async () => {
		await assertTestDatabase('scope_records_native');
		await sweep();
		await ensureSituation(SITUATION);
		await insertRow('matrix_profiles', 'dd234', PROFILE_ID, {
			string: { dd237: [{ id: 1, lang: 'lg-eng', value: 'zzsrd profile' }] },
			misc: {
				dd774: [
					{ id: 1, tipo: AREA, section_tipo: AREA, value: 1 },
					// Section WRITE (2): the frame-target leg (RCX-127) needs the grant to
					// pass so the RECORD scope is what refuses; component levels still decide reads.
					{ id: 2, tipo: SECTION, section_tipo: SECTION, value: 2 },
					{ id: 3, tipo: TEXT, section_tipo: SECTION, value: 1 },
					{ id: 4, tipo: EDITABLE, section_tipo: SECTION, value: 2 },
					{ id: 5, tipo: RELATED, section_tipo: SECTION, value: 1 },
					{ id: 6, tipo: JSON_COMPONENT, section_tipo: SECTION, value: 1 },
					{ id: 7, tipo: CHILDREN, section_tipo: SECTION, value: 1 },
					// RCY-035 deep (two sections): the hop component, and the leaf component
					// at the row's section AND at each section a client may declare instead
					// — so the step's own pre-check admits every spelling and the '!!' key
					// is what decides.
					{ id: 8, tipo: RELATED_B, section_tipo: SECTION, value: 1 },
					{ id: 9, tipo: EDITABLE_B, section_tipo: SECTION_B, value: 1 },
					{ id: 10, tipo: EDITABLE_B, section_tipo: SECTION, value: 1 },
					{ id: 11, tipo: EDITABLE_B, section_tipo: EXEMPT_SECTION, value: 1 },
					{ id: 12, tipo: EDITABLE_B, section_tipo: SECTION_C, value: 1 },
					{ id: 13, tipo: CONF_INDEX, section_tipo: SECTION, value: 1 },
					{ id: 14, tipo: INDEX, section_tipo: SECTION, value: 1 }, // RCZ-108 teeth
				],
			},
		});
		await insertRow('matrix_users', 'dd128', USER_ID, {
			string: { dd132: [{ id: 1, lang: 'lg-nolan', value: `zzsrd_${USER_ID}` }] },
			relation: {
				dd131: [userLocator('dd131', 'dd64', 1)],
				dd244: [userLocator('dd244', 'dd64', 2)],
				dd515: [userLocator('dd515', 'dd64', 2)],
				dd1725: [userLocator('dd1725', 'dd234', PROFILE_ID)],
				dd170: [userLocator('dd170', 'dd153', IN_PROJECT_ID)],
			},
		});
		await insertActivity(SECTION, USER_ID);
		await insertActivity(DENIED_SECTION, USER_ID);
		clearSecurityCaches();
		persona = await resolvePrincipal(USER_ID);
	});

	afterAll(async () => {
		await sweep();
		expect(await dropSituation(SITUATION)).toBe(0);
	});

	test('the persona is a non-admin holding the section at read', () => {
		expect(persona).toMatchObject({ isGlobalAdmin: false });
	});

	/* ── A. probes ─────────────────────────────────────────────────────────── */

	describe('A. the runtime checks fire', () => {
		test('assertEmissionScoped: unadmitted → internal.invariant; admitted → passes', async () => {
			await judged(persona, async () => {
				expect(() => assertEmissionScoped('ts_object.buildNodeData', SECTION, IN_SCOPE_ID)).toThrow(
					expect.objectContaining({ code: 'internal.invariant' }),
				);
				const kept = await scopeRecords(persona, SECTION, [IN_SCOPE_ID, OUT_OF_SCOPE_ID]);
				expect(kept).toEqual([IN_SCOPE_ID]);
				expect(() =>
					assertEmissionScoped('ts_object.buildNodeData', SECTION, IN_SCOPE_ID),
				).not.toThrow();
				// What the predicate DROPPED stays unadmitted.
				expect(() =>
					assertEmissionScoped('ts_object.buildNodeData', SECTION, OUT_OF_SCOPE_ID),
				).toThrow(expect.objectContaining({ code: 'internal.invariant' }));
			});
		});

		test('assertEmissionScoped: a global admin and a ledger-less call pass', async () => {
			await judged(ROOT, async () => {
				expect(() =>
					assertEmissionScoped('ts_object.buildNodeData', SECTION, OUT_OF_SCOPE_ID),
				).not.toThrow();
			});
			expect(() =>
				assertEmissionScoped('ts_object.buildNodeData', SECTION, OUT_OF_SCOPE_ID),
			).not.toThrow();
		});

		test('scopeRecords keeps the address form: hits in, out-of-scope hits out', async () => {
			const hits = [
				{ section_tipo: SECTION, section_id: IN_SCOPE_ID, tag: 'a' },
				{ section_tipo: SECTION, section_id: OUT_OF_SCOPE_ID, tag: 'b' },
				{ section_tipo: SECTION, section_id: MISSING_ID, tag: 'c' },
			];
			expect((await scopeRecords(persona, hits)).map((hit) => hit.tag)).toEqual(['a']);
			expect((await scopeRecords(ROOT, hits)).map((hit) => hit.tag)).toEqual(['a', 'b', 'c']);
		});

		test('the dispatch door refuses an unconsulted `scoped` ok and a non-admin `admin_only` ok', async () => {
			const utils = actionTableFor('dd_utils_api');
			const diffusion = actionTableFor('dd_diffusion_api');
			expect(utils?.get_record_info).toBeDefined();
			expect(diffusion?.follow_queue).toBeDefined();
			if (utils === undefined || diffusion === undefined) return;
			const scopedOriginal = utils.get_record_info;
			const adminOriginal = diffusion.follow_queue;
			const blind = async (_rqo: unknown, context: { requestId: string }) => ({
				status: 200,
				body: ok({ leaked: true }, { requestId: context.requestId }),
			});
			try {
				utils.get_record_info = blind as never;
				diffusion.follow_queue = blind as never;
				const scopedAnswer = await call(USER_ID, {
					action: 'get_record_info',
					dd_api: 'dd_utils_api',
					options: { section_tipo: SECTION, section_id: OUT_OF_SCOPE_ID },
				});
				expect(codeOf(scopedAnswer.body)).toBe('internal.invariant');
				expect(JSON.stringify(scopedAnswer.body)).not.toContain('leaked');
				const adminAnswer = await call(USER_ID, {
					action: 'follow_queue',
					dd_api: 'dd_diffusion_api',
					options: {},
				});
				expect(codeOf(adminAnswer.body)).toBe('internal.invariant');
				// Root is unscoped: the same blind handlers answer ok (non-vacuity).
				const rootAnswer = await call(-1, {
					action: 'get_record_info',
					dd_api: 'dd_utils_api',
					options: { section_tipo: SECTION, section_id: OUT_OF_SCOPE_ID },
				});
				expect(rootAnswer.body.ok).toBe(true);
			} finally {
				utils.get_record_info = scopedOriginal as never;
				diffusion.follow_queue = adminOriginal as never;
			}
		});
	});

	/* ── B. behavioural matrix ─────────────────────────────────────────────── */

	describe('B. get_record_jobs (RCX-034)', () => {
		const jobsRqo = (sectionId: number) => ({
			action: 'get_record_jobs',
			dd_api: 'dd_utils_api',
			options: { section_tipo: SECTION, section_id: sectionId },
		});

		test('in scope → 200; out of project ≡ missing → 403 perm.denied', async () => {
			expect((await call(USER_ID, jobsRqo(IN_SCOPE_ID))).body.ok).toBe(true);
			const out = await call(USER_ID, jobsRqo(OUT_OF_SCOPE_ID));
			const missing = await call(USER_ID, jobsRqo(MISSING_ID));
			expect({ status: out.status, code: codeOf(out.body) }).toEqual({
				status: 403,
				code: 'perm.denied',
			});
			expect({ status: missing.status, code: codeOf(missing.body) }).toEqual({
				status: out.status,
				code: codeOf(out.body),
			});
			expect((await call(-1, jobsRqo(OUT_OF_SCOPE_ID))).body.ok).toBe(true);
		});
	});

	describe('B. lock doors (RCX-161)', () => {
		const statusRqo = (sectionId: number, componentTipo: string) => ({
			action: 'get_lock_status',
			dd_api: 'dd_utils_api',
			options: { section_tipo: SECTION, section_id: sectionId, component_tipo: componentTipo },
		});
		const lockRqo = (action: string, sectionId: number, componentTipo: string) => ({
			action: 'update_lock_components_state',
			dd_api: 'dd_utils_api',
			options: {
				section_tipo: SECTION,
				section_id: sectionId,
				component_tipo: componentTipo,
				action,
			},
		});

		test('get_lock_status: in scope → 200; out of project → 403; unreadable component → 403', async () => {
			expect((await call(USER_ID, statusRqo(IN_SCOPE_ID, TEXT))).body.ok).toBe(true);
			expect(codeOf((await call(USER_ID, statusRqo(OUT_OF_SCOPE_ID, TEXT))).body)).toBe(
				'perm.denied',
			);
			expect(codeOf((await call(USER_ID, statusRqo(IN_SCOPE_ID, UNREADABLE))).body)).toBe(
				'perm.denied',
			);
			expect((await call(-1, statusRqo(OUT_OF_SCOPE_ID, TEXT))).body.ok).toBe(true);
		});

		test('a non-integer section_id is refused, never bound', async () => {
			const answer = await call(USER_ID, {
				...statusRqo(IN_SCOPE_ID, TEXT),
				options: { section_tipo: SECTION, section_id: '1 OR 1=1', component_tipo: TEXT },
			});
			expect(codeOf(answer.body)).toBe('request.invalid_options');
		});

		test('focus: writable in scope → 200; read-only component → 403; out of project → 403', async () => {
			expect((await call(USER_ID, lockRqo('focus', IN_SCOPE_ID, EDITABLE))).body.ok).toBe(true);
			expect(codeOf((await call(USER_ID, lockRqo('focus', IN_SCOPE_ID, TEXT))).body)).toBe(
				'perm.denied',
			);
			expect(codeOf((await call(USER_ID, lockRqo('focus', OUT_OF_SCOPE_ID, EDITABLE))).body)).toBe(
				'perm.denied',
			);
			// The caller's own cleanup stays ungated (WC-2026-10-23-own-lock-cleanup-ungated).
			const cleanup = await call(USER_ID, {
				action: 'update_lock_components_state',
				dd_api: 'dd_utils_api',
				options: { section_tipo: SECTION, action: 'delete_user_section_locks' },
			});
			expect(cleanup.body.ok).toBe(true);
		});
	});

	describe('B. get_widget_data containment (RCX-004)', () => {
		test("dd128's user_activity hosted on the tools register → 403, for root too", async () => {
			const rows = (await sql`
				SELECT min(section_id)::int AS id FROM matrix_tools WHERE section_tipo = 'dd1324'
			`) as { id: number | null }[];
			const toolId = rows[0]?.id ?? null;
			expect(toolId).not.toBeNull();
			const rqo = {
				action: 'get_widget_data',
				dd_api: 'dd_component_info',
				source: { tipo: 'dd1537', section_tipo: 'dd1324', section_id: toolId, mode: 'list' },
				options: { widget_name: 'user_activity' },
			};
			expect(codeOf((await call(USER_ID, rqo)).body)).toBe('perm.denied');
			expect(codeOf((await call(-1, rqo)).body)).toBe('perm.denied');
			// CONTAINMENT alone (the widget layer below never runs): an undeclared
			// widget name on the foreign host is refused by the door, not reported
			// as widget.not_defined — which is what it answers on its OWN host.
			const foreign = { ...rqo, options: { widget_name: 'zzsrd_not_declared' } };
			expect(codeOf((await call(-1, foreign)).body)).toBe('perm.denied');
			const own = {
				...foreign,
				source: { tipo: 'dd1537', section_tipo: 'dd128', section_id: USER_ID, mode: 'list' },
			};
			expect(codeOf((await call(-1, own)).body)).toBe('widget.not_defined');
		});

		test('user_activity refuses any host but the users section (the widget layer alone)', async () => {
			const { getInfoWidget, widgetComputeData } = await import(
				'../../src/core/components/component_info/widgets/registry.ts'
			);
			const compute = widgetComputeData(getInfoWidget('user_activity'));
			const context = (sectionTipo: string) => ({
				sectionTipo,
				sectionId: USER_ID,
				mode: 'list',
				lang: 'lg-eng',
				userId: -1,
				isAdmin: true,
			});
			await expect(compute([{}], context('dd1324'))).rejects.toMatchObject({ code: 'perm.denied' });
			expect(Array.isArray(await compute([{}], context('dd128')))).toBe(true);
		});
	});

	describe('B. get_activity_metric (RCX-108)', () => {
		const metricRqo = {
			action: 'get_activity_metric',
			dd_api: 'dd_core_api',
			options: { area_tipo: AREA, range_days: 30 },
		};
		type Metric = {
			days: { by_section: Record<string, number>; by_user: Record<string, number> }[];
			users: unknown[];
		};
		const sectionsOf = (metric: Metric) =>
			new Set(metric.days.flatMap((day) => Object.keys(day.by_section)));

		test('the persona: readable sections only, no per-user split; root: both sections + users', async () => {
			const answer = await call(USER_ID, metricRqo);
			expect(answer.body.ok).toBe(true);
			const metric = answer.body.data as Metric;
			expect(sectionsOf(metric).has(SECTION)).toBe(true);
			expect(sectionsOf(metric).has(DENIED_SECTION)).toBe(false);
			expect(metric.users).toEqual([]);
			expect(metric.days.every((day) => Object.keys(day.by_user).length === 0)).toBe(true);

			const rootMetric = (await call(-1, metricRqo)).body.data as Metric;
			expect(sectionsOf(rootMetric).has(DENIED_SECTION)).toBe(true);
			expect(rootMetric.users.length).toBeGreaterThan(0);
		});

		test('RDA-166: a row about a record out of the reader’s scope is not counted, whoever wrote it', async () => {
			const counted = async (who: number) => {
				const metric = (await call(who, metricRqo)).body.data as Metric;
				return metric.days.reduce((sum, day) => sum + (day.by_section[SECTION] ?? 0), 0);
			};
			const before = { persona: await counted(USER_ID), root: await counted(-1) };
			// the engine's own writer, for the payload shape it stores; then into the window
			for (const id of [IN_SCOPE_ID, OUT_OF_SCOPE_ID]) {
				await logActivity({
					what: 'NEW',
					tipo: SECTION,
					userId: USER_ID,
					host: CLIENT_IP,
					data: { msg: 'scope probe', section_id: id, section_tipo: SECTION, tipo: SECTION },
				});
			}
			await sql.unsafe(
				`UPDATE matrix_activity SET "timestamp" = (CURRENT_DATE - 2) + TIME '12:00'
				 WHERE string->'dd544'->0->>'value' = $1
				   AND misc->'dd551'->0->'value'->>'msg' = 'scope probe'`,
				[CLIENT_IP],
			);
			expect(await counted(-1)).toBe(before.root + 2);
			expect(await counted(USER_ID)).toBe(before.persona + 1);
		});

		test('RDA-690: an edit-open names its record as dd551 `id` — scoped too; a list load is always counted', async () => {
			const counted = async (who: number) => {
				const metric = (await call(who, metricRqo)).body.data as Metric;
				return metric.days.reduce((sum, day) => sum + (day.by_section[SECTION] ?? 0), 0);
			};
			const before = { persona: await counted(USER_ID), root: await counted(-1) };
			// the shapes the read door logs (dd_core_api/read.ts logReadActivity)
			for (const load of [
				{ what: 'LOAD EDIT', id: IN_SCOPE_ID },
				{ what: 'LOAD EDIT', id: OUT_OF_SCOPE_ID },
				{ what: 'LOAD LIST' },
			]) {
				const { what, ...about } = load;
				await logActivity({
					what,
					tipo: SECTION,
					userId: USER_ID,
					host: CLIENT_IP,
					data: { msg: 'scope load probe', tipo: SECTION, ...about },
				});
			}
			await sql.unsafe(
				`UPDATE matrix_activity SET "timestamp" = (CURRENT_DATE - 2) + TIME '12:00'
				 WHERE string->'dd544'->0->>'value' = $1
				   AND misc->'dd551'->0->'value'->>'msg' = 'scope load probe'`,
				[CLIENT_IP],
			);
			expect(await counted(-1)).toBe(before.root + 3);
			expect(await counted(USER_ID)).toBe(before.persona + 2);
		});
	});

	describe('B. relation_related references (RCX-020 class)', () => {
		const page = (principal: Principal) =>
			judged(principal, () =>
				getCalculatedReferencesPage(RELATED, SECTION, HOST_ID, 'lg-eng', {
					showDdoTipos: [TEXT],
					fieldsSeparator: ', ',
					principal,
				}),
			);

		test('every pointer + total; a label only for the in-scope referrer', async () => {
			const scoped = await page(persona);
			expect(scoped.total).toBe(2);
			const byId = new Map(
				scoped.references.map((ref) => [
					Number((ref.value as { section_id: unknown }).section_id),
					ref.label,
				]),
			);
			expect([...byId.keys()].sort()).toEqual([IN_SCOPE_ID, OUT_OF_SCOPE_ID]);
			expect(byId.get(IN_SCOPE_ID)).toContain(`ZZSRD_VALUE_${IN_SCOPE_ID}`);
			expect(byId.get(OUT_OF_SCOPE_ID)).toBeNull();

			const root = await page(ROOT);
			const rootLabels = root.references.map((ref) => ref.label);
			expect(rootLabels.some((label) => label?.includes(`ZZSRD_VALUE_${OUT_OF_SCOPE_ID}`))).toBe(
				true,
			);
		});
	});

	type ChildEntry = { section_tipo: string; section_id: unknown; existence_only?: boolean };
	type ReadPayload = { data?: Record<string, unknown>[]; context?: Record<string, unknown>[] };
	const entryKey = (e: ChildEntry) => `${e.section_tipo}/${Number(e.section_id)}`;
	/** The entries the server marked existence only on THEMSELVES (a withheld record). */
	const markedEntryKeys = (entries: ChildEntry[] | undefined) =>
		(entries ?? [])
			.filter((e) => e.existence_only === true)
			.map(entryKey)
			.sort();
	/** The sections the children node's context sqo marks existence only (D9). */
	const sqoExistenceOnly = (context: Record<string, unknown>[] | undefined, tipo = CHILDREN) => {
		const node = (context ?? []).find((item) => item.tipo === tipo) as
			| { request_config?: { sqo?: { section_tipo?: unknown[] } }[] }
			| undefined;
		const marked = new Set<string>();
		for (const item of node?.request_config ?? []) {
			for (const ddo of item.sqo?.section_tipo ?? []) {
				const section = ddo as { tipo?: string; existence_only?: boolean };
				if (section.existence_only === true && section.tipo !== undefined) marked.add(section.tipo);
			}
		}
		return [...marked].sort();
	};

	describe('B. relation_children content (RCX-274)', () => {
		const childrenRead = async (userId: number, sqo?: Record<string, unknown>) => {
			const result = await call(userId, {
				...(sqo !== undefined ? { sqo } : {}),
				action: 'read',
				dd_api: 'dd_core_api',
				prevent_lock: true,
				options: {},
				source: {
					typo: 'source',
					model: 'component_relation_children',
					tipo: CHILDREN,
					section_tipo: SECTION,
					section_id: HOST_ID,
					mode: 'edit',
					lang: 'lg-eng',
					action: 'get_data',
				},
			});
			expect((result.body as { error?: unknown }).error ?? null).toBeNull();
			const body = (result.body as { data?: ReadPayload }).data ?? {};
			const items = body.data ?? [];
			const own = items.find((item) => item.tipo === CHILDREN) as {
				entries?: ChildEntry[];
				pagination?: { total: number };
			};
			return {
				entries: (own.entries ?? []).map(entryKey).sort(),
				marked: markedEntryKeys(own.entries),
				sqoMarked: sqoExistenceOnly(body.context),
				total: own.pagination?.total,
				text: JSON.stringify(items),
			};
		};
		const ALL_CHILDREN = [
			`${SECTION}/${CHILD_OF_HOST_ID}`,
			`${SECTION}/${CHILD_IN_ID}`,
			`${SECTION}/${CHILD_OUT_ID}`,
			`${DENIED_SECTION}/${CHILD_DENIED_ID}`,
		].sort();

		/** The records the scoped reader may not read: each entry carries its OWN marker (fold S2 #1). */
		const WITHHELD = [`${SECTION}/${CHILD_OUT_ID}`, `${DENIED_SECTION}/${CHILD_DENIED_ID}`].sort();

		test('RCY-151 (review fold): the boundary is asked of the PAGE only, end to end', async () => {
			// a page of 2 out of 4 children: the scope is asked about those 2 —
			// asking the whole set (a precomputed boundary) would ask 4
			const asked: number[] = [];
			const original = recordScopeModule.scopeRecords;
			const spy = spyOn(recordScopeModule, 'scopeRecords').mockImplementation((async (
				...args: Parameters<typeof original>
			) => {
				// scopeRecords is overloaded (address list | section ids | bound rows): this
				// door passes an address list
				asked.push((args[1] as unknown as readonly unknown[]).length);
				return original(...args);
			}) as typeof original);
			try {
				const page = await childrenRead(USER_ID, { section_tipo: [SECTION], limit: 2, offset: 0 });
				expect(page.total).toBe(4);
			} finally {
				spy.mockRestore();
			}
			expect(asked.length).toBeGreaterThan(0);
			expect(Math.max(...asked)).toBeLessThanOrEqual(2);
		});

		test('every child stays an entry; only the in-scope child expands its content', async () => {
			const scoped = await childrenRead(USER_ID);
			expect(scoped.entries).toEqual(ALL_CHILDREN);
			expect(scoped.total).toBe(ALL_CHILDREN.length);
			// the withheld RECORDS are marked on their locators (a readable section
			// has no sqo marker to carry it); the unreadable SECTION is marked in
			// the node's sqo (D9), the readable one never
			expect(scoped.marked).toEqual(WITHHELD);
			expect(scoped.sqoMarked).toEqual([DENIED_SECTION]);
			expect(scoped.text).toContain(`ZZSRD_CHILD_${CHILD_IN_ID}`);
			expect(scoped.text).not.toContain(`ZZSRD_CHILD_${CHILD_OUT_ID}`);
			expect(scoped.text).not.toContain(`ZZSRD_CHILD_${CHILD_DENIED_ID}`);

			const root = await childrenRead(-1);
			expect(root.entries).toEqual(ALL_CHILDREN);
			expect(root.marked).toEqual([]);
			expect(root.sqoMarked).toEqual([]);
			for (const id of [CHILD_IN_ID, CHILD_OUT_ID, CHILD_DENIED_ID]) {
				expect(root.text).toContain(`ZZSRD_CHILD_${id}`);
			}
		});

		test('the section edit read (the resolver door) withholds the same children', async () => {
			const sectionRead = async (userId: number) => {
				const result = await call(userId, {
					action: 'read',
					dd_api: 'dd_core_api',
					prevent_lock: true,
					options: {},
					source: {
						typo: 'source',
						model: 'section',
						tipo: SECTION,
						section_tipo: SECTION,
						section_id: HOST_ID,
						mode: 'edit',
						lang: 'lg-eng',
						action: 'search',
					},
					sqo: {
						section_tipo: [SECTION],
						limit: 1,
						offset: 0,
						filter_by_locators: [{ section_tipo: SECTION, section_id: HOST_ID }],
					},
				});
				expect((result.body as { error?: unknown }).error ?? null).toBeNull();
				const body = (result.body as { data?: ReadPayload }).data ?? {};
				const own = (body.data ?? []).find((item) => item.tipo === CHILDREN) as
					| { entries?: ChildEntry[] }
					| undefined;
				return {
					text: JSON.stringify(body),
					marked: markedEntryKeys(own?.entries),
					sqoMarked: sqoExistenceOnly(body.context, CHILDREN),
				};
			};
			const scopedRead = await sectionRead(USER_ID);
			expect(scopedRead.marked).toEqual(WITHHELD);
			expect(scopedRead.sqoMarked).toEqual([DENIED_SECTION]);
			const scoped = scopedRead.text;
			expect(scoped).toContain(`ZZSRD_CHILD_${CHILD_IN_ID}`);
			expect(scoped).not.toContain(`ZZSRD_CHILD_${CHILD_OUT_ID}`);
			expect(scoped).not.toContain(`ZZSRD_CHILD_${CHILD_DENIED_ID}`);
			const root = (await sectionRead(-1)).text;
			for (const id of [CHILD_IN_ID, CHILD_OUT_ID, CHILD_DENIED_ID]) {
				expect(root).toContain(`ZZSRD_CHILD_${id}`);
			}
		});
	});

	describe('B. a configured relation_index withholds out-of-scope pointers (RCY-033)', () => {
		const indexRead = async (userId: number) => {
			const result = await call(userId, {
				action: 'read',
				dd_api: 'dd_core_api',
				prevent_lock: true,
				options: {},
				source: {
					typo: 'source',
					model: 'component_relation_index',
					tipo: CONF_INDEX,
					section_tipo: SECTION,
					section_id: HOST_ID,
					mode: 'edit',
					lang: 'lg-eng',
					action: 'get_data',
				},
				sqo: { section_tipo: [SECTION], limit: 10, offset: 0 },
			});
			expect((result.body as { error?: unknown }).error ?? null).toBeNull();
			const body = (result.body as { data?: ReadPayload }).data ?? {};
			const items = body.data ?? [];
			const own = items.find((item) => item.tipo === CONF_INDEX) as { entries?: ChildEntry[] };
			return {
				entries: (own?.entries ?? []).map(entryKey).sort(),
				marked: markedEntryKeys(own?.entries),
				text: JSON.stringify(items),
			};
		};

		test('every pointer an entry; the out-of-scope records marked and cell-less', async () => {
			const scoped = await indexRead(USER_ID);
			const root = await indexRead(-1);
			expect(scoped.entries).toEqual(root.entries);
			expect(scoped.entries).toContain(`${SECTION}/${CHILD_OUT_ID}`);
			expect(scoped.marked).toEqual(
				[`${SECTION}/${CHILD_OUT_ID}`, `${DENIED_SECTION}/${CHILD_DENIED_ID}`].sort(),
			);
			expect(scoped.text).toContain(`ZZSRD_CHILD_${CHILD_IN_ID}`);
			expect(scoped.text).not.toContain(`ZZSRD_CHILD_${CHILD_OUT_ID}`);
			expect(root.marked).toEqual([]);
			expect(root.text).toContain(`ZZSRD_CHILD_${CHILD_OUT_ID}`);
		});

		test('the section edit read (the emit door) withholds the same pointers', async () => {
			const sectionRead = async (userId: number) => {
				const result = await call(userId, {
					action: 'read',
					dd_api: 'dd_core_api',
					prevent_lock: true,
					options: {},
					source: {
						typo: 'source',
						model: 'section',
						tipo: SECTION,
						section_tipo: SECTION,
						section_id: HOST_ID,
						mode: 'edit',
						lang: 'lg-eng',
						action: 'search',
					},
					sqo: {
						section_tipo: [SECTION],
						limit: 1,
						offset: 0,
						filter_by_locators: [{ section_tipo: SECTION, section_id: HOST_ID }],
					},
				});
				expect((result.body as { error?: unknown }).error ?? null).toBeNull();
				const items = (result.body as { data?: ReadPayload }).data?.data ?? [];
				const own = items.find((item) => item.tipo === CONF_INDEX) as
					| { entries?: ChildEntry[] }
					| undefined;
				return {
					entries: (own?.entries ?? []).map(entryKey).sort(),
					marked: markedEntryKeys(own?.entries),
					// the index's own cells: items emitted from the index
					cells: items
						.filter(
							(item) =>
								(item as { from_component_tipo?: string }).from_component_tipo === CONF_INDEX,
						)
						.map((item) => `${item.section_tipo}/${Number(item.section_id)}`),
				};
			};
			const scoped = await sectionRead(USER_ID);
			const root = await sectionRead(-1);
			expect(scoped.entries).toEqual(root.entries);
			expect(scoped.marked).toEqual(
				[`${SECTION}/${CHILD_OUT_ID}`, `${DENIED_SECTION}/${CHILD_DENIED_ID}`].sort(),
			);
			expect(scoped.cells).not.toContain(`${SECTION}/${CHILD_OUT_ID}`);
			expect(scoped.cells).toContain(`${SECTION}/${CHILD_IN_ID}`);
			expect(root.cells).toContain(`${SECTION}/${CHILD_OUT_ID}`);
		});

		test('teeth (RCZ-108): a withheld hit forced into the SECTION-READ pool trips the emitter check', async () => {
			// The boundary is defeated for the index's PAGE POOL only (it withholds
			// nothing when withheldPageRecords asks), so the out-of-scope pointer reaches
			// emitRelatedListChildren — never admitted by the predicate. Every other
			// caller keeps the real boundary, so no other emitter check fires first.
			const real = relationCoreModule.currentRecordWithholding;
			const spy = spyOn(relationCoreModule, 'currentRecordWithholding').mockImplementation(
				async () =>
					new Error().stack?.includes('withheldPageRecords')
						? async () => new Set<string>()
						: real(),
			);
			const logged = spyOn(console, 'error').mockImplementation(() => {});
			let result: { status: number; body: unknown };
			let asked = 0;
			let errorLines: string[] = [];
			try {
				result = await call(USER_ID, {
					action: 'read',
					dd_api: 'dd_core_api',
					prevent_lock: true,
					options: {},
					source: {
						typo: 'source',
						model: 'section',
						tipo: SECTION,
						section_tipo: SECTION,
						section_id: HOST_ID,
						mode: 'edit',
						lang: 'lg-eng',
						action: 'search',
					},
					sqo: {
						section_tipo: [SECTION],
						limit: 1,
						offset: 0,
						filter_by_locators: [{ section_tipo: SECTION, section_id: HOST_ID }],
					},
				});
				asked = spy.mock.calls.length; // read BEFORE restoring (mockRestore resets it)
				errorLines = logged.mock.calls.map((args) => args.map(String).join(' '));
			} finally {
				spy.mockRestore();
				logged.mockRestore();
			}
			expect(asked).toBeGreaterThan(0); // FLOOR: the boundary was asked
			expect((result.body as { error?: { code?: string } }).error?.code).toBe('internal.invariant');
			// THIS emitter's check fired (not another door's)
			expect(errorLines.join('\n')).toContain('relation_index.emitRelatedListChildren');
		});
	});

	describe('B. writes reaching other records: dataframe delete_target (RCX-127)', () => {
		test('an out-of-project frame target refuses the whole unlink; a dangling one is no refusal', async () => {
			const refused = await applyDataframeDeletePolicy(
				'delete_target',
				[
					{ section_tipo: SECTION, section_id: MISSING_ID },
					{ section_tipo: SECTION, section_id: OUT_OF_SCOPE_ID },
				],
				USER_ID,
			).then(
				() => 'applied',
				(error: { code?: string }) => error.code,
			);
			expect(refused).toBe('perm.denied');
			// The refused target kept its data.
			const rows = (await sql.unsafe(
				`SELECT string FROM matrix_test WHERE section_tipo = $1 AND section_id = $2`,
				[SECTION, OUT_OF_SCOPE_ID],
			)) as { string: Record<string, unknown> | null }[];
			expect(JSON.stringify(rows[0]?.string)).toContain(`ZZSRD_VALUE_${OUT_OF_SCOPE_ID}`);
			// A dangling target (no row) names nothing to wipe: never a refusal.
			await applyDataframeDeletePolicy(
				'delete_target',
				[{ section_tipo: SECTION, section_id: MISSING_ID }],
				USER_ID,
			);
		});
	});

	describe('B. caches a caller keys (RCX-162)', () => {
		test('a structure-context core under an invented section tipo is served, never memoized', async () => {
			const build = (sectionTipo: string, mode: string) =>
				buildStructureContext({
					configFrom: { source: 'own', reason: 'unit-test' },
					tipo: TEXT,
					sectionTipo,
					mode,
					lang: 'lg-eng',
					permissions: 1,
					principal: ROOT,
				} as never);
			await build(SECTION, 'edit');
			const before = structureContextCacheSize();
			for (let index = 0; index < 25; index++) {
				await build(`zzsrdnosuch${index}`, `zzmode${index}`);
			}
			expect(structureContextCacheSize()).toBe(before);
		});
	});

	describe("C. search: the '!!' duplicate aggregate is the caller's records (RCX-128/131)", () => {
		const duplicateSqo = (componentTipo: string) =>
			sanitizeClientSqo({
				section_tipo: [SECTION],
				limit: 50,
				offset: 0,
				filter: {
					$and: [{ q: '!!', path: [{ section_tipo: SECTION, component_tipo: componentTipo }] }],
				},
			} as never);
		const idsFound = async (componentTipo: string, principal: Principal) => {
			const built = await buildSearchSql(duplicateSqo(componentTipo), { principal });
			const rows = (await sql.unsafe(built.sql, built.params as never)) as {
				section_id: number | string;
			}[];
			return rows.map((row) => Number(row.section_id)).sort((a, b) => a - b);
		};

		for (const [family, componentTipo] of [
			['string', EDITABLE],
			['json', JSON_COMPONENT],
		] as const) {
			test(`${family}, shallow: a hidden twin never makes a visible record a duplicate; root sees the pair`, async () => {
				expect(await idsFound(componentTipo, persona)).toEqual([]);
				expect(await idsFound(componentTipo, ROOT)).toEqual([IN_SCOPE_ID, OUT_OF_SCOPE_ID]);
			});
		}

		/** The '!!' leaf with an arbitrary path step / q / q_split (and main sections). */
		const idsForLeaf = async (
			leaf: Record<string, unknown>,
			principal: Principal,
			mains: string[] = [SECTION],
		) => {
			const built = await buildSearchSql(
				sanitizeClientSqo({
					section_tipo: mains,
					limit: 50,
					offset: 0,
					filter: { $and: [leaf] },
				} as never),
				{ principal },
			);
			const rows = (await sql.unsafe(built.sql, built.params as never)) as {
				section_id: number | string;
			}[];
			return rows.map((row) => Number(row.section_id)).sort((a, b) => a - b);
		};

		test("RCY-034: a '!!' under q_split keeps the caller's record ACL; one after a word is text (RDA-657)", async () => {
			const path = [{ section_tipo: SECTION, component_tipo: EDITABLE }];
			const leaf = { q: '!!', q_split: true, path };
			expect(await idsForLeaf(leaf, persona)).toEqual([]);
			// control: root sees the pair (the leaf really finds the duplicate)
			expect(await idsForLeaf(leaf, ROOT)).toEqual([IN_SCOPE_ID, OUT_OF_SCOPE_ID]);
			// no aggregate runs for a sign inside a text: the word `!!` is stored in no record
			const inText = { q: `${SHARED_VALUE} !!`, q_split: true, path };
			expect(await idsForLeaf(inText, ROOT)).toEqual([]);
			expect(await idsForLeaf({ ...inText, q: SHARED_VALUE }, ROOT)).toContain(IN_SCOPE_ID);
		});

		for (const [label, step] of [
			['an exempt section (dd153)', { section_tipo: 'dd153', component_tipo: EDITABLE }],
			['no section at all', { component_tipo: EDITABLE }],
		] as const) {
			test(`RCY-035: the aggregate is keyed on the ROW's section — declaring ${label} on the path changes nothing`, async () => {
				expect(await idsForLeaf({ q: '!!', path: [step] }, persona)).toEqual([]);
				// control: root sees the pair through the same spelling (the leaf is live)
				expect(await idsForLeaf({ q: '!!', path: [step] }, ROOT)).toEqual([
					IN_SCOPE_ID,
					OUT_OF_SCOPE_ID,
				]);
			});
		}

		for (const mains of [
			['dd153', SECTION],
			[SECTION, 'dd153'],
		]) {
			test(`RCY-035 multi-main [${mains.join(', ')}]: each row section keeps its own restriction`, async () => {
				const leaf = { q: '!!', path: [{ section_tipo: SECTION, component_tipo: EDITABLE }] };
				expect(await idsForLeaf(leaf, persona, mains)).toEqual([]);
				expect(await idsForLeaf(leaf, ROOT, mains)).toEqual([IN_SCOPE_ID, OUT_OF_SCOPE_ID]);
			});
		}

		test("RCY-035 deep: a '!!' past a hop is restricted to the caller's records", async () => {
			// One section on both sides of the hop; the two-section legs below pin
			// that the deep key is the hop's ADMITTED sections, not the declared step.
			const leaf = {
				q: '!!',
				path: [
					{ section_tipo: SECTION, component_tipo: RELATED },
					{ section_tipo: SECTION, component_tipo: EDITABLE },
				],
			};
			// DEEP_POINTER relates to IN_SCOPE, whose only twin is out of the persona's scope
			expect(await idsForLeaf(leaf, persona)).toEqual([]);
			expect(await idsForLeaf(leaf, ROOT)).toEqual([DEEP_POINTER_ID]);
		});

		// RCY-035 deep, a related field spanning TWO gated sections: the rows behind
		// the hop are SECTION_B / SECTION_C records (RELATED_B's targets, each under
		// its OWN filter), whatever the client declares on the last step. The key is
		// the hop's ADMITTED sections, each judged on its own predicate: declaring
		// an ungated section must not lift their restriction (widening), declaring
		// another gated section must not swap in ITS restriction (narrowing).
		const deepLeafB = (q: string, declared: string) => ({
			q,
			path: [
				{ section_tipo: SECTION, component_tipo: RELATED_B },
				{ section_tipo: declared, component_tipo: EDITABLE_B },
			],
		});
		for (const [label, declared] of [
			['the row section itself (SECTION_B)', SECTION_B],
			['an UNGATED section of the same table', EXEMPT_SECTION],
			['ANOTHER gated section (SECTION)', SECTION],
		] as const) {
			test(`RCY-035 deep, two admitted sections: '!!' declaring ${label} — each row section keeps its own key`, async () => {
				// SECTION_B/1's hidden twin never counts; the visible pairs B/3-4 and C/1-2 do
				expect(await idsForLeaf(deepLeafB('!!', declared), persona)).toEqual([
					POINTER_B_INSIDE_ID,
					POINTER_C_INSIDE_ID,
				]);
				// control: root sees every duplicate through the same spelling (the leaf is live)
				expect(await idsForLeaf(deepLeafB('!!', declared), ROOT)).toEqual([
					POINTER_B_ACROSS_ID,
					POINTER_B_INSIDE_ID,
					POINTER_B_HIDDEN_ID,
					POINTER_C_INSIDE_ID,
				]);
			});

			test(`deep hop through the link: a plain value declaring ${label} reaches SECTION_B/2 as RELATED_B shows it`, async () => {
				// REVERSED by the owner ruling of 2026-12-30
				// (WC-2026-12-30-link-targets-not-project-scoped): RELATED_B SHOWS
				// EDITABLE_B, so a search through it matches the shown field of a target
				// of another project — the same for every declared spelling. The '!!'
				// twin above still pins that the AGGREGATE counts the caller's records
				// only; a field the link does not show, and dd478, are pinned on a hop
				// in link_search_native / search_path_acl_native.
				expect(await idsForLeaf(deepLeafB(SHARED_B, declared), persona)).toEqual([
					POINTER_B_ACROSS_ID,
					POINTER_B_HIDDEN_ID,
				]);
				expect(await idsForLeaf(deepLeafB(SHARED_B, declared), ROOT)).toEqual([
					POINTER_B_ACROSS_ID,
					POINTER_B_HIDDEN_ID,
				]);
			});
		}

		test("RCY-034: q_operator '!' + a later token '!x' is a '!!' token — decided and restricted, never internal.invariant", async () => {
			const leaf = {
				q: 'ZZSRD_NO_SUCH_VALUE !x',
				q_operator: '!',
				q_split: true,
				path: [{ section_tipo: SECTION, component_tipo: EDITABLE }],
			};
			expect(await idsForLeaf(leaf, persona)).toEqual([]);
			// control: the '!!x' token IS an aggregate (charged) — not an inert leaf
			await expect(
				runWithRequestBudget(new RequestBudget(DUPLICATE_AGGREGATE_UNITS - 1), () =>
					idsForLeaf(leaf, persona),
				),
			).rejects.toMatchObject({ code: 'request.budget_exceeded' });
		});

		test("RCY-034: a literal '!!' INSIDE a word renders no aggregate and is charged nothing", async () => {
			const budget = new RequestBudget(DUPLICATE_AGGREGATE_UNITS - 1);
			const leaf = { q: 'a!!b', path: [{ section_tipo: SECTION, component_tipo: EDITABLE }] };
			expect(await runWithRequestBudget(budget, () => idsForLeaf(leaf, persona))).toEqual([]);
		});

		test('RCY-034 wiring: a caller-scoped search hands the builders recordScoped; an internal one does not', async () => {
			const spy = spyOn(aggregateAcl, 'aggAclClause');
			try {
				const leaf = { q: '!!', path: [{ section_tipo: SECTION, component_tipo: EDITABLE }] };
				await idsForLeaf(leaf, persona);
				const scoped = spy.mock.calls.map(([context]) => context.recordScoped);
				expect(scoped.length).toBeGreaterThan(0);
				expect(scoped.every((flag) => flag === true)).toBe(true);
				spy.mockClear();
				await buildSearchSql(duplicateSqo(EDITABLE)); // internal: no principal
				const internal = spy.mock.calls.map(([context]) => context.recordScoped);
				expect(internal.length).toBeGreaterThan(0);
				expect(internal.every((flag) => flag !== true)).toBe(true);
			} finally {
				spy.mockRestore();
			}
		});

		test("RCY-036: a '!!' leaf under q_split renders ONE aggregate, however often it is written, and is charged one", async () => {
			const leaf = {
				q: '!! !! !! !! !!',
				q_split: true,
				path: [{ section_tipo: SECTION, component_tipo: EDITABLE }],
			};
			// '!!' reads the whole value: it is not cut into words (RDA-021), nor takes one (RDA-1668)
			await expect(idsForLeaf({ ...leaf, q: `!!${SHARED_VALUE}` }, ROOT)).rejects.toMatchObject({
				code: 'search.invalid_sqo',
			});
			const built = await buildSearchSql(
				sanitizeClientSqo({ section_tipo: [SECTION], filter: { $and: [leaf] } } as never),
				{ principal: ROOT },
			);
			expect(built.sql.match(/HAVING/gi)).toHaveLength(1);
			await expect(
				runWithRequestBudget(new RequestBudget(DUPLICATE_AGGREGATE_UNITS - 1), () =>
					idsForLeaf(leaf, persona),
				),
			).rejects.toMatchObject({ code: 'request.budget_exceeded', details: { bound: 'work' } });
			// control: the budget for one aggregate (plus the build's own units) builds
			expect(
				await runWithRequestBudget(new RequestBudget(2 * DUPLICATE_AGGREGATE_UNITS), () =>
					idsForLeaf(leaf, ROOT),
				),
			).toEqual([IN_SCOPE_ID, OUT_OF_SCOPE_ID]);
		});

		test("RCY-036: every '!!' leaf (a full-table aggregate) is charged — past the budget, refused typed", async () => {
			const many = Array.from({ length: 5 }, () => ({
				q: '!!',
				path: [{ section_tipo: SECTION, component_tipo: EDITABLE }],
			}));
			const budget = new RequestBudget(4 * DUPLICATE_AGGREGATE_UNITS);
			await expect(
				runWithRequestBudget(budget, () =>
					buildSearchSql(
						sanitizeClientSqo({ section_tipo: [SECTION], filter: { $or: many } } as never),
						{ principal: persona },
					),
				),
			).rejects.toMatchObject({ code: 'request.budget_exceeded', details: { bound: 'work' } });
		});

		const rowsFound = async (sectionTipos: string[], componentTipo: string, qOperator: string) => {
			const built = await buildSearchSql(
				sanitizeClientSqo({
					section_tipo: sectionTipos,
					limit: 50,
					offset: 0,
					filter: {
						$and: [
							{
								q: null,
								q_operator: qOperator,
								path: [{ section_tipo: SECTION, component_tipo: componentTipo }],
							},
						],
					},
				} as never),
				{ principal: ROOT },
			);
			const rows = (await sql.unsafe(built.sql, built.params as never)) as {
				section_tipo: string;
				section_id: number | string;
			}[];
			return rows.map((row) => `${row.section_tipo}/${Number(row.section_id)}`).sort();
		};

		test("children '*' keys the parent's FULL identity: a same-id parent of another tipo is no match (RCX-130)", async () => {
			expect(await rowsFound([SECTION], CHILDREN, '*')).toEqual([`${SECTION}/${HOST_ID}`]);
			expect(await rowsFound([SECTION], CHILDREN, '!*')).toContain(`${SECTION}/1`);
		});

		test("relation_index '*' keys the row's FULL identity across a multi-section search (RCX-281)", async () => {
			expect(await rowsFound([SECTION, DENIED_SECTION], INDEX, '*')).toEqual([
				`${SECTION}/${HOST_ID}`,
			]);
			expect(await rowsFound([SECTION, DENIED_SECTION], INDEX, '!*')).toContain(
				`${DENIED_SECTION}/${HOST_ID}`,
			);
		});

		test("a later UNION branch's shallow leaves read ITS table: '!!' and children over [Users, scratch] (RCX-278)", async () => {
			const branchRows = async (
				componentTipo: string,
				q: string | null,
				qOperator: string | null,
			) => {
				const built = await buildSearchSql(
					sanitizeClientSqo({
						section_tipo: ['dd128', SECTION],
						limit: 50,
						offset: 0,
						filter: {
							$and: [
								{
									q,
									...(qOperator === null ? {} : { q_operator: qOperator }),
									path: [{ section_tipo: SECTION, component_tipo: componentTipo }],
								},
							],
						},
					} as never),
					{ principal: ROOT },
				);
				expect(built.sql).toContain('UNION ALL');
				expect(built.sql).not.toContain('__dd_branch_table__');
				const rows = (await sql.unsafe(built.sql, built.params as never)) as {
					section_tipo: string;
					section_id: number | string;
				}[];
				return rows.map((row) => `${row.section_tipo}/${Number(row.section_id)}`).sort();
			};
			expect(await branchRows(EDITABLE, '!!', null)).toEqual([
				`${SECTION}/${IN_SCOPE_ID}`,
				`${SECTION}/${OUT_OF_SCOPE_ID}`,
			]);
			expect(await branchRows(CHILDREN, null, '*')).toEqual([`${SECTION}/${HOST_ID}`]);
		});

		test('a deep path past the 63-byte identifier limit still runs: negated filter and order (RCX-285)', async () => {
			const hops = Array.from({ length: 6 }, () => ({
				section_tipo: SECTION,
				component_tipo: RELATED,
			}));
			const deepPath = [...hops, { section_tipo: SECTION, component_tipo: TEXT }];
			const run = async (extra: Record<string, unknown>) => {
				const built = await buildSearchSql(
					sanitizeClientSqo({ section_tipo: [SECTION], limit: 50, offset: 0, ...extra } as never),
					{ principal: ROOT },
				);
				return (await sql.unsafe(built.sql, built.params as never)) as unknown[];
			};
			// Negated → the forward shell (buildJoinChain's LEFT JOIN chain).
			const negated = await run({
				filter: { $and: [{ q: '', q_operator: '!*', path: deepPath }] },
			});
			expect(negated.length).toBeGreaterThan(0);
			const ordered = await run({ order: [{ direction: 'ASC', path: deepPath }] });
			expect(ordered.length).toBeGreaterThan(0);
		});

		test('the root user record stays hidden wherever Users sits in a multi-section search (RCX-279)', async () => {
			const listed = async (sectionTipos: string[]) => {
				const built = await buildSearchSql(
					sanitizeClientSqo({ section_tipo: sectionTipos, limit: 0, offset: 0 } as never),
					{ principal: ROOT },
				);
				const rows = (await sql.unsafe(built.sql, built.params as never)) as {
					section_tipo: string;
					section_id: number | string;
				}[];
				return rows.map((row) => `${row.section_tipo}/${Number(row.section_id)}`);
			};
			for (const order of [
				['dd128', SECTION],
				[SECTION, 'dd128'],
			]) {
				const rows = await listed(order);
				expect(rows).toContain(`dd128/${USER_ID}`);
				expect(rows).toContain(`${SECTION}/${HOST_ID}`);
				expect(rows).not.toContain('dd128/-1');
			}
		});

		test('int4 law: an out-of-int4 pin or relation-leaf id names no row, never 500s (RCX-277)', async () => {
			const TOO_BIG = '99999999999';
			const found = async (extra: Record<string, unknown>) => {
				const built = await buildSearchSql(
					sanitizeClientSqo({ section_tipo: [SECTION], limit: 50, offset: 0, ...extra } as never),
					{ principal: ROOT },
				);
				const rows = (await sql.unsafe(built.sql, built.params as never)) as {
					section_id: number | string;
				}[];
				return rows.map((row) => Number(row.section_id)).sort((a, b) => a - b);
			};
			expect(
				await found({
					filter_by_locators: [
						{ section_tipo: SECTION, section_id: HOST_ID },
						{ section_tipo: SECTION, section_id: TOO_BIG },
					],
				}),
			).toEqual([HOST_ID]);
			// …and never BOUND: Bun binds a JS number untyped today, so the 22003 the
			// audit measured hides behind the driver — the law is "no bind".
			const pinned = await buildSearchSql(
				sanitizeClientSqo({
					section_tipo: [SECTION],
					limit: 50,
					offset: 0,
					filter_by_locators: [{ section_tipo: SECTION, section_id: TOO_BIG }],
				} as never),
				{ principal: ROOT },
			);
			expect(pinned.params.map(Number)).not.toContain(Number(TOO_BIG));
			const pointer = (sectionId: string | number) => ({
				section_tipo: SECTION,
				section_id: sectionId,
				from_component_tipo: RELATED,
			});
			expect(
				await found({
					filter: {
						$and: [
							{
								q: [pointer(HOST_ID), pointer(TOO_BIG)],
								format: 'relation',
								path: [{ section_tipo: SECTION, component_tipo: RELATED }],
							},
						],
					},
				}),
			).toEqual([IN_SCOPE_ID, OUT_OF_SCOPE_ID]);
		});

		test('an order `column` is a structural key only: a jsonb data column is refused (RCX-129)', async () => {
			const ordered = (column: string) =>
				buildSearchSql(
					sanitizeClientSqo({
						section_tipo: [SECTION],
						limit: 50,
						offset: 0,
						order: [{ direction: 'DESC', path: [{ column }] }],
					} as never),
					{ principal: persona },
				);
			for (const column of ['string', 'number', 'misc', 'relation', 'data']) {
				const refused = await ordered(column).then(
					() => 'built',
					(error: { code?: string }) => error.code,
				);
				expect(`${column}: ${refused}`).toBe(`${column}: search.invalid_sqo`);
			}
			expect((await ordered('section_id')).sql).toContain('section_id DESC');
		});
	});
});
