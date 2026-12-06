/**
 * THE `references` FILTER LEAF (WC-2026-12-05-search-references-leaf) — the
 * INVERSE twin of `referenced_by` (builder_referenced_by.ts).
 *
 *   { "references": { "locators": [ { "section_tipo": "test3", "section_id": 1 } ],
 *                     "op": "OR" } }
 *
 * Inside T's SQO filter the leaf means: the T rows that HOLD a locator pointing
 * at any of the given targets — exactly the owner question the relation_list
 * panel asks (search_related.ts findInverseReferences, mode 'related' +
 * filter_by_locators) with the OWNING sections narrowed to T. The relation_list
 * header's "open these records" pins its window by this leaf: a bounded
 * server-side reference to "the records of T that link to X", never the id list
 * the client used to fetch and ship (a heavily cited record's CSV passed the
 * 64 KiB search-value bound, WC-2026-12-05-search-value-bounds).
 *
 *   ((alias.section_tipo, alias.section_id) IN (
 *     SELECT r.section_tipo, r.section_id FROM matrix_relation_index r
 *     WHERE <locator clauses> AND r.section_tipo IN <T's sections>
 *     GROUP BY r.section_tipo, r.section_id)) IS TRUE
 *
 * The SELECT is search_related.ts inverseReferencesOwnerSql — THE ONE
 * derivation the panel's page, count and probe run (never a second copy of the
 * locator clause), its values bound as NAMED tokens (`_RFn<i>_`). The
 * predicate is ANDed into T's own already-scoped search: T's read gate, record
 * ACL, pagination and count are the outer assembler's, as for every leaf.
 * The index-coverage requirement is the panel's too: an uncovered instance
 * fails loudly (requireInverseReferenceIndex), never a silently narrowed set.
 *
 * DISCLOSURE — the leaf reveals no more than the panel does to the same
 * principal. The panel (section/read_facade.ts readRelationList) gates on read
 * >= 1 on the HOST section (perm.denied otherwise), then lists every owner the
 * principal's record scope keeps (security/record_scope.ts rowScopeFor: the
 * owner SECTION's read grant + the assembler's own per-record predicate
 * buildRowsInScopeSql), whatever component stores the locator. The leaf
 * applies the same host gate here (read >= 1 on every target's section, else
 * perm.denied), and its owners are T rows under T's own search — T's read gate
 * and the same per-record predicate. No component key: the panel has none
 * either, and the leaf accepts no narrowing (from_component_tipo, type) the
 * panel cannot ask (concepts/sqo.ts referencesTargetSchema is strict).
 *
 * NOT budgeted like referenced_by (no `expandsReferencedBy` mark): there is no
 * source-set expansion here — one probe of the index's target columns, bounded
 * by X's edge count, the same unbudgeted statement the panel, its count and its
 * past-the-page probe already run.
 */

import { parseReferencesLeaf, type ReferencesBody } from '../../concepts/sqo.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import type { SqlFrontierScope } from '../../security/frontier_scope.ts';
import { getPermissions, type Principal } from '../../security/permissions.ts';
import type { ConformedFilter } from '../conform.ts';
import { inverseReferencesOwnerSql, requireInverseReferenceIndex } from '../search_related.ts';
import { fragment } from './types.ts';

/** The panel's host gate, per distinct target section: read >= 1, else perm.denied. */
async function authorizeTargetSections(principal: Principal, body: ReferencesBody): Promise<void> {
	const sections = new Set(body.locators.map((locator) => locator.section_tipo));
	for (const sectionTipo of sections) {
		if ((await getPermissions(principal, sectionTipo, sectionTipo)) < 1) {
			throw new DedaloError('perm.denied', {
				message: `references: no read grant on target section '${sectionTipo}'`,
				coordinates: { section_tipo: sectionTipo },
			});
		}
	}
}

/** A push minting NAMED tokens `_RFn<i>_` into `tokenValues` (the trailing `_` keeps n1 off n10). */
function namedPush(tokenValues: Record<string, unknown>): (value: string) => string {
	let index = 0;
	return (value) => {
		index += 1;
		const token = `_RFn${index}_`;
		tokenValues[token] = value;
		return token;
	};
}

/** T's own sections (the outer WHERE's pin) as the owner narrowing; 'all' when none is named. */
function ownerSections(scope: SqlFrontierScope | undefined): string[] | 'all' {
	const sections = scope?.mainSectionTipos ?? [];
	return sections.length === 0 ? 'all' : [...sections];
}

/**
 * Conform ONE `references` leaf (conform.ts routes it here BEFORE the path
 * check, whose pathless-leaf drop would WIDEN T to the whole section).
 * `alias` = T's main alias. A malformed leaf THROWS `request.invalid_options`.
 */
export async function conformReferences(
	leaf: unknown,
	alias: string,
	scope: SqlFrontierScope | undefined,
): Promise<ConformedFilter> {
	const body = parseReferencesLeaf(leaf);
	if (scope?.principal !== undefined) await authorizeTargetSections(scope.principal, body);
	await requireInverseReferenceIndex();
	const tokenValues: Record<string, unknown> = {};
	const owners = inverseReferencesOwnerSql(
		body.locators,
		{ sectionTipos: ownerSections(scope), op: body.op ?? 'OR' },
		namedPush(tokenValues),
	);
	return {
		kind: 'leaf',
		fragment: fragment(
			`((${alias}.section_tipo, ${alias}.section_id) IN (${owners.selectSql})) IS TRUE`,
			tokenValues,
		),
	};
}
