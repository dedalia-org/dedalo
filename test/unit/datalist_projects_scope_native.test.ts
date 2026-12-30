/**
 * AN OPTION LIST OFFERS EVERY TARGET — dd478, THE USERS RULE AND A PRESET'S OWNER
 * STILL NARROW IT (owner ruling 2026-12-30, WC-2026-12-30-link-targets-not-project-scoped;
 * it reverses the projects half of T1-13 / WC-2026-11-12-datalist-principal-record-scope
 * and narrows C6, WC-2026-11-13-datalist-labels-restricted-and-dynamic-filter).
 *
 * WHAT THIS GATE IS FOR. A select-family option list (`getDatalist` and the doors
 * built on it: the edit read, the save echoes, the list value, the size probe, a
 * filter_by_list field) is the real search, run for the caller THROUGH THE LINK:
 * whoever may read the component is offered, and shown the label of, every target —
 * whatever project it is in. Before the ruling a non-admin was offered only the
 * records of their own projects and saw `(restricted)` for the others.
 *
 * OUTCOMES pinned:
 *  1. a non-admin's list holds the record of ANOTHER project too;
 *  2. a dd478 record list still narrows the list — for a non-admin and for a global
 *     admin — and it is the ONLY thing that turns a stored pick into `restricted`;
 *  3. the cache never serves one dd478 scope's list to another, in either order,
 *     and users who now see the same list (different projects, an admin) share ONE;
 *  4. the size probe counts what THAT principal's list holds;
 *  5. the list value and the edit list show the REAL label of a stored pick of
 *     another project; a pick the reader's dd478 list withholds keeps the opaque
 *     `restricted` label / entry (C6); a stored locator whose target row is GONE
 *     stays blank (CONTROL, PHP);
 *  6. a filter of the option search (server config) does not become project-limited:
 *     an option reached through a hop record of another project is offered; a hop
 *     record the reader's dd478 list withholds still hides it;
 *  7. a filter_by_list field's simple context carries the CALLER's level on that
 *     field (WC-2026-11-12-datalist-principal-record-scope #4), never a hard-coded
 *     3 — and its datalist is the link list;
 *  8. the Users section keeps its own rule (no root, only the users the caller may
 *     see) and a private preset stays its owner's — neither is about projects;
 *  9. the `projects` reach (the list that leaves for an external AI) is the old
 *     project-limited list, and never shares a cache entry with the link list.
 *
 * SITUATION: `zzdlp` scratch sections (→ matrix_test): TARGET carries a
 * component_filter (so the projects filter gates it) and a portal to HOP, another
 * project-gated section; OWNER holds component_selects over TARGET, the Users
 * section and the named presets. The identities: the ACL fixture's non-admin
 * (project 930021) and scratch dd128 users minted through the write door (swept in
 * afterAll, with the 'NEW' activity rows the door logs for them).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import {
	insertMatrixRecordWithCounter,
	updateMatrixKeyData,
} from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { getLabels } from '../../src/core/labels/catalog.ts';
import { findRecordTable, getComponentFilterTipo } from '../../src/core/ontology/resolver.ts';
import {
	clearDatalistCache,
	type DatalistItem,
	type DatalistOwner,
	getDatalist as getComponentDatalist,
	getEditDatalist,
	getRelationListValue,
	probeDatalistSize,
} from '../../src/core/relations/datalist.ts';
import { expandFilterByList } from '../../src/core/relations/request_config/filters.ts';
import { currentApplicationLang } from '../../src/core/resolve/request_lang.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { resolveTemporalSave } from '../../src/core/section/record/temporal.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import {
	clearUserProjectsCache,
	getPermissions,
	PRESET_OWNER_COMPONENT,
	type Principal,
	SEARCH_PRESET_SECTION,
} from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	ACL_ADMIN_USER_ID,
	ACL_NON_ADMIN_USER_ID,
	ACL_PROJECT_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';
import { countActivityRows, sweepActivityRows } from '../helpers/activity_rows.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const getDatalist = (...args: Parameters<typeof getComponentDatalist>) =>
	getComponentDatalist(...args) as Promise<DatalistItem[]>;

const TLD = 'zzdlp';
const TARGET = `${TLD}1`; // the project-gated option section
const LABEL = `${TLD}2`; // option label
const FILTER = `${TLD}3`; // component_filter — makes TARGET project-gated
const OWNER = `${TLD}4`; // section of the selects
const SELECT = `${TLD}5`; // component_select over TARGET
const USERS_SELECT = `${TLD}6`; // component_select over the Users section
const HOP = `${TLD}7`; // a second project-gated section, reached by a filter hop
const HOP_LABEL = `${TLD}8`;
const HOP_FILTER = `${TLD}9`; // component_filter — makes HOP project-gated
const TARGET_PORTAL = `${TLD}10`; // TARGET → HOP
const HOP_SELECT = `${TLD}11`; // component_select over TARGET, filtered THROUGH the hop
const PRESET_SELECT = `${TLD}12`; // component_select over the named presets (owner-bound)
const LANG = 'lg-eng';
/** The named presets' name component (the label of a preset option). */
const PRESET_NAME = 'dd624';
/** A project id no identity in this file holds (never resolved, only contained). */
const FOREIGN_PROJECT = 930099;
/** A second project only the `otherProjectUser` holds (never resolved either). */
const OTHER_PROJECT = 930098;
const IN_ID = 1;
const OUT_ID = 2;
/** The username of the minted user of another project (the label of a Users option). */
const OTHER_USERNAME = 'zzdlp_other_project_user';
/** A TARGET address no record ever held here — a stored pick whose target is gone. */
const GONE_ID = 99;
/** The HOP record both options are linked to — in the FOREIGN project. */
const HOP_LINKED = 1;
/** A HOP record nothing links to: a dd478 list naming it alone withholds HOP_LINKED. */
const HOP_UNLINKED = 2;

