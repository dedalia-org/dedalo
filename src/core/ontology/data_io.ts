/**
 * ONTOLOGY DATA IO (PHP core/ontology/class.ontology_data_io.php — the five
 * EXPORT functions, in PHP order):
 *
 *   1. setOntologyIoPath      — resolve + create the versioned IO dir
 *                               <ONTOLOGY_DATA_IO_DIR>/<major>.<minor>
 *   2. updateOntologyInfo     — persist the installation metadata (version,
 *                               date, entity, host, active_ontologies) into
 *                               component ontology18 of dd0/1 (lg-nolan)
 *   3. exportOntologyInfo     — write that same value to <io>/ontology.json,
 *                               plus `files_sha256` (U-41: the digest of every
 *                               served <name>.copy.gz — so it runs AFTER 4)
 *   4. exportToFile /         — psql client-side `\copy … TO PROGRAM 'gzip…'`
 *      exportPrivateListsToFile  dumps of matrix_ontology (per TLD) and
 *                               matrix_dd (private lists) into <io>/*.copy.gz
 *   5. exportLlmMap           — write <io>/ontology_llm_map.json (built by
 *                               src/ai/mcp/tools/llm_map.ts, lazy import)
 *
 * Error semantics mirror PHP: soft failures return {ok:false, errors:[…]}
 * responses; a COPY export that FAILS THROWS (PHP throws an Exception when the
 * output file never appears — the tool-level caller catches and aborts).
 *
 * U-21 — every served file is published ATOMICALLY: written to a temp sibling
 * in the same directory, verified (the COPY's psql exit code, then a full
 * streaming gunzip of the result), fsynced, renamed over the served path, and
 * the directory fsynced. A failed or truncated export therefore leaves the
 * PREVIOUS served file untouched and reports failure — before this, `gzip -c >`
 * wrote straight onto the served path and a psql failure left a valid-looking
 * truncated slice that a consumer would import (DELETE + partial COPY).
 *
 * COMP-06 hardening (ported): tld validated /^[a-z]{2,}$/ (safeTld), the
 * derived section_tipo re-validated /^[a-zA-Z0-9_]+$/, and the output file
 * path confined under the IO dir BEFORE any interpolation into the psql
 * command — because `TO PROGRAM` runs a shell on the psql client side.
 *
 * The import/remote half of the PHP class (import_from_file,
 * import_private_lists_from_file, download_remote_ontology_file,
 * get_ontology_update_info, check_remote_server + the
 * backup::import_from_copy_file twin) lives in data_io_import.ts
 * (UPDATE_PROCESS Phase 2 — the former ledgered deferral is CLOSED; the
 * pipeline orchestrator is ontology_update.ts, WC-023).
 */

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { config } from '../../config/config.ts';
import { readString } from '../../config/readers.ts';
import { compareLocators, type Locator } from '../concepts/locator.ts';
import { readMatrixRecord } from '../db/matrix.ts';
import { MATRIX_COPY_COLUMNS } from '../db/matrix_write.ts';
import { pgLiteral, psqlCopyFile } from '../db/pg_quote.ts';
import { sql } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { type ReportIssue, reportIssue } from '../errors/report_issue.ts';
import { publishTempAsync, writeTextFileDurablyAsync } from '../files/durable_async.ts';
import { tempPathFor } from '../files/temp_path.ts';
import { connFromConfig, runPsqlScript } from '../install/pg_exec.ts';
import { emit } from '../log/emit.ts';
import { currentApplicationLang } from '../resolve/request_lang.ts';
import { saveComponentData } from '../section/record/save_component.ts';
import {
	DEDALO_DATA_VERSION,
	DEDALO_VERSION_MAJOR_MINOR,
	formatVersion,
} from '../update/version.ts';
import { copyProgramPathRefusal, gzipToFileProgram, hostilePathByte } from './copy_program.ts';
import { isTestFixtureFile, isTestFixtureTld } from './core_tlds.ts';
import { pickLangValue } from './manifest_lang_pick.ts';
import {
	normalizeOntologyDependencies,
	type OntologyDependency,
	storedDependenciesValue,
} from './ontology_dependencies.ts';
import {
	DATA_NOLAN,
	HIERARCHY_ACTIVE,
	HIERARCHY_TARGET_SECTION,
	HIERARCHY_TERM,
	HIERARCHY_TLD,
	HIERARCHY_TYPES_NAME,
	HIERARCHY_TYPES_SECTION,
	HIERARCHY_TYPOLOGY,
	ONTOLOGY_MAIN_SECTION,
	ONTOLOGY_PROPERTIES,
	SI_NO_YES,
	YES_NO_SECTION,
} from './ontology_tipos.ts';
import { getColumnNameByModel, getMatrixTableFromTipo, getModelByTipo } from './resolver.ts';
import { hierarchyTld } from './tld.ts';

/** The dd0 main-section identity of the ontology metadata record (PHP dd1). */
const INFO_SECTION_TIPO = 'dd0';
const INFO_SECTION_ID = 1;

