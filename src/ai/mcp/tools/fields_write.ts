/**
 * FIELD-LEVEL write tools — the agent tier over the primitive write engines:
 *
 *   dedalo_set_field        set one field by tipo OR human label (model-
 *                           dispatched: literal item vs relation locator);
 *   dedalo_portal_link      link an existing record through a link field;
 *   dedalo_portal_unlink    remove one locator (deletePortalLocator);
 *   dedalo_find_or_create   the dedup primitive for entity extraction
 *                           ("Pablo Picasso" must not become a second Person);
 *   dedalo_duplicate_record copy a record with its component values.
 *
 * Every handler passes the SAME gate chain as the primitive write tools:
 * identifier gate → (registry allowlist) → level>=2 permission → per-record
 * projects scope (host AND link target — a user may only link records they
 * can reach). All writes run the human save engine (saveComponentData /
 * createSectionRecord / duplicateSectionRecord), so Time Machine audit and
 * relation index maintenance apply unchanged.
 */

import { z } from 'zod';
import { dateModeOf } from '../../../core/components/component_date/date_value.ts';
import { compareLocators, type Locator } from '../../../core/concepts/locator.ts';
import { SCALAR_BOUNDS } from '../../../core/concepts/scalar_bounds.ts';
import { readMatrixRecord } from '../../../core/db/matrix.ts';
import { DedaloError } from '../../../core/errors/dedalo_error.ts';
import { getEffectivePropertiesByTipo } from '../../../core/ontology/alias.ts';
import {
	elementLang,
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getTranslatableByTipo,
	savesInRequestLang,
} from '../../../core/ontology/resolver.ts';
import {
	isTargetAllowed,
	resolveCallerTargets,
} from '../../../core/relations/picker_constraint.ts';
import { deletePortalLocator } from '../../../core/relations/save.ts';
import { currentDataLang } from '../../../core/resolve/request_lang.ts';
import { normalizeDateQ } from '../../../core/search/builders/builder_date.ts';
import { assertValidTipo } from '../../../core/search/identifier_gate.ts';
import { getPermissions, type Principal } from '../../../core/security/permissions.ts';
import { chargeSaves } from '../save_weight.ts';
import { defineTool, type ToolSpec, toolLang } from '../tool_spec.ts';
import { resolveFieldReference } from './discovery.ts';
import { searchRecords } from './search.ts';

/** Simplified types whose values are LOCATOR lists (relation column). */
const LINK_COLUMN = 'relation';

/**
 * THE WRITE DOOR (closure Step 3; WC-2026-09-30-write-door) — the one
 * record-addressed write authorization, shared with the human save door and the
 * primitive MCP write tools: grammar (an INTEGER id — never floored), the
 * SECTION floor 1, the (section, component) pair with the dd128 own-record rule
 * (P1-2, SEC-03: a `(dd128, dd1725)` manager is refused here as at the human
 * door), then the record scope with the non-positive-id refusal ahead of the
 * admin bypass. The effect is addressed by the returned grant.
 */
async function authorizeWrite(
	principal: Principal,
	raw: { section_tipo: string; component_tipo: string; section_id: unknown },
	door: string,
) {
	const { authorizeRecordAccess } = await import('../../../core/security/write_door.ts');
	return authorizeRecordAccess(principal, raw, {
		mode: 'write',
		level: 2,
		sectionFloor: 1,
		door,
	});
}

/**
 * A section target at write level (2), consultation-capped: with `tipo` named,
 * the (section, COMPONENT) pair of a record not yet born (the section floor 1,
 * then the pair level — find_or_create's pre-flight); without it, the section
 * level of a create.
 */
async function authorizeSectionWrite(
	principal: Principal,
	raw: { section_tipo: string; tipo?: string },
	door: string,
) {
	const { authorizeSectionTarget } = await import('../../../core/security/write_door.ts');
	return authorizeSectionTarget(principal, raw, { level: 2, door });
}

/**
 * A whole-record effect (duplicate): the consultation-capped section level +
 * the scope of the record, whose id the DOOR requires — an absent one is
 * `request.invalid`, never read as a create.
 */
