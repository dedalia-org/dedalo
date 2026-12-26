/**
 * save_order AUTHORIZES WHERE IT WRITES — RCD-20 (TS-native gate).
 *
 * The defect: `saveOrder` gated level 2 on the CLIENT-NAMED `source.section_tipo`
 * only, then `sortChildren` rewrote the order component on whatever section the
 * parent's children live in (`locator.section_tipo`), with the order tipo read
 * off the client-named section. Every `hierarchy20` virtual shares one order
 * component, so a writer of `es1` with READ-only on `fr1` could renumber `fr1`
 * — TM-stamped as theirs — by naming `es1` and sending `fr1`'s parent + its
 * complete child list (assertCompleteSiblingList checks set equality only).
 *
 * THE SITUATION (`zzsord`, built, torn down): one REAL thesaurus section
 * `zzsord1` (term/parent/children/order/section_map) and two VIRTUALS of it,
 * `zzsord10` and `zzsord20` — the es1/fr1 shape, one shared order component —
 * plus a separate real section `zzsord30` with its OWN order component
 * (`zzsord35`), the "client names a section whose order tipo is not the
 * children's" case.
 *
 * PERSONAS (band 947500-947599, users/profiles are ordinary dd128/dd234 rows):
 *   SPLIT   zzsord10 = 2, zzsord20 = 1   — writer of one virtual, reader of the other
 *   BOTH    zzsord10 = 2, zzsord20 = 2, zzsord30 = 2 — the control (non-vacuity)
 *
 * LEGS
 *   A  SPLIT names zzsord10, sends zzsord20's parent + children → perm.denied on
 *      zzsord20, no order item and no TM row moved.            (red before)
 *   B  SPLIT, mixed list: one child in zzsord10, one in zzsord20 under one
 *      zzsord20 parent → perm.denied, NEITHER child moved (refused up front,
 *      not half-applied).                                       (red before)
 *   C  BOTH, same request as A → served, the children's order is the new one
 *      (the refusal in A is the grant, not a broken door).
 *   D  BOTH names zzsord30 (order zzsord35), children in zzsord20 → the order
 *      is written on zzsord20's OWN order component zzsord5, and no zzsord35
 *      key is ever created on a zzsord20 record.                 (red before:
 *      served [] — nothing reordered, the request silently dropped)
 *   E  SCOPED (level 2 on both virtuals, projects = IN only) sends X's complete
 *      list where Z is in project OUT → perm.out_of_scope on Z, neither child
 *      moved, no TM row. The section grant is not the record scope.
 *                                                    (red before: served, Z renumbered)
 *   F  SCOPED, every child in project IN → served (E's refusal is the scope,
 *      not a broken door).
 *
 * P3-5 — THE EXPECTED SET IS THE CALLER'S VIEW (WC-2026-12-20-save-order-scoped-slots).
 * The completeness check compared the client list with the UNSCOPED children, so
 * an editor with a sibling outside their projects (one their children page never
 * sends) was refused "list out of date" forever.
 *   G  SCOPED, Z hidden, sends [W, Y] → served: W and Y trade the slots they
 *      held (1, 3), Z keeps 2 — never written, still between them.
 *                                          (red before: resource.conflict)
 *   H  SCOPED sends [Y] (visible W missing) → resource.conflict, nothing written.
 *   I  SCOPED, Z hidden, W's slot null / equal to Y's → perm.out_of_scope
 *      (reason hidden_siblings_unordered), nothing written — never a 1..n
 *      renumber through the hidden record.
 *   J  BOTH (no hidden sibling) over a null slot → 1..n exactly as before.
 *
 * PROJECTS: the real section carries a component_filter (`zzsord7`, borrowed by
 * the virtuals); X/Y/W are in project IN (947521), Z in OUT (947522). BOTH holds
 * IN + OUT, SCOPED holds IN only.
 *   K  a child added beside slots 2 and 3 takes 4; L  legacy order entries are slots.
 *      Mutants: nextChildOrder answering the count + 1 → K; readChildOrderSlot reading
 *      only the id-keyed entry → L.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { toErrorBody } from '../../src/core/errors/convert.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { getChildren } from '../../src/core/relations/children.ts';
import { addParent } from '../../src/core/relations/parent.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { saveOrder } from '../../src/core/ts_object/ts_api.ts';

const TLD = 'zzsord';
const REAL = 'zzsord1';
const TERM = 'zzsord2';
const PARENT = 'zzsord3';
const CHILDREN = 'zzsord4';
const ORDER = 'zzsord5';
const MAP = 'zzsord6';
const V_WRITE = 'zzsord10';
const V_READ = 'zzsord20';
const OTHER = 'zzsord30';
const OTHER_ORDER = 'zzsord35';
const FILTER = 'zzsord7';

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

const SPLIT_USER = 947501;
const BOTH_USER = 947502;
const SPLIT_PROFILE = 947511;
const BOTH_PROFILE = 947512;
const SCOPED_USER = 947503;
const SCOPED_PROFILE = 947513;
const PROJECT_IN = 947521;
const PROJECT_OUT = 947522;
const IDENTITY_FLOOR = 947500;
const IDENTITY_CEIL = 947599;

/** Records (explicit ids inside the scratch sections — swept with the TLD). */
const PARENT_X = 1; // zzsord20
const CHILD_Y = 2; // zzsord20
const CHILD_Z = 3; // zzsord20
const CHILD_W = 4; // zzsord10 — linked under zzsord20/X (mixed list, leg B)

