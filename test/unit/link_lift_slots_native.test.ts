/**
 * THE PROJECT LIFT OF A LINK FOLLOWS WHAT THE LINK SHOWS, SLOT BY SLOT (owner
 * ruling 2026-12-30, WC-2026-12-30-link-targets-not-project-scoped; security
 * review of the same day; security/link_search.ts, search/hop_scope.ts
 * linkShowsStep).
 *
 * WHAT THIS GATE IS FOR. A link (portal) shows NAME of its target. Its config may
 * ALSO name a field the caller is never shown: in a fixed_filter, in the `hide`
 * slot, in the `search` slot, in its declared order. The read floor still lets
 * the caller filter by such a field without a grant (unchanged), but ONLY on
 * records of their own projects: if the projects rule were lifted there, a
 * filter value, a count or an order on that field would tell hit from miss for
 * a record of another project the caller cannot open.
 *
 * OUTCOMES pinned, for a caller WITH a grant on the hidden field and one WITHOUT,
 * under every config variant (control / fixed_filter / hide / search / order):
 *  1. HOST LIST, a hop through the link into the hidden field: hit === miss,
 *     rows and count; an order through that hop does not sort the records of
 *     another project;
 *  2. LINK SEARCH, a client-authored filter on the hidden field: hit === miss,
 *     rows and count — except where the config OFFERS the field to search by
 *     (the `search` slot, which the picker also displays): that one is lifted;
 *  3. LINK SEARCH, an order on the hidden field: not lifted — except the exact
 *     order the config itself declares; the same path with another direction
 *     is not;
 *  4. NOT OVER-EAGER: the shown field stays lifted on both doors under every
 *     variant, and the hidden field still filters the caller's own records.
 *
 * SITUATION: `zzlsl` scratch sections (matrix_test, project-gated) rebuilt per
 * variant; scratch users / profiles at explicit ids this file owns and sweeps.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { encodeForJsonb } from '../../src/core/db/json_codec.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import {
	clearPermissionsCache,
	clearPrincipalCache,
	clearUserProjectsCache,
	getPermissions,
	type Principal,
} from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const TLD = 'zzlsl';
const TYPE = `${TLD}1`; // the link's target section
const NAME = `${TLD}2`; // SHOWN by the link
const SECRET = `${TLD}3`; // never shown: named only by the variant's clause
const TYPE_FILTER = `${TLD}4`;
const HOST = `${TLD}5`;
const PORTAL = `${TLD}6`; // HOST → TYPE
const HOST_FILTER = `${TLD}7`;
const LANG = 'lg-eng';
const USERS = 'dd128';

const GRANTED_ID = 934001; // holds a read grant on SECRET
const UNGRANTED_ID = 934002; // holds none: only the floor lets them filter by it
const ADMIN_ID = 934003;
const GRANTED_PROFILE = 934011;
const UNGRANTED_PROFILE = 934012;
const MY_PROJECT = 934021;
const FOREIGN_PROJECT = 934022;

const IN = 1; // TYPE / HOST of the callers' project
const OUT = 2; // TYPE of another project
const OUT_Z = 3; // TYPE of another project, a SECRET that sorts last

const GRANTED: Principal = { userId: GRANTED_ID, isGlobalAdmin: false, isDeveloper: false };
const UNGRANTED: Principal = { userId: UNGRANTED_ID, isGlobalAdmin: false, isDeveloper: false };
const ADMIN: Principal = { userId: ADMIN_ID, isGlobalAdmin: true, isDeveloper: false };
const CALLERS: [string, Principal][] = [
	['with a grant on the hidden field', GRANTED],
	['WITHOUT a grant on the hidden field', UNGRANTED],
];

const OWNED = [
	{ table: 'matrix_users', sectionTipo: USERS, sectionId: GRANTED_ID },
	{ table: 'matrix_users', sectionTipo: USERS, sectionId: UNGRANTED_ID },
	{ table: 'matrix_users', sectionTipo: USERS, sectionId: ADMIN_ID },
	{ table: 'matrix_profiles', sectionTipo: 'dd234', sectionId: GRANTED_PROFILE },
	{ table: 'matrix_profiles', sectionTipo: 'dd234', sectionId: UNGRANTED_PROFILE },
] as const;

type Json = Record<string, unknown>;
const locator = (from: string, sectionTipo: string, sectionId: number) => ({
	id: 1,
	type: 'dd151',
	section_tipo: sectionTipo,
	section_id: sectionId,
	from_component_tipo: from,
});
const text = (value: string) => [{ id: 1, lang: 'lg-nolan', value }];
const selfDdo = (tipo: string) => ({ tipo, parent: 'self', section_tipo: 'self' });
const step = (sectionTipo: string, componentTipo: string) => ({
	section_tipo: sectionTipo,
	component_tipo: componentTipo,
});
const SECRET_PATH = [step(TYPE, SECRET)];
const DECLARED_ORDER = { direction: 'ASC', path: SECRET_PATH };

/** The link's config: it SHOWS NAME; each variant names SECRET in one more place. */
const base = {
	sqo: { section_tipo: [{ value: [TYPE], source: 'section' }] },
	show: { ddo_map: [selfDdo(NAME)] },
};
const VARIANTS = {
	control: base,
	fixed_filter: {
		...base,
		sqo: {
			...base.sqo,
			fixed_filter: [{ source: 'fixed_dato', value: [{ q: 'zzlsl*', path: SECRET_PATH }] }],
		},
	},
	hide: { ...base, hide: { ddo_map: [selfDdo(SECRET)] } },
	search: { ...base, search: { ddo_map: [selfDdo(NAME), selfDdo(SECRET)] } },
	order: { ...base, sqo: { ...base.sqo, order: [DECLARED_ORDER] } },
} as const;
type Variant = keyof typeof VARIANTS;
const VARIANT_NAMES = Object.keys(VARIANTS) as Variant[];

