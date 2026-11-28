/**
 * THE TREE-DOOR SITUATION of the authorization-door matrix (RCD-20/21 residual).
 *
 * The matrix's shared identities hold their grants on `test3`, which is no tree:
 * the three dd_ts_api writes (add_child / update_parent_data / save_order) need
 * a thesaurus section with term / parent / children / order / section_map, a
 * component_filter (record scope) and a button_new (the create predicate). So
 * the matrix builds ONE here — `zzatd1`, torn down after — and its OWN tree
 * identities, each standing in for one matrix column (the acquisition
 * precedent: own personas, the column's meaning):
 *
 *   column        user     zzatd1  zzatd8 (button_new)  projects
 *   CONTROL       944201   2       2                    P
 *   NO_SECTION    944202   0       2                    P
 *   NO_COMPONENT  944203   2       0                    P   (the create predicate's button half)
 *   READ_ONLY     944204   1       1                    P
 *   OUT_OF_SCOPE  944205   2       2                    Q   (every record is in P)
 *
 * (ADMIN_ID0 is played by the SUPERUSER, not the matrix's dd128 global admin —
 * that admin holds no zzatd grant; see treePrincipalFor in the matrix. No grant
 * to install.)
 *
 * RECORDS (zzatd1, explicit ids, all in project P — swept with the TLD):
 *   1  the add_child parent
 *   2  the save_order parent; 3, 4 its children
 *   5  the moved term, linked under 6; 7 the other parent (the CONTROL alternates)
 *
 * Identity ids live in 944200-944299 (the authz fixture owns 9440xx, the
 * acquisition identities 9441xx); every row is swept by id.
 */

import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { readMatrixRecord } from '../../src/core/db/matrix.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { addParent } from '../../src/core/relations/parent.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	getPermissions,
	type Principal,
	resolvePrincipal,
} from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { countActivityRows, sweepActivityRows } from './activity_rows.ts';
import { AUTHZ_PROJECT_P, AUTHZ_PROJECT_Q } from './authz_door_fixture.ts';

export const TREE_SECTION = 'zzatd1';
const TERM = 'zzatd2';
export const TREE_PARENT = 'zzatd3';
const CHILDREN = 'zzatd4';
const ORDER = 'zzatd5';
const MAP = 'zzatd6';
const FILTER = 'zzatd7';
export const TREE_BUTTON_NEW = 'zzatd8';

export const TREE_ADD_PARENT = 1;
export const TREE_ORDER_PARENT = 2;
const ORDER_CHILDREN = [3, 4] as const;
export const TREE_MOVED = 5;
export const TREE_MOVE_PARENTS = [6, 7] as const;

export type TreeColumn = 'CONTROL' | 'NO_SECTION' | 'NO_COMPONENT' | 'READ_ONLY' | 'OUT_OF_SCOPE';

const BAND_LOW = 944200;
const BAND_HIGH = 944299;

/** Each column's user, (section, button_new) grant and project. */
const TREE_IDENTITIES: Readonly<
	Record<TreeColumn, { user: number; section: number; button: number; project: number }>
> = {
	CONTROL: { user: 944201, section: 2, button: 2, project: AUTHZ_PROJECT_P },
	NO_SECTION: { user: 944202, section: 0, button: 2, project: AUTHZ_PROJECT_P },
	NO_COMPONENT: { user: 944203, section: 2, button: 0, project: AUTHZ_PROJECT_P },
	READ_ONLY: { user: 944204, section: 1, button: 1, project: AUTHZ_PROJECT_P },
	OUT_OF_SCOPE: { user: 944205, section: 2, button: 2, project: AUTHZ_PROJECT_Q },
};
const profileOf = (user: number) => user + 50;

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

function locator(from: string, sectionTipo: string, sectionId: number, id = 1) {
	return {
		id,
		type: 'dd151',
		section_id: sectionId,
		section_tipo: sectionTipo,
		from_component_tipo: from,
	};
}

const IN_PROJECT_P = { relation: { [FILTER]: [locator(FILTER, 'dd153', AUTHZ_PROJECT_P)] } };

