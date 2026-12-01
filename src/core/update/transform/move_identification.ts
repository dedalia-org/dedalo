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
import { canonicalizeStoredSectionId } from '../../concepts/section_id.ts';
import { sql } from '../../db/postgres.ts';
import { DedaloError } from '../../errors/index.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getTranslatableByTipo,
	savesInRequestLang,
} from '../../ontology/resolver.ts';
import { isFieldlessValueItem } from '../../resolve/data_item_emptiness.ts';
import { createSectionRecord } from '../../section/record/create_record.ts';
import { isInstalledDataLang, saveComponentData } from '../../section/record/save_component.ts';
import { transformActorUserId } from './actor.ts';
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
	const valid = await validHook(options, recorder);
	if (valid === null) return;
	const { hook, target } = valid;
	if (movedNothing(moved, recorder)) return recordNothingMoved(hook, moved, recorder);
	// the literal's saves, decided ONCE: what a found reference must hold is what
	// a created one would (W9 review3 #19)
	const plan = target.column === 'relation' ? null : await planLiteralSaves(hook, target.model);
	const found = await findReference(hook, target, plan);
	if (recorder.dryRun) return predictStamp(hook, found, moved, recorder);
	const userId = actingUserId();
	const locator = await stampLocatorFor(hook, { plan, found, cache, userId }, recorder);
	await stampMovedRecords(moved, locator, userId, recorder);
}

