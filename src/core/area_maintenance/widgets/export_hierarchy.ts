/**
 * export_hierarchy widget — thesaurus registry sync, the psql dump of an
 * EXPLICIT list of active hierarchy sections, and the `hierarchy.json`
 * manifest (WC-2026-10-10-hierarchy-json-manifest), all into the engine's own
 * hierarchy import directory.
 *
 * WHERE THE FILES GO (2026-08-19). PHP took the destination from an operator
 * constant, `EXPORT_HIERARCHY_PATH`, which was never carried into the TS engine.
 * It is not a choice: the only useful destination is the directory the IMPORT
 * half already reads (`install/import/hierarchy` — HIERARCHY_IMPORT_DIR), so a
 * file exported here is immediately offered by the add_hierarchy panel and the
 * installer. It is therefore a FIXED, repo-root-derived constant, not a
 * config key — the same treatment every other v6 `*_PATH` constant got
 * (config/migration_map.ts DERIVED_PATH). The widget serves it to the client as
 * `export_hierarchy_path`; without that value the panel renders its
 * "define the constant" dead-end instead of the export form.
 */

import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { trimEndChars } from '../../../config/linear_text.ts';
import { MATRIX_COPY_COLUMNS } from '../../db/matrix_write.ts';
import { sql } from '../../db/postgres.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { logError } from '../../errors/log.ts';
import { fsyncDirectory, writeFileDurably } from '../../files/durable.ts';
import { isTempSibling, tempPathFor } from '../../files/temp_path.ts';
import { isCoreHierarchyTld } from '../../install/hierarchy_meta.ts';
import { HIERARCHY_IMPORT_DIR } from '../../install/paths.ts';
import { connFromConfig, type DbConnDescriptor, runPsqlScript } from '../../install/pg_exec.ts';
import { copyProgramPathRefusal, gzipToFileProgram } from '../../ontology/copy_program.ts';
import { buildHierarchyManifest } from '../../ontology/hierarchy_census.ts';
import {
	HIERARCHY_MANIFEST_FILE,
	type HierarchyManifest,
	hierarchyDataFileNames,
	serializeHierarchyManifest,
} from '../../ontology/hierarchy_manifest_format.ts';
import { HIERARCHY_MAIN_SECTION } from '../../ontology/ontology_tipos.ts';
import { hierarchyTld } from '../../ontology/tld.ts';
import { composeContains, locatorJsonVariants } from '../../search/containment.ts';
import type { saveComponentData } from '../../section/record/save_component.ts';
import type { Principal } from '../../security/permissions.ts';
import type { WidgetModule, WidgetResponse } from './support.ts';

/** The web path the download route (server.ts serveHierarchyExportFile) answers. */
export const HIERARCHY_EXPORT_URL_PREFIX = '/dedalo/install/import/hierarchy/';

/**
 * One row of the hierarchy REGISTRY (`hierarchy1`) that is currently ACTIVE —
 * `relation->'hierarchy4'` carrying the dd64/1 "yes" locator.
 *
 * `active_ts` is the 'active in thesaurus' flag (hierarchy125), `target` the
 * hierarchy's target section tipo (hierarchy53), `model` its model section tipo
 * (hierarchy58) and `tld` its hierarchy6. Both consumers of this list want a
 * subset of the same columns, which is exactly why it is ONE function: the sync
 * action reconciles `active_ts` per row, the export action admits only the
 * `target`/`model` tipos of these rows. Two copies of this query would be two chances to lose the
 * dual-typed section_id probe below.
 */
export interface ActiveHierarchyRow {
	section_id: number;
	active_ts: string | null;
	target: string | null;
	/** hierarchy58 — the target MODEL section tipo (`<tld>2`), when the row names one. */
	model: string | null;
	/** hierarchy6 — the row's TLD as stored (the seed stores it uppercase). */
	tld: string | null;
}

/**
 * The ACTIVE hierarchy registry rows (PHP hierarchy::get_active_elements).
 *
 * The dd64/1 locator is matched in BOTH typed section_id forms
 * (WC-2026-08-10-section-id-int-canonical): jsonb `@>` is type-strict and stored
 * locators are string-form until the int sweep, int-form after — a single-form
 * literal silently loses half the rows during the expand window and forever on
 * an old-backup restore. `active_ts` reads through `->>`, which renders either
 * stored type as text, so its '1' comparison is type-agnostic.
 */
