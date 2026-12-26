/**
 * E3 — A dd623 SEARCH PRESET: READ = owner/creator OR public (dd640 = yes);
 * WRITE = owner only (or a global admin). Owner ruling 2026-12-11, RCY-040.
 *
 * THE BUG: the owner predicate (sql_assembler.ts buildPresetOwnerFilter) bound
 * only dd655, the editing preset. dd623 — its REAL section, the saved search
 * presets — lives in matrix_list (projects-exempt, a public-list table), so any
 * principal holding the section at all listed, read, rewrote and deleted every
 * other user's presets by id; the client's own `dd640` "public" filter was the
 * only thing keeping a private preset out of a stranger's list.
 *
 * THE RULE: ONE predicate, two intents. `read` = the owner arms (the dd654
 * locator, created_by_user_id) OR the dd640 = yes arm; `write` = the owner
 * arms alone. The list, isRecordInScope and every save/delete door
 * (record_scope.ts assertRecordWriteTarget → principalCanAccessRecord
 * 'write') inherit it. dd655 never gains the public arm.
 *
 * SITUATION: the scope-binding fixture's users A and B (A granted dd623 and its
 * dd624 name at 2, so the write door judges SCOPE, not level); three dd623 rows
 * and one dd655 row written here and swept in afterAll:
 *   privateOfA  dd623, owner A, not public
 *   privateOfB  dd623, owner B, not public
 *   publicOfB   dd623, owner B, dd640 = yes
 *   publicDd655 dd655, owner B, dd640 = yes (the public arm must NOT apply)
 *
 * LOCK leg (C2 review): acquiring a lock (`focus`) is a WRITE-intent question
 * (dd_utils_api lockRecordInScope) — a stranger polls a public row, never locks it.
 *
 * CLASS leg (owner ruling 2026-12-13): owner-bound = EVERY section whose REAL
 * section is dd623 (getSectionRealTipo — dd655, dd1781, dd1244, dd25 today) with
 * the same rule; an ownerless row (no dd654) is public ONLY through dd640 and
 * writable by a global admin only. The population is DERIVED from the ontology
 * (every `section` node whose real section is dd623) plus a planted scratch
 * virtual (zzpsv1 → dd623, torn down after) standing for a future one: each is
 * judged by outcome — the list, the read scope and the write scope.
 *
 * Mutants (each red): dd623 dropped from PRESET_SECTIONS; the public arm on the
 * write intent; the public arm dropped; the public arm on every preset section;
 * the lock door asks read intent for focus; isPresetSection reverted to the
 * dd623/dd655 list (class leg: dd1781/dd1244/dd25 + the scratch virtual); the
 * public arm limited to dd623 (class leg: the virtuals' public rows); an
 * ownerless row treated as public (class leg).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { sanitizeClientSqo } from '../../src/core/concepts/sqo.ts';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { insertMatrixRecordWithCounter } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { SI_NO_YES, YES_NO_SECTION } from '../../src/core/ontology/ontology_tipos.ts';
import { getSectionRealTipo } from '../../src/core/ontology/resolver.ts';
import {
	PRESET_OWNER_COMPONENT,
	PRESET_PUBLIC_COMPONENT,
	type Principal,
	resolvePrincipal,
	SEARCH_PRESET_SECTION,
	TEMP_PRESET_SECTION,
} from '../../src/core/security/permissions.ts';
import { isRecordInScope, principalCanAccessRecord } from '../../src/core/security/record_scope.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { scopeBindingSlot } from '../helpers/scope_binding_fixture.ts';
import { buildSearchSql } from '../helpers/search_sql.ts';
import { FakeNode, fakeElement, serveToolClient } from '../helpers/served_tool_client.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';

registerSessionCleanup();

const sb = scopeBindingSlot();
const TABLE = 'matrix_list';
/** dd624 — the preset's name (component_input_text). */
const NAME = 'dd624';
const USERS_SECTION = 'dd128';

const written: { sectionTipo: string; sectionId: number }[] = [];
let A: Principal;
let B: Principal;
let privateOfA = 0;
let privateOfB = 0;
let publicOfB = 0;
let publicDd655 = 0;

const locator = (from: string, sectionTipo: string, sectionId: number) => ({
	id: 1,
	type: 'dd151',
	section_id: sectionId,
	section_tipo: sectionTipo,
	from_component_tipo: from,
});