/**
 * The outcome every IO function returns — an INTERNAL narrative object, not a
 * wire envelope: the tool/widget callers aggregate `msg`/`errors` across many
 * TLDs and build the response themselves. `ok` is the discriminator (never
 * `result`: that name is the legacy wire body's, and this shape is not one).
 */
export interface OntologyIoResponse {
	ok: boolean;
	msg: string;
	/** Fixed sentences, and the ReportIssue of a caught failure (P2-23 — never raw text). */
	errors: (string | ReportIssue)[];
	[key: string]: unknown;
}

// ---------------------------------------------------------------------------
// 1. setOntologyIoPath
// ---------------------------------------------------------------------------

/**
 * Resolve the versioned IO directory (<base>/<major>.<minor>) and create it
 * when absent (PHP set_ontology_io_path). Returns `{ error }` (path + errno) when the directory
 * cannot be created (PHP create_directory failure), never throws.
 * `baseDir` is a test seam; production callers use the config catalog key.
 */
/** Human-readable byte size (1 decimal for KB/MB). */
function humanSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Describe a written export file for the operator: its path RELATIVE to the configured
 * `ONTOLOGY_DATA_IO_DIR` base (so it reads e.g. `7.0/es.copy.gz` regardless of where the
 * base lives) and its on-disk size. `knownBytes` short-circuits the stat when the caller
 * already has the byte count (Bun.write returns it); the psql/gzip files are stat'd.
 * Returns `{ path, bytes, note }` where `note` is the ` (path, size)` message suffix.
 */
function describeWrittenFile(
	absPath: string,
	knownBytes?: number,
): { path: string; bytes: number; note: string } {
	const bytes =
		knownBytes !== undefined ? knownBytes : existsSync(absPath) ? statSync(absPath).size : 0;
	const path = relative(config.ops.ontologyDataIoDir, absPath) || absPath;
	return { path, bytes, note: ` → ${path} (${humanSize(bytes)})` };
}

export function setOntologyIoPath(
	baseDir: string = config.ops.ontologyDataIoDir,
): string | { error: string } {
	// Only major.minor feed the IO path (patch releases share one dir, PHP parity).
	const ioPath = join(baseDir, DEDALO_VERSION_MAJOR_MINOR);
	const hostile = hostilePathByte(resolve(ioPath));
	if (hostile !== null) {
		emit({
			severity: 'error',
			subsystem: 'ontology_data_io',
			event: 'unusable_io_dir',
			fields: { dir: ioPath, holds: hostile },
		});
		return {
			error: `the ontology IO directory (ONTOLOGY_DATA_IO_DIR) holds ${JSON.stringify(hostile)}, a character psql cannot be given in a path — use a directory without it`,
		};
	}
	try {
		mkdirSync(ioPath, { recursive: true });
	} catch (error) {
		console.error(`[ontology_data_io] unable to create IO dir '${ioPath}':`, error);
		const cause = (error as NodeJS.ErrnoException).code ?? 'unknown error (see the server log)';
		return {
			// SEC7-079: keep full ioPath in server logs only; return non-path label to client.
			error: `unable to create the ontology IO directory (ONTOLOGY_DATA_IO_DIR/${DEDALO_VERSION_MAJOR_MINOR}): ${cause} (check ONTOLOGY_DATA_IO_DIR is writable by the service user)`,
		};
	}
	return ioPath;
}

// ---------------------------------------------------------------------------
// Active-ontologies census (shared by get_ontologies + updateOntologyInfo)
// ---------------------------------------------------------------------------

/** One census entry (PHP ontology::row_to_element, the exported subset). */
export interface OntologyCensusEntry {
	target_section_tipo: string;
	tld: string;
	name: string | null;
	/** Raw term-component items (PHP name_data = component get_data()). */
	name_data: unknown;
	typology_id: number | null;
	typology_name: string | null;
	/**
	 * The DECLARED dependencies (hierarchy60 "Dependencies", the row's
	 * `misc.hierarchy60[0].value`), normalized by THE shared normalizer
	 * (ontology_dependencies.ts normalizeOntologyDependencies — the same one the
	 * importer applies): `{tld, main, mandatory}` objects, `(tld, main)`
	 * deduplicated, invalid items dropped into the census `errors`. The key is
	 * PRESENT only when the row declares (a stored `[]` is declared: needs
	 * nothing); absent = NOT DECLARED
	 * (WC-2026-10-10-ontology-dependencies-hierarchy60).
	 */
	dependencies?: OntologyDependency[];
}

/** One matrix_ontology_main row as the census reads it. */
interface RegistryRow {
	section_id: number;
	string: Record<string, unknown[]> | null;
	relation: Record<string, unknown[]> | null;
	misc: Record<string, unknown> | null;
}

/** One `ontology.json` active_ontologies item (the export's wire shape). */
export interface ActiveOntologyInfo {
	tld: string;
	name: string | null;
	name_data: unknown;
	typology_id: number | null;
	typology_name: string | null;
	/** Present only when declared (see OntologyCensusEntry.dependencies). */
	dependencies?: OntologyDependency[];
}

