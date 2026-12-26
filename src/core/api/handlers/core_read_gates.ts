/**
 * dd_core_api READ GATES shared by more than one action handler (plan Q3.7:
 * moved verbatim out of handlers/dd_core_api.ts when its coreApiActions literal
 * became one module per action under handlers/dd_core_api/). `read` and
 * `count` share Gate B and the related-search host gate, so the two can never
 * gate differently; `get_indexation_grid` and the `count` of its branch share the
 * terms gate (gateIndexationTerms).
 * Helpers used by ONE action live in that action's module.
 */

import { LocatorAddressSet } from '../../concepts/locator.ts';
import type { Rqo, RqoSource } from '../../concepts/rqo.ts';
import { coerceSectionId, hostRecordId } from '../../concepts/section_id.ts';
import { getSectionTipos } from '../../concepts/sqo.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { termBranch } from '../../relations/term_branch.ts';
import { currentDataLang } from '../../resolve/request_lang.ts';
import { getPermissions, type Principal } from '../../security/permissions.ts';
import {
	assertHostRecordsInScope,
	scopeInverseReferenceHits,
} from '../../security/record_scope.ts';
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

/** One term an indexation list is about, canonical (int id). */
type IndexedTerm = { section_tipo: string; section_id: number };

/**
 * THE LOCATOR GATE of the indexation grid (WC-2026-11-10-indexation-grid-read-door,
 * addendum LOCATOR SWAP). The grid is BUILT from `sqo.filter_by_locators`, not from
 * `source` — so gating the source alone let a caller granted on one term name any
 * other host. Every entry is therefore a HOST and passes the source's own gate: the
 * section read grant >= 1 (assertHostSectionsReadable) + the record scope, batched
 * (scopeInverseReferenceHits — the same predicate principalCanAccessRecord asks per
 * id); one failure REFUSES the call with `perm.denied` (same for missing and
 * out-of-scope: no existence oracle) — a client naming a host it may not read is
 * refused, never narrowed. And the source term must be among them (the client sends
 * [term], render_ts_line.js), or the request is not about its source:
 * `search.invalid_sqo`. An entry that names no record (no id: a section-wide sweep;
 * a non-address id; no section) is malformed, refused the same way. An ABSENT/empty
 * list names nothing to show: the SOURCE is the host then, gated the same way, and the
 * answer is an empty grid (a total of 0).
 * Returns the canonical entries: the build reads exactly what was gated.
 */
async function gateIndexationGridLocators(
	raw: unknown,
	source: IndexedTerm,
	principal: Principal,
): Promise<IndexedTerm[]> {
	const locators = canonicalGridLocators(raw);
	if (locators.length > 0 && !new LocatorAddressSet(locators).has(source)) {
		throw invalidGridLocators('filter_by_locators does not name the source term');
	}
	await assertHostTermsReadable(locators.length === 0 ? [source] : locators, principal);
	return locators;
}

/** The section grant and the record scope of every term; one failure refuses the call. */
async function assertHostTermsReadable(terms: IndexedTerm[], principal: Principal): Promise<void> {
	await assertHostSectionsReadable(
		terms.map((term) => term.section_tipo),
		principal,
	);
	const visible = new LocatorAddressSet(await scopeInverseReferenceHits(terms, principal));
	const refused = terms.find((term) => !visible.has(term));
	if (refused !== undefined) {
		throw new DedaloError('perm.denied', { coordinates: { ...refused } });
	}
}

/** The wire `filter_by_locators` as canonical host locators; a malformed entry throws. */
function canonicalGridLocators(raw: unknown): IndexedTerm[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) throw invalidGridLocators('filter_by_locators is not an array');
	return raw.map((entry: { section_tipo?: unknown; section_id?: unknown } | null) => {
		const sectionId = canonicalGridLocatorId(entry?.section_id);
		if (typeof entry?.section_tipo !== 'string' || sectionId === null) {
			throw invalidGridLocators('a filter_by_locators entry names no record');
		}
		return { section_tipo: entry.section_tipo, section_id: sectionId };
	});
}

/** A positive record address (int, or the client's legacy string form), else null. */
function canonicalGridLocatorId(value: unknown): number | null {
	try {
		const id = coerceSectionId(value, 'rqo.dd_core_api.get_indexation_grid.filter_by_locators');
		return id >= 1 ? id : null;
	} catch {
		// swallow:probe invalid section_id coerces to null
		return null;
	}
}

function invalidGridLocators(reason: string): DedaloError {
	return new DedaloError('search.invalid_sqo', {
		message: `indexation grid: ${reason}`,
		publicMessage: 'The indexation grid needs filter_by_locators naming its source term',
	});
}

/** What an indexation request says of its terms — untrusted. */
type IndexationTermsSqo =
	| { filter_by_locators?: unknown; children_recursive?: unknown }
	| null
	| undefined;

/**
 * Whether an indexation request asks for the BRANCH of its term (`children_recursive`)
 * instead of listing terms. The parse door types the key (sqoSchema); a caller that
 * reaches the handler another way is refused here, never read as "no".
 */
export function asksTermBranch(sqo: IndexationTermsSqo): boolean {
	const asked = sqo?.children_recursive;
	if (asked === undefined || asked === null) return false;
	if (typeof asked !== 'boolean') throw invalidGridLocators('children_recursive is not a boolean');
	return asked;
}

/**
 * THE TERMS OF AN INDEXATION LIST, gated — for its page (get_indexation_grid) and for its
 * total (count), so the two are about the same terms.
 *
 * Listed (`filter_by_locators`): {@link gateIndexationGridLocators}.
 *
 * The branch (`children_recursive: true`, WC-2026-12-26-indexation-grid-branch):
 * `filter_by_locators` names ONE term, the source's own, gated by that same function; the
 * server expands it with the expansion the badge counts over (relations/term_branch.ts), so
 * no request has to carry the branch. UNSCOPED, like the badge: every pointer of the branch
 * is a row of the list and one of its total. The build withholds, and counts, the rows whose
 * term the caller may not read (indexation_grid.ts rowsOfReadableTerms).
 */
export async function gateIndexationTerms(
	sqo: IndexationTermsSqo,
	source: IndexedTerm,
	principal: Principal,
): Promise<IndexedTerm[]> {
	const branch = asksTermBranch(sqo);
	const terms = await gateIndexationGridLocators(sqo?.filter_by_locators, source, principal);
	if (!branch) return terms;
	const [root] = terms;
	if (root === undefined || terms.length > 1) {
		throw invalidGridLocators('children_recursive needs exactly one term');
	}
	return termBranch(root);
}
