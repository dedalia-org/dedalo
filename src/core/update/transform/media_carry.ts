/**
 * THE MEDIA CARRIERS of an address move (RDA-020): the files on disk and the file names a
 * record stores. A media file is `{component}_{section}_{id}[_{lang}].{ext}` under
 * `<type><initial_media_path>/<quality><bucket>/`, so moving a record's address without
 * renaming its files cut the record off from them — no upload, delete, rescan or
 * publication found them — and the report said the file applied cleanly.
 *
 * PLAN, THEN MOVE. Once the file's records are at their last address, the whole media
 * tree is walked (the listing is never held) and every file of a moved address gets its new name — live files, the
 * svg envelopes, posterframes and subtitles, and the versions kept in `deleted/` with the
 * owner their name carries. Anything that cannot be done whole REFUSES the definition
 * file (`update.refused`) while nothing is committed and no file was touched: a name
 * already taken, a name another planned file still holds, a component that is not a media
 * component of the same type, a folder that cannot be read, media work in progress. The
 * renames themselves run after COMMIT, crash-safe (media/address_moves.ts).
 *
 * An image named by a sibling value (`properties.image_id`) carries no address in its
 * name: {@link stemmedFiles} reads which record holds it BEFORE the move, from the record
 * itself. Rich-text images are not carried (address_carriers.ts, header).
 */

import type { Dirent } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { config } from '../../../config/config.ts';
import { trailingRunStart, trimChars } from '../../../config/linear_text.ts';
import { mediaTypeOf } from '../../concepts/media.ts';
import { encodeForJsonb } from '../../db/json_codec.ts';
import {
	assertMatrixTable,
	BULK_WRITABLE_MATRIX_TABLES,
	type SectionTableName,
} from '../../db/matrix.ts';
import { registerCommitAction, sql } from '../../db/postgres.ts';
import { DedaloError, isDedaloError } from '../../errors/dedalo_error.ts';
import {
	drainMediaMoves,
	type MediaRename,
	pendingMediaMoves,
	recordMediaMoves,
} from '../../media/address_moves.ts';
import { webImageRelDir } from '../../media/ingest/upload.ts';
import { recordFromColumns, resolveMediaPathOptions } from '../../media/ontology_path.ts';
import {
	absoluteFromRelative,
	additionalPath,
	buildMediaIdentifier,
	MEDIA_EXTENSION_GRAMMAR,
	MEDIA_LANG_GRAMMAR,
	type MediaPathOptions,
	requireMediaRoot,
} from '../../media/path.ts';
import { SVG_ENVELOPE_SEGMENT } from '../../media/svg_location.ts';
import { defaultRasterUrl } from '../../media/svg_overlay.ts';
import { mediaTypeFolderNames, qualityPositionNames } from '../../media/type_folders.ts';
import { getModelByTipo } from '../../ontology/resolver.ts';
import {
	type CarrierPlan,
	carryAddresses,
	FILE_CARRIERS,
	type FileCarrier,
} from './address_carriers.ts';
import { type AddressMap, addressKey, type ComponentAddress } from './address_map.ts';
import { type MoverDoor, walkReferences } from './reference_walk.ts';
import type { TransformRecorder } from './report.ts';

/** The record tables a media value lives in. */
const RECORD_TABLES = BULK_WRITABLE_MATRIX_TABLES.filter(
	(table) => table !== 'matrix_counter' && table !== 'matrix_counter_dd',
);

/** Rows read per page. */
const MEDIA_PAGE = 500;

/** A file name that carries its address: component, section, id, lang, and the rest. */
const ADDRESSED_NAME = new RegExp(
	`^([a-z]+[0-9]+)_([a-z]+[0-9]+)_([0-9]+)(?:_(${MEDIA_LANG_GRAMMAR}))?((?:-[0-9]+)?(?:_deleted_.*)?\\.${MEDIA_EXTENSION_GRAMMAR})$`,
);

/** A file name's extension, dot included. */
const EXTENSION = new RegExp(`\\.${MEDIA_EXTENSION_GRAMMAR}$`);

/** What a deleted version's name adds to its stem. */
const DELETED_MARK = '_deleted_';

/**
 * The owner a deleted version's name carries (media/file_ops.ts ownerTag), and the mark after it.
 * The tipo's own lengths are the writer's to keep: counted here, the ReDoS lint needs 40 s for its proof.
 */