function selfRequestConfig(): Record<string, unknown> {
	return {
		source: {
			records_mode: 'list',
			request_config: [
				{
					sqo: { section_tipo: [{ source: 'self' }] },
					show: { ddo_map: [{ tipo: TERM, parent: 'self', section_tipo: 'self' }] },
				},
			],
		},
	};
}

/** One real thesaurus section: term, parent, children, order, section_map. */
function thesaurusSection(
	section: string,
	t: { term: string; parent: string; children: string; order: string; map: string },
) {
	return [
		{ tipo: section, parent: 'test1', model: 'section', term: { 'lg-eng': `${section} order` } },
		{
			tipo: t.term,
			parent: section,
			model: 'component_input_text',
			is_translatable: true,
			order_number: 1,
		},
		{
			tipo: t.parent,
			parent: section,
			model: 'component_relation_parent',
			relations: [{ tipo: t.children }],
			properties: selfRequestConfig(),
			order_number: 2,
		},
		{
			tipo: t.children,
			parent: section,
			model: 'component_relation_children',
			relations: [{ tipo: t.parent }],
			properties: selfRequestConfig(),
			order_number: 3,
		},
		{ tipo: t.order, parent: section, model: 'component_number', order_number: 4 },
		{
			tipo: t.map,
			parent: section,
			model: 'section_map',
			order_number: 5,
			properties: {
				thesaurus: { term: t.term, parent: t.parent, children: t.children, order: t.order },
			},
		},
	];
}

/** The record's projects (component_filter → dd153). */
function inProject(project: number) {
	return {
		relation: {
			[FILTER]: [
				{
					id: 1,
					type: 'dd151',
					section_id: project,
					section_tipo: 'dd153',
					from_component_tipo: FILTER,
				},
			],
		},
	};
}

