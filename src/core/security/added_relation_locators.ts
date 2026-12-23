/**
 * THE ADDED-RELATION-LOCATORS RULE — what a write may ADD to a relation bag
 * beyond the caller grant, stated ONCE for every door that writes relation
 * locators (RCY-073 class: a door that persists a relation value without the
 * insert door's net-new constraints).
 *
 * Two constraints, both about AUTHORITY the added locator carries:
 *
 *   project_not_member — a NET-NEW dd153 assignment on the projects-filter
 *     family (component_filter on a record, component_filter_master dd170 on a
 *     user) must name a project the ACTOR is a member of (owner decision
 *     2026-10-21, D2, WC-2026-10-22-filter-project-pick-membership). A project
 *     locator IS the projects ACL: adding one hands the record to that
 *     project's members, or, on dd170, grants a user the project.
 *   preset_not_owner — the dd654 OWNER locator of a saved search preset (dd655
 *     editing preset and dd623 named preset — E3, owner ruling 2026-12-11)
 *     names its WRITER only (RCX-120, WC-2026-12-06-preset-owner-locator); a
 *     global admin may set any (the admin manages presets).
 *
 * KEPT LOCATORS ARE NEVER JUDGED. A locator the bag already held is being
 * written back, not introduced (the insert door's gate 0): a colleague's project
 * on a shared record survives every save this actor makes. Refusing to ADD is a
 * refusal; dropping a stored assignment would be data loss. REMOVAL is not this
 * rule's question.
 *
 * THE ACTOR: the principal the caller threads, else the user the write is
 * ATTRIBUTED to (a credless in-repo door attributed to a non-admin is judged as
 * that non-admin; one attributed to the superuser is a global admin). No
 * identity at all REFUSES, fail-closed — a write-authorization rule that
 * answers "allowed" because it could not see who was asking is not a rule.
 *
 * CALLERS: the relation insert door (relations/save.ts refuseByPickerConstraint,
 * gates 2b + 2c — per locator, inside its batch), and every door that persists
 * a relation value WITHOUT that door — the Time Machine restores (C4,
 * RCY-073) call {@link assertAddedRelationLocatorsAllowed} with the live bag as
 * `before` and the restored bag as `after`; the record DUPLICATION (owner
 * ruling 2026-12-13 "same rule") with an empty `before` (a birth: every copied
 * locator is added), for the host and every frame target it re-mints — both
 * through relations/restored_relation_rule.ts.
 *
 * Gate: test/unit/added_relation_locators_native.test.ts.
 */

import { config } from '../../config/config.ts';
import { getComponentModel } from '../components/registry.ts';
import { isJsonObject } from '../concepts/guards.ts';
import { compareLocators, locatorAddressKey } from '../concepts/locator.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { getModelByTipo } from '../ontology/resolver.ts';
import {
	isPresetSection,
	PRESET_OWNER_COMPONENT,
	type Principal,
	resolvePrincipal,
} from './permissions.ts';

/** Why an added locator is refused (the insert door's RelationInsertRefusalCode subset). */
export type AddedLocatorRefusalCode = 'project_not_member' | 'preset_not_owner';

/** One refusal: the code beside its human (LOG) reason. */
export interface AddedLocatorRefusal {
	readonly code: AddedLocatorRefusalCode;
	readonly reason: string;
}

/** The host a locator is added to, and who adds it. */
export interface AddedLocatorHost {
	/** The relation component written. */
	readonly componentTipo: string;
	/** The section of the record written (the virtual as addressed). */
	readonly hostSectionTipo: string;
	/** The component's model; resolved from `componentTipo` when absent. */
	readonly model?: string;
	/** The principal the caller threads (the primary judge). */
	readonly actor: Principal | undefined;
	/** The user the write is attributed to — the judge when no principal is threaded. */
	readonly attributedUserId?: number;
}

/**
 * Who the rule judges: the threaded principal, else the user the write is
 * ATTRIBUTED to. Undefined only when no identity exists at all.
 */
async function resolveJudge(host: AddedLocatorHost): Promise<Principal | undefined> {
	if (host.actor !== undefined) return host.actor;
	if (host.attributedUserId === undefined) return undefined;
	return await resolvePrincipal(host.attributedUserId);
}

/** The projects-filter family (`resolveData: 'filter'`), by the host's model. */
async function isProjectsFilter(host: AddedLocatorHost): Promise<boolean> {
	const model = host.model ?? (await getModelByTipo(host.componentTipo)) ?? '';
	return getComponentModel(model)?.resolveData === 'filter';
}

/** The projects section — the only target a projects-filter bag holds. */
const PROJECTS_SECTION_TIPO = 'dd153';

/**
 * project_not_member — see the module header. The family's targets are pinned
 * to the projects section by its implicit request_config, and a locator that
 * names ANY other section is refused here too (a restore or import carries no
 * request_config of its own: the rule does not lean on the insert door's gate
 * 1 to keep the bag a projects bag).
 */