const OWNER_TAG = /(_deleted_[0-9_-]+_[rf])([a-z]+[0-9]+)_([0-9]{1,16})([-.])/;

/**
 * The tail of a stem-named file: `[-<n>][_deleted_…].<ext>`, '' when it has no extension.
 * Plain reads, not a regex: `_deleted_.*` tried at every mark of a name is quadratic.
 */
function stemTail(name: string): string {
	const dot = EXTENSION.exec(name)?.index;
	if (dot === undefined) return '';
	const mark = name.slice(0, dot).indexOf(DELETED_MARK);
	return name.slice(copyNumberStart(name, mark === -1 ? dot : mark));
}

/** Where the `-<n>` that ends at `end` starts; `end` when there is none. */
function copyNumberStart(name: string, end: number): number {
	const digits = trailingRunStart(name.slice(0, end), (char) => char >= '0' && char <= '9');
	return digits > 0 && name[digits - 1] === '-' ? digits - 1 : end;
}

/** The files of images named by a sibling value: `<folder key>|<stem>` → who holds them. */
type StemmedFiles = Map<string, ComponentAddress>;

/** The addresses a definition file moves, to select rows by. */
export interface MovedTipos {
	sections: readonly string[];
	components: readonly string[];
}

/** One carrying run of a definition file. */
export interface MediaCarry {
	map: AddressMap;
	stemmed: StemmedFiles;
	recorder: TransformRecorder;
	/** The operator (execute); null: a dry run. */
	actor: number | null;
	/** Filled by {@link carryMediaFiles}, read by {@link movedMediaText}. */
	renamed: Map<string, string>;
	options: Map<string, MediaPathOptions>;
	/** DRY RUN: the record table each moved section was found in. */
	tables: Map<string, SectionTableName>;
}

function refuse(rule: string, message: string): never {
	throw new DedaloError('update.refused', {
		message: `media files: ${message} — the definition file is refused, nothing was moved`,
		coordinates: { rule },
	});
}

/**
 * Both file carriers, for the three movers alike: once the file's last move is done, its
 * records' files and the names they store go to their last address.
 */
const MEDIA_CARRIERS: CarrierPlan<FileCarrier, { carry: MediaCarry; door: MoverDoor }> = {
	media_files: ({ carry }) => carryMediaFiles(carry),
	media_values: ({ carry, door }) => carryMediaValues(carry, door),
};

/** Carry the media of a whole definition file. */
export async function carryMedia(carry: MediaCarry, door: MoverDoor): Promise<void> {
	if (!carry.map.empty) await carryAddresses(FILE_CARRIERS, MEDIA_CARRIERS, { carry, door });
}

// ---------------------------------------------------------------------------
// Before the move: the images named by a sibling value
// ---------------------------------------------------------------------------

/**
 * Start a file's carry: refuse while an earlier move's renames wait (their files are still
 * under names this run would misread), and read which stem-named files belong to a record
 * about to move.
 */
export async function beginMediaCarry(
	moved: MovedTipos,
	map: AddressMap,
	recorder: TransformRecorder,
	actor: number | null,
): Promise<MediaCarry> {
	const waiting = await pendingMediaMoves();
	if (waiting > 0)
		refuse(
			'media_move_pending',
			`${waiting} batch(es) of an earlier move are still to be renamed (Pending tasks, dd1604): restart the engine to finish them`,
		);
	const stemmed: StemmedFiles = new Map();
	for (const table of RECORD_TABLES) await stemmedFilesOf(table, moved, stemmed);
	return {
		map,
		stemmed,
		recorder,
		actor,
		renamed: new Map(),
		options: new Map(),
		tables: new Map(),
	};
}

/** A row that holds media. */
interface MediaRow {
	id: string;
	section_tipo: string;
	section_id: unknown;
	media: unknown;
}

async function stemmedFilesOf(table: string, moved: MovedTipos, out: StemmedFiles): Promise<void> {
	assertMatrixTable(table);
	const wanted = movedRows(moved, 'jsonb_exists_any(media, ?)', 2);
	let after = '0';
	for (;;) {
		const rows = (await sql.unsafe(
			`SELECT id::text AS id, section_tipo, section_id, media FROM "${table}"
			  WHERE id > $1 AND media IS NOT NULL AND media::text LIKE '%"file_path"%'
			    AND (${wanted.text})
			  ORDER BY id LIMIT ${MEDIA_PAGE}`,
			[after, ...wanted.params],
		)) as MediaRow[];
		for (const row of rows) stemsOfRow(row, out);
		const last = rows.at(-1);
		if (last === undefined || rows.length < MEDIA_PAGE) return;
		after = last.id;
	}
}

