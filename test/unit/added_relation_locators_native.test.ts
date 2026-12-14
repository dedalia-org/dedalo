/**
 * THE ADDED-RELATION-LOCATORS RULE (security/added_relation_locators.ts) — the
 * ONE statement of what a write may ADD to a relation bag: a project the actor
 * is a member of (WC-2026-10-22-filter-project-pick-membership), a preset
 * owner that names the writer (WC-2026-12-06-preset-owner-locator, dd655 AND —
 * E3 — dd623). Shared by the relation insert door (relations/save.ts) and every
 * door that persists a relation bag without it (the C4 Time Machine restores,
 * RCY-073), so the rule is judged by what it ANSWERS, independent of any door.
 *
 * Legs: net-new vs kept (only net-new is judged, by the locator equality law);
 * the judge (threaded principal → attributed user → none = refused,
 * fail-closed); each constraint's admit/refuse pair; the throwing form's error
 * shape. The door-level twins stay in filter_project_pick_native and
 * preset_owner_locator_native, which now reach the same function.
 *
 * Mutants (each red): addedRelationLocators judges kept locators; no identity
 * answers "allowed"; the preset constraint limited to dd655; kept ignores the
 * holder component (C2 review); a non-project locator admitted on a projects bag.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import {
	addedRelationLocators,
	assertAddedRelationLocatorsAllowed,
	refuseAddedRelationLocator,
} from '../../src/core/security/added_relation_locators.ts';
import {
	PRESET_OWNER_COMPONENT,
	type Principal,
	SEARCH_PRESET_SECTION,
	TEMP_PRESET_SECTION,
} from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { exportFrontierIdentity } from '../helpers/export_frontier_identity.ts';

const identity = exportFrontierIdentity('added_relation_locators', 938900);

/** test3's component_filter — the projects-filter family on a record. */
const FILTER = 'test101';
const FILTER_HOST = 'test3';
const PROJECTS = 'dd153';
const USERS = 'dd128';

const project = (id: number | string) => ({
	type: 'dd675',
	section_tipo: PROJECTS,
	section_id: id,
	from_component_tipo: FILTER,
});
const owner = (userId: number) => ({
	type: 'dd151',
	section_tipo: USERS,
	section_id: userId,
	from_component_tipo: PRESET_OWNER_COMPONENT,
});

// The actor is ALWAYS passed explicitly: a default parameter would turn an
// intended `undefined` (no identity) back into the scoped user.
const filterHost = (actor: Principal | undefined) => ({
	componentTipo: FILTER,
	hostSectionTipo: FILTER_HOST,
	actor,
});
const presetHost = (sectionTipo: string, actor: Principal | undefined) => ({
	componentTipo: PRESET_OWNER_COMPONENT,
	hostSectionTipo: sectionTipo,
	actor,
});

beforeAll(async () => {
	await assertTestDatabase('added_relation_locators_native');
	await identity.install([], []);
});

afterAll(async () => {
	await identity.remove(true);
});

describe('net-new only: a KEPT locator is never judged', () => {
	test('the locator equality law decides kept (section_id loose-numeric)', () => {
		const before = [project(identity.otherProject)];
		expect(addedRelationLocators(before, [project(String(identity.otherProject))])).toEqual([]);
		expect(
			addedRelationLocators(before, [project(identity.otherProject), project(identity.myProject)]),
		).toEqual([project(identity.myProject)]);
		// floor for the empty verdicts in this file: a net-new locator IS reported
		expect(addedRelationLocators([], [project(identity.myProject)])).toHaveLength(1);
		// Non-locator items are never "added locators".
		expect(addedRelationLocators([], [null, 'x', [1]] as unknown[])).toEqual([]);
	});

	test('kept is per HOLDER: the same project held by ANOTHER component is net-new here (C2 review)', () => {
		const heldElsewhere = { ...project(identity.otherProject), from_component_tipo: 'test999' };
		expect(addedRelationLocators([heldElsewhere], [project(identity.otherProject)])).toEqual([
			project(identity.otherProject),
		]);
		// the same holder keeps it
		expect(
			addedRelationLocators([project(identity.otherProject)], [project(identity.otherProject)]),
		).toEqual([]);
	});

	test("a colleague's project already on the bag survives the actor's write", async () => {
		await expect(
			assertAddedRelationLocatorsAllowed({
				...filterHost(identity.scoped),
				before: [project(identity.otherProject)],
				after: [project(identity.otherProject), project(identity.myProject)],
				door: 'test',
				hostSectionId: 1,
			}),
		).resolves.toBeUndefined();
	});
});

