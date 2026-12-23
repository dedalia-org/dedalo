/**
 * PUBLISHED FILES — the ONE producer of where a file-format publication lands
 * (audit 2026-08-26 PUB-03 / P1-12).
 *
 * THE DEFECT THIS CLOSES. Publish (src/diffusion/writers/files.ts) resolved the
 * root as `DEDALO_DIFFUSION_FILES_ROOT → MEDIA_PATH`; delete
 * (diffusion_delete.ts) read `MEDIA_PATH` alone — and NEITHER read
 * `config.media.rootPath`, which is where the media root actually comes from on
 * an ordinary install (MEDIA_PATH is a DERIVED default, normally unset). So on
 * the shipped configuration the delete side resolved NO root, every file
 * element went 'pending' forever; with the override set it resolved the WRONG
 * root, found nothing, and reported the unpublish as done while the document
 * stayed public. The rdf file name diverged a second way: publish took the
 * owl:Class label as the first NON-EMPTY term value, delete took the FIRST.
 *
 * WHAT THIS IS. Pure path grammar + the root resolution, in core so BOTH sides
 * import it (diffusion → core is the legal direction, DIFFUSION_SPEC §2.5).
 * `src/diffusion/writers/files.ts` re-exports the root resolver; the rdf writer
 * imports the sanitizer; the delete side imports everything. The lockstep is
 * then an IMPORT, not a prose promise pinned by a test that compares two copies
 * — and `diffusion_scope_tripwire` proves it behaviourally: for every file
 * writer the registry serves, a file planted at THIS module's path is the file
 * the writer's own removeRecords unlinks.
 *
 * Root precedence: `DEDALO_DIFFUSION_FILES_ROOT` (operator override) →
 * `config.media.rootPath` (which already honours DEDALO_TEST_MEDIA_ROOT and the
 * derived default). Neither → MissingDiffusionFilesRootError on BOTH sides: the
 * writer refuses at open(), the delete ledgers 'pending' (never 'unpublished').
 *
 * This module RESOLVES a root that gets written under, so it asks the
 * test-media guard (core/media/test_media_root.ts) like every other resolver.
 */

import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { config } from '../../config/config.ts';
import { readEnv } from '../../config/env.ts';
import { trimChars, trimEndChars, trimStartChars } from '../../config/linear_text.ts';
import { DedaloError } from '../errors/index.ts';
import { assertMediaMounted } from '../media/mounted_tree.ts';
import { assertTestMediaRoot } from '../media/test_media_root.ts';

/**
 * Thrown when no file root is configured (loud config gate). A thin
 * DedaloError family with a fixed code; the sentence stays log-only.
 */
export class MissingDiffusionFilesRootError extends DedaloError {
	constructor() {
		super('diffusion.files_root_missing', {
			message:
				'No diffusion files root configured: set MEDIA_PATH (PHP DEDALO_MEDIA_PATH) ' +
				'or the DEDALO_DIFFUSION_FILES_ROOT override.',
		});
		this.name = 'MissingDiffusionFilesRootError';
	}
}

/**
 * The published-files root — publish and delete call THIS and nothing else.
 * `DEDALO_DIFFUSION_FILES_ROOT` overrides (ops: a volume the public web server
 * exposes); otherwise the media root the rest of the engine resolves.
 * THROWS on an unmounted media volume (mounted_tree.ts): the writer refuses at open(),
 * and an unpublish stays pending — "no file there" on a bare mount point is not a
 * withdrawn file.
 */
export function diffusionFilesRoot(): string {
	const override = readEnv('DEDALO_DIFFUSION_FILES_ROOT');
	const root = override !== undefined && override !== '' ? override : config.media.rootPath;
	if (root === null || root === '') throw new MissingDiffusionFilesRootError();
	assertTestMediaRoot(root, 'diffusionFilesRoot');
	assertMediaMounted(root);
	return root;
}

/**
 * The formats that land ONE FILE PER RECORD — the only ones a per-record
 * unpublish can act on. csv/json are FULL-EXPORT formats (one file per table):
 * a record leaves them only when the element is re-published, so a delete-side
 * debt against them is TERMINAL — reported, never retried (PUB-02).
 */
export const PER_RECORD_FILE_FORMATS: ReadonlySet<string> = new Set(['rdf', 'xml', 'markdown']);