const SITUATION = situation({
	tld: TLD,
	name: 'save_order section binding (RCD-20)',
	nodes: [
		...thesaurusSection(REAL, {
			term: TERM,
			parent: PARENT,
			children: CHILDREN,
			order: ORDER,
			map: MAP,
		}),
		{ tipo: FILTER, parent: REAL, model: 'component_filter', order_number: 6 },
		// the es1/fr1 shape: two virtuals of one real section (relations → model section)
		{ tipo: V_WRITE, parent: 'test1', model: 'section', relations: [{ tipo: REAL }] },
		{ tipo: V_READ, parent: 'test1', model: 'section', relations: [{ tipo: REAL }] },
		...thesaurusSection(OTHER, {
			term: 'zzsord32',
			parent: 'zzsord33',
			children: 'zzsord34',
			order: OTHER_ORDER,
			map: 'zzsord36',
		}),
	] as never,
	records: [
		{ section_tipo: V_READ, section_id: PARENT_X, columns: inProject(PROJECT_IN) },
		{ section_tipo: V_READ, section_id: CHILD_Y, columns: inProject(PROJECT_IN) },
		{ section_tipo: V_READ, section_id: CHILD_Z, columns: inProject(PROJECT_OUT) },
		{ section_tipo: V_WRITE, section_id: CHILD_W, columns: inProject(PROJECT_IN) },
	],
});

// --- identities -------------------------------------------------------------

function grant(id: number, tipo: string, value: number) {
	return { id, tipo, section_tipo: tipo, value };
}

function locator(componentTipo: string, sectionTipo: string, sectionId: number) {
	return {
		id: 1,
		type: 'dd151',
		section_id: sectionId,
		section_tipo: sectionTipo,
		from_component_tipo: componentTipo,
	};
}

const IDENTITIES = [
	{
		user: SPLIT_USER,
		profile: SPLIT_PROFILE,
		grants: [grant(1, V_WRITE, 2), grant(2, V_READ, 1)],
	},
	{
		user: BOTH_USER,
		profile: BOTH_PROFILE,
		grants: [grant(1, V_WRITE, 2), grant(2, V_READ, 2), grant(3, OTHER, 2)],
		projects: [PROJECT_IN, PROJECT_OUT],
	},
	{
		user: SCOPED_USER,
		profile: SCOPED_PROFILE,
		grants: [grant(1, V_WRITE, 2), grant(2, V_READ, 2)],
		projects: [PROJECT_IN],
	},
] as { user: number; profile: number; grants: unknown[]; projects?: number[] }[];

async function insertRow(
	table: string,
	sectionTipo: string,
	sectionId: number,
	columns: Record<string, unknown>,
): Promise<void> {
	if (sectionId < IDENTITY_FLOOR || sectionId > IDENTITY_CEIL) {
		throw new Error(`identity id ${sectionId} outside this file's band`);
	}
	const names = Object.keys(columns);
	await sql.unsafe(
		`INSERT INTO "${table}" (section_tipo, section_id, ${names.map((n) => `"${n}"`).join(', ')})
		 VALUES ($1, $2, ${names.map((_, i) => `$${i + 3}::text::jsonb`).join(', ')})`,
		[sectionTipo, sectionId, ...names.map((n) => encodeForJsonb(columns[n]))],
	);
}

function clearIdentityCaches(): void {
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
}

async function purgeIdentities(): Promise<void> {
	for (const project of [PROJECT_IN, PROJECT_OUT]) {
		await deleteMatrixRecord('matrix_projects', 'dd153', project);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			['dd153', project],
		);
	}
	for (const identity of IDENTITIES) {
		for (const [table, tipo, id] of [
			['matrix_users', 'dd128', identity.user],
			['matrix_profiles', 'dd234', identity.profile],
		] as const) {
			await deleteMatrixRecord(table, tipo, id);
			await sql.unsafe(
				'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
				[tipo, id],
			);
		}
	}
	clearIdentityCaches();
}