async function authorizeSectionRecordWrite(
	principal: Principal,
	raw: { section_tipo: string; section_id: unknown },
	door: string,
) {
	const { authorizeSectionRecord } = await import('../../../core/security/write_door.ts');
	return authorizeSectionRecord(principal, raw, { level: 2, door });
}

/**
 * The link TARGET must be reachable by the caller (a user may only wire records
 * they can reach — the search would never have shown them the target). A READ
 * scope question, not a write: principalCanAccessRecord (non-positive ids
 * refused ahead of the admin bypass).
 */
async function assertTargetReachable(
	principal: Principal,
	sectionTipo: string,
	sectionId: number,
): Promise<void> {
	const { principalCanAccessRecord } = await import('../../../core/security/record_scope.ts');
	if (!(await principalCanAccessRecord(sectionTipo, sectionId, principal))) {
		throw new DedaloError('perm.out_of_scope', {
			message: `Record is out of the user scope (${sectionTipo}/${sectionId})`,
			coordinates: { section_tipo: sectionTipo, section_id: sectionId },
		});
	}
}

/** The stored items of one component column on one record (empty when none). */
async function currentItems(
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
	model: string,
): Promise<unknown[]> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	const column = getColumnNameByModel(model);
	if (table === null || column === null) return [];
	const record = await readMatrixRecord(table, sectionTipo, sectionId);
	const columnData = record?.columns[column as keyof typeof record.columns];
	const items = (columnData as Record<string, unknown> | null)?.[componentTipo];
	return Array.isArray(items) ? items : [];
}

/** A link value as the caller may name it: the address, nothing else. */
interface LinkTarget {
	section_tipo: string;
	section_id: number;
}

/**
 * A set_field link value as the locator the save door takes: the ADDRESS only.
 * `type` and `from_component_tipo` are the door's (relations/save.ts
 * stampRelationLinkFields derives the type from the component's own
 * config_relation) — a builder that names a type keeps it, and a 'dd151' written
 * on a dd96 indexation portal is invisible to every type-keyed reader and
 * refused by the type-guarded unlink (RCZ-056, the RCY-045 class). Ratchet:
 * test/unit/mcp_link_type_native.test.ts.
 */
function conformLocatorValue(value: unknown): LinkTarget {
	const raw = (value ?? {}) as Record<string, unknown>;
	const sectionTipo = raw.section_tipo;
	const sectionId = Number(raw.section_id);
	if (typeof sectionTipo !== 'string' || !Number.isInteger(sectionId) || sectionId <= 0) {
		throw new DedaloError('request.invalid', {
			publicMessage: `A link field takes a locator value {section_tipo, section_id}; got ${JSON.stringify(value)}.`,
		});
	}
	return {
		section_tipo: assertValidTipo(sectionTipo, 'mcp.set_field.locator.section_tipo'),
		section_id: sectionId,
	};
}

/** One field as a write addresses it: its tipo, its model and the language slice written. */
interface FieldSlice {
	fieldTipo: string;
	model: string;
	lang: string;
}

/**
 * The slice a write of `fieldTipo` lands in.
 *
 * THE SESSION's data language, not a hardcoded 'lg-eng' (audit DATA-23): an
 * agent write that omits `lang` on a Spanish-working install used to attach
 * text to lg-eng — and the agent's own read-back defaulted lg-eng too, so the
 * wrong-language attach was self-consistent and invisible. currentDataLang()
 * is the request's (the assistant tool runs inside the API dispatch's
 * language scope) and the installation default outside a request.
 * A TRANSLITERABLE field (with_lang_versions / component_iri) keeps an
 * EXPLICIT lang (its per-language version) and defaults to its
 * lg-nolan base — the one instance-lang rule (resolver.ts elementLang).
 */
async function fieldSlice(fieldTipo: string, requested: string | undefined): Promise<FieldSlice> {
	const model = (await getModelByTipo(fieldTipo)) ?? '';
	const lang = (await getTranslatableByTipo(fieldTipo))
		? (requested ?? currentDataLang())
		: await elementLang(fieldTipo, model, {
				requested: requested ?? null,
				ambient: currentDataLang(),
			});
	return { fieldTipo, model, lang };
}

