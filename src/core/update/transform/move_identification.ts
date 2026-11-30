/**
 * set_move_identification_value — the provenance stamp of a move_locator
 * definition (`add_data_to_new_section` hook, PHP class.transform_data.php
 * set_move_identification_value, action `new_only_once`).
 *
 * After a section's records are moved (locators.ts executeChangesInLocators),
 * every moved record gets ONE shared reference locator — e.g. a "Typology"
 * record reading "Moved from People" — so the moved records stay
 * distinguishable from the destination's native ones:
 *   1. the reference record of `section_tipo` whose `component_tipo` holds `q`
 *      is FOUND (a re-run never mints a second one), or CREATED once with
 *      `value` (a literal: one save per installed language, the translations
 *      sharing one item id; a relation: one save of the block);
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
 * A malformed hook is reported (`recorder.error`) on a dry run, and REFUSES an
 * execute (`update.refused`): a move whose provenance cannot be written does
 * not run.
 */

import { sql } from '../../db/postgres.ts';
import { DedaloError } from '../../errors/index.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
} from '../../ontology/resolver.ts';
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
	const found = await findReference(hook, target);
	if (recorder.dryRun) return predictStamp(hook, found, moved, recorder);
	const userId = actingUserId();
	const locator = await stampLocatorFor(hook, { target, found, cache, userId }, recorder);
	await stampMovedRecords(moved, locator, userId, recorder);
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
		target: { table: string; column: string };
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
async function componentTarget(
	hook: MoveIdentificationHook,
): Promise<{ table: string; column: string } | string> {
	const table = await getMatrixTableFromTipo(hook.sectionTipo);
	if (table === null) return `no matrix table for ${hook.sectionTipo}`;
	const model = await getModelByTipo(hook.componentTipo);
	const column = model === null ? null : getColumnNameByModel(model);
	if (column === null) return `unknown component ${hook.componentTipo}`;
	return { table, column };
}

/** The existing reference record holding `q` (any language), lowest id first, or null. */
async function findReference(
	hook: MoveIdentificationHook,
	target: { table: string; column: string },
): Promise<number | null> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM "${target.table}"
		  WHERE section_tipo = $1
		    AND EXISTS (SELECT 1 FROM jsonb_array_elements(
		          CASE WHEN jsonb_typeof("${target.column}" -> $2) = 'array'
		               THEN "${target.column}" -> $2 ELSE '[]'::jsonb END) e
		        WHERE e.value->>'value' = $3)
		  ORDER BY section_id LIMIT 1`,
		[hook.sectionTipo, hook.componentTipo, hook.q],
	)) as { section_id: number | string }[];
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

/** One literal save per installed language; ids minted by the first, shared after. */
async function saveLiteralLangs(
	hook: MoveIdentificationHook,
	save: (
		lang: string,
		value: unknown[],
	) => Promise<{ ok: boolean; message: string; data?: unknown[] }>,
	recorder: TransformRecorder,
): Promise<void> {
	let ids: unknown[] = [];
	for (const [lang, values] of Object.entries(hook.value as Record<string, unknown[]>)) {
		if (!isInstalledDataLang(lang)) {
			recorder.error(`${HOOK}: '${hook.q}' ${lang} not written — not an installed data language`);
			continue;
		}
		const list = Array.isArray(values) ? values : [values];
		const items = list.map((value, index) => ({ id: ids[index], lang, value }));
		const result = await save(lang, items);
		assertSaved(result, `${hook.componentTipo} ${lang}`);
		if (ids.length === 0) ids = idsIn(result.data, lang);
	}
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
