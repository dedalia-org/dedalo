/**
 * THE FILES OF A REVERTED MEDIA KEY (RDA-751). A media key describes files; putting the key
 * back alone left the run's picture at the served address under the previous one's name,
 * reported as exact — and, where the field was empty before the run, files no record named
 * any more (a later delete of the record never found them). Per language of the key:
 *
 *  - EMPTY BEFORE the run: the key goes, and its files move to `deleted/` after the COMMIT,
 *    with the mover a wipe uses. Reverting that revert brings them back the same way.
 *  - FILES CHANGED by the run, and the previous ones not back on the disk: refused
 *    (`media_replaced`). A revert cannot rebuild the replaced version, so record and files
 *    stay together as they are, and the report names the field. The replaced original is in
 *    `deleted/`.
 *  - otherwise the key's own data changed, not its files: an ordinary restore.
 *
 * A component something holds (a build, an upload) refuses the unit with
 * `media.build_running` before anything is written.
 */
import { mediaTypeOf } from '../../../src/core/concepts/media.ts';
import { holdRecordAvComponents } from '../../../src/core/media/av_component_claim.ts';
import {
	removeSectionMediaFiles,
	restoreDeletedSectionMediaFiles,
} from '../../../src/core/media/file_ops.ts';
import {
	recordFromColumns,
	resolveMediaPathOptions,
} from '../../../src/core/media/ontology_path.ts';
import type { MediaPathOptions } from '../../../src/core/media/path.ts';
import { rescanMediaItems } from '../../../src/core/media/repair.ts';
import { type RevertKey, RevertRefusal } from './bulk_revert_plan.ts';

type MediaItem = Record<string, unknown>;

/** What the files of a written media key need after the COMMIT; answers the failures. */
export type MediaAfterCommit = () => Promise<string[]>;

/** The items of a stored media value, by language ('' = none). */
function itemsByLang(value: unknown): Map<string, MediaItem[]> {
	const byLang = new Map<string, MediaItem[]>();
	for (const item of Array.isArray(value) ? value : []) {
		if (item === null || typeof item !== 'object') continue;
		const lang = String((item as MediaItem).lang ?? '');
		byLang.set(lang, [...(byLang.get(lang) ?? []), item as MediaItem]);
	}
	return byLang;
}

/** The existing files a value's index names: quality, extension and size of each. */
function filesOf(items: readonly unknown[]): string {
	const names = items.flatMap((item) => {
		const index = (item as MediaItem | null)?.files_info;
		return (Array.isArray(index) ? (index as MediaItem[]) : [])
			.filter((file) => file.file_exist !== false)
			.map((file) => `${file.quality}.${file.extension}:${file.file_size}`);
	});
	return names.sort().join('\n');
}

/** Whether the files on the disk now are the ones `items` describe. */
function areOnDisk(
	items: readonly MediaItem[],
	key: RevertKey,
	pathOpts: MediaPathOptions,
): boolean {
	const spec = mediaTypeOf(key.model);
	if (spec === null) return true;
	const { sectionTipo, sectionId, tipo: componentTipo } = key;
	const identityBase = { sectionTipo, sectionId, componentTipo };
	const scanned = rescanMediaItems(items, { spec, identityBase, pathOpts, holdShrink: false });
	return filesOf(scanned.items) === filesOf(items);
}

/**
 * Judge the files of one media key the unit is about to write (`live` → `restored`, whole
 * values), under the unit's lock. Throws the refusals of the header; answers the after-commit
 * half, null when no file moves. `columns` is the record as locked: its file name and folder
 * may come from a sibling value the revert takes back too.
 */
export async function planMediaFiles(
	key: RevertKey,
	live: unknown,
	restored: unknown,
	columns: Record<string, unknown>,
): Promise<MediaAfterCommit | null> {
	const [now, before] = [itemsByLang(live), itemsByLang(restored)];
	const record = recordFromColumns(key.sectionTipo, key.sectionId, columns);
	const pathOpts = await resolveMediaPathOptions(key.tipo, key.sectionTipo, key.sectionId, {
		record,
	});
	const leaving = [...now].filter(([lang]) => !before.has(lang)).flatMap(([, items]) => items);
	const returning = [...before].filter(([lang]) => !now.has(lang)).flatMap(([, items]) => items);
	const replaced = [...before].some(([lang, items]) => {
		const current = now.get(lang);
		if (current === undefined || filesOf(current) === filesOf(items)) return false;
		return !areOnDisk(items, key, pathOpts);
	});
	// An image named by its record's own identifier has ONE file set for every language.
	const shared =
		typeof pathOpts.fileIdOverride === 'string' && leaving.length > 0 && before.size > 0;
	if (replaced || shared) {
		throw new RevertRefusal(
			'media_replaced',
			key,
			`${key.sectionTipo}/${key.tipo}#${key.sectionId}: its files are not the ones it had before the run`,
		);
	}
	if (leaving.length === 0 && returning.length === 0) return null;
	const bag = (items: MediaItem[]) => (items.length === 0 ? null : { [key.tipo]: items });
	// Asked now, so a live build refuses the unit; taken again by each mover after the COMMIT.
	(await holdRecordAvComponents(key.sectionTipo, key.sectionId, { [key.tipo]: [] })).release();
	return async () => {
		const options = { snapshot: columns };
		const out = await removeSectionMediaFiles(
			key.sectionTipo,
			key.sectionId,
			bag(leaving),
			options,
		);
		const back = await restoreDeletedSectionMediaFiles(
			key.sectionTipo,
			key.sectionId,
			bag(returning),
			options,
		);
		return [...out.errors, ...back.errors];
	};
}