const isLinkField = (slice: FieldSlice): boolean =>
	getColumnNameByModel(slice.model) === LINK_COLUMN;

/** One entry of a save's changed_data. */
interface FieldChange {
	action: 'insert' | 'update' | 'set_data';
	id: number | string | null;
	value: unknown;
}

/**
 * A literal value as an item: an object is the item itself, a scalar the value of
 * the model's own shape — so what a call stores is what an exact search of the same
 * scalar finds (RDA-030: a date saved as `{value:'1933'}` was found by nothing, and
 * every find_or_create of it made one more record).
 */
async function literalItem(slice: FieldSlice, value: unknown): Promise<Record<string, unknown>> {
	if (value === null || value === undefined) {
		throw new DedaloError('request.invalid', {
			publicMessage: 'set_field needs a value (use remove to clear).',
		});
	}
	if (typeof value === 'object') return { ...(value as object) };
	return scalarItem(slice, value);
}

/** A scalar in the shape its model stores. */
async function scalarItem(slice: FieldSlice, value: unknown): Promise<Record<string, unknown>> {
	switch (slice.model) {
		case 'component_date':
			return { start: await scalarDate(slice.fieldTipo, value) };
		case 'component_iri':
			return { iri: value };
		case 'component_number':
			return { value: scalarNumber(value) };
		default:
			return { value };
	}
}

/** A numeric text as its number; anything else goes on to the save door's own refusal. */
function scalarNumber(value: unknown): unknown {
	const text = typeof value === 'string' ? value.trim() : '';
	return /^-?\d+(?:\.\d+)?$/.test(text) ? Number(text) : value;
}

/** The dd_date a date text spells, read by the search's own grammar (a duration has none). */
async function scalarDate(fieldTipo: string, value: unknown): Promise<Record<string, number>> {
	const mode = dateModeOf(await getEffectivePropertiesByTipo(fieldTipo));
	const parsed = mode === 'period' ? null : normalizeDateQ(String(value));
	if (parsed === null || parsed.op !== '') {
		throw new DedaloError('request.invalid', {
			publicMessage: `Field '${fieldTipo}' takes a date such as 1936, 1936-05 or 1936-05-03 (a duration: {period:{year,month,day}}).`,
		});
	}
	const { op: _comparison, ...fields } = parsed;
	return Object.fromEntries(
		Object.entries(fields).filter((entry): entry is [string, number] => entry[1] !== null),
	);
}

/**
 * A link value, its target proven reachable: linking demands scope on the TARGET
 * too — a user may only wire records they can reach (the search would never have
 * shown them the target).
 */
async function linkValue(
	principal: Principal,
	sectionTipo: string,
	slice: FieldSlice,
	value: unknown,
): Promise<LinkTarget> {
	const locator = conformLocatorValue(value);
	// SEC7-121: verify the target section is allowed by the link component's declared targets
	// BEFORE checking record existence/scope (prevents 1-bit off-target existence oracle).
	const targets = await resolveCallerTargets(slice.fieldTipo, sectionTipo);
	if (targets.length > 0 && !(await isTargetAllowed(targets, locator.section_tipo))) {
		throw new DedaloError('relation.insert_refused', {
			message: `Target section '${locator.section_tipo}' is not allowed for '${slice.fieldTipo}'`,
			coordinates: { reason: 'off_target', component_tipo: slice.fieldTipo },
		});
	}
	await assertTargetReachable(principal, locator.section_tipo, locator.section_id);
	return locator;
}

/** The change that ADDS `value` to the slice. */
async function appendChange(
	principal: Principal,
	sectionTipo: string,
	slice: FieldSlice,
	value: unknown,
): Promise<FieldChange> {
	const added = isLinkField(slice)
		? await linkValue(principal, sectionTipo, slice, value)
		: await literalItem(slice, value);
	return { action: 'insert', id: null, value: added };
}