const SITUATION = situation({
	tld: 'zzatd',
	name: 'authz door matrix: the dd_ts_api tree doors',
	nodes: [
		{ tipo: TREE_SECTION, parent: 'test1', model: 'section', term: { 'lg-eng': 'zzatd tree' } },
		{
			tipo: TERM,
			parent: TREE_SECTION,
			model: 'component_input_text',
			is_translatable: true,
			order_number: 1,
		},
		{
			tipo: TREE_PARENT,
			parent: TREE_SECTION,
			model: 'component_relation_parent',
			relations: [{ tipo: CHILDREN }],
			properties: selfRequestConfig(),
			order_number: 2,
		},
		{
			tipo: CHILDREN,
			parent: TREE_SECTION,
			model: 'component_relation_children',
			relations: [{ tipo: TREE_PARENT }],
			properties: selfRequestConfig(),
			order_number: 3,
		},
		{ tipo: ORDER, parent: TREE_SECTION, model: 'component_number', order_number: 4 },
		{
			tipo: MAP,
			parent: TREE_SECTION,
			model: 'section_map',
			order_number: 5,
			properties: {
				thesaurus: { term: TERM, parent: TREE_PARENT, children: CHILDREN, order: ORDER },
			},
		},
		{ tipo: FILTER, parent: TREE_SECTION, model: 'component_filter', order_number: 6 },
		{ tipo: TREE_BUTTON_NEW, parent: TREE_SECTION, model: 'button_new', order_number: 7 },
	] as never,
	records: [1, 2, 3, 4, 5, 6, 7].map((sectionId) => ({
		section_tipo: TREE_SECTION,
		section_id: sectionId,
		columns: IN_PROJECT_P,
	})),
});

