/**
 * TAG_DELETE — remove ONE transcription tag's marks from EVERY language of a
 * text_area (PHP component_text_area::delete_tag_from_all_langs, :639, plus
 * delete_tag_from_text, :713).
 *
 * A tag lives in two places: the marks inside the transcription text
 * (`[index-n-58-…]` … `[/index-n-58-…]`, once per language) and the locator in
 * the indexation portal. Deleting the tag means removing BOTH — and the marks
 * must go from every language at once, because a tag id is shared across the
 * translations of the same transcription. This module owns the TEXT half only;
 * the portal half is `dd_component_portal_api::delete_locator`, which PHP
 * deliberately moved out of this flow and the client already calls right after
 * this one (tool_indexation.js:853).
 *
 * ALL OR NOTHING (RCX-176 → RCY-391; WC-077 addendum 2026-12-13): ONE
 * transaction from the locked read to the last language's save —
 * saveComponentData JOINS it. A language whose save fails (a thrown refusal —
 * the item-id law, a lock/statement timeout — or an `ok:false` answer, turned
 * into a `record.save_failed` throw here) rolls EVERY language back, the ones
 * already saved included: the caller gets the failure and nothing is written.
 * An `ok:false` must throw: under a caller's transaction the refused save's
 * own partial writes stay in that transaction ("its owner decides",
 * save_component.ts), so returning normally would COMMIT them with the
 * languages before it. Mark deletion is idempotent, so the request is simply
 * re-issued. saveComponentData's post-commit lanes (permissions-cache
 * invalidation, observer propagation) run at the outer COMMIT, once, and not
 * at all on a rollback.
 */

import { type MatrixJsonbColumn, readMatrixRecord } from '../../db/matrix.ts';
import { readMatrixKeyForUpdate } from '../../db/matrix_write.ts';
import { withTransaction } from '../../db/postgres.ts';
import { DedaloError } from '../../errors/index.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
} from '../../ontology/resolver.ts';
import { filterItemsByLang, readComponentItems } from '../../resolve/component_data.ts';
import { scanMarks, stripMarks } from '../../resolve/tr_mark_scan.ts';
import { type IdTargetedMarkType, markShapeById } from '../../resolve/tr_marks.ts';
import { saveComponentData } from '../../section/record/save_component.ts';

export interface DeleteTagRequest {
	/** The text_area component tipo (rsc36). */
	componentTipo: string;
	sectionTipo: string;
	sectionId: number;
	/** Numeric tag id as it appears in the mark (validated by markShapeById). */
	tagId: string;
	tagType: IdTargetedMarkType;
	userId: number;
}

/**
 * A COMMITTED delete: every language that held the tag was cleaned. A failure is
 * never a result — it is a throw, and nothing was written (module header).
 */
export interface DeleteTagResult {
	/** The langs whose text actually changed (PHP $ar_langs_changed). */
	langsChanged: string[];
	/** Total marks removed across every lang. */
	removedCount: number;
}

/** The one save door a language slice goes through (the gate's seam: a refusing save). */
export type DeleteTagSave = typeof saveComponentData;

/**
 * Remove every mark of `tagId` from every language slice that holds data.
 *
 * The language list is the set of langs PRESENT in the stored items, in stored
 * order — PHP's get_component_ar_langs returns the keys of the component's
 * lang-keyed data (class.component_common.php:2476), i.e. exactly the langs
 * that hold text. Iterating every project lang instead would read (and
 * potentially write) slices that do not exist.
 */
export async function deleteTagFromAllLangs(
	request: DeleteTagRequest,
	save: DeleteTagSave = saveComponentData,
): Promise<DeleteTagResult> {
	// Throws on a bad type/id BEFORE any read — the validation is the guard.
	const shape = markShapeById(request.tagType, request.tagId);
	const target = await deleteTagTarget(request);
	// ONE transaction from the locked read to the last save (RCD-40's lesson,
	// RCX-176): every lang's slice is computed from the row AS IT STANDS under
	// the lock and saved whole; saveComponentData JOINS the transaction. An
	// unlocked snapshot let a transcription autosave committed in between be
	// silently reverted by the slice replace. Any failure throws out of it:
	// every language rolls back (module header).
	return await withTransaction(async () => {
		const storedItems = await lockedComponentItems(request, target);
		const result: DeleteTagResult = { langsChanged: [], removedCount: 0 };
		for (const { lang, slice, removed } of strippedSlices(storedItems, shape)) {
			// ONE save for the whole slice (PHP set_dato + Save per lang). 'set_data'
			// is lang-sliced for translation-supporting literals, so the sibling
			// languages are untouched; the data write + TM row land in the one tx.
			await saveSliceOrThrow(request, lang, slice, save);
			result.langsChanged.push(lang);
			result.removedCount += removed;
		}
		return result;
	});
}