/** The rdf format's consolidated merged document (the old grammar minus the wall-clock date tag). */
export const RDF_MERGED_NAME = 'diffusion_rdf_merged.rdf';
/** The rdf format's consolidated zip. */
export const RDF_ZIP_NAME = 'diffusion_rdf.zip';
/** The xml format's consolidated merged feed. */
export const XML_MERGED_NAME = 'diffusion_xml_merged.xml';
/** The xml format's consolidated zip. */
export const XML_ZIP_NAME = 'diffusion_xml.zip';
/** The markdown format's run archive (the old engine's `diffusion_md_<date>.zip` minus the date tag). */
export const MD_ZIP_NAME = 'diffusion_md.zip';

/**
 * The CONSOLIDATED artifacts a per-record format's close builds next to the
 * record files (merged document + zip, one set per target directory, rebuilt
 * from each run's manifest). A record in them is as public as its own file, so
 * EVERY door that unlinks a record file withdraws them with it
 * ({@link withdrawRecordFiles}, RCY-090 / RCZ-046): the next close re-renders
 * them without the record. ONE definition (RCZ-299): the writers
 * (src/diffusion/writers/{rdf,xml,markdown}.ts) import these names — there is
 * no second copy to drift. `diffusion_consolidated_withdrawn_native` drives
 * all three writers' close and every withdrawing door against this map.
 */
export const CONSOLIDATED_ARTIFACT_NAMES: Readonly<Record<string, readonly string[]>> = {
	rdf: [RDF_MERGED_NAME, RDF_ZIP_NAME],
	xml: [XML_MERGED_NAME, XML_ZIP_NAME],
	markdown: [MD_ZIP_NAME],
};

/**
 * The files ONE record's withdrawal unlinks, those that exist: its canonical
 * per-record file plus every file an earlier engine published for it (RDA-488):
 *  - rdf: the sanitised `{base}_*.rdf` variants, and v6's own names, which it
 *    never sanitised (`nmo:TypeSeriesItem_test3_5_1_2024-03-01 12_30_00.rdf`);
 *  - xml: v6 wrote `<st>_<id>_<user>_<Y-m-d>.xml` straight under `<root>/xml/`,
 *    the directory ABOVE the service one ({@link legacyFlatDir}).
 * Shared by the delete door, the reconcile file-ghost apply and the writers' own
 * removeRecords — one listing. The files may lie in two directories: a caller
 * fsyncs each ({@link directoriesOf}).
 * THROWS on an unmounted media volume, asked HERE and not only when the root was resolved:
 * a run or a lock wait can outlive the mount, and "no file" on the bare mount point would
 * settle a withdrawal that never happened.
 * A caller withdrawing MANY records passes the target's listing (`earlier`, one
 * {@link listEarlierFiles} for all of them): without it each record reads the whole directory.
 */
export function recordFilesToWithdraw(
	filePath: string,
	type: string,
	earlier?: EarlierFiles,
): string[] {
	const slash = filePath.lastIndexOf('/');
	const dir = filePath.slice(0, slash);
	const name = filePath.slice(slash + 1);
	assertMediaMounted(dir);
	const files = existsSync(filePath) ? [filePath] : [];
	if (earlier !== undefined) return [...files, ...(earlier.get(name) ?? [])];
	return [
		...files,
		...earlierFilesOf(dir, type, name),
		...earlierFilesOf(legacyFlatDir(type, dir), type, name),
	];
}

/** The directory v6 published this format into when it is not the service one (xml), else null. */
export function legacyFlatDir(type: string, serviceDir: string): string | null {
	return type === 'xml' ? serviceDir.slice(0, serviceDir.lastIndexOf('/')) : null;
}

/** One target's earlier-engine files, by the canonical name of the record they belong to. */
export type EarlierFiles = ReadonlyMap<string, readonly string[]>;

/** Every earlier-engine file of a target (its service directory, and v6's flat one), read once. */
export async function listEarlierFiles(serviceDir: string, type: string): Promise<EarlierFiles> {
	const byRecord = new Map<string, string[]>();
	if (LEGACY_FILE_NAME[type] === undefined) return byRecord;
	const dirs = [serviceDir, legacyFlatDir(type, serviceDir)].filter((dir) => dir !== null);
	for (const dir of dirs.filter((each) => existsSync(each))) {
		for (const entry of await readdir(dir)) noteEarlierFile(byRecord, type, dir, entry);
	}
	return byRecord;
}

function noteEarlierFile(
	byRecord: Map<string, string[]>,
	type: string,
	dir: string,
	entry: string,
): void {
	const name = canonicalNameOfLegacyFile(type, entry);
	if (name === null) return;
	const files = byRecord.get(name) ?? [];
	files.push(`${dir}/${entry}`);
	byRecord.set(name, files);
}