async function installIdentities(): Promise<void> {
	await assertTestDatabase('ts_save_order_section_binding identities');
	await purgeIdentities();
	for (const project of [PROJECT_IN, PROJECT_OUT]) {
		await insertRow('matrix_projects', 'dd153', project, {
			string: { dd156: [{ id: 1, lang: 'lg-eng', value: `zzsord project ${project}` }] },
		});
	}
	for (const identity of IDENTITIES) {
		await insertRow('matrix_profiles', 'dd234', identity.profile, {
			string: { dd237: [{ id: 1, lang: 'lg-eng', value: `zzsord profile ${identity.profile}` }] },
			misc: { dd774: identity.grants },
		});
		await insertRow('matrix_users', 'dd128', identity.user, {
			string: { dd132: [{ id: 1, lang: 'lg-nolan', value: `zzsord_${identity.user}` }] },
			relation: {
				dd131: [locator('dd131', 'dd64', 1)],
				dd244: [locator('dd244', 'dd64', 2)],
				dd515: [locator('dd515', 'dd64', 2)],
				dd1725: [locator('dd1725', 'dd234', identity.profile)],
				...(identity.projects === undefined
					? {}
					: {
							dd170: identity.projects.map((project, index) => ({
								...locator('dd170', 'dd153', project),
								id: index + 1,
							})),
						}),
			},
		});
	}
	clearIdentityCaches();
}

// --- record helpers ---------------------------------------------------------

type OrderItem = { id?: number | string; value?: unknown };

async function tableOf(sectionTipo: string): Promise<string> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) throw new Error(`no matrix table for ${sectionTipo}`);
	return table;
}

async function numberKey(sectionTipo: string, sectionId: number, key: string) {
	const record = await readMatrixRecord(await tableOf(sectionTipo), sectionTipo, sectionId);
	const numbers = (record?.columns.number ?? null) as Record<string, OrderItem[]> | null;
	return numbers?.[key] ?? null;
}

async function orderValue(sectionTipo: string, sectionId: number): Promise<unknown> {
	const items = await numberKey(sectionTipo, sectionId, ORDER);
	return items?.[0]?.value ?? null;
}

