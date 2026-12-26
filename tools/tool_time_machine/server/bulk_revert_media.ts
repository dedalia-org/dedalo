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
 *  - COMING BACK (the key is not there now): judged by what `deleted/` would give. A later
 *    wipe of the field leaves ANOTHER picture there as the newest, and an emptied `deleted/`
 *    leaves none (RDA-1607): refused the same way, for one language of several too. Some tiers
 *    there and some not: the key and those files come back, and the report says that not all
 *    of them did.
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
	tierFilesAfterRestore,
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

/** The items of the languages `value` has and `other` has not. */
function onlyIn(value: Map<string, MediaItem[]>, other: Map<string, MediaItem[]>): MediaItem[] {
	return [...value].filter(([lang]) => !other.has(lang)).flatMap(([, items]) => items);
}

/** The existing files a value's index names: quality, extension and size of each. */
function fileNamesOf(items: readonly unknown[]): string[] {
	return items.flatMap((item) => {
		const index = (item as MediaItem | null)?.files_info;
		return (Array.isArray(index) ? (index as MediaItem[]) : [])
			.filter((file) => file.file_exist !== false)
			.map(fileName);
	});
}

function fileName(file: { quality?: unknown; extension?: unknown; file_size?: unknown }): string {
	return `${file.quality}.${file.extension}:${file.file_size}`;
}

/** The place a {@link fileName} is in: its quality and extension. */
function placeOf(name: string): string {
	return name.slice(0, name.lastIndexOf(':'));
}

function filesOf(items: readonly unknown[]): string {
	return fileNamesOf(items).sort().join('\n');
}

/** The report line of a key that got only some of its files back. */
const MISSING = { all: [], some: ['not every file it had was in deleted/'], none: [] } as const;

type ComingBack = 'all' | 'some' | 'none';

/**
 * What a restore from `deleted/` would give back of the files `returning` describes, language
 * by language: each has its own files, so another picture under one refuses the whole key.
 */
async function comingBack(
	returning: MediaItem[],
	key: RevertKey,
	columns: Record<string, unknown>,
): Promise<ComingBack> {
	const verdicts: ComingBack[] = [];
	for (const items of itemsByLang(returning).values()) {
		verdicts.push(await languageComingBack(items, key, columns));
	}
	if (verdicts.includes('none')) return 'none';
	return verdicts.includes('some') ? 'some' : 'all';
}

/**
 * One language. A place that would hold ANOTHER file counts as none of them back: two
 * deletions of one minute share a stamp, so a restore can mix the files of both.
 */
async function languageComingBack(
	items: MediaItem[],
	key: RevertKey,
	columns: Record<string, unknown>,
): Promise<ComingBack> {
	const wanted = fileNamesOf(items);
	if (wanted.length === 0) return 'all';
	const { sectionTipo, sectionId, tipo } = key;
	const options = { snapshot: columns };
	const files = await tierFilesAfterRestore(sectionTipo, sectionId, { [tipo]: items }, options);
	const there = new Map(files.map((file) => [placeOf(fileName(file)), fileName(file)]));
	const back = wanted.filter((name) => there.has(placeOf(name)));
	if (back.length === 0 || back.some((name) => there.get(placeOf(name)) !== name)) return 'none';
	return back.length === wanted.length ? 'all' : 'some';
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

/** The items as the media column of one key, null when there is none. */
function bagOf(key: RevertKey, items: MediaItem[]): Record<string, MediaItem[]> | null {
	return items.length === 0 ? null : { [key.tipo]: items };
}

/** An image named by its record's own identifier has ONE file set for every language. */
function sharesFiles(
	leaving: readonly MediaItem[],
	before: Map<string, MediaItem[]>,
	pathOpts: MediaPathOptions,
): boolean {
	return typeof pathOpts.fileIdOverride === 'string' && leaving.length > 0 && before.size > 0;
}

/** Whether a language of both values had its files changed, and the previous ones are not back. */
function someReplaced(
	now: Map<string, MediaItem[]>,
	before: Map<string, MediaItem[]>,
	key: RevertKey,
	pathOpts: MediaPathOptions,
): boolean {
	return [...before].some(([lang, items]) => {
		const current = now.get(lang);
		if (current === undefined || filesOf(current) === filesOf(items)) return false;
		return !areOnDisk(items, key, pathOpts);
	});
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
	const leaving = onlyIn(now, before);
	const returning = onlyIn(before, now);
	const back = await comingBack(returning, key, columns);
	if (
		sharesFiles(leaving, before, pathOpts) ||
		someReplaced(now, before, key, pathOpts) ||
		back === 'none'
	) {
		throw new RevertRefusal(
			'media_replaced',
			key,
			`${key.sectionTipo}/${key.tipo}#${key.sectionId}: its files are not the ones it had before the run`,
		);
	}
	if (leaving.length === 0 && returning.length === 0) return null;
	// Asked now, so a live build refuses the unit; taken again by each mover after the COMMIT.
	(await holdRecordAvComponents(key.sectionTipo, key.sectionId, { [key.tipo]: [] })).release();
	return async () => {
		const options = { snapshot: columns };
		const out = await removeSectionMediaFiles(
			key.sectionTipo,
			key.sectionId,
			bagOf(key, leaving),
			options,
		);
		const restored = await restoreDeletedSectionMediaFiles(
			key.sectionTipo,
			key.sectionId,
			bagOf(key, returning),
			options,
		);
		return [...out.errors, ...restored.errors, ...MISSING[back]];
	};
}