export async function activeHierarchyRows(): Promise<ActiveHierarchyRow[]> {
	const queryParams: string[] = [];
	const activeClause = composeContains(
		`relation->'hierarchy4'`,
		[locatorJsonVariants({ section_id: 1, section_tipo: 'dd64' }).map((json) => `[${json}]`)],
		(payload) => {
			queryParams.push(payload);
			return `$${queryParams.length}`;
		},
	);
	return (await sql.unsafe(
		`SELECT section_id,
		        relation->'hierarchy125'->0->>'section_id' AS active_ts,
		        COALESCE(data->'hierarchy53', string->'hierarchy53')->0->>'value' AS target,
		        COALESCE(data->'hierarchy58', string->'hierarchy58')->0->>'value' AS model,
		        COALESCE(data->'hierarchy6', string->'hierarchy6')->0->>'value' AS tld
		 FROM matrix_hierarchy_main
		 WHERE section_tipo = 'hierarchy1'
		   AND ${activeClause}
		 ORDER BY section_id`,
		queryParams,
	)) as ActiveHierarchyRow[];
}

/**
 * The PURE per-row decision of the registry sync: does THIS active hierarchy
 * registry row get deactivated?
 *
 * Two skips, both load-bearing:
 *  - `active_ts === '1'` — the registry already agrees with the thesaurus, so
 *    writing again would be a needless component save plus a time-machine row
 *    per already-synced hierarchy.
 *  - `target === 'rsc197'` — the 'People' hierarchy is EXEMPT (PHP
 *    hierarchy::sync_hierarchy_active_status). Drop this arm and pressing the
 *    button deactivates People on every install.
 *
 * `active_ts` arrives from `->>`, i.e. text or NULL: the comparison is against
 * the STRING '1', never a number and never truthiness.
 */
export function shouldDeactivate(row: {
	active_ts: string | null;
	target: string | null;
}): boolean {
	if (row.active_ts === '1') return false; // in sync
	if (row.target === 'rsc197') return false; // 'People' hierarchy exempt
	return true;
}

/** The registry read and the save door — injectable so a gate can drive the handler (RCY-071). */
export interface SyncActiveStatusDeps {
	rows: () => Promise<ActiveHierarchyRow[]>;
	save: (request: Parameters<typeof saveComponentData>[0]) => Promise<{ ok: boolean }>;
}

/** The PRODUCTION binding the handler uses when no deps are injected — exported so a gate
 * drives this very binding (review of 4f3243626e: a gate that rebuilt it from the parts
 * left `rows: async () => []` / a save as another author green). */
export async function realSyncActiveStatusDeps(): Promise<SyncActiveStatusDeps> {
	const { saveComponentData } = await import('../../section/record/save_component.ts');
	// A literal call, not a re-bound name: this file IS a record-write door, and the dd128
	// write census (dd128_write_census_tripwire) derives doors from that spelling.
	return { rows: activeHierarchyRows, save: (request) => saveComponentData(request) };
}

/**
 * Deactivate every ACTIVE hierarchy (hierarchy1 hierarchy4 = dd64/1) whose
 * 'active in thesaurus' flag (hierarchy125) is NOT yes — the registry follows
 * the thesaurus (PHP hierarchy::sync_hierarchy_active_status). The 'People'
 * hierarchy (target rsc197) is exempted. Writes go through the standard
 * component save path (TM row + modification metadata included).
 *
 * RCY-071 (the RCX-276 authoring rule, applied to every maintenance write): the
 * deactivations are written AS the admin who pressed the button — the Time
 * Machine row and the modified stamp name them — never as the superuser. No
 * principal is a wiring defect, refused before anything is written.
 */
/*
 * COVERAGE-EXEMPT (coverage plan §5.2; reason registered in
 * engineering/crap_coverage_exempt.json): the REAL read below is the
 * whole-registry reconcile BY DESIGN — no `section_id` is bound — so no
 * scratch-scoped invocation against the suite database exists. The DECISION is
 * gated as `shouldDeactivate()`
 * (test/unit/export_hierarchy_deactivate_native.test.ts); the AUTHORSHIP (every
 * save names the pressing admin; no principal → refused) is gated through the
 * injected `deps` (test/unit/maintenance_write_actor_native.test.ts).
 */
export async function exportHierarchySyncActiveStatus(
	_options?: Record<string, unknown>,
	principal?: Principal,
	deps?: SyncActiveStatusDeps,
): Promise<WidgetResponse> {
	if (principal === undefined) {
		throw new DedaloError('internal.invariant', {
			message:
				'export_hierarchy.sync_hierarchy_active_status: no principal — every deactivation needs its author',
		});
	}
	const { rows: readRows, save } = deps ?? (await realSyncActiveStatusDeps());
	let errorCount = 0;
	for (const row of await readRows()) {
		if (!shouldDeactivate(row)) continue;
		const outcome = await save({
			componentTipo: 'hierarchy4',
			sectionTipo: 'hierarchy1',
			sectionId: Number(row.section_id),
			lang: 'lg-nolan',
			userId: principal.userId,
			changedData: [
				{
					action: 'set_data',
					id: null,
					// NUMERICAL_MATRIX_VALUE_NO — the full locator shape the
					// component save persists for the radio_button. section_id is
					// minted as an INT: that is the canonical stored form
					// (WC-2026-08-10-section-id-int-canonical), not a string.
					value: [
						{
							id: 1,
							type: 'dd151',
							section_id: 2,
							section_tipo: 'dd64',
							from_component_tipo: 'hierarchy4',
						},
					],
				},
			],
		} as Parameters<typeof saveComponentData>[0]);
		if (!outcome.ok) errorCount++;
	}
	return { data: errorCount === 0 };
}