/** A preset row; `ownerId` null = OWNERLESS (no dd654; created by root, never A or B). */
async function insertPreset(
	sectionTipo: string,
	ownerId: number | null,
	isPublic: boolean,
	label: string,
): Promise<number> {
	const relation: Record<string, unknown> =
		ownerId === null
			? {}
			: { [PRESET_OWNER_COMPONENT]: [locator(PRESET_OWNER_COMPONENT, USERS_SECTION, ownerId)] };
	if (isPublic) {
		relation[PRESET_PUBLIC_COMPONENT] = [
			locator(PRESET_PUBLIC_COMPONENT, YES_NO_SECTION, SI_NO_YES),
		];
	}
	const sectionId = await insertMatrixRecordWithCounter(TABLE, sectionTipo, {
		string: { [NAME]: [{ id: 1, lang: 'lg-nolan', value: label }] },
		relation,
		data: {
			label,
			section_id: null,
			section_tipo: sectionTipo,
			diffusion_info: null,
			created_by_user_id: ownerId ?? -1,
		},
	});
	written.push({ sectionTipo, sectionId });
	return sectionId;
}

async function visibleIds(principal: Principal, sectionTipo: string): Promise<number[]> {
	const sqo = sanitizeClientSqo({ section_tipo: [sectionTipo], limit: 5000, offset: 0 });
	const built = await buildSearchSql(sqo, { principal });
	const rows = (await sql.unsafe(built.sql, built.params as (string | number | null)[])) as {
		section_id: number;
	}[];
	return rows.map((row) => Number(row.section_id));
}

function contextOf(principal: Principal) {
	const token = createSession(
		principal.userId,
		`zzspo_${principal.userId}`,
		principal.isGlobalAdmin,
	);
	const session = getSession(token);
	return {
		requestId: 'search-preset-ownership',
		clientIp: '127.0.0.1',
		session,
		csrfCandidate: session?.csrfToken ?? null,
		principal,
	} as never;
}

async function saveName(principal: Principal, sectionId: number, value: string) {
	const result = await dispatchRqo(
		{
			action: 'save',
			dd_api: 'dd_core_api',
			source: {
				model: 'component_input_text',
				tipo: NAME,
				section_tipo: SEARCH_PRESET_SECTION,
				section_id: sectionId,
				lang: 'lg-nolan',
			},
			data: {
				changed_data: [{ action: 'set_data', id: null, value: [{ value, lang: 'lg-nolan' }] }],
			},
		} as never,
		contextOf(principal),
	);
	return {
		status: result.status,
		code: (result.body as { error?: { code?: string } }).error?.code,
	};
}

async function deletePreset(principal: Principal, sectionId: number) {
	const result = await dispatchRqo(
		{
			action: 'delete',
			dd_api: 'dd_core_api',
			prevent_lock: true,
			source: {
				section_tipo: SEARCH_PRESET_SECTION,
				tipo: SEARCH_PRESET_SECTION,
				section_id: sectionId,
				delete_mode: 'delete_record',
			},
		} as never,
		contextOf(principal),
	);
	return {
		status: result.status,
		code: (result.body as { error?: { code?: string } }).error?.code,
	};
}

/** The lock door (dd_utils_api update_lock_components_state / get_lock_status) on NAME. */
async function lockCall(
	principal: Principal,
	sectionId: number,
	action: 'focus' | 'status',
): Promise<string | null> {
	const options = {
		section_tipo: SEARCH_PRESET_SECTION,
		section_id: sectionId,
		component_tipo: NAME,
	};
	const result = await dispatchRqo(
		(action === 'focus'
			? {
					action: 'update_lock_components_state',
					dd_api: 'dd_utils_api',
					options: { ...options, action: 'focus' },
				}
			: { action: 'get_lock_status', dd_api: 'dd_utils_api', options }) as never,
		contextOf(principal),
	);
	return (result.body as { error?: { code?: string } }).error?.code ?? null;
}

/** Release every lock a persona took (focus rows are keyed by user). */
async function releaseLocks(principal: Principal): Promise<void> {
	await sql.unsafe('DELETE FROM dedalo_ts_component_locks WHERE user_id = $1', [principal.userId]);
}

