/**
 * dd_core_api READ GATES shared by more than one action handler (plan Q3.7:
 * moved verbatim out of handlers/dd_core_api.ts when its coreApiActions literal
 * became one module per action under handlers/dd_core_api/). `read` and
 * `count` share Gate B and the related-search host gate, so the two can never
 * gate differently; `get_indexation_grid` shares the host-section check.
 * Helpers used by ONE action live in that action's module.
 */

import type { Rqo, RqoSource } from '../../concepts/rqo.ts';
import { hostRecordId } from '../../concepts/section_id.ts';
import { getSectionTipos } from '../../concepts/sqo.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { currentDataLang } from '../../resolve/request_lang.ts';
import { getPermissions, type Principal } from '../../security/permissions.ts';
import { directReadSourceLevel } from '../../security/search_element_grant.ts';
import type { TargetSearchScope } from '../../security/writer_chain_scope.ts';

/** The related search's owning-section wildcard (relation_list.js, build_graph_data.js send ['all']). */
export const RELATED_ALL_SECTIONS = 'all';

/**
 * THE HOST GATE of the related search (sqo.mode 'related') — D3, 2026-10-21.
 * The related search answers "which records point AT these hosts": its
 * `section_tipo` axis is the OWNING sections, and the panel and the graph send
 * the literal ['all'], which is no section and no grant can name. What the
 * caller must be allowed to read is each HOST locator's section
 * (`filter_by_locators`); the owning records are then scoped row by row by the
 * related search's own predicate (D1, security/record_scope.ts rowScopeFor).
 *
 * Returns true when the sqo is a related search WITH hosts, all readable (the
 * caller may then skip the literal 'all' in its per-target gate); false for any
 * other sqo — a related sqo with no host keeps the literal gate, so 'all' never
 * passes on its own. Throws `perm.denied` on the first unreadable host. Shared
 * by read's Gate B and count, so the two can never gate differently.
 * Wire: WC-2026-10-22-related-search-one-scope.
 */
export async function gateRelatedHosts(sqo: unknown, principal: Principal): Promise<boolean> {
	const related = sqo as { mode?: unknown; filter_by_locators?: unknown };
	if (related.mode !== 'related' || !Array.isArray(related.filter_by_locators)) return false;
	const hostSectionTipos = (related.filter_by_locators as { section_tipo?: unknown }[])
		.map((locator) => locator?.section_tipo)
		.filter((tipo): tipo is string => typeof tipo === 'string');
	if (hostSectionTipos.length === 0) return false;
	await assertHostSectionsReadable(hostSectionTipos, principal);
	await gateRelatedHostRecords(related.filter_by_locators, principal);
	return true;
}

/** The host SECTION half: read grant >= 1 on every distinct host section, else `perm.denied`. */
export async function assertHostSectionsReadable(
	sectionTipos: readonly string[],
	principal: Principal,
): Promise<void> {
	for (const hostSectionTipo of new Set(sectionTipos)) {
		const level = await getPermissions(principal, hostSectionTipo, hostSectionTipo);
		if (level < 1) {
			throw new DedaloError('perm.denied', { coordinates: { section_tipo: hostSectionTipo } });
		}
	}
}

/**
 * The host RECORD half: a section grant is not a record grant. "Who points at record N"
 * (a related search, the thesaurus indexation grid) is that record's data, so a host
 * outside the caller's projects is refused — the same perm.denied for a missing and an
 * out-of-scope id (no existence oracle), like start's deep link
 * (WC-2026-10-28-related-host-record-scope). A locator without an id names no record;
 * the id is read by hostRecordId — the related_search route's rule (read_facade): a
 * blank or non-integer id addresses no record of ours and the section grant answers it
 * (it was Number(): '' judged as record 0, 'Q42' a NaN statement → 500).
 */
export async function gateRelatedHostRecords(
	locators: unknown[],
	principal: Principal,
): Promise<void> {
	const hosts = (locators as { section_tipo?: unknown; section_id?: unknown }[]).flatMap(
		(locator) => {
			const id = hostRecordId(locator?.section_id);
			return typeof locator?.section_tipo !== 'string' || id === null
				? []
				: [{ section_tipo: locator.section_tipo, section_id: id }];
		},
	);
	// BATCHED (RCY-022): deduped, one scope statement per section chunk — never one
	// probe per wire entry
	const { assertHostRecordsInScope } = await import('../../security/record_scope.ts');
	await assertHostRecordsInScope(principal, hosts, 'related_host');
}

/**
 * Gate A: the request source (section_tipo, tipo). For a dd15 source the level
 * is the Time Machine floor, which reads the TM scope — so the caller must run
 * this inside withTimeMachineReadScope. The dd128 own-user-record rules apply
 * first (PHP resolve_component_read_permission): tool_user_admin reads the
 * actor's own name/email/password/image, which most profiles grant 0 on. A
 * FIXED dataframe slot source (dd560) is bound by its main, like its write
 * (write_door.ts sourceComponentLevel, T0-4). A recordless search-mode build
 * is judged on the search panel's family grant (searchElementGrant).
 */
export async function gateReadSource(
	source: RqoSource | undefined,
	principal: Principal,
): Promise<void> {
	if (source?.section_tipo === undefined || source.tipo === undefined) return;
	// A RECORDLESS SEARCH build (mode 'search', no record id) is admitted on the
	// search panel's family grant — the same rule that offered the field
	// (security/search_element_grant.ts, WC-2026-12-07-search-element-grant);
	// every record read keeps the strict check.
	const level = await directReadSourceLevel(
		principal,
		source as RqoSource & { section_tipo: string; tipo: string },
		'read.gate_a',
	);
	if (level < 1) {
		throw new DedaloError('perm.denied', {
			coordinates: { section_tipo: source.section_tipo, tipo: source.tipo },
		});
	}
}