// ---------------------------------------------------------------------------
// EXPORT — pure decisions first, so each is reachable without touching psql.
//
// AN EXPLICIT LIST ONLY (WC-2026-10-10-hierarchy-json-manifest). The PHP-era
// `'*'` (every active hierarchy) and `'all'` (the whole matrix_hierarchy table
// into one timestamped file) scopes are GONE: what a master ships is a choice
// made per hierarchy, `'*'` dumped every active thesaurus whether or not it was
// meant to be vendored, and the `all_…` file was read by no importer at all.
// Each requested tipo must be the thesaurus (hierarchy53) or model
// (hierarchy58) section of an ACTIVE hierarchy1 row — anything else is its own
// error line and writes nothing.
//
// THE CORE `lg` IS NEVER EXPORTED. Its terms live in matrix_langs and ship in
// the install seed (install/db/seed/matrix_langs.copy.gz); the installer
// imports dumps into matrix_hierarchy, so an `lg1.copy.gz` would only be noise
// there. lg keeps its own path entirely; this module never reads matrix_langs.
// ---------------------------------------------------------------------------

/**
 * PHP `safe_tipo()`: a SECTION tipo is 2+ lowercase ascii letters followed by
 * digits, and nothing else. Deliberately STRICTER than the engine-wide
 * `isSafeSectionTipo` (`[a-zA-Z0-9_]+`): this value is inlined into a psql
 * `\copy` argument — where psql performs NO variable interpolation, so a bind
 * parameter is impossible — AND it becomes the exported file's basename, which
 * the download route must be able to allowlist with the same shape.
 */
export function safeExportTipo(sectionTipo: string): boolean {
	return /^[a-z]{2,}[0-9]+$/.test(sectionTipo);
}

/**
 * The ONE table a dump is read from: the installer's import forces the same
 * table (hierarchy_import.ts), so export and import agree by construction.
 */
export const HIERARCHY_EXPORT_TABLE = 'matrix_hierarchy';

/** The TLD namespace of a (safeExportTipo-valid) section tipo: `es1` → `es`, `lg2` → `lg`. */
export function tipoTld(sectionTipo: string): string {
	// The trailing digit run, trimmed linearly (W3 ReDoS lint: `[0-9]+$` was quadratic).
	return trimEndChars(sectionTipo, '0123456789');
}

/** What the operator asked to export: an explicit section tipo list. */
export type ExportScope = string[];

/**
 * Parse the panel's single free-text input: a comma-separated section tipo
 * list. Empty entries are dropped here; INVALID ones are NOT — they must
 * survive to the plan so each gets its own error line rather than vanishing
 * silently (a retired `'*'` / `'all'` included: it earns a line saying so).
 */
export function parseExportScope(raw: unknown): ExportScope {
	const text = typeof raw === 'string' ? raw.trim() : '';
	return text
		.split(',')
		.map((entry) => entry.trim())
		.filter((entry) => entry !== '');
}

/**
 * The single psql meta-command that produces one file.
 *
 * `\copy … TO PROGRAM 'gzip -c > <file> && sync'` streams the result set
 * through gzip in ONE pass: no intermediate uncompressed file to clean up, and
 * `sync` flushes it before psql returns. `<file>` is the caller's choice — the
 * export passes a TEMP SIBLING of the final name (exportOne), never the final
 * name itself. `\copy` (backslash) is psql's CLIENT-side meta-command — not SQL
 * `COPY` — so gzip runs on THIS host and the file lands here even when Postgres
 * is remote.
 */
export function exportCopyCommand(
	table: string,
	where: string,
	order: string,
	outFile: string,
): string {
	const columns = MATRIX_COPY_COLUMNS.join(',');
	// THE one shell door (ontology/copy_program.ts, RCZ-158): the path double-quoted for
	// sh, its hostile bytes refused. exportDirRefusal refused such a directory already,
	// and the file name is a safeExportTipo + a temp suffix — a null here is a bug.
	const program = gzipToFileProgram(outFile, { sync: true });
	if (program === null) {
		throw new DedaloError('internal.invariant', {
			message: `export_hierarchy: ${copyProgramPathRefusal(outFile)}`,
		});
	}
	return (
		`\\copy (SELECT ${columns} FROM ${table} WHERE ${where} ORDER BY ${order})` +
		` TO PROGRAM '${program}'`
	);
}