async function tmRowsAbove(since: number): Promise<number> {
	const rows = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM matrix_time_machine
		  WHERE section_tipo = ANY($1::text[]) AND id > $2`,
		[[V_WRITE, V_READ, OTHER], since],
	)) as { n: number }[];
	return Number(rows[0]?.n ?? -1);
}

async function tmWatermark(): Promise<number> {
	const rows = (await sql.unsafe(
		'SELECT COALESCE(MAX(id), 0)::int AS id FROM matrix_time_machine',
	)) as { id: number }[];
	return Number(rows[0]?.id ?? 0);
}

/** Link a child under zzsord20/X through the real machinery (id + order allocation). */
async function linkUnderX(childSection: string, childId: number): Promise<void> {
	const added = await withTransaction(() =>
		addParent(
			childSection,
			childId,
			PARENT,
			{ section_tipo: V_READ, section_id: PARENT_X, from_component_tipo: PARENT, type: 'dd47' },
			SUPERUSER.userId,
		),
	);
	if (!added) throw new Error(`fixture link ${childSection}/${childId} → X failed`);
}

/** Remove every parent link + order of the scratch records (fresh per test). */
async function resetLinks(): Promise<void> {
	for (const [tipo, id] of [
		[V_READ, CHILD_Y],
		[V_READ, CHILD_Z],
		[V_WRITE, CHILD_W],
	] as const) {
		await sql.unsafe(
			`UPDATE "${await tableOf(tipo)}"
			    SET relation = COALESCE(relation, '{}'::jsonb) - $3,
			        number = COALESCE(number, '{}'::jsonb) - $4 - $5
			  WHERE section_tipo = $1 AND section_id = $2`,
			[tipo, id, PARENT, ORDER, OTHER_ORDER],
		);
	}
}

async function refusal(run: Promise<unknown>): Promise<DedaloError> {
	try {
		await run;
	} catch (error) {
		expect(error).toBeInstanceOf(DedaloError);
		return error as DedaloError;
	}
	throw new Error('expected a refusal, but the call resolved');
}

function request(sectionTipo: string, children: [string, number][]) {
	return {
		source: {
			section_tipo: sectionTipo,
			ar_locators: children.map(([section_tipo, section_id]) => ({ section_tipo, section_id })),
			parent_section_tipo: V_READ,
			parent_section_id: PARENT_X,
		},
	} as never;
}

let split: Principal;
let both: Principal;
let scoped: Principal;

beforeAll(async () => {
	await ensureSituation(SITUATION);
	await installIdentities();
	split = await resolvePrincipal(SPLIT_USER);
	both = await resolvePrincipal(BOTH_USER);
	scoped = await resolvePrincipal(SCOPED_USER);
});

afterAll(async () => {
	await purgeIdentities();
	await sql.unsafe('DELETE FROM dedalo_ts_record_generation WHERE section_tipo = ANY($1::text[])', [
		[V_WRITE, V_READ, OTHER],
	]);
	const residue = await dropSituation(SITUATION);
	if (residue !== 0) throw new Error(`zzsord teardown left ${residue} rows`);
});

beforeEach(async () => {
	await resetLinks();
});

describe('save_order authorizes the sections it writes (RCD-20)', () => {
	test('precondition: the personas hold the levels the legs depend on', async () => {
		const { getPermissions } = await import('../../src/core/security/permissions.ts');
		expect(await getPermissions(split, V_WRITE, V_WRITE)).toBe(2);
		expect(await getPermissions(split, V_READ, V_READ)).toBe(1);
		expect(await getPermissions(both, V_READ, V_READ)).toBe(2);
		expect(await getPermissions(both, OTHER, OTHER)).toBe(2);
		expect(scoped.isGlobalAdmin).toBe(false);
		expect(await getPermissions(scoped, V_READ, V_READ)).toBe(2);
		const { isRecordInScope } = await import('../../src/core/security/record_scope.ts');
		expect(await isRecordInScope(V_READ, CHILD_Y, scoped)).toBe(true);
		expect(await isRecordInScope(V_READ, CHILD_Z, scoped)).toBe(false);
		expect(await isRecordInScope(V_READ, CHILD_Z, both)).toBe(true);
	});

	test('A: naming the writable virtual does not let a reader renumber the other one', async () => {
		await linkUnderX(V_READ, CHILD_Y);
		await linkUnderX(V_READ, CHILD_Z);
		const beforeY = await numberKey(V_READ, CHILD_Y, ORDER);
		const beforeZ = await numberKey(V_READ, CHILD_Z, ORDER);
		expect(beforeY).not.toBeNull();
		const since = await tmWatermark();

		const error = await refusal(
			saveOrder(
				request(V_WRITE, [
					[V_READ, CHILD_Z],
					[V_READ, CHILD_Y],
				]),
				split,
			),
		);
		expect(error.code).toBe('perm.denied');
		expect(error.coordinates).toMatchObject({ section_tipo: V_READ, required_level: 2 });
		expect(await numberKey(V_READ, CHILD_Y, ORDER)).toEqual(beforeY as OrderItem[]);
		expect(await numberKey(V_READ, CHILD_Z, ORDER)).toEqual(beforeZ as OrderItem[]);
		expect(await tmRowsAbove(since)).toBe(0);
	});

	test('B: a mixed child list is refused whole when ONE child section is not writable', async () => {
		await linkUnderX(V_WRITE, CHILD_W);
		await linkUnderX(V_READ, CHILD_Y);
		const beforeW = await numberKey(V_WRITE, CHILD_W, ORDER);
		const beforeY = await numberKey(V_READ, CHILD_Y, ORDER);
		const since = await tmWatermark();

		const error = await refusal(
			saveOrder(
				request(V_WRITE, [
					[V_READ, CHILD_Y],
					[V_WRITE, CHILD_W],
				]),
				split,
			),
		);
		expect(error.code).toBe('perm.denied');
		expect(error.coordinates).toMatchObject({ section_tipo: V_READ, required_level: 2 });
		expect(await numberKey(V_WRITE, CHILD_W, ORDER)).toEqual(beforeW as OrderItem[]);
		expect(await numberKey(V_READ, CHILD_Y, ORDER)).toEqual(beforeY as OrderItem[]);
		expect(await tmRowsAbove(since)).toBe(0);
	});

	test('C: the control (writer of both) is served the same request A was refused', async () => {
		await linkUnderX(V_READ, CHILD_Y);
		await linkUnderX(V_READ, CHILD_Z);
		expect(await orderValue(V_READ, CHILD_Y)).toBe(1);
		expect(await orderValue(V_READ, CHILD_Z)).toBe(2);

		const response = await saveOrder(
			request(V_WRITE, [
				[V_READ, CHILD_Z],
				[V_READ, CHILD_Y],
			]),
			both,
		);
		expect(Array.isArray(response.data)).toBe(true);
		expect(await orderValue(V_READ, CHILD_Z)).toBe(1);
		expect(await orderValue(V_READ, CHILD_Y)).toBe(2);
	});

	test("D: the order is written on each child section's OWN order component, never the named section's", async () => {
		await linkUnderX(V_READ, CHILD_Y);
		await linkUnderX(V_READ, CHILD_Z);

		const response = await saveOrder(
			request(OTHER, [
				[V_READ, CHILD_Z],
				[V_READ, CHILD_Y],
			]),
			both,
		);
		expect((response.data as unknown[]).length).toBe(2);
		expect(await orderValue(V_READ, CHILD_Z)).toBe(1);
		expect(await orderValue(V_READ, CHILD_Y)).toBe(2);
		expect(await numberKey(V_READ, CHILD_Y, OTHER_ORDER)).toBeNull();
		expect(await numberKey(V_READ, CHILD_Z, OTHER_ORDER)).toBeNull();
	});

	test('E: a section writer cannot renumber a child record outside their projects', async () => {
		await linkUnderX(V_READ, CHILD_Y);
		await linkUnderX(V_READ, CHILD_Z);
		const beforeY = await numberKey(V_READ, CHILD_Y, ORDER);
		const beforeZ = await numberKey(V_READ, CHILD_Z, ORDER);
		expect(beforeZ).not.toBeNull();
		const since = await tmWatermark();

		const error = await refusal(
			saveOrder(
				request(V_READ, [
					[V_READ, CHILD_Z],
					[V_READ, CHILD_Y],
				]),
				scoped,
			),
		);
		expect(error.code).toBe('perm.out_of_scope');
		expect(error.coordinates).toMatchObject({ section_tipo: V_READ, section_id: CHILD_Z });
		expect(await numberKey(V_READ, CHILD_Y, ORDER)).toEqual(beforeY as OrderItem[]);
		expect(await numberKey(V_READ, CHILD_Z, ORDER)).toEqual(beforeZ as OrderItem[]);
		expect(await tmRowsAbove(since)).toBe(0);
	});

	test('F: the scoped writer is served when every child is inside their projects', async () => {
		await linkUnderX(V_READ, CHILD_Y);
		await linkUnderX(V_WRITE, CHILD_W);
		expect(await orderValue(V_READ, CHILD_Y)).toBe(1);
		expect(await orderValue(V_WRITE, CHILD_W)).toBe(2);

		const response = await saveOrder(
			request(V_READ, [
				[V_WRITE, CHILD_W],
				[V_READ, CHILD_Y],
			]),
			scoped,
		);
		expect((response.data as unknown[]).length).toBe(2);
		expect(await orderValue(V_WRITE, CHILD_W)).toBe(1);
		expect(await orderValue(V_READ, CHILD_Y)).toBe(2);
	});
});

/** Plant a child's order VALUE under X directly (the null / duplicate-slot shapes). */
async function plantOrder(sectionTipo: string, sectionId: number, value: number | null) {
	await assertTestDatabase('ts_save_order_section_binding plant order');
	const table = await tableOf(sectionTipo);
	if (value === null) {
		await sql.unsafe(
			`UPDATE "${table}" SET number = COALESCE(number, '{}'::jsonb) - $3
			  WHERE section_tipo = $1 AND section_id = $2`,
			[sectionTipo, sectionId, ORDER],
		);
		return;
	}
	await sql.unsafe(
		`UPDATE "${table}" SET number = jsonb_set(number, ARRAY[$3, '0', 'value'], $4::text::jsonb)
		  WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId, ORDER, encodeForJsonb(value)],
	);
}