describe('project_not_member', () => {
	test('a member project is admitted, a foreign one refused; a global admin may add any', async () => {
		expect(
			await refuseAddedRelationLocator(project(identity.myProject), filterHost(identity.scoped)),
		).toBeNull();
		expect(
			(
				await refuseAddedRelationLocator(
					project(identity.otherProject),
					filterHost(identity.scoped),
				)
			)?.code,
		).toBe('project_not_member');
		expect(
			await refuseAddedRelationLocator(project(identity.otherProject), filterHost(identity.admin)),
		).toBeNull();
	});

	test('a locator naming any section but the projects section is refused on a projects bag — admin too', async () => {
		const notAProject = { ...project(identity.myProject), section_tipo: 'test3' };
		for (const actor of [identity.scoped, identity.admin]) {
			expect((await refuseAddedRelationLocator(notAProject, filterHost(actor)))?.code).toBe(
				'project_not_member',
			);
		}
	});

	test('the judge: no principal → the attributed user; no identity at all → refused (fail-closed)', async () => {
		const attributed = { ...filterHost(undefined), attributedUserId: identity.scoped.userId };
		expect(await refuseAddedRelationLocator(project(identity.myProject), attributed)).toBeNull();
		expect(
			(await refuseAddedRelationLocator(project(identity.otherProject), attributed))?.code,
		).toBe('project_not_member');
		expect(
			(await refuseAddedRelationLocator(project(identity.myProject), filterHost(undefined)))?.code,
		).toBe('project_not_member');
		// The superuser attribution is a global admin.
		expect(
			await refuseAddedRelationLocator(project(identity.otherProject), {
				...filterHost(undefined),
				attributedUserId: -1,
			}),
		).toBeNull();
	});

	test('a non-filter relation component is outside the constraint', async () => {
		expect(
			await refuseAddedRelationLocator(project(identity.otherProject), {
				componentTipo: 'test80',
				hostSectionTipo: FILTER_HOST,
				actor: identity.scoped,
			}),
		).toBeNull();
	});
});

describe('preset_not_owner — dd655 AND dd623 (E3)', () => {
	for (const sectionTipo of [TEMP_PRESET_SECTION, SEARCH_PRESET_SECTION]) {
		test(`${sectionTipo}: the owner names the writer; another user is refused; an admin may name any`, async () => {
			const self = identity.scoped.userId;
			const other = identity.admin.userId;
			expect(
				await refuseAddedRelationLocator(owner(self), presetHost(sectionTipo, identity.scoped)),
			).toBeNull();
			expect(
				(await refuseAddedRelationLocator(owner(other), presetHost(sectionTipo, identity.scoped)))
					?.code,
			).toBe('preset_not_owner');
			expect(
				await refuseAddedRelationLocator(owner(self), presetHost(sectionTipo, identity.admin)),
			).toBeNull();
			expect(
				(await refuseAddedRelationLocator(owner(self), presetHost(sectionTipo, undefined)))?.code,
			).toBe('preset_not_owner');
		});
	}

	test('dd654 on a section that is not a preset section is outside the constraint', async () => {
		expect(
			await refuseAddedRelationLocator(
				owner(identity.admin.userId),
				presetHost('test3', identity.scoped),
			),
		).toBeNull();
	});
});

describe('the throwing form (a door replacing a whole bag)', () => {
	test('refuses with relation.insert_refused, details.constraint = the refusal code', async () => {
		let caught: unknown;
		try {
			await assertAddedRelationLocatorsAllowed({
				...filterHost(identity.scoped),
				before: [],
				after: [project(identity.myProject), project(identity.otherProject)],
				door: 'tm_restore',
				hostSectionId: 7,
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(DedaloError);
		const error = caught as DedaloError;
		expect(error.code).toBe('relation.insert_refused');
		expect(error.details).toEqual({ constraint: 'project_not_member', section_tipo: PROJECTS });
	});
});
