/**
 * RCY-163 — a GLOBAL ADMIN's own dd478 allow-list binds every per-record door,
 * not only the list (WC-2026-08-12-filter-records-enforced: "applies to global
 * admins too").
 *
 * CLASS: the assembler applies the dd478 clause to every principal
 * (sql_assembler.ts buildUserRecordsFilter has no admin arm), while each
 * per-record scope door answered `true` for a global admin BEFORE any leg — so
 * the same admin's list showed record 1 only and get_data / related panels /
 * locator resolution / host gates / the frontier / the dataframe delete door
 * served record 2. Every door's admin arm now asks ONE predicate
 * (security/filter_records.ts globalAdminAllowList: the same list, the same
 * membership), so the per-record answer equals the list answer.
 *
 * Situation: the ACL identity fixture's global admin (level 3 on test3) with a
 * dd478 datum naming test3 → [IN_LIST]; two scratch test3 records built here;
 * CONTROL: an admin with no datum reaches both. Swept in afterAll.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { Glob } from 'bun';
import { aclFilterCandidates } from '../../src/ai/rag/retrieval.ts';
import type { Candidate } from '../../src/ai/rag/types.ts';
import { actionTableFor, dispatchRqo } from '../../src/core/api/dispatch.ts';
import { selectMultiDeleteTargets } from '../../src/core/api/handlers/dd_core_api/delete.ts';
import { metricActivity } from '../../src/core/area/dashboard.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { ok } from '../../src/core/errors/convert.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { applyDataframeDeletePolicy } from '../../src/core/relations/dataframe.ts';
import { currentRecordWithholding } from '../../src/core/relations/relation_core.ts';
import { scopeIndexationGroups } from '../../src/core/section/indexation_grid.ts';
import { routeSectionRead } from '../../src/core/section/read_facade.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import { frontierRecordAllowed } from '../../src/core/security/frontier_scope.ts';
import {
	getPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import {
	assertHostRecordsInScope,
	filterLocatorsInScope,
	principalCanAccessRecord,
	scopeRecords,
} from '../../src/core/security/record_scope.ts';
import { RECORD_SCOPE_POSTURE } from '../../src/core/security/record_scope_doors.ts';
import {
	currentRequestContext,
	runWithRequestContext,
} from '../../src/core/security/request_context.ts';
import {
	assertDoorAnswerScoped,
	assertEmissionScoped,
	isRestrictedAdmin,
	newRecordScopeLedger,
} from '../../src/core/security/scope_ledger.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { openExportGrid } from '../../src/diffusion/export/index.ts';
import { textLinkVerdictOf } from '../../src/diffusion/resolve/resolver.ts';
import { isExternalReferenceSection } from '../../src/external/api/index.ts';
import { exportRecordScope } from '../../tools/tool_export/server/access.ts';
import { readableCompanyEntityId } from '../../tools/tool_numisdata_acquisition/server/index.ts';
import {
	ACL_ADMIN_USER_ID,
	ACL_GRANTED_COMPONENT,
	ACL_GRANTED_SECTION,
	ACL_NON_ADMIN_USER_ID,
	clearAclIdentityCaches,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { type AstNode, nameOf, TYPE_POSITION, walkAst } from '../helpers/ast_walk.ts';

const VALUE_WRAPPER = /^TS(As|Satisfies|NonNull|TypeAssertion|Instantiation)Expression$/;

import { DB_READY } from '../helpers/db_ready.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const SECTION = ACL_GRANTED_SECTION;
const IN_LIST = 9301801;
const OUT_OF_LIST = 9301802;
/** An admin with NO dd478 datum (no user row at all): unrestricted. */
const CONTROL: Principal = { userId: 9301899, isGlobalAdmin: true, isDeveloper: false };

let table = 'matrix_test';
let restricted: Principal;

const at = (sectionId: number) => ({ section_tipo: SECTION, section_id: sectionId });
/** test3's component_portal (targets test3) — the export walk's hop out of IN_LIST. */
const HOP = 'test80';
/** test3's non-translatable input_text — the value behind the hop. */
const HOP_VALUE = 'test162';
const OUTSIDE_VALUE = 'zz-rcy163-outside-the-list';

/** Run `probe` as the SAME admin with their dd478 list removed (the control: same grants). */
const withoutList = <T>(probe: () => Promise<T>): Promise<T> => withList([], probe);

/** Run `probe` as the same admin under another dd478 list. */
async function withList<T>(datum: unknown[], probe: () => Promise<T>): Promise<T> {
	const saved = await sql.unsafe(
		`SELECT misc->'dd478' AS list FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = $1`,
		[ACL_ADMIN_USER_ID],
	);
	const list = (saved as { list: unknown }[])[0]?.list ?? null;
	const setList = async (value: unknown) => {
		await sql.unsafe(
			`UPDATE matrix_users SET misc = jsonb_set(misc, '{dd478}', $2::text::jsonb)
			 WHERE section_tipo = 'dd128' AND section_id = $1`,
			[ACL_ADMIN_USER_ID, encodeForJsonb(value)],
		);
		clearUserFilterRecordsCache();
	};
	await setList(datum);
	try {
		return await probe();
	} finally {
		await setList(list);
	}
}

/** The export of both records through the hop: selection size + whether the outside value leaked. */
async function exportAs(
	principal: Principal,
	records = [at(IN_LIST), at(OUT_OF_LIST)],
): Promise<{ total: number; leaked?: boolean; refused?: string }> {
	const opened = await openExportGrid({
		principal,
		applicationLang: 'lg-eng',
		options: {
			section_tipo: SECTION,
			lang: 'lg-eng',
			data_format: 'value',
			breakdown: 'default',
			ar_ddo_to_export: [
				{
					path: [
						{ section_tipo: SECTION, component_tipo: HOP },
						{ section_tipo: SECTION, component_tipo: HOP_VALUE },
					],
				},
			],
			sqo: { section_tipo: [SECTION], filter_by_locators: records },
		} as never,
	});
	let bytes = '';
	try {
		for await (const line of opened.lines) bytes += JSON.stringify(line);
	} catch (error) {
		// the frontier refuses LOUDLY rather than emit a value the caller cannot read
		return { total: Number(opened.meta.total), refused: String((error as Error).message) };
	}
	return { total: Number(opened.meta.total), leaked: bytes.includes(OUTSIDE_VALUE) };
}