const node = (tipo: string, parent: string, model: string, properties?: Json) => ({
	tipo,
	parent,
	model,
	term: { 'lg-eng': `${tipo} ${model}` },
	...(properties === undefined ? {} : { properties }),
});
const record = (
	sectionTipo: string,
	id: number,
	filter: string,
	project: number,
	string: Json,
	relation: Json = {},
) => ({
	section_tipo: sectionTipo,
	section_id: id,
	columns: { string, relation: { [filter]: [locator(filter, 'dd153', project)], ...relation } },
});
const typeRecord = (id: number, project: number, name: string, secret: string) =>
	record(TYPE, id, TYPE_FILTER, project, { [NAME]: text(name), [SECRET]: text(secret) });

const situationOf = (variant: Variant) =>
	situation({
		tld: TLD,
		name: 'link_lift_slots',
		nodes: [
			node(TYPE, 'test1', 'section'),
			node(NAME, TYPE, 'component_input_text'),
			node(SECRET, TYPE, 'component_input_text'),
			node(TYPE_FILTER, TYPE, 'component_filter'),
			node(HOST, 'test1', 'section'),
			node(PORTAL, HOST, 'component_portal', {
				source: { request_config: [VARIANTS[variant]] },
			}),
			node(HOST_FILTER, HOST, 'component_filter'),
		],
		records: [
			typeRecord(IN, MY_PROJECT, 'zzlsl name in', 'zzlsl vault granite'),
			typeRecord(OUT, FOREIGN_PROJECT, 'zzlsl name out', 'zzlsl vault basalt'),
			typeRecord(OUT_Z, FOREIGN_PROJECT, 'zzlsl name outz', 'zzlsl vault zircon'),
			// HOST n links TYPE n; every HOST record is the callers' own
			...[IN, OUT, OUT_Z].map((id) =>
				record(HOST, id, HOST_FILTER, MY_PROJECT, {}, { [PORTAL]: [locator(PORTAL, TYPE, id)] }),
			),
		],
	});