const projectLocator = (projectId: number, from = FILTER) => ({
	id: 1,
	type: 'dd151',
	section_tipo: 'dd153',
	section_id: projectId,
	from_component_tipo: from,
});
const optionLocator = (sectionId: number) => ({
	id: sectionId,
	type: 'dd151',
	section_tipo: TARGET,
	section_id: sectionId,
	from_component_tipo: SELECT,
});
const hopLocator = {
	id: 1,
	type: 'dd151',
	section_tipo: HOP,
	section_id: HOP_LINKED,
	from_component_tipo: TARGET_PORTAL,
};

const overSection = (section: string, labelTipo: string) => ({
	request_config: [
		{
			sqo: { section_tipo: [{ value: [section], source: 'section' }] },
			show: { ddo_map: [{ tipo: labelTipo, parent: 'self', section_tipo: 'self' }] },
		},
	],
});
const SELECT_PROPERTIES = { source: overSection(TARGET, LABEL) };
const USERS_PROPERTIES = { source: overSection('dd128', 'dd132') };
const PRESET_PROPERTIES = { source: overSection(SEARCH_PRESET_SECTION, PRESET_NAME) };
/** Options whose linked HOP record is named 'Reach' — a two-step, server-authored filter. */
const HOP_PROPERTIES = {
	source: overSection(TARGET, LABEL),
	filtered_by_search: {
		$and: [
			{
				q: 'Reach',
				path: [
					{ section_tipo: TARGET, component_tipo: TARGET_PORTAL, model: 'component_portal' },
					{ section_tipo: HOP, component_tipo: HOP_LABEL, model: 'component_input_text' },
				],
			},
		],
	},
};

const text = (value: string) => [{ id: 1, lang: 'lg-nolan', value }];