async function sweepRecords(): Promise<void> {
	await assertTestDatabase('admin_allow_list_doors sweep');
	await sql.unsafe(
		`DELETE FROM "${table}" WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[SECTION, [IN_LIST, OUT_OF_LIST]],
	);
}

describe.if(DB_READY)('RCY-163 — a global admin’s dd478 binds every per-record door', () => {
	beforeAll(async () => {
		await assertTestDatabase('admin_allow_list_doors');
		await installAclIdentityFixture();
		table = (await getMatrixTableFromTipo(SECTION)) ?? table;
		await sweepRecords();
		for (const id of [IN_LIST, OUT_OF_LIST]) {
			// IN_LIST points at OUT_OF_LIST through test3's portal (the export frontier's
			// hop); OUT_OF_LIST holds a value an export through that hop would carry.
			await sql.unsafe(
				`INSERT INTO "${table}" (section_tipo, section_id, string, relation)
				 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
				[
					SECTION,
					id,
					encodeForJsonb(
						id === OUT_OF_LIST
							? { [HOP_VALUE]: [{ id: 1, lang: 'lg-nolan', value: OUTSIDE_VALUE }] }
							: {},
					),
					encodeForJsonb(
						id === IN_LIST
							? {
									[HOP]: [
										{
											type: 'dd151',
											section_tipo: SECTION,
											section_id: OUT_OF_LIST,
											from_component_tipo: HOP,
										},
									],
								}
							: {},
					),
				],
			);
		}
		await sql.unsafe(
			`UPDATE matrix_users SET misc = COALESCE(misc, '{}'::jsonb) || $2::text::jsonb
			 WHERE section_tipo = 'dd128' AND section_id = $1`,
			[ACL_ADMIN_USER_ID, encodeForJsonb({ dd478: [{ id: 1, tipo: SECTION, value: [IN_LIST] }] })],
		);
		clearUserFilterRecordsCache();
		clearAclIdentityCaches();
		restricted = await resolvePrincipal(ACL_ADMIN_USER_ID);
	});

	afterAll(async () => {
		await sweepRecords();
		await removeAclIdentityFixture();
		clearUserFilterRecordsCache();
	});

	test('the situation: a global admin whose LIST shows only the allowed record', async () => {
		expect(restricted.isGlobalAdmin).toBe(true);
		const listed = async (principal: Principal) => {
			const query = await buildSearchSql(
				{
					section_tipo: [SECTION],
					filter_by_locators: [at(IN_LIST), at(OUT_OF_LIST)],
					limit: 10,
				},
				{ principal },
			);
			const rows = (await sql.unsafe(query.sql, query.params as never)) as {
				section_id: number;
			}[];
			return rows.map((row) => Number(row.section_id)).sort((a, b) => a - b);
		};
		expect(await listed(restricted)).toEqual([IN_LIST]);
		expect(await listed(CONTROL)).toEqual([IN_LIST, OUT_OF_LIST]);
	});

	test('RDA-1782: the activity metric names only the users of an admin’s own list', async () => {
		const mark = 'zz-rda1782';
		const sweep = () =>
			sql.unsafe(`DELETE FROM matrix_activity WHERE string->'dd544'->0->>'value' = $1`, [mark]);
		await assertTestDatabase('admin_allow_list_doors activity');
		await sweep();
		for (const who of [ACL_ADMIN_USER_ID, ACL_NON_ADMIN_USER_ID]) {
			await sql.unsafe(
				`INSERT INTO matrix_activity (section_tipo, timestamp, relation, string)
				 VALUES ('dd542', (CURRENT_DATE - 2) + TIME '12:00', $1::text::jsonb, $2::text::jsonb)`,
				[
					encodeForJsonb({ dd543: [{ type: 'dd151', section_tipo: 'dd128', section_id: who }] }),
					encodeForJsonb({
						dd546: [{ lang: 'lg-nolan', value: SECTION }],
						dd544: [{ lang: 'lg-nolan', value: mark }],
					}),
				],
			);
		}
		const names = async () => {
			const metric = await metricActivity([SECTION], 30, { perUser: true }, restricted);
			return Object.fromEntries((metric?.users ?? []).map(({ id, label }) => [id, label]));
		};
		try {
			expect(await withoutList(names)).toMatchObject({
				[ACL_ADMIN_USER_ID]: 'zzacl_admin',
				[ACL_NON_ADMIN_USER_ID]: 'zzacl_reader',
			});
			const own = [{ id: 1, tipo: 'dd128', value: [ACL_ADMIN_USER_ID] }];
			expect(await withList(own, names)).toMatchObject({
				[ACL_ADMIN_USER_ID]: 'zzacl_admin',
				[ACL_NON_ADMIN_USER_ID]: `User #${ACL_NON_ADMIN_USER_ID}`,
			});
		} finally {
			await sweep();
		}
	});

	test('principalCanAccessRecord + filterLocatorsInScope answer what the list answers', async () => {
		expect(await principalCanAccessRecord(SECTION, IN_LIST, restricted)).toBe(true);
		expect(await principalCanAccessRecord(SECTION, OUT_OF_LIST, restricted)).toBe(false);
		expect(await principalCanAccessRecord(SECTION, OUT_OF_LIST, CONTROL)).toBe(true);
		const locators = [at(IN_LIST), at(OUT_OF_LIST)];
		expect(await filterLocatorsInScope(locators, restricted, 'dd128')).toEqual([at(IN_LIST)]);
		expect(await filterLocatorsInScope(locators, CONTROL, 'dd128')).toEqual(locators);
	});

	test('scopeRecords — the list, the one-section and the row-set shapes', async () => {
		const hits = [at(IN_LIST), at(OUT_OF_LIST)];
		expect(await scopeRecords(restricted, hits)).toEqual([at(IN_LIST)]);
		expect(await scopeRecords(CONTROL, hits)).toEqual(hits);
		expect(await scopeRecords(restricted, SECTION, [IN_LIST, OUT_OF_LIST])).toEqual([IN_LIST]);
		const rows = {
			sql: `SELECT v.section_tipo, v.section_id FROM (VALUES ($1::text, $2::int), ($1::text, $3::int)) AS v(section_tipo, section_id)`,
			params: [SECTION, IN_LIST, OUT_OF_LIST],
		};
		const idsOf = async (principal: Principal) => {
			const scoped = await scopeRecords(principal, rows);
			const out = (await sql.unsafe(scoped.sql, scoped.params as never)) as {
				section_id: number;
			}[];
			return out.map((row) => Number(row.section_id)).sort((a, b) => a - b);
		};
		expect(await idsOf(restricted)).toEqual([IN_LIST]);
		expect(await idsOf(CONTROL)).toEqual([IN_LIST, OUT_OF_LIST]);
		// Review fold (A2): a row naming NO section, or an uninstalled one, names no
		// record — dropped by the admin arm as the grant leg drops it for anyone else
		// (the arm threw request.invalid_tipo and took the whole answer down)
		const strayRows = {
			sql: `SELECT v.section_tipo, v.section_id FROM (VALUES ($1::text, $2::int), (NULL::text, $2::int), ('zzaldnone1'::text, $2::int)) AS v(section_tipo, section_id)`,
			params: [SECTION, IN_LIST],
		};
		const strayScoped = await scopeRecords(restricted, strayRows);
		const stray = (await sql.unsafe(strayScoped.sql, strayScoped.params as never)) as {
			section_tipo: string | null;
		}[];
		expect(stray.map((row) => row.section_tipo)).toEqual([SECTION]);
	});

	test('the host gate and the frontier refuse the record outside the list', async () => {
		const refused = await assertHostRecordsInScope(restricted, [at(OUT_OF_LIST)], 'rcy163').then(
			() => 'admitted',
			(error: { code?: string }) => error.code,
		);
		expect(refused).toBe('perm.denied');
		await assertHostRecordsInScope(restricted, [at(IN_LIST)], 'rcy163');
		await assertHostRecordsInScope(CONTROL, [at(OUT_OF_LIST)], 'rcy163');
		const scope = (principal: Principal) => ({ principal, surface: 'test', door: 'rcy163' });
		expect(await frontierRecordAllowed(scope(restricted) as never, SECTION, OUT_OF_LIST)).toBe(
			false,
		);
		expect(await frontierRecordAllowed(scope(restricted) as never, SECTION, IN_LIST)).toBe(true);
		expect(await frontierRecordAllowed(scope(CONTROL) as never, SECTION, OUT_OF_LIST)).toBe(true);
	});

	// RCZ-115: the admin arm ran BEFORE the locator carve-outs — with a dd128 entry in
	// the list, root's author locator (dd128/-1, a label every reader resolves) was
	// refused, so a restricted admin's export of any authored column died.
	test('the frontier keeps the carve-outs for a restricted admin (root author label)', async () => {
		const scope = { principal: restricted, surface: 'test', door: 'rcz115' };
		const setList = async (value: unknown) => {
			await sql.unsafe(
				`UPDATE matrix_users SET misc = jsonb_set(misc, '{dd478}', $2::text::jsonb)
				 WHERE section_tipo = 'dd128' AND section_id = $1`,
				[ACL_ADMIN_USER_ID, encodeForJsonb(value)],
			);
			clearUserFilterRecordsCache();
		};
		await setList([
			{ id: 1, tipo: SECTION, value: [IN_LIST] },
			{ id: 2, tipo: 'dd128', value: [ACL_ADMIN_USER_ID] },
		]);
		try {
			expect(await frontierRecordAllowed(scope as never, 'dd128', -1)).toBe(true);
			expect(await frontierRecordAllowed(scope as never, 'dd128', ACL_ADMIN_USER_ID)).toBe(true);
			// the list still binds every other record of the listed section
			expect(await frontierRecordAllowed(scope as never, 'dd128', ACL_ADMIN_USER_ID + 1)).toBe(
				false,
			);
			expect(await frontierRecordAllowed(scope as never, SECTION, OUT_OF_LIST)).toBe(false);
			// test3 binds an external service and owns a component_external: a NON-address id
			// there is a remote record's own id — the component key alone governs it, it is
			// never Number()-ed into the local record it happens to spell (the admin arm made
			// '000<OUT_OF_LIST>' the local OUT_OF_LIST and refused it)
			expect(await isExternalReferenceSection(SECTION)).toBe(true);
			expect(await frontierRecordAllowed(scope as never, SECTION, `000${OUT_OF_LIST}`)).toBe(true);
			// RDA-376: the publication walk asks the same predicate — it kept the old arm, so a
			// restricted admin's run dropped both targets, and said nothing of a refusal
			const published = textLinkVerdictOf({
				options: { principal: restricted, skipPublicationStateCheck: true },
				frontierTargetMemo: new Map(),
				tableCache: new Map(),
				recordCache: new Map(),
				sectionPublishableOverride: new Map(),
			} as never);
			const warned = spyOn(console, 'warn').mockImplementation(() => {});
			try {
				expect(await published('dd128', -1)).toBe(true);
				// admitted by the frontier (nothing is said), but no page can exist for an id that
				// is no record address: the text keeps no link to it (linkedRecordPublished)
				expect(await published(SECTION, `000${OUT_OF_LIST}`)).toBe(false);
				expect(await published(SECTION, IN_LIST)).toBe(true);
				expect(warned.mock.calls.length).toBe(0);
				expect(await published(SECTION, OUT_OF_LIST)).toBe(false);
				expect(String(warned.mock.calls[0]?.[0])).toContain(
					`[frontier] REFUSED diffusion/diffusion.frontier`,
				);
			} finally {
				warned.mockRestore();
			}
		} finally {
			await setList([{ id: 1, tipo: SECTION, value: [IN_LIST] }]);
		}
	});

	test('inverse withholding: the record outside the list is withheld', async () => {
		const withheldFor = (principal: Principal) =>
			runWithRequestContext(
				{ principal, session: null, requestId: 'rcy163', clientIp: '127.0.0.1' },
				async () => {
					const withholding = await currentRecordWithholding();
					if (withholding === undefined) return 'unscoped';
					return [...(await withholding([at(IN_LIST), at(OUT_OF_LIST)] as never))].length;
				},
			);
		expect(await withheldFor(restricted)).toBe(1);
		expect(await withheldFor(CONTROL)).toBe('unscoped');
	});

	test('the dataframe delete_target door refuses a target outside the list (nothing runs)', async () => {
		const ROLLBACK = new Error('rollback');
		const attempt = (id: number) =>
			withTransaction(async () => {
				await applyDataframeDeletePolicy('delete_target', [at(id)], ACL_ADMIN_USER_ID);
				throw ROLLBACK; // the wipe is a commit action: rolled back, never runs
			}).then(
				() => 'committed',
				(error: { code?: string }) => (error === ROLLBACK ? 'admitted' : error.code),
			);
		expect(await attempt(OUT_OF_LIST)).toBe('perm.denied');
		expect(await attempt(IN_LIST)).toBe('admitted');
		const kept = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM "${table}" WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
			[SECTION, [IN_LIST, OUT_OF_LIST]],
		)) as { n: number }[];
		expect(kept[0]?.n).toBe(2);
	});
	// Review fold (RCY-163): three doors kept an `isGlobalAdmin` shortcut that skipped
	// the admin's own list — the export selection + its frontier, the RAG record check
	// and the numisdata acquisition's company pick (isRecordInScope, covered above).
	test('the EXPORT selects only the listed record, and its walk does not cross the hop to the other', async () => {
		const outcome = await exportAs(restricted);
		expect(outcome.total).toBe(1);
		expect(outcome.leaked).toBeUndefined();
		expect(outcome.refused).toContain(
			`no record access to ${SECTION}.${HOP_VALUE} (record ${OUT_OF_LIST})`,
		);
		// CONTROL: the same admin, list removed — both records, the hop's value included
		expect(await withoutList(() => exportAs(restricted))).toEqual({ total: 2, leaked: true });
	}, 60000);

	// Review fold of 3c8e9394e3: the restricted admin's frontier is RECORD-ONLY. Neither
	// the hop nor its value component is granted to the admin's profile (Gate B admits
	// every component to an admin) — a walk that stays inside the list exports whole.
	test('a restricted admin crossing INSIDE their list is not refused on component grants', async () => {
		const setHop = (id: number) =>
			sql.unsafe(
				`UPDATE "${table}" SET relation = $3::text::jsonb, string = $4::text::jsonb
				 WHERE section_tipo = $1 AND section_id = $2`,
				[
					SECTION,
					IN_LIST,
					encodeForJsonb({
						[HOP]: [
							{ type: 'dd151', section_tipo: SECTION, section_id: id, from_component_tipo: HOP },
						],
					}),
					encodeForJsonb(
						id === IN_LIST
							? { [HOP_VALUE]: [{ id: 1, lang: 'lg-nolan', value: OUTSIDE_VALUE }] }
							: {},
					),
				],
			);
		await setHop(IN_LIST); // IN_LIST → itself, carrying the value
		try {
			expect(await getPermissions(restricted, SECTION, HOP_VALUE)).toBe(0); // ungranted
			const outcome = await exportAs(restricted, [at(IN_LIST)]);
			expect(outcome).toEqual({ total: 1, leaked: true });
		} finally {
			await setHop(OUT_OF_LIST);
		}
	}, 60000);

	test('the RAG record gate drops the record outside the list', async () => {
		const candidate = (sectionId: number): Candidate => ({
			sectionTipo: SECTION,
			sectionId,
			// the component the fixture grants the admin's profile: the gate's component
			// leg admits it, so the record leg is what is measured
			componentTipo: ACL_GRANTED_COMPONENT,
			lang: '',
			chunkIndex: 0,
			sourceText: null,
			sourceKind: null,
			modality: null,
			egressClass: null,
			parentKey: null,
			chunkMeta: null,
		});
		const both = [candidate(IN_LIST), candidate(OUT_OF_LIST)];
		const ids = async (principal: Principal) =>
			(await aclFilterCandidates(principal, both)).map((hit) => hit.sectionId);
		expect(await ids(restricted)).toEqual([IN_LIST]);
		expect(await withoutList(() => ids(restricted))).toEqual([IN_LIST, OUT_OF_LIST]);
	});

	test('the export DOWNLOAD re-check fingerprints the admin’s list (no list = the flag-only hash, unchanged)', async () => {
		const flagOnly = createHash('sha256')
			.update(JSON.stringify({ global_admin: true }))
			.digest('hex')
			.slice(0, 32);
		const listed = await exportRecordScope(restricted);
		expect(listed).not.toBe(flagOnly);
		expect(await withoutList(() => exportRecordScope(restricted))).toBe(flagOnly);
	});

	// RDA-1506: a grid group carries its top record's id and head cells, and is scoped apart
	// from its rows: the rows' own check does not stand for it.
	test('the indexation grid drops a group whose top record is outside the admin’s list', async () => {
		const groups = () =>
			new Map([
				[SECTION, new Map([IN_LIST, OUT_OF_LIST].map((id) => [String(id), [{ row: IN_LIST }]]))],
			]);
		const tops = async (principal: Principal) => [
			...((await scopeIndexationGroups(groups(), principal)).get(SECTION)?.keys() ?? []),
		];
		expect(await tops(restricted)).toEqual([String(IN_LIST)]);
		expect(await withoutList(() => tops(restricted))).toEqual([
			String(IN_LIST),
			String(OUT_OF_LIST),
		]);
		expect(await tops(CONTROL)).toEqual([String(IN_LIST), String(OUT_OF_LIST)]);
	});

	// RCZ-286: the tool site — tool_numisdata_acquisition's company pick — by its
	// OUTCOME, not a spelling. readableCompanyEntityId is the pick's whole readability
	// decision, parameterised by the entity section, so it runs on test3 with no
	// numisdata ontology: any admin shortcut (`?:`, `||`, `if … return`, a helper)
	// lets OUT_OF_LIST through and goes red here.
	test('the numisdata company pick refuses an entity outside the admin’s list', async () => {
		expect(await readableCompanyEntityId(SECTION, IN_LIST, restricted)).toBe(IN_LIST);
		expect(await readableCompanyEntityId(SECTION, OUT_OF_LIST, restricted)).toBeNull();
		expect(await readableCompanyEntityId(SECTION, OUT_OF_LIST, CONTROL)).toBe(OUT_OF_LIST);
		expect(await withoutList(() => readableCompanyEntityId(SECTION, OUT_OF_LIST, restricted))).toBe(
			OUT_OF_LIST,
		);
		expect(await readableCompanyEntityId(SECTION, '9301801', restricted)).toBeNull();
	});

	// RCZ-296: the CLASS backstop. Both runtime checks (the emitter's assertEmissionScoped,
	// the dispatch door's assertDoorAnswerScoped) skipped EVERY global admin, so a door
	// that ignored a restricted admin's list stayed green unless a leg above named it.
	// A restricted admin is now a judged principal: a door's admission must be on the
	// ledger, and an unadmitted emission is refused.
	test('a restricted admin is a JUDGED principal — the class backstop (RCZ-296)', async () => {
		expect(await isRestrictedAdmin(restricted)).toBe(true);
		expect(await isRestrictedAdmin(CONTROL)).toBe(false);
		const inRequest = <T>(
			principal: Principal,
			restrictedAdmin: boolean,
			work: () => Promise<T>,
		) => {
			const ledger = newRecordScopeLedger();
			ledger.restrictedAdmin = restrictedAdmin;
			return runWithRequestContext(
				{ requestId: 'rcz296', clientIp: '127.0.0.1', principal, recordScope: ledger } as never,
				work,
			);
		};
		const emit = (sectionId: number) => () => {
			try {
				assertEmissionScoped('read.get_data.context_record', SECTION, sectionId);
				return Promise.resolve('emitted');
			} catch (error) {
				return Promise.resolve((error as { code?: string }).code ?? String(error));
			}
		};
		// a door that asked the predicate: its admin-arm admission is on the ledger
		expect(
			await inRequest(restricted, true, async () => {
				expect(await principalCanAccessRecord(SECTION, IN_LIST, restricted)).toBe(true);
				expect(await scopeRecords(restricted, SECTION, [IN_LIST, OUT_OF_LIST])).toEqual([IN_LIST]);
				return emit(IN_LIST)();
			}),
		).toBe('emitted');
		// a door that ignored the list (emits with no admission) is refused
		expect(await inRequest(restricted, true, emit(OUT_OF_LIST))).toBe('internal.invariant');
		// an unrestricted admin stays unjudged
		expect(await inRequest(CONTROL, false, emit(OUT_OF_LIST))).toBe('emitted');
		// the door check: an unconsulted `scoped` ok to a restricted admin is refused;
		// `admin_only` is not (they ARE a global admin)
		const unconsulted = newRecordScopeLedger();
		unconsulted.restrictedAdmin = true;
		expect(() => assertDoorAnswerScoped('x:y', 'scoped', unconsulted, true)).toThrow();
		expect(() => assertDoorAnswerScoped('x:y', 'admin_only', unconsulted, true)).not.toThrow();
		expect(() => assertDoorAnswerScoped('x:y', 'admin_only', unconsulted, false)).toThrow();
	});

	// RCZ-296 WIRING, through the real door: dispatch must mark a restricted admin's
	// request ledger (runHandlerScoped) and judge their answers (judgedAnswer), and an
	// admin_only door must still admit them (judgeRecordScope passes isGlobalAdmin).
	// A probe handler swapped into the live table answers ok WITHOUT consulting the
	// record-scope predicate: judged → internal.invariant; the same admin without a list
	// is unjudged → ok.
	test('dispatch judges a restricted admin — the wiring, not a hand-set ledger (RCZ-296)', async () => {
		const token = createSession(ACL_ADMIN_USER_ID, 'rcz296_dispatch', true);
		const session = getSession(token);
		expect(session?.isGlobalAdmin).toBe(true);
		const flags: unknown[] = [];
		const viaDispatch = async (apiClass: string, action: string): Promise<string> => {
			const table = actionTableFor(apiClass);
			if (table === undefined) throw new Error(`${apiClass}: no action table`);
			const original = table[action];
			table[action] = async (_rqo, context) => {
				flags.push(currentRequestContext()?.recordScope?.restrictedAdmin);
				return { status: 200, body: ok({ probe: true }, { requestId: context.requestId }) };
			};
			try {
				const result = await dispatchRqo(
					{ action, dd_api: apiClass, options: {} } as Rqo,
					{
						requestId: 'rcz296-dispatch',
						clientIp: '127.0.0.1',
						session,
						csrfCandidate: session?.csrfToken ?? null,
					} as never,
				);
				const body = result.body as { ok?: boolean; error?: { code?: string } };
				return body.ok === true ? 'ok' : (body.error?.code ?? `status ${result.status}`);
			} finally {
				if (original === undefined) delete table[action];
				else table[action] = original;
			}
		};
		expect(RECORD_SCOPE_POSTURE.get('dd_core_api:start')?.records).toBe('scoped');
		expect(
			RECORD_SCOPE_POSTURE.get('dd_utils_api:convert_search_object_to_sql_query')?.records,
		).toBe('admin_only');
		// judged: a scoped door's unconsulted ok answer is refused
		expect(await viaDispatch('dd_core_api', 'start')).toBe('internal.invariant');
		// an admin_only door still admits a global admin who has a list
		expect(await viaDispatch('dd_utils_api', 'convert_search_object_to_sql_query')).toBe('ok');
		expect(flags).toEqual([true, true]);
		// the control: the same admin with no list is unjudged
		expect(await withoutList(() => viaDispatch('dd_core_api', 'start'))).toBe('ok');
		expect(flags).toEqual([true, true, false]);
	});

	test('a real read door, judged for the restricted admin: the listed record is served, the other is not', async () => {
		const read = (sectionId: number) => {
			const ledger = newRecordScopeLedger();
			return runWithRequestContext(
				{
					requestId: 'rcz296r',
					clientIp: '127.0.0.1',
					principal: restricted,
					recordScope: ledger,
				} as never,
				async () => {
					ledger.restrictedAdmin = await isRestrictedAdmin(restricted);
					return JSON.stringify(
						(
							await routeSectionRead(
								{
									action: 'read',
									source: {
										typo: 'source',
										action: 'get_data',
										model: 'component_publication',
										tipo: ACL_GRANTED_COMPONENT,
										section_tipo: SECTION,
										section_id: sectionId,
										mode: 'edit',
									},
								} as never,
								restricted,
							)
						).body,
					);
				},
			);
		};
		// both records carry a granted value (test92 → dd64/1); the marker is its locator
		const MARK = '"section_tipo":"dd64"';
		await sql.unsafe(
			`UPDATE "${table}" SET relation = COALESCE(relation, '{}'::jsonb) || $3::text::jsonb
			 WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
			[
				SECTION,
				[IN_LIST, OUT_OF_LIST],
				encodeForJsonb({
					[ACL_GRANTED_COMPONENT]: [
						{
							type: 'dd151',
							section_tipo: 'dd64',
							section_id: '1',
							from_component_tipo: ACL_GRANTED_COMPONENT,
						},
					],
				}),
			],
		);
		// in the list: served, with no backstop refusal (its admission is on the ledger)
		const inList = await read(IN_LIST);
		expect(inList).toContain(MARK);
		expect(inList).not.toContain('internal.invariant');
		// outside it: the value never leaves
		expect(await read(OUT_OF_LIST)).not.toContain(MARK);
		// CONTROL: the same admin, list removed — the value is served
		expect(await withoutList(() => read(OUT_OF_LIST))).toContain(MARK);
	});

	// RCZ-065: the sqo multi-delete's selection ran as NOBODY (`buildSearchSql(sqo, {})`),
	// so a restricted admin's multi-delete matched — and deleted — what their list hides.
	test('the sqo multi-delete selects only the list (RCZ-065)', async () => {
		const sqo = {
			section_tipo: [SECTION],
			filter_by_locators: [at(IN_LIST), at(OUT_OF_LIST)],
			limit: 'all',
		};
		expect(await selectMultiDeleteTargets(restricted, SECTION, sqo)).toEqual([IN_LIST]);
		expect((await selectMultiDeleteTargets(CONTROL, SECTION, sqo)).sort()).toEqual([
			IN_LIST,
			OUT_OF_LIST,
		]);
		expect(
			(await withoutList(() => selectMultiDeleteTargets(restricted, SECTION, sqo))).sort(),
		).toEqual([IN_LIST, OUT_OF_LIST]);
	});
});

// Static censuses: pure AST, no database (review-diff 4 #12 — they ran behind DB_READY).
describe('RCZ-065 / RCY-163 — static censuses', () => {
	// RCZ-065 class census (review-diff #11: by AST, not a spelling over two roots): EVERY
	// buildSearchSql call of src/ + tools/ hands the assembler a principal — the record ACL
	// (dd478 included) applies only to a principal it is GIVEN. Bound by import binding
	// (renamed, destructured off a dynamic import, a namespace member); `principal:
	// undefined`/`null`, a missing or opaque options argument, or the function handed on as
	// a value are offenders. Blind by construction (a syntax census): a name assembled from
	// pieces (concatenation, a non-literal computed key); eval / Function / a non-literal
	// import() are censused in ssrf_one_guard_tripwire (DYNAMIC_CODE_SITES).
	// The engine's own internal callers are a reasoned list keyed PER
	// ENCLOSING FUNCTION with an exact site count (review-diff 2 #3/#5/#6): a new unbound
	// call anywhere — an exempt file included — is red until reasoned in; live both ways.
	const INTERNAL_SEARCH_CALLERS: Record<string, { sites: number; reason: string }> = {
		'src/core/search/sql_assembler.ts#searchChildrenRecursiveRoots': {
			sites: 1,
			reason:
				"the definer's children_recursive roots pass: re-enters with the caller's OWN options spread (`{ ...options, idsOnly }` — the principal rides in them)",
		},
		'src/core/search/sql_assembler.ts#buildChildrenRecursiveSql': {
			sites: 2,
			reason:
				"the definer's children_recursive plain / combined-SQO re-entries: forward the caller's own options unchanged",
		},
		'src/core/section/record/observers.ts#recomputeInfoObserver': {
			sites: 1,
			reason:
				'observer propagation: finds EVERY referencing record to recompute its stored mirror — an engine write, no row reaches a caller',
		},
		'src/diffusion/resolve/rdf_graph.ts#servicesRecord': {
			sites: 1,
			reason:
				'diffusion RDF service lookup on the publication side: the published graph, built by the diffusion runner, not per request',
		},
		'src/diffusion/resolve/service_filter.ts#matchingIds': {
			sites: 1,
			reason:
				"diffusion RDF service_filter: narrows the linking records of a published graph, a resolution no user's grants may change. The search is pinned to the ids it is given (filter_by_locators) and answers only which of THOSE the stored filter keeps — no row or value leaves; the filter comes from the publication-services record through sanitizeClientSqo, and an invalid one throws",
		},
		'src/core/relations/order_locators.ts#rankLocatorsByColumns': {
			sites: 1,
			reason:
				"the ONE ranking engine, two callers: save-time sort_data_by_column (re-orders a record's OWN stored locators) and the read-time portal view_order (relation_core rankedForView). It returns only the caller's items in a new order — no row or value leaves — and the read path is safe only because assertViewOrder pair-checks every order-path step (column offered + readable) and scopedPortalPage ranks only the ADMITTED locators",
		},
		'src/core/components/component_input_text/hidden_duplicate.ts#anyRecordHolds': {
			sites: 1,
			reason:
				"the hidden half of the `unique` warning (owner ruling RDA-1497, WC-2026-12-25-unique-hidden-duplicate): it runs once with the caller's principal and once as nobody, and only ONE BOOLEAN leaves the module — never an id, a project or a count; the caller's write permission is checked by the API door",
		},
	};

	/** Every buildSearchSql call of `source` without a principal (or the function used as a value). */
	function unboundSearches(file: string, source: string): string[] {
		const program = parse(source, { sourceType: 'module', plugins: ['typescript'] }).program;
		const names = new Set<string>(['buildSearchSql']);
		walkAst(program, [], (node, ancestors) => {
			if (
				node.type === 'ImportSpecifier' &&
				nameOf(node.imported as AstNode) === 'buildSearchSql'
			) {
				names.add(nameOf(node.local as AstNode));
			}
			// a DESTRUCTURING binding (`const { buildSearchSql: b } = await import(…)`)
			if (
				node.type === 'ObjectProperty' &&
				ancestors.at(-1)?.type === 'ObjectPattern' &&
				nameOf(node.key as AstNode) === 'buildSearchSql'
			) {
				// `{ buildSearchSql: b }` and the defaulted `{ buildSearchSql: b = x }` (review-diff 3 #5)
				const raw = node.value as AstNode;
				const value = raw.type === 'AssignmentPattern' ? (raw.left as AstNode) : raw;
				if (value.type === 'Identifier') names.add(value.name as string);
			}
		});
		const out: string[] = [];
		walkAst(program, [], (node, ancestors) => {
			const parent = ancestors.at(-1);
			const line = (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
			// a re-export of the assembler module hands the door out under no census (review-diff 3 #5)
			if (
				(node.type === 'ExportAllDeclaration' || node.type === 'ExportNamedDeclaration') &&
				node.exportKind !== 'type' &&
				/sql_assembler(\.[jt]s)?$/.test(
					((node.source as AstNode | null)?.value as string | undefined) ?? '',
				)
			) {
				out.push(`${file}#<module>:${line} sql_assembler re-exported`);
				return;
			}
			const member = node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression';
			const property = node.property as AstNode | undefined;
			const isRef =
				(node.type === 'Identifier' && names.has(node.name as string)) ||
				(member && node.computed !== true && nameOf(property as AstNode) === 'buildSearchSql') ||
				(member &&
					node.computed === true &&
					property?.type === 'StringLiteral' &&
					property.value === 'buildSearchSql');
			// a TYPE position is not a use; a TS VALUE wrapper (`as`, `!`, `satisfies`) is looked
			// through (review-diff 2 #2)
			if (!isRef || ancestors.some((a) => TYPE_POSITION.test(a.type))) return;
			if (parent?.type === 'MemberExpression' && parent.property === node) return;
			if (parent?.type === 'ImportSpecifier') return;
			if (parent?.type === 'ExportSpecifier') {
				// the definer's own `export { buildSearchSql }`; anywhere else a re-export
				if (
					file !== 'src/core/search/sql_assembler.ts' &&
					parent.local === node &&
					!(ancestors.at(-2) as AstNode | undefined)?.source
				) {
					out.push(`${file}#<module>:${line} buildSearchSql re-exported`);
				}
				return;
			}
			// a key, or a destructuring binding — but a VALUE in an object literal is a hand-over
			if (parent?.type === 'ObjectProperty' && parent.key === node && parent.value !== node) return;
			if (
				parent?.type === 'ObjectProperty' &&
				parent.value === node &&
				ancestors.at(-2)?.type === 'ObjectPattern'
			)
				return;
			if (parent?.type === 'FunctionDeclaration' && parent.id === node) return;
			// the binding of a defaulted destructuring (`{ buildSearchSql: b = x }`)
			if (
				parent?.type === 'AssignmentPattern' &&
				parent.left === node &&
				ancestors.at(-3)?.type === 'ObjectPattern'
			)
				return;
			let position = ancestors.length - 1;
			let operand: AstNode = node;
			while (position >= 0 && VALUE_WRAPPER.test((ancestors[position] as AstNode).type)) {
				operand = ancestors[position] as AstNode;
				position -= 1;
			}
			const user = ancestors[position];
			const where = `${file}#${enclosingFunction(ancestors)}:${line}`;
			if (user?.type !== 'CallExpression' || user.callee !== operand) {
				out.push(`${where} buildSearchSql used as a value`);
				return;
			}
			if (!optionsCarryPrincipal((user.arguments as AstNode[])[1])) {
				out.push(`${where} buildSearchSql without a principal`);
			}
		});
		return out;
	}

	/** The real scan's door: null = a file that can neither call nor re-export the assembler. */
	function scanSearches(file: string, text: string): string[] | null {
		if (!text.includes('buildSearchSql') && !text.includes('sql_assembler')) return null;
		return unboundSearches(file, text);
	}

	/** The name of the innermost NAMED function holding a node (`<module>` at top level). */
	function enclosingFunction(ancestors: readonly AstNode[]): string {
		for (let index = ancestors.length - 1; index >= 0; index -= 1) {
			const holder = ancestors[index] as AstNode;
			if (holder.type === 'FunctionDeclaration' && holder.id) return nameOf(holder.id as AstNode);
			if (
				(holder.type === 'ObjectMethod' || holder.type === 'ClassMethod') &&
				holder.computed !== true
			)
				return nameOf(holder.key as AstNode);
			if (
				holder.type === 'VariableDeclarator' &&
				(holder.id as AstNode).type === 'Identifier' &&
				/Function/.test(((holder.init as AstNode | null)?.type as string | undefined) ?? '')
			)
				return nameOf(holder.id as AstNode);
		}
		return '<module>';
	}

	/**
	 * Do these options hand the assembler a principal? An object literal: a `principal`
	 * property that is not `undefined`/`null`. Any other expression (a conditional, a
	 * spread, a helper call): a principal FLOWS into it — an identifier `principal` or a
	 * `.principal` read. Honest limit: a conditional whose other branch drops it (`principal
	 * ? { principal } : {}` — the internal, principal-less path) is judged by that flow.
	 */
	function optionsCarryPrincipal(options: AstNode | undefined): boolean {
		if (options === undefined) return false;
		if (options.type !== 'ObjectExpression') return flowsPrincipal(options);
		const own = (options.properties as AstNode[]).find(
			(property) =>
				property.type === 'ObjectProperty' &&
				property.computed !== true &&
				nameOf(property.key as AstNode) === 'principal',
		);
		const value = own?.value as AstNode | undefined;
		if (value !== undefined) {
			return (
				value.type !== 'NullLiteral' && !(value.type === 'Identifier' && value.name === 'undefined')
			);
		}
		// no own property: a spread member may carry it
		return (options.properties as AstNode[]).some(
			(property) => property.type === 'SpreadElement' && flowsPrincipal(property),
		);
	}

	/** Does an identifier `principal` or a `.principal` read occur under `node`? */
	function flowsPrincipal(node: AstNode): boolean {
		let found = false;
		walkAst(node, [], (inner, ancestors) => {
			const parent = ancestors.at(-1);
			if (inner.type === 'Identifier' && inner.name === 'principal') {
				const keyOnly =
					parent?.type === 'ObjectProperty' && parent.key === inner && parent.shorthand !== true;
				if (!keyOnly) found = true;
			}
			if (
				(inner.type === 'MemberExpression' || inner.type === 'OptionalMemberExpression') &&
				inner.computed !== true &&
				nameOf(inner.property as AstNode) === 'principal'
			) {
				found = true;
			}
		});
		return found;
	}

	test('census: every buildSearchSql call passes a principal, outside a reasoned internal list (RCZ-065 class)', () => {
		const planted = (source: string) => unboundSearches('planted.ts', source).length;
		// anti-vacuity: every escape shape is convicted, a bound call is not
		expect(planted('await runSearch(await buildSearchSql(sqo, {}));')).toBe(1);
		expect(planted('await buildSearchSql(sqo);')).toBe(1);
		expect(planted('await buildSearchSql(sqo, { principal: undefined });')).toBe(1);
		expect(planted('await buildSearchSql(sqo, opts);')).toBe(1);
		expect(planted('await buildSearchSql(sqo, { ...base, idsOnly: true });')).toBe(1);
		expect(planted('await buildSearchSql(sqo, internal ? { idsOnly: true } : {});')).toBe(1);
		expect(
			planted("import { buildSearchSql as b } from './sql_assembler.ts';\nawait b(sqo, {});"),
		).toBe(1);
		expect(
			planted("const { buildSearchSql: b } = await import('./sql_assembler.ts');\nawait b(sqo);"),
		).toBe(1);
		expect(
			planted("import * as sa from './sql_assembler.ts';\nawait sa.buildSearchSql(sqo, {});"),
		).toBe(1);
		expect(planted('const b = buildSearchSql;')).toBe(1);
		// review-diff 2 #2: an object-literal hand-over and TS value wrappers
		expect(planted('const ops = { find: buildSearchSql };\nawait ops.find(sqo, {});')).toBe(1);
		expect(planted('const ops = { buildSearchSql };')).toBe(1);
		expect(planted('await (buildSearchSql as any)(sqo, {});')).toBe(1);
		expect(planted('await buildSearchSql!(sqo);')).toBe(1);
		expect(planted('const b = buildSearchSql as typeof buildSearchSql;')).toBe(1);
		expect(planted('await (buildSearchSql as typeof buildSearchSql)(sqo, { principal });')).toBe(0);
		expect(planted('type B = typeof buildSearchSql;')).toBe(0);
		// review-diff 3 #5: re-export, computed member, defaulted destructuring, value-bearing TS
		expect(planted("export { buildSearchSql } from '../search/sql_assembler.ts';")).toBe(1);
		expect(planted("export * from '../search/sql_assembler.ts';")).toBe(1);
		// through the SCAN path (prefilter + predicate together, review-diff 4 #5/#9): a barrel
		// that never spells the function is still read
		expect(scanSearches('planted.ts', "export * from '../search/sql_assembler.js';")?.length).toBe(
			1,
		);
		expect(
			planted(
				"import { buildSearchSql } from './sql_assembler.ts';\nexport { buildSearchSql as b };",
			),
		).toBe(1);
		expect(
			planted("import * as sa from './sql_assembler.ts';\nawait sa['buildSearchSql'](sqo, {});"),
		).toBe(1);
		expect(
			planted(
				"const { buildSearchSql: b = fallback } = await import('./sql_assembler.ts');\nawait b(sqo);",
			),
		).toBe(1);
		expect(planted('namespace N { export const q = buildSearchSql(sqo, {}); }')).toBe(1);
		expect(planted('class C { constructor(private q = buildSearchSql(sqo, {})) {} }')).toBe(1);
		expect(planted('await buildSearchSql(sqo, { principal, idsOnly: true });')).toBe(0);
		expect(planted('await buildSearchSql(sqo, principal ? { principal } : {});')).toBe(0);
		expect(
			planted(
				'await buildSearchSql(sqo, { ...(p === undefined ? {} : { principal }), idsOnly: true });',
			),
		).toBe(0);
		expect(planted('await buildSearchSql(sqo, searchOptionsOf(principal, floor));')).toBe(0);
		expect(
			planted('await buildSearchSql(sqo, { principal: caller, recordIntent: "write" });'),
		).toBe(0);
		expect(
			planted(
				"const { buildSearchSql } = await import('./sql_assembler.ts');\nawait buildSearchSql(sqo, { principal });",
			),
		).toBe(0);

		const root = join(import.meta.dir, '..', '..');
		const offenders: string[] = [];
		const internalSeen = new Map<string, number>();
		let files = 0;
		for (const pattern of ['src/**/*.ts', 'tools/**/*.ts']) {
			for (const file of new Glob(pattern).scanSync({ cwd: root })) {
				if (file.endsWith('.d.ts')) continue;
				const text = readFileSync(join(root, file), 'utf8');
				const found = scanSearches(file, text);
				if (found === null) continue;
				files += 1;
				for (const entry of found) {
					const site = entry.slice(0, entry.lastIndexOf(':', entry.indexOf(' ')));
					if (Object.hasOwn(INTERNAL_SEARCH_CALLERS, site)) {
						internalSeen.set(site, (internalSeen.get(site) ?? 0) + 1);
					} else offenders.push(entry);
				}
			}
		}
		expect(files).toBeGreaterThan(30);
		expect(offenders).toEqual([]);
		// live both ways, per site COUNT: a further unbound call in an exempt function is red,
		// and a row whose calls are gone is stale
		expect(Object.fromEntries([...internalSeen].sort())).toEqual(
			Object.fromEntries(
				Object.entries(INTERNAL_SEARCH_CALLERS)
					.map(([site, row]) => [site, row.sites])
					.sort(),
			),
		);
		for (const row of Object.values(INTERNAL_SEARCH_CALLERS)) {
			expect(row.reason.length).toBeGreaterThan(40);
		}
	});

	// review-diff 3 #2 / 4 #0-#3: the rankLocatorsByColumns exemption above rests on WHO reaches
	// the system-scoped ranker. The ranker set is DERIVED (order_locators' exported functions that
	// reach rankLocatorsByColumns); every reference site — import, alias, dynamic-import
	// destructuring, any member access — is keyed file#enclosingFunction with an exact count, and
	// a re-export of order_locators (or of a ranker) is red: a new reacher is red until reasoned in.
	const ORDER_LOCATORS = 'src/core/relations/order_locators.ts';

	/**
	 * order_locators' exported VALUE names that reach the principal-less ranking engine
	 * (review-diff 5 #0/#2): every top-level binding — a function, a `const` of any initialiser
	 * (an arrow, a table `{ rankAll: … }`), a class — reaches when it references a reaching
	 * name; every export form maps to its local (`export function`, `export const`, `export {
	 * a as b }`, `export default`). Fails CLOSED: an export it cannot classify throws.
	 */
	function derivedRankers(text: string): Set<string> {
		const program = parse(text, { sourceType: 'module', plugins: ['typescript'] }).program;
		const references = new Map<string, Set<string>>();
		const exported = new Map<string, string>(); // exported name → local
		const referencedIn = (node: AstNode) => {
			const names = new Set<string>();
			walkAst(node, [], (inner) => {
				if (inner.type === 'Identifier') names.add(inner.name as string);
			});
			return names;
		};
		const bind = (declaration: AstNode, exportedToo: boolean) => {
			if (declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') {
				const name = nameOf(declaration.id as AstNode);
				references.set(name, referencedIn(declaration));
				if (exportedToo) exported.set(name, name);
				return;
			}
			if (declaration.type === 'VariableDeclaration') {
				for (const declarator of declaration.declarations as AstNode[]) {
					const id = declarator.id as AstNode;
					if (id.type !== 'Identifier')
						throw new Error(
							`order_locators: unclassified binding at ${String((declarator.loc as { start: { line: number } }).start.line)}`,
						);
					references.set(id.name as string, referencedIn(declarator));
					if (exportedToo) exported.set(id.name as string, id.name as string);
				}
				return;
			}
			if (
				/^TS(TypeAlias|Interface|Enum|DeclareFunction)/.test(declaration.type) &&
				declaration.type !== 'TSEnumDeclaration'
			)
				return;
			throw new Error(`order_locators: unclassified top-level ${declaration.type}`);
		};
		for (const statement of program.body as AstNode[]) {
			if (statement.type === 'ImportDeclaration') continue;
			// fail CLOSED (review-diff 6 #5/#7): a top-level statement can wire a ranker by
			// assignment (`h.rankAll = rankByColumns`); a 'use strict' prologue is a directive, not
			// a statement, so none is inert (review-diff 7 #10)
			if (statement.type === 'ExpressionStatement') {
				throw new Error('order_locators: a top-level expression statement');
			}
			if (statement.type === 'ExportNamedDeclaration') {
				if (statement.exportKind === 'type') continue;
				if (statement.source) throw new Error('order_locators: a re-export from another module');
				if (statement.declaration) bind(statement.declaration as AstNode, true);
				for (const specifier of (statement.specifiers as AstNode[] | undefined) ?? []) {
					if (specifier.exportKind === 'type') continue;
					exported.set(nameOf(specifier.exported as AstNode), nameOf(specifier.local as AstNode));
				}
				continue;
			}
			if (statement.type === 'ExportDefaultDeclaration') {
				const declaration = statement.declaration as AstNode;
				if (declaration.type === 'Identifier') exported.set('default', declaration.name as string);
				else if (
					(declaration.type === 'FunctionDeclaration' || declaration.type === 'ClassDeclaration') &&
					declaration.id
				) {
					// a NAMED default keeps its local name for the in-module closure (review-diff 6 #9/#10)
					bind(declaration, false);
					exported.set('default', nameOf(declaration.id as AstNode));
				} else {
					references.set('<default>', referencedIn(declaration));
					exported.set('default', '<default>');
				}
				continue;
			}
			if (statement.type === 'ExportAllDeclaration') throw new Error('order_locators: export *');
			bind(statement, false);
		}
		const reaching = new Set(['rankLocatorsByColumns']);
		for (let grew = true; grew; ) {
			grew = false;
			for (const [name, used] of references) {
				if (!reaching.has(name) && [...used].some((callee) => reaching.has(callee))) {
					reaching.add(name);
					grew = true;
				}
			}
		}
		return new Set([...exported].filter(([, local]) => reaching.has(local)).map(([name]) => name));
	}

	/** The literal specifier of a dynamic load (`import()`, `require()`, `import x = require()`), else null. */
	function dynamicLoadSpecifier(node: AstNode): string | null {
		// TS value wrappers / parens seen through on the callee and its object (review-diff 9 #5)
		const bare = (inner: AstNode | undefined): AstNode | undefined => {
			let at = inner;
			while (
				at &&
				/^(TSAs|TSNonNull|TSSatisfies|TSTypeAssertion|Parenthesized)Expression$/.test(at.type)
			) {
				at = at.expression as AstNode;
			}
			return at;
		};
		const callee = bare(node.callee as AstNode | undefined);
		const argument =
			node.type === 'ImportExpression'
				? (node.source as AstNode)
				: node.type === 'CallExpression' &&
						(callee?.type === 'Import' ||
							(callee?.type === 'Identifier' && callee.name === 'require') ||
							// import.meta.require(…) (review-diff 8 #5)
							(callee?.type === 'MemberExpression' &&
								bare(callee.object as AstNode)?.type === 'MetaProperty' &&
								nameOf(callee.property as AstNode) === 'require'))
					? (node.arguments as AstNode[])[0]
					: node.type === 'TSImportEqualsDeclaration'
						? ((node.moduleReference as AstNode).expression as AstNode | undefined)
						: undefined;
		if (argument?.type === 'StringLiteral') return argument.value as string;
		// a template with no expression is a literal too (a non-literal load is censused as
		// run-time code in ssrf_one_guard_tripwire — DYNAMIC_CODE_SITES)
		const quasis = argument?.quasis as AstNode[] | undefined;
		return argument?.type === 'TemplateLiteral' && quasis?.length === 1
			? ((quasis[0] as AstNode).value as { cooked: string }).cooked
			: null;
	}

	/** Every reference site of a ranker in `text`: `file#enclosingFunction` (or `file#<re-export>`). */
	function rankerReach(file: string, text: string, rankers: ReadonlySet<string>): string[] {
		const program = parse(text, { sourceType: 'module', plugins: ['typescript'] }).program;
		const locals = new Set<string>();
		const spaces = new Set<string>();
		const out: string[] = [];
		walkAst(program, [], (node, ancestors) => {
			if (node.type === 'ImportSpecifier' && rankers.has(nameOf(node.imported as AstNode))) {
				locals.add(nameOf(node.local as AstNode));
			}
			// a default / namespace import of order_locators (review-diff 6 #1/#4)
			const fromRankers =
				node.type === 'ImportDeclaration' &&
				node.importKind !== 'type' &&
				/order_locators(\.[jt]s)?$/.test((node.source as AstNode).value as string);
			for (const specifier of fromRankers ? (node.specifiers as AstNode[]) : []) {
				const local = nameOf(specifier.local as AstNode);
				if (specifier.type === 'ImportDefaultSpecifier' && rankers.has('default'))
					locals.add(local);
				if (specifier.type === 'ImportNamespaceSpecifier') spaces.add(local);
			}
			if (
				node.type === 'ObjectProperty' &&
				ancestors.at(-1)?.type === 'ObjectPattern' &&
				rankers.has(nameOf(node.key as AstNode))
			) {
				const raw = node.value as AstNode;
				const value = raw.type === 'AssignmentPattern' ? (raw.left as AstNode) : raw;
				if (value.type === 'Identifier') locals.add(value.name as string);
			}
			// a DYNAMIC load of order_locators (`import()`, `require()`, `import x = require()`) is
			// a reach site unless destructured, where the ObjectPattern rule above names the
			// rankers taken (review-diff 7 #9/#11)
			const loaded = dynamicLoadSpecifier(node);
			if (loaded !== null && /order_locators(\.[jt]s)?$/.test(loaded)) {
				let at = ancestors.length - 1;
				while (
					at >= 0 &&
					/^(Await|TSAs|TSNonNull|TSSatisfies|Parenthesized)Expression$/.test(
						ancestors[at]?.type ?? '',
					)
				) {
					at -= 1;
				}
				const holder = ancestors[at];
				const pattern = holder?.type === 'VariableDeclarator' ? (holder.id as AstNode) : null;
				// FAIL CLOSED (review-diff 8 #0/#4/#5/#7/#12): only a flat destructuring — every key
				// static, every value a plain binding, no rest — names exactly what it takes (the
				// ObjectPattern rule above then counts a ranker taken)
				const destructured =
					pattern?.type === 'ObjectPattern' &&
					(pattern.properties as AstNode[]).every((entry) => {
						if (entry.type !== 'ObjectProperty') return false;
						const key = entry.key as AstNode;
						if (entry.computed === true && key.type !== 'StringLiteral') return false;
						const raw = entry.value as AstNode;
						const value = raw.type === 'AssignmentPattern' ? (raw.left as AstNode) : raw;
						return value.type === 'Identifier';
					});
				// …and a member read NAMED after a ranker is the member rule's; any other read
				// (`.then(cb)`, `[k]`, `.unrelated`) hands the module on: a site
				const property = holder?.property as AstNode | undefined;
				const readName =
					holder?.type !== 'MemberExpression' && holder?.type !== 'OptionalMemberExpression'
						? null
						: holder.computed !== true
							? nameOf(property as AstNode)
							: property?.type === 'StringLiteral'
								? (property.value as string)
								: null;
				const namedRead = readName !== null && rankers.has(readName);
				if (!destructured && !namedRead) out.push(`${file}#${enclosingFunction(ancestors)}`);
			}
			if (
				(node.type === 'ExportAllDeclaration' || node.type === 'ExportNamedDeclaration') &&
				node.exportKind !== 'type' &&
				/order_locators(\.[jt]s)?$/.test(
					((node.source as AstNode | null)?.value as string | undefined) ?? '',
				)
			) {
				out.push(`${file}#<re-export>`);
			}
		});
		walkAst(program, [], (node, ancestors) => {
			if (ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type))) return;
			const parent = ancestors.at(-1);
			const member = node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression';
			const property = node.property as AstNode | undefined;
			const memberName = !member
				? null
				: node.computed !== true
					? nameOf(property as AstNode)
					: property?.type === 'StringLiteral'
						? (property.value as string)
						: null;
			if (memberName !== null && rankers.has(memberName)) {
				out.push(`${file}#${enclosingFunction(ancestors)}`);
				return;
			}
			// the whole namespace handed on as a value carries every ranker with it
			const memberObject =
				(parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression') &&
				parent.object === node;
			// a non-literal computed member of the namespace (`ol[k](…)`) may be any ranker (review-diff 7 #2)
			const computedAny =
				memberObject &&
				parent.computed === true &&
				(parent.property as AstNode).type !== 'StringLiteral';
			if (
				node.type === 'Identifier' &&
				spaces.has(node.name as string) &&
				(!memberObject || computedAny) &&
				parent?.type !== 'ImportNamespaceSpecifier'
			) {
				out.push(`${file}#${enclosingFunction(ancestors)}`);
				return;
			}
			if (node.type !== 'Identifier' || !locals.has(node.name as string)) return;
			if (
				parent?.type === 'ImportSpecifier' ||
				parent?.type === 'ImportDefaultSpecifier' ||
				(parent?.type === 'MemberExpression' && parent.property === node)
			)
				return;
			if (parent?.type === 'ObjectProperty' && parent.key === node && parent.value !== node) return;
			if (
				parent?.type === 'ObjectProperty' &&
				parent.value === node &&
				ancestors.at(-2)?.type === 'ObjectPattern'
			)
				return;
			if (
				parent?.type === 'AssignmentPattern' &&
				parent.left === node &&
				ancestors.at(-3)?.type === 'ObjectPattern'
			)
				return;
			if (parent?.type === 'ExportSpecifier') {
				if (parent.local === node && !(ancestors.at(-2) as AstNode | undefined)?.source)
					out.push(`${file}#<re-export>`);
				return;
			}
			out.push(`${file}#${enclosingFunction(ancestors)}`);
		});
		return out;
	}

	test('census: who reaches the principal-less ranker (order_locators) is a reasoned list, per site', () => {
		const root = join(import.meta.dir, '..', '..');
		const rankers = derivedRankers(readFileSync(join(root, ORDER_LOCATORS), 'utf8'));
		// floor: the derivation sees the engine and its read/write fronts
		for (const name of ['rankLocatorsByColumns', 'rankByViewColumn', 'sortByDeclaredOrder']) {
			expect(rankers.has(name), name).toBe(true);
		}
		// review-diff 5 #0/#2: every export form derives (a planted copy of the module)
		const derive = (extra: string) =>
			derivedRankers(
				`async function rankLocatorsByColumns() {}\nasync function rankByColumns() { return rankLocatorsByColumns(); }\n${extra}`,
			);
		expect(
			derive('export const rankAll = async () => rankLocatorsByColumns();').has('rankAll'),
		).toBe(true);
		expect(derive('export { rankByColumns as rankAll };').has('rankAll')).toBe(true);
		expect(derive('export const handlers = { rankAll: rankByColumns };').has('handlers')).toBe(
			true,
		);
		expect(derive('export default rankByColumns;').has('default')).toBe(true);
		expect(derive('export function unrelated() { return 1; }').has('unrelated')).toBe(false);
		expect(() => derive("export * from './x.ts';")).toThrow();
		// review-diff 6 #5/#7/#9/#10/#12: every fail-closed branch, the named default, a class
		expect(() => derive("export { a } from './x.ts';")).toThrow();
		expect(() => derive('export const { a } = obj;')).toThrow();
		expect(() => derive('enum E { A }')).toThrow();
		expect(() => derive('export const h = {};\nh.rankAll = rankByColumns;')).toThrow();
		// a real 'use strict' prologue is program.directives, never body: nothing to carve out
		expect(derivedRankers("'use strict';\nexport function unrelated() { return 1; }").size).toBe(0);
		expect(() => derive("export function unrelated() { return 1; }\n'stray';")).toThrow();
		expect(derive('export class K { m() { return rankByColumns(); } }').has('K')).toBe(true);
		expect(
			derive(
				'export default function rankX() { return rankLocatorsByColumns(); }\nexport function wrapper() { return rankX(); }',
			).has('wrapper'),
		).toBe(true);
		const RANKER_SITES: Record<string, { sites: number; reason: string }> = {
			'src/core/relations/save.ts#applySortByColumn': {
				sites: 1,
				reason:
					"save-time sort_by_column: re-orders the record's OWN stored locators being saved (a write, nothing served)",
			},
			'src/core/relations/relation_core.ts#rankedForView': {
				sites: 1,
				reason:
					'read-time view_order: rankedForView takes a ValidViewOrder (assertViewOrder ran: column offered + readable) and ranks only the scopedPortalPage-ADMITTED locators',
			},
			'src/core/relations/declared_order_reconcile.ts#rankedIfDrifted': {
				sites: 1,
				reason:
					'declared-order reconcile: re-sorts the stored locators of records whose declared order changed (an engine write, nothing served)',
			},
			'src/core/section_record/record_write.ts#applyKeySaveRules': {
				sites: 1,
				reason:
					'the record write chokepoint: every persisted portal is stored in its declared order (an engine write, nothing served)',
			},
		};
		const planted = (source: string) => rankerReach('planted.ts', source, rankers).length;
		// anti-vacuity: every reach form counts once per site; a type position does not
		expect(
			planted(
				"import { rankByViewColumn } from './order_locators.ts';\nawait rankByViewColumn(a, b, c);",
			),
		).toBe(1);
		expect(
			planted(
				"import { rankByViewColumn as r } from './order_locators.ts';\nawait r(a, b, c);\nawait r(d, e, f);",
			),
		).toBe(2);
		expect(
			planted(
				"import * as ol from './order_locators.ts';\nawait ol.rankLocatorsByColumns(a, b, c);",
			),
		).toBe(1);
		expect(planted("await (await import('./order_locators.ts')).sortByDeclaredOrder(a);")).toBe(1);
		expect(
			planted(
				"const { rankLocatorsByColumns: r = x } = await import('./order_locators.ts');\nawait r(a);",
			),
		).toBe(1);
		expect(planted("export { rankByViewColumn } from './order_locators.ts';")).toBe(1);
		expect(planted("export * from './order_locators.ts';")).toBe(1);
		expect(
			planted(
				"import { rankByViewColumn } from './order_locators.ts';\nexport { rankByViewColumn as r };",
			),
		).toBe(1);
		expect(
			planted(
				"import { rankByViewColumn } from './order_locators.ts';\nconst f = rankByViewColumn;",
			),
		).toBe(1);
		expect(
			planted(
				"import type { rankByViewColumn } from './order_locators.ts';\ntype T = typeof rankByViewColumn;",
			),
		).toBe(0);
		// review-diff 6 #1/#4: a default import (when a default is derived) and a namespace handed on
		const withDefault = new Set([...rankers, 'default']);
		expect(
			rankerReach('planted.ts', "import r from './order_locators.ts';\nawait r(a);", withDefault)
				.length,
		).toBe(1);
		expect(planted("import * as ol from './order_locators.ts';\nuse(ol);")).toBe(1);
		// review-diff 7 #2/#9/#11: a computed namespace member; dynamic loads not destructured
		expect(
			planted("import * as ol from './order_locators.ts';\nol[k](a);\nol['unrelated'](a);"),
		).toBe(1);
		expect(planted("const m = await import('./order_locators.ts');\nuse(m);")).toBe(1);
		expect(planted("const { ...rest } = await import('./order_locators.ts');")).toBe(1);
		expect(planted("const m = require('./order_locators.ts');")).toBe(1);
		expect(planted("import m = require('./order_locators.ts');")).toBe(1);
		expect(planted("const { unrelated } = await import('./order_locators.ts');")).toBe(0);
		// review-diff 8: .then hand-ons, computed / nested destructuring, other spellings
		expect(planted("import('./order_locators.ts').then((m) => m[k](a));")).toBe(1);
		expect(planted("import('./order_locators.ts').then(handler);")).toBe(1);
		expect(planted("const { [k]: f } = await import('./order_locators.ts');")).toBe(1);
		expect(
			planted("const { rankByViewColumn: { call } } = await import('./order_locators.ts');"),
		).toBe(1);
		expect(planted('const m = await import(`./order_locators.ts`);\nuse(m);')).toBe(1);
		expect(planted("const m = import.meta.require('./order_locators.ts');")).toBe(1);
		expect(
			planted("const m = (import.meta as any).require('./order_locators.ts');\nm[k](a);"),
		).toBe(1);
		expect(planted("const m = (import.meta.require as any)('./order_locators.ts');")).toBe(1);
		expect(planted("(await import('./order_locators.ts')).unrelated;")).toBe(1);
		// review-diff 5 #4: `implements` is a type position (Babel 8 ClassImplements)
		expect(
			planted(
				"import { rankByViewColumn } from './order_locators.ts';\nclass C implements rankByViewColumn {}",
			),
		).toBe(0);

		const reached = new Map<string, number>();
		for (const pattern of ['src/**/*.ts', 'tools/**/*.ts']) {
			for (const file of new Glob(pattern).scanSync({ cwd: root })) {
				if (file === ORDER_LOCATORS || file.endsWith('.d.ts')) continue;
				const text = readFileSync(join(root, file), 'utf8');
				if (!text.includes('order_locators') && ![...rankers].some((name) => text.includes(name)))
					continue;
				for (const site of rankerReach(file, text, rankers))
					reached.set(site, (reached.get(site) ?? 0) + 1);
			}
		}
		expect(Object.fromEntries([...reached].sort())).toEqual(
			Object.fromEntries(
				Object.entries(RANKER_SITES)
					.map(([site, row]) => [site, row.sites])
					.sort(),
			),
		);
		for (const row of Object.values(RANKER_SITES)) expect(row.reason.length).toBeGreaterThan(40);
	});

	/** The per-record scope decisions: a reader dropped before one of them is unscoped. */
	const SCOPE_DOORS = new Set([
		'isRecordInScope',
		'principalCanAccessRecord',
		'filterLocatorsInScope',
		'scopeRecords',
		'scopeInverseReferenceHits',
		'scopeRecordHits',
		'readableCompanyEntityId',
		'frontierRecordAllowed',
		'rowScopeFor',
		'anyRowInScope',
	]);
	const contains = (node: unknown, test: (node: AstNode) => boolean): boolean => {
		let found = false;
		walkAst(node, [], (inner) => {
			found ||= test(inner);
		});
		return found;
	};
	/** Does this test read the flag, and does it hold FOR an admin (`!p.isGlobalAdmin` does not)? */
	const adminTest = (node: unknown): 'admin' | 'others' | null => {
		let answer: 'admin' | 'others' | null = null;
		walkAst(node, [], (inner, ancestors) => {
			if (inner.type !== 'Identifier' || nameOf(inner) !== 'isGlobalAdmin') return;
			const flips = ancestors.filter((outer) => {
				const literal = (outer.right as AstNode | undefined)?.value;
				return (
					(outer.type === 'UnaryExpression' && outer.operator === '!') ||
					(outer.operator === '!==' && literal === true) ||
					(outer.operator === '===' && literal === false)
				);
			});
			answer = flips.length % 2 === 0 ? 'admin' : 'others';
		});
		return answer;
	};
	const asksScope = (node: unknown) =>
		contains(node, (inner) => {
			if (inner.type !== 'CallExpression') return false;
			const callee = inner.callee as AstNode;
			return SCOPE_DOORS.has(nameOf(callee.type === 'MemberExpression' ? callee.property : callee));
		});
	const EXITS = /^(Return|Throw|Continue)Statement$/;
	const leaves = (node: AstNode): boolean => {
		const last = node.type === 'BlockStatement' ? (node.body as AstNode[]).at(-1) : node;
		return last !== undefined && EXITS.test(last.type);
	};
	/** An `if` on the admin flag whose branch for the others holds a scope door, or that an admin leaves before one. */
	const ifSkipsScope = (node: AstNode, block: AstNode | undefined): boolean => {
		const holds = adminTest(node.test);
		if (holds === null) return false;
		const [adminArm, othersArm] =
			holds === 'admin' ? [node.consequent, node.alternate] : [node.alternate, node.consequent];
		if (asksScope(othersArm)) return true;
		if (!adminArm || !leaves(adminArm as AstNode)) return false;
		const siblings = Array.isArray(block?.body) ? (block.body as AstNode[]) : [];
		return asksScope(siblings.slice(siblings.indexOf(node) + 1));
	};
	/** `admin ? x : door(…)`, `admin || door(…)`, `!admin && door(…)`, `admin ? undefined : principal`. */
	const expressionSkipsScope = (node: AstNode): boolean => {
		if (node.type === 'LogicalExpression')
			return adminTest(node.left) !== null && asksScope(node.right);
		if (node.type !== 'ConditionalExpression') return false;
		const holds = adminTest(node.test);
		if (holds === null) return false;
		const arms = [node.consequent, node.alternate] as AstNode[];
		const [adminArm, othersArm] = holds === 'admin' ? arms : arms.reverse();
		return asksScope(othersArm) || nameOf(adminArm) === 'undefined';
	};
	/** `file#function` of every place that asks the admin flag where a scope decision stands. */
	const adminShortcuts = (file: string, text: string): string[] => {
		const out = new Set<string>();
		const { program } = parse(text, { sourceType: 'module', plugins: ['typescript'] });
		walkAst(program as unknown as AstNode, [], (node, ancestors) => {
			const skips =
				node.type === 'IfStatement'
					? ifSkipsScope(node, ancestors.at(-1))
					: expressionSkipsScope(node);
			if (skips) out.add(`${file}#${enclosingFunction(ancestors)}`);
		});
		return [...out];
	};

	/** The places where the admin arm is lawful: each asks the list elsewhere, or is ruled. */
	const ADMIN_ARMS: Record<string, string> = {
		'src/core/ontology/hierarchy_state.ts#rootProbeFor':
			'ruled by WC-2026-12-11-hierarchy-foreign-target-read-judged: a global admin probes the root in the system view',
	};

	// Every written form of the shortcut (RDA-1782: a regex saw two of them, and the username read
	// of the activity metric used a third). A backstop: the outcome legs above are the proof.
	test('census: no source drops an admin principal before a scope decision', () => {
		const planted = (body: string) => adminShortcuts('p.ts', `async function f() { ${body} }`);
		for (const body of [
			'return p.isGlobalAdmin ? Number(raw) : await readableCompanyEntityId(t, raw, p);',
			'return p.isGlobalAdmin || (await isRecordInScope(t, id, p));',
			'const q = p.isGlobalAdmin ? undefined : p;',
			"if (p !== undefined && !p.isGlobalAdmin) { if (!(await principalCanAccessRecord(s, id, p, 'read'))) return ''; }",
			'if (p.isGlobalAdmin) return SYSTEM; return { view: rowScopeFor(p) };',
			'if (!p.isGlobalAdmin && !(await scope.principalCanAccessRecord(s, id, p))) return;',
		]) {
			expect([body, planted(body)]).toEqual([body, ['p.ts#f']]);
		}
		// control: the grant check alone behind the flag, the record door for everyone
		expect(
			planted(
				'if (!p.isGlobalAdmin && level < 1) return false; return principalCanAccessRecord(s, id, p);',
			),
		).toEqual([]);
		const root = join(import.meta.dir, '..', '..');
		const found: string[] = [];
		let scanned = 0;
		for (const pattern of ['src/**/*.ts', 'tools/**/*.ts']) {
			for (const file of new Glob(pattern).scanSync({ cwd: root })) {
				scanned += 1;
				const text = readFileSync(join(root, file), 'utf8');
				if (text.includes('isGlobalAdmin')) found.push(...adminShortcuts(file, text));
			}
		}
		expect(scanned).toBeGreaterThan(500);
		expect(found.sort()).toEqual(Object.keys(ADMIN_ARMS).sort());
	});
});