/**
 * app-lang value of a string component's items, with any-non-empty fallback.
 * THE rule lives in the pure leaf manifest_lang_pick.ts (the installer's
 * thesaurus list re-picks with it before config may load); re-exported here
 * for the ontology and thesaurus censuses.
 */
export { pickLangValue };

/**
 * Resolve the display name of a typology record (hierarchy16 off hierarchy13/id).
 * Shared with the thesaurus census (hierarchy_census.ts).
 */
export async function resolveTypologyName(
	typologyId: number,
	lang: string,
): Promise<string | null> {
	const table = await getMatrixTableFromTipo(HIERARCHY_TYPES_SECTION);
	if (table === null) return null;
	const record = await readMatrixRecord(table, HIERARCHY_TYPES_SECTION, typologyId);
	const items = (record?.columns.string as Record<string, unknown[]> | null)?.[
		HIERARCHY_TYPES_NAME
	] as { lang?: string; value?: unknown }[] | undefined;
	const value = pickLangValue(items, lang);
	return value === '' ? null : value;
}

/**
 * The declared dependencies of one registry row (`misc.hierarchy60[0].value`)
 * through THE shared normalizer; undefined when the row declares nothing (or
 * declares a non-list — warned). Every normalizer warning becomes a census
 * error line naming the row (`<registrySectionTipo>/<section_id>`): invalid
 * items are dropped, never fatal. Shared by both registries — ontology35 here,
 * hierarchy1 in the thesaurus census (hierarchy_census.ts).
 */
export function declaredDependencies(
	row: { section_id: number; misc: Record<string, unknown> | null },
	ownTld: string,
	errors: string[],
	registrySectionTipo: string = ONTOLOGY_MAIN_SECTION,
): OntologyDependency[] | undefined {
	const warnings: string[] = [];
	const dependencies = normalizeOntologyDependencies(
		ownTld,
		storedDependenciesValue(row.misc),
		warnings,
	);
	for (const warning of warnings) {
		errors.push(`${registrySectionTipo}/${row.section_id}: ${warning}`);
	}
	return dependencies ?? undefined;
}

/**
 * Does a radio-button relation (hierarchy4 active, hierarchy125 active in
 * thesaurus) hold `yes` — its FIRST locator pointing at dd64/1? Locator
 * equality goes through the ONE law (compareLocators — PHP-loose section_id),
 * never an inline compare. Shared by both registry censuses.
 */
export function isYesLocator(items: unknown[] | undefined): boolean {
	const first = items?.[0];
	if (first === undefined || first === null || typeof first !== 'object') return false;
	return compareLocators(
		first as Locator,
		{ section_tipo: YES_NO_SECTION, section_id: SI_NO_YES } as Locator,
		['section_tipo', 'section_id'],
	);
}

/** `entry` with `dependencies` attached only when declared (absent ≠ empty). */
export function withDependencies<T extends object>(
	entry: T,
	dependencies: OntologyDependency[] | undefined,
): T & { dependencies?: OntologyDependency[] } {
	return dependencies === undefined ? entry : { ...entry, dependencies };
}

/**
 * Walk every matrix_ontology_main (ontology35) record and resolve the UI/
 * metadata fields. THE shared census: tool_ontology_parser get_ontologies
 * consumes it whole (PHP ontology::get_all_main_ontology_records walk), and
 * updateOntologyInfo consumes the `activeOnly` subset (PHP
 * ontology::get_active_elements — hierarchy4 locator → dd64/1 'yes').
 * Records missing target/tld are skipped NON-fatally into `errors`.
 * Each entry also carries its DECLARED dependencies when the row declares them
 * (`dependencies` — hierarchy60 in `misc`, see declaredDependencies).
 */