const SITUATION = situation({
	tld: TLD,
	name: 'datalist_projects_scope',
	nodes: [
		{ tipo: TARGET, parent: 'test1', model: 'section', term: { 'lg-eng': 'Gated options' } },
		{ tipo: LABEL, parent: TARGET, model: 'component_input_text', term: { 'lg-eng': 'Label' } },
		{ tipo: FILTER, parent: TARGET, model: 'component_filter', term: { 'lg-eng': 'Projects' } },
		{
			tipo: TARGET_PORTAL,
			parent: TARGET,
			model: 'component_portal',
			term: { 'lg-eng': 'Linked hop' },
			properties: { source: overSection(HOP, HOP_LABEL) },
		},
		{ tipo: HOP, parent: 'test1', model: 'section', term: { 'lg-eng': 'Gated hop' } },
		{ tipo: HOP_LABEL, parent: HOP, model: 'component_input_text', term: { 'lg-eng': 'Name' } },
		{ tipo: HOP_FILTER, parent: HOP, model: 'component_filter', term: { 'lg-eng': 'Projects' } },
		{ tipo: OWNER, parent: 'test1', model: 'section', term: { 'lg-eng': 'Owner' } },
		{
			tipo: SELECT,
			parent: OWNER,
			model: 'component_select',
			term: { 'lg-eng': 'Pick' },
			properties: SELECT_PROPERTIES,
		},
		{
			tipo: USERS_SELECT,
			parent: OWNER,
			model: 'component_select',
			term: { 'lg-eng': 'Pick a user' },
			properties: USERS_PROPERTIES,
		},
		{
			tipo: HOP_SELECT,
			parent: OWNER,
			model: 'component_select',
			term: { 'lg-eng': 'Pick through the hop' },
			properties: HOP_PROPERTIES,
		},
		{
			tipo: PRESET_SELECT,
			parent: OWNER,
			model: 'component_select',
			term: { 'lg-eng': 'Pick a preset' },
			properties: PRESET_PROPERTIES,
		},
	],
	records: [
		{
			section_tipo: HOP,
			section_id: HOP_LINKED,
			columns: {
				string: { [HOP_LABEL]: text('Reach') },
				relation: { [HOP_FILTER]: [projectLocator(FOREIGN_PROJECT, HOP_FILTER)] },
			},
		},
		{
			section_tipo: HOP,
			section_id: HOP_UNLINKED,
			columns: {
				string: { [HOP_LABEL]: text('Elsewhere') },
				relation: { [HOP_FILTER]: [projectLocator(FOREIGN_PROJECT, HOP_FILTER)] },
			},
		},
		{
			section_tipo: TARGET,
			section_id: IN_ID,
			columns: {
				string: { [LABEL]: text('In project') },
				relation: { [FILTER]: [projectLocator(ACL_PROJECT_ID)], [TARGET_PORTAL]: [hopLocator] },
			},
		},
		{
			section_tipo: TARGET,
			section_id: OUT_ID,
			columns: {
				string: { [LABEL]: text('Other project') },
				relation: { [FILTER]: [projectLocator(FOREIGN_PROJECT)], [TARGET_PORTAL]: [hopLocator] },
			},
		},
		{
			section_tipo: OWNER,
			section_id: 1,
			columns: { relation: { [SELECT]: [optionLocator(IN_ID), optionLocator(OUT_ID)] } },
		},
	],
});

const OWNER_RECORD: DatalistOwner = { section_tipo: OWNER, section_id: 1 };

/** Scratch dd128 users minted by this file (swept in afterAll). */
const scratchUsers: number[] = [];
/** A non-admin of ANOTHER project than the ACL fixture non-admin's. */
let otherProjectUserId = 0;
/** A user whose dd478 list names only IN_ID on TARGET and only HOP_UNLINKED on HOP. */
let allowListUserId = 0;
/** The private presets this file wrote: [owner user id, section_id]. */
const presets: { ownerId: number; sectionId: number }[] = [];
let presetTable = '';

const NON_ADMIN: Principal = {
	userId: ACL_NON_ADMIN_USER_ID,
	isGlobalAdmin: false,
	isDeveloper: false,
};
const ADMIN: Principal = { userId: ACL_ADMIN_USER_ID, isGlobalAdmin: true, isDeveloper: false };
const nonAdmin = (userId: number): Principal => ({
	userId,
	isGlobalAdmin: false,
	isDeveloper: false,
});
/** The dd478-bound user, as a non-admin and as a global admin (same list, RCY-163). */
const listed = () => nonAdmin(allowListUserId);
const listedAdmin = (): Principal => ({ ...listed(), isGlobalAdmin: true });

function as<T>(principal: Principal | undefined, fn: () => Promise<T>): Promise<T> {
	return runWithRequestContext(
		{
			...(principal === undefined ? {} : { principal }),
			session: null,
			requestId: 'datalist_projects_scope',
			clientIp: '',
		},
		fn,
	);
}

const ids = (list: readonly { section_id: number }[]) =>
	list.map((item) => item.section_id).sort((a, b) => a - b);
const scratchIds = (list: readonly DatalistItem[]) =>
	ids(list.filter((item) => item.value.section_tipo === TARGET));

async function mintUser(write: (userId: number) => Promise<void>): Promise<number> {
	const userId = await createSectionRecord('dd128', -1);
	scratchUsers.push(userId);
	await write(userId);
	return userId;
}

