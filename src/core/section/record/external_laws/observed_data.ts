import { isObjectLike } from '../../../concepts/guards.ts';
/**
 * SUB-LAW (a) — SET OBSERVED DATA (PHP set_data_external, frozen
 * class.component_relation_common.php:1793-1846): the mirror is derived from
 * ANOTHER component of the SAME record — the first `set_observed_data` ddo.
 *
 *   fn 'get_locators_of_tags' — the locators inside the ddo TEXT's tags (a
 *       coin legend's svg symbols: numisdata195 → numisdata563; the suite twin
 *       test6263 → test6380). PHP class.component_text_area.php:295-330.
 *   fn 'copy' — PHP's no-`perform` branch (:1828): the ddo's own relation bag
 *       copied verbatim. No shipped or fixture node uses it; ported, not
 *       refused (owner ruling 2026-10-30), and only for a RELATION ddo — a
 *       literal component's {id,lang,value} items are not locators.
 *
 * THE LANG RULE (owner ruling Q4, a WC-ledgered divergence): PHP read only
 * `data[0].value` of the data lang (DEDALO_DATA_LANG for a translatable ddo),
 * so the stored mirror depended on WHO saved last. The mirror is
 * lang-agnostic relation data, so TS reads the UNION of every stored lang, in
 * a fixed lang order — lg-nolan, then the main data lang
 * (config.lang.dataLangDefault), then the remaining langs sorted — and, within
 * one text, DOCUMENT order (the order the user wrote or arranged the symbols
 * in). Dedup is first occurrence. The live legends are stored lg-nolan
 * (numisdata195 on numisdata41/4732), so the union equals PHP's read there.
 *
 * THE GONE-RECORD RULE (the same rule as source_overwrite's dangling pointer):
 * a tag whose record no longer exists contributes nothing. The delete door
 * strips the deleted record's locator from every relation slot, this one
 * included, but leaves the text (and its tag) alone — without the rule the
 * next recompute (a text save, a refresh, a reconcile) wrote the dead locator
 * back. Existence is read in ONE query per target table (no per-tag round
 * trip; the EXACT (section_tipo, section_id) pairs as one JSON recordset — two
 * IN lists returned, and locked, their cross product: RCZ-088), under the T1-19
 * LOCK LAW (section_record/locator_targets.ts — RCY-143) judged at RECORD level
 * (RCZ-097): a tag record the owner row references in NO relation key is ADDED
 * and is read `FOR KEY SHARE` (a concurrent delete either waits for the
 * recompute's COMMIT — its inverse search then sees the new locator and strips
 * it — or goes first, and the tag is gone); a tag record the owner ALREADY
 * references in ANY relation key (the mirror, or another portal of the same
 * record) is KEPT and is read unlocked — the delete's inverse search finds the
 * owner and waits for its row, and a lock on the tag taken after that row is
 * the inverted order that deadlocked (40P01) against the delete. RESIDUAL,
 * stated: a tag kept through ANOTHER key that a concurrent delete removes
 * between its inverse search and this recompute's COMMIT is copied into the
 * mirror, and the delete strips only the keys its search found — the mirror
 * holds a dangling locator until its next recompute (this gone-record rule
 * drops it; observer_reconcile heals it) — the cost of no deadlock. KEY SHARE
 * never waits on a save of the tag record (FOR NO KEY UPDATE). A tag naming a section with no matrix table is unanswerable — a
 * defect (drops withheld), never silently "gone". `copy` is untouched: its
 * input is a relation bag, which the delete door strips itself.
 *
 * The order is part of the value (merge order 'desired'; these portals are
 * `source.mode` external, never user-sortable). No freeze (PHP had none).
 * A missing ddo node, or a ddo of the wrong storage for its function, is a
 * DEFECT (the law is unanswerable → the kernel withholds drops); an empty
 * text is simply `[]`. `dependencies()` is `[]` (critique 11): the self edge
 * on the ddo is already declared in `observe`.
 */