const GRANTS: [string, string][] = [
	[HOST, HOST],
	[HOST, PORTAL],
	[HOST, HOST_FILTER],
	[TYPE, TYPE],
	[TYPE, NAME],
];

async function insertScratch(
	table: string,
	sectionTipo: string,
	sectionId: number,
	columns: Json,
): Promise<void> {
	const names = Object.keys(columns);
	await sql.unsafe(
		`INSERT INTO "${table}" ("section_tipo", "section_id"${names.map((name) => `, "${name}"`).join('')})
		 VALUES ($1, $2${names.map((_, index) => `, $${index + 3}::text::jsonb`).join('')})`,
		[sectionTipo, sectionId, ...names.map((name) => encodeForJsonb(columns[name]))],
	);
}

const insertProfile = (profileId: number, grants: [string, string][]) =>
	insertScratch('matrix_profiles', 'dd234', profileId, {
		string: { dd237: text(`zzlsl profile ${profileId}`) },
		misc: {
			dd774: grants.map(([sectionTipo, tipo], index) => ({
				id: index + 1,
				tipo,
				section_tipo: sectionTipo,
				value: 1,
			})),
		},
	});

const insertUser = (userId: number, profileId: number, project: number) =>
	insertScratch('matrix_users', USERS, userId, {
		string: { dd132: text(`zzlsl_user_${userId}`) },
		relation: {
			dd131: [locator('dd131', 'dd64', 1)],
			dd244: [locator('dd244', 'dd64', 2)],
			dd515: [locator('dd515', 'dd64', 2)],
			dd1725: [locator('dd1725', 'dd234', profileId)],
			dd170: [locator('dd170', 'dd153', project)],
		},
	});

async function purgeOwned(): Promise<number> {
	let removed = 0;
	for (const owned of OWNED) {
		removed += await deleteMatrixRecord(owned.table, owned.sectionTipo, owned.sectionId);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[owned.sectionTipo, owned.sectionId],
		);
	}
	return removed;
}

async function clearCaches(): Promise<void> {
	await clearOntologyDerivedCaches();
	clearPrincipalCache();
	clearUserProjectsCache();
	clearPermissionsCache();
	clearUserFilterRecordsCache();
}

/** Rebuild the link with one variant's config; the records stay as they are. */
async function useVariant(variant: Variant): Promise<void> {
	await ensureSituation(situationOf(variant));
	await clearCaches();
}

beforeAll(async () => {
	await assertTestDatabase('link_lift_slots_native');
	await purgeOwned(); // a crashed previous run
	await ensureSituation(situationOf('control'));
	await insertProfile(GRANTED_PROFILE, [...GRANTS, [TYPE, SECRET]]);
	await insertProfile(UNGRANTED_PROFILE, GRANTS);
	await insertUser(GRANTED_ID, GRANTED_PROFILE, MY_PROJECT);
	await insertUser(UNGRANTED_ID, UNGRANTED_PROFILE, MY_PROJECT);
	await insertUser(ADMIN_ID, GRANTED_PROFILE, FOREIGN_PROJECT);
	await clearCaches();
}, 60_000);

afterAll(async () => {
	expect(await purgeOwned()).toBe(OWNED.length);
	expect(await purgeOwned()).toBe(0);
	expect(await dropSituation(situationOf('control'))).toBe(0);
	await clearCaches();
});

// --- the requests ----------------------------------------------------------

const leaf = (q: string, ...path: Json[]) => ({ q, path });

/** The link's own search (the autocomplete), with a client filter and sqo extras. */
const linkRqo = (filter: Json[], sqo: Json = {}): Json => ({
	action: 'read',
	source: {
		tipo: PORTAL,
		section_tipo: HOST,
		action: 'search',
		model: 'component_portal',
		mode: 'list',
		lang: LANG,
	},
	show: { ddo_map: [{ tipo: NAME, parent: PORTAL, section_tipo: TYPE, mode: 'list' }] },
	sqo: { section_tipo: [TYPE], limit: 50, offset: 0, filter: { $and: filter }, ...sqo },
});