/**
 * The change that REPLACES what the slice holds with `value`: the whole locator
 * list of a link field; ONLY the requested language's item of a literal
 * (translations survive), an insert when that language holds none.
 */
async function replaceChange(
	principal: Principal,
	record: { sectionTipo: string; sectionId: number },
	slice: FieldSlice,
	value: unknown,
): Promise<FieldChange> {
	if (isLinkField(slice)) {
		return {
			action: 'set_data',
			id: null,
			value: [await linkValue(principal, record.sectionTipo, slice, value)],
		};
	}
	const item = await literalItem(slice, value);
	const existing = await sliceItem(record, slice);
	return existing?.id === undefined
		? { action: 'insert', id: null, value: item }
		: {
				action: 'update',
				id: existing.id,
				value: { ...item, id: existing.id, lang: slice.lang },
			};
}

/**
 * The item a replace overwrites. It lives in the SLICE the save writes: a field
 * whose value is lang-sliced (translatable, or a transliterable — every
 * component_iri, any with_lang_versions component; resolver.ts
 * savesInRequestLang) matches ONLY an item of the requested lang. A
 * transliterable's lg-nolan base is never the item to replace in its lg-ell
 * version: the update would carry the base's id into the lg-ell slice, find no
 * such id there and append — a second version instead of a replaced one. A plain
 * non-translatable has one slice (lg-nolan): any stored item is it.
 */
async function sliceItem(
	record: { sectionTipo: string; sectionId: number },
	slice: FieldSlice,
): Promise<{ id?: number | string } | undefined> {
	const { fieldTipo, model, lang } = slice;
	const items = await currentItems(record.sectionTipo, record.sectionId, fieldTipo, model);
	const sliced = await savesInRequestLang(fieldTipo, model);
	return items.find((entry) =>
		sliced ? (entry as { lang?: string } | null)?.lang === lang : entry !== null,
	) as { id?: number | string } | undefined;
}

/** Run one field's changes through the human save engine, as ONE save. */
async function saveField(
	principal: Principal,
	record: { sectionTipo: string; sectionId: number },
	slice: FieldSlice,
	changedData: FieldChange[],
): Promise<unknown> {
	const { saveComponentData } = await import('../../../core/section/record/save_component.ts');
	const outcome = await saveComponentData({
		componentTipo: slice.fieldTipo,
		sectionTipo: record.sectionTipo,
		sectionId: record.sectionId,
		lang: slice.lang,
		changedData,
		userId: principal.userId,
		principal,
	});
	if (!outcome.ok) {
		throw new DedaloError('request.invalid', { publicMessage: outcome.message ?? 'save failed' });
	}
	return outcome.data;
}

/**
 * Set one field of a record, by tipo or human label. Model-dispatched:
 * literal components take a scalar value (an {id?, lang?, value} item is
 * built), link components take a locator {section_tipo, section_id}.
 * `mode:'append'` (default) adds; `mode:'replace'` overwrites — for literals
 * only the requested language's item, for link fields the whole locator list.
 */
export async function setField(
	principal: Principal,
	input: {
		section_tipo: string;
		section_id: number;
		field: string;
		value?: unknown;
		lang?: string;
		mode?: 'append' | 'replace';
	},
): Promise<{ section_tipo: string; section_id: number; tipo: string; data: unknown }> {
	const sectionTipo = assertValidTipo(input.section_tipo, 'mcp.set_field.section_tipo');
	// SEC7-125: verify section read grant before resolving field labels.
	if ((await getPermissions(principal, sectionTipo, sectionTipo)) < 1) {
		throw new DedaloError('perm.denied', {
			message: `Section is out of the user scope (${sectionTipo})`,
			coordinates: { section_tipo: sectionTipo },
		});
	}
	const fieldTipo = await resolveFieldReference(sectionTipo, input.field);
	const { sectionId } = await authorizeWrite(
		principal,
		{ section_tipo: sectionTipo, component_tipo: fieldTipo, section_id: input.section_id },
		'mcp.set_field',
	);
	const slice = await fieldSlice(fieldTipo, input.lang);
	const record = { sectionTipo, sectionId };
	const change =
		input.mode === 'replace'
			? await replaceChange(principal, record, slice, input.value)
			: await appendChange(principal, sectionTipo, slice, input.value);
	chargeSaves([[input.value]]);
	const data = await saveField(principal, record, slice, [change]);
	return { section_tipo: sectionTipo, section_id: sectionId, tipo: fieldTipo, data };
}