import { config } from '../../../../config/config.ts';
import { incrementCounter } from '../../../api/counter_store.ts';
import {
	extractTagLocators,
	type TagLocator,
} from '../../../components/component_text_area/tag_grammar.ts';
import { encodeForJsonb } from '../../../db/json_codec.ts';
import { sql } from '../../../db/postgres.ts';
import { getMatrixTableFromTipo, getModelByTipo, getNode } from '../../../ontology/resolver.ts';
import { fitsInt4Id } from '../../../search/int4_id.ts';
import type {
	CandidateScope,
	DesiredLocator,
	ExternalValueLaw,
	LawComputeContext,
	LawComputeResult,
	ObservedDataLaw,
	StoredLocator,
} from './types.ts';
import { EXTERNAL_LAW_ORDER } from './types.ts';

/** The no-lang lang (relation data, untranslatable literals). */
const NOLAN = 'lg-nolan';

/**
 * The fixed lang order of the union (see the header): lg-nolan, the main data
 * lang, the rest sorted by code point. Deduplicated; pure.
 */
export function orderTextLangs(langs: readonly string[], mainLang: string): string[] {
	const present = [...new Set(langs)];
	const head = [NOLAN, mainLang].filter(
		(lang, at, list) => present.includes(lang) && list.indexOf(lang) === at,
	);
	const rest = present.filter((lang) => !head.includes(lang)).sort();
	return [...head, ...rest];
}

/** One stored text item (component_text_area's `string` column shape). */
export interface StoredTextItem {
	lang?: unknown;
	value?: unknown;
}

/**
 * The tag locators across every stored lang of one text (pure): langs in
 * orderTextLangs order, items of a lang in stored order, each text in
 * document order, first occurrence wins (key-order-independent identity, like
 * extractTagLocators within one text). An item without a string lang reads
 * as lg-nolan; a non-string value holds no tags.
 */
export function tagLocatorsAcrossLangs(
	items: readonly StoredTextItem[],
	tags: readonly string[],
	mainLang: string,
): TagLocator[] {
	const langOf = (item: StoredTextItem): string =>
		typeof item.lang === 'string' && item.lang !== '' ? item.lang : NOLAN;
	const textItems = items.filter(isObjectLike);
	const locators: TagLocator[] = [];
	// A Set (RCX-105: the array scan was O(n²) on a text with ~80k distinct tags).
	const seen = new Set<string>();
	// Items grouped by lang ONCE: walking every item per lang was O(langs × items).
	const itemsByLang = groupItemsByLang(textItems, langOf);
	for (const lang of orderTextLangs(textItems.map(langOf), mainLang)) {
		for (const item of itemsByLang.get(lang) ?? []) {
			if (typeof item.value !== 'string') continue;
			appendNewLocators(locators, seen, extractTagLocators(item.value, tags));
		}
	}
	return locators;
}

/** The items of each lang, in their original order. */
function groupItemsByLang(
	items: readonly StoredTextItem[],
	langOf: (item: StoredTextItem) => string,
): Map<string, StoredTextItem[]> {
	const byLang = new Map<string, StoredTextItem[]>();
	for (const item of items) {
		const lang = langOf(item);
		const bucket = byLang.get(lang);
		if (bucket === undefined) byLang.set(lang, [item]);
		else bucket.push(item);
	}
	return byLang;
}

/** Appends each locator not seen yet (key-order-independent identity), in place. */
function appendNewLocators(
	locators: TagLocator[],
	seen: Set<string>,
	extracted: readonly TagLocator[],
): void {
	for (const locator of extracted) {
		const identity = JSON.stringify(
			Object.keys(locator)
				.sort()
				.map((key) => [key, locator[key]]),
		);
		if (seen.has(identity)) continue;
		seen.add(identity);
		locators.push(locator);
	}
}

/** The storage the ddo must have for the law's function. */
function requiredColumn(law: ObservedDataLaw): 'string' | 'relation' {
	return law.fn === 'copy' ? 'relation' : 'string';
}

