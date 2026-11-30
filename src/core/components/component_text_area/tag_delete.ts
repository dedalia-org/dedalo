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
 * WHY ONE SAVE PER LANGUAGE, not one transaction over all of them (WC-077):
 * mark deletion is IDEMPOTENT — a retry re-runs a pattern that no longer
 * matches — so a failure part-way through is fully recoverable by re-issuing
 * the request, and the response names exactly which languages changed. This is
 * the opposite of the timecode bulk-offset (WC-061), where a retry would
 * DOUBLE-apply the offset and atomicity was therefore mandatory. Wrapping the
 * loop in an outer transaction would also drag saveComponentData's deliberately
 * post-commit hooks (permissions-cache invalidation, observer propagation —
 * rsc36 declares `observers`) inside the transaction.
 */

import { type MatrixJsonbColumn, readMatrixRecord } from '../../db/matrix.ts';
import { readMatrixKeyForUpdate } from '../../db/matrix_write.ts';
import { withTransaction } from '../../db/postgres.ts';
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

export interface DeleteTagResult {
	/** The langs whose text actually changed (PHP $ar_langs_changed). */
	langsChanged: string[];
	/** Total marks removed across every lang. */
	removedCount: number;
	/** Set when a lang's save failed — the langs before it are already written. */
	error?: string;
}

/**
 * Remove every mark of `tagId` from every language slice that holds data.
 *
 * The language list is the set of langs PRESENT in the stored items, in stored
 * order — PHP's get_component_ar_langs returns the keys of the component's
 * lang-keyed data (class.component_common.php:2476), i.e. exactly the langs
 * that hold text. Iterating every project lang instead would read (and
 * potentially write) slices that do not exist.
 */
export async function deleteTagFromAllLangs(request: DeleteTagRequest): Promise<DeleteTagResult> {
	// Throws on a bad type/id BEFORE any read — the validation is the guard.
	const shape = markShapeById(request.tagType, request.tagId);
	const target = await deleteTagTarget(request);
	if ('error' in target) return { langsChanged: [], removedCount: 0, error: target.error };
	// ONE transaction from the locked read to the last save (RCD-40's lesson,
	// RCX-176): every lang's slice is computed from the row AS IT STANDS under
	// the lock and saved whole; saveComponentData JOINS the transaction. An
	// unlocked snapshot let a transcription autosave committed in between be
	// silently reverted by the slice replace.
	return await withTransaction(async () => {
		const storedItems = await lockedComponentItems(request, target);
		if (storedItems === null) {
			return { langsChanged: [], removedCount: 0, error: 'record not found' };
		}
		const result: DeleteTagResult = { langsChanged: [], removedCount: 0 };
		for (const { lang, slice, removed } of strippedSlices(storedItems, shape)) {
			// ONE save for the whole slice (PHP set_dato + Save per lang). 'set_data'
			// is lang-sliced for translation-supporting literals, so the sibling
			// languages are untouched; the data write + TM row land in one tx.
			const saved = await saveComponentData({
				componentTipo: request.componentTipo,
				sectionTipo: request.sectionTipo,
				sectionId: request.sectionId,
				lang,
				changedData: [{ action: 'set_data', value: slice }],
				userId: request.userId,
			});
			if (!saved.ok) {
				// Loud + honest: report what DID change rather than claiming a clean
				// failure. The operation is idempotent, so a retry finishes the job.
				return {
					...result,
					error: `save failed for lang '${lang}': ${saved.message ?? 'unknown error'}`,
				};
			}
			result.langsChanged.push(lang);
			result.removedCount += removed;
		}
		return result;
	});
}

/** Where the component lives: its model, table and matrix column — or why it cannot be addressed. */
async function deleteTagTarget(
	request: DeleteTagRequest,
): Promise<{ model: string; table: string; column: string } | { error: string }> {
	const model = await getModelByTipo(request.componentTipo);
	const table = await getMatrixTableFromTipo(request.sectionTipo);
	if (model === null || table === null) return { error: 'component or section not found' };
	const column = getColumnNameByModel(model);
	if (column === null) return { error: 'component has no matrix column' };
	return { model, table, column };
}

/** The component's stored items read UNDER THE ROW LOCK (null: no record). */
async function lockedComponentItems(
	request: DeleteTagRequest,
	target: { model: string; table: string; column: string },
): Promise<unknown[] | null> {
	const { sectionTipo, sectionId, componentTipo } = request;
	const locked = await readMatrixKeyForUpdate(
		target.table,
		sectionTipo,
		sectionId,
		target.column as MatrixJsonbColumn,
		componentTipo,
	);
	if (locked === null) return null;
	const record = await readMatrixRecord(target.table, sectionTipo, sectionId);
	if (record === null) return null;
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