/** The hook and its component's storage, or null once refused (a dry run records the refusal). */
async function validHook(
	options: unknown,
	recorder: TransformRecorder,
): Promise<{ hook: MoveIdentificationHook; target: ComponentTarget } | null> {
	const hook = moveIdentificationHookOf(options);
	const target = typeof hook === 'string' ? hook : await componentTarget(hook);
	const reason =
		typeof hook === 'string' || typeof target === 'string'
			? (target as string)
			: valueShapeRefusal(hook, target);
	if (reason !== null) {
		refuse(reason, recorder);
		return null;
	}
	return { hook: hook as MoveIdentificationHook, target: target as ComponentTarget };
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
		plan: LiteralPlan | null;
		found: number | null;
		cache: MoveIdentificationCache;
		userId: number;
	},
	recorder: TransformRecorder,
): Promise<StampLocator> {
	const cacheKey = `${hook.sectionTipo}|${hook.componentTipo}|${hook.q}`;
	const cached = at.cache.get(cacheKey);
	if (cached !== undefined) return cached;
	const sectionId = at.found ?? (await createReference(hook, at.plan, at.userId, recorder));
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
 * What a reference must hold to be REUSED — every needle (W9 review3 #19):
 *  - a relation: each of the hook's locators on the canonical locator fields
 *    the save stores (section_tipo, section_id, from_component_tipo = this
 *    component, and type when the hook names one — else the save stamps the
 *    component's own); the block's cardinality is checked by findReference;
 *  - a literal: each value the plan WRITES (its saves and neutral base — never
 *    a language it leaves out), on its value fields (any stored language).
 */
function referenceNeedles(
	hook: MoveIdentificationHook,
	target: ComponentTarget,
	plan: LiteralPlan | null,
): Record<string, unknown>[] {
	if (target.column === 'relation' || plan === null) {
		return (hook.value as Record<string, unknown>[]).map((locator) => ({
			...(typeof locator.type === 'string' ? { type: locator.type } : {}),
			section_tipo: locator.section_tipo,
			// the canonical int form; the match compares text (jsonb_each_text vs ->>), so '7' and 7 match alike
			section_id: canonicalizeStoredSectionId(locator.section_id),
			from_component_tipo: hook.componentTipo,
		}));
	}
	const written = plan.neutral === null ? plan.saves : [...plan.saves, plan.neutral];
	return written.flatMap(([lang, list]) =>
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
 * The existing reference record whose component holds the hook's value — EVERY
 * needle matched by one of its stored items (a stored item matches a needle
 * when it carries every needle field with the same text), and for a relation
 * exactly as many locators as the hook's block — lowest id first, or null. A
 * record holding only part of it is never reused: its locator would stamp
 * provenance the moved rows do not have (W9 review3 #19).
 */
async function findReference(
	hook: MoveIdentificationHook,
	target: ComponentTarget,
	plan: LiteralPlan | null,
): Promise<number | null> {
	const needles = referenceNeedles(hook, target, plan);
	// no needle would make EVERY record match: an empty value holds nothing to reuse
	if (needles.length === 0) return null;
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${target.table}"
		  WHERE section_tipo = $1
		    AND jsonb_typeof("${target.column}" -> $2) = 'array'
		    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements($3::text::jsonb) n
		        WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements("${target.column}" -> $2) e
		          WHERE jsonb_typeof(e.value) = 'object'
		            AND NOT EXISTS (SELECT 1 FROM jsonb_each_text(n.value) f
		                             WHERE (e.value ->> f.key) IS DISTINCT FROM f.value)))
		    AND (NOT $4::boolean
		         OR jsonb_array_length("${target.column}" -> $2) = jsonb_array_length($3::text::jsonb))
		  ORDER BY section_id LIMIT 1`,
		[hook.sectionTipo, hook.componentTipo, JSON.stringify(needles), target.column === 'relation'],
	)) as { section_id: unknown }[];
	return rows[0] === undefined ? null : Number(rows[0].section_id);
}

/** The operator the transform runs as (the job carries the submitter's principal; none refuses). */
function actingUserId(): number {
	return transformActorUserId('move_identification');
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
 * Create the ONE reference record and write its value: a relation (no plan) as
 * one block, a literal as its planned saves (planLiteralSaves, decided by the
 * caller). A literal that cannot be written is refused BEFORE the record is
 * minted — the plan is made before it (W9 review3 #7/#15):
 * a refusal leaves no empty reference, inside a transaction or not.
 */
async function createReference(
	hook: MoveIdentificationHook,
	plan: LiteralPlan | null,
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
	if (plan === null) {
		assertSaved(await save(NOLAN, hook.value as unknown[]), `${hook.componentTipo} value`);
	} else {
		await saveLiteralPlan(hook, plan, save, recorder);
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
 * The literal's saves, decided before anything is written:
 *  - `saves`: the request langs to save, each `[lang, values]`. A component
 *    that keeps the request lang (translatable, or with lang versions — an
 *    iri) gets one save per INSTALLED language; the translations share the ids
 *    the first save minted. A NON-translatable one stores ONE value whatever
 *    the request lang (the save door stamps it `lg-nolan`): the first installed
 *    language's (W9 review3 S2-2 — its other languages would overwrite it).
 *  - `neutral`: no installed language — the first value written as the
 *    language-neutral base, for a non-translatable model only;
 *  - `perLang`: whether the saves keep their lang (ids are read under it);
 *  - `unwritten`: every value left out, with why (reported, never silent).
 * A translatable model with no installed language REFUSES (W9 review2 S3-7).
 */
interface LiteralPlan {
	saves: [string, unknown[]][];
	neutral: [string, unknown[]] | null;
	perLang: boolean;
	unwritten: string[];
}

async function planLiteralSaves(hook: MoveIdentificationHook, model: string): Promise<LiteralPlan> {
	const entries = literalEntries(hook);
	const installed = entries.filter(([lang]) => isInstalledDataLang(lang));
	const notInstalled = entries.filter(([lang]) => !isInstalledDataLang(lang));
	const perLang = await savesInRequestLang(hook.componentTipo, model);
	const saves = perLang ? installed : installed.slice(0, 1);
	const neutral = saves.length === 0 ? await neutralBaseOf(hook, notInstalled) : null;
	const unwritten = [
		...installed
			.filter((entry) => !saves.includes(entry))
			.map(
				([lang]) =>
					`${lang} not written — not a translatable component: one value (${saves[0]?.[0]})`,
			),
		...notInstalled
			.filter((entry) => entry !== neutral)
			.map(([lang]) => `${lang} not written — not an installed data language`),
	];
	return { saves, neutral, perLang, unwritten };
}

/** No installed language: the first value as the neutral base of a non-translatable model, else refuse. */
async function neutralBaseOf(
	hook: MoveIdentificationHook,
	notInstalled: [string, unknown[]][],
): Promise<[string, unknown[]]> {
	const [first] = notInstalled;
	if (first !== undefined && !(await getTranslatableByTipo(hook.componentTipo))) return first;
	const langs = notInstalled.map(([lang]) => lang).join(', ') || 'none';
	throw new DedaloError('update.refused', {
		message: `${HOOK}: '${hook.q}' has no value in an installed data language (${langs}) — the move is not run with an empty provenance reference`,
		publicMessage: `The move's identification value has no installed language (${langs}).`,
		coordinates: { rule: 'move_identification_no_language' },
	});
}

/** Run a literal plan: its saves (ids shared from the first), or the neutral base; report the rest. */
async function saveLiteralPlan(
	hook: MoveIdentificationHook,
	plan: LiteralPlan,
	save: LiteralSave,
	recorder: TransformRecorder,
): Promise<void> {
	let ids: unknown[] = [];
	for (const [lang, list] of plan.saves) {
		const result = await save(
			lang,
			list.map((value, index) => literalItem(value, lang, ids[index])),
		);
		assertSaved(result, `${hook.componentTipo} ${lang}`);
		// the minted ids, read under the lang the save STORED (lg-nolan unless per-lang)
		if (ids.length === 0) ids = idsIn(result.data, plan.perLang ? lang : NOLAN);
	}
	if (plan.neutral !== null) await saveNeutralBase(hook, plan.neutral, save, recorder);
	for (const line of plan.unwritten) recorder.error(`${HOOK}: '${hook.q}' ${line}`);
}

/** The neutral base: the value of a language this installation does not declare, as lg-nolan. */
async function saveNeutralBase(
	hook: MoveIdentificationHook,
	[lang, list]: [string, unknown[]],
	save: LiteralSave,
	recorder: TransformRecorder,
): Promise<void> {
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