/** A PRIVATE named preset (owner set, no public flag) of `ownerId`. */
async function writePrivatePreset(ownerId: number, name: string): Promise<number> {
	const sectionId = await insertMatrixRecordWithCounter(presetTable, SEARCH_PRESET_SECTION, {
		string: { [PRESET_NAME]: text(name) },
		relation: {
			[PRESET_OWNER_COMPONENT]: [
				{
					id: 1,
					type: 'dd151',
					section_tipo: 'dd128',
					section_id: ownerId,
					from_component_tipo: PRESET_OWNER_COMPONENT,
				},
			],
		},
		data: {
			section_id: null,
			section_tipo: SEARCH_PRESET_SECTION,
			diffusion_info: null,
			created_by_user_id: ownerId,
		},
	});
	presets.push({ ownerId, sectionId });
	return sectionId;
}

const optionList = () => getDatalist(SELECT, SELECT_PROPERTIES, OWNER_RECORD, LANG);

/** The opaque label of a stored pick the reader may not see (labels key `restricted`). */
let RESTRICTED = '';

beforeAll(async () => {
	RESTRICTED = (await getLabels(currentApplicationLang())).restricted ?? '';
	expect(RESTRICTED).not.toBe(''); // FLOOR: the marker is a real catalog string
	await assertTestDatabase('datalist_projects_scope_native');
	await installAclIdentityFixture();
	await ensureSituation(SITUATION);
	otherProjectUserId = await mintUser(async (userId) => {
		await updateMatrixKeyData('matrix_users', 'dd128', userId, 'relation', 'dd170', [
			projectLocator(OTHER_PROJECT, 'dd170'),
		]);
		await updateMatrixKeyData(
			'matrix_users',
			'dd128',
			userId,
			'string',
			'dd132',
			text(OTHER_USERNAME),
		);
	});
	allowListUserId = await mintUser(async (userId) => {
		await updateMatrixKeyData('matrix_users', 'dd128', userId, 'relation', 'dd170', [
			projectLocator(ACL_PROJECT_ID, 'dd170'),
		]);
		await updateMatrixKeyData('matrix_users', 'dd128', userId, 'misc', 'dd478', [
			{ id: 1, tipo: TARGET, value: [IN_ID] },
			{ id: 2, tipo: HOP, value: [HOP_UNLINKED] },
		]);
	});
	presetTable = (await findRecordTable(SEARCH_PRESET_SECTION)) ?? '';
	expect(presetTable).not.toBe('');
	await writePrivatePreset(ACL_NON_ADMIN_USER_ID, 'zzdlp mine');
	await writePrivatePreset(otherProjectUserId, 'zzdlp theirs');
	clearUserProjectsCache();
	clearUserFilterRecordsCache();
	clearDatalistCache();
}, 60_000);

afterAll(async () => {
	for (const preset of presets) {
		await cleanScratchRecord(SEARCH_PRESET_SECTION, preset.sectionId, presetTable);
	}
	const left = (await sql.unsafe(
		`SELECT count(*)::int AS n FROM ${presetTable} WHERE section_tipo = $1 AND section_id = ANY($2::int[])`,
		[SEARCH_PRESET_SECTION, presets.map((preset) => preset.sectionId)],
	)) as { n: number }[];
	expect(left[0]?.n).toBe(0);
	for (const userId of scratchUsers) await cleanScratchRecord('dd128', userId, 'matrix_users');
	// The write door logs one 'NEW' activity row per minted user: the filter
	// must find exactly those (non-vacuous), and the sweep must leave none.
	expect(await countActivityRows('dd128', scratchUsers)).toBe(scratchUsers.length);
	await sweepActivityRows('dd128', scratchUsers);
	expect(await countActivityRows('dd128', scratchUsers)).toBe(0);
	expect(await dropSituation(SITUATION)).toBe(0);
	await removeAclIdentityFixture();
	clearUserProjectsCache();
	clearUserFilterRecordsCache();
	clearDatalistCache();
});

describe('precondition — the situation is what the gate says it is', () => {
	test('TARGET and HOP are project-gated by their own component_filter', async () => {
		expect(await getComponentFilterTipo(TARGET)).toBe(FILTER);
		expect(await getComponentFilterTipo(HOP)).toBe(HOP_FILTER);
	});
});

