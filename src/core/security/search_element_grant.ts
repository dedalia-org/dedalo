/**
 * THE SEARCH PANEL'S FIELD GRANT — one rule, asked by the door that OFFERS a
 * field (resolve/section_elements_context.ts, `use_real_sections`) and by the
 * door that BUILDS it (Gate A, api/handlers/core_read_gates.ts gateReadSource, and
 * the component get_data self-gate, section/read_facade.ts), so the panel can
 * never offer a field the build then refuses (WC-2026-12-07-search-element-grant).
 *
 * The symptom it closes: a thesaurus search panel groups the readable virtual
 * hierarchies (es1, tch300, …) under their REAL section (hierarchy20) and
 * offers a field when ANY readable member grants it
 * (WC-2026-11-13-use-real-sections-highest-grant), stamping the REAL tipo as
 * `section_tipo`. The client then builds that field in mode 'search' on the
 * real section, where a profile that grants only the virtual's component holds
 * 0 — and the strict record-component check refused it (perm.denied).
 *
 * The rule ({@link familyElementLevel}): the HIGHEST level any member of the
 * section's family holds on the tipo, floored at 1 for a section-info element
 * (dd196's components) when the principal is a global admin. The gate's family
 * is the section itself plus every VIRTUAL section of it
 * (ontology/virtual_sections.ts — the reverse of getSectionRealTipo) the
 * principal can READ (section grant ≥ 1). The element list's family is the
 * REQUESTED readable members — a subset of that family by construction — and
 * it asks the same {@link familyElementLevel}, so list grant ≤ gate grant.
 *
 * Scope ({@link isRecordlessSearchSource}): the search panel's FIELD BUILD only
 * — action `get_data` / `resolve_data`, mode 'search', no record id. A record
 * read keeps the strict per-record check, and the search filter re-keys per
 * row (search/conform.ts).
 *
 * CONTENT: the family grant admits the BUILD, never the section's records —
 * nor any record the build's config derives FROM the section it names. A build
 * admitted on it (strict level < 1 — {@link familyAdmittedTargets}) resolves
 * its config on that section: a `'self'` target is that section (records the
 * strict check just refused), a `section_model` target is ITS model twin, a
 * `field_value` target is read from ITS records — none of which the granting
 * virtual exposes. So the read door serves only what the same build on a
 * GRANTING member serves: the allowed targets are the union of the field's
 * search-mode target sections resolved on each member whose grant admitted
 * it ({@link grantingMembers}), and every injected chip (resolve_data,
 * {@link confineLocators}) and every datalist option (get_data,
 * {@link confineDatalist}) addressed elsewhere is withheld — an allowlist, so
 * an owner-derived target source added later fails closed.
 */

import { TIME_MACHINE_SECTION_TIPO } from '../concepts/section.ts';
import { classifyWireSectionId } from '../concepts/wire_section_id.ts';
import { isErrorInDomain } from '../errors/dedalo_error.ts';
import { tipoBelongsToSection } from '../ontology/resolver.ts';
import { getVirtualSectionsOf } from '../ontology/virtual_sections.ts';
import { getElementTargetSectionTipos } from '../relations/request_config/build.ts';
import {
	getPermissionGrant,
	getPermissions,
	isFixedDataframeSlot,
	isSectionInfoElement,
	type Principal,
} from './permissions.ts';
import { sourceComponentLevel } from './write_door.ts';

/** section_info group (dd196) — stated in permissions.ts (the rule-grant containment asks it too). */
export { SECTION_INFO_GROUP_TIPO } from './permissions.ts';

/** The read actions that build ONE search-panel field (search.js get_component_instance). */
const FIELD_BUILD_ACTIONS: ReadonlySet<string> = new Set(['get_data', 'resolve_data']);

/**
 * THE FAMILY LEVEL of `tipo`: the highest level any of `members` holds on it,
 * floored at 1 for a section-info element seen by a global admin (PHP
 * :3870-3877 forces it; no profile grants dd196's components per section).
 * Both doors call this — the list with its requested readable members, the
 * gate with {@link searchGrantMembers}.
 */
export async function familyElementLevel(
	principal: Principal,
	members: readonly string[],
	tipo: string,
	isInfoElement: boolean,
): Promise<number> {
	let highest = isInfoElement && principal.isGlobalAdmin ? 1 : 0;
	for (const member of members) {
		highest = Math.max(highest, await grantedLevel(principal, member, tipo));
	}
	return highest;
}