/**
 * The ddo's storage column, or the defect that makes the law unanswerable.
 * The component registry is loaded first: getModelByTipo's alias resolution
 * needs its lookup registered (standalone scripts — the reconciler — reach
 * here without the server's preload).
 */
async function ddoColumn(law: ObservedDataLaw): Promise<{ column: string } | { defect: string }> {
	if ((await getNode(law.ddoTipo)) === null) {
		return { defect: `observed_data_node_missing:${law.ddoTipo}` };
	}
	const { getComponentModel } = await import('../../../components/registry.ts');
	const model = await getModelByTipo(law.ddoTipo);
	const column = model === null ? undefined : getComponentModel(model)?.column;
	if (column !== requiredColumn(law)) {
		return {
			defect: `observed_data_storage_mismatch:${law.ddoTipo}:${String(column)}≠${requiredColumn(law)}`,
		};
	}
	return { column };
}

/** The target row as the law reads it: the mirror, its index and the ddo's value. */
interface ObservedDataRow {
	bag: StoredLocator[] | null;
	idx: unknown;
	src: unknown;
	/** Every record the row references in ANY relation key, as [section_tipo, section_id] (locked reads only — RCZ-097). */
	refs: [unknown, unknown][] | null;
}

/**
 * The records the owner row references across EVERY relation key (the T1-19
 * law's "kept" is the record's, not the mirror key's — RCZ-097), read in the
 * same statement and under the same lock as the row. A non-array key or a
 * non-object item contributes nothing.
 */
const OWNER_REFERENCES_SELECT = `(SELECT jsonb_agg(DISTINCT jsonb_build_array(item->>'section_tipo', item->>'section_id'))
	FROM jsonb_each(COALESCE(relation, '{}'::jsonb)) AS slot(key, value)
	CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(slot.value) = 'array' THEN slot.value ELSE '[]'::jsonb END) AS item
	WHERE jsonb_typeof(item) = 'object')`;

/**
 * The source component lives on the SAME row: one read, one lock. The column
 * name is one of two literals (requiredColumn), never ontology text; an
 * unanswerable ddo reads no source at all.
 */
async function readObservedDataRow(
	law: ObservedDataLaw,
	context: LawComputeContext,
	readsSource: boolean,
): Promise<ObservedDataRow | undefined> {
	const { targetSection, targetId, table, lock } = context;
	const sourceSelect = readsSource ? `"${requiredColumn(law)}"->$4` : 'NULL';
	const refsSelect = readsSource && lock ? OWNER_REFERENCES_SELECT : 'NULL';
	const params = [targetSection, targetId, law.observerTipo];
	if (readsSource) params.push(law.ddoTipo);
	const rows = (await sql.unsafe(
		`SELECT relation->$3 AS bag, relation_search->$3 AS idx, ${sourceSelect} AS src, ${refsSelect} AS refs FROM "${table}" WHERE section_tipo = $1 AND section_id = $2${lock ? ' FOR NO KEY UPDATE' : ''}`,
		params,
	)) as ObservedDataRow[];
	return rows[0];
}

/** The desired set from the ddo's stored value: its relation bag (copy) or its tag locators. */
function desiredFromSource(law: ObservedDataLaw, source: unknown): DesiredLocator[] {
	const items = Array.isArray(source) ? source : [];
	if (law.fn === 'copy') {
		return items.filter(isObjectLike) as DesiredLocator[];
	}
	return (
		tagLocatorsAcrossLangs(
			items as StoredTextItem[],
			law.tags,
			// lang-law-exempt(observed_data.lang_order): the stored mirror is lang-agnostic (header, THE LANG RULE) — the union's lang ORDER is fixed by the install main data lang so the mirror never depends on who saved last; a request lang here would reintroduce exactly that
			config.lang.dataLangDefault,
		) as unknown as DesiredLocator[]
	).map(projectTagLocator);
}