describe('projects do not narrow the option list; the dd478 list does', () => {
	test('a non-admin is offered the record of another project too', async () => {
		clearDatalistCache();
		expect(scratchIds(await as(NON_ADMIN, optionList))).toEqual([IN_ID, OUT_ID]);
		clearDatalistCache();
		expect(scratchIds(await as(nonAdmin(otherProjectUserId), optionList))).toEqual([IN_ID, OUT_ID]);
	});

	test('a dd478 list narrows the list — for a non-admin and for a global admin', async () => {
		clearDatalistCache();
		expect(scratchIds(await as(listed(), optionList))).toEqual([IN_ID]);
		expect(scratchIds(await as(listedAdmin(), optionList))).toEqual([IN_ID]);
	});

	test('CONTROL: no principal (internal) and a global admin enumerate both records', async () => {
		clearDatalistCache();
		expect(scratchIds(await as(undefined, optionList))).toEqual([IN_ID, OUT_ID]);
		expect(scratchIds(await as(ADMIN, optionList))).toEqual([IN_ID, OUT_ID]);
	});
});

describe('the cache never crosses dd478 scopes, and shares what is the same list', () => {
	test('unlisted first, then the dd478 user: each gets its own list', async () => {
		clearDatalistCache();
		expect(scratchIds(await as(NON_ADMIN, optionList))).toEqual([IN_ID, OUT_ID]);
		expect(scratchIds(await as(listed(), optionList))).toEqual([IN_ID]);
	});

	test('the dd478 user first, then unlisted: each gets its own list', async () => {
		clearDatalistCache();
		expect(scratchIds(await as(listed(), optionList))).toEqual([IN_ID]);
		expect(scratchIds(await as(NON_ADMIN, optionList))).toEqual([IN_ID, OUT_ID]);
	});

	test('a dd478-bound admin and a plain admin never share, in either order', async () => {
		clearDatalistCache();
		expect(scratchIds(await as(ADMIN, optionList))).toEqual([IN_ID, OUT_ID]);
		expect(scratchIds(await as(listedAdmin(), optionList))).toEqual([IN_ID]);
		clearDatalistCache();
		expect(scratchIds(await as(listedAdmin(), optionList))).toEqual([IN_ID]);
		expect(scratchIds(await as(ADMIN, optionList))).toEqual([IN_ID, OUT_ID]);
	});

	test('users of DIFFERENT projects, and an admin, share ONE cached list', async () => {
		clearDatalistCache();
		const first = await as(NON_ADMIN, optionList);
		expect(scratchIds(first)).toEqual([IN_ID, OUT_ID]);
		expect(await as(nonAdmin(otherProjectUserId), optionList)).toBe(first);
		expect(await as(ADMIN, optionList)).toBe(first);
	});
});

