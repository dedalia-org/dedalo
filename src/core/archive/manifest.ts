/**
 * THE ARCHIVE FORMAT — types, digests and the manifest reader/writer shared by
 * the extraction (extract.ts) and the restore (restore.ts).
 *
 * WHAT AN ARCHIVE IS. A DIRECTORY (the operator tars it; a container format
 * would be one more thing a reader in 2060 has to open) holding, for a SET of
 * sections, everything needed to reconstruct their records in a database that
 * never held them — and nothing that needs this codebase to be read:
 *
 *   manifest.json            engine version, format version, the section list
 *                            with matrix table + record count, the ontology
 *                            digest, the locator census (internal / external),
 *                            one sha256 per file, what is deliberately absent
 *   ontology.json            the dd_ontology rows of every archived section's
 *                            subtree (verbatim), plus the bare rows the subtree
 *                            REFERENCES (the matrix_table node, the section node
 *                            of every locator target outside the set, the model
 *                            node of every archived node) — read-only context
 *   records/<tipo>.ndjson    one line per record: section_id + ALL eleven jsonb
 *                            columns as the Postgres canonical text of each
 *                            (null = SQL NULL) — not conformed, not re-shaped
 *   media/<relative path>    byte copies of every media file the records own,
 *                            at their media-root-relative path
 *
 * WHY THE COLUMNS TRAVEL AS TEXT, NOT AS NESTED JSON. A jsonb value's canonical
 * text is the ONE lossless representation this engine has of a stored column:
 * it keeps `1.10` a numeric (a JSON.parse/stringify hop makes it `1.1`), keeps
 * key order and spacing canonical, and re-binds byte-identical through
 * `$n::text::jsonb`. The text is itself JSON, so a reader without this codebase
 * parses each string once and has the value; the cost is one level of quoting.
 *
 * WHAT IS NOT IN IT, STATED IN THE MANIFEST. Time Machine history (state is
 * archived, history is not), the `deleted/` media versions (same rule), AV
 * subtitles (not a quality slot of any media type), and the per-installation
 * counters (a restore raises them from the ids it writes). See
 * engineering/ARCHIVE_FORMAT.md — the format definition this module implements.
 */

