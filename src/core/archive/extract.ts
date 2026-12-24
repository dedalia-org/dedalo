/**
 * ARCHIVE EXTRACTION — the ONE complete, self-describing extraction of a
 * section set (audit 2026-08-26 P1-10; DATA-10/11/13).
 *
 * WHY A NEW DOOR. Every existing door was enumerated and none is an archive:
 * `pg_dump` is a Postgres container; `tool_export`'s `dedalo_raw` CSV is one
 * section at a time, re-runs the HUMAN-INPUT conform over machine cells on the
 * way back (component_text_area rewrites markup, component_geolocation loses
 * the item id), carries install-local addresses nobody checks, and no bytes;
 * the value formats are display strings; diffusion covers the published subset.
 *
 * WHAT THIS DOOR DOES INSTEAD. It reads each record's ELEVEN jsonb columns as
 * Postgres canonical text — never parsed, never conformed, never re-shaped —
 * and writes them with the ontology subtree that gives them meaning, the media
 * files they own (with digests), and a locator census that names every address
 * pointing outside the set, so the restore can refuse to re-point heritage
 * links at whatever record holds that id elsewhere. The artifact is a
 * directory; its definition is engineering/ARCHIVE_FORMAT.md; the gate that
 * proves the round trip is test/unit/raw_roundtrip_native.test.ts.
 *
 * READ-ONLY on the database. On disk it writes ONLY under `outDir`, which must
 * not already exist (an archive is never merged into a directory that holds
 * something else).
 *
 * OWNER-ONLY ON DISK (RCZ-231). Every line carries a record's eleven columns
 * verbatim: an archive of the Users section holds password hashes and recovery
 * addresses, one of a tool-configuration section the API keys moved there. So
 * the archive is written under the backup door's posture (area_maintenance/
 * backup.ts): every directory 0700 (a registered literal of the directory-mode
 * census, media_tree_provision_native), every file 0600
 * ({@link ARCHIVE_FILE_MODE}), each file created exclusively ('wx' /
 * COPYFILE_EXCL) — never at the umask's 0644 in a 0755 tree, readable by every
 * local account. Gate: test/unit/raw_roundtrip_native.test.ts (RCZ-231 leg).
 *
 * SHAPE OF THIS MODULE. One orchestrator (`extractArchive`) over small,
 * single-purpose steps — each step is a function a reader can hold whole and
 * the complexity ratchet (crap_complexity_ratchet) can cap at 6.
 */

import { createHash } from 'node:crypto';
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	constants as fsConstants,
	mkdirSync,
	openSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { type DdOntologyRow, readDdOntologyRow } from '../db/dd_ontology.ts';
import {
	MATRIX_JSONB_COLUMNS,
	type MatrixJsonbColumn,
	type MatrixRecord,
	readExistingSectionIds,
	readMatrixRecordBatch,
	readSectionIdsOfSection,
} from '../db/matrix.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { writeAllSync } from '../files/durable.ts';
import { listSectionMediaFiles } from '../media/file_ops.ts';
import { requireMediaRoot } from '../media/path.ts';
import {
	getMatrixTableFromTipo,
	getSectionDefinitionTipos,
	getSectionRealTipo,
} from '../ontology/resolver.ts';
import { DEDALO_ENGINE_VERSION } from '../update/build_stamp.ts';
import { DEDALO_DATA_VERSION, formatVersion } from '../update/version.ts';
import {
	ARCHIVE_FORMAT,
	ARCHIVE_FORMAT_VERSION,
	type ArchiveAddress,
	type ArchiveManifest,
	type ArchiveMediaFile,
	type ArchiveOntology,
	type ArchiveRecordLine,
	type ArchiveSection,
	addressesOf,
	addressKey,
	type ExternalReference,
	MANIFEST_FILE,
	MEDIA_DIR,
	mediaArchivePath,
	NOT_ARCHIVED,
	ONTOLOGY_FILE,
	ontologyDigest,
	RECORDS_DIR,
	sha256File,
	sha256Hex,
} from './manifest.ts';

