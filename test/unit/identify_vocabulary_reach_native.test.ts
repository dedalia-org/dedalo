/**
 * THE VOCABULARY SENT TO AN EXTERNAL MODEL STAYS PROJECT-LIMITED
 * (src/ai/identify/vision.ts defaultVocabularyResolver, datalist.ts DatalistReach
 * `projects`).
 *
 * WHY THIS GATE EXISTS. The owner ruling of 2026-12-30
 * (WC-2026-12-30-link-targets-not-project-scoped) lets whoever reads a link see and
 * pick EVERY target, whatever its project — and says the external-AI egress limits
 * stay exactly as they were. The identify vision prompt reads a criterion's
 * vocabulary from the same option-list door the edit form uses, and its labels leave
 * the installation. So that one caller asks the door for the `projects` reach: the
 * list a non-admin got before the ruling. Without it, the label of a record of
 * another project would reach the model.
 *
 * OUTCOMES pinned:
 *  1. a non-admin's vocabulary holds the labels of their own projects only, while
 *     the SAME component's option list (the link reach) offers them both records —
 *     the control that the situation would leak;
 *  2. warm cache, either order: the link list never answers for the vocabulary;
 *  3. the size probe that guards the cap counts the project-limited list;
 *  4. CONTROL: a global admin's vocabulary holds both.
 *
 * MUTANT (red): VOCABULARY_REACH = 'link' in vision.ts → 1, 2 and 3.
 *
 * SITUATION: `zzivr` scratch sections (→ matrix_test): TARGET carries a
 * component_filter, OWNER a component_select over it; the ACL fixture's non-admin
 * holds project 930021 only.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { defaultVocabularyResolver } from '../../src/ai/identify/vision.ts';
import {
	clearDatalistCache,
	type DatalistItem,
	getDatalist,
} from '../../src/core/relations/datalist.ts';
import { clearUserFilterRecordsCache } from '../../src/core/security/filter_records.ts';
import { clearUserProjectsCache, type Principal } from '../../src/core/security/permissions.ts';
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

const TLD = 'zzivr';
const TARGET = `${TLD}1`; // the project-gated vocabulary section
const LABEL = `${TLD}2`;
const FILTER = `${TLD}3`; // component_filter — makes TARGET project-gated
const OWNER = `${TLD}4`;
const SELECT = `${TLD}5`; // component_select over TARGET: the criterion's leaf
const LANG = 'lg-eng';
/** A project id no identity in this file holds (never resolved, only contained). */
const FOREIGN_PROJECT = 930099;

const SELECT_PROPERTIES = {
	source: {
		request_config: [
			{
				sqo: { section_tipo: [{ value: [TARGET], source: 'section' }] },
				show: { ddo_map: [{ tipo: LABEL, parent: 'self', section_tipo: 'self' }] },
			},
		],
	},
};
const option = (sectionId: number, label: string, projectId: number) => ({
	section_tipo: TARGET,
	section_id: sectionId,
	columns: {
		string: { [LABEL]: [{ id: 1, lang: 'lg-nolan', value: label }] },
		relation: {
			[FILTER]: [
				{
					id: 1,
					type: 'dd151',
					section_tipo: 'dd153',
					section_id: projectId,
					from_component_tipo: FILTER,
				},
			],
		},
	},
});

const SITUATION = situation({
	tld: TLD,
	name: 'identify_vocabulary_reach',
	nodes: [
		{ tipo: TARGET, parent: 'test1', model: 'section', term: { 'lg-eng': 'Gated vocabulary' } },
		{ tipo: LABEL, parent: TARGET, model: 'component_input_text', term: { 'lg-eng': 'Label' } },
		{ tipo: FILTER, parent: TARGET, model: 'component_filter', term: { 'lg-eng': 'Projects' } },
		{ tipo: OWNER, parent: 'test1', model: 'section', term: { 'lg-eng': 'Owner' } },
		{
			tipo: SELECT,
			parent: OWNER,
			model: 'component_select',
			term: { 'lg-eng': 'Pick' },
			properties: SELECT_PROPERTIES,
		},
	],
	records: [option(1, 'In project', ACL_PROJECT_ID), option(2, 'Other project', FOREIGN_PROJECT)],
});