export async function getActiveOntologies(
	options: { activeOnly?: boolean } = {},
): Promise<{ ontologies: OntologyCensusEntry[]; errors: string[] }> {
	const activeOnly = options.activeOnly === true;
	// The name / typology picks follow the REQUEST application lang (T2-OX7-1b;
	// PHP DEDALO_APPLICATION_LANG is per-request); name_data keeps every item.
	const appLang = currentApplicationLang();
	const errors: string[] = [];

	const rows = (await sql.unsafe(
		`SELECT section_id, string, relation, misc FROM "matrix_ontology_main" WHERE section_tipo = $1 ORDER BY section_id ASC`,
		[ONTOLOGY_MAIN_SECTION],
	)) as RegistryRow[];

	const ontologies: OntologyCensusEntry[] = [];
	for (const row of rows) {
		const stringCol = row.string ?? {};
		const relationCol = row.relation ?? {};

		// PHP get_active_elements filter: hierarchy4 first locator must point
		// at dd64/1 ('yes') — isYesLocator, the ONE locator-equality law.
		if (activeOnly && !isYesLocator(relationCol[HIERARCHY_ACTIVE])) continue;

		const targetSectionTipo = pickLangValue(stringCol[HIERARCHY_TARGET_SECTION] as never, appLang);
		if (targetSectionTipo === '') {
			errors.push(
				`Skipped hierarchy without target section tipo: ${ONTOLOGY_MAIN_SECTION}, ${row.section_id}`,
			);
			continue;
		}
		const tld = hierarchyTld(pickLangValue(stringCol[HIERARCHY_TLD] as never, appLang)) ?? '';
		if (tld === '') {
			errors.push(`Skipped hierarchy without tld: ${ONTOLOGY_MAIN_SECTION}, ${row.section_id} `);
			continue;
		}
		const nameItems = stringCol[HIERARCHY_TERM] as { lang?: string; value?: unknown }[] | undefined;
		const nameValue = pickLangValue(nameItems, appLang);
		const { typologyId, typologyName } = await registryTypology(relationCol, appLang);

		const dependencies = declaredDependencies(row, tld.toLowerCase(), errors);

		ontologies.push(
			withDependencies(
				{
					target_section_tipo: targetSectionTipo,
					tld,
					name: nameValue === '' ? null : nameValue,
					name_data: nameItems ?? null,
					typology_id: typologyId,
					typology_name: typologyName,
				},
				dependencies,
			),
		);
	}

	return { ontologies, errors };
}

/** A registry row's typology (hierarchy9 first locator): its id and its name in `appLang`, or nulls. */
async function registryTypology(
	relationCol: Record<string, unknown>,
	appLang: string,
): Promise<{ typologyId: number | null; typologyName: string | null }> {
	const typologyLocator = (
		relationCol[HIERARCHY_TYPOLOGY] as { section_id?: unknown }[] | undefined
	)?.[0];
	const typologyId =
		typologyLocator?.section_id !== undefined && typologyLocator.section_id !== null
			? Math.trunc(Number(typologyLocator.section_id))
			: null;
	const typologyName = typologyId !== null ? await resolveTypologyName(typologyId, appLang) : null;
	return { typologyId, typologyName };
}

/** The census a master advertises: the suite's `test` fixture never reaches an installation. */
export function advertisedActiveOntologies(
	entries: readonly OntologyCensusEntry[],
): ActiveOntologyInfo[] {
	return activeOntologiesInfo(entries.filter((el) => !isTestFixtureTld(el.tld)));
}

/**
 * The census → `ontology.json` active_ontologies mapping (PURE): the TLD
 * lowercased, the five metadata fields, and `dependencies` copied ONLY when the
 * entry declares them (absent = not declared — the manifest wire contract,
 * WC-2026-10-10-ontology-dependencies-hierarchy60).
 */
export function activeOntologiesInfo(
	entries: readonly OntologyCensusEntry[],
): ActiveOntologyInfo[] {
	return entries.map((el) =>
		withDependencies(
			{
				tld: el.tld.toLowerCase(),
				name: el.name,
				name_data: el.name_data,
				typology_id: el.typology_id,
				typology_name: el.typology_name,
			},
			el.dependencies,
		),
	);
}

// ---------------------------------------------------------------------------
// 2. updateOntologyInfo
// ---------------------------------------------------------------------------

/** PHP dd_date::get_now_as_iso_timestamp (DateTime format 'c') in DEDALO_TIMEZONE. */
const isoFormatter = new Intl.DateTimeFormat('en-CA', {
	timeZone: config.timezone,
	year: 'numeric',
	month: '2-digit',
	day: '2-digit',
	hour: '2-digit',
	minute: '2-digit',
	second: '2-digit',
	hourCycle: 'h23',
	timeZoneName: 'longOffset',
});

export function isoTimestampNow(now: Date = new Date()): string {
	const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
	for (const part of isoFormatter.formatToParts(now)) {
		parts[part.type] = part.value;
	}
	// 'GMT+02:00' → '+02:00'; bare 'GMT' (UTC) → '+00:00'.
	const rawOffset = parts.timeZoneName ?? 'GMT';
	const offset = rawOffset === 'GMT' ? '+00:00' : rawOffset.replace('GMT', '');
	return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}

/**
 * The installation ENVELOPE every exported manifest opens with — ontology.json
 * (updateOntologyInfo below) and the thesaurus manifest hierarchy.json
 * (hierarchy_census.ts buildHierarchyManifest). ONE builder, so the two files
 * can never disagree on who exported them and when.
 */
export interface ManifestEnvelope {
	version: string;
	date: string;
	entity_id: number;
	entity: string;
	entity_label: string;
	host: string;
}

export function manifestEnvelope(now: Date = new Date()): ManifestEnvelope {
	return {
		version: formatVersion(DEDALO_DATA_VERSION),
		date: isoTimestampNow(now),
		entity_id: config.identity.entityId,
		entity: config.entity,
		entity_label: config.identity.entityLabel,
		// PHP DEDALO_HOST (public hostname). Call-time shadow key, PHP key name
		// (same posture as the sessions/diffusion readers — no config.* field yet).
		host: readString('DEDALO_HOST'),
	};
}