export interface ExtractOptions {
	/** The sections to archive — every record of each. */
	sectionTipos: readonly string[];
	/** Directory to create. Refused when it already exists. */
	outDir: string;
	/** Scratch-root seam (gates); production omits it and the configured root is used. */
	mediaRoot?: string;
	/** Records read per batch. */
	batchSize?: number;
}

export interface ExtractOutcome {
	outDir: string;
	manifest: ArchiveManifest;
}

const DEFAULT_BATCH = 500;

function refuse(message: string, coordinates: Record<string, string | number> = {}): never {
	throw new DedaloError('archive.refused', { message: `archive extract: ${message}`, coordinates });
}

// ── steps ───────────────────────────────────────────────────────────────────

/** Every named tipo must resolve to a table BEFORE anything is written. */
async function resolveSectionTables(sectionTipos: readonly string[]): Promise<Map<string, string>> {
	const tables = new Map<string, string>();
	for (const tipo of sectionTipos) {
		const table = await getMatrixTableFromTipo(tipo);
		if (table === null) {
			throw new DedaloError('section.no_matrix_table', {
				message: `archive extract: '${tipo}' is not a section of this ontology (no matrix table resolves)`,
				coordinates: { section_tipo: tipo },
			});
		}
		tables.set(tipo, table);
	}
	return tables;
}

/**
 * The rows of one root and its DEFINITIONS walk, added to `subtree` (first read
 * wins). Not the section walk: a value stored under a box-parked key still rides
 * in the record columns (delete_data leaves it — section containment law), so
 * its definition must travel too or the artifact is not self-describing.
 */
async function collectSubtree(root: string, subtree: Map<string, DdOntologyRow>): Promise<void> {
	for (const nodeTipo of [root, ...(await getSectionDefinitionTipos(root))]) {
		if (subtree.has(nodeTipo)) continue;
		const row = await readDdOntologyRow(nodeTipo);
		if (row !== null) subtree.set(nodeTipo, row);
	}
}

/**
 * The dd_ontology rows that give the archived records their meaning, keyed by
 * tipo, and the REAL section of every archived one.
 *
 * A VIRTUAL section (a thesaurus hierarchy, an alias — `getSectionRealTipo`
 * returns another tipo) stores its records under the REAL section's component
 * tipos: its own children are list/exclusion decorations. An archive of the
 * virtual section alone must therefore carry the real section's subtree too,
 * or no column key of its records is defined anywhere in the artifact and the
 * restore into an install lacking the real section resolves no table. The
 * same law every child-by-model lookup follows (AGENTS.md "Virtual sections").
 */
async function readSubtree(
	sectionTipos: readonly string[],
): Promise<{ subtree: Map<string, DdOntologyRow>; realOf: Map<string, string> }> {
	const subtree = new Map<string, DdOntologyRow>();
	const realOf = new Map<string, string>();
	for (const tipo of sectionTipos) {
		const real = await getSectionRealTipo(tipo);
		realOf.set(tipo, real);
		await collectSubtree(tipo, subtree);
		if (real !== tipo) await collectSubtree(real, subtree);
	}
	return { subtree, realOf };
}

/**
 * Context rows the subtree names but does not contain: the relation targets of
 * every section node (its matrix_table node among them) and the model node of
 * every archived node. Locator-target sections join later, from the census.
 */
function referencedBySubtree(subtree: Map<string, DdOntologyRow>): Set<string> {
	const referenced = new Set<string>();
	for (const row of subtree.values()) {
		if (row.model_tipo !== null) referenced.add(row.model_tipo);
		if (row.model !== 'section') continue;
		for (const relation of row.relations ?? []) referenced.add(relation.tipo);
	}
	return referenced;
}

/** The locator census being taken while the records are read. */
interface AddressCensus {
	/** One entry per distinct address, with how many stored locators name it. */
	holders: Map<string, { address: ArchiveAddress; holders: number }>;
	/**
	 * The media files copied so far — each record's files are enumerated and
	 * copied in its own batch (RCY-308: a media column is never kept past it).
	 */
	mediaFiles: ArchiveMediaFile[];
	/**
	 * Each source file's first entry. Two records may own ONE file (a PHP-era pair
	 * under one image_id stem, WC-2026-11-12): it is copied once and listed once
	 * per owner (RDA-900).
	 */
	mediaCopies: Map<string, ArchiveMediaFile>;
}