/** The files of `dir` an earlier engine wrote for the record whose canonical name is `name`. */
function earlierFilesOf(dir: string | null, type: string, name: string): string[] {
	if (dir === null || LEGACY_FILE_NAME[type] === undefined || !existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((entry) => canonicalNameOfLegacyFile(type, entry) === name)
		.map((entry) => `${dir}/${entry}`);
}

/**
 * The names earlier engines gave a per-record file. rdf: `<class>_<st>_<id>_<user>_<Y-m-d H_i_s>`
 * (v6 class.diffusion_rdf.php update_record; root's user id is -1). xml:
 * `<st>_<id>_<user>_<Y-m-d>` (v6 class.diffusion_xml.php write_file).
 */
const LEGACY_FILE_NAME: Readonly<Record<string, RegExp>> = {
	rdf: /_([a-z0-9]+)_([0-9]+)_-?[0-9]*_[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}_[0-9]{2}_[0-9]{2}\.rdf$/,
	xml: /^([a-z0-9]+)_([0-9]+)_-?[0-9]*_[0-9]{4}-[0-9]{2}-[0-9]{2}\.xml$/,
};

/**
 * The canonical (v7) name of the record a file an EARLIER engine wrote belongs to; null for
 * a canonical name and for anything else (merged documents, zips, temp files).
 */
export function canonicalNameOfLegacyFile(type: string, name: string): string | null {
	const match = LEGACY_FILE_NAME[type]?.exec(name) ?? null;
	if (match !== null) {
		const rdfClass = name.slice(0, match.index);
		return publishedRecordFileName(type, match[1] as string, match[2] as string, rdfClass);
	}
	return type === 'rdf' && name.endsWith('.rdf') ? canonicalOfRdfVariant(name) : null;
}

/** A sanitised name holds no '_': `{base}_<anything>.rdf` is a variant of `{base}.rdf`. */
function canonicalOfRdfVariant(name: string): string | null {
	const cut = name.indexOf('_');
	return cut > 0 && /-[a-z0-9]+-[0-9]+$/.test(name.slice(0, cut))
		? `${name.slice(0, cut)}.rdf`
		: null;
}

/** The distinct directories of `files`, sorted: what a withdrawal makes durable. */
export function directoriesOf(files: readonly string[]): string[] {
	return [...new Set(files.map((file) => file.slice(0, file.lastIndexOf('/'))))].sort();
}

/**
 * THE FILE-RECORD WITHDRAWAL RULE (RCY-090 / RCZ-046). Its callers — the delete
 * door (diffusion_delete.ts unlinkRecordFiles), the reconcile file-ghost apply
 * (public_tier_reconcile.ts withdrawFileGhost), a publication run's own
 * removeRecords (writers/files.ts) — each have a behaviour leg
 * (diffusion_consolidated_withdrawn_native, diffusion_unpublish_identity_native).
 * When the record HAD a file (`recordFiles` non-empty), the directory's consolidated set goes FIRST, then
 * the record's files: a failure after the set leaves the record file in place,
 * so a retry repeats the whole step; a run that never reaches its close (a
 * cancel, a failed later batch) leaves no merged copy still holding the record.
 * A never-published record withdraws nothing shared. Missing = already gone
 * (ENOENT is success); any other failure THROWS — the caller answers it as an
 * unconfirmed withdrawal (pending debt), never as done. Durability (the
 * directory fsync) is the caller's: a door fsyncs now, a writer at checkpoint().
 * Answers how many record files were unlinked.
 */
export function withdrawRecordFiles(
	dir: string,
	type: string,
	recordFiles: readonly string[],
): number {
	if (recordFiles.length === 0) return 0;
	assertMediaMounted(dir); // ENOENT below means "already gone" only on the volume itself
	for (const name of CONSOLIDATED_ARTIFACT_NAMES[type] ?? []) unlinkIfPresent(`${dir}/${name}`);
	let unlinked = 0;
	for (const path of recordFiles) {
		if (unlinkIfPresent(path)) unlinked++;
	}
	return unlinked;
}

/** Unlink `path`; false when it was already gone (ENOENT), any other failure throws. */
function unlinkIfPresent(path: string): boolean {
	try {
		unlinkSync(path);
		return true;
	} catch (error) {
		if ((error as { code?: unknown } | null)?.code === 'ENOENT') return false;
		throw error;
	}
}

/** The file extension of a per-record format (PHP get_record_file_path). */
export function perRecordFileExtension(type: string): string | null {
	switch (type) {
		case 'rdf':
			return 'rdf';
		case 'xml':
			return 'xml';
		case 'markdown':
			return 'md';
		default:
			return null;
	}
}

/** PHP sanitize_file_name + beautify (delete-side subset: dash-safe names). */
export function sanitizePublishedFileName(name: string): string {
	let out = name.replace(/[^\w\s\d\-_~,;[\]().]/gu, '');
	out = out.replace(/\.{2,}/g, '');
	out = out.toLowerCase().replace(/[^a-z0-9.]+/g, '-');
	out = out.replace(/[\s_]+/g, '-').replace(/-+/g, '-');
	out = dotsAbsorbHyphens(out).replace(/\.{2,}/g, '.');
	return trimChars(out, '-.');
}

/**
 * Every '.' swallows the hyphens touching it — the linear form of the retired
 * global replace of "hyphens, dot, hyphens" by a dot, which retried its leading
 * hyphen run at each hyphen of a dot-less run: O(run²) (W3 ReDoS lint).
 * A hyphen run between two dots goes with the first dot, as the greedy regex did.
 */
export function dotsAbsorbHyphens(text: string): string {
	const pieces = text.split('.');
	const last = pieces.length - 1;
	return pieces
		.map((piece, index) => {
			const head = index > 0 ? trimStartChars(piece, '-') : piece;
			return index < last ? trimEndChars(head, '-') : head;
		})
		.join('.');
}

/**
 * Per-record file NAME of a per-record format. rdf names carry the owl:Class
 * label (PHP class.diffusion_rdf.php:324-328); xml/markdown are
 * `<st>_<id>.<ext>` (PHP class.diffusion_xml.php:565 / markdown
 * get_record_file_path). Null for a full-export format, or an rdf without its
 * class label.
 */
export function publishedRecordFileName(
	type: string,
	sectionTipo: string,
	sectionId: number | string,
	rdfName?: string | null,
): string | null {
	const extension = perRecordFileExtension(type);
	if (extension === null) return null;
	if (type === 'rdf') {
		if (rdfName === undefined || rdfName === null || rdfName === '') return null;
		return `${sanitizePublishedFileName(`${rdfName}_${sectionTipo}_${sectionId}`)}.${extension}`;
	}
	return `${sectionTipo}_${sectionId}.${extension}`;
}

/** `<root>/<type>/<dirLabel>` — the directory one file target publishes into. */
export function publishedTargetDir(root: string, type: string, dirLabel: string): string {
	return `${root}/${type}/${dirLabel}`;
}

/**
 * The full per-record path — `<root>/<type>/<dirLabel>/<name>` — or null when
 * the format has no per-record file. `dirLabel` is the element's service_name
 * for a 'files' target (the only kind the compiler admits for these formats).
 */
export function publishedRecordFilePath(spec: {
	root: string;
	type: string;
	dirLabel: string;
	sectionTipo: string;
	sectionId: number | string;
	rdfName?: string | null;
}): string | null {
	const name = publishedRecordFileName(spec.type, spec.sectionTipo, spec.sectionId, spec.rdfName);
	if (name === null) return null;
	return `${publishedTargetDir(spec.root, spec.type, spec.dirLabel)}/${name}`;
}

/**
 * The inverse of publishedRecordFileName for the reconcile: which record a
 * file in a per-record target directory belongs to. rdf names end in
 * `-<st>-<id>` after sanitization (tipos are lowercase alphanumerics, so the
 * sanitizer leaves them intact); xml/md are `<st>_<id>`. Null for anything else
 * (merged documents, zips, temp files). A file an earlier engine wrote answers for
 * its record too (RDA-488).
 */
export function parsePublishedRecordFileName(
	type: string,
	name: string,
): { sectionTipo: string; sectionId: number } | null {
	const extension = perRecordFileExtension(type);
	if (extension === null || !name.endsWith(`.${extension}`)) return null;
	const canonical = canonicalNameOfLegacyFile(type, name) ?? name;
	return recordOfStem(type, canonical.slice(0, -(extension.length + 1)));
}

/** The record a canonical name (without its extension) carries, or null. */
function recordOfStem(
	type: string,
	stem: string,
): { sectionTipo: string; sectionId: number } | null {
	const match =
		type === 'rdf' ? /-([a-z0-9]+)-([0-9]+)$/.exec(stem) : /^([a-z0-9]+)_([0-9]+)$/.exec(stem);
	if (match === null) return null;
	const sectionId = Number(match[2]);
	if (!Number.isSafeInteger(sectionId)) return null;
	return { sectionTipo: match[1] as string, sectionId };
}