/**
 * Gate B's question per SQO target: the sections the principal holds < 1 on
 * (the related search's literal 'all' is not a section — gateRelatedHosts
 * gates its hosts instead).
 */
export async function ungrantedTargetSections(
	sqo: NonNullable<Rqo['sqo']>,
	principal: Principal,
): Promise<string[]> {
	const relatedHosts = await gateRelatedHosts(sqo, principal);
	const ungranted: string[] = [];
	for (const targetSectionTipo of getSectionTipos(sqo)) {
		if (relatedHosts && targetSectionTipo === RELATED_ALL_SECTIONS) continue;
		// The TM NOTES section (T0-4): getPermissions' own rsc832 rule
		// (permissions.ts tmNotesSectionGrant) — read only on the audit path (a
		// profile grant) or by a global admin, as at every other section-level
		// door. A TM-path reader reaches one note through its own component
		// get_data (no sqo), never a list.
		const level = await getPermissions(principal, targetSectionTipo, targetSectionTipo);
		if (level < 1) ungranted.push(targetSectionTipo);
	}
	return ungranted;
}

/**
 * Gate B: every SQO target section, self-keyed — except the related search's
 * literal 'all' (D3, 2026-10-21), which is not a section: for mode 'related'
 * the gate is the HOST locators' sections, and the owning records are scoped
 * row by row by the related search's own predicate (D1).
 *
 * THE SCOPED TARGET SEARCH (owner decision (h), 2026-11-03 — a divergence from
 * PHP, WC-2026-11-04-writer-chain-scoped-search): an sqo section the principal holds NO read grant on is
 * admitted ONLY for the autocomplete of a component the principal can WRITE,
 * through its server-verified caller chain (security/writer_chain_scope.ts
 * resolveTargetSearchScope), and only for the sections that component's
 * effective config targets. The returned scope is threaded to the read / count
 * (its columns and filter paths are limited to what the component shows); null
 * = every target is granted, the read is the ordinary one. Anything else is
 * refused exactly as before — no chain, a refused chain, a read-only
 * component, a section the component does not target. The read and the count
 * door both decide here, so they cannot disagree.
 *
 * THE HOST-COMPONENT READ (WC-2026-11-09-component-get-data-host-gate): a
 * component's OWN get_data of one host record is a read of the HOST — its
 * sqo sections are only the component's targets. Admitted ONLY when
 * security/host_component_read.ts proves every fact of that shape (readable
 * host record + component, the component a column of the host section's map,
 * every sqo section a target of that column node, the sqo pinning exactly the
 * host); the verdict then carries the SERVER-DERIVED rqo the read serves
 * (re-rooted at the host map, client show / callers dropped), so the answer
 * is the slice the host read embeds. Same function at both doors. ONE
 * carve-out from "a column of the host map": a CONFIG-LESS
 * component_relation_index outside that map is admitted on the principal's
 * component grant (Gate A's check) with the host record's pointing sections as
 * its targets — not a widening, its inverse read never consults
 * `sqo.section_tipo` (host_component_read.ts header, configlessIndexTargets).
 */
export async function gateReadTargets(
	rqo: Pick<Rqo, 'sqo' | 'source' | 'show' | 'search' | 'choose'>,
	principal: Principal,
): Promise<GateBVerdict> {
	const sqo = rqo.sqo;
	if (sqo === undefined) return ORDINARY_READ;
	const ungranted = await ungrantedTargetSections(sqo, principal);
	if (ungranted.length === 0) return ORDINARY_READ;
	const { admitHostComponentRead } = await import('../../security/host_component_read.ts');
	const hostRead = await admitHostComponentRead(principal, rqo);
	if (hostRead !== null) return { targetSearchScope: null, servedRqo: hostRead.rqo };
	const scope = await scopedTargetSearch(rqo, sqo, ungranted, principal);
	if (scope === null) {
		throw new DedaloError('perm.denied', { coordinates: { section_tipo: ungranted[0] as string } });
	}
	return { targetSearchScope: scope, servedRqo: null };
}

/**
 * What Gate B admitted: the scoped target search (h) to thread to the read /
 * count, and the server-derived rqo a host-component read is SERVED from
 * (null = serve the client's rqo).
 */
export interface GateBVerdict {
	readonly targetSearchScope: TargetSearchScope | null;
	readonly servedRqo: Rqo | null;
}

/** Every sqo target granted: the ordinary read of the client's rqo. */
export const ORDINARY_READ: GateBVerdict = Object.freeze({
	targetSearchScope: null,
	servedRqo: null,
});

/** Gate B's writer-chain leg: the scoped target search (h) for `ungranted`, or null. */
export async function scopedTargetSearch(
	rqo: Pick<Rqo, 'source'>,
	sqo: NonNullable<Rqo['sqo']>,
	ungranted: string[],
	principal: Principal,
): Promise<TargetSearchScope | null> {
	const { resolveTargetSearchScope } = await import('../../security/writer_chain_scope.ts');
	const source = rqo.source ?? {};
	return resolveTargetSearchScope(principal, {
		source,
		sqoMode: (sqo as { mode?: unknown }).mode,
		ungranted,
		lang: typeof source.lang === 'string' ? source.lang : currentDataLang(),
	});
}