/** The NDJSON line of one record: section_id + all eleven columns as raw text. */
function recordLineOf(id: number, row: MatrixRecord): ArchiveRecordLine {
	const columns = {} as Record<MatrixJsonbColumn, string | null>;
	for (const column of MATRIX_JSONB_COLUMNS) columns[column] = row.rawText[column] ?? null;
	return { section_id: id, columns };
}

/** Take one row into the census: its addresses (from the parsed twin). */
function censusRow(row: MatrixRecord, census: AddressCensus): void {
	for (const address of addressesOf(row.columns)) {
		const key = addressKey(address);
		const entry = census.holders.get(key) ?? { address, holders: 0 };
		entry.holders += 1;
		census.holders.set(key, entry);
	}
}

/** The mode of every file of an archive (owner-only — see the header). */
export const ARCHIVE_FILE_MODE = 0o600;

/**
 * Write records/<tipo>.ndjson for one section, a batch at a time — APPENDED and
 * HASHED as it goes (RCY-308: a catalogue-scale section is never one string) —
 * copying each record's media in its batch; returns its manifest entry.
 */
async function extractSectionRecords(
	section: { tipo: string; table: string; realTipo: string },
	ids: readonly number[],
	options: { outDir: string; batchSize: number; mediaRoot: string | undefined },
	census: AddressCensus,
): Promise<ArchiveSection> {
	const { tipo, table } = section;
	const file = `${RECORDS_DIR}/${tipo}.ndjson`;
	const hash = createHash('sha256');
	const fd = openSync(join(options.outDir, file), 'wx', ARCHIVE_FILE_MODE);
	try {
		for (let start = 0; start < ids.length; start += options.batchSize) {
			const batch = ids.slice(start, start + options.batchSize);
			const rows = await readMatrixRecordBatch(table, tipo, batch);
			const text = await extractBatch(tipo, batch, rows, options, census);
			hash.update(text);
			writeAllSync(fd, text);
		}
	} finally {
		closeSync(fd);
	}
	return {
		section_tipo: tipo,
		real_section_tipo: section.realTipo === tipo ? null : section.realTipo,
		matrix_table: table,
		record_count: ids.length,
		file,
		sha256: hash.digest('hex'),
	};
}

/** One batch's NDJSON text (a line per record, each newline-terminated); its census and media taken. */
async function extractBatch(
	tipo: string,
	batch: readonly number[],
	rows: Map<number, MatrixRecord>,
	options: { outDir: string; mediaRoot: string | undefined },
	census: AddressCensus,
): Promise<string> {
	let text = '';
	for (const id of batch) {
		const row = rows.get(id);
		if (row === undefined) refuse(`record ${tipo}/${id} vanished during extraction`);
		text += `${JSON.stringify(recordLineOf(id, row))}\n`;
		censusRow(row, census);
		await copyRecordMedia(tipo, id, row, options, census);
	}
	return text;
}

/** Split the census into internal locators (count) and distinct external references. */
function classifyReferences(
	census: AddressCensus,
	archivedIds: Map<string, Set<number>>,
): { internal: number; external: ExternalReference[] } {
	let internal = 0;
	const external: ExternalReference[] = [];
	for (const { address, holders } of census.holders.values()) {
		if (archivedIds.get(address.section_tipo)?.has(address.section_id)) {
			internal += holders;
			continue;
		}
		external.push({ ...address, exists_in_source: false, holders });
	}
	external.sort((a, b) => (addressKey(a) < addressKey(b) ? -1 : 1));
	return { internal, external };
}

function groupBySection(references: ExternalReference[]): Map<string, ExternalReference[]> {
	const bySection = new Map<string, ExternalReference[]>();
	for (const reference of references) {
		const list = bySection.get(reference.section_tipo) ?? [];
		list.push(reference);
		bySection.set(reference.section_tipo, list);
	}
	return bySection;
}