/**
 * Rebuild and persist the ontology metadata record — component ontology18 of
 * dd0/1, lang lg-nolan (PHP update_ontology_info). Every existing data item is
 * overwritten with the same fresh value (normally exactly one); the write goes
 * through saveComponentData (tx-wrapped, TM-audited — the save event fires the
 * cache hub, no extra invalidation wiring here).
 *
 * PHP always returns true (save errors are not surfaced); the TS port is
 * deliberately stricter — it returns the save's ok flag, so a failed metadata
 * write ABORTS the export instead of silently shipping a stale ontology.json.
 */
export async function updateOntologyInfo(userId: number): Promise<boolean> {
	const model = await getModelByTipo(ONTOLOGY_PROPERTIES);
	if (model === null) {
		console.error(`[ontology_data_io] unknown model for tipo '${ONTOLOGY_PROPERTIES}'`);
		return false;
	}
	const column = getColumnNameByModel(model);
	const table = await getMatrixTableFromTipo(INFO_SECTION_TIPO);
	if (column === null || table === null) {
		console.error('[ontology_data_io] unable to resolve column/table for ontology18@dd0');
		return false;
	}

	// existing data items (PHP get_data() ?? [new stdClass()])
	const record = await readMatrixRecord(table, INFO_SECTION_TIPO, INFO_SECTION_ID);
	const columnValue = record?.columns[column as keyof typeof record.columns] as Record<
		string,
		unknown
	> | null;
	const rawItems = columnValue?.[ONTOLOGY_PROPERTIES];
	const items: unknown[] = Array.isArray(rawItems) && rawItems.length > 0 ? rawItems : [{}];

	// active ontologies census (PHP ontology::get_active_elements subset)
	const census = await getActiveOntologies({ activeOnly: true });
	const activeOntologies = advertisedActiveOntologies(census.ontologies);

	const value = {
		...manifestEnvelope(),
		active_ontologies: activeOntologies,
	};

	const newItems = items.map((item) =>
		item !== null && typeof item === 'object'
			? { ...(item as Record<string, unknown>), value }
			: { value },
	);

	const saveResult = await saveComponentData({
		componentTipo: ONTOLOGY_PROPERTIES,
		sectionTipo: INFO_SECTION_TIPO,
		sectionId: INFO_SECTION_ID,
		lang: DATA_NOLAN,
		changedData: [{ action: 'set_data', value: newItems }],
		userId,
	});
	if (!saveResult.ok) {
		console.error(`[ontology_data_io] updateOntologyInfo save failed: ${saveResult.message}`);
	}
	return saveResult.ok;
}

// ---------------------------------------------------------------------------
// 3. exportOntologyInfo
// ---------------------------------------------------------------------------

/** The served `<name>.copy.gz` basenames — buildOntologyUpdateInfo's listing rule (data_io_import.ts). */
const SERVED_COPY_RE = /^[a-z_]{2,}\.copy\.gz$/;

/** Hex sha256 of a file's exact bytes, streamed (bounded memory). */
export async function fileSha256(path: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
	return hash.digest('hex');
}

/**
 * U-41 — the sha256 of EVERY file the manifest serves (each `<name>.copy.gz`
 * in the IO dir, matrix_dd included), keyed by basename. Read from the bytes ON
 * DISK, so it describes exactly what the files route serves; an in-flight
 * export's temp sibling (`.tmp-…`) is not a served name and is skipped.
 */
export async function exportedFileDigests(ioPath: string): Promise<Record<string, string>> {
	const digests: Record<string, string> = {};
	for (const name of (await readdir(ioPath)).sort()) {
		if (SERVED_COPY_RE.test(name) && !isTestFixtureFile(name)) {
			digests[name] = await fileSha256(join(ioPath, name));
		}
	}
	return digests;
}

/**
 * The ontology.json value with its `files_sha256` map (PURE). A non-object
 * value (no metadata record — PHP writes `null`) is written as it is.
 */
export function withFileDigests(data: unknown, digests: Record<string, string>): unknown {
	if (data === null || typeof data !== 'object' || Array.isArray(data)) return data;
	return { ...(data as Record<string, unknown>), files_sha256: digests };
}

/** The pretty ontology.json text of `data` + the digests of the files under `ioPath`. */
async function manifestText(
	data: unknown,
	ioPath: string,
): Promise<{ value: unknown; text: string }> {
	const value = withFileDigests(data, await exportedFileDigests(ioPath));
	return { value, text: JSON.stringify(value, null, 4) };
}