describe('every door on the option list follows the same rule', () => {
	const probe = () => probeDatalistSize(SELECT, SELECT_PROPERTIES, OWNER_RECORD, LANG, 100_000);

	test('the size probe counts what the principal is offered', async () => {
		clearDatalistCache();
		const unscoped = await as(undefined, probe);
		clearDatalistCache();
		expect(await as(NON_ADMIN, probe)).toBe(unscoped);
		clearDatalistCache();
		const narrowed = await as(listed(), probe);
		expect(unscoped - narrowed).toBe(1); // exactly OUT_ID leaves
		clearDatalistCache();
		expect(narrowed).toBe((await as(listed(), optionList)).length);
	});

	test('the edit door offers a non-admin the stored pick of another project as a real option', async () => {
		clearDatalistCache();
		const stored = [optionLocator(IN_ID), optionLocator(OUT_ID), optionLocator(GONE_ID)];
		const edit = (await as(NON_ADMIN, () =>
			getEditDatalist(SELECT, SELECT_PROPERTIES, OWNER_RECORD, LANG, stored),
		)) as DatalistItem[];
		expect(edit.filter((item) => item.restricted === true)).toEqual([]);
		expect(scratchIds(edit)).toEqual([IN_ID, OUT_ID]);
		expect(edit.find((item) => item.section_id === OUT_ID)?.label).toBe('Other project');
	});

	test('the edit door carries an opaque entry per stored pick the dd478 list withholds', async () => {
		const stored = [optionLocator(IN_ID), optionLocator(OUT_ID), optionLocator(GONE_ID)];
		for (const principal of [listed(), listedAdmin()]) {
			clearDatalistCache();
			const edit = (await as(principal, () =>
				getEditDatalist(SELECT, SELECT_PROPERTIES, OWNER_RECORD, LANG, stored),
			)) as DatalistItem[];
			expect(scratchIds(edit.filter((item) => item.restricted !== true))).toEqual([IN_ID]);
			// C6: the stored OUT_ID pick is withheld and its row EXISTS → one opaque
			// entry (value kept, label the marker, no hide data), so the widget keeps
			// the selection instead of silently dropping it on save.
			expect(edit.filter((item) => item.restricted === true)).toEqual([
				{
					value: { section_tipo: TARGET, section_id: OUT_ID },
					label: RESTRICTED,
					section_id: OUT_ID,
					hide: [],
					restricted: true,
				},
			]);
			// CONTROL: a stored locator whose target row is GONE gets nothing (PHP).
			expect(edit.some((item) => item.value.section_id === GONE_ID)).toBe(false);
		}
	});

	/** The temporal echo of one pick of OUT_ID, as `principal`. */
	async function temporalEcho(principal: Principal) {
		const rqo = {
			action: 'save',
			dd_api: 'dd_core_api',
			source: {
				model: 'component_select',
				tipo: SELECT,
				section_tipo: OWNER,
				section_id: 1,
				mode: 'edit',
				lang: LANG,
				is_temporal: true,
			},
			data: {
				changed_data: [{ action: 'insert', key: 0, value: optionLocator(OUT_ID) }],
				entries: [],
			},
		} as unknown as Rqo;
		const answer = await as(principal, () => resolveTemporalSave(rqo, principal));
		const items = ((answer.body as { data?: { data?: Record<string, unknown>[] } }).data?.data ??
			[]) as { tipo?: string; entries?: unknown[]; datalist?: DatalistItem[] }[];
		return items.find((item) => item.tipo === SELECT);
	}

	test('the TEMPORAL echo of a pick of another project carries the pick and the full list', async () => {
		clearDatalistCache();
		const echo = await temporalEcho(NON_ADMIN);
		expect(echo?.entries).toEqual([
			expect.objectContaining({ section_tipo: TARGET, section_id: OUT_ID }),
		]);
		const datalist = echo?.datalist ?? [];
		expect(datalist.filter((item) => item.restricted === true)).toEqual([]);
		expect(scratchIds(datalist)).toEqual([IN_ID, OUT_ID]);
	});

	test('a PICKED locator the dd478 list withholds is never completed (no existence oracle)', async () => {
		// The temporal door's locators are the CLIENT's (datalist.ts DatalistCompletion
		// 'picked', 2026-11-14): its list is the built one and nothing else —
		// completing it would answer "this row exists" for any address named.
		clearDatalistCache();
		const picked = (await as(listed(), () =>
			getEditDatalist(
				SELECT,
				SELECT_PROPERTIES,
				OWNER_RECORD,
				LANG,
				[optionLocator(OUT_ID)],
				'picked',
			),
		)) as DatalistItem[];
		expect(picked.filter((item) => item.restricted === true)).toEqual([]);
		expect(scratchIds(picked)).toEqual([IN_ID]);
		// …and the temporal door itself refuses the pick before any echo is built.
		await expect(temporalEcho(listed())).rejects.toMatchObject({
			code: 'relation.insert_refused',
		});
	});

	test('the list value shows the real label of a stored pick of another project', async () => {
		clearDatalistCache();
		const stored = [optionLocator(IN_ID), optionLocator(OUT_ID)];
		const listValue = () =>
			getRelationListValue(SELECT, SELECT_PROPERTIES, OWNER_RECORD, LANG, stored);
		expect(await as(NON_ADMIN, listValue)).toEqual(['In project', 'Other project']);
		clearDatalistCache();
		expect([...(await as(undefined, listValue))].sort()).toEqual(['In project', 'Other project']);
	});

	test('the list value marks a stored pick the dd478 list withholds as restricted, not blank', async () => {
		const stored = [optionLocator(IN_ID), optionLocator(OUT_ID)];
		for (const principal of [listed(), listedAdmin()]) {
			clearDatalistCache();
			const labels = await as(principal, () =>
				getRelationListValue(SELECT, SELECT_PROPERTIES, OWNER_RECORD, LANG, stored),
			);
			expect(labels).toEqual(['In project', RESTRICTED]);
		}
	});

	test('CONTROL: a stored locator to a deleted target is still blank in the list value', async () => {
		clearDatalistCache();
		const stored = [optionLocator(IN_ID), optionLocator(GONE_ID)];
		const labels = await as(NON_ADMIN, () =>
			getRelationListValue(SELECT, SELECT_PROPERTIES, OWNER_RECORD, LANG, stored),
		);
		expect(labels).toEqual(['In project']);
	});
});