/** The copy-pasteable re-import command the panel prints under the file list, for `sectionTipo` (the first exported file). */
export function importHint(sectionTipo = 'us1'): string {
	const columns = MATRIX_COPY_COLUMNS.join(',');
	return (
		`SECTION_TIPO='${sectionTipo}' ; gunzip -c \${SECTION_TIPO}.copy.gz` +
		` | psql dedalo_myentity -U mydbuser -h localhost` +
		` -c "\\copy ${HIERARCHY_EXPORT_TABLE}(${columns}) from STDIN"`
	);
}

/** One produced file, as the client's `render_export_response` reads it. */
export interface ExportedFile {
	section_tipo: string;
	table: string;
	file_name: string;
	bytes: number | null;
	url: string;
}

/**
 * Why the destination cannot be used, or null when it can.
 *
 * A SENTENCE-OR-NULL, deliberately not an `{ok, error}` pair: an internal
 * outcome shape must not spell the wire envelope (error_taxonomy_tripwire B1).
 * The caller turns this into one error line of a batch report.
 *
 * The path is inlined into a psql-quoted shell command (`TO PROGRAM '…'`): the ONE
 * shell door (ontology/copy_program.ts, RCZ-158) double-quotes it for sh, so a space,
 * `;`, `&`, `(` … are plain file-name bytes, and REFUSES — loudly, naming the byte —
 * the few that keep a meaning inside those quotes (`'` `"` `\` `$` and backtick,
 * control characters). It used to screen only `'` and line ends: a directory with a
 * space truncated a file outside the export dir, and `$(…)` ran as the server.
 */
export function exportDirRefusal(dir: string): string | null {
	const unsafe = copyProgramPathRefusal(dir);
	if (unsafe !== null) {
		return `the hierarchy export directory path cannot be used in a shell command (${unsafe})`;
	}
	if (!existsSync(dir)) {
		return `hierarchy export directory does not exist: ${dir}`;
	}
	try {
		// A write probe by CREATION would litter; the psql child is the real
		// writer and reports its own failure, so this is the cheap precondition.
		if (!statSync(dir).isDirectory()) {
			return `hierarchy export destination is not a directory: ${dir}`;
		}
	} catch (error) {
		// The thrown text to the log (P2-23); the line keeps the engine-known path + errno.
		logError(
			new DedaloError('maintenance.action_failed', { cause: error, coordinates: { path: dir } }),
			{ subsystem: 'export_hierarchy' },
		);
		const errno = (error as NodeJS.ErrnoException).code ?? 'unknown error';
		return `hierarchy export directory unreadable: ${dir} (${errno} — the cause is in the server log)`;
	}
	return null;
}

/** The injectable edge: production always takes the configured connection. */
export interface ExportHierarchyDeps {
	conn?: DbConnDescriptor;
	/** Destination directory; defaults to the fixed HIERARCHY_IMPORT_DIR. */
	outDir?: string;
	/** Clock for hierarchy.json's envelope `date`. */
	now?: Date;
	/**
	 * The psql runner (production: pg_exec runPsqlScript — the `\copy` rides stdin,
	 * never argv). A gate injects one that
	 * really fails the COPY on the server, or damages a real dump after psql
	 * returned, to prove such a dump never reaches the final name.
	 */
	psql?: typeof runPsqlScript;
}

/** One file to produce: everything the psql command needs, decided up front. */
export interface ExportEntry {
	sectionTipo: string;
	table: string;
	where: string;
	order: string;
	fileName: string;
}

/** The entry for one requested section tipo (caller has validated the tipo). */
export function listEntry(sectionTipo: string): ExportEntry {
	return {
		sectionTipo,
		table: HIERARCHY_EXPORT_TABLE,
		where: `section_tipo = '${sectionTipo}'`,
		order: 'section_id ASC',
		fileName: `${sectionTipo}.copy.gz`,
	};
}

/**
 * The tipos an export may name: the hierarchy53 (thesaurus) and hierarchy58
 * (model) section of every ACTIVE registry row, each mapped to that row's
 * lowercased hierarchy6 TLD (PURE — the rows come from activeHierarchyRows).
 */
export function exportableTipos(
	rows: readonly Pick<ActiveHierarchyRow, 'target' | 'model' | 'tld'>[],
): Map<string, string> {
	const exportable = new Map<string, string>();
	for (const row of rows) {
		const tld = hierarchyTld(row.tld) ?? '';
		for (const tipo of [row.target, row.model]) {
			if (typeof tipo === 'string' && tipo !== '') exportable.set(tipo, tld);
		}
	}
	return exportable;
}

/** The PHP-era scopes this export no longer accepts (WC-2026-10-10). */
const RETIRED_SCOPES: ReadonlySet<string> = new Set(['*', 'all']);