/** Link an existing record through a link field (append semantics). */
export async function portalLink(
	principal: Principal,
	input: {
		section_tipo: string;
		section_id: number;
		field: string;
		target: { section_tipo: string; section_id: number };
	},
): Promise<{ linked: boolean; tipo: string; data: unknown }> {
	const result = await setField(principal, {
		section_tipo: input.section_tipo,
		section_id: input.section_id,
		field: input.field,
		value: input.target,
		mode: 'append',
	});
	return { linked: true, tipo: result.tipo, data: result.data };
}

/** Remove one locator from a link field (the human delete_locator action). */
export async function portalUnlink(
	principal: Principal,
	input: {
		section_tipo: string;
		section_id: number;
		field: string;
		target: { section_tipo: string; section_id: number };
	},
): Promise<{ unlinked: boolean; tipo: string }> {
	const sectionTipo = assertValidTipo(input.section_tipo, 'mcp.unlink.section_tipo');
	const fieldTipo = await resolveFieldReference(sectionTipo, input.field);
	const { sectionId } = await authorizeWrite(
		principal,
		{ section_tipo: sectionTipo, component_tipo: fieldTipo, section_id: input.section_id },
		'mcp.portal_unlink',
	);

	// compareLocators is STRICT on any property present on one side only (the
	// stored locator carries its allocated item id) — so resolve the exact
	// stored locator for the target and send THAT, like the human client does
	// with the rendered value.
	const targetSection = assertValidTipo(
		input.target.section_tipo,
		'mcp.unlink.target.section_tipo',
	);
	const targetId = Math.floor(input.target.section_id);
	const model = (await getModelByTipo(fieldTipo)) ?? '';
	// Match on the target locator via the canonical locator law (loose-numeric
	// section_id: a stored '05' matches 5), restricted to the two identity
	// properties — never an inline === (S2-04/DEC-21 ratchet).
	const target = { section_tipo: targetSection, section_id: targetId };
	const stored = (await currentItems(sectionTipo, sectionId, fieldTipo, model)).find((item) =>
		compareLocators(item as Locator, target as Locator, ['section_tipo', 'section_id']),
	);
	if (stored === undefined) {
		throw new DedaloError('resource.not_found', {
			publicMessage: `No locator to (${targetSection}/${targetId}) on ${fieldTipo}.`,
		});
	}

	const outcome = await deletePortalLocator(
		principal,
		{ tipo: fieldTipo, section_tipo: sectionTipo, section_id: sectionId },
		{ locator: stored as Record<string, unknown> },
	);
	// A refusal (missing address, level < 2) now THROWS out of deletePortalLocator
	// as a typed DedaloError — the MCP envelope converts it, so the former
	// `errors[]` re-wrap is gone with the legacy shape.
	return { unlinked: outcome.removed > 0, tipo: fieldTipo };
}

/**
 * Find-or-create — the entity-dedup primitive: exact-match search on the
 * `match` fields; exactly one hit returns it (nothing written, `set` is NOT
 * applied to found records); no hit creates the record and fills match+set;
 * several hits fail with `ambiguous_match` + candidates (the model refines or
 * picks one explicitly).
 */
