/**
 * set_move_identification_value — the provenance stamp of a move_locator
 * definition (`add_data_to_new_section` hook, PHP class.transform_data.php
 * set_move_identification_value, action `new_only_once`).
 *
 * After a section's records are moved (locators.ts executeChangesInLocators),
 * every moved record gets ONE shared reference locator — e.g. a "Typology"
 * record reading "Moved from People" — so the moved records stay
 * distinguishable from the destination's native ones:
 *   1. the reference record of `section_tipo` whose `component_tipo` already
 *      holds the hook's `value` is FOUND (a re-run never mints a second one),
 *      or CREATED once with it (a literal: one save per installed language,
 *      the translations sharing one item id; a relation: one save of the
 *      block). The match is on the value itself, in the MODEL's own value
 *      fields (`value` of a text, `iri` of a component_iri, `section_tipo` +
 *      `section_id` of a locator) — `q` is the definition's label (the PHP
 *      search phrase) and the run cache's key, never the lookup (W9 review2
 *      S2-1/S3-17: a `{value}` lookup never matched an iri nor a locator);
 *   2. the locator `{type, section_tipo, section_id, from_component_tipo}` is
 *      appended to `from_component_tipo` of every moved record — unless the
 *      record already carries it (planPortalWrite: idempotent).
 * Both go through the engine's own write doors (createSectionRecord +
 * saveComponentData: TM-audited, obligations, the value gates), inside the
 * file's one maintenance transaction — a failed write rolls the WHOLE move
 * back, since the stamp is part of an irreversible move.
 *
 * RCX-148 (2026-11-30, WC-2026-11-30-move-identification-written): this hook
 * used to RECORD a `link_portal` delta and write nothing.
 *
 * A literal item is built in the model's shape: an object item of the
 * definition (`{"iri": …}`) passes through with its `id` / `lang`, a scalar is
 * wrapped as `{value}`; an item that holds none of the model's value fields is
 * a malformed hook. A move that landed NO record creates no reference (S3-16),
 * and a literal none of whose languages is installed is written as the
 * language-neutral base of a non-translatable model (an iri) or refuses a
 * translatable one — never an empty reference (S3-7).
 *
 * A malformed hook is reported (`recorder.error`) on a dry run, and REFUSES an
 * execute (`update.refused`): a move whose provenance cannot be written does
 * not run.
 */

import { getComponentModel } from '../../components/registry.ts';
import { sql } from '../../db/postgres.ts';
import { DedaloError } from '../../errors/index.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getTranslatableByTipo,
} from '../../ontology/resolver.ts';
import { isFieldlessValueItem } from '../../resolve/data_item_emptiness.ts';
import { createSectionRecord } from '../../section/record/create_record.ts';
import { isInstalledDataLang, saveComponentData } from '../../section/record/save_component.ts';
import { currentPrincipal } from '../../security/request_context.ts';
import { planPortalWrite } from './portalize_plan.ts';
import type { TransformRecorder } from './report.ts';

const TIPO_RE = /^[a-z]+[0-9]+$/;
const NOLAN = 'lg-nolan';
const HOOK = 'set_move_identification_value';

/** A validated `new_only_once` hook. */
export interface MoveIdentificationHook {
	sectionTipo: string;
	componentTipo: string;
	fromComponentTipo: string;
	type: string;
	q: string;
	/** Literal: lang → values. Relation: the locator block. */
	value: Record<string, unknown[]> | unknown[];
}

/** The records the move just landed (destination section + their new ids). */
export interface MovedRecords {
	sectionTipo: string;
	ids: readonly number[];
	/** Dry run: how many WOULD move (no ids exist yet). */
	count: number;
}

/** The locator a hook stamps, cached per run so a definition creates ONE reference. */
type StampLocator = {
	type: string;
	section_tipo: string;
	section_id: number;
	from_component_tipo: string;
};

/** Per-run cache (PHP's static `$cache_set_move_identification_value`). */
export type MoveIdentificationCache = Map<string, StampLocator>;

/** The option keys a hook names a tipo by. */
const TIPO_KEYS = ['section_tipo', 'component_tipo', 'from_component_tipo', 'type'] as const;