/** One language's slice saved — or a `record.save_failed` throw that rolls the whole delete back. */
async function saveSliceOrThrow(
	request: DeleteTagRequest,
	lang: string,
	slice: unknown[],
	save: DeleteTagSave,
): Promise<void> {
	const saved = await save({
		componentTipo: request.componentTipo,
		sectionTipo: request.sectionTipo,
		sectionId: request.sectionId,
		lang,
		changedData: [{ action: 'set_data', value: slice }],
		userId: request.userId,
	});
	if (saved.ok) return;
	throw new DedaloError('record.save_failed', {
		message: `delete_tag: save refused for lang '${lang}', nothing written: ${saved.message ?? 'unknown error'}`,
		coordinates: deleteTagCoordinates(request, lang),
	});
}

/** The coordinates every delete_tag failure names (log-only). */
function deleteTagCoordinates(
	request: DeleteTagRequest,
	lang?: string,
): Record<string, string | number> {
	return {
		tipo: request.componentTipo,
		section_tipo: request.sectionTipo,
		section_id: request.sectionId,
		tag_id: request.tagId,
		...(lang === undefined ? {} : { lang }),
	};
}

/** Where the component lives: its model, table and matrix column — or a throw naming why it cannot be addressed. */
async function deleteTagTarget(
	request: DeleteTagRequest,
): Promise<{ model: string; table: string; column: string }> {
	const model = await getModelByTipo(request.componentTipo);
	const table = await getMatrixTableFromTipo(request.sectionTipo);
	const column = model === null ? null : getColumnNameByModel(model);
	if (model === null || table === null || column === null) {
		throw new DedaloError('resource.not_found', {
			message: 'delete_tag: component, section or matrix column not found',
			coordinates: deleteTagCoordinates(request),
		});
	}
	return { model, table, column };
}

/** The component's stored items read UNDER THE ROW LOCK (a missing record throws). */
async function lockedComponentItems(
	request: DeleteTagRequest,
	target: { model: string; table: string; column: string },
): Promise<unknown[]> {
	const { sectionTipo, sectionId, componentTipo } = request;
	const locked = await readMatrixKeyForUpdate(
		target.table,
		sectionTipo,
		sectionId,
		target.column as MatrixJsonbColumn,
		componentTipo,
	);
	const record =
		locked === null ? null : await readMatrixRecord(target.table, sectionTipo, sectionId);
	if (record === null) {
		throw new DedaloError('resource.not_found', {
			message: 'delete_tag: record not found',
			coordinates: deleteTagCoordinates(request),
		});
	}
	return readComponentItems(record, componentTipo, target.model) ?? [];
}

/**
 * Each lang slice that holds the mark, stripped (PURE — the save is the
 * caller's). The language list is the set of langs PRESENT in the stored
 * items, in stored order; read and write address the SAME slice (the tool_tc
 * lesson), so the slice uses the write engine's own lang filter.
 */
function strippedSlices(
	storedItems: unknown[],
	shape: ReturnType<typeof markShapeById>,
): { lang: string; slice: unknown[]; removed: number }[] {
	const langs: string[] = [];
	for (const item of storedItems) {
		const lang = (item as { lang?: unknown } | null)?.lang;
		if (typeof lang === 'string' && lang !== '' && !langs.includes(lang)) langs.push(lang);
	}
	const out: { lang: string; slice: unknown[]; removed: number }[] = [];
	for (const lang of langs) {
		let removed = 0;
		const slice = filterItemsByLang(storedItems, lang).map((item) => {
			const value = (item as { value?: unknown } | null)?.value;
			if (typeof value !== 'string' || value === '') return item;
			const matches = scanMarks(value, shape).length;
			if (matches === 0) return item;
			removed += matches;
			return { ...(item as Record<string, unknown>), value: stripMarks(value, shape) };
		});
		if (removed > 0) out.push({ lang, slice, removed });
	}
	return out;
}