async function nameOf(sectionId: number): Promise<string | undefined> {
	const [row] = (await sql.unsafe(
		`SELECT string->'${NAME}'->0->>'value' AS name FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SEARCH_PRESET_SECTION, sectionId],
	)) as { name: string }[];
	return row?.name;
}

describe.if(DB_READY)('search presets (dd623): read = owner OR public, write = owner', () => {
	beforeAll(async () => {
		await assertTestDatabase('search_preset_ownership_native');
		await sb.install([
			[SEARCH_PRESET_SECTION, SEARCH_PRESET_SECTION],
			[SEARCH_PRESET_SECTION, NAME],
		]);
		A = await resolvePrincipal(sb.userA);
		B = await resolvePrincipal(sb.userB);
		privateOfA = await insertPreset(SEARCH_PRESET_SECTION, sb.userA, false, 'zzspo private A');
		privateOfB = await insertPreset(SEARCH_PRESET_SECTION, sb.userB, false, 'zzspo private B');
		publicOfB = await insertPreset(SEARCH_PRESET_SECTION, sb.userB, true, 'zzspo public B');
		publicDd655 = await insertPreset(TEMP_PRESET_SECTION, sb.userB, true, 'zzspo public dd655');
	});
	afterAll(async () => {
		try {
			for (const row of written) {
				await sql.unsafe(`DELETE FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`, [
					row.sectionTipo,
					row.sectionId,
				]);
				await sql.unsafe(
					'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
					[row.sectionTipo, row.sectionId],
				);
			}
		} finally {
			await sb.release();
		}
	});

	test('LIST: own and public rows are listed, a stranger’s private row is not', async () => {
		const seenByA = await visibleIds(A, SEARCH_PRESET_SECTION);
		expect({
			own: seenByA.includes(privateOfA),
			public: seenByA.includes(publicOfB),
			strangerPrivate: seenByA.includes(privateOfB),
		}).toEqual({ own: true, public: true, strangerPrivate: false });
		const seenByB = await visibleIds(B, SEARCH_PRESET_SECTION);
		expect({
			own: seenByB.includes(privateOfB) && seenByB.includes(publicOfB),
			strangerPrivate: seenByB.includes(privateOfA),
		}).toEqual({ own: true, strangerPrivate: false });
	});

	test('READ scope: a public row is in a stranger’s read scope, a private one is not', async () => {
		expect(await isRecordInScope(SEARCH_PRESET_SECTION, publicOfB, A)).toBe(true);
		expect(await isRecordInScope(SEARCH_PRESET_SECTION, privateOfB, A)).toBe(false);
		expect(await isRecordInScope(SEARCH_PRESET_SECTION, privateOfA, A)).toBe(true);
	});

	test('WRITE scope: a public row is NOT a stranger’s write target; the owner’s is', async () => {
		expect(await principalCanAccessRecord(SEARCH_PRESET_SECTION, publicOfB, A, 'write')).toBe(
			false,
		);
		expect(await principalCanAccessRecord(SEARCH_PRESET_SECTION, privateOfB, A, 'write')).toBe(
			false,
		);
		expect(await principalCanAccessRecord(SEARCH_PRESET_SECTION, publicOfB, B, 'write')).toBe(true);
		expect(await principalCanAccessRecord(SEARCH_PRESET_SECTION, privateOfA, A, 'write')).toBe(
			true,
		);
	});

	test('SAVE through the real door: a stranger’s public and private rows are refused, the owner’s lands', async () => {
		expect(await saveName(A, publicOfB, 'hijacked')).toEqual({
			status: 403,
			code: 'perm.out_of_scope',
		});
		expect(await saveName(A, privateOfB, 'hijacked')).toEqual({
			status: 403,
			code: 'perm.out_of_scope',
		});
		expect(await nameOf(publicOfB)).toBe('zzspo public B');
		expect(await nameOf(privateOfB)).toBe('zzspo private B');
		expect((await saveName(A, privateOfA, 'renamed by owner')).status).toBe(200);
		expect(await nameOf(privateOfA)).toBe('renamed by owner');
	});

	test('DELETE through the real door: a stranger’s public row is refused and survives', async () => {
		const refused = await deletePreset(A, publicOfB);
		expect(refused.status).toBe(403);
		expect(refused.code).toBe('perm.out_of_scope');
		expect(await nameOf(publicOfB)).toBe('zzspo public B');
	});

	test('LOCK through the real door: a stranger may poll a public row but never lock it (write intent)', async () => {
		try {
			// reading the lock state is a read question: the public row is in A's read scope
			expect(await lockCall(A, publicOfB, 'status')).toBeNull();
			// acquiring a lock blocks the row's writers: write intent, refused
			expect(await lockCall(A, publicOfB, 'focus')).toBe('perm.denied');
			// a private row of another: refused either way; the owner locks their own
			expect(await lockCall(A, privateOfB, 'status')).toBe('perm.denied');
			// the owner locks their own row (A holds the grants; B holds none)
			expect(await lockCall(A, privateOfA, 'focus')).toBeNull();
		} finally {
			await releaseLocks(A);
		}
	});

	test('dd655 never gains the public arm: a stranger’s "public" editing preset stays private', async () => {
		expect(await visibleIds(A, TEMP_PRESET_SECTION)).not.toContain(publicDd655);
		expect(await isRecordInScope(TEMP_PRESET_SECTION, publicDd655, A)).toBe(false);
		expect(await visibleIds(B, TEMP_PRESET_SECTION)).toContain(publicDd655);
	});

	test('a global admin is unchanged: every row is readable and writable', async () => {
		const root = await resolvePrincipal(-1);
		for (const sectionId of [privateOfA, privateOfB, publicOfB]) {
			expect(await principalCanAccessRecord(SEARCH_PRESET_SECTION, sectionId, root, 'write')).toBe(
				true,
			);
		}
		const seen = await visibleIds(root, SEARCH_PRESET_SECTION);
		expect([privateOfA, privateOfB, publicOfB].every((id) => seen.includes(id))).toBe(true);
	});
});

describe.if(DB_READY)(
	'CLASS: every section whose REAL section is dd623 is owner-bound (ruling 2026-12-13)',
	() => {
		/** A scratch dd623 virtual standing for a FUTURE one (zz TLD, torn down after). */
		const SCRATCH_TLD = 'zzpsv';
		const SCRATCH_VIRTUAL = `${SCRATCH_TLD}1`;
		const census: string[] = [];
		const rows = new Map<
			string,
			{ privateOfB: number; publicOfB: number; ownerless: number; ownerlessPublic: number }
		>();
		let A2: Principal;
		let B2: Principal;
		const dd655Rows = { publicOfB: 0, ownerlessPublic: 0 };

		beforeAll(async () => {
			await assertTestDatabase('search_preset_ownership_native class leg');
			await deleteTldNodes(SCRATCH_TLD);
			const [parent] = (await sql.unsafe('SELECT parent FROM dd_ontology WHERE tipo = $1', [
				SEARCH_PRESET_SECTION,
			])) as { parent: string }[];
			await upsertDdOntologyNode({
				tipo: SCRATCH_VIRTUAL,
				parent: parent?.parent as string,
				model: 'section',
				tld: SCRATCH_TLD,
				term: { 'lg-spa': 'scratch dd623 virtual' },
				is_model: false,
				is_translatable: false,
				is_main: false,
				relations: [{ tipo: SEARCH_PRESET_SECTION }],
			} as never);
			await clearOntologyDerivedCaches();
			const sections = (await sql.unsafe(
				"SELECT tipo FROM dd_ontology WHERE model = 'section' ORDER BY tipo",
			)) as { tipo: string }[];
			for (const { tipo } of sections)
				if ((await getSectionRealTipo(tipo)) === SEARCH_PRESET_SECTION) census.push(tipo);
			await sb.install([[SEARCH_PRESET_SECTION, SEARCH_PRESET_SECTION]]);
			A2 = await resolvePrincipal(sb.userA);
			B2 = await resolvePrincipal(sb.userB);
			// dd655 (owner ruling 2026-12-13): owner-only, a copied dd640 is IGNORED
			dd655Rows.publicOfB = await insertPreset(
				TEMP_PRESET_SECTION,
				sb.userB,
				true,
				'zzspo dd655 public B',
			);
			dd655Rows.ownerlessPublic = await insertPreset(
				TEMP_PRESET_SECTION,
				null,
				true,
				'zzspo dd655 ownerless public',
			);
			for (const sectionTipo of census) {
				if (sectionTipo === TEMP_PRESET_SECTION) continue;
				rows.set(sectionTipo, {
					privateOfB: await insertPreset(sectionTipo, sb.userB, false, 'zzspo class private B'),
					publicOfB: await insertPreset(sectionTipo, sb.userB, true, 'zzspo class public B'),
					ownerless: await insertPreset(sectionTipo, null, false, 'zzspo class ownerless'),
					ownerlessPublic: await insertPreset(
						sectionTipo,
						null,
						true,
						'zzspo class ownerless public',
					),
				});
			}
		});
		afterAll(async () => {
			try {
				for (const row of written) {
					await sql.unsafe(`DELETE FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`, [
						row.sectionTipo,
						row.sectionId,
					]);
				}
				written.length = 0;
			} finally {
				await deleteTldNodes(SCRATCH_TLD);
				await clearOntologyDerivedCaches();
				await sb.release();
			}
		});

		test('the census is derived and populous: dd623, its four virtuals and the planted one', () => {
			for (const tipo of [
				SEARCH_PRESET_SECTION,
				TEMP_PRESET_SECTION,
				'dd1781',
				'dd1244',
				'dd25',
				SCRATCH_VIRTUAL,
			])
				expect(census, tipo).toContain(tipo);
		});

		test('LIST + READ: a stranger sees only dd640-public rows; an ownerless row is NOT public by itself', async () => {
			for (const [sectionTipo, r] of rows) {
				const seen = await visibleIds(A2, sectionTipo);
				const verdict = {
					sectionTipo,
					privateOfB: seen.includes(r.privateOfB),
					publicOfB: seen.includes(r.publicOfB),
					ownerless: seen.includes(r.ownerless),
					ownerlessPublic: seen.includes(r.ownerlessPublic),
					scopeOwnerless: await isRecordInScope(sectionTipo, r.ownerless, A2),
					scopeOwnerlessPublic: await isRecordInScope(sectionTipo, r.ownerlessPublic, A2),
				};
				expect(verdict).toEqual({
					sectionTipo,
					privateOfB: false,
					publicOfB: true,
					ownerless: false,
					ownerlessPublic: true,
					scopeOwnerless: false,
					scopeOwnerlessPublic: true,
				});
			}
		});

		test('dd655 (in the census) is owner-only: a dd640 = yes row stays unreadable to others, owned or ownerless', async () => {
			expect(census).toContain(TEMP_PRESET_SECTION);
			const seen = await visibleIds(A2, TEMP_PRESET_SECTION);
			expect({
				publicOfB: seen.includes(dd655Rows.publicOfB),
				ownerlessPublic: seen.includes(dd655Rows.ownerlessPublic),
				scopePublicOfB: await isRecordInScope(TEMP_PRESET_SECTION, dd655Rows.publicOfB, A2),
				scopeOwnerlessPublic: await isRecordInScope(
					TEMP_PRESET_SECTION,
					dd655Rows.ownerlessPublic,
					A2,
				),
				ownerSees: (await visibleIds(B2, TEMP_PRESET_SECTION)).includes(dd655Rows.publicOfB),
			}).toEqual({
				publicOfB: false,
				ownerlessPublic: false,
				scopePublicOfB: false,
				scopeOwnerlessPublic: false,
				ownerSees: true,
			});
		});

		test('WRITE: a public or ownerless row is no stranger’s write target; the owner’s own is; an admin writes all', async () => {
			const root = await resolvePrincipal(-1);
			for (const [sectionTipo, r] of rows) {
				const write = (id: number, p: Principal) =>
					principalCanAccessRecord(sectionTipo, id, p, 'write');
				expect({
					sectionTipo,
					publicOfB: await write(r.publicOfB, A2),
					ownerlessPublic: await write(r.ownerlessPublic, A2),
					ownerlessByB: await write(r.ownerlessPublic, B2),
					ownByB: await write(r.privateOfB, B2),
					admin: await write(r.ownerless, root),
				}).toEqual({
					sectionTipo,
					publicOfB: false,
					ownerlessPublic: false,
					ownerlessByB: false,
					ownByB: true,
					admin: true,
				});
			}
		});
	},
);

/**
 * RDA-351: opening Export with no remembered selection reads the preset marked
 * Default (dd641): load_default_export_preset itself runs here, its requests through
 * the door it uses.
 */
describe.if(DB_READY)('export presets (dd1781): the Default preset of one section', () => {
	const EXPORT_PRESETS = 'dd1781';
	const TARGET = 'zzspo1';
	const DEFAULT_FLAG = 'dd641';
	const CONFIG = 'dd625';
	const TARGET_COMPONENT = 'dd642';
	const planted: number[] = [];
	let slot: Awaited<ReturnType<typeof resolvePrincipal>>;
	const sbx = scopeBindingSlot();

	/** One dd1781 row: owner, target section, public / default flags, its config. */
	async function plant(ownerId: number, target: string, flags: string[], column: string) {
		const id = await insertMatrixRecordWithCounter(TABLE, EXPORT_PRESETS, {
			string: { [TARGET_COMPONENT]: [{ id: 1, lang: 'lg-nolan', value: target }] },
			relation: Object.fromEntries([
				[PRESET_OWNER_COMPONENT, [locator(PRESET_OWNER_COMPONENT, USERS_SECTION, ownerId)]],
				...flags.map((flag) => [flag, [locator(flag, YES_NO_SECTION, SI_NO_YES)]]),
			]),
			misc: { [CONFIG]: [{ id: 1, value: { ar_ddo_to_export: [{ id: column }] } }] },
			data: { section_tipo: EXPORT_PRESETS, created_by_user_id: ownerId },
		});
		planted.push(id);
		return id;
	}

	/** The tool's own code, its requests dispatched as the page's would be. */
	let reader: Principal;
	const ask = async ({ body }: { body: Record<string, unknown> }) => {
		const rqo = JSON.parse(JSON.stringify({ dd_api: 'dd_core_api', prevent_lock: true, ...body }));
		const answer = await dispatchRqo(rqo, contextOf(reader));
		expect(answer.status).toBe(200);
		return answer.body as { data?: unknown };
	};
	const served = serveToolClient(
		['tool_export'],
		{
			data_manager: { request: ask },
			request_once: async (_key: string, options: { body: Record<string, unknown> }) => {
				const answer = await ask(options);
				planted.push(Number(answer.data));
				return answer;
			},
			is_earlier_creation: () => false,
			assemble_record: async (record: {
				section_id: number;
				fields: { tipo: string; changed_data: unknown }[];
			}) => {
				for (const { tipo, changed_data } of record.fields) {
					const source = {
						tipo,
						section_tipo: EXPORT_PRESETS,
						section_id: record.section_id,
						lang: 'lg-nolan',
						type: 'component',
					};
					await ask({ body: { action: 'save', source, data: { changed_data } } });
				}
				return { data: record.section_id };
			},
		},
		['core/common/js/api_error.js'],
	);
	const page = globalThis as Record<string, unknown>;
	const globalsBefore = page.page_globals;

	async function defaultOf(principal: Principal, target: string) {
		reader = principal;
		page.page_globals = { user_id: principal.userId, dedalo_data_lang: 'lg-spa' };
		const presets = await served.load('tools/tool_export/js/export_user_presets.js');
		const found = await presets.load_default_export_preset({ target_section_tipo: target });
		return found === null ? null : { section_id: Number(found.section_id), value: found.config };
	}

	beforeAll(async () => {
		await assertTestDatabase('search_preset_ownership_native');
		await sbx.install(
			[EXPORT_PRESETS, CONFIG, TARGET_COMPONENT, PRESET_OWNER_COMPONENT].map((tipo) => [
				EXPORT_PRESETS,
				tipo,
			]),
		);
		slot = await resolvePrincipal(sbx.userA);
	});
	afterAll(async () => {
		page.page_globals = globalsBefore;
		rmSync(served.root, { recursive: true, force: true });
		try {
			for (const id of planted) {
				await sql.unsafe(`DELETE FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`, [
					EXPORT_PRESETS,
					id,
				]);
			}
		} finally {
			await sbx.release();
		}
	});

	test('answers the owned default of THIS section with its config; never an unmarked, foreign or longer-named one', async () => {
		await plant(sbx.userA, TARGET, [], 'unmarked');
		await plant(sbx.userB, TARGET, [DEFAULT_FLAG], 'private_of_b');
		await plant(sbx.userA, `${TARGET}0`, [DEFAULT_FLAG], 'other_section');
		expect(await defaultOf(slot, TARGET)).toBeNull();
		const mine = await plant(sbx.userA, TARGET, [DEFAULT_FLAG], 'mine');
		expect(await defaultOf(slot, TARGET)).toEqual({
			section_id: mine,
			value: { ar_ddo_to_export: [{ id: 'mine' }] },
		});
	});

	test('a PUBLIC default of another user is served', async () => {
		const shared = await plant(
			sbx.userB,
			'zzspo2',
			[DEFAULT_FLAG, PRESET_PUBLIC_COMPONENT],
			'shared',
		);
		expect((await defaultOf(slot, 'zzspo2'))?.section_id).toBe(shared);
		// RDA-1467: the user's own default wins, though the shared one is older
		const mine = await plant(sbx.userA, 'zzspo2', [DEFAULT_FLAG], 'mine');
		expect((await defaultOf(slot, 'zzspo2'))?.section_id).toBe(mine);
	});

	test('a preset is created with its configuration, stored as an entry', async () => {
		reader = slot;
		const presets = await served.load('tools/tool_export/js/export_user_presets.js');
		const column = { id: 'zz_new', tipo: 'test52' };
		const id = await presets.create_new_export_preset({
			self: { target_section_tipo: 'zzspo3', ar_ddo_to_export: [column], node: new FakeNode() },
			section_tipo: EXPORT_PRESETS,
		});
		const [row] = (await sql.unsafe(
			`SELECT misc->$3 AS stored FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
			[EXPORT_PRESETS, id, CONFIG],
		)) as { stored: { value: { ar_ddo_to_export: unknown[] } }[] }[];
		expect(row?.stored).toHaveLength(1);
		expect(row?.stored[0]?.value.ar_ddo_to_export).toEqual([expect.objectContaining(column)]);
	});

	test('a created preset is the applied one even when its row is on another page (RDA-1482)', async () => {
		const presets = await served.load('tools/tool_export/js/export_user_presets.js');
		const refreshed: string[] = [];
		const tool = {
			user_preset_section_id: 4,
			user_presets_section: {
				invalidate_total: () => refreshed.push('total'),
				refresh: async () => refreshed.push('list'),
			},
		};
		await presets.activate_created_preset(tool, 77);
		expect(tool.user_preset_section_id).toBe(77);
		expect(refreshed).toEqual(['total', 'list']);
	});
});