/**
 * THE TAG PROJECTION (RCX-259): a tag payload is TEXT the editor typed, so only
 * its address reaches the mirror — `{section_tipo, section_id, component_tipo}`.
 * Every other key (`type`, `tag_id`, `section_top_*` …) is dropped and the item
 * takes the observer's own relation type (the merge's fallbackType): kept, a
 * payload `type: 'dd96'` forged an indexation edge in matrix_relation_index that
 * no indexation component holds and no UI could remove.
 */
function projectTagLocator(locator: DesiredLocator): DesiredLocator {
	const { section_tipo, section_id, component_tipo } = locator;
	return typeof component_tipo === 'string'
		? { section_tipo, section_id, component_tipo }
		: { section_tipo, section_id };
}

/**
 * The tag locators addressed at a section the mirror component declares as a
 * target (the save door's gate 1, `isTargetAllowed`, same predicate); the rest
 * are named for the log. A mirror with no declared target keeps them all — the
 * gate's own declared exemption.
 */
export async function keepDeclaredTargets(
	law: ObservedDataLaw,
	hostSection: string,
	locators: readonly DesiredLocator[],
): Promise<{ kept: DesiredLocator[]; offTarget: string[] }> {
	const { isTargetAllowed, resolveCallerTargets } = await import(
		'../../../relations/picker_constraint.ts'
	);
	const targets = await resolveCallerTargets(law.observerTipo, hostSection);
	const kept: DesiredLocator[] = [];
	const offTarget = new Set<string>();
	for (const locator of locators) {
		if (await isTargetAllowed(targets, String(locator.section_tipo))) kept.push(locator);
		else offTarget.add(String(locator.section_tipo));
	}
	return { kept, offTarget: [...offTarget] };
}

/** A section tipo safe to inline in a Postgres array literal (a resolved ontology tipo). */
const ARRAY_SAFE_TIPO = /^[a-z][a-z0-9_]*$/i;

/** Strict base-10 integer record address (SEC7-107): never coerce '05', ' 5 ', '5.0', '0x5'. */
const STRICT_CANONICAL_INT_RE = /^(-?[1-9][0-9]*|0)$/;

function validInt4RecordId(value: number): number | null {
	return Number.isSafeInteger(value) && fitsInt4Id(value) ? value : null;
}

function strictRecordId(value: unknown): number | null {
	if (typeof value === 'number') return validInt4RecordId(value);
	if (typeof value === 'string' && STRICT_CANONICAL_INT_RE.test(value)) {
		return validInt4RecordId(Number(value));
	}
	return null;
}

/** The existence key of one record: `section_tipo|section_id` (non-address -> distinct raw tag). */
function recordKey(sectionTipo: unknown, sectionId: unknown): string {
	const strict = strictRecordId(sectionId);
	return strict !== null
		? `${String(sectionTipo)}|${strict}`
		: `${String(sectionTipo)}|raw:${typeof sectionId}:${String(sectionId)}`;
}

/** The exact records to probe in one matrix table, keyed by recordKey (dedup). */
interface TableProbe {
	pairs: Map<string, { section_tipo: string; section_id: number }>;
}

/**
 * The matrix table a tag locator's section lives in; `null` when the tipo is
 * unsafe to inline in an array literal (no resolved table can have one) or
 * resolves to no table.
 */
async function locatorTable(sectionTipo: string): Promise<string | null> {
	if (!ARRAY_SAFE_TIPO.test(sectionTipo)) return null;
	return await getMatrixTableFromTipo(sectionTipo);
}

/**
 * Groups the locators by target table (one existence query per table). Every
 * section whose table does not resolve is a defect, recorded once each.
 */
async function groupLocatorsByTable(
	locators: readonly DesiredLocator[],
): Promise<{ byTable: Map<string, TableProbe>; defects: string[] }> {
	const byTable = new Map<string, TableProbe>();
	const defects: string[] = [];
	for (const locator of locators) {
		const sectionTipo = String(locator.section_tipo);
		const table = await locatorTable(sectionTipo);
		if (table === null) {
			const defect = `observed_data_tag_table_unresolved:${sectionTipo}`;
			if (!defects.includes(defect)) defects.push(defect);
			continue;
		}
		const sectionId = strictRecordId(locator.section_id);
		if (sectionId === null) continue;
		const group = byTable.get(table) ?? { pairs: new Map() };
		group.pairs.set(recordKey(sectionTipo, sectionId), {
			section_tipo: sectionTipo,
			section_id: sectionId,
		});
		byTable.set(table, group);
	}
	return { byTable, defects };
}