const NON_ADMIN: Principal = {
	userId: ACL_NON_ADMIN_USER_ID,
	isGlobalAdmin: false,
	isDeveloper: false,
};
const ADMIN: Principal = { userId: ACL_ADMIN_USER_ID, isGlobalAdmin: true, isDeveloper: false };

function as<T>(principal: Principal, work: () => Promise<T>): Promise<T> {
	return runWithRequestContext(
		{ principal, session: null, requestId: 'identify_vocabulary_reach', clientIp: '' },
		work,
	);
}

const CRITERION = {
	id: 'zzivr_same_pick',
	mode: 'same_locator',
	path: [{ section_tipo: OWNER, component_tipo: SELECT }],
};

/** The vocabulary the vision prompt would carry for `principal`, capped at `limit`. */
const vocabulary = (principal: Principal, limit = 1000) =>
	as(principal, () =>
		defaultVocabularyResolver({
			criterion: CRITERION as never,
			profile: {} as never,
			lang: LANG,
			limit,
		}),
	);
const labelsOf = (answer: Awaited<ReturnType<typeof vocabulary>>): string[] | 'too large' =>
	Array.isArray(answer) ? answer.map((entry) => entry.label).sort() : 'too large';

/** The same component's option list as the edit form builds it (the link reach). */
const optionLabels = async (principal: Principal): Promise<string[]> => {
	const list = (await as(principal, () =>
		getDatalist(SELECT, SELECT_PROPERTIES, { section_tipo: OWNER, section_id: null }, LANG),
	)) as DatalistItem[];
	return list.map((item) => item.label).sort();
};

beforeAll(async () => {
	await assertTestDatabase('identify_vocabulary_reach_native');
	await installAclIdentityFixture();
	await ensureSituation(SITUATION);
	clearUserProjectsCache();
	clearUserFilterRecordsCache();
	clearDatalistCache();
}, 60_000);

afterAll(async () => {
	expect(await dropSituation(SITUATION)).toBe(0);
	await removeAclIdentityFixture();
	clearUserProjectsCache();
	clearUserFilterRecordsCache();
	clearDatalistCache();
});

describe('the vocabulary of an external model keeps the caller’s projects', () => {
	test('a non-admin’s vocabulary holds their own projects’ labels; the option list offers both', async () => {
		clearDatalistCache();
		expect(labelsOf(await vocabulary(NON_ADMIN))).toEqual(['In project']);
		// CONTROL: the very same component offers this reader both records in the
		// edit form — so only the reach keeps 'Other project' from leaving.
		clearDatalistCache();
		expect(await optionLabels(NON_ADMIN)).toEqual(['In project', 'Other project']);
	});

	test('a warm link list never answers for the vocabulary, in either order', async () => {
		clearDatalistCache();
		expect(await optionLabels(NON_ADMIN)).toEqual(['In project', 'Other project']);
		expect(labelsOf(await vocabulary(NON_ADMIN))).toEqual(['In project']);
		clearDatalistCache();
		expect(labelsOf(await vocabulary(NON_ADMIN))).toEqual(['In project']);
		expect(await optionLabels(NON_ADMIN)).toEqual(['In project', 'Other project']);
	});

	test('the cap is judged on the project-limited list', async () => {
		// `limit` is the cap plus one: two records reach it, one does not.
		clearDatalistCache();
		expect(labelsOf(await vocabulary(ADMIN, 2))).toBe('too large');
		clearDatalistCache();
		expect(labelsOf(await vocabulary(NON_ADMIN, 2))).toEqual(['In project']);
	});

	test('CONTROL: a global admin’s vocabulary holds both labels', async () => {
		clearDatalistCache();
		expect(labelsOf(await vocabulary(ADMIN))).toEqual(['In project', 'Other project']);
	});
});