/** Existence in the SOURCE, one query per target section (an address into no section stays false). */
async function markExistsInSource(external: ExternalReference[]): Promise<void> {
	for (const [tipo, references] of groupBySection(external)) {
		const table = await getMatrixTableFromTipo(tipo);
		if (table === null) continue;
		const ids = references.map((r) => r.section_id);
		const present = await readExistingSectionIds(table, tipo, ids);
		for (const reference of references) {
			reference.exists_in_source = present.has(reference.section_id);
		}
	}
}

/** ontology.json: the subtree rows (sorted) + the referenced rows not in the subtree. */
async function writeOntologyFile(
	outDir: string,
	subtree: Map<string, DdOntologyRow>,
	referencedTipos: Set<string>,
): Promise<{ subtreeRows: DdOntologyRow[]; referenced: DdOntologyRow[]; text: string }> {
	const referenced: DdOntologyRow[] = [];
	for (const tipo of [...referencedTipos].sort()) {
		if (subtree.has(tipo)) continue;
		const row = await readDdOntologyRow(tipo);
		if (row !== null) referenced.push(row);
	}
	const subtreeRows = [...subtree.values()].sort((a, b) => (a.tipo < b.tipo ? -1 : 1));
	const ontology: ArchiveOntology = { subtree: subtreeRows, referenced };
	const text = `${JSON.stringify(ontology, null, '\t')}\n`;
	writeFileSync(join(outDir, ONTOLOGY_FILE), text, { mode: ARCHIVE_FILE_MODE, flag: 'wx' });
	return { subtreeRows, referenced, text };
}

/** The manifest's media order; the owners of one path stay in extraction order. */
function byPath(a: ArchiveMediaFile, b: ArchiveMediaFile): number {
	if (a.path === b.path) return 0;
	return a.path < b.path ? -1 : 1;
}

/** Copy one owned media file under media/<root-relative>; returns its manifest entry. */
function copyMediaFile(
	absolutePath: string,
	owner: Pick<ArchiveMediaFile, 'section_tipo' | 'section_id'>,
	roots: { mediaRoot: string; outDir: string },
): ArchiveMediaFile {
	const rootRelative = `/${relative(roots.mediaRoot, absolutePath).split(sep).join('/')}`;
	const target = join(roots.outDir, mediaArchivePath(rootRelative));
	mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	copyFileSync(absolutePath, target, fsConstants.COPYFILE_EXCL);
	chmodSync(target, ARCHIVE_FILE_MODE); // the copy takes the SOURCE's mode
	return {
		path: rootRelative,
		sha256: sha256File(target),
		bytes: Bun.file(target).size,
		...owner,
	};
}

/**
 * Every file ONE record owns as the engine's own path grammar resolves it
 * (every quality × extension, the posterframe, the SVG envelope; files_info never
 * consulted), copied now — while its batch is in hand.
 */
async function copyRecordMedia(
	sectionTipo: string,
	sectionId: number,
	row: MatrixRecord,
	options: { outDir: string; mediaRoot: string | undefined },
	census: AddressCensus,
): Promise<void> {
	const owner = { section_tipo: sectionTipo, section_id: sectionId };
	const files = await recordMediaFiles(owner, row, options.mediaRoot);
	if (files.size === 0) return;
	const roots = { mediaRoot: requireMediaRoot(options.mediaRoot), outDir: options.outDir };
	for (const absolutePath of files) {
		const copied =
			census.mediaCopies.get(absolutePath) ?? copyMediaFile(absolutePath, owner, roots);
		census.mediaCopies.set(absolutePath, copied);
		census.mediaFiles.push({ ...copied, ...owner });
	}
}

/** The files one record owns, each once; a record whose media cannot be listed is refused. */
async function recordMediaFiles(
	owner: { section_tipo: string; section_id: number },
	row: MatrixRecord,
	mediaRoot: string | undefined,
): Promise<Set<string>> {
	const media = row.columns.media;
	if (media === null || media === undefined || typeof media !== 'object') return new Set();
	const outcome = await listSectionMediaFiles(
		owner.section_tipo,
		owner.section_id,
		media as Record<string, unknown[]>,
		{ mediaRoot },
	);
	if (outcome.errors.length > 0) {
		refuse(
			`media of ${owner.section_tipo}/${owner.section_id} could not be enumerated: ${outcome.errors.join('; ')}`,
			owner,
		);
	}
	return new Set(outcome.files);
}