describe('a filter of the option search is server config: its hops are not project-limited', () => {
	const hopList = () => getDatalist(HOP_SELECT, HOP_PROPERTIES, OWNER_RECORD, LANG);

	test('CONTROL: the filter narrows — unscoped, only the options linked to "Reach"', async () => {
		clearDatalistCache();
		expect(scratchIds(await as(undefined, hopList))).toEqual([IN_ID, OUT_ID]);
		const elsewhere = structuredClone(HOP_PROPERTIES);
		(elsewhere.filtered_by_search.$and[0] as { q: string }).q = 'Elsewhere';
		clearDatalistCache();
		expect(
			scratchIds(await as(undefined, () => getDatalist(HOP_SELECT, elsewhere, OWNER_RECORD, LANG))),
		).toEqual([]);
	});

	test('a non-admin is offered the options reached through a hop record of another project', async () => {
		clearDatalistCache();
		expect(scratchIds(await as(NON_ADMIN, hopList))).toEqual([IN_ID, OUT_ID]);
	});

	test('a hop record the dd478 list withholds still hides what is reached through it', async () => {
		clearDatalistCache();
		expect(scratchIds(await as(listed(), hopList))).toEqual([]);
	});

	test('a stored pick the filter leaves out shows its real label, not the marker', async () => {
		const elsewhere = structuredClone(HOP_PROPERTIES);
		(elsewhere.filtered_by_search.$and[0] as { q: string }).q = 'Elsewhere';
		clearDatalistCache();
		const stored = [optionLocator(IN_ID)];
		const labels = await as(NON_ADMIN, () =>
			getRelationListValue(HOP_SELECT, elsewhere, OWNER_RECORD, LANG, stored),
		);
		expect(labels).toEqual(['In project']);
		const edit = (await as(NON_ADMIN, () =>
			getEditDatalist(HOP_SELECT, elsewhere, OWNER_RECORD, LANG, stored),
		)) as DatalistItem[];
		expect(edit).toEqual([
			{
				value: { section_tipo: TARGET, section_id: IN_ID },
				label: 'In project',
				section_id: IN_ID,
				hide: [],
			},
		]);
	});
});

describe('the `projects` reach — the list that leaves for an external AI', () => {
	const egressList = () =>
		getDatalist(SELECT, SELECT_PROPERTIES, OWNER_RECORD, LANG, undefined, 'projects');

	test('a non-admin gets the records of their own projects only', async () => {
		clearDatalistCache();
		expect(scratchIds(await as(NON_ADMIN, egressList))).toEqual([IN_ID]);
		clearDatalistCache();
		expect(scratchIds(await as(nonAdmin(otherProjectUserId), egressList))).toEqual([]);
	});

	test('the size probe at that reach counts the project-limited list', async () => {
		clearDatalistCache();
		const size = await as(NON_ADMIN, () =>
			probeDatalistSize(SELECT, SELECT_PROPERTIES, OWNER_RECORD, LANG, 100_000, 'projects'),
		);
		expect(size).toBe((await as(NON_ADMIN, egressList)).length);
		expect((await as(NON_ADMIN, optionList)).length - size).toBe(1);
	});

	test('it never shares a cache entry with the link list, in either order', async () => {
		clearDatalistCache();
		expect(scratchIds(await as(NON_ADMIN, optionList))).toEqual([IN_ID, OUT_ID]);
		expect(scratchIds(await as(NON_ADMIN, egressList))).toEqual([IN_ID]);
		clearDatalistCache();
		expect(scratchIds(await as(NON_ADMIN, egressList))).toEqual([IN_ID]);
		expect(scratchIds(await as(NON_ADMIN, optionList))).toEqual([IN_ID, OUT_ID]);
	});

	test('CONTROL: an admin and an internal caller are unscoped at either reach', async () => {
		clearDatalistCache();
		expect(scratchIds(await as(ADMIN, egressList))).toEqual([IN_ID, OUT_ID]);
		expect(scratchIds(await as(undefined, egressList))).toEqual([IN_ID, OUT_ID]);
	});
});

