/**
 * dd_core_api::get_indexation_grid — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import { coerceSectionId } from '../../../concepts/section_id.ts';
import { ok } from '../../../errors/convert.ts';
import { DedaloError } from '../../../errors/dedalo_error.ts';
import { getPermissions, type Principal } from '../../../security/permissions.ts';
import { type ActionHandler, requirePrincipal } from '../../handler_context.ts';
import { assertHostSectionsReadable } from '../core_read_gates.ts';

/**
 * get_indexation_grid's page when the client sends no limit (the thesaurus
 * "show indexations" page) — a door default, still bounded by the client
 * ceiling (clampClientPage).
 */
const INDEXATION_GRID_DEFAULT_LIMIT = 500;

/** One indexation-grid host locator, canonical (int id). */
type GridHostLocator = { section_tipo: string; section_id: number };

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
 * [term] for the direct badge, the term's whole subtree — the term included — for
 * the recursive one, render_ts_line.js), or the request is not about its source:
 * `search.invalid_sqo`. An entry that names no record (no id: a section-wide sweep;
 * a non-address id; no section) is malformed, refused the same way. An ABSENT/empty
 * list names nothing to show (the build answers an empty grid) and passes.
 * Returns the canonical entries: the build reads exactly what was gated.
 */
async function gateIndexationGridLocators(
	raw: unknown,
	source: GridHostLocator,
	principal: Principal,
): Promise<GridHostLocator[]> {
	const locators = canonicalGridLocators(raw);
	if (locators.length === 0) return locators;
	if (
		!locators.some(
			(l) => l.section_tipo === source.section_tipo && l.section_id === source.section_id,
		)
	) {
		throw invalidGridLocators('filter_by_locators does not name the source term');
	}
	await assertHostSectionsReadable(
		locators.map((locator) => locator.section_tipo),
		principal,
	);
	const { scopeInverseReferenceHits } = await import('../../../security/record_scope.ts');
	const visible = new Set(
		(await scopeInverseReferenceHits(locators, principal)).map(
			(l) => `${l.section_tipo}|${l.section_id}`,
		),
	);
	const refused = locators.find((l) => !visible.has(`${l.section_tipo}|${l.section_id}`));
	if (refused !== undefined) {
		throw new DedaloError('perm.denied', { coordinates: { ...refused } });
	}
	return locators;
}

/** The wire `filter_by_locators` as canonical host locators; a malformed entry throws. */
function canonicalGridLocators(raw: unknown): GridHostLocator[] {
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
		message: `get_indexation_grid: ${reason}`,
		publicMessage: 'The indexation grid needs filter_by_locators naming its source term',
	});
}

async function assertHostRecordInScope(
	sectionTipo: string,
	sectionId: number,
	principal: Principal,
): Promise<void> {
	const { principalCanAccessRecord } = await import('../../../security/record_scope.ts');
	if (!(await principalCanAccessRecord(sectionTipo, sectionId, principal))) {
		throw new DedaloError('perm.denied', {
			coordinates: { section_tipo: sectionTipo, section_id: sectionId },
		});
	}
}