/**
 * Read the ontology metadata component (ontology18, dd0/1) and write its value
 * as pretty JSON to <io>/ontology.json (PHP export_ontology_info; PHP's
 * JSON_PRETTY_PRINT|UNESCAPED_UNICODE|UNESCAPED_SLASHES ≈ JSON.stringify with
 * 4-space indent — JS never escapes unicode or slashes).
 *
 * U-41 — the written value also carries `files_sha256` (exportedFileDigests):
 * the consumer verifies every downloaded file against it BEFORE extract. The
 * digests are of the bytes on disk NOW, so the export runs this step AFTER the
 * COPY dumps (tool_ontology_parser runExportOntologies). The ontology18 record
 * itself stays digest-free — the digests describe files, not the ontology.
 */
export async function exportOntologyInfo(
	deps: Pick<CopyExportDeps, 'ioBaseDir'> = {},
): Promise<OntologyIoResponse> {
	const response: OntologyIoResponse = {
		ok: false,
		msg: 'Error. Request failed',
		errors: [],
	};

	const model = await getModelByTipo(ONTOLOGY_PROPERTIES);
	const column = model !== null ? getColumnNameByModel(model) : null;
	const table = await getMatrixTableFromTipo(INFO_SECTION_TIPO);
	if (column === null || table === null) {
		response.msg = 'Error. Unable to resolve the ontology info component';
		response.errors.push('unable to resolve column/table for ontology18@dd0');
		return response;
	}
	const record = await readMatrixRecord(table, INFO_SECTION_TIPO, INFO_SECTION_ID);
	const columnValue = record?.columns[column as keyof typeof record.columns] as Record<
		string,
		unknown
	> | null;
	const rawItems = columnValue?.[ONTOLOGY_PROPERTIES];
	const data = Array.isArray(rawItems)
		? ((rawItems[0] as { value?: unknown } | undefined)?.value ?? null)
		: null;

	const ioPath = setOntologyIoPath(deps.ioBaseDir);
	if (typeof ioPath !== 'string') {
		response.msg = 'Error. Invalid IO directory';
		response.errors.push(ioPath.error);
		return response;
	}
	const pathFile = join(ioPath, 'ontology.json');

	let saved: number;
	let manifest: { value: unknown; text: string };
	try {
		manifest = await manifestText(data, ioPath);
		saved = await writeTextFileDurablyAsync(pathFile, manifest.text);
	} catch (error) {
		response.msg = 'Error. Impossible to save data in ontology.json file';
		response.errors.push(
			reportIssue(error, {
				subsystem: 'ontology_data_io',
				subject: 'Impossible to save data in ontology.json file',
				code: 'maintenance.action_failed',
			}),
		);
		return response;
	}

	const written = describeWrittenFile(pathFile, saved);
	response.ok = true;
	response.msg = `OK. Ontology info${written.note}`;
	response.path = written.path;
	response.size = written.bytes;
	// debug (PHP parity fields)
	response.data = manifest.value;
	response.path_file = pathFile;
	response.saved = saved;
	return response;
}

// ---------------------------------------------------------------------------
// 4. exportToFile / exportPrivateListsToFile
// ---------------------------------------------------------------------------

/** PHP safe_tld(): 2+ lowercase ascii letters, nothing else (COMP-06). */
export function safeTld(tld: string): boolean {
	return /^[a-z]{2,}$/.test(tld);
}

/** COMP-06 defence-in-depth: bare-identifier section_tipo before interpolation. */
export function isSafeSectionTipo(sectionTipo: string): boolean {
	return /^[a-zA-Z0-9_]+$/.test(sectionTipo);
}

/**
 * The psql runner of a COPY export: takes the `\copy` script, answers psql's
 * exit code + stderr. The default is THE stdin door (pg_exec runPsqlScript: the
 * command rides `-f -`, never argv; the configured connection, PGPASSWORD in
 * the child env); a gate injects a failing one.
 */
export type CopyExportRunner = (script: string) => Promise<{ exitCode: number; stderr: string }>;

/** Injectable edges of the COPY exports (defaults = the production values). */
export interface CopyExportDeps {
	/** psql runner seam (default: runPsqlScript on the configured connection). */
	runCopy?: CopyExportRunner;
	/** Base dir the versioned IO dir is created under (default ONTOLOGY_DATA_IO_DIR). */
	ioBaseDir?: string;
}

const defaultCopyRunner: CopyExportRunner = async (script) => {
	const { exitCode, stderr } = await runPsqlScript(connFromConfig(), script, { flags: ['-q'] });
	return { exitCode, stderr };
};

/** Why an export failed, and the thrown value behind it when one threw (log-only). */
interface ExportFailure {
	reason: string;
	cause?: unknown;
}

/**
 * Read `path` through a full streaming gunzip (bounded memory): a truncated or
 * corrupt gzip — or an empty file — rejects. Returns null when valid, else the
 * failure.
 */
async function invalidGzip(path: string): Promise<ExportFailure | null> {
	const { size } = await stat(path);
	if (size === 0) return { reason: 'the output file is empty' };
	const sink = new Writable({
		write(_chunk, _encoding, done) {
			done();
		},
	});
	try {
		await pipeline(createReadStream(path), createGunzip(), sink);
		return null;
	} catch (error) {
		// the gunzip error rides as the export failure's CAUSE (log-only), never its sentence (P2-23)
		return { reason: 'the output is not a complete gzip stream', cause: error };
	}
}