/**
 * Is this tipo a CORE hierarchy's section? Checked BOTH by the tipo's own TLD
 * namespace (`lg2`, which no row may name) and by the TLD of the active row
 * that names it — so neither a renamed target nor a missing row lets lg out.
 */
function isCoreTipo(sectionTipo: string, exportable: ReadonlyMap<string, string>): boolean {
	return (
		isCoreHierarchyTld(tipoTld(sectionTipo)) ||
		isCoreHierarchyTld(exportable.get(sectionTipo) ?? '')
	);
}

/** Why ONE requested tipo is refused, or null when it may be dumped. */
export function exportTipoRefusal(
	sectionTipo: string,
	exportable: ReadonlyMap<string, string>,
): string | null {
	if (RETIRED_SCOPES.has(sectionTipo)) {
		return `Ignored '${sectionTipo}': the export takes an explicit list of section tipos, e.g. es1,fr1`;
	}
	if (!safeExportTipo(sectionTipo)) {
		return `Ignored invalid section tipo: ${sectionTipo} . Use section tipos, e.g. es1,fr1`;
	}
	if (isCoreTipo(sectionTipo, exportable)) {
		return `Refused ${sectionTipo}: a CORE hierarchy (lg) is never exported — its terms live in matrix_langs and ship in the install seed`;
	}
	const tld = exportable.get(sectionTipo);
	if (tld === undefined) {
		return `Refused ${sectionTipo}: not the thesaurus (hierarchy53) or model (hierarchy58) section of an active hierarchy`;
	}
	// hierarchy.json carries ONLY `<tld>1|2.copy.gz` (the format's data-file names, which
	// the census digests and the installer imports): a dump of any other section — a row
	// whose hierarchy53 names `rsc197`, `mht72`… — would be a file no entry ever lists.
	if (!hierarchyDataFileNames(tld).includes(`${sectionTipo}.copy.gz`)) {
		return `Refused ${sectionTipo}: only a hierarchy's own ${tld}1 / ${tld}2 sections can be vendored (hierarchy.json lists no other data file)`;
	}
	return null;
}

/**
 * Split a requested tipo list into the entries to dump and the refusal lines.
 *
 * Pure, and separate from the run for one reason: an invalid tipo must produce
 * an error LINE, never abort the batch. Deciding that here means the runner has
 * no "is this allowed" arm left to get wrong. A tipo listed twice is dumped
 * once (it is the same file).
 */
export function planListEntries(
	tipos: readonly string[],
	exportable: ReadonlyMap<string, string>,
): { entries: ExportEntry[]; errors: string[] } {
	const entries: ExportEntry[] = [];
	const errors: string[] = [];
	for (const sectionTipo of new Set(tipos)) {
		const refusal = exportTipoRefusal(sectionTipo, exportable);
		if (refusal === null) entries.push(listEntry(sectionTipo));
		else errors.push(refusal);
	}
	if (tipos.length === 0) {
		errors.push('No section tipo requested. List section tipos, e.g. es1,fr1');
	}
	return { entries, errors };
}

/** Turn a parsed scope into the files to produce plus the refusals it earned. */
async function planEntries(
	scope: ExportScope,
): Promise<{ entries: ExportEntry[]; errors: string[] }> {
	return planListEntries(scope, exportableTipos(await activeHierarchyRows()));
}

/**
 * The rows a gzip'd COPY text stream holds — one per newline (COPY's text
 * format escapes a newline inside a value as `\\n`) — read to the END of the
 * stream, or null when it is not one complete gzip stream (torn, cut short)
 * or the SOURCE fails (a file that vanished or cannot be read) — it always
 * settles. Exported for its gate (export_hierarchy_gzip_count_native).
 */
export async function gzipRowCount(source: Readable): Promise<number | null> {
	let rows = 0;
	const gunzip = createGunzip();
	// pipe() does not forward a SOURCE error: unforwarded, a file that vanished
	// (or cannot be read) would leave this loop waiting on a stream that never ends.
	source.on('error', (error) => gunzip.destroy(error));
	try {
		for await (const chunk of source.pipe(gunzip)) {
			for (const byte of chunk as Buffer) if (byte === 0x0a) rows++;
		}
		return rows;
	} catch {
		return null;
	} finally {
		source.destroy();
	}
}

/**
 * Why a dump psql reported must NOT be promoted, or null when it is whole: a
 * nonzero exit (psql opens the gzip pipe BEFORE the server answers, so a COPY
 * that fails — a server error, a cancelled backend, a dropped connection —
 * still leaves a VALID but short gzip stream behind), no file, a stream that
 * does not read to its end, or a row count that is not the one psql reported
 * (`COPY <n>`).
 */
async function dumpRefusal(
	run: { exitCode: number; stdout: string; stderr: string },
	partFile: string,
): Promise<string | null> {
	if (run.exitCode !== 0) return psqlExitRefusal(run);
	if (!existsSync(partFile)) return 'no file was produced';
	return rowCountRefusal(run.stdout, partFile);
}

