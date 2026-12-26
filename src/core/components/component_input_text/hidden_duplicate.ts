/**
 * THE HIDDEN HALF OF THE `unique` WARNING (RDA-1497, owner ruling 2026-12-25,
 * WC-2026-12-25-unique-hidden-duplicate): is a value of a `unique` component held
 * by a record of the section the caller cannot open?
 *
 * The visible half is the client's own search (component_input_text.js find_equal):
 * principal-scoped, so a duplicate outside the user's projects was never found and
 * nobody was told. Here the SAME filter runs a second time as NOBODY (no principal:
 * no projects filter, no dd478 allow-list) over the whole section.
 *
 * WHAT LEAVES THIS MODULE IS ONE BOOLEAN — never the id, the project, a label or a
 * count of the record found. A value a readable record holds answers `false`: that
 * duplicate is the visible search's to show, with its link. The search assembler
 * keeps its own section pin (the root user stays hidden).
 *
 * AUTHORIZATION IS THE CALLER'S (api/handlers/dd_component_input_text_api.ts).
 */

import { isEmptySearchInput } from '../../concepts/search_terms.ts';
import type { Sqo } from '../../concepts/sqo.ts';
import { runSearch } from '../../search/search_statement.ts';
import { buildSearchSql, type SearchOptions } from '../../search/sql_assembler.ts';
import type { Principal } from '../../security/permissions.ts';

/** The authorized record and component the value is typed in. */
export interface UniqueTarget {
	readonly sectionTipo: string;
	readonly componentTipo: string;
	readonly sectionId: number;
}

/** Whole-value, accent-blind, case-sensitive equality — the client search's operator. */
const EQUALS = '==';

/**
 * The client's own find_equal filter: the value in ANY language, on another record
 * of the section. A change on one side is a change on both.
 */
function duplicateSqo(target: UniqueTarget, value: string): Sqo {
	const { sectionTipo, componentTipo, sectionId } = target;
	return {
		section_tipo: [sectionTipo],
		limit: 1,
		filter: {
			$and: [
				{
					q: { value },
					q_operator: EQUALS,
					q_split: false,
					path: [
						{
							section_tipo: sectionTipo,
							component_tipo: componentTipo,
							model: 'component_input_text',
						},
					],
				},
				{
					q: sectionId,
					q_operator: '!=',
					path: [
						{
							section_tipo: sectionTipo,
							component_tipo: 'section_id',
							model: 'component_section_id',
						},
					],
				},
			],
		},
	} as Sqo;
}

/** Does any record the options admit hold the value? */
async function anyRecordHolds(
	target: UniqueTarget,
	value: string,
	scope: SearchOptions,
): Promise<boolean> {
	const statement = await buildSearchSql(duplicateSqo(target, value), { ...scope, idsOnly: true });
	return (await runSearch(statement)).length > 0;
}

/**
 * `true` = another record of the section holds `value` and no record the principal
 * can read does. A text the search reads as empty (blanks) is held by nobody: as a
 * filter it would ask nothing, and match every record.
 */
export async function isHeldByHiddenRecord(
	principal: Principal,
	target: UniqueTarget,
	value: string,
): Promise<boolean> {
	if (isEmptySearchInput({ value }, EQUALS)) return false;
	if (await anyRecordHolds(target, value, { principal })) return false;
	return anyRecordHolds(target, value, {});
}