/** The HOST list, with a client filter and sqo extras. */
const hostRqo = (filter: Json[], sqo: Json = {}): Json => ({
	action: 'read',
	source: { tipo: HOST, section_tipo: HOST, model: 'section', mode: 'list', lang: LANG },
	show: { ddo_map: [{ tipo: PORTAL, parent: HOST, section_tipo: HOST, mode: 'list' }] },
	sqo: { section_tipo: [HOST], limit: 50, offset: 0, filter: { $and: filter }, ...sqo },
});
const throughPortal = (tipo: string, q: string) => leaf(q, step(HOST, PORTAL), step(TYPE, tipo));

/** `${section}/${id}` of every row, IN THE ORDER SERVED. */
async function served(rqo: Json, principal: Principal): Promise<string[]> {
	const { readSectionRows } = await import('../../src/core/section/read.ts');
	const items = (await readSectionRows(structuredClone(rqo) as never, principal)) as Json[];
	const envelope = items.find((item) => item.typo === 'sections') as
		| { entries: { section_tipo: string; section_id: number }[] }
		| undefined;
	return (envelope?.entries ?? []).map((entry) => `${entry.section_tipo}/${entry.section_id}`);
}

async function total(rqo: Json, principal: Principal): Promise<number> {
	const { coreApiActions } = await import('../../src/core/api/handlers/dd_core_api.ts');
	const count = coreApiActions.count;
	if (count === undefined) throw new Error('dd_core_api.count is not registered');
	const result = await count(
		{ ...structuredClone(rqo), action: 'count' } as never,
		{ requestId: 'link_lift_slots_native', principal } as never,
	);
	return Number((result.body as { data?: { total?: unknown } }).data?.total);
}

/** The rows of a request, sorted, AND its count, which must be the same number. */
async function rowsOf(rqo: Json, principal: Principal): Promise<string[]> {
	const rows = await served(rqo, principal);
	expect(await total(rqo, principal)).toBe(rows.length);
	return rows.sort();
}

const types = (...ids: number[]) => ids.map((id) => `${TYPE}/${id}`);
const hosts = (...ids: number[]) => ids.map((id) => `${HOST}/${id}`);

/** A value only the foreign record OUT holds, and one no record holds. */
const HIT = 'zzlsl vault basalt*';
const MISS = 'zzlsl vault nothing*';
/** The caller's own record's value. */
const OWN = 'zzlsl vault granite*';

/**
 * May this caller filter by SECRET at all under the variant? By a grant, or by
 * the link's read floor: the ddos of its config and its fixed_filter paths (a
 * declared order is not part of the floor).
 */
const FLOORED: readonly Variant[] = ['fixed_filter', 'hide', 'search'];
const filtersBySecret = (variant: Variant, principal: Principal) =>
	principal === GRANTED || FLOORED.includes(variant);

describe('precondition: the situation is what the gate says it is', () => {
	test('the grants and the admin control', async () => {
		await useVariant('control');
		expect(await getPermissions(GRANTED, TYPE, SECRET)).toBe(1);
		expect(await getPermissions(UNGRANTED, TYPE, SECRET)).toBe(0);
		// whoever reads every project tells hit from miss on both doors
		expect(await rowsOf(hostRqo([throughPortal(SECRET, HIT)]), ADMIN)).toEqual(hosts(OUT));
		expect(await rowsOf(linkRqo([leaf(HIT, step(TYPE, SECRET))]), ADMIN)).toEqual(types(OUT));
	});
});