/** psql's nonzero exit, with its own words when it said any. */
function psqlExitRefusal(run: { exitCode: number; stderr: string }): string {
	return `psql exited ${run.exitCode}${run.stderr !== '' ? `: ${run.stderr}` : ''}`;
}

/** The file read to its END against the rows psql reported (`COPY <n>`); null when they agree. */
async function rowCountRefusal(stdout: string, partFile: string): Promise<string | null> {
	const reported = /^COPY (\d+)$/m.exec(stdout)?.[1];
	if (reported === undefined) return 'psql did not report the rows it copied';
	const rows = await gzipRowCount(createReadStream(partFile));
	if (rows === null) return 'the gzip stream is incomplete';
	if (rows !== Number(reported)) return `the file holds ${rows} rows, psql copied ${reported}`;
	return null;
}

/**
 * How old (by mtime) a temp sibling must be before an export may sweep it. A
 * temp still being written is touched by every gzip write; one untouched this
 * long belongs to an export that DIED mid-write (a killed process never reaches
 * exportOne's `finally`). Generous on purpose: a concurrent export's live temp
 * must never be taken for a leftover.
 */
const STALE_TEMP_MS = 6 * 3600 * 1000;

/**
 * Sweep the temp siblings a DEAD export left in `outDir` — only of the names an
 * export writes (`<tipo>.copy.gz`, hierarchy.json) and only when stale
 * (STALE_TEMP_MS). The directory is the vendored, tracked
 * `install/import/hierarchy`: a leftover there is junk an operator may commit.
 * Best-effort: a sweep failure never fails the export it precedes.
 */
function sweepStaleExportTemps(outDir: string, now: number = Date.now()): void {
	let names: string[];
	try {
		names = readdirSync(outDir);
	} catch {
		return;
	}
	for (const name of names) {
		const path = join(outDir, name);
		if (isExportTemp(name) && isStaleFile(path, now)) removeQuietly(path);
	}
}

/** A temp sibling (tempPathFor) of a file an export writes: `<tipo>.copy.gz` or hierarchy.json. */
function isExportTemp(name: string): boolean {
	if (!isTempSibling(name)) return false;
	const finalName = name.replace(/\.tmp-[a-z0-9]+$/, '');
	return finalName.endsWith('.copy.gz') || finalName === HIERARCHY_MANIFEST_FILE;
}

/** Untouched for STALE_TEMP_MS (false when it cannot be stat'ed — gone meanwhile). */
function isStaleFile(path: string, now: number): boolean {
	try {
		return now - statSync(path).mtimeMs >= STALE_TEMP_MS;
	} catch {
		return false;
	}
}

/** Remove a leftover; a failure is logged, never the export's failure. */
function removeQuietly(path: string): void {
	try {
		rmSync(path, { force: true });
	} catch (error) {
		console.error(`[export_hierarchy] could not remove the stale temp ${path}:`, error);
	}
}

/**
 * Dump ONE entry to its file. Returns the record, or the error sentence.
 *
 * The dump goes to a TEMP SIBLING (tempPathFor: same directory, so the rename
 * is atomic) and reaches the final name ONLY when it is proven whole
 * (dumpRefusal) — then rename + directory fsync. A refused dump is removed, and
 * a previous good file at the final name is never touched: what hierarchy.json
 * digests there is always a complete dump (review-diff 2026-10-21 — the dump
 * used to stream to the final name and be judged by "the file exists" alone).
 */
async function exportOne(
	conn: DbConnDescriptor,
	outDir: string,
	entry: ExportEntry,
	psql: typeof runPsqlScript,
): Promise<{ file: ExportedFile } | { error: string }> {
	const outFile = join(outDir, entry.fileName);
	const partFile = tempPathFor(outFile);
	const command = exportCopyCommand(entry.table, entry.where, entry.order, partFile);
	try {
		const run = await psql(conn, command);
		const refusal = await dumpRefusal(run, partFile);
		if (refusal !== null) {
			return { error: `Export failed for section_tipo: ${entry.sectionTipo} (${refusal})` };
		}
		await rename(partFile, outFile);
		fsyncDirectory(outDir);
	} finally {
		await rm(partFile, { force: true });
	}
	return {
		file: {
			section_tipo: entry.sectionTipo,
			table: entry.table,
			file_name: entry.fileName,
			bytes: fileBytes(outFile),
			url: HIERARCHY_EXPORT_URL_PREFIX + entry.fileName,
		},
	};
}

/** Size of a produced file, or null when it cannot be stat'ed (never a throw). */
function fileBytes(path: string): number | null {
	try {
		return statSync(path).size;
	} catch {
		return null;
	}
}