describe('the Users section keeps its own rule (root record -1)', () => {
	const userList = () =>
		getDatalist(USERS_SELECT, USERS_PROPERTIES, { section_tipo: OWNER, section_id: 1 }, LANG);

	test('CONTROL: an unscoped caller and a global admin still enumerate the root user', async () => {
		clearDatalistCache();
		expect((await as(undefined, userList)).some((item) => item.section_id === -1)).toBe(true);
		clearDatalistCache();
		expect((await as(ADMIN, userList)).some((item) => item.section_id === -1)).toBe(true);
	});

	test('a non-admin gets the users-section rule: no root, no user of another project, themselves included', async () => {
		clearDatalistCache();
		const list = await as(NON_ADMIN, userList);
		expect(list.some((item) => item.section_id === -1)).toBe(false);
		expect(list.some((item) => item.section_id === otherProjectUserId)).toBe(false);
		expect(list.some((item) => item.section_id === ACL_NON_ADMIN_USER_ID)).toBe(true);
	});

	test('a STORED user the rule does not offer still shows its name, the root user included', async () => {
		// The rule is about who may be SEARCHED and PICKED; a link the reader holds
		// resolves what is stored in it (record_scope.ts linkTargetVisible).
		const userLocator = (sectionId: number) => ({
			id: 1,
			type: 'dd151',
			section_tipo: 'dd128',
			section_id: sectionId,
			from_component_tipo: USERS_SELECT,
		});
		const owner = { section_tipo: OWNER, section_id: 1 };
		const listValue = (sectionId: number) =>
			as(NON_ADMIN, () =>
				getRelationListValue(USERS_SELECT, USERS_PROPERTIES, owner, LANG, [userLocator(sectionId)]),
			);
		clearDatalistCache();
		expect(await listValue(otherProjectUserId)).toEqual([OTHER_USERNAME]);
		expect(await listValue(-1)).toEqual(['root']);
	});

	test('the cache keeps an admin and a non-admin apart, in either order', async () => {
		const sees = (list: readonly DatalistItem[]) =>
			list.some((item) => item.section_id === otherProjectUserId);
		clearDatalistCache();
		expect(sees(await as(ADMIN, userList))).toBe(true);
		expect(sees(await as(NON_ADMIN, userList))).toBe(false);
		clearDatalistCache();
		expect(sees(await as(NON_ADMIN, userList))).toBe(false);
		expect(sees(await as(ADMIN, userList))).toBe(true);
	});
});

describe("a private preset stays its owner's", () => {
	const presetList = () =>
		getDatalist(PRESET_SELECT, PRESET_PROPERTIES, { section_tipo: OWNER, section_id: 1 }, LANG);
	const ours = (list: readonly DatalistItem[]) =>
		list
			.filter((item) => presets.some((preset) => preset.sectionId === item.section_id))
			.map((item) => item.label)
			.sort();

	test("each user is offered their own private preset, never the other user's", async () => {
		clearDatalistCache();
		expect(ours(await as(NON_ADMIN, presetList))).toEqual(['zzdlp mine']);
		expect(ours(await as(nonAdmin(otherProjectUserId), presetList))).toEqual(['zzdlp theirs']);
		clearDatalistCache();
		expect(ours(await as(nonAdmin(otherProjectUserId), presetList))).toEqual(['zzdlp theirs']);
		expect(ours(await as(NON_ADMIN, presetList))).toEqual(['zzdlp mine']);
	});
});

describe('filter_by_list context carries the caller level (WC #4)', () => {
	const descriptors = [{ section_tipo: OWNER, component_tipo: SELECT }];
	const expand = () => expandFilterByList(descriptors, LANG);
	const contextOf = (expanded: Awaited<ReturnType<typeof expand>>) => {
		expect(expanded).toHaveLength(1);
		return expanded[0]?.context as { permissions?: unknown; tipo?: unknown };
	};

	test('a non-admin is served THEIR level on the field, not 3, and every target as a filter value', async () => {
		clearDatalistCache();
		const level = await getPermissions(NON_ADMIN, OWNER, SELECT);
		// Non-degenerate: the fixture's reader profile grants nothing on zzdlp.
		expect(level).toBeLessThan(3);
		const expanded = await as(NON_ADMIN, expand);
		const context = contextOf(expanded);
		expect(context.tipo).toBe(SELECT);
		expect(context.permissions).toBe(level);
		// …and the field's datalist is the link list: any target is a filter value.
		expect(scratchIds(expanded[0]?.datalist as DatalistItem[])).toEqual([IN_ID, OUT_ID]);
	});

	test('the dd478 list narrows the filter values too', async () => {
		clearDatalistCache();
		const expanded = await as(listed(), expand);
		expect(scratchIds(expanded[0]?.datalist as DatalistItem[])).toEqual([IN_ID]);
	});

	test('CONTROL: no principal (internal build) keeps the full level and the full list', async () => {
		clearDatalistCache();
		const expanded = await as(undefined, expand);
		expect(contextOf(expanded).permissions).toBe(3);
		expect(scratchIds(expanded[0]?.datalist as DatalistItem[])).toEqual([IN_ID, OUT_ID]);
	});
});