describe('save_order under a partial view — the scoped expected set (P3-5)', () => {
	// Z (project OUT) is a sibling SCOPED cannot see: its children page never sends it.

	test('G: a scoped editor reorders the visible children; a hidden sibling keeps its slot and place', async () => {
		await linkUnderX(V_READ, CHILD_Y);
		await linkUnderX(V_READ, CHILD_Z);
		await linkUnderX(V_WRITE, CHILD_W);
		expect([
			await orderValue(V_READ, CHILD_Y),
			await orderValue(V_READ, CHILD_Z),
			await orderValue(V_WRITE, CHILD_W),
		]).toEqual([1, 2, 3]);
		const beforeZ = await numberKey(V_READ, CHILD_Z, ORDER);

		const response = await saveOrder(
			request(V_READ, [
				[V_WRITE, CHILD_W],
				[V_READ, CHILD_Y],
			]),
			scoped,
		);
		expect((response.data as unknown[]).length).toBe(2);
		// the visible children trade the slots they held (1, 3) — W first now
		expect(await orderValue(V_WRITE, CHILD_W)).toBe(1);
		expect(await orderValue(V_READ, CHILD_Y)).toBe(3);
		// Z: never written, still between them
		expect(await numberKey(V_READ, CHILD_Z, ORDER)).toEqual(beforeZ as OrderItem[]);
	});

	test('H: a scoped list missing a VISIBLE sibling is stale — resource.conflict, nothing written', async () => {
		await linkUnderX(V_READ, CHILD_Y);
		await linkUnderX(V_READ, CHILD_Z);
		await linkUnderX(V_WRITE, CHILD_W);
		const beforeY = await numberKey(V_READ, CHILD_Y, ORDER);
		const since = await tmWatermark();

		const error = await refusal(saveOrder(request(V_READ, [[V_READ, CHILD_Y]]), scoped));
		expect(error.code).toBe('resource.conflict');
		expect(await numberKey(V_READ, CHILD_Y, ORDER)).toEqual(beforeY as OrderItem[]);
		expect(await tmRowsAbove(since)).toBe(0);
	});

	for (const [shape, plant] of [
		['null', null],
		['duplicated', 1],
	] as const) {
		test(`I: hidden siblings and a ${shape} visible slot — a typed scope refusal, never a renumber through the hidden`, async () => {
			await linkUnderX(V_READ, CHILD_Y);
			await linkUnderX(V_READ, CHILD_Z);
			await linkUnderX(V_WRITE, CHILD_W);
			await plantOrder(V_WRITE, CHILD_W, plant); // W: no slot, or Y's slot (1)
			const before = [
				await numberKey(V_READ, CHILD_Y, ORDER),
				await numberKey(V_READ, CHILD_Z, ORDER),
				await numberKey(V_WRITE, CHILD_W, ORDER),
			];
			const since = await tmWatermark();

			const error = await refusal(
				saveOrder(
					request(V_READ, [
						[V_WRITE, CHILD_W],
						[V_READ, CHILD_Y],
					]),
					scoped,
				),
			);
			expect(error.code).toBe('perm.out_of_scope');
			expect(error.coordinates).toMatchObject({
				reason: 'hidden_siblings_unordered',
				parent_section_tipo: V_READ,
				parent_section_id: PARENT_X,
			});
			// the WIRE body is the code's registered one (operator disclosure): no
			// sentence about hidden siblings leaves the server
			expect(toErrorBody(error)).toMatchObject({
				code: 'perm.out_of_scope',
				message: 'The record is out of the user scope',
				label_key: 'error_perm_out_of_scope',
			});
			expect([
				await numberKey(V_READ, CHILD_Y, ORDER),
				await numberKey(V_READ, CHILD_Z, ORDER),
				await numberKey(V_WRITE, CHILD_W, ORDER),
			]).toEqual(before);
			expect(await tmRowsAbove(since)).toBe(0);
		});
	}

	test('J: with NO hidden sibling the list is renumbered 1..n exactly as before — even over a null slot', async () => {
		await linkUnderX(V_READ, CHILD_Y);
		await linkUnderX(V_READ, CHILD_Z);
		await linkUnderX(V_WRITE, CHILD_W);
		await plantOrder(V_WRITE, CHILD_W, null);

		const response = await saveOrder(
			request(V_READ, [
				[V_WRITE, CHILD_W],
				[V_READ, CHILD_Z],
				[V_READ, CHILD_Y],
			]),
			both,
		);
		// the answer lists the CHANGED children: W (null → 1) and Y (1 → 3); Z stays 2
		expect((response.data as unknown[]).length).toBe(2);
		expect(await orderValue(V_WRITE, CHILD_W)).toBe(1);
		expect(await orderValue(V_READ, CHILD_Z)).toBe(2);
		expect(await orderValue(V_READ, CHILD_Y)).toBe(3);
	});

	/** The scoped editor puts W before Y; Z (hidden) must keep its stored items. */
	async function scopedSwap(): Promise<void> {
		const beforeZ = await numberKey(V_READ, CHILD_Z, ORDER);
		await saveOrder(
			request(V_READ, [
				[V_WRITE, CHILD_W],
				[V_READ, CHILD_Y],
			]),
			scoped,
		);
		expect(await numberKey(V_READ, CHILD_Z, ORDER)).toEqual(beforeZ as OrderItem[]);
	}

	test('K: a child added after a sibling left takes a free slot, so the branch stays sortable (RDA-167)', async () => {
		await linkUnderX(V_READ, CHILD_Z);
		await linkUnderX(V_READ, CHILD_Y);
		await plantOrder(V_READ, CHILD_Y, 3); // what is left of 1, 2, 3 once the second is deleted
		await plantOrder(V_READ, CHILD_Z, 2);
		await linkUnderX(V_WRITE, CHILD_W); // two children, slots 2 and 3: a count gives 3 again
		expect(await orderValue(V_WRITE, CHILD_W)).toBe(4);
		await scopedSwap();
		expect(await orderValue(V_WRITE, CHILD_W)).toBe(3);
		expect(await orderValue(V_READ, CHILD_Y)).toBe(4);
	});

	test('L: the slots are the order the tree shows, legacy entries included (RDA-178)', async () => {
		await linkUnderX(V_READ, CHILD_Y);
		await linkUnderX(V_READ, CHILD_Z);
		await linkUnderX(V_WRITE, CHILD_W);
		// Y: the flat single value v6 stored; W: the section-coords pairing
		for (const [tipo, id, item] of [
			[V_READ, CHILD_Y, { value: 1 }],
			[V_WRITE, CHILD_W, { value: 3, section_tipo_key: V_READ, section_id_key: PARENT_X }],
		] as const) {
			await sql.unsafe(
				`UPDATE "${await tableOf(tipo)}" SET number = jsonb_set(number, ARRAY[$3], $4::text::jsonb)
				  WHERE section_tipo = $1 AND section_id = $2`,
				[tipo, id, ORDER, encodeForJsonb([item])],
			);
		}
		const shown = async () =>
			(await getChildren(PARENT_X, V_READ)).map(
				(child) => `${child.section_tipo}/${child.section_id}`,
			);
		const [y, z, w] = [`${V_READ}/${CHILD_Y}`, `${V_READ}/${CHILD_Z}`, `${V_WRITE}/${CHILD_W}`];
		expect(await shown()).toEqual([y, z, w]);
		await scopedSwap();
		expect(await shown()).toEqual([w, z, y]);
	});
});