import { createHash } from 'node:crypto';
import {
	closeSync,
	constants,
	createReadStream,
	existsSync,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { canonicalJson } from '../concepts/canonical_json.ts';
import { isJsonObject } from '../concepts/guards.ts';
import type { DdOntologyRow } from '../db/dd_ontology.ts';
import type { MatrixJsonbColumn } from '../db/matrix.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { deriveLegacyMachineName } from '../ontology/machine_name.ts';
import { resolveInside } from '../security/path_confinement.ts';
import { parseReleaseVersion } from '../update/release_identity.ts';

/** The format identifier and the version this engine writes and reads. */
export const ARCHIVE_FORMAT = 'dedalo-archive';
export const ARCHIVE_FORMAT_VERSION = 1;

export const MANIFEST_FILE = 'manifest.json';
export const ONTOLOGY_FILE = 'ontology.json';
export const RECORDS_DIR = 'records';
export const MEDIA_DIR = 'media';

/** A locator target — the address every relation column stores. */
export interface ArchiveAddress {
	section_tipo: string;
	section_id: number;
}

/** An address stored by an archived record that points OUTSIDE the archived set. */
export interface ExternalReference extends ArchiveAddress {
	/** Whether the SOURCE database held that record at extraction time. */
	exists_in_source: boolean;
	/** How many archived locators point at it. */
	holders: number;
}

export interface ArchiveSection {
	section_tipo: string;
	/**
	 * The REAL section when this one is VIRTUAL (`getSectionRealTipo` — a
	 * thesaurus hierarchy, an alias): the records' column keys are ITS component
	 * tipos and its subtree travels in `ontology.subtree`. `null` for a real section.
	 */
	real_section_tipo: string | null;
	matrix_table: string;
	record_count: number;
	/** Archive-relative path of the NDJSON file. */
	file: string;
	sha256: string;
}

export interface ArchiveMediaFile {
	/** Media-root-relative path, leading slash (the files_info.file_path shape). */
	path: string;
	sha256: string;
	bytes: number;
	section_tipo: string;
	section_id: number;
}

export interface ArchiveManifest {
	format: typeof ARCHIVE_FORMAT;
	format_version: number;
	created_at: string;
	/** The DATA version of the engine that wrote it. */
	engine_version: string;
	/** The release that wrote it (`7.0.0-beta.10`). OPTIONAL: archives before it carry none. */
	engine_release?: string;
	ontology: {
		file: string;
		/** sha256 of the file bytes. */
		sha256: string;
		/** sha256 over the canonical form of the SUBTREE rows — the identity of the structure. */
		digest: string;
		subtree_count: number;
		referenced_count: number;
	};
	sections: ArchiveSection[];
	media: {
		file_count: number;
		files: ArchiveMediaFile[];
	};
	references: {
		/** Locators whose target is an archived record. */
		internal: number;
		external: ExternalReference[];
	};
	/** What the format deliberately leaves out, for the reader that would look for it. */
	not_archived: string[];
}

/** ontology.json — the subtree rows (restored) and the referenced rows (context). */
export interface ArchiveOntology {
	subtree: DdOntologyRow[];
	referenced: DdOntologyRow[];
}

/** One NDJSON line of a records file. */
export interface ArchiveRecordLine {
	section_id: number;
	/** jsonb canonical text per column; null = SQL NULL. Every column is present. */
	columns: Record<MatrixJsonbColumn, string | null>;
}

/** What the archive says it leaves out — ONE list, written by extract and read by the docs gate. */
export const NOT_ARCHIVED: readonly string[] = [
	'matrix_time_machine history (state is archived, history is not)',
	'media deleted/ versions (soft-deleted history)',
	'component_av subtitles files',
	'per-installation counters (a restore raises them from the ids it writes)',
];

export function sha256Hex(bytes: Uint8Array | string): string {
	return createHash('sha256').update(bytes).digest('hex');
}

/** Bytes read per step of {@link sha256File} — a file is never held whole (RCY-308). */
const HASH_CHUNK_BYTES = 1 << 20;

/** The sha256 of a file, read in {@link HASH_CHUNK_BYTES} steps (media reach the gigabyte). */
export function sha256File(absolutePath: string): string {
	const hash = createHash('sha256');
	const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
	// SEC7-131: refuse symlinks and non-regular files (FIFO/device) before reading.
	const fd = openSync(
		absolutePath,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		if (!fstatSync(fd).isFile()) {
			invalidArchive(`archive file is not a regular file: ${absolutePath}`);
		}
		for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) {
			hash.update(buffer.subarray(0, read));
		}
	} finally {
		closeSync(fd);
	}
	return hash.digest('hex');
}

/**
 * The ontology digest: sha256 over the canonical form (concepts/canonical_json.ts —
 * a PERSISTED format, pinned there) of the subtree rows, sorted by tipo.
 */
export function ontologyDigest(subtree: readonly DdOntologyRow[]): string {
	const sorted = [...subtree].sort((a, b) => (a.tipo < b.tipo ? -1 : a.tipo > b.tipo ? 1 : 0));
	return sha256Hex(canonicalJson(sorted));
}

/**
 * A row with its machine-name columns STATED, for comparison. An archive written
 * before migration 0015 carries rows WITHOUT the two keys, and a destination row
 * no parser has derived since the migration reads `use_machine_name` NULL; both
 * get the parser's own legacy derivation (ontology/machine_name.ts — the same one
 * the upsert door applies when the restore writes such a row), so an unchanged
 * definition is found unchanged, never a conflict manufactured by a schema bump.
 */
function withStatedMachineName(row: DdOntologyRow): DdOntologyRow {
	if (typeof row.use_machine_name === 'boolean') return row;
	const derived = deriveLegacyMachineName(row);
	return {
		...row,
		machine_name: row.machine_name ?? derived.machine_name,
		use_machine_name: derived.use_machine_name,
	};
}

/**
 * Two ontology rows are the same definition (jsonb columns compared structurally;
 * machine-name columns as derived — withStatedMachineName).
 */
