/**
 * `service_filter` of a relation_list ddo (WC-2026-12-28-rdf-relation-list-service-filter): of the
 * records that link to the published one, keep those matching a search filter STORED in the
 * publication-services record (dd1010) of the installation's entity and the element's service type.
 * The filter is data an administrator edits (which catalogues a type may come from), so it is read
 * per run and judged here, not at compile.
 *
 * The stored value is untrusted input to the search: it passes the same sanitizer as a client's
 * filter. A value that cannot be applied is a MisconfiguredFieldError, never "no filter": an
 * unfiltered list would publish links the installation excluded.
 */

import { ZodError } from 'zod';
import { isJsonObject } from '../../core/concepts/guards.ts';
import {
	CLIENT_MAX_LIMIT,
	CLIENT_MAX_LOCATOR_PINS,
	sanitizeClientSqo,
} from '../../core/concepts/sqo.ts';
import type { MatrixRecord } from '../../core/db/matrix.ts';
import { isDedaloError } from '../../core/errors/dedalo_error.ts';
import { readComponentItems } from '../../core/resolve/component_data.ts';
import { runSearch, type SearchStatement } from '../../core/search/search_statement.ts';
import { buildSearchSql } from '../../core/search/sql_assembler.ts';
import type { ServiceFilterRef } from '../plan/types.ts';
import { MisconfiguredFieldError } from './misconfigured_field.ts';

/** The ids asked per search: a longer list is cut by the sanitizer, so it goes in parts. */
const IDS_PER_SEARCH = Math.min(CLIENT_MAX_LIMIT, CLIENT_MAX_LOCATOR_PINS);

function misconfigured(ref: ServiceFilterRef, why: string): MisconfiguredFieldError {
	return new MisconfiguredFieldError('ontology.invalid_node', {
		message: `service_filter '${ref.title}' / '${ref.id}' (${ref.componentTipo}): ${why}`,
		coordinates: { component: ref.componentTipo, title: ref.title, id: ref.id },
	});
}

/** The filters object the services record stores; null = none stored. */
function storedFilters(
	services: MatrixRecord | null,
	ref: ServiceFilterRef,
): Record<string, unknown> | null {
	const items =
		services === null ? null : readComponentItems(services, ref.componentTipo, 'component_json');
	const value = (items?.[0] as { value?: unknown } | undefined)?.value ?? null;
	if (value === null || isJsonObject(value)) return value;
	throw misconfigured(ref, 'the stored value is not an object');
}

/** The entry `ref` names; null = the record declares none of that title and id. */
function storedEntry(
	services: MatrixRecord | null,
	ref: ServiceFilterRef,
): Record<string, unknown> | null {
	const entries = storedFilters(services, ref)?.[ref.title] ?? [];
	if (!Array.isArray(entries)) throw misconfigured(ref, 'the title does not hold a list');
	return entries.filter(isJsonObject).find((entry) => entry.id === ref.id) ?? null;
}

/** A filter with at least one condition: an empty one would keep every record. */
function filterOf(entry: Record<string, unknown>, ref: ServiceFilterRef): unknown {
	const lists = isJsonObject(entry.filter) ? Object.values(entry.filter) : [];
	if (lists.some((list) => Array.isArray(list) && list.length > 0)) return entry.filter;
	throw misconfigured(ref, 'the entry has no filter with conditions');
}

/** The search refused the stored filter itself; anything else is a fault of the run. */
function isRefusedFilter(error: unknown): boolean {
	return error instanceof ZodError || (isDedaloError(error) && error.code === 'search.invalid_sqo');
}

/** The ids of `ids` the stored filter keeps. */
async function matchingIds(
	ref: ServiceFilterRef,
	filter: unknown,
	sectionTipo: string,
	ids: string[],
): Promise<number[]> {
	let statement: SearchStatement;
	try {
		const sqo = sanitizeClientSqo({
			id: 'rdf_service_filter',
			mode: 'list',
			section_tipo: [sectionTipo],
			limit: ids.length,
			filter: structuredClone(filter),
			filter_by_locators: ids.map((id) => ({ section_tipo: sectionTipo, section_id: id })),
		});
		statement = await buildSearchSql(sqo);
	} catch (error) {
		if (!isRefusedFilter(error)) throw error;
		throw misconfigured(ref, 'the stored filter is not a valid search filter');
	}
	return (await runSearch<{ section_id: number }>(statement)).map((row) => row.section_id);
}

interface LinkingRecord {
	section_tipo?: string;
	section_id?: unknown;
}

/** The distinct ids of each section. */
function idsBySection(locators: readonly LinkingRecord[]): Map<string, Set<string>> {
	const bySection = new Map<string, Set<string>>();
	for (const { section_tipo, section_id } of locators) {
		const ids = bySection.get(String(section_tipo)) ?? new Set();
		bySection.set(String(section_tipo), ids.add(String(section_id)));
	}
	return bySection;
}

/** `locators` without those the stored filter excludes, order and repeats kept. */
export async function keepServiceFiltered<L extends LinkingRecord>(
	locators: L[],
	ref: ServiceFilterRef,
	services: MatrixRecord | null,
): Promise<L[]> {
	const entry = storedEntry(services, ref);
	if (entry === null) return locators;
	const filter = filterOf(entry, ref);
	const kept = new Set<string>();
	for (const [sectionTipo, idSet] of idsBySection(locators)) {
		const ids = [...idSet];
		for (let at = 0; at < ids.length; at += IDS_PER_SEARCH) {
			const part = ids.slice(at, at + IDS_PER_SEARCH);
			for (const id of await matchingIds(ref, filter, sectionTipo, part)) {
				kept.add(`${sectionTipo}|${id}`);
			}
		}
	}
	return locators.filter((l) => kept.has(`${l.section_tipo}|${l.section_id}`));
}