export async function findOrCreate(
	principal: Principal,
	input: {
		section_tipo: string;
		match: { field: string; value: string; lang?: string }[];
		set?: { field: string; value?: unknown; lang?: string }[];
	},
): Promise<{ section_tipo: string; section_id: number; created: boolean }> {
	const sectionTipo = assertValidTipo(input.section_tipo, 'mcp.find_or_create.section_tipo');
	if (input.match.length === 0) {
		throw new DedaloError('request.invalid', {
			publicMessage: 'find_or_create needs at least one match field.',
		});
	}

	const existing = await findExactMatch(principal, sectionTipo, input.match);
	if (existing !== null) return { ...existing, created: false };

	// No hit: create + fill (match fields first — they define the identity).
	//
	// AUTHORIZED BEFORE THE EFFECT, ATOMIC AFTER IT (closure Step 3 review r8).
	// The create used to be authorized on the section level alone and the fills
	// judged one by one AFTER the record existed: a caller holding the section
	// at 2 but a match field at 0 (or whose new record fell outside their scope)
	// left an empty record behind on every call. Now:
	//   1. the CREATE PREDICATE (T0-2 / D4: the section ≥ 2 AND its button_new
	//      ≥ 2 — write_door.ts authorizeRecordCreate), then EVERY match/set
	//      field's (section, component) pair at write level — before anything is
	//      written;
	//   2. the create and every fill run in ONE transaction, so a fill the full
	//      write door still refuses (the scope of the new record, a link target
	//      out of reach, a value the engine rejects) rolls the create back.
	{
		const { authorizeRecordCreate } = await import('../../../core/security/write_door.ts');
		await authorizeRecordCreate(principal, sectionTipo, { door: 'mcp.find_or_create' });
	}
	const fills = await planFills(principal, sectionTipo, [...input.match, ...(input.set ?? [])]);
	chargeSaves(fills.map((fill) => fill.values));
	const { acquireNodeLock, withTransaction } = await import('../../../core/db/postgres.ts');
	const { createSectionRecord } = await import('../../../core/section/record/create_record.ts');
	const outcome = await withTransaction(async () => {
		// THE FIND IS RE-ASKED UNDER A LOCK (review-diff 2026-10-21). The search above
		// ran outside any lock, so two concurrent calls with the same match both
		// missed and both created. The miss path is serialized per SECTION
		// (acquireNodeLock — a section-wide key, never a hash of the match values: a
		// key finer than the search's own equality (f_unaccent) would let two
		// equal values take different locks), then searched again: a record a
		// concurrent call created meanwhile is returned (or named ambiguous), never
		// duplicated.
		await acquireNodeLock(sectionTipo, 'mcp_find_or_create');
		const raced = await findExactMatch(principal, sectionTipo, input.match);
		if (raced !== null) return { ...raced, created: false };
		const createdId = await createSectionRecord(sectionTipo, principal.userId);
		for (const fill of fills) await appendFill(principal, sectionTipo, createdId, fill);
		return { section_tipo: sectionTipo, section_id: createdId, created: true };
	});
	return outcome;
}

/** One field slice of a record to create, with every value the rules give it. */
interface FieldFill extends FieldSlice {
	values: unknown[];
}

/** One `match` / `set` rule of find_or_create. */
interface FillRule {
	field: string;
	value?: unknown;
	lang?: string;
}

/**
 * The rules as the saves they become: ONE per (field, language), in first-named
 * order (match fields first), each field's (section, component) pair authorized
 * at write level. Rules that name the same slice are one batch of one save, so
 * k of them cost one row write and one Time Machine row (and the save's own
 * change-weight charge), not k of each with a growing value (RCZ-058).
 */
async function planFills(
	principal: Principal,
	sectionTipo: string,
	rules: readonly FillRule[],
): Promise<FieldFill[]> {
	const tipos = new Map<string, string>(); // a reference is resolved and authorized once
	const fills = new Map<string, FieldFill>();
	if ((await getPermissions(principal, sectionTipo, sectionTipo)) < 1) {
		throw new DedaloError('perm.denied', {
			message: `Section is out of the user scope (${sectionTipo})`,
			coordinates: { section_tipo: sectionTipo },
		});
	}
	for (const rule of rules) {
		let fieldTipo = tipos.get(rule.field);
		if (fieldTipo === undefined) {
			fieldTipo = await resolveFieldReference(sectionTipo, rule.field);
			await authorizeSectionWrite(
				principal,
				{ section_tipo: sectionTipo, tipo: fieldTipo },
				'mcp.find_or_create.field',
			);
			tipos.set(rule.field, fieldTipo);
		}
		const slice = await fieldSlice(fieldTipo, rule.lang);
		const key = `${fieldTipo} ${slice.lang}`;
		const fill = fills.get(key) ?? { ...slice, values: [] };
		fill.values.push(rule.value);
		fills.set(key, fill);
	}
	return [...fills.values()];
}

