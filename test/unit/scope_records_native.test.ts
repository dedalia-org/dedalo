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

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { actionTableFor, dispatchRqo } from '../../src/core/api/dispatch.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { ok } from '../../src/core/errors/index.ts';
import { getCalculatedReferencesPage } from '../../src/core/relations/related.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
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
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const SECTION = 'zzsrd1';
const TEXT = 'zzsrd2';
const FILTER = 'zzsrd3';
const EDITABLE = 'zzsrd4';
const DENIED_SECTION = 'zzsrd5';
const RELATED = 'zzsrd6';
const UNREADABLE = 'zzsrd7';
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
		string: { [TEXT]: [{ id: 1, lang: 'lg-nolan', value: `ZZSRD_VALUE_${sectionId}` }] },
		relation: {
			[FILTER]: [filterLocator(projectId)],
			...(relatedTo === undefined ? {} : { [RELATED]: [relatedLocator(relatedTo)] }),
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
	],
	records: [
		scopedRecord(IN_SCOPE_ID, IN_PROJECT_ID, HOST_ID),
		scopedRecord(OUT_OF_SCOPE_ID, OUT_PROJECT_ID, HOST_ID),
		scopedRecord(HOST_ID, IN_PROJECT_ID),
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
					{ id: 2, tipo: SECTION, section_tipo: SECTION, value: 1 },
					{ id: 3, tipo: TEXT, section_tipo: SECTION, value: 1 },
					{ id: 4, tipo: EDITABLE, section_tipo: SECTION, value: 2 },
					{ id: 5, tipo: RELATED, section_tipo: SECTION, value: 1 },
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
		expect(persona.isGlobalAdmin).toBe(false);
	});

	/* ── A. probes ─────────────────────────────────────────────────────────── */

	describe('A. the runtime checks fire', () => {
		test('assertEmissionScoped: unadmitted → internal.invariant; admitted → passes', async () => {
			await judged(persona, async () => {
				expect(() => assertEmissionScoped('probe', SECTION, IN_SCOPE_ID)).toThrow(
					expect.objectContaining({ code: 'internal.invariant' }),
				);
				const kept = await scopeRecords(persona, SECTION, [IN_SCOPE_ID, OUT_OF_SCOPE_ID]);
				expect(kept).toEqual([IN_SCOPE_ID]);
				expect(() => assertEmissionScoped('probe', SECTION, IN_SCOPE_ID)).not.toThrow();
				// What the predicate DROPPED stays unadmitted.
				expect(() => assertEmissionScoped('probe', SECTION, OUT_OF_SCOPE_ID)).toThrow(
					expect.objectContaining({ code: 'internal.invariant' }),
				);
			});
		});

		test('assertEmissionScoped: a global admin and a ledger-less call pass', async () => {
			await judged(ROOT, async () => {
				expect(() => assertEmissionScoped('probe', SECTION, OUT_OF_SCOPE_ID)).not.toThrow();
			});
			expect(() => assertEmissionScoped('probe', SECTION, OUT_OF_SCOPE_ID)).not.toThrow();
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
});