async function refuseProjectOutsideMembership(
	value: Record<string, unknown>,
	host: AddedLocatorHost,
): Promise<AddedLocatorRefusal | null> {
	if (!(await isProjectsFilter(host))) return null;
	const project = `${String(value.section_tipo)}/${String(value.section_id)}`;
	if (value.section_tipo !== PROJECTS_SECTION_TIPO) {
		return { code: 'project_not_member', reason: `${project} is not a project` };
	}
	const judge = await resolveJudge(host);
	if (judge === undefined) {
		return {
			code: 'project_not_member',
			reason: `no principal to judge membership of project ${project} (write refused fail-closed)`,
		};
	}
	// Dynamic: the projects module reaches the resolve layer (no static cycle into security/).
	const { resolveProjectsScope } = await import('../relations/filter_projects.ts');
	const scope = await resolveProjectsScope(judge);
	if (scope.kind === 'all') return null;
	if (scope.ids.includes(Number(value.section_id))) return null;
	// Names only the project the actor itself sent — nothing is disclosed.
	return { code: 'project_not_member', reason: `the actor is not a member of project ${project}` };
}

/** The dd654 owner key of a preset (dd623 or any section whose real section is dd623). */
async function isPresetOwnerKey(host: AddedLocatorHost): Promise<boolean> {
	return (
		host.componentTipo === PRESET_OWNER_COMPONENT && (await isPresetSection(host.hostSectionTipo))
	);
}

/**
 * Can the rule refuse ANY locator added to this host's bag? A door that must
 * read the live bag to diff it (a restore, under the row lock) asks this first,
 * so a bag no constraint scopes costs no read. Derived from the same predicates
 * the refusals ask — never a second list.
 */
export async function addedLocatorRuleApplies(host: AddedLocatorHost): Promise<boolean> {
	return (await isPresetOwnerKey(host)) || (await isProjectsFilter(host));
}

/** Is `value` the dd128 (users) locator of `userId`? */
function namesUser(value: Record<string, unknown>, userId: number): boolean {
	return compareLocators(
		value as never,
		{ section_tipo: config.usersSectionTipo, section_id: userId } as never,
		['section_tipo', 'section_id'],
	);
}

/**
 * preset_not_owner — see the module header. A dd654 pointing at ANOTHER user
 * planted a row in that user's scope (search/sql_assembler.ts
 * buildPresetOwnerFilter): their client took it as their own preset, and its
 * creator read it back through created_by.
 */
async function refusePresetOwnerOfAnother(
	value: Record<string, unknown>,
	host: AddedLocatorHost,
): Promise<AddedLocatorRefusal | null> {
	if (!(await isPresetOwnerKey(host))) return null;
	const judge = await resolveJudge(host);
	if (judge?.isGlobalAdmin === true) return null;
	if (judge !== undefined && namesUser(value, judge.userId)) return null;
	return { code: 'preset_not_owner', reason: 'a search preset owner names its writer only' };
}

/**
 * THE RULE for ONE locator the caller KNOWS is net-new (the insert door has
 * already short-circuited a re-persist). Null = admitted.
 */
export async function refuseAddedRelationLocator(
	value: Record<string, unknown>,
	host: AddedLocatorHost,
): Promise<AddedLocatorRefusal | null> {
	return (
		(await refuseProjectOutsideMembership(value, host)) ??
		(await refusePresetOwnerOfAnother(value, host))
	);
}

/** A locator-shaped item (an object naming a section). */
/**
 * The locators of `after` that `before` does not hold — by the locator equality
 * law (concepts/locator.ts compareLocators: section_id loose-numeric, tipo
 * strict), the insert door's re-persist comparison, AND the component that
 * holds it: a `before` wider than one component (a whole record's relation
 * column) never "keeps" a locator another component held — the same dd153/X in
 * some other bag is no membership this one had (C2 review).
 */
export function addedRelationLocators(
	before: readonly unknown[],
	after: readonly unknown[],
): Record<string, unknown>[] {
	// LINEAR: the holders of each stored address, one lookup per new locator.
	const holders = new Map<string, Set<unknown>>();
	for (const stored of before.filter(isJsonObject)) {
		const key = locatorAddressKey(stored);
		if (key === null) continue;
		holders.set(key, (holders.get(key) ?? new Set()).add(stored.from_component_tipo));
	}
	return after
		.filter(isJsonObject)
		.filter((value) => !heldBySameComponent(value, holders.get(locatorAddressKey(value) ?? '')));
}

/** Is the address held by the same component? (a side with no holder named compares by address) */
function heldBySameComponent(
	value: Record<string, unknown>,
	holders: ReadonlySet<unknown> | undefined,
): boolean {
	if (holders === undefined) return false;
	const holder = value.from_component_tipo;
	return holder === undefined || holders.has(undefined) || holders.has(holder);
}

/**
 * THE THROWING FORM for a door that replaces a whole bag (a restore): every
 * locator `after` adds over `before` is judged; the first refusal throws
 * `relation.insert_refused` (the insert door's code, `details.constraint` the
 * refusal code) — before anything is written.
 */
export async function assertAddedRelationLocatorsAllowed(
	input: AddedLocatorHost & {
		readonly before: readonly unknown[];
		readonly after: readonly unknown[];
		/** The door asking (log coordinates only). */
		readonly door: string;
		readonly hostSectionId: number;
	},
): Promise<void> {
	for (const value of addedRelationLocators(input.before, input.after)) {
		const refusal = await refuseAddedRelationLocator(value, input);
		if (refusal === null) continue;
		throw new DedaloError('relation.insert_refused', {
			message: `${input.door}: refused (${refusal.code}) ${input.componentTipo} @ ${input.hostSectionTipo}/${String(input.hostSectionId)} — ${refusal.reason}`,
			coordinates: {
				tipo: input.componentTipo,
				section_tipo: input.hostSectionTipo,
				section_id: input.hostSectionId,
			},
			details: { constraint: refusal.code, section_tipo: String(value.section_tipo) },
		});
	}
}