const isTipo = (value: unknown): boolean => typeof value === 'string' && TIPO_RE.test(value);
const isFilledString = (value: unknown): value is string =>
	typeof value === 'string' && value.trim() !== '';
const isObject = (value: unknown): boolean => value !== null && typeof value === 'object';

/** Why a hook's options are malformed, or null. */
function hookRefusal(o: Record<string, unknown>): string | null {
	if (o.action !== 'new_only_once') return `unsupported action ${String(o.action)}`;
	const bad = TIPO_KEYS.find((key) => !isTipo(o[key]));
	if (bad !== undefined) return `invalid ${bad} ${String(o[bad])}`;
	if (!isFilledString(o.q)) return 'missing q';
	return isObject(o.value) ? null : 'missing value';
}

/** The hook's options as a validated hook, or the reason it is malformed. */
export function moveIdentificationHookOf(options: unknown): MoveIdentificationHook | string {
	const o = (options ?? {}) as Record<string, unknown>;
	const refusal = hookRefusal(o);
	if (refusal !== null) return refusal;
	return {
		sectionTipo: o.section_tipo as string,
		componentTipo: o.component_tipo as string,
		fromComponentTipo: o.from_component_tipo as string,
		type: o.type as string,
		q: o.q as string,
		value: o.value as MoveIdentificationHook['value'],
	};
}

/** Report a malformed hook: an error line on a dry run, a refusal of an execute. */
function refuse(reason: string, recorder: TransformRecorder): void {
	recorder.error(`${HOOK}: ${reason}`);
	if (recorder.dryRun) return;
	throw new DedaloError('update.refused', {
		message: `${HOOK}: ${reason} — the move is not run without its provenance stamp`,
		publicMessage: `The move's identification hook cannot be applied: ${reason}.`,
		coordinates: { rule: 'move_identification_invalid' },
	});
}

/** Where the reference's component lives and what shapes its items. */
interface ComponentTarget {
	table: string;
	column: string;
	model: string;
}

/** The keys every literal item carries beside its value fields. */
const ITEM_IDENTITY: ReadonlySet<string> = new Set(['id', 'lang']);

/** One literal item in the model's shape: an object passes through, a scalar is `{value}`. */
function literalItem(value: unknown, lang: string, id: unknown): Record<string, unknown> {
	if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
		return { ...(value as Record<string, unknown>), id, lang };
	}
	return { id, lang, value };
}

/** A literal hook's values as lang → list (a lone value is a one-item list). */
function literalEntries(hook: MoveIdentificationHook): [string, unknown[]][] {
	return Object.entries(hook.value as Record<string, unknown>).map(([lang, values]) => [
		lang,
		Array.isArray(values) ? values : [values],
	]);
}

/** Whether a locator-shaped item: an object with a section_tipo and a section_id. */
function isLocatorItem(item: unknown): boolean {
	const o = item as Record<string, unknown> | null;
	return o !== null && typeof o === 'object' && isTipo(o.section_tipo) && o.section_id != null;
}

/** Why a relation hook's value is not a locator block, or null. */
function locatorBlockRefusal(hook: MoveIdentificationHook, model: string): string | null {
	const block = hook.value;
	const valid = Array.isArray(block) && block.length > 0 && block.every(isLocatorItem);
	return valid ? null : `${hook.componentTipo} (${model}) value is not a locator block`;
}

/** Why a literal hook's items hold none of the model's value fields, or null. */
function literalShapeRefusal(hook: MoveIdentificationHook, model: string): string | null {
	if (Array.isArray(hook.value)) return `${hook.componentTipo} value is not keyed by language`;
	const rule = getComponentModel(model)?.dataItemEmptiness;
	if (rule === undefined) return null;
	const bad = literalEntries(hook).find(([lang, list]) =>
		list.some((value) => isFieldlessValueItem(rule, literalItem(value, lang, undefined))),
	);
	return bad === undefined
		? null
		: `${hook.componentTipo} ${bad[0]} value holds no field ${model} stores its value in`;
}