/**
 * Run one client-side `\copy … TO PROGRAM 'gzip -c > <temp>'` and publish the
 * result ATOMICALLY over `filePath` (U-21): the gzip lands in a temp sibling
 * (same dir — `tempPathFor` appends `.tmp-[a-z0-9]+`, so the shell-safety of
 * the already-confined path is preserved), psql's exit code and the gzip
 * stream are verified, then fsync → rename → dir fsync. psql itself shells out
 * for TO PROGRAM, which is why every interpolated identifier/path is validated
 * first. THROWS on any failure; the previous served file is left untouched and
 * the temp removed.
 */
async function runCopyExport(
	copySelect: string,
	filePath: string,
	runCopy: CopyExportRunner,
): Promise<{ stderr: string }> {
	const temp = tempPathFor(filePath);
	try {
		// THE one shell door (copy_program.ts, RCZ-158): the path double-quoted for sh.
		// confinedCopyPath refused a hostile path already; the temp suffix adds none.
		const program = gzipToFileProgram(temp);
		if (program === null) {
			throw new DedaloError('internal.invariant', {
				message: `ontology export: ${copyProgramPathRefusal(temp)}`,
			});
		}
		const copyCommand = `\\copy (${copySelect}) TO PROGRAM ${psqlCopyFile(program)};`;
		const { exitCode, stderr } = await runCopy(copyCommand);
		const failure: ExportFailure | null =
			exitCode !== 0
				? { reason: `psql exited ${exitCode}${stderr !== '' ? `: ${stderr.trim()}` : ''}` }
				: !existsSync(temp)
					? { reason: 'the output file was not created' }
					: await invalidGzip(temp);
		if (failure !== null) {
			throw new Error(
				`Error Processing Request. Export of ${filePath} failed (${failure.reason}); the previous file is kept`,
				{ cause: failure.cause },
			);
		}
		await publishTempAsync(temp, filePath);
		return { stderr };
	} finally {
		await rm(temp, { force: true });
	}
}

/**
 * Confine + shell-safety gate on the output path BEFORE it is interpolated
 * into the TO PROGRAM string (COMP-06): the resolved path must live under the
 * IO dir, and pass the ONE shell door's refusal (copy_program.ts, RCZ-158 —
 * it used to screen quotes/whitespace/backslash only: `$(…)` and backticks
 * passed; a space is now a legal, double-quoted byte).
 */
function confinedCopyPath(ioPath: string, fileName: string): string | null {
	const resolved = resolve(join(ioPath, fileName));
	if (!resolved.startsWith(resolve(ioPath) + sep)) return null;
	if (copyProgramPathRefusal(resolved) !== null) return null;
	return resolved;
}

/**
 * Dump all matrix_ontology rows of one TLD into <io>/<tld>.copy.gz
 * (PHP export_to_file). Soft-fails on validation/dir errors; THROWS when the
 * export failed — psql non-zero, no output, or a truncated gzip (PHP throws
 * there — the tool caller's try/catch turns it into a full abort). Published
 * atomically: on failure the previous file is untouched (U-21).
 */
export async function exportToFile(
	tld: string,
	deps: CopyExportDeps = {},
): Promise<OntologyIoResponse> {
	const response: OntologyIoResponse = {
		ok: false,
		msg: 'Error. Request failed',
		errors: [],
	};

	// COMP-06: reject anything that is not 2+ lowercase letters.
	if (!safeTld(tld)) {
		response.msg = `Error. Invalid tld: ${tld}`;
		response.errors.push(`Invalid tld: ${tld}`);
		return response;
	}
	// the suite's fixture never leaves the suite DB (an update refuses it anyway)
	if (isTestFixtureTld(tld)) {
		response.msg = 'Error. The test suite fixture tld is never exported';
		response.errors.push(`Test fixture tld: ${tld}`);
		return response;
	}

	const ioPath = setOntologyIoPath(deps.ioBaseDir);
	if (typeof ioPath !== 'string') {
		response.msg = 'Error. Invalid IO directory';
		response.errors.push(ioPath.error);
		return response;
	}
	const filePath = confinedCopyPath(ioPath, `${tld}.copy.gz`);
	if (filePath === null) {
		response.msg = 'Error. Unsafe export file path';
		response.errors.push('Export file path escapes the IO dir or carries shell metacharacters');
		return response;
	}

	// PHP ontology::map_tld_to_target_section_tipo: 'dd' → 'dd0'.
	const sectionTipo = `${tld}0`;
	// COMP-06 defence-in-depth before interpolating into the psql `\copy` command.
	if (!isSafeSectionTipo(sectionTipo)) {
		response.msg = 'Error. Invalid section_tipo for ontology export';
		response.errors.push(`Invalid section_tipo: ${sectionTipo}`);
		return response;
	}

	const copySelect = `SELECT ${MATRIX_COPY_COLUMNS.join(', ')} FROM "matrix_ontology" WHERE section_tipo = ${pgLiteral(sectionTipo)}`;
	// (!) A failed export THROWS (PHP parity — callers wrap in try/catch); the
	// previous served file is untouched (U-21, atomic publish).
	const { stderr } = await runCopyExport(copySelect, filePath, deps.runCopy ?? defaultCopyRunner);

	const written = describeWrittenFile(filePath);
	response.ok = true;
	response.msg = `OK. Exported ${sectionTipo}${written.note}`;
	response.path = written.path;
	response.size = written.bytes;
	response.command_result = stderr === '' ? null : stderr;
	response.debug = { file_path: filePath };
	return response;
}