/**
 * The level `principal` holds on (`sectionTipo`, `tipo`) by a PROFILE (or
 * superuser) grant — 0 for a RULE basis (RCY-011, the read_floor.ts law). The
 * family grant EXTENDS a grant from one section to the build of another
 * (a virtual's field built on its real section, and the targets resolved
 * there); a rule grant is bounded where it was written (dd655 by the owner
 * predicate, a public list to its values, E1 to its section's own elements),
 * and none of those bounds travels with the extension. Through the
 * rule-granted virtuals dd655 (of dd623) and dd1324 (of dd73) it handed every
 * logged-in user level 2/1 on ANY tipo built on dd623/dd73.
 *
 * ONE rule counts, on its section's OWN elements only: the Time Machine floor
 * (dd15, permissions.ts timeMachineReadFloor). Its authority is the caller's
 * own — global-admin status, or the §7.4 profile pair on the scoped section —
 * not a bound written elsewhere, and dd15 has no profile grant of its own, so
 * refusing it hid the TM section's own columns from every admin, root
 * included. Its per-tipo breadth ((dd15, X) = 1 for ANY X, E1's named dd15
 * exemption) stays refused here: a foreign X is not dd15's element.
 */
async function grantedLevel(principal: Principal, sectionTipo: string, tipo: string) {
	const grant = await getPermissionGrant(principal, sectionTipo, tipo);
	if (grant.basis !== 'rule') return grant.level;
	return (await isTimeMachineOwnElement(sectionTipo, tipo)) ? grant.level : 0;
}

/** Whether (`sectionTipo`, `tipo`) is the Time Machine section or one of its own elements. */
async function isTimeMachineOwnElement(sectionTipo: string, tipo: string): Promise<boolean> {
	if (sectionTipo !== TIME_MACHINE_SECTION_TIPO) return false;
	return tipo === sectionTipo || tipoBelongsToSection(tipo, sectionTipo);
}

/**
 * The members whose grant counts for a search build on `sectionTipo`: the
 * section itself (its own grant, as the strict check read it) plus each of
 * its virtual sections the principal can read.
 */
export async function searchGrantMembers(
	principal: Principal,
	sectionTipo: string,
): Promise<string[]> {
	const members = [sectionTipo];
	for (const virtual of await getVirtualSectionsOf(sectionTipo)) {
		if ((await grantedLevel(principal, virtual, virtual)) >= 1) members.push(virtual);
	}
	return members;
}

/**
 * THE grant of a recordless search-mode build of (`sectionTipo`, `tipo`). The
 * info-element floor needs a READABLE family (the list offers it only inside a
 * readable member): the section itself, or one of its readable virtuals.
 */
export async function searchElementGrant(
	principal: Principal,
	sectionTipo: string,
	tipo: string,
): Promise<number> {
	const members = await searchGrantMembers(principal, sectionTipo);
	const readable =
		members.length > 1 || (await grantedLevel(principal, sectionTipo, sectionTipo)) >= 1;
	const isInfo = readable && (await isSectionInfoElement(sectionTipo, tipo));
	return familyElementLevel(principal, members, tipo, isInfo);
}

/**
 * Whether a read source is a RECORDLESS SEARCH FIELD BUILD — the one shape the
 * family grant answers: action `get_data` / `resolve_data` (the panel's field
 * build; any other read action keeps the strict check), `mode === 'search'`, a
 * section_id that addresses no record (absent, or a synthetic client token such
 * as `search_<n>`; a record id — any number, positive or not — an external
 * remote id or a refused id is NOT recordless), and not a fixed dataframe slot
 * (bound by its main, T0-4).
 */
export async function isRecordlessSearchSource(source: {
	section_tipo: string;
	tipo: string;
	section_id?: unknown;
	mode?: unknown;
	action?: unknown;
}): Promise<boolean> {
	if (typeof source.action !== 'string' || !FIELD_BUILD_ACTIONS.has(source.action)) return false;
	if (source.mode !== 'search' || isFixedDataframeSlot(source.tipo)) return false;
	const kind = await classifyWireSectionId(
		source.section_id,
		source.section_tipo,
		'read.search_element_grant',
	).then(
		(classified) => classified.kind,
		(error: unknown) => {
			// swallow:probe section_id refusal maps to refused kind
			if (isErrorInDomain(error, 'section_id')) return 'refused' as const;
			throw error;
		},
	);
	return kind === 'absent' || kind === 'synthetic';
}

type DirectReadSource = {
	section_tipo: string;
	tipo: string;
	section_id?: unknown;
	caller_dataframe?: unknown;
	mode?: unknown;
	action?: unknown;
};

/**
 * THE LEVEL OF A DIRECT-READ SOURCE (Gate A and the component get_data
 * self-gate — both doors call this, so they decide alike): the strict
 * {@link sourceComponentLevel} first, raised to {@link searchElementGrant} for
 * a RECORDLESS SEARCH FIELD BUILD only. Never lower than the strict answer.
 */
export async function directReadSourceLevel(
	principal: Principal,
	source: DirectReadSource,
	door: string,
): Promise<number> {
	const strict = await sourceComponentLevel(principal, source, door);
	if (strict >= 1 || !(await isRecordlessSearchSource(source))) return strict;
	return Math.max(strict, await searchElementGrant(principal, source.section_tipo, source.tipo));
}