/**
 * The existence keys (recordKey) of the probed records present in one table.
 * Ids that are not int4 integers can match no row and are left out; `lock` takes FOR KEY SHARE
 * on the rows found — ADDED tags only (see the header: the T1-19 lock law). The
 * EXACT pairs join as one recordset (RCZ-088, the RCY-147 door): two IN lists
 * matched — and locked — every tipo × id combination, a KEPT tag's record
 * (inverted order) and unrelated records among them.
 */
async function existingKeysInTable(
	table: string,
	{ pairs }: TableProbe,
	lock: boolean,
): Promise<string[]> {
	// The int4 law (RCX-106): an id the column cannot hold names no row, and
	// casting it threw 22003 inside every recompute of the mirror for good.
	const bound = [...pairs.values()].filter(
		(pair) => Number.isSafeInteger(pair.section_id) && fitsInt4Id(pair.section_id),
	);
	if (bound.length === 0) return [];
	const rows = (await sql.unsafe(
		`SELECT section_tipo, section_id FROM "${table}"
		 WHERE (section_tipo, section_id) IN (
		   SELECT pair.section_tipo, pair.section_id
		   FROM jsonb_to_recordset($1::text::jsonb) AS pair(section_tipo text, section_id int))
		 ORDER BY section_tipo, section_id${lock ? ' FOR KEY SHARE' : ''}`,
		[encodeForJsonb(bound)],
	)) as { section_tipo: string; section_id: number }[];
	return rows.map((row) => recordKey(row.section_tipo, row.section_id));
}

/**
 * The GONE-RECORD RULE (see the header): keeps the tag locators whose record
 * exists, in order. One existence query per target table; a section without a
 * matrix table (or an unsafe tipo, which no resolved table can have) makes the
 * whole answer a defect.
 */
async function keepExistingRecords(
	locators: readonly DesiredLocator[],
	lock: boolean,
	heldKeys: ReadonlySet<string>,
): Promise<{ kept: DesiredLocator[]; defects: string[] }> {
	const { defects } = await groupLocatorsByTable(locators);
	if (defects.length > 0) return { kept: [], defects };
	const isHeld = (locator: DesiredLocator) =>
		heldKeys.has(recordKey(locator.section_tipo, locator.section_id));
	// KEPT tags unlocked, ADDED tags under KEY SHARE (the T1-19 lock law — header).
	const existing = new Set([
		...(await existingKeys(locators.filter(isHeld), false)),
		...(await existingKeys(
			locators.filter((locator) => !isHeld(locator)),
			lock,
		)),
	]);
	return {
		kept: locators.filter((locator) =>
			existing.has(recordKey(locator.section_tipo, locator.section_id)),
		),
		defects: [],
	};
}

/**
 * The records the owner already references (recordKey): every relation key's
 * (RCZ-097, read under the owner's lock), plus the mirror bag itself.
 */
function ownerHeldKeys(row: ObservedDataRow): Set<string> {
	const keys = new Set<string>();
	for (const locator of row.bag ?? [])
		keys.add(recordKey(locator.section_tipo, locator.section_id));
	for (const [tipo, id] of row.refs ?? []) keys.add(recordKey(tipo, id));
	return keys;
}

/** The existence keys of `locators` (one query per table), `lock` = FOR KEY SHARE. */
async function existingKeys(locators: readonly DesiredLocator[], lock: boolean): Promise<string[]> {
	if (locators.length === 0) return [];
	const { byTable } = await groupLocatorsByTable(locators);
	const keys: string[] = [];
	for (const [table, probe] of byTable)
		keys.push(...(await existingKeysInTable(table, probe, lock)));
	return keys;
}