/**
 * RDA-1337: a print template is shared by its Public control, as an export preset is. The
 * Print tool's own save and picker code runs here against the real doors, as two plain users.
 */
describe.if(DB_READY)('print templates (dd25): shared by the Public control', () => {
	const TEMPLATES = 'dd25';
	const author = scopeBindingSlot();
	const reader = scopeBindingSlot();
	const created = new Set<number>();
	let user: Principal;

	/** One request as the page sends it: JSON both ways, a refusal as the client's ApiError. */
	const ask = async (
		body: Record<string, unknown>,
	): Promise<{ data?: unknown; error?: unknown }> => {
		const rqo = JSON.parse(JSON.stringify({ dd_api: 'dd_core_api', prevent_lock: true, ...body }));
		const { status, body: answer } = await dispatchRqo(rqo, contextOf(user));
		if (status < 400) return answer as { data?: unknown };
		const { normalize_api_error } = await served.load('core/common/js/api_error.js');
		return { error: normalize_api_error({ status, headers: new Headers() }, answer) };
	};
	const save = (sectionId: unknown, tipo: string, changedData: unknown) =>
		ask({
			action: 'save',
			source: {
				tipo,
				section_tipo: TEMPLATES,
				section_id: sectionId,
				lang: 'lg-nolan',
				type: 'component',
			},
			data: { changed_data: changedData },
		});
	/** The page around the tool: its section instance reads, its record assembly saves. */
	const served = serveToolClient(
		['tool_print'],
		{
			data_manager: { request: ({ body }: { body: Record<string, unknown> }) => ask(body) },
			request_once: async (_key: string, { body }: { body: Record<string, unknown> }) => {
				const answer = await ask(body);
				if (Number(answer.data) > 0) created.add(Number(answer.data));
				return answer;
			},
			is_earlier_creation: () => false,
			assemble_record: async ({
				section_id,
				fields,
			}: {
				section_id: number;
				fields: { tipo: string; changed_data: unknown }[];
			}) => {
				for (const field of fields) {
					const answer = await save(section_id, field.tipo, field.changed_data);
					if (answer.error) return answer;
				}
				return { data: section_id };
			},
			get_instance: async ({
				request_config: [config],
			}: {
				request_config: { sqo: Record<string, unknown>; show: unknown }[];
			}) => {
				const section: { datum?: unknown; build: () => Promise<void>; destroy: () => void } = {
					build: async () => {
						const answer = await ask({
							action: 'read',
							source: {
								typo: 'source',
								type: 'section',
								action: 'search',
								model: 'section',
								tipo: TEMPLATES,
								section_tipo: TEMPLATES,
								mode: 'list',
								lang: 'lg-nolan',
							},
							sqo: { ...config?.sqo, section_tipo: [TEMPLATES] },
							show: config?.show,
						});
						expect(answer.error).toBeUndefined();
						section.datum = answer.data;
					},
					destroy: () => {},
				};
				return section;
			},
			ui: { create_dom_element: fakeElement },
		},
		['core/common/js/api_error.js'],
	);
	const page = globalThis as Record<string, unknown>;
	const before = ['page_globals', 'get_label', 'SHOW_DEBUG'].map((k) => [k, page[k]] as const);
	const as = (principal: Principal) => {
		user = principal;
		page.page_globals = {
			user_id: principal.userId,
			is_global_admin: principal.isGlobalAdmin,
			dedalo_data_nolan: 'lg-nolan',
		};
	};
	/** What the Print picker of `principal` says of one template: absent, private or public. */
	const picked = async (principal: Principal, sectionId: number) => {
		as(principal);
		const presets = await served.load('tools/tool_print/js/print_layout_presets.js');
		const list = (await presets.query_layouts({ target_section_tipo: 'test3' })) as {
			section_id: string;
			name: string;
			is_public: boolean;
		}[];
		const found = list.find((el) => Number(el.section_id) === sectionId);
		return found === undefined
			? 'absent'
			: `${found.name}: ${found.is_public ? 'public' : 'private'}`;
	};
	/** Press Save in the editor of `principal`, with the Public control as given. */
	const pressSave = async (
		principal: Principal,
		editor: Record<string, unknown>,
		shared: boolean,
	) => {
		as(principal);
		const { do_save } = await served.load('tools/tool_print/js/render_tool_print.js');
		(editor.public_check as { checked: boolean }).checked = shared;
		editor.dirty = true;
		await do_save(editor);
		return editor.dirty === false;
	};

	beforeAll(async () => {
		Object.assign(page, { get_label: {}, SHOW_DEBUG: false });
		const grants = [TEMPLATES, 'dd625', PRESET_OWNER_COMPONENT, PRESET_PUBLIC_COMPONENT].map(
			(tipo) => [TEMPLATES, tipo] as const,
		);
		await author.install(grants);
		await reader.install(grants);
	});
	afterAll(async () => {
		for (const [key, value] of before) page[key] = value;
		rmSync(served.root, { recursive: true, force: true });
		try {
			for (const id of created) {
				for (const table of [TABLE, 'matrix_time_machine']) {
					await sql.unsafe(`DELETE FROM ${table} WHERE section_tipo = $1 AND section_id = $2`, [
						TEMPLATES,
						id,
					]);
				}
			}
		} finally {
			await author.release();
			await reader.release();
		}
	});

	test('private until its author shares it; then everybody picks it, and only the author changes it', async () => {
		const mine = await resolvePrincipal(author.userA);
		const other = await resolvePrincipal(reader.userA);
		const admin = await resolvePrincipal(-1);
		const editor = {
			target_section_tipo: 'test3',
			layout: { name: 'Card', flow: { rows: [] } },
			name_input: { value: 'Card' },
			template_picker: new FakeNode(),
			public_check: { checked: false },
			current_template_id: null as number | null,
		};
		expect(await pressSave(mine, editor, false)).toBe(true);
		const id = Number(editor.current_template_id);
		expect(id).toBeGreaterThan(0);
		expect([await picked(mine, id), await picked(other, id), await picked(admin, id)]).toEqual([
			'Card: private',
			'absent',
			'absent',
		]);
		const [row] = (await sql.unsafe(
			`SELECT relation, misc FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
			[TEMPLATES, id],
		)) as { relation: Record<string, Record<string, unknown>[]>; misc: Record<string, unknown> }[];
		expect(row?.relation[PRESET_OWNER_COMPONENT]).toEqual([
			expect.objectContaining({ section_tipo: USERS_SECTION, section_id: mine.userId }),
		]);
		expect(JSON.stringify(row?.misc)).not.toMatch(/visibility|owner_user_id/);

		expect(await pressSave(mine, editor, true)).toBe(true);
		expect([await picked(other, id), await picked(admin, id)]).toEqual([
			'Card: public',
			'Card: public',
		]);
		// shared to READ: another user's Save on it is refused, and says so
		expect(await pressSave(other, { ...editor, button_save: undefined }, true)).toBe(false);

		expect(await pressSave(mine, editor, false)).toBe(true);
		expect([await picked(mine, id), await picked(other, id)]).toEqual(['Card: private', 'absent']);
	}, 60_000);
});