/** Why the hook's value cannot be written in the model's shape, or null. */
function valueShapeRefusal(hook: MoveIdentificationHook, target: ComponentTarget): string | null {
	return target.column === 'relation'
		? locatorBlockRefusal(hook, target.model)
		: literalShapeRefusal(hook, target.model);
}

/** Whether the move landed nothing (a dry run counts, an execute has ids). */
function movedNothing(moved: MovedRecords, recorder: TransformRecorder): boolean {
	return (recorder.dryRun ? moved.count : moved.ids.length) === 0;
}

/** Apply one hook to the records a move just landed. */
export async function setMoveIdentificationValue(
	options: unknown,
	moved: MovedRecords,
	cache: MoveIdentificationCache,
	recorder: TransformRecorder,
): Promise<void> {
	const hook = moveIdentificationHookOf(options);
	if (typeof hook === 'string') return refuse(hook, recorder);
	const target = await componentTarget(hook);
	if (typeof target === 'string') return refuse(target, recorder);
	const shape = valueShapeRefusal(hook, target);
	if (shape !== null) return refuse(shape, recorder);
	if (movedNothing(moved, recorder)) return recordNothingMoved(hook, moved, recorder);
	const found = await findReference(hook, target);
	if (recorder.dryRun) return predictStamp(hook, found, moved, recorder);
	const userId = actingUserId();
	const locator = await stampLocatorFor(hook, { target, found, cache, userId }, recorder);
	await stampMovedRecords(moved, locator, userId, recorder);
}

/** No record moved: no reference is created or stamped — one line says so. */
function recordNothingMoved(
	hook: MoveIdentificationHook,
	moved: MovedRecords,
	recorder: TransformRecorder,
): void {
	recorder.record({
		op: 'link_portal',
		table: moved.sectionTipo,
		target: hook.q,
		detail: 'no record moved — no reference created, nothing stamped',
	});
}

/** The dry run's one line: what the execute will create or reuse, and stamp. */
function predictStamp(
	hook: MoveIdentificationHook,
	found: number | null,
	moved: MovedRecords,
	recorder: TransformRecorder,
): void {
	const reference = found === null ? 'reference to create' : `reference ${found}`;
	recorder.record({
		op: 'link_portal',
		table: hook.sectionTipo,
		target: hook.q,
		detail: `${reference} → ${hook.fromComponentTipo} of ${moved.count} moved record(s)`,
	});
}

/**
 * The stamp locator: the run's cached one (a definition creates ONE reference),
 * else the found reference, else a newly created one.
 */
async function stampLocatorFor(
	hook: MoveIdentificationHook,
	at: {
		target: ComponentTarget;
		found: number | null;
		cache: MoveIdentificationCache;
		userId: number;
	},
	recorder: TransformRecorder,
): Promise<StampLocator> {
	const cacheKey = `${hook.sectionTipo}|${hook.componentTipo}|${hook.q}`;
	const cached = at.cache.get(cacheKey);
	if (cached !== undefined) return cached;
	const sectionId =
		at.found ?? (await createReference(hook, at.target.column, at.userId, recorder));
	const locator: StampLocator = {
		type: hook.type,
		section_tipo: hook.sectionTipo,
		section_id: sectionId,
		from_component_tipo: hook.fromComponentTipo,
	};
	at.cache.set(cacheKey, locator);
	return locator;
}

/** Where the reference's `component_tipo` lives: its table + column, or why it cannot. */
async function componentTarget(hook: MoveIdentificationHook): Promise<ComponentTarget | string> {
	const table = await getMatrixTableFromTipo(hook.sectionTipo);
	if (table === null) return `no matrix table for ${hook.sectionTipo}`;
	const model = await getModelByTipo(hook.componentTipo);
	const column = model === null ? null : getColumnNameByModel(model);
	if (model === null || column === null) return `unknown component ${hook.componentTipo}`;
	return { table, column, model };
}

/**
 * What a stored item must carry to BE the hook's value: a locator's
 * section_tipo + section_id, a literal item's value fields (identity dropped).
 */