/** The tag locators the mirror may hold (see {@link keepDeclaredTargets}); the rest logged and counted. */
async function targetedTagLocators(
	law: ObservedDataLaw,
	{ targetSection, targetId }: LawComputeContext,
	sourced: readonly DesiredLocator[],
): Promise<DesiredLocator[]> {
	const { kept, offTarget } = await keepDeclaredTargets(law, targetSection, sourced);
	if (offTarget.length > 0) {
		console.error(
			`observer '${law.observerTipo}' @ ${targetSection}/${targetId}: tag locator(s) into a section the mirror does not target (${offTarget.join(', ')}) — not mirrored`,
		);
		incrementCounter('observers_observed_data_off_target');
	}
	return kept;
}

async function computeObservedData(
	law: ObservedDataLaw,
	context: LawComputeContext,
): Promise<LawComputeResult> {
	const { targetSection, targetId } = context;
	const { getRelationTypeByTipo } = await import('../../../relations/save.ts');
	const base = {
		order: EXTERNAL_LAW_ORDER.observed_data,
		fallbackType: await getRelationTypeByTipo(law.observerTipo),
		dropSelf: true,
		freeze: false,
	};
	const storage = await ddoColumn(law);
	const row = await readObservedDataRow(law, context, 'column' in storage);
	if (row === undefined) {
		return {
			...base,
			exists: false,
			existing: [],
			storedIndex: null,
			desired: [],
			referenceCount: 0,
			defects: [],
		};
	}
	const answer = (desired: DesiredLocator[], defects: string[] = []): LawComputeResult => ({
		...base,
		exists: true,
		existing: row.bag ?? [],
		storedIndex: row.idx ?? null,
		desired,
		referenceCount: desired.length,
		defects,
	});
	if ('defect' in storage) {
		console.error(
			`observer '${law.observerTipo}' @ ${targetSection}/${targetId}: set_observed_data ddo unanswerable (${storage.defect}) — drops withheld`,
		);
		incrementCounter('observers_observed_data_unanswerable');
		return answer([], [storage.defect]);
	}
	const sourced = desiredFromSource(law, row.src);
	if (law.fn === 'copy' || sourced.length === 0) return answer(sourced);
	const desired = await targetedTagLocators(law, context, sourced);
	const { kept, defects } = await keepExistingRecords(desired, context.lock, ownerHeldKeys(row));
	if (defects.length > 0) {
		console.error(
			`observer '${law.observerTipo}' @ ${targetSection}/${targetId}: a tag names a section without a matrix table (${defects.join(', ')}) — drops withheld`,
		);
		incrementCounter('observers_observed_data_unanswerable');
	}
	return answer(kept, defects);
}

/**
 * The reconciler's candidates at one host section: the records holding the
 * mirror ∪ the records whose ddo column carries the ddo. A section that does
 * not declare the observer holds no candidate (the host predicate).
 */
async function observedDataCandidateIds(
	law: ObservedDataLaw,
	scope: CandidateScope,
	hostTable: string,
	onlyId: number | null,
): Promise<number[]> {
	const { isObserverHostSection } = await import('./resolvers.ts');
	if (!(await isObserverHostSection(scope.observerTipo, scope.hostSection))) return [];
	const rows = (await sql.unsafe(
		`SELECT section_id AS id FROM "${hostTable}"
		 WHERE section_tipo = $1 AND (relation ? $2 OR "${requiredColumn(law)}" ? $3)`,
		[scope.hostSection, scope.observerTipo, law.ddoTipo],
	)) as { id: number }[];
	const ids = new Set(rows.map((row) => Number(row.id)));
	if (onlyId !== null) return ids.has(onlyId) ? [onlyId] : [];
	return [...ids].sort((a, b) => a - b);
}

export const observedDataLaw: ExternalValueLaw<ObservedDataLaw> = Object.freeze({
	kind: 'observed_data' as const,
	compute: computeObservedData,
	dependencies: () => [],
	pointer: () => undefined,
	candidateIds: observedDataCandidateIds,
});