/**
 * The archive's own directory, owner-only (see the header), and its records
 * folder. Created NON-recursively: a directory that appeared since the
 * existence check is refused (EEXIST), never written into. Its parent is made
 * as the operator's umask says — it is not the archive's.
 */
function createArchiveDir(outDir: string): void {
	mkdirSync(dirname(outDir), { recursive: true });
	mkdirSync(outDir, { mode: 0o700 });
	mkdirSync(join(outDir, RECORDS_DIR), { mode: 0o700 });
}

// ── orchestrator ────────────────────────────────────────────────────────────

/**
 * Extract `sectionTipos` into `outDir`. Order of work: records, a batch at a
 * time (the locator census taken from the parsed twin of each row while the
 * RAW text is what gets written; each record's media copied in its batch —
 * RCY-308: neither a section's text nor its media columns are held whole),
 * then the ontology, then the manifest LAST — a directory without a manifest
 * is by definition not an archive. What the run keeps in memory: the archived
 * ids per section, the distinct addresses of the census, the media file list
 * (the manifest's own lists).
 */
export async function extractArchive(options: ExtractOptions): Promise<ExtractOutcome> {
	const sectionTipos = [...new Set(options.sectionTipos)];
	if (sectionTipos.length === 0) refuse('no sections named');
	if (existsSync(options.outDir)) {
		refuse(`output directory already exists: ${options.outDir}`, { outDir: options.outDir });
	}
	const tables = await resolveSectionTables(sectionTipos);
	createArchiveDir(options.outDir);

	const { subtree, realOf } = await readSubtree(sectionTipos);
	const referencedTipos = referencedBySubtree(subtree);

	const census: AddressCensus = { holders: new Map(), mediaFiles: [], mediaCopies: new Map() };
	const archivedIds = new Map<string, Set<number>>();
	const sections: ArchiveSection[] = [];
	const batch = {
		outDir: options.outDir,
		batchSize: options.batchSize ?? DEFAULT_BATCH,
		mediaRoot: options.mediaRoot,
	};
	for (const tipo of sectionTipos) {
		const table = tables.get(tipo) as string;
		const ids = await readSectionIdsOfSection(table, tipo);
		archivedIds.set(tipo, new Set(ids));
		const realTipo = realOf.get(tipo) as string;
		sections.push(await extractSectionRecords({ tipo, table, realTipo }, ids, batch, census));
	}

	const references = classifyReferences(census, archivedIds);
	await markExistsInSource(references.external);
	for (const reference of references.external) referencedTipos.add(reference.section_tipo);

	const ontology = await writeOntologyFile(options.outDir, subtree, referencedTipos);
	const mediaFiles = census.mediaFiles.sort(byPath);

	const manifest: ArchiveManifest = {
		format: ARCHIVE_FORMAT,
		format_version: ARCHIVE_FORMAT_VERSION,
		created_at: new Date().toISOString(),
		engine_version: formatVersion(DEDALO_DATA_VERSION),
		engine_release: DEDALO_ENGINE_VERSION,
		ontology: {
			file: ONTOLOGY_FILE,
			sha256: sha256Hex(ontology.text),
			digest: ontologyDigest(ontology.subtreeRows),
			subtree_count: ontology.subtreeRows.length,
			referenced_count: ontology.referenced.length,
		},
		sections,
		media: { file_count: mediaFiles.length, files: mediaFiles },
		references,
		not_archived: [...NOT_ARCHIVED],
	};
	mkdirSync(join(options.outDir, MEDIA_DIR), { recursive: true, mode: 0o700 });
	writeFileSync(join(options.outDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, '\t')}\n`, {
		mode: ARCHIVE_FILE_MODE,
		flag: 'wx',
	});
	return { outDir: options.outDir, manifest };
}