/** Append one fill's values to the record just created, through the full write door. */
async function appendFill(
	principal: Principal,
	sectionTipo: string,
	createdId: number,
	fill: FieldFill,
): Promise<void> {
	const { sectionId } = await authorizeWrite(
		principal,
		{ section_tipo: sectionTipo, component_tipo: fill.fieldTipo, section_id: createdId },
		'mcp.set_field',
	);
	const changes: FieldChange[] = [];
	for (const value of fill.values)
		changes.push(await appendChange(principal, sectionTipo, fill, value));
	await saveField(principal, { sectionTipo, sectionId }, fill, changes);
}

/**
 * The ONE record whose `match` fields equal the given values (exact search — a date at
 * its own precision, `1936` is no day of 1936; principal-scoped), null when none; several THROW `mcp.ambiguous_match` with the
 * candidates (the model refines or picks one explicitly).
 */
async function findExactMatch(
	principal: Principal,
	sectionTipo: string,
	match: { field: string; value: string; lang?: string }[],
): Promise<{ section_tipo: string; section_id: number } | null> {
	const found = await searchRecords(principal, {
		section_tipo: sectionTipo,
		filter: {
			and: match.map((rule) => ({
				field: rule.field,
				op: 'identical' as const,
				value: rule.value,
				lang: rule.lang,
			})),
		},
		limit: 5,
	});
	const hits = found.data.hits;
	if (hits.length > 1) {
		throw new DedaloError('mcp.ambiguous_match', {
			publicMessage: `${hits.length} records match in '${sectionTipo}'.`,
			extend: {
				candidates: hits,
			},
		});
	}
	const hit = hits[0] as { section_tipo: string; section_id: number } | undefined;
	return hit === undefined ? null : { section_tipo: hit.section_tipo, section_id: hit.section_id };
}

/** Duplicate a record including its component values (same engines gates). */
export async function duplicateRecord(
	principal: Principal,
	input: { section_tipo: string; section_id: number },
): Promise<{ section_tipo: string; section_id: number }> {
	const sectionTipo = assertValidTipo(input.section_tipo, 'mcp.duplicate.section_tipo');
	// Section-level gate on a section-level operation: the own-record rule is
	// per-COMPONENT, so it has nothing to say about a whole-record duplicate.
	const grant = await authorizeSectionRecordWrite(
		principal,
		{ section_tipo: sectionTipo, section_id: input.section_id },
		'mcp.duplicate',
	);
	// …and a duplicate BIRTHS a record: the New-button predicate (T0-2 / D4), as at
	// the core duplicate door.
	{
		const { authorizeRecordCreate } = await import('../../../core/security/write_door.ts');
		await authorizeRecordCreate(principal, sectionTipo, { door: 'mcp.duplicate' });
	}
	const { duplicateSectionRecord } = await import(
		'../../../core/section/record/duplicate_record.ts'
	);
	const newId = await duplicateSectionRecord(grant.sectionTipo, grant.sectionId, principal.userId);
	return { section_tipo: sectionTipo, section_id: newId };
}

// ---------------------------------------------------------------------------
// Specs
// ---------------------------------------------------------------------------

const targetShape = z.object({
	section_tipo: z.string().describe('Target record section tipo.'),
	section_id: z.number().describe('Target record id.'),
});