function referenceNeedles(hook: MoveIdentificationHook, target: ComponentTarget): unknown[] {
	if (target.column === 'relation') {
		return (hook.value as Record<string, unknown>[]).map((locator) => ({
			section_tipo: locator.section_tipo,
			section_id: String(locator.section_id),
		}));
	}
	return literalEntries(hook).flatMap(([lang, list]) =>
		list.map((value) =>
			Object.fromEntries(
				Object.entries(literalItem(value, lang, undefined)).filter(
					([key, field]) => !ITEM_IDENTITY.has(key) && field !== undefined,
				),
			),
		),
	);
}

/**
 * The existing reference record whose component holds one of the hook's
 * values (any language, any model), lowest id first, or null. A stored item
 * matches a needle when it carries every needle field with the same text.
 */
async function findReference(
	hook: MoveIdentificationHook,
	target: ComponentTarget,
): Promise<number | null> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${target.table}"
		  WHERE section_tipo = $1
		    AND EXISTS (SELECT 1 FROM jsonb_array_elements(
		          CASE WHEN jsonb_typeof("${target.column}" -> $2) = 'array'
		               THEN "${target.column}" -> $2 ELSE '[]'::jsonb END) e,
		        jsonb_array_elements($3::text::jsonb) n
		        WHERE jsonb_typeof(e.value) = 'object'
		          AND NOT EXISTS (SELECT 1 FROM jsonb_each_text(n.value) f
		                           WHERE (e.value ->> f.key) IS DISTINCT FROM f.value))
		  ORDER BY section_id LIMIT 1`,
		[hook.sectionTipo, hook.componentTipo, JSON.stringify(referenceNeedles(hook, target))],
	)) as { section_id: unknown }[];
	return rows[0] === undefined ? null : Number(rows[0].section_id);
}

/** The operator the transform runs as (the job carries the submitter's principal). */
function actingUserId(): number {
	const principal = currentPrincipal();
	if (principal === undefined) {
		throw new DedaloError('update.refused', {
			message: `${HOOK}: no acting principal — the stamp is written as the operator who ran the move`,
			coordinates: { rule: 'move_identification_no_principal' },
		});
	}
	return principal.userId;
}

/** Throw unless a save answered ok (the move rolls back with it). */
function assertSaved(result: { ok: boolean; message: string }, what: string): void {
	if (result.ok) return;
	throw new DedaloError('update.refused', {
		message: `${HOOK}: ${what} refused — ${result.message}`,
		coordinates: { rule: 'move_identification_write' },
	});
}

/**
 * Create the ONE reference record and write its value: a relation as one
 * block, a literal once per INSTALLED language (an undeclared one is reported
 * and skipped — never a migration escape), the translations sharing the id the
 * first save minted.
 */
async function createReference(
	hook: MoveIdentificationHook,
	column: string,
	userId: number,
	recorder: TransformRecorder,
): Promise<number> {
	const sectionId = await createSectionRecord(hook.sectionTipo, userId);
	const save = (lang: string, value: unknown[]) =>
		saveComponentData({
			componentTipo: hook.componentTipo,
			sectionTipo: hook.sectionTipo,
			sectionId,
			lang,
			changedData: [{ action: 'set_data', value }],
			userId,
		});
	if (column === 'relation') {
		assertSaved(await save(NOLAN, hook.value as unknown[]), `${hook.componentTipo} value`);
	} else {
		await saveLiteralLangs(hook, save, recorder);
	}
	recorder.record({
		op: 'insert',
		table: hook.sectionTipo,
		target: `${hook.sectionTipo}/${sectionId}`,
		detail: `reference '${hook.q}'`,
	});
	return sectionId;
}

type LiteralSave = (
	lang: string,
	value: unknown[],
) => Promise<{ ok: boolean; message: string; data?: unknown[] }>;

/**
 * One literal save per installed language; ids minted by the first, shared
 * after. A language this installation does not declare is reported and
 * skipped. When NONE was written: a non-translatable model (an iri) takes the
 * first one as its language-neutral base; a translatable one refuses — a
 * reference with no value is never minted (W9 review2 S3-7).
 */
async function saveLiteralLangs(
	hook: MoveIdentificationHook,
	save: LiteralSave,
	recorder: TransformRecorder,
): Promise<void> {
	let ids: unknown[] = [];
	const skipped: [string, unknown[]][] = [];
	for (const [lang, list] of literalEntries(hook)) {
		if (!isInstalledDataLang(lang)) {
			skipped.push([lang, list]);
			continue;
		}
		const result = await save(
			lang,
			list.map((value, index) => literalItem(value, lang, ids[index])),
		);
		assertSaved(result, `${hook.componentTipo} ${lang}`);
		if (ids.length === 0) ids = idsIn(result.data, lang);
	}
	if (ids.length === 0) return saveNeutralBase(hook, skipped, save, recorder);
	for (const [lang] of skipped) {
		recorder.error(`${HOOK}: '${hook.q}' ${lang} not written — not an installed data language`);
	}
}

/** No installed language was written: the neutral base of a non-translatable model, else refuse. */
async function saveNeutralBase(
	hook: MoveIdentificationHook,
	skipped: [string, unknown[]][],
	save: LiteralSave,
	recorder: TransformRecorder,
): Promise<void> {
	const [first] = skipped;
	if (first === undefined || (await getTranslatableByTipo(hook.componentTipo))) {
		const langs = skipped.map(([lang]) => lang).join(', ') || 'none';
		throw new DedaloError('update.refused', {
			message: `${HOOK}: '${hook.q}' has no value in an installed data language (${langs}) — the move is not run with an empty provenance reference`,
			publicMessage: `The move's identification value has no installed language (${langs}).`,
			coordinates: { rule: 'move_identification_no_language' },
		});
	}
	const [lang, list] = first;
	const result = await save(
		NOLAN,
		list.map((value) => literalItem(value, NOLAN, undefined)),
	);
	assertSaved(result, `${hook.componentTipo} ${NOLAN}`);
	recorder.record({
		op: 'insert',
		table: hook.sectionTipo,
		target: hook.q,
		detail: `${lang} is not installed: written as the language-neutral base (${NOLAN})`,
	});
}