/**
 * Dump the ENTIRE matrix_dd table (Dédalo private lists — no section_tipo
 * filter by design) into <io>/matrix_dd.copy.gz (PHP
 * export_private_lists_to_file). Same throw-on-failure, atomic-publish semantics.
 */
export async function exportPrivateListsToFile(
	deps: CopyExportDeps = {},
): Promise<OntologyIoResponse> {
	const response: OntologyIoResponse = {
		ok: false,
		msg: 'Error. Request failed',
		errors: [],
	};

	const ioPath = setOntologyIoPath(deps.ioBaseDir);
	if (typeof ioPath !== 'string') {
		response.msg = 'Error. Invalid IO directory';
		response.errors.push(ioPath.error);
		return response;
	}
	const filePath = confinedCopyPath(ioPath, 'matrix_dd.copy.gz');
	if (filePath === null) {
		response.msg = 'Error. Unsafe export file path';
		response.errors.push('Export file path escapes the IO dir or carries shell metacharacters');
		return response;
	}

	const copySelect = `SELECT ${MATRIX_COPY_COLUMNS.join(', ')} FROM "matrix_dd"`;
	const { stderr } = await runCopyExport(copySelect, filePath, deps.runCopy ?? defaultCopyRunner);

	const written = describeWrittenFile(filePath);
	response.ok = true;
	response.msg = `OK. Private lists (matrix_dd)${written.note}`;
	response.path = written.path;
	response.size = written.bytes;
	response.command_result = stderr === '' ? null : stderr;
	response.debug = { file_path: filePath };
	return response;
}

// ---------------------------------------------------------------------------
// 5. exportLlmMap
// ---------------------------------------------------------------------------

/**
 * Build the flat section→fields LLM map and write it to
 * <io>/ontology_llm_map.json (PHP export_llm_map). Per-section failures are
 * skipped-and-collected inside the builder (PHP catch-and-continue).
 */
export async function exportLlmMap(
	deps: Pick<CopyExportDeps, 'ioBaseDir'> = {},
): Promise<OntologyIoResponse> {
	const response: OntologyIoResponse = {
		ok: false,
		msg: 'Error. Request failed',
		errors: [],
	};

	const ioPath = setOntologyIoPath(deps.ioBaseDir);
	if (typeof ioPath !== 'string') {
		response.msg = 'Error. Unable to create/access IO directory';
		response.errors.push(ioPath.error);
		return response;
	}
	const pathFile = join(ioPath, 'ontology_llm_map.json');

	// Lazy import per engineering/CONVENTIONS.md §2 rationale 2 (SANCTIONED BOUNDARY
	// SEAM core→ai): the map builder reuses the MCP discovery machinery
	// (src/ai/mcp/tools/), which must stay OUT of core's static import graph —
	// an install that never exports ontologies never loads the ai subsystem.
	// lazy:boundary core reaches the LLM map builder only through the AI facade
	const { buildLlmMap } = await import('../../ai/api/llm_map.ts');

	let map: unknown[];
	let skipped: string[];
	try {
		({ map, skipped } = await buildLlmMap());
	} catch (error) {
		response.msg = 'Error. Unable to build the LLM map';
		response.errors.push(
			reportIssue(error, {
				subsystem: 'ontology_data_io',
				subject: 'Unable to build the LLM map',
				code: 'maintenance.action_failed',
			}),
		);
		return response;
	}

	let saved: number;
	try {
		saved = await writeTextFileDurablyAsync(pathFile, JSON.stringify(map, null, 4));
	} catch (error) {
		response.msg = 'Error. Unable to save ontology_llm_map.json';
		response.errors.push(
			reportIssue(error, {
				subsystem: 'ontology_data_io',
				subject: 'file_write_failed: ontology_llm_map.json',
				code: 'maintenance.action_failed',
			}),
		);
		return response;
	}

	const written = describeWrittenFile(pathFile, saved);
	response.ok = true;
	response.msg = `OK. LLM map: ${map.length} sections${
		skipped.length === 0 ? '' : ` (${skipped.length} skipped)`
	}${written.note}`;
	response.path = written.path;
	response.size = written.bytes;
	response.path_file = pathFile;
	response.saved = saved;
	response.section_count = map.length;
	response.skipped = skipped;
	return response;
}