/**
 * The members whose grant ADMITS a family-admitted build of `tipo`: each
 * {@link searchGrantMembers} member holding level >= 1 on it, or — for a
 * section-info element floored for a global admin — each READABLE member
 * (the floor stands on reading the section, {@link familyElementLevel}).
 */
async function grantingMembers(
	principal: Principal,
	sectionTipo: string,
	tipo: string,
): Promise<string[]> {
	const members = await searchGrantMembers(principal, sectionTipo);
	const infoFloor = principal.isGlobalAdmin && (await isSectionInfoElement(sectionTipo, tipo));
	const granting: string[] = [];
	for (const member of members) {
		if ((await grantedLevel(principal, member, tipo)) >= 1) granting.push(member);
		else if (infoFloor && (await grantedLevel(principal, member, member)) >= 1) {
			granting.push(member);
		}
	}
	return granting;
}

/**
 * The sections whose RECORD CONTENT a read may serve, or null when the read
 * is not confined: a recordless search field build the strict check refuses
 * was admitted on the FAMILY grant only (module header, CONTENT) — it may
 * serve only the targets the field resolves to on a granting member, never a
 * target derived from the section it names. Asked by the read door after Gate
 * A admitted the source.
 */
export async function familyAdmittedTargets(
	principal: Principal,
	source: DirectReadSource,
	door: string,
): Promise<ReadonlySet<string> | null> {
	if (!(await isRecordlessSearchSource(source))) return null;
	if ((await sourceComponentLevel(principal, source, door)) >= 1) return null;
	const allowed = new Set<string>();
	for (const member of await grantingMembers(principal, source.section_tipo, source.tipo)) {
		for (const target of await getElementTargetSectionTipos(source.tipo, member, 'search')) {
			allowed.add(target);
		}
	}
	return allowed;
}

/** Whether `value` is a locator addressed to one of `allowed`. */
function addressedWithin(value: unknown, allowed: ReadonlySet<string>): boolean {
	if (value === null || typeof value !== 'object') return false;
	const sectionTipo = (value as { section_tipo?: unknown }).section_tipo;
	return typeof sectionTipo === 'string' && allowed.has(sectionTipo);
}

/** `locators` addressed within `allowed` only (resolve_data's injected chips). */
export function confineLocators(
	locators: readonly unknown[],
	allowed: ReadonlySet<string>,
): unknown[] {
	return locators.filter((locator) => addressedWithin(locator, allowed));
}

/**
 * Keep, in place, only the datalist options of the `tipo` items addressed
 * within `allowed` (an option's address is its `value` locator).
 */
export function confineDatalist(
	items: readonly unknown[],
	tipo: string,
	allowed: ReadonlySet<string>,
): void {
	for (const item of items) {
		if (item === null || typeof item !== 'object') continue;
		const dataItem = item as { tipo?: unknown; datalist?: unknown };
		if (dataItem.tipo !== tipo || !Array.isArray(dataItem.datalist)) continue;
		dataItem.datalist = dataItem.datalist.filter((option: unknown) =>
			addressedWithin((option as { value?: unknown } | null)?.value, allowed),
		);
	}
}

/**
 * THE SEARCH PICK ECHO (save door, resolveNonRecordSave): a relation value
 * picked in the search panel is saved on the synthetic id the field was built
 * on and only RESOLVED + echoed (nothing persists). Judged like the build it
 * belongs to: the strict (section, component) grant admits it unconfined
 * (`allowed: null`); otherwise a RECORDLESS search pick
 * ({@link isRecordlessSearchSource} with the echo's own action,
 * `resolve_data`) is admitted on {@link searchElementGrant} and confined to
 * {@link familyAdmittedTargets} — exactly what resolve_data serves the same
 * build. Anything else, or a family admission without an allowlist (fail
 * closed), is `{ admitted: false }`.
 */
export async function searchPickAdmission(
	principal: Principal,
	source: { section_tipo: string; tipo: string; section_id?: unknown; mode?: unknown },
	door: string,
): Promise<{ admitted: false } | { admitted: true; allowed: ReadonlySet<string> | null }> {
	// SEC7-081: use sourceComponentLevel (handles rsc832 stripping + dd560
	// boundedFrameLevel) plus section read grant — never raw getPermissions alone.
	if (
		(await getPermissions(principal, source.section_tipo, source.section_tipo)) >= 1 &&
		(await sourceComponentLevel(principal, source, door)) >= 1
	) {
		return { admitted: true, allowed: null };
	}
	const build = { ...source, action: 'resolve_data' };
	if (!(await isRecordlessSearchSource(build))) return { admitted: false };
	if ((await searchElementGrant(principal, source.section_tipo, source.tipo)) < 1) {
		return { admitted: false };
	}
	const allowed = await familyAdmittedTargets(principal, build, door);
	return allowed === null ? { admitted: false } : { admitted: true, allowed };
}