function stemsOfRow(row: MediaRow, out: StemmedFiles): void {
	for (const [componentTipo, items] of Object.entries(objectOf(row.media))) {
		const address = {
			componentTipo,
			sectionTipo: row.section_tipo,
			sectionId: Number(row.section_id),
		};
		for (const path of filePathsOf(items)) {
			const { dir, name } = splitName(path);
			if (ADDRESSED_NAME.test(name)) continue;
			out.set(stemKey(dir, name.slice(0, name.length - stemTail(name).length)), address);
		}
	}
}

/** Every stored `files_info[].file_path` of a component's items (media-root-relative). */
function filePathsOf(items: unknown): string[] {
	if (!Array.isArray(items)) return [];
	return items
		.flatMap((item) => objectOf(item).files_info ?? [])
		.map((file) => objectOf(file).file_path)
		.filter((path): path is string => typeof path === 'string' && path !== '');
}

function objectOf(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function splitName(path: string): { dir: string; name: string } {
	const slash = path.lastIndexOf('/');
	return { dir: path.slice(0, Math.max(0, slash)), name: path.slice(slash + 1) };
}

/** `<type>|<initial path>|<bucket>|<stem>`: one record's files, whatever quality they are. */
function stemKey(dir: string, stem: string): string {
	const parts = folderParts(dir);
	return parts === null
		? `?|${dir}|${stem}`
		: `${parts.folder}|${parts.initial}|${parts.bucket}|${stem}`;
}

// ---------------------------------------------------------------------------
// The folder grammar: <type><initial>/<quality><bucket>[/deleted[/<bulk>]]
// ---------------------------------------------------------------------------

interface FolderParts {
	folder: string;
	initial: string;
	quality: string;
	bucket: string;
	/** `/deleted`, `/deleted/<bulk>` or ''. */
	deleted: string;
}

/** A media folder (media-root-relative, leading slash) in its parts, or null: not one. */
function folderParts(dir: string): FolderParts | null {
	const [folder, ...rest] = trimChars(dir, '/').split('/');
	if (folder === undefined) return null;
	const names = qualityPositionNames(folder);
	const at = rest.findIndex((segment) => names.includes(segment));
	const quality = rest[at];
	if (quality === undefined) return null;
	const tail = rest.slice(at + 1);
	const deletedAt = tail.indexOf('deleted');
	const bucket = deletedAt === -1 ? tail : tail.slice(0, deletedAt);
	const joined = (segments: readonly string[]) => segments.map((segment) => `/${segment}`).join('');
	return {
		folder,
		initial: joined(rest.slice(0, at)),
		quality,
		bucket: joined(bucket),
		deleted: deletedAt === -1 ? '' : joined(tail.slice(deletedAt)),
	};
}

/** The folder a file has once its record is at `sectionId` with `options`. */
function movedFolder(dir: string, sectionId: number, options: MediaPathOptions): string {
	const parts = folderParts(dir);
	// the subtitles folder has neither an initial path nor a bucket (path.ts subtitlesRelativePath)
	if (parts === null || parts.quality === trimChars(config.media.avExtras.subtitlesFolder, '/'))
		return dir;
	// '' is no override (path.ts)
	const bucket =
		options.additionalPathOverride || additionalPath(sectionId, options.maxItemsFolder);
	return `/${parts.folder}${options.initialMediaPath}/${parts.quality}${bucket}${parts.deleted}`;
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

/** A file of the media tree, read as a name. */
interface NamedFile {
	path: string;
	dir: string;
	/** Whose file it is; null: only its deleted owner tag names an address. */
	address: ComponentAddress | null;
	/** null: named by a sibling value. */
	addressed: { lang: string | null } | null;
	stem: string;
	tail: string;
}

/**
 * The `media_files` carrier: plan every rename of the file's moves (dry run: count them),
 * record them in this transaction and run them once it commits.
 */
async function carryMediaFiles(carry: MediaCarry): Promise<void> {
	if (carry.map.empty) return;
	const planned = await plannedRenames(carry);
	const first = planned[0]?.address;
	if (first === undefined) return;
	const renames = planned.map(({ rename }) => rename);
	await assertNamesFree(renames);
	for (const rename of renames) {
		carry.renamed.set(rename.from, rename.to);
		carry.recorder.record({
			op: 'rename_media_file',
			table: 'media',
			target: rename.from,
			detail: `→${rename.to}`,
		});
	}
	if (carry.actor !== null) await scheduleRenames(renames, first, carry.actor, carry.recorder);
}

/** A planned rename, with the address it belongs to. */
interface PlannedRename {
	rename: MediaRename;
	address: ComponentAddress;
}

/** Every rename the tree needs; only those are kept, never the listing (a tree can hold millions). */
async function plannedRenames(carry: MediaCarry): Promise<PlannedRename[]> {
	const planned: PlannedRename[] = [];
	await eachMediaFile(carry, async (path) => {
		const one = await plannedRename(path, carry);
		if (one !== null) planned.push(one);
	});
	return planned;
}

/** Write the renames down in this transaction; run them after its COMMIT (now, outside one). */
async function scheduleRenames(
	renames: MediaRename[],
	target: ComponentAddress,
	actor: number,
	recorder: TransformRecorder,
): Promise<void> {
	await assertNoMediaWork();
	await recordMediaMoves(renames, target, actor);
	const drain = async (): Promise<void> => {
		for (const failure of (await drainMediaMoves()).failures) recorder.error(failure);
	};
	if (!registerCommitAction(drain)) await drain();
}

/** A media job writes files under the names it started with: none may run through a rename. */
async function assertNoMediaWork(): Promise<void> {
	// lazy:cold the media job registry, asked only by an executing move that renames files
	const { mediaJobs } = await import('../../media/jobs.ts');
	const depths = mediaJobs.laneDepths();
	const busy = (['media', 'transcription'] as const).reduce(
		(sum, lane) => sum + depths[lane].active + depths[lane].queued,
		0,
	);
	if (busy > 0)
		refuse('media_move_busy', `${busy} media job(s) are running or queued: run it once they end`);
}

/** What a walk of the media tree does with one file (media-root-relative, leading slash). */
type FileVisit = (path: string) => Promise<void>;

/** Visit every file of the media type folders. */
async function eachMediaFile(carry: MediaCarry, visit: FileVisit): Promise<void> {
	if (!config.media.rootPath) return;
	const walk: TreeWalk = {
		root: requireMediaRoot(),
		skip: `/${trimChars(webImageRelDir(), '/')}`,
		visit,
	};
	let found = false;
	for (const folder of mediaTypeFolderNames()) {
		const entries = await entriesOf(walk, `/${folder}`, true);
		if (entries === null) continue;
		found = true;
		await walkEntries(walk, `/${folder}`, entries, []);
	}
	// no type folder at all: an install without media, or a volume that is not mounted
	if (!found && (await movedRecordsHoldFiles(carry)))
		refuse(
			'media_tree_absent',
			'moved records have files and the media folder is empty (is its volume mounted?)',
		);
}

/** One walk: the media root, the folder it leaves out, and its visitor. */
interface TreeWalk {
	root: string;
	skip: string;
	visit: FileVisit;
}

/** A folder's entries; null: a type folder that does not exist. */
async function entriesOf(
	walk: TreeWalk,
	dir: string,
	typeFolder = false,
): Promise<Dirent[] | null> {
	return await readdir(`${walk.root}${dir}`, { withFileTypes: true }).catch((error: unknown) => {
		const code = String((error as NodeJS.ErrnoException).code);
		// swallow:probe an install without this media type has no such folder
		if (typeFolder && code === 'ENOENT') return null;
		return refuse('media_tree_unreadable', `the folder ${dir} cannot be read (${code})`);
	});
}

/** A folder the system or a file server keeps on a volume: never media, often unreadable. */
function isSystemFolder(name: string): boolean {
	return name === 'lost+found' || name.startsWith('.') || name.startsWith('@');
}

/** Visit a folder's files, then its folders; `links`: the linked folders it is inside of. */
async function walkEntries(
	walk: TreeWalk,
	dir: string,
	entries: readonly Dirent[],
	links: readonly string[],
): Promise<void> {
	for (const entry of entries) {
		const path = `${dir}/${entry.name}`;
		const folder = await folderOf(walk, path, entry, links);
		if (folder === null) await walk.visit(path);
		else if (!folder.skip)
			await walkEntries(walk, path, (await entriesOf(walk, path)) ?? [], folder.links);
	}
}

/**
 * Is this entry a folder to walk (null: a file)? A LINK to a folder is walked like any
 * other, unless it leads back into itself: a moved file behind one that leaves the type
 * folder refuses the definition file ({@link reachable}) — unseen, it was left behind.
 */
async function folderOf(
	{ root, skip }: TreeWalk,
	path: string,
	entry: Dirent,
	links: readonly string[],
): Promise<{ skip: boolean; links: readonly string[] } | null> {
	const own = entry.isDirectory();
	if (!own && !(await isFolderLink(`${root}${path}`, entry))) return null;
	if (path === skip || isSystemFolder(entry.name)) return { skip: true, links };
	if (own) return { skip: false, links };
	return await followedLink(`${root}${path}`, links);
}

/** A linked folder: skipped when it leads back into a folder the walk is already inside. */
async function followedLink(
	path: string,
	links: readonly string[],
): Promise<{ skip: boolean; links: readonly string[] }> {
	const target = await realpath(path);
	const here = await realpath(splitName(path).dir);
	const loops = links.includes(target) || `${here}/`.startsWith(`${target}/`);
	return { skip: loops, links: [...links, target] };
}

/** Is the entry a symbolic link to a folder? A broken link is a file: it is renamed as one. */
async function isFolderLink(path: string, entry: Dirent): Promise<boolean> {
	if (!entry.isSymbolicLink()) return false;
	const target = await stat(path).catch((error: unknown) => {
		if (!isAbsent(error)) refuse('media_tree_unreadable', `the link ${path} cannot be followed`);
		return null; // swallow:probe a link to nothing
	});
	return target?.isDirectory() ?? false;
}

function isAbsent(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** Does a stored `files_info` of a moved address say a file exists? */
async function movedRecordsHoldFiles(carry: MediaCarry): Promise<boolean> {
	const wanted = movedRows(lastTipos(carry.map), 'jsonb_exists_any(media, ?)', 1);
	for (const table of RECORD_TABLES) {
		assertMatrixTable(table);
		const rows = (await sql.unsafe(
			`SELECT 1 FROM "${table}" WHERE media IS NOT NULL AND media::text LIKE '%"file_exist": true%'
			    AND (${wanted.text}) LIMIT 1`,
			wanted.params,
		)) as unknown[];
		if (rows.length > 0) return true;
	}
	return false;
}

/** Every tipo a moved row may have, at its first address (a dry run) or its last. */
function lastTipos(map: AddressMap): MovedTipos {
	const sections = map.steps.filter((step) => step.kind === 'section');
	const components = map.steps.filter((step) => step.kind === 'component');
	const both = (steps: readonly { oldTipo: string; newTipo: string }[]) =>
		steps.flatMap((step) => [step.oldTipo, step.newTipo]);
	const records = [...map.records.values()];
	return {
		sections: [...new Set([...both(sections), ...records.map((to) => to.sectionTipo)])],
		components: [...new Set([...both(components), ...records.map((to) => to.componentTipo)])],
	};
}

/**
 * The rows of the moved sections, or that hold a moved component (`holds`, `?` its tipos);
 * parameters from `$first`. An empty list asks nothing: a section move reads by the
 * section index, never the whole table.
 */
function movedRows(
	{ sections, components }: MovedTipos,
	holds: string,
	first: number,
): { text: string; params: string[] } {
	const params: string[] = [];
	const arms: string[] = [];
	for (const [tipos, arm] of [
		[sections, 'section_tipo = ANY(?)'],
		[components, holds],
	] as const) {
		if (tipos.length === 0) continue;
		arms.push(arm.replaceAll('?', `string_to_array($${first + params.length}, ',')`));
		params.push(tipos.join(','));
	}
	return { text: arms.length === 0 ? 'FALSE' : arms.join(' OR '), params };
}

/** The address a file name carries, or null: it is named by something else. */
function addressedName(
	name: string,
): { address: ComponentAddress; lang: string | null; tail: string } | null {
	const match = ADDRESSED_NAME.exec(name);
	if (match === null) return null;
	const [componentTipo, sectionTipo, id, lang, tail] = match.slice(1) as [
		string,
		string,
		string,
		string | undefined,
		string,
	];
	return {
		address: { componentTipo, sectionTipo, sectionId: Number(id) },
		lang: lang ?? null,
		tail,
	};
}

/** Read a path as a name, or null: no record's file. */
function namedFile(path: string, stemmed: StemmedFiles): NamedFile | null {
	const { dir, name } = splitName(path);
	const own = addressedName(name);
	if (own !== null) {
		const { address, lang, tail } = own;
		const stem = name.slice(0, name.length - tail.length);
		return { path, dir, address, addressed: { lang }, stem, tail };
	}
	const tail = stemTail(name);
	const stem = name.slice(0, name.length - tail.length);
	const address = stemmed.get(stemKey(dir, stem)) ?? null;
	return address === null && !OWNER_TAG.test(name)
		? null
		: { path, dir, address, addressed: null, stem, tail };
}

/** The rename one file needs, with the address it belongs to; null: it stays. */
async function plannedRename(path: string, carry: MediaCarry): Promise<PlannedRename | null> {
	const file = namedFile(path, carry.stemmed);
	if (file === null) return null;
	const from = file.address;
	const tail = movedOwnerTag(file.tail, from?.componentTipo ?? '', carry.map);
	if (from === null) return retaggedVersion(file, tail);
	const to = carry.map.after(from);
	if (addressKey(from) === addressKey(to)) return retaggedVersion(file, tail);
	return readdressedFile(file, { from, to, tail }, carry);
}

/** A file whose address moves: its new folder and name, and an envelope's new raster. */
async function readdressedFile(
	file: NamedFile,
	{ from, to, tail }: { from: ComponentAddress; to: ComponentAddress; tail: string },
	carry: MediaCarry,
): Promise<PlannedRename | null> {
	const options = await movedOptions(file, from, to, carry);
	const dir = options === null ? file.dir : movedFolder(file.dir, to.sectionId, options);
	const target = `${dir}/${movedStem(file, to, options)}${tail}`;
	if (target === file.path) return null;
	const raster = await rasterOf(file, to, options);
	return {
		rename: { from: file.path, to: target, ...(raster === null ? {} : { raster }) },
		address: to,
	};
}

/** A file whose own address stays: only the owner tag of a deleted version may change. */
function retaggedVersion(file: NamedFile, tail: string): PlannedRename | null {
	if (tail === file.tail) return null;
	const address = file.address ?? { componentTipo: '', sectionTipo: 'dd1604', sectionId: 0 };
	return { rename: { from: file.path, to: `${file.dir}/${file.stem}${tail}` }, address };
}

/** The owner a deleted version names, at its last address. */
function movedOwnerTag(tail: string, componentTipo: string, map: AddressMap): string {
	return tail.replace(OWNER_TAG, (_tag, head, sectionTipo, id, after) => {
		const owner = map.after({ componentTipo, sectionTipo, sectionId: Number(id) });
		return `${head}${owner.sectionTipo}_${owner.sectionId}${after}`;
	});
}

/** The file's new stem: its address, or the sibling value that names the record's files. */
function movedStem(
	file: NamedFile,
	to: ComponentAddress,
	options: MediaPathOptions | null,
): string {
	const named = options?.fileIdOverride ?? null;
	if (named !== null) return named;
	return buildMediaIdentifier({ ...to, lang: file.addressed?.lang ?? null });
}

/** Is this the folder of the live svg envelopes (not of their deleted versions)? */
function isEnvelopeFolder(dir: string): boolean {
	const parts = folderParts(dir);
	return parts?.quality === SVG_ENVELOPE_SEGMENT && parts.deleted === '';
}

/** The envelope's raster URL when `file` is an image's live svg envelope. */
async function rasterOf(
	file: NamedFile,
	to: ComponentAddress,
	options: MediaPathOptions | null,
): Promise<string | null> {
	if (options === null || !isEnvelopeFolder(file.dir)) return null;
	const spec = mediaTypeOf((await getModelByTipo(to.componentTipo)) ?? '');
	if (spec?.model !== 'component_image') return null;
	return defaultRasterUrl(spec, { ...to, lang: file.addressed?.lang ?? null }, options);
}

/**
 * The path options of the moved value (once per address), or null: the component keeps its
 * tipo and the ontology no longer knows it — its files keep their folder. A component that
 * CHANGED tipo must be a media component of the same type, or its files have no place.
 */
async function movedOptions(
	file: NamedFile,
	from: ComponentAddress,
	to: ComponentAddress,
	carry: MediaCarry,
): Promise<MediaPathOptions | null> {
	const key = addressKey(to);
	const known = carry.options.get(key);
	if (known !== undefined) return known;
	if (!(await hasMediaPlace(file, from, to))) return null;
	const record = carry.actor === null ? await futureRecord(from, to, carry) : undefined;
	const scope = record === undefined ? {} : { record };
	const options = await resolveMediaPathOptions(
		to.componentTipo,
		to.sectionTipo,
		to.sectionId,
		scope,
	);
	carry.options.set(key, options);
	return options;
}

/** Is the moved component a media component of the file's type? Refused when it changed tipo and is not. */
async function hasMediaPlace(
	file: NamedFile,
	from: ComponentAddress,
	to: ComponentAddress,
): Promise<boolean> {
	const spec = mediaTypeOf((await getModelByTipo(to.componentTipo)) ?? '');
	const folder = trimChars(file.dir, '/').split('/')[0];
	if (spec !== null && trimChars(spec.folder, '/') === folder) return true;
	if (from.componentTipo === to.componentTipo) return false;
	return refuse(
		'media_move_no_component',
		`${file.path} belongs to ${from.componentTipo}, and its new component ${to.componentTipo} is not a '${folder}' media component in the ontology (update the ontology first, or correct the definition file)`,
	);
}

/**
 * DRY RUN: the record as it will be — the row at its old address, its keys renamed. Null: a
 * file whose record is gone. A section is asked for in the table it was first found in.
 */
async function futureRecord(
	from: ComponentAddress,
	to: ComponentAddress,
	{ map, tables }: MediaCarry,
) {
	const known = tables.get(from.sectionTipo);
	for (const table of known === undefined ? RECORD_TABLES : [known]) {
		assertMatrixTable(table);
		const [row] = (await sql.unsafe(
			`SELECT data, relation, "string", "number", date, iri, geo, media, misc FROM "${table}"
			  WHERE section_tipo = $1 AND section_id = $2 LIMIT 1`,
			[from.sectionTipo, from.sectionId],
		)) as Record<string, unknown>[];
		if (row === undefined) continue;
		tables.set(from.sectionTipo, table);
		const columns = Object.fromEntries(
			Object.entries(row).map(([column, bag]) => [column, renamedKeys(bag, from, map)]),
		);
		return recordFromColumns(to.sectionTipo, to.sectionId, columns);
	}
	return null;
}

function renamedKeys(bag: unknown, from: ComponentAddress, map: AddressMap): unknown {
	if (bag === null || bag === undefined) return bag;
	return Object.fromEntries(
		Object.entries(objectOf(bag)).map(([componentTipo, value]) => [
			map.after({ ...from, componentTipo }).componentTipo,
			value,
		]),
	);
}

/** No planned name is taken, or still held by a file that has yet to leave it. */
async function assertNamesFree(renames: readonly MediaRename[]): Promise<void> {
	const targets = new Map<string, string>();
	for (const { from, to } of renames) {
		reachable(from);
		const other = targets.get(to);
		if (other !== undefined)
			refuse('media_move_collision', `${other} and ${from} would both be named ${to}`);
		targets.set(to, from);
		if (await exists(reachable(to)))
			refuse('media_move_collision', `${from} would be named ${to}, and that file exists`);
	}
}

/** The place of a planned name; refused behind a link the path law forbids (path.ts). */
function reachable(path: string): string {
	try {
		return absoluteFromRelative(path);
	} catch (error) {
		// swallow:probe the path law's refusal, said again as the definition file's own
		if (!isDedaloError(error) || error.code !== 'media.invalid_path') throw error;
	}
	return refuse(
		'media_move_linked',
		`${path} is behind a symbolic link that leaves its media type folder, where Dédalo writes nothing (mount the volume there instead of linking it)`,
	);
}

async function exists(path: string): Promise<boolean> {
	return await lstat(path).then(
		() => true,
		(error: unknown) => {
			// swallow:probe the name is free; any other error is thrown
			if (isAbsent(error)) return false;
			throw error;
		},
	);
}

// ---------------------------------------------------------------------------
// The stored file names
// ---------------------------------------------------------------------------

/** The `media_values` carrier: the names every moved record and its history store. */
async function carryMediaValues(carry: MediaCarry, door: MoverDoor): Promise<void> {
	for (const table of [...RECORD_TABLES, 'matrix_time_machine']) {
		const history = table === 'matrix_time_machine';
		let rows = 0;
		const walk = {
			door,
			tipos: [],
			where: mediaValueRows(carry.map, history),
			columns: [history ? 'data' : 'media'],
			rewrite: (text: string) => movedMediaText(text, carry),
			actor: carry.actor,
		};
		await walkReferences(table, walk, carry.recorder, {
			onRow: () => {
				rows += 1;
			},
		});
		if (rows > 0)
			carry.recorder.record({
				op: 'rewrite_media_names',
				table,
				target: history ? 'data' : 'media',
				detail: `stored file names (${rows} rows)`,
			});
	}
}

/** Which rows a `media_values` walk reads: the media of the moved addresses. */
function mediaValueRows(map: AddressMap, history: boolean): { text: string; params: string[] } {
	const [column, own] = history
		? // a component's own history, and a whole-record snapshot holding it (tipo = section_tipo)
			['data', "(tipo = ANY(?) OR (tipo = section_tipo AND jsonb_exists_any(data->'media', ?)))"]
		: ['media', 'jsonb_exists_any(media, ?)'];
	const wanted = movedRows(lastTipos(map), own, 2);
	return {
		text: `"${column}" IS NOT NULL
		        AND ("${column}"::text LIKE '%"file_path"%' OR "${column}"::text LIKE '%_normalized_name"%' OR "${column}"::text LIKE '%"svg_file_data"%')
		        AND (${wanted.text})`,
		params: wanted.params,
	};
}

/** What a path or a name ends at inside a longer text (an svg envelope's `href`). */
const NAME_TOKEN = /[^\s"'<>()]+/g;

/** A stored value with every file name of a moved address at its new name; null: none. */
function movedMediaText(text: string, carry: MediaCarry): { text: string } | null {
	const before = JSON.parse(text) as unknown;
	const after = movedNames(before, carry);
	const next = encodeForJsonb(after);
	return next === encodeForJsonb(before) ? null : { text: next };
}

function movedNames(value: unknown, carry: MediaCarry): unknown {
	if (typeof value === 'string') return movedString(value, carry);
	if (Array.isArray(value)) return value.map((item) => movedNames(item, carry));
	if (value === null || typeof value !== 'object') return value;
	return movedObject(value as Record<string, unknown>, carry);
}

function movedObject(value: Record<string, unknown>, carry: MediaCarry): Record<string, unknown> {
	const next = Object.fromEntries(
		Object.entries(value).map(([key, item]) => [key, movedNames(item, carry)]),
	);
	// a stem-named file's bare name says nothing by itself: it follows its own path
	if (typeof next.file_path === 'string' && next.file_path !== value.file_path)
		next.file_name = splitName(next.file_path).name;
	return next;
}

function movedString(value: string, carry: MediaCarry): string {
	const whole = carry.renamed.get(value);
	if (whole !== undefined) return whole;
	return value.replace(NAME_TOKEN, (token) => movedToken(token, carry));
}

/** One path, URL or bare name. */
function movedToken(token: string, carry: MediaCarry): string {
	const start = mediaPathStart(token);
	const path = token.slice(start);
	const renamed = carry.renamed.get(path);
	if (renamed !== undefined) return token.slice(0, start) + renamed;
	const { dir, name } = splitName(path);
	const own = addressedName(name);
	if (own === null) return token;
	const to = carry.map.after(own.address);
	if (addressKey(own.address) === addressKey(to)) return token;
	const renamedTo = `${buildMediaIdentifier({ ...to, lang: own.lang })}${own.tail}`;
	return `${token.slice(0, start)}${path.includes('/') ? `${folderAfter(dir, to, carry)}/` : ''}${renamedTo}`;
}

/** The folder of a stored path once its record is at `to` (unknown options: it stays). */
function folderAfter(dir: string, to: ComponentAddress, carry: MediaCarry): string {
	const options = carry.options.get(addressKey(to));
	return options === undefined ? dir : movedFolder(dir, to.sectionId, options);
}

/** Where the media-root-relative path starts inside a URL (0: the token itself). */
function mediaPathStart(token: string): number {
	const prefix = `/${config.mediaDir}/`;
	const at = token.indexOf(prefix);
	return at === -1 ? 0 : at + prefix.length - 1;
}