/**
 * Assemble the panel response. `data` is true when at least one file landed;
 * `files` and `import_hint` are top-level extension keys the client reads by
 * name (render_export_response).
 */
function exportResponse(files: ExportedFile[], errors: string[]): WidgetResponse {
	const exported = files.length > 0;
	return {
		data: exported,
		msg: exported
			? `OK. ${files.length} hierarchy file(s) exported. Export hierarchy.json again so its checksums cover them`
			: 'Error. No hierarchy files were exported',
		...(errors.length > 0 ? { errors } : {}),
		extend: { files, import_hint: importHint(files[0]?.section_tipo) },
	};
}

/**
 * Fill the injectable edges with their production defaults.
 *
 * Kept OUT of `exportHierarchy` (the same reason ontology_update.ts keeps
 * `resolveUpdateDeps` separate): three `??` fallbacks are three branches the
 * seam would otherwise add to the function that actually runs psql, and the
 * complexity budget belongs to the real work.
 */
function resolveExportDeps(deps: ExportHierarchyDeps): {
	conn: DbConnDescriptor;
	outDir: string;
	now: Date;
	psql: typeof runPsqlScript;
} {
	return {
		conn: deps.conn ?? connFromConfig(),
		outDir: deps.outDir ?? HIERARCHY_IMPORT_DIR,
		now: deps.now ?? new Date(),
		psql: deps.psql ?? runPsqlScript,
	};
}

/**
 * Dump hierarchy sections to gzip-compressed psql COPY files (PHP
 * hierarchy::export_hierarchy, list scope only).
 *
 * A per-entry failure is an ERROR LINE, never a thrown refusal: the panel runs
 * over a list, and one bad tipo must not discard the files the others produced.
 */
export async function exportHierarchy(
	options: Record<string, unknown>,
	deps: ExportHierarchyDeps = {},
): Promise<WidgetResponse> {
	const { conn, outDir, psql } = resolveExportDeps(deps);
	const refusal = exportDirRefusal(outDir);
	if (refusal !== null) return exportResponse([], [refusal]);
	sweepStaleExportTemps(outDir);

	const { entries, errors } = await planEntries(parseExportScope(options.section_tipo));

	const files: ExportedFile[] = [];
	for (const entry of entries) {
		const result = await exportOne(conn, outDir, entry, psql);
		if ('error' in result) errors.push(result.error);
		else files.push(result.file);
	}
	return exportResponse(files, errors);
}

// ---------------------------------------------------------------------------
// hierarchy.json — the thesaurus manifest (WC-2026-10-10-hierarchy-json-manifest).
//
// The census (ontology/hierarchy_census.ts) reads every ACTIVE hierarchy1 row
// and digests the `<tld>1|2.copy.gz` files present in the export directory AT
// THIS MOMENT; the result is validated by the format's own reader before it is
// written. So the order an operator follows is: export the data files first,
// then hierarchy.json — a dump written after it is not covered by its
// checksums, and the installer refuses a mismatch.
// ---------------------------------------------------------------------------

/** The non-core entries that list no data file: activated EMPTY at install time. */
function emptyThesauri(manifest: HierarchyManifest): string[] {
	return manifest.active_hierarchies
		.filter((entry) => entry.data_files.length === 0 && !isCoreHierarchyTld(entry.tld))
		.map((entry) => entry.tld);
}

/**
 * Assemble the hierarchy.json panel response. `files` reuses the data export's
 * file record (the client renders both through render_export_response);
 * `active_hierarchies`, `data_files` and `empty_hierarchies` are the counts and
 * names an operator checks before vendoring the file. Census errors (rows
 * skipped or degraded) ride as `errors` — the file is still written, without
 * those rows, and the panel shows why each is missing.
 */
function manifestResponse(
	written: { manifest: HierarchyManifest; bytes: number } | null,
	errors: string[],
): WidgetResponse {
	if (written === null) {
		return { data: false, msg: `Error. ${HIERARCHY_MANIFEST_FILE} was not written`, errors };
	}
	const { manifest, bytes } = written;
	const dataFiles = manifest.active_hierarchies.reduce(
		(sum, entry) => sum + entry.data_files.length,
		0,
	);
	return {
		data: true,
		msg: `OK. ${HIERARCHY_MANIFEST_FILE} written: ${manifest.active_hierarchies.length} active hierarchies, ${dataFiles} data file(s)`,
		...(errors.length > 0 ? { errors } : {}),
		extend: {
			files: [
				{
					section_tipo: HIERARCHY_MAIN_SECTION,
					table: 'matrix_hierarchy_main',
					file_name: HIERARCHY_MANIFEST_FILE,
					bytes,
					url: HIERARCHY_EXPORT_URL_PREFIX + HIERARCHY_MANIFEST_FILE,
				},
			],
			active_hierarchies: manifest.active_hierarchies.length,
			data_files: dataFiles,
			empty_hierarchies: emptyThesauri(manifest),
		},
	};
}