export function ontologyRowsEqual(a: DdOntologyRow, b: DdOntologyRow): boolean {
	return canonicalJson(withStatedMachineName(a)) === canonicalJson(withStatedMachineName(b));
}

/** A refusal of a malformed or tampered artifact — nothing is written on it. */
export function invalidArchive(
	message: string,
	coordinates: Record<string, string | number> = {},
): never {
	throw new DedaloError('archive.invalid', { message: `archive: ${message}`, coordinates });
}

/**
 * Resolve an archive-relative path and CONFINE it: a manifest is untrusted input
 * (it may have been edited in transit), so a `file` or `media.path` that climbs
 * out of the archive directory is refused BEFORE it is read — otherwise
 * `verify` could be made to hash, and report on, any file on the host. The
 * write side has its own gate (the media-root chokepoint); this is the read side.
 */
export function archiveFilePath(archiveDir: string, relativePath: string): string {
	const root = resolve(archiveDir);
	const lexical = resolveInside(root, relativePath, { allowRoot: true });
	if (lexical === null) {
		invalidArchive(`file named by the manifest escapes the archive: ${relativePath}`, {
			file: relativePath,
		});
	}
	if (
		existsSync(root) &&
		resolveInside(root, relativePath, { realpath: true, allowRoot: true }) === null
	) {
		invalidArchive(`file named by the manifest escapes the archive via symlink: ${relativePath}`, {
			file: relativePath,
		});
	}
	return lexical;
}