export const getIndexationGridAction: ActionHandler = async (rqo, context) => {
	// The thesaurus "show indexations" grid (PHP dd_core_api::
	// get_indexation_grid :2845 → indexation_grid::build_indexation_grid).
	// Client: ts_object.js show_indexations → dd_grid view 'indexation'.
	const principal = requirePrincipal(context);
	const source = (rqo.source ?? {}) as {
		section_tipo?: string;
		/** Raw wire value — unknown until coerceSectionId classifies it below. */
		section_id?: unknown;
		tipo?: string;
		value?: unknown;
	};
	const sectionTipo = source.section_tipo ?? source.tipo;
	if (!source.section_tipo || !source.tipo || !source.section_id) {
		throw new DedaloError('request.invalid_source', {
			message:
				'get_indexation_grid: empty source properties (section_tipo, section_id, tipo are mandatory)',
		});
	}
	// SEC: read permission on the term's section. PHP threw
	// permission_exception → dd_manager:458 answered 'permissions_denied';
	// envelope v2 restates that as the registered `perm.denied` (403).
	const level = await getPermissions(principal, sectionTipo as string, sectionTipo as string);
	if (level < 1) {
		throw new DedaloError('perm.denied', {
			coordinates: { section_tipo: sectionTipo as string, required: 1, have: level },
		});
	}
	// The grid host is the THESAURUS TERM record: coerce at the door
	// (counted, deprecable RQO-body string form — the client still sends the
	// tree node id as text) so the engine works on the canonical int
	// (WC-2026-08-10-section-id-int-canonical). A non-address answers the
	// section's own HTTP-200 failure envelope, never a 500.
	let gridSectionId: number;
	try {
		gridSectionId = coerceSectionId(
			source.section_id,
			'rqo.dd_core_api.get_indexation_grid.section_id',
		);
	} catch (error) {
		// Same code the frozen PHP body maps to (test/parity/normalize.ts
		// FROZEN_ERROR_BODIES): a non-address section_id IS an invalid source.
		// The coercer's own message is LOG-ONLY (cause + coordinates).
		throw new DedaloError('request.invalid_source', {
			cause: error,
			coordinates: {
				section_tipo: sectionTipo as string,
				section_id: JSON.stringify(source.section_id ?? null),
			},
		});
	}
	// The window is a CLIENT page (READ-4): the one page primitive bounds it
	// at the ceiling, offset included. The door's own default (500, the
	// thesaurus "show indexations" page) applies to an absent limit and is
	// itself clamped. The notice follows the ONE rule of every client page
	// door (read_facade owedPageNotices): a SENT value that was changed owes
	// it always; a DEFAULTED page only when the default cut something the
	// CALLER could page to — any group past the page, scoped like the grid
	// itself (AUTHZ-05), is one the caller may see (indexationRowsPast); a
	// page served as sent never.
	const { clampClientPage, pageClampedNotice, requestedPage } = await import(
		'../../../concepts/sqo.ts'
	);
	const asSent = requestedPage(rqo.sqo);
	const page = clampClientPage(
		asSent.limit,
		asSent.offset,
		'get_indexation_grid',
		INDEXATION_GRID_DEFAULT_LIMIT,
	);
	const { buildIndexationGrid, indexationRowsPast } = await import(
		'../../../section/indexation_grid.ts'
	);
	// The grid lists who indexes THIS term record: scoped like the related search host.
	await assertHostRecordInScope(sectionTipo as string, gridSectionId, principal);
	// …and the build reads filter_by_locators: every entry is a host, gated alike,
	// the source among them (gateIndexationGridLocators). The build and the past
	// probe read exactly the gated list.
	const filterByLocators = await gateIndexationGridLocators(
		(rqo.sqo as { filter_by_locators?: unknown } | undefined)?.filter_by_locators,
		{ section_tipo: sectionTipo as string, section_id: gridSectionId },
		principal,
	);
	const gridSqo = {
		...(rqo.sqo ?? {}),
		filter_by_locators: filterByLocators,
		limit: page.limit,
		offset: page.offset,
	} as import('../../../section/indexation_grid.ts').IndexationGridSqo;
	// Per ROW (WC-2026-11-10-indexation-grid-read-door): the indexing
	// section's read grant + the grant on the text_area its fragment is
	// quoted from; a refused row is OMITTED and the number withheld is NAMED
	// in the owned `withheld_rows` key (always present, 0 = nothing
	// withheld). Rows of AUTHZ-05 out-of-scope groups are never counted.
	const report = { withheldRows: 0 };
	const gridArgs = {
		sectionTipo: sectionTipo as string,
		sectionId: gridSectionId,
		tipo: source.tipo,
		sqo: gridSqo,
	};
	const grid = await buildIndexationGrid(gridArgs, principal, report);
	// indexationRowsPast applies the same quote key to the tail.
	const owesNotice =
		page.bounded === 'clamped' ||
		(page.bounded === 'defaulted' && (await indexationRowsPast(gridArgs, page, principal)));
	const { readDoorNotices } = await import('../../../security/read_door.ts');
	const notices = [
		...(owesNotice
			? [pageClampedNotice('get_indexation_grid', asSent.limit, asSent.offset, page)]
			: []),
		...(readDoorNotices() ?? []),
	];
	return {
		status: 200,
		body: ok(grid, {
			requestId: context.requestId,
			extend: { withheld_rows: report.withheldRows },
			notices: notices.length > 0 ? notices : undefined,
		}),
	};
};