/** The item ids a save answered for `lang`, in position order. */
function idsIn(data: unknown[] | undefined, lang: string): unknown[] {
	return (data ?? [])
		.filter((item) => (item as { lang?: unknown })?.lang === lang)
		.map((item) => (item as { id?: unknown }).id);
}

/** Append the stamp to every moved record that does not already carry it. */
async function stampMovedRecords(
	moved: MovedRecords,
	locator: StampLocator,
	userId: number,
	recorder: TransformRecorder,
): Promise<void> {
	const table = await getMatrixTableFromTipo(moved.sectionTipo);
	let stamped = 0;
	for (const sectionId of moved.ids) {
		const plan = planPortalWrite(
			await storedValue(table, moved.sectionTipo, sectionId, locator.from_component_tipo),
			locator,
		);
		if (plan.action === 'skip') continue;
		if (plan.action === 'refuse')
			throw new DedaloError('update.refused', {
				message: `${HOOK}: ${moved.sectionTipo}/${sectionId} ${locator.from_component_tipo} — ${plan.reason}`,
				coordinates: { rule: 'move_identification_write' },
			});
		const result = await saveComponentData({
			componentTipo: locator.from_component_tipo,
			sectionTipo: moved.sectionTipo,
			sectionId,
			lang: NOLAN,
			changedData: [{ action: 'insert', id: null, value: locator }],
			userId,
		});
		assertSaved(result, `${moved.sectionTipo}/${sectionId} ${locator.from_component_tipo}`);
		stamped++;
	}
	recorder.record({
		op: 'link_portal',
		table: moved.sectionTipo,
		target: `${locator.section_tipo}/${locator.section_id}`,
		detail: `${locator.from_component_tipo} stamped on ${stamped} of ${moved.ids.length} moved record(s)`,
	});
}

/** The stored relation value of one record's component (undefined when absent). */
async function storedValue(
	table: string | null,
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
): Promise<unknown> {
	if (table === null) return undefined;
	const rows = (await sql.unsafe(
		`SELECT relation -> $1 AS value FROM "${table}" WHERE section_tipo = $2 AND section_id = $3`,
		[componentTipo, sectionTipo, sectionId],
	)) as { value: unknown }[];
	return rows[0]?.value ?? undefined;
}