async function insertRow(
	table: string,
	sectionTipo: string,
	sectionId: number,
	columns: Record<string, unknown>,
): Promise<void> {
	if (sectionId < BAND_LOW || sectionId > BAND_HIGH) {
		throw new Error(`tree identity id ${sectionId} is outside ${BAND_LOW}-${BAND_HIGH}`);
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

/** Every (table, tipo, id) row a tree identity owns: its dd128 user and dd234 profile. */
function treeIdentityRows(): (readonly [string, string, number])[] {
	return Object.values(TREE_IDENTITIES).flatMap(({ user }) => [
		['matrix_users', 'dd128', user] as const,
		['matrix_profiles', 'dd234', profileOf(user)] as const,
	]);
}

/** Delete every tree identity row (and its Time Machine rows). */
async function sweepTreeIdentities(): Promise<void> {
	for (const [table, tipo, id] of treeIdentityRows()) {
		await deleteMatrixRecord(table, tipo, id);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[tipo, id],
		);
	}
	clearIdentityCaches();
}

/**
 * The identity RESIDUE, counted by id per table (and their Time Machine rows):
 * whatever the sweep's own answer, a surviving row is counted here.
 */
async function countTreeIdentityRows(): Promise<number> {
	let residue = 0;
	for (const [table, tipo, id] of treeIdentityRows()) {
		const [row] = await sql.unsafe(
			`SELECT (SELECT count(*) FROM "${table}" WHERE section_tipo = $1 AND section_id = $2)
			      + (SELECT count(*) FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2) AS n`,
			[tipo, id],
		);
		residue += Number((row as { n: unknown }).n);
	}
	return residue;
}

async function installTreeIdentity(column: TreeColumn): Promise<void> {
	const row = TREE_IDENTITIES[column];
	await insertRow('matrix_profiles', 'dd234', profileOf(row.user), {
		string: { dd237: [{ id: 1, lang: 'lg-eng', value: `zzatd ${column} profile` }] },
		misc: {
			dd774: [
				{ id: 1, tipo: TREE_SECTION, section_tipo: TREE_SECTION, value: row.section },
				{ id: 2, tipo: TREE_BUTTON_NEW, section_tipo: TREE_SECTION, value: row.button },
			],
		},
	});
	await insertRow('matrix_users', 'dd128', row.user, {
		string: { dd132: [{ id: 1, lang: 'lg-nolan', value: `zzatd_${column.toLowerCase()}` }] },
		relation: {
			dd131: [locator('dd131', 'dd64', 1)],
			dd244: [locator('dd244', 'dd64', 2)],
			dd515: [locator('dd515', 'dd64', 2)],
			dd1725: [locator('dd1725', 'dd234', profileOf(row.user))],
			dd170: [locator('dd170', 'dd153', row.project)],
		},
	});
}

/** Link `child` under `parent` through the real machinery (superuser, in a tx). */
async function linkUnder(child: number, parent: number): Promise<void> {
	const added = await withTransaction(() =>
		addParent(
			TREE_SECTION,
			child,
			TREE_PARENT,
			{
				section_tipo: TREE_SECTION,
				section_id: parent,
				from_component_tipo: TREE_PARENT,
				type: 'dd47',
			},
			-1,
		),
	);
	if (!added) throw new Error(`zzatd link ${child} → ${parent} failed`);
}

const treePrincipals = new Map<TreeColumn, Principal>();

/**
 * Build the tree situation and its identities (idempotent: a previous run's
 * residue is swept first). Needs the authz fixture's projects P and Q.
 */
export async function installAuthzTreeDoorFixture(): Promise<void> {
	await assertTestDatabase('installAuthzTreeDoorFixture');
	await removeAuthzTreeDoorFixture();
	await ensureSituation(SITUATION);
	for (const child of ORDER_CHILDREN) await linkUnder(child, TREE_ORDER_PARENT);
	await linkUnder(TREE_MOVED, TREE_MOVE_PARENTS[0]);
	for (const column of Object.keys(TREE_IDENTITIES) as TreeColumn[]) {
		await installTreeIdentity(column);
	}
	clearIdentityCaches();
	for (const column of Object.keys(TREE_IDENTITIES) as TreeColumn[]) {
		treePrincipals.set(column, await resolvePrincipal(TREE_IDENTITIES[column].user));
	}
}

/** Tear everything down; answers the residue (0 = clean: identities, activity rows and the situation). */
export async function removeAuthzTreeDoorFixture(): Promise<number> {
	await assertTestDatabase('removeAuthzTreeDoorFixture');
	await sweepTreeIdentities();
	treePrincipals.clear();
	await sql.unsafe('DELETE FROM dedalo_ts_record_generation WHERE section_tipo = $1', [
		TREE_SECTION,
	]);
	await sweepActivityRows(TREE_SECTION);
	return (
		(await countTreeIdentityRows()) +
		(await countActivityRows(TREE_SECTION)) +
		(await dropSituation(SITUATION))
	);
}

/** The principal standing in for one matrix column — THROWS before install. */
export function treePrincipal(column: TreeColumn): Principal {
	const principal = treePrincipals.get(column);
	if (principal === undefined) throw new Error(`tree identity ${column} is not installed`);
	return principal;
}

/** Is `column` one of the tree identities' columns? */
export function isTreeColumn(column: string): column is TreeColumn {
	return Object.hasOwn(TREE_IDENTITIES, column);
}

/**
 * THROWS unless every tree identity confers what its row claims through the
 * REAL resolver (no admin, the claimed section and button_new levels) — the
 * contrast every tree cell stands on. Answers the number of grants checked.
 */
export async function assertAuthzTreeContrast(): Promise<number> {
	let checked = 0;
	for (const column of Object.keys(TREE_IDENTITIES) as TreeColumn[]) {
		const principal = treePrincipal(column);
		if (principal.isGlobalAdmin || principal.isDeveloper) {
			throw new Error(`tree identity ${column} resolved as an admin — the contrast is void`);
		}
		const row = TREE_IDENTITIES[column];
		const section = await getPermissions(principal, TREE_SECTION, TREE_SECTION);
		const button = await getPermissions(principal, TREE_SECTION, TREE_BUTTON_NEW);
		if (section !== row.section || button !== row.button) {
			throw new Error(
				`tree identity ${column}: resolves section ${section} / button ${button}, claimed ${row.section} / ${row.button}`,
			);
		}
		checked += 2;
	}
	return checked;
}

/** The current children of a tree node, as the save_order list (id order). */
export async function treeChildrenOf(
	parent: number,
): Promise<{ section_tipo: string; section_id: number }[]> {
	const { getChildren } = await import('../../src/core/relations/children.ts');
	const children = await getChildren(parent, TREE_SECTION);
	return children
		.map((child) => ({ section_tipo: child.section_tipo, section_id: Number(child.section_id) }))
		.sort((a, b) => a.section_id - b.section_id);
}

/** The parent node the moved term hangs under now (one of TREE_MOVE_PARENTS). */
export async function currentMoveParent(): Promise<number> {
	const table = await getMatrixTableFromTipo(TREE_SECTION);
	if (table === null) throw new Error(`no matrix table for ${TREE_SECTION}`);
	const record = await readMatrixRecord(table, TREE_SECTION, TREE_MOVED);
	const links = (record?.columns.relation as Record<string, { section_id: unknown }[]> | null)?.[
		TREE_PARENT
	];
	const parent = Number(links?.[0]?.section_id);
	if (!TREE_MOVE_PARENTS.includes(parent as 6 | 7)) {
		throw new Error(`zzatd moved term hangs under ${String(parent)}, not a move parent`);
	}
	return parent;
}