/**
 * Why the manifest must not certify the data files it lists — one line per
 * file that is not, NOW, the bytes it digested AND one complete gzip stream.
 * A checksum proves only "these bytes"; a torn dump (a pre-2026-10-21 export
 * that streamed to the final name, a copy cut short) has a checksum too, and
 * the installer's checksum check would then pass it and import a partial
 * thesaurus. (A dump that is a COMPLETE but short stream is refused upstream,
 * by exportOne's exit-code and row-count proof, before it reaches the name.)
 */
async function uncertifiableDataFiles(
	manifest: HierarchyManifest,
	outDir: string,
): Promise<string[]> {
	const lines: string[] = [];
	for (const entry of manifest.active_hierarchies) {
		for (const dataFile of entry.data_files) {
			const read = await digestAndCompleteness(join(outDir, dataFile.file));
			// Completeness first: a stream gunzip refused stops the read early, so its
			// digest covers only a prefix and cannot be compared.
			if (!read.complete) {
				lines.push(
					`${dataFile.file} is not a complete gzip stream — export ${dataFile.file.replace('.copy.gz', '')} again`,
				);
			} else if (read.sha256 !== dataFile.sha256) {
				lines.push(
					`${dataFile.file} changed while ${HIERARCHY_MANIFEST_FILE} was built — export it again`,
				);
			}
		}
	}
	return lines;
}

/**
 * ONE streamed pass over a data file: its sha256 and whether it is one
 * complete gzip stream — never the whole dump in memory (a toponymy thesaurus
 * dump is large, and the manifest certifies every one of them in a row).
 */
async function digestAndCompleteness(path: string): Promise<{ sha256: string; complete: boolean }> {
	const hash = createHash('sha256');
	const source = createReadStream(path);
	source.on('data', (chunk) => hash.update(chunk as Buffer));
	const rows = await gzipRowCount(source);
	return { sha256: hash.digest('hex'), complete: rows !== null };
}

/**
 * Export `hierarchy.json` into the hierarchy directory: the census of the
 * active registry plus the digests of the data files present now. A census
 * bug (an output its own reader refuses) THROWS `install.manifest_invalid`
 * rather than writing a file the installer would refuse; a data file it would
 * certify that is not a complete dump REFUSES the write (the previous manifest
 * stays). Written durably (writeFileDurably: unique temp sibling, fsync,
 * rename, directory fsync) — the installer reads it.
 */
export async function exportHierarchyJson(deps: ExportHierarchyDeps = {}): Promise<WidgetResponse> {
	const { outDir, now } = resolveExportDeps(deps);
	const refusal = exportDirRefusal(outDir);
	if (refusal !== null) return manifestResponse(null, [refusal]);
	sweepStaleExportTemps(outDir);
	const { manifest, errors } = await buildHierarchyManifest({ dataDir: outDir, now });
	const uncertifiable = await uncertifiableDataFiles(manifest, outDir);
	if (uncertifiable.length > 0) return manifestResponse(null, [...errors, ...uncertifiable]);
	const text = serializeHierarchyManifest(manifest);
	writeFileDurably(join(outDir, HIERARCHY_MANIFEST_FILE), text, { mode: 0o644 });
	return manifestResponse({ manifest, bytes: new TextEncoder().encode(text).byteLength }, errors);
}

/**
 * The panel value the client render reads (`value.export_hierarchy_path`).
 *
 * A getValue must EXIST whatever this widget can do: without one the panel
 * refuses to load (maintenance.widget_unavailable) and even the sync form
 * becomes unreachable (paired with the client binding in 2f7bd86370). The
 * client render treats a falsy path as "exporting not enabled" and shows only
 * the sync form.
 *
 * It reports the real directory because export IS implemented on this engine
 * now (ported natively in d22c7279c9): the action no longer writes into the
 * PHP tree, so it is no longer engineDenied and the path is not null.
 */
async function exportHierarchyGetValue(): Promise<WidgetResponse> {
	return { data: { export_hierarchy_path: HIERARCHY_IMPORT_DIR } };
}

export const widget: WidgetModule = {
	// An export walks every term of every chosen hierarchy: maintenance (PERF-11).
	// export_hierarchy_json is registry-sized (one row per hierarchy) — bounded.
	unboundedActions: ['export_hierarchy'],
	getValue: exportHierarchyGetValue,
	spec: {
		id: 'export_hierarchy',
		category: 'data',
		class: 'success width_100',
		label: { kind: 'label', key: 'export_hierarchy' },
	},
	apiActions: {
		sync_hierarchy_active_status: (options, principal) =>
			exportHierarchySyncActiveStatus(options, principal),
		export_hierarchy: (options) => exportHierarchy(options),
		export_hierarchy_json: () => exportHierarchyJson(),
	},
};