export const FIELDS_WRITE_SPECS: ToolSpec[] = [
	defineTool({
		name: 'dedalo_set_field',
		title: 'Set a field',
		description:
			'Set one field of a record by tipo or human label. Literal fields take ' +
			'a scalar value; link fields take a locator {section_tipo, section_id}. ' +
			'mode "append" (default) adds; "replace" overwrites (literals: only the ' +
			'given language; link fields: the whole locator list).',
		tier: 'agent',
		write: true,
		activity: { what: 'SAVE' },
		annotations: {
			readOnlyHint: false,
			// mode 'replace' overwrites a literal's item and a link field's WHOLE
			// locator list (RCZ-177, the DATA-06 rule: the hint is what a host
			// consults before asking a human to confirm).
			destructiveHint: true,
			idempotentHint: false,
			openWorldHint: false,
		},
		inputShape: {
			section_tipo: z.string().describe('The record section tipo.'),
			section_id: z.number().describe('The record id.'),
			field: z.string().describe('Field tipo (e.g. "rsc85") or human label (e.g. "Name").'),
			value: z
				.unknown()
				.describe('Scalar for literal fields; {section_tipo, section_id} for link fields.'),
			lang: toolLang()
				.optional()
				.describe("Language for translatable literals (default: the session's data language)."),
			mode: z.enum(['append', 'replace']).optional().describe('Default "append".'),
		},
		handler: setField,
	}),
	defineTool({
		name: 'dedalo_portal_link',
		title: 'Link a record',
		description:
			'Link an existing record through a link field (portal/relation) of a ' +
			'host record — append semantics; the configured user must be able to ' +
			'reach BOTH records.',
		tier: 'agent',
		write: true,
		activity: { what: 'SAVE' },
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		},
		inputShape: {
			section_tipo: z.string().describe('Host record section tipo.'),
			section_id: z.number().describe('Host record id.'),
			field: z.string().describe('The link field (tipo or label), e.g. "Informant".'),
			target: targetShape,
		},
		handler: portalLink,
	}),
	defineTool({
		name: 'dedalo_portal_unlink',
		title: 'Unlink a record',
		description:
			'Remove one locator from a link field of a record (the linked record ' +
			'itself is untouched).',
		tier: 'agent',
		write: true,
		activity: {
			what: 'SAVE',
			wrote: (result) => (result as { unlinked?: unknown }).unlinked === true,
		},
		annotations: {
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: false,
		},
		inputShape: {
			section_tipo: z.string().describe('Host record section tipo.'),
			section_id: z.number().describe('Host record id.'),
			field: z.string().describe('The link field (tipo or label).'),
			target: targetShape,
		},
		handler: portalUnlink,
	}),
	defineTool({
		name: 'dedalo_find_or_create',
		title: 'Find or create a record',
		description:
			'Dedup primitive: exact-match the `match` fields (a date matches the year, month ' +
			'or day it names); one hit returns it ' +
			'(set is NOT applied), none creates the record and fills match+set, ' +
			'several fail with ambiguous_match + candidates. Use this for extracted ' +
			'entities (people, places) so they are never duplicated.',
		tier: 'agent',
		write: true,
		// NEW is the engine's; the `set` values written into it are this row.
		activity: {
			what: 'SAVE',
			wrote: (result) => (result as { created?: unknown }).created === true,
		},
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		inputShape: {
			section_tipo: z.string().describe('The section to find/create in, e.g. People.'),
			match: z
				.array(
					z.object({
						field: z.string().describe('Field tipo or label.'),
						value: z.string().describe('Exact value to match.'),
						lang: toolLang().optional(),
					}),
				)
				.min(1)
				// bounded as the filter clauses it becomes (RCZ-024)
				.max(SCALAR_BOUNDS.sqoClauses)
				.describe('Identity fields (e.g. Name + Surname).'),
			set: z
				.array(
					z.object({
						field: z.string(),
						value: z.unknown(),
						lang: toolLang().optional(),
					}),
				)
				.max(SCALAR_BOUNDS.sqoClauses)
				.optional()
				.describe('Extra fields filled ONLY when the record is created.'),
		},
		handler: findOrCreate,
	}),
	defineTool({
		name: 'dedalo_duplicate_record',
		title: 'Duplicate a record',
		description: 'Copy a record including its component values; returns the new section_id.',
		tier: 'primitive',
		write: true,
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		},
		inputShape: {
			section_tipo: z.string().describe('The record section tipo.'),
			section_id: z.number().describe('The record id to copy.'),
		},
		handler: duplicateRecord,
	}),
];