for (const variant of VARIANT_NAMES) {
	for (const [who, caller] of CALLERS) {
		describe(`config variant '${variant}', a caller ${who}`, () => {
			beforeAll(() => useVariant(variant));

			test('NOT OVER-EAGER: the shown field is lifted on both doors', async () => {
				expect(await rowsOf(linkRqo([leaf('zzlsl name*', step(TYPE, NAME))]), caller)).toEqual(
					types(IN, OUT, OUT_Z),
				);
				expect(await rowsOf(hostRqo([throughPortal(NAME, 'zzlsl name out*')]), caller)).toEqual(
					hosts(OUT, OUT_Z),
				);
			});

			test('HOST LIST, a hop into the hidden field: hit === miss (rows and count)', async () => {
				const hit = await rowsOf(hostRqo([throughPortal(SECRET, HIT)]), caller);
				const miss = await rowsOf(hostRqo([throughPortal(SECRET, MISS)]), caller);
				expect(hit).toEqual(miss);
				// CONTROL (precondition): the same request serves HOST/OUT to whoever reads every project
				expect(hit).not.toContain(`${HOST}/${OUT}`);
				expect(miss).toEqual(await rowsOf(hostRqo([throughPortal(SECRET, MISS)]), ADMIN));
				// her own project's record still answers where she may filter by the field
				const own = await rowsOf(hostRqo([throughPortal(SECRET, OWN)]), caller);
				expect(own).toEqual(filtersBySecret(variant, caller) ? hosts(IN) : []);
			});

			test('HOST LIST, an order through the hop does not sort the records of another project', async () => {
				const orderBy = (direction: string) =>
					hostRqo([], {
						order: [{ direction, path: [step(HOST, PORTAL), ...SECRET_PATH] }],
					});
				const foreign = (rows: string[]) =>
					rows.filter((row) => row !== `${HOST}/${IN}`).join(' < ');
				const ascending = foreign(await served(orderBy('ASC'), caller));
				const descending = foreign(await served(orderBy('DESC'), caller));
				// OUT (basalt) and OUT_Z (zircon) are of another project: their order must not follow SECRET
				expect(ascending).toBe(descending);
			});

			test('LINK SEARCH, a client filter on the hidden field: hit === miss unless the link offers it', async () => {
				const hit = await rowsOf(linkRqo([leaf(HIT, ...SECRET_PATH)]), caller);
				const miss = await rowsOf(linkRqo([leaf(MISS, ...SECRET_PATH)]), caller);
				// the `search` slot OFFERS the field to search by (and the picker displays it)
				const offered = variant === 'search';
				expect(hit).toEqual(offered ? types(OUT) : []);
				// a value no record holds: the admin's answer to the same request is the floor
				expect(miss).toEqual(await rowsOf(linkRqo([leaf(MISS, ...SECRET_PATH)]), ADMIN));
				const own = await rowsOf(linkRqo([leaf(OWN, ...SECRET_PATH)]), caller);
				expect(own).toEqual(filtersBySecret(variant, caller) ? types(IN) : []);
			});

			test('LINK SEARCH, the hidden field under $or / $not is no way around', async () => {
				const nested = [{ $or: [{ $not: [leaf(MISS, ...SECRET_PATH)] }] }];
				const rows = await rowsOf(linkRqo(nested), caller);
				if (variant !== 'search') expect(rows).not.toContain(`${TYPE}/${OUT}`);
				expect(rows.length).toBeLessThanOrEqual(3);
			});

			test('LINK SEARCH, an order on the hidden field: only the order the config declares is lifted', async () => {
				const name = [leaf('zzlsl name*', step(TYPE, NAME))];
				const ascending = await rowsOf(linkRqo(name, { order: [DECLARED_ORDER] }), caller);
				expect(ascending).toEqual(variant === 'order' ? types(IN, OUT, OUT_Z) : types(IN));
				// the same path, another direction: never the declared order
				const reversed = { ...DECLARED_ORDER, direction: 'DESC' };
				expect(await rowsOf(linkRqo(name, { order: [reversed] }), caller)).toEqual(types(IN));
			});
		});
	}
}