/** Parse manifest.json — confined through archiveFilePath so symlinks escaping the archive are refused (SEC7-131). */
function parseManifestFile(archiveDir: string): ArchiveManifest {
	const manifestPath = archiveFilePath(archiveDir, MANIFEST_FILE);
	if (!existsSync(manifestPath)) invalidArchive(`no ${MANIFEST_FILE} in '${archiveDir}'`);
	try {
		const fd = openSync(
			manifestPath,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		let raw: string;
		try {
			if (!fstatSync(fd).isFile()) {
				invalidArchive(`${MANIFEST_FILE} is not a regular file`);
			}
			raw = readFileSync(fd, 'utf8');
		} finally {
			closeSync(fd);
		}
		const decoded: unknown = JSON.parse(raw);
		if (!isJsonObject(decoded)) {
			invalidArchive(`${MANIFEST_FILE} must be a JSON object`);
		}
		return {
			format: decoded.format as typeof ARCHIVE_FORMAT,
			format_version: decoded.format_version as number,
			created_at: decoded.created_at as string,
			engine_version: decoded.engine_version as string,
			...statedRelease(decoded.engine_release),
			ontology: decoded.ontology as ArchiveManifest['ontology'],
			sections: decoded.sections as ArchiveSection[],
			media: decoded.media as ArchiveManifest['media'],
			references: decoded.references as ArchiveManifest['references'],
			not_archived: decoded.not_archived as string[],
		};
	} catch (error) {
		if (error instanceof DedaloError) throw error;
		return invalidArchive(`${MANIFEST_FILE} is not readable JSON: ${(error as Error).message}`);
	}
}

/**
 * The release key as read: kept when it is a release name, else as if absent. It only
 * says who wrote the archive; no reader decides anything on it, so it never refuses one.
 */
function statedRelease(value: unknown): { engine_release?: string } {
	return typeof value === 'string' && parseReleaseVersion(value) !== null
		? { engine_release: value }
		: {};
}

/** Format + version: this engine reads exactly one. */
function assertManifestFormat(manifest: ArchiveManifest): void {
	if (manifest.format !== ARCHIVE_FORMAT) {
		invalidArchive(`format is '${String(manifest.format)}', expected '${ARCHIVE_FORMAT}'`);
	}
	if (manifest.format_version !== ARCHIVE_FORMAT_VERSION) {
		invalidArchive(
			`format_version ${String(manifest.format_version)} is not readable by this engine (reads ${ARCHIVE_FORMAT_VERSION})`,
		);
	}
}

/** The lists every reader walks must BE lists. */
function assertManifestShape(manifest: ArchiveManifest): void {
	if (!Array.isArray(manifest.sections) || !Array.isArray(manifest.media?.files)) {
		invalidArchive('manifest lacks sections[] or media.files[]');
	}
	if (!Array.isArray(manifest.references?.external)) {
		invalidArchive('manifest lacks references.external[]');
	}
}

/** One named file: present, inside the archive, and of the stated sha256. */
function assertFileDigest(archiveDir: string, relativePath: string, expected: string): void {
	const path = archiveFilePath(archiveDir, relativePath);
	if (!existsSync(path)) invalidArchive(`file named by the manifest is missing: ${relativePath}`);
	const actual = sha256File(path);
	if (actual !== expected) {
		invalidArchive(`sha256 mismatch on ${relativePath}`, { file: relativePath, expected, actual });
	}
}

/**
 * Read and VERIFY a manifest: shape, format, and the sha256 of every file it
 * names (ontology, records, media). A manifest whose files do not match is
 * refused here, before any reader trusts a byte of them.
 */
export function readManifest(archiveDir: string): ArchiveManifest {
	const manifest = parseManifestFile(archiveDir);
	assertManifestFormat(manifest);
	assertManifestShape(manifest);
	assertFileDigest(archiveDir, manifest.ontology.file, manifest.ontology.sha256);
	for (const section of manifest.sections) {
		assertFileDigest(archiveDir, section.file, section.sha256);
	}
	for (const file of manifest.media.files) {
		assertFileDigest(archiveDir, mediaArchivePath(file.path), file.sha256);
	}
	return manifest;
}

/** Archive-relative location of a media file (its root-relative path under media/). */
export function mediaArchivePath(rootRelativePath: string): string {
	return `${MEDIA_DIR}${rootRelativePath.startsWith('/') ? '' : '/'}${rootRelativePath}`;
}

/** Read ontology.json and verify its digest against the manifest. */
export function readArchiveOntology(
	archiveDir: string,
	manifest: ArchiveManifest,
): ArchiveOntology {
	const ontology = JSON.parse(
		readFileSync(archiveFilePath(archiveDir, manifest.ontology.file), 'utf8'),
	) as ArchiveOntology;
	if (!Array.isArray(ontology.subtree) || !Array.isArray(ontology.referenced)) {
		invalidArchive(`${manifest.ontology.file} lacks subtree[] or referenced[]`);
	}
	const digest = ontologyDigest(ontology.subtree);
	if (digest !== manifest.ontology.digest) {
		invalidArchive('ontology digest mismatch', {
			expected: manifest.ontology.digest,
			actual: digest,
		});
	}
	return ontology;
}

/**
 * SELF-DESCRIPTION: every archived section's own node, and the REAL section's
 * node when it is virtual, must be a row of `subtree` — the rows that define
 * the records' column keys. An artifact failing this cannot be read without a
 * copy of the source ontology, which is the property the format exists for.
 */
export function assertSectionsDescribed(
	manifest: ArchiveManifest,
	ontology: ArchiveOntology,
): void {
	const defined = new Set(ontology.subtree.map((row) => row.tipo));
	for (const section of manifest.sections) {
		for (const tipo of [section.section_tipo, section.real_section_tipo]) {
			if (tipo === null || tipo === undefined || defined.has(tipo)) continue;
			invalidArchive(
				`section '${section.section_tipo}' is not self-describing: node '${tipo}' is not in ${manifest.ontology.file} subtree`,
				{ section_tipo: section.section_tipo, tipo },
			);
		}
	}
}

/**
 * The lines of a UTF-8 file, split on `\n` ONLY and streamed. node:readline also
 * ends a line at U+2028 and U+2029, which a record's text may hold: JSON.stringify
 * and the jsonb text both leave them raw, so such a record was cut in two and its
 * archive could be neither verified nor restored (RDA-867). A line is joined once,
 * whatever the number of chunks it spans.
 */
async function* newlineSplitLines(path: string): AsyncGenerator<string> {
	const input = createReadStream(path, { encoding: 'utf8' });
	let open: string[] = [];
	try {
		for await (const chunk of input) {
			const [head, ...rest] = (chunk as string).split('\n');
			open.push(head as string);
			for (const next of rest) {
				yield open.join('');
				open = [next];
			}
		}
	} finally {
		input.destroy();
	}
	yield open.join('');
}

/**
 * STREAM one section's NDJSON records file, a line at a time (RCY-308: a
 * catalogue-scale section is gigabytes — the restore never holds a file, nor
 * its parsed lines, whole). Every line parsed and shape-checked as it is read;
 * the count is checked against the manifest when the file ends, so a consumer
 * that ran to the end has read a whole, well-formed section. `skip` lines are
 * read (and counted) but not yielded — a resumed restore's done prefix.
 */
export async function* archiveRecordLines(
	archiveDir: string,
	section: ArchiveSection,
	skip = 0,
): AsyncGenerator<ArchiveRecordLine> {
	let count = 0;
	let lineNumber = 0;
	for await (const raw of newlineSplitLines(archiveFilePath(archiveDir, section.file))) {
		lineNumber += 1;
		if (raw === '') continue;
		const line = parseRecordLine(raw, section.file, lineNumber);
		count += 1;
		if (count > skip) yield line;
	}
	assertRecordCount(section, count);
}

/** The manifest's count for a records file, or refused. */
function assertRecordCount(section: ArchiveSection, count: number): void {
	if (count === section.record_count) return;
	invalidArchive(`${section.file} holds ${count} records, manifest says ${section.record_count}`, {
		file: section.file,
	});
}

/**
 * One section's records file WHOLE — for inspection and the gates over small
 * fixtures only. The restore's own reader ({@link archiveRecordLines}), collected.
 */
export function readArchiveRecords(
	archiveDir: string,
	section: ArchiveSection,
): Promise<ArchiveRecordLine[]> {
	return Array.fromAsync(archiveRecordLines(archiveDir, section));
}

/** One records line, or `archive.invalid` naming the file and the line. */
function parseRecordLine(raw: string, file: string, lineNumber: number): ArchiveRecordLine {
	const line = parsedJson(raw) as ArchiveRecordLine | null | undefined;
	if (!Number.isInteger(line?.section_id) || !isJsonObject(line?.columns)) {
		invalidArchive(`malformed record line ${lineNumber} in ${file}`, { file, line: lineNumber });
	}
	return line as ArchiveRecordLine;
}

/** `raw` as JSON; undefined when it is not JSON. */
function parsedJson(raw: string): unknown {
	try {
		const value: unknown = JSON.parse(raw);
		return value;
	} catch {
		// swallow:probe a line that is not JSON: the caller refuses it with its number
		return undefined;
	}
}

/**
 * Every address a record's relation-bearing columns store. Walks `relation` and
 * `relation_search` (the ancestor index — also addresses): each component key
 * holds an array of items, and an item with `section_tipo` + `section_id` is a
 * locator whatever else it carries (a dataframe frame, a tag locator, an index).
 */
export function addressesOf(columns: {
	relation?: unknown;
	relation_search?: unknown;
}): ArchiveAddress[] {
	return [...addressesOfColumn(columns.relation), ...addressesOfColumn(columns.relation_search)];
}

/** The addresses of one relation-bearing column: `{ <component tipo>: [item, …] }`. */
function addressesOfColumn(column: unknown): ArchiveAddress[] {
	const out: ArchiveAddress[] = [];
	if (!isJsonObject(column)) return out;
	for (const items of Object.values(column)) {
		if (!Array.isArray(items)) continue;
		for (const item of items) {
			const address = asAddress(item);
			if (address !== null) out.push(address);
		}
	}
	return out;
}

/** An item is an address when it carries a non-empty `section_tipo` and an integer `section_id`. */
function asAddress(item: unknown): ArchiveAddress | null {
	if (!isJsonObject(item)) return null;
	const { section_tipo, section_id } = item;
	if (typeof section_tipo !== 'string' || section_tipo === '') return null;
	const id = integerOf(section_id);
	return id === null ? null : { section_tipo, section_id: id };
}

function integerOf(value: unknown): number | null {
	const id = typeof value === 'number' ? value : Number(value);
	return Number.isInteger(id) ? id : null;
}

export function addressKey(address: ArchiveAddress): string {
	return `${address.section_tipo}/${address.section_id}`;
}
