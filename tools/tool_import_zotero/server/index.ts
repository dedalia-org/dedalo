/**
 * tool_import_zotero server module (PHP tool_import_zotero::import_files, T1-7).
 * import_files reads each staged Zotero CSL-JSON export (src/core/tools/csl_json.ts),
 * maps every item through the SERVER's field map (src/core/tools/zotero_map.ts),
 * resolves each item to a record by its Zotero key, and writes the batch through
 * the shared mapped-import executor (import_execute.ts — one dd800 run, one
 * transaction per record, the write door per field). After the records commit,
 * an item's `archive` PDF (staged in the same upload) goes into the record's
 * component_pdf and its cover into the identifying component_image.
 *
 * STAGED-FILE WIRE (PHP :167-193): the client posts `key_dir` ONCE at the TOP
 * LEVEL of options and each `files_data[]` entry carries only the
 * service_dropzone descriptor `{name, tmp_name, …}`. The staged path is rebuilt
 * as `<staging root>/<ctx.userId>/<sanitized key_dir>/<staged name>` — never
 * from a client-supplied directory — and re-confined under the user's staging
 * dir. The batch's `.json` entries are the exports; the other entries are the
 * attachments an item's `archive` names.
 *
 * CONFIG IS SERVER-SIDE (PHP tool_common::get_config): `map`, `main`,
 * `typology`, `standard_type` come from the Tools configuration (dd996), else
 * the register default (dd1633), per key (`getToolConfig`). The client-posted
 * `tool_config` is read for its `ddo_map` ONLY (the Values form); a posted map
 * is ignored — a client-chosen map would let any level-2 caller pick which
 * components a file writes.
 *
 * IDENTITY: an item is matched by its Zotero KEY (the `id` URI's last segment)
 * in the code component the map's `id` entry names, or by the full URI stored
 * there (PHP's `*\/<key>` suffix leg, made exact); none ⇒ the record is created.
 * The `field_to_section_id` variable (default `call-number`, a Zotero FIELD —
 * the config binds no component to it) is the record's ADDRESS (owner ruling
 * 2026-11-17, superseding C18): Zotero has no editable id, so the operator
 * writes the section_id there. A canonical positive int4 only — the record at
 * that id is updated (a DIFFERENT stored key refuses the item, none is
 * adopted), an absent one, deleted included, is created AT it; anything else,
 * a call-number repeated in the run, or one disagreeing with the key's record
 * refuses THAT ITEM (a `refused` entry), the rest proceeds. The named exception
 * to the DATA-08 code-lookup law, this door only: call_number_address.ts.
 * Owner rulings 2026-11-18: the section_id limit (int4) IS the import limit — a
 * call-number above it is refused under its own code; the KEY is looked up in
 * the WHOLE section (a key is unique in the section, not in a project), and a
 * record the importer may not change refuses the item. Both WARN the user:
 * envelope `notices`, coded and labelled (`refusalNotices`).
 *
 * SIZE: an export is read through the ONE ingest door bounded at
 * CSV_INGEST_MAX_BYTES (64 MB — owner C51: the same ceiling as a CSV), after a
 * size pre-check that refuses an oversized file without opening it. The same
 * 64 MB bounds the BATCH (RCD-49, ZOTERO_BATCH_MAX_BYTES): every export is held
 * before the first write, so their sizes on disk are summed before any is read
 * and a batch over it is refused whole.
 *
 * Divergences from PHP, each deliberate: WC-2026-11-12-zotero-csl-json-import.
 */

import { existsSync, rmSync, statSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { basename, resolve, sep } from 'node:path';
import {
	chargeRequestBudget,
	requestBudgetExceeded,
	requestStructureLimits,
} from '../../../src/core/api/request_budget.ts';
import { getComponentModel } from '../../../src/core/components/registry.ts';
import { isJsonObject } from '../../../src/core/concepts/guards.ts';
import {
	DedaloError,
	isDedaloError,
	logError,
	ok,
	toDedaloError,
} from '../../../src/core/errors/index.ts';
import { type ReportIssue, reportIssue } from '../../../src/core/errors/report_issue.ts';
import { reportDegraded } from '../../../src/core/errors/swallow.ts';
import { stagingDir } from '../../../src/core/media/ingest/add_file.ts';
import { ingestAndPersist } from '../../../src/core/media/ingest/ingest_and_persist.ts';
import { resolveStagedName } from '../../../src/core/media/ingest/staged_files.ts';
import { buildMediaLocation } from '../../../src/core/media/path.ts';
import {
	readStoredMediaItems,
	resolveMediaToolContext,
} from '../../../src/core/media/tool_support.ts';
import { nameKeysForQuality } from '../../../src/core/media/tools/files_info_persist.ts';
import { getEffectivePropertiesByTipo } from '../../../src/core/ontology/alias.ts';
import { getModelByTipo } from '../../../src/core/ontology/resolver.ts';
import { authorizeRecordAccess } from '../../../src/core/security/write_door.ts';
import { getToolConfig } from '../../../src/core/tools/config.ts';
import { parseCslJson } from '../../../src/core/tools/csl_json.ts';
import {
	type ImportCeiling,
	openImportCeiling,
	weighJsonArray,
} from '../../../src/core/tools/import_ceiling.ts';
import {
	type CodedRecord,
	resolveMappedCodesInWholeSection,
} from '../../../src/core/tools/import_code_lookup.ts';
import { CSV_INGEST_MAX_BYTES } from '../../../src/core/tools/import_csv.ts';
import { VALUE_PROPERTY_MODELS } from '../../../src/core/tools/import_data.ts';
import {
	type ImportReport,
	importMappedRecords,
	type MappedField,
	type MappedRecord,
	mappedReportLists,
	type RecordResult,
	stoppedImportLines,
} from '../../../src/core/tools/import_execute.ts';
import {
	type FormDdo,
	formValueFields,
	type TempDataEntry,
} from '../../../src/core/tools/import_form_values.ts';
import {
	decodeIngestBytes,
	oversizedIngestSentence,
	readBoundedBytes,
} from '../../../src/core/tools/ingest_encoding.ts';
import { CONFIRM_LARGE_RAISE_OPTION } from '../../../src/core/tools/large_raise_confirm.ts';
import {
	type ToolActionContext,
	type ToolResponse,
	type ToolServerModule,
	toolRequestId,
	type WriteTarget,
} from '../../../src/core/tools/module.ts';
import {
	omittedLines,
	REPORT_LINES_MAX,
	sampledLines,
} from '../../../src/core/tools/run_report.ts';
import {
	assertConfigSection,
	mapCslItem,
	readZoteroConfig,
	type TargetKind,
	type ZoteroConfig,
	type ZoteroMappedRecord,
} from '../../../src/core/tools/zotero_map.ts';
import {
	type AddressedItem,
	type AddressOutcome,
	addressOutcome,
	addressRecords,
	type RefusalLedger,
	refusalLedger,
	refusalNotices,
	screenAddresses,
} from './call_number_address.ts';

/** The tool's name — its config key in dd996 / dd1324. */
const TOOL_NAME = 'tool_import_zotero';

/** The door name the write door and the refusals carry. */
const DOOR = `${TOOL_NAME}.import_files`;

/**
 * A caller fault. `message` AND `publicMessage`: import_files is
 * backgroundRunnable, and the executor records the converter's wire sentence
 * on the job (background.ts `wireMessage`) — `message` is the log line only.
 */
function invalidRequest(message: string): DedaloError {
	return new DedaloError('request.invalid_options', { message, publicMessage: message });
}

/** One `files_data` entry as the client posts it. */
interface FileEntry {
	name?: string;
	tmp_name?: string | null;
}

function decodeUriComponentOrNull(raw: string): string | null {
	try {
		return decodeURIComponent(raw);
	} catch {
		// swallow:probe malformed percent encoding returns null
		return null;
	}
}

/** The display name: the client URI-encodes it; a bare '%' is not an escape. */
function displayName(entry: FileEntry): string {
	const raw = String(entry.name ?? '');
	return decodeUriComponentOrNull(raw) ?? raw;
}

/** The client `tool_config.ddo_map` (the Values form's fields) — the only client config read. */
function clientDdoMap(toolConfig: unknown): FormDdo[] {
	const ddoMap = isJsonObject(toolConfig) ? toolConfig.ddo_map : undefined;
	return Array.isArray(ddoMap) ? (ddoMap as FormDdo[]) : [];
}

/**
 * Resolve ONE staged file inside the user's staging dir (the server-assigned
 * `tmp_name` first, the legacy derivation otherwise — which throws rather than
 * guess), re-confined: null when it would land outside `dir`.
 */
function resolveStagedFile(dir: string, name: string, tmpName: string | null): string | null {
	const target = resolve(dir, resolveStagedName(dir, name, tmpName));
	return target.startsWith(dir + sep) ? target : null;
}

/**
 * A per-file / per-attachment report line: an engine sentence, or a REPORT
 * ISSUE (src/core/errors/report_issue.ts) for a caught failure — never its text.
 */
type ReportLine = string | ReportIssue;

/** A staging refusal as an attachment line: the issue already names the archive "not imported". */
function notImportedLine(error: ReportLine): ReportLine {
	return typeof error === 'string' ? `${error} — not imported` : error;
}

/**
 * A staged file: its path, or the per-file error line. A refusal of the name
 * itself is a report issue whose subject is `subject` (P2-23: the thrown text
 * goes to the log).
 */
function stagedPath(
	dir: string,
	name: string,
	tmpName: string | null,
	subject: string = name,
): string | { error: ReportLine } {
	let staged: string | null;
	try {
		staged = resolveStagedFile(dir, name, tmpName);
	} catch (error) {
		return { error: reportIssue(error, { subsystem: TOOL_NAME, subject }) };
	}
	if (staged === null) return { error: `${name}: invalid file name` };
	if (!existsSync(staged)) return { error: `${name}: staged file not found` };
	return staged;
}

// ---------------------------------------------------------------------------
// TARGET KINDS — how each mapped component stores a value (zotero_map.ts)
// ---------------------------------------------------------------------------

/** component_date: the mode decides whether a range end can be kept. */
async function dateKind(tipo: string): Promise<TargetKind> {
	const properties = (await getEffectivePropertiesByTipo(tipo)) as { date_mode?: unknown } | null;
	const mode = properties?.date_mode;
	if (mode === 'range') return 'date_range';
	return mode === undefined || mode === null || mode === '' || mode === 'date' ? 'date' : 'other';
}

/** One component's kind, from its model. */
async function kindOfTipo(tipo: string): Promise<TargetKind> {
	const model = await getModelByTipo(tipo);
	if (model === null) return 'other';
	if (model === 'component_iri') return 'iri';
	if (model === 'component_date') return dateKind(tipo);
	return descriptorKind(model);
}

/** A non-date, non-iri model's kind, from its descriptor. */
function descriptorKind(model: string): TargetKind {
	const descriptor = getComponentModel(model);
	if (descriptor?.column === 'relation') return 'relation';
	if (descriptor?.render === 'html') return 'html';
	return VALUE_PROPERTY_MODELS.has(model) ? 'text' : 'other';
}

/** Every config target's kind (map entries + main.field_standard_number). */
async function targetKinds(cfg: ZoteroConfig): Promise<Map<string, TargetKind>> {
	const tipos = new Set(cfg.entries.map((entry) => entry.tipo));
	if (cfg.standardNumberTipo !== undefined) tipos.add(cfg.standardNumberTipo);
	const kinds = new Map<string, TargetKind>();
	for (const tipo of tipos) kinds.set(tipo, await kindOfTipo(tipo));
	return kinds;
}

// ---------------------------------------------------------------------------
// READ — the staged exports → mapped items
// ---------------------------------------------------------------------------

/** What reading the batch's exports produced. */
export interface ReadBatch {
	mapped: ZoteroMappedRecord[];
	errors: ReportLine[];
	/** Items the run refused (the call-number rules), typed — never a file error — and what to warn of. */
	refusals: RefusalLedger;
	notices: string[];
	/** The exports read (consumed after the run — PHP unlink :680). */
	consumed: string[];
	names: string[];
	/** THE IMPORT CEILING of the batch (import_ceiling.ts): items + JSON values, charged before the parse. */
	ceiling: ImportCeiling;
}

/**
 * The byte ceiling of ONE Zotero run, in BYTES ON DISK summed over every `.json`
 * export the run reads (RCD-49). The run parses every export and holds every
 * mapped item before the first write — the whole-batch key lookup
 * (`resolveMappedCodesInWholeSection`) needs the set — so the bound is on the
 * BATCH, not per file: the CSV ceiling (T1-S18, owner C51), the same number the
 * MARC21 batch carries. An entry listed twice is read twice and counts twice; a
 * non-`.json` entry (an attachment) is never buffered as an export and never
 * counts; an export over the ceiling on its own is the C51 per-file error, never
 * read, and does not count.
 */
export const ZOTERO_BATCH_MAX_BYTES = CSV_INGEST_MAX_BYTES;

/** One `.json` export of the batch: its display name, staged path and size on disk. */
export interface StagedExport {
	name: string;
	path: string;
	size: number;
}

/** The staged file's size on disk, or null when it is not there (any more). */
function stagedSize(path: string): number | null {
	try {
		return statSync(path).size;
	} catch {
		// swallow:probe missing staged export yields null size
		return null;
	}
}

/**
 * Resolve + measure ONE entry, or null: not an export (an attachment), or a
 * per-file error recorded — an unresolvable / missing file, or one over the
 * ceiling on its own (C51: refused by its size on disk, never opened).
 */
function stageExport(dir: string, entry: FileEntry, errors: ReportLine[]): StagedExport | null {
	const name = displayName(entry);
	if (!isExportEntry(entry)) return null;
	const staged = stagedPath(dir, name, entry.tmp_name ?? null);
	if (typeof staged !== 'string') {
		errors.push(staged.error);
		return null;
	}
	const size = stagedSize(staged);
	if (size === null) {
		errors.push(`${name}: staged file not found`);
		return null;
	}
	if (size > ZOTERO_BATCH_MAX_BYTES) {
		errors.push(oversizedIngestSentence(name, size, ZOTERO_BATCH_MAX_BYTES));
		return null;
	}
	return { name, path: staged, size };
}

/** Every `.json` export of the batch, resolved and measured — nothing read yet. */
function stageExports(
	filesData: readonly FileEntry[],
	dir: string,
	errors: ReportLine[],
): StagedExport[] {
	const staged: StagedExport[] = [];
	for (const entry of filesData) {
		const file = stageExport(dir, entry, errors);
		if (file !== null) staged.push(file);
	}
	return staged;
}

/** Refuse a batch over ZOTERO_BATCH_MAX_BYTES before a byte of it is read. */
function assertExportsWithinCeiling(staged: readonly StagedExport[]): void {
	const total = staged.reduce((sum, file) => sum + file.size, 0);
	if (total <= ZOTERO_BATCH_MAX_BYTES) return;
	const sentence =
		`The Zotero batch is too large to import (${total} bytes in ${staged.length} exports; ` +
		`the limit is ${Math.round(ZOTERO_BATCH_MAX_BYTES / 1024 / 1024)} MB for one import). ` +
		`Import the exports in smaller batches.`;
	// Public: the operator's own files, their size and the limit — no path.
	throw new DedaloError('media.too_large', { message: sentence, publicMessage: sentence });
}

/**
 * The door refused an export at the batch's REMAINING budget: its own sentence
 * would state that remainder as "the limit" and advise splitting the file. Say
 * what is true instead — an export now over the ceiling on its own gets the C51
 * sentence at the real per-file limit; one that only overran what the batch had
 * left gets the batch advice (smaller batches), naming both numbers.
 */
function batchOverrunSentence(file: StagedExport, budget: number): string {
	const size = stagedSize(file.path) ?? file.size;
	if (size > ZOTERO_BATCH_MAX_BYTES) {
		return oversizedIngestSentence(file.name, size, ZOTERO_BATCH_MAX_BYTES);
	}
	return (
		`${file.name}: the Zotero batch is too large to import (this export is ${size} bytes; ` +
		`${budget} bytes were left of the ${Math.round(ZOTERO_BATCH_MAX_BYTES / 1024 / 1024)} MB ` +
		`limit for one import). Import the exports in smaller batches.`
	);
}

/**
 * Read ONE staged export through the bounded ingest door, at most `budget` bytes
 * (what the batch has left): the door, not the pre-check, is the guard — an
 * export that grew or changed after it was measured is refused there, as a
 * per-file error. Answers the bytes read (0 when refused).
 */
async function readExport(
	file: StagedExport,
	budget: number,
	cfg: ZoteroConfig,
	kindOf: ReadonlyMap<string, TargetKind>,
	batch: ReadBatch,
): Promise<number> {
	let bytes: Uint8Array;
	try {
		bytes = await readBoundedBytes(file.path, file.name, budget);
	} catch (error) {
		// The door's refusal is a DedaloError with a public sentence; anything
		// else is an engine fault and is not laundered into a report line.
		if (!isDedaloError(error)) throw error;
		batch.errors.push(
			error.code === 'media.too_large' && budget < ZOTERO_BATCH_MAX_BYTES
				? batchOverrunSentence(file, budget)
				: (error.publicMessage ?? `${file.name}: ${error.code}`),
		);
		return 0;
	}
	mapExport(file, bytes, cfg, kindOf, batch);
	return bytes.length;
}

/** Decode, parse and map ONE export's bytes into `batch`. */
function mapExport(
	file: StagedExport,
	bytes: Uint8Array,
	cfg: ZoteroConfig,
	kindOf: ReadonlyMap<string, TargetKind>,
	batch: ReadBatch,
): void {
	let text: string;
	try {
		const decoded = decodeIngestBytes(bytes, file.name);
		text = decoded.text;
		if (decoded.notice !== null) batch.notices.push(decoded.notice);
	} catch (error) {
		if (!isDedaloError(error)) throw error;
		batch.errors.push(`${file.name}: ${error.publicMessage ?? error.code}`);
		return;
	}
	// THE IMPORT CEILING (RCY-017): the export's items and values are counted on
	// the TEXT, before JSON.parse builds them and mapCslItem multiplies them — a
	// 64 MB `[{},{},…]` is 21 M items. The batch is held whole before the first
	// write, so a batch over the ceiling is refused WHOLE (it throws out of the
	// read, before any write): nothing of it is imported.
	weighJsonArray(text, batch.ceiling, file.name);
	const parsed = parseCslJson(text);
	if (parsed.error !== null) {
		batch.errors.push(`${file.name}: ${parsed.error}`);
		return;
	}
	if (parsed.items.length === 0) batch.errors.push(`${file.name}: it holds no item`);
	batch.mapped.push(...parsed.items.map((item) => mapCslItem(item, cfg, { kindOf })));
	batch.consumed.push(file.path);
	batch.names.push(file.name);
}

/** An empty read batch. */
function emptyBatch(
	errors: ReportLine[] = [],
	ceiling: ImportCeiling = openImportCeiling(),
): ReadBatch {
	return {
		mapped: [],
		errors,
		refusals: refusalLedger(),
		notices: [],
		consumed: [],
		names: [],
		ceiling,
	};
}

/**
 * Read, parse and map every staged export, within the batch budget. Exported
 * for the gate (zotero_batch_ceiling_native): an export that GREW after it was
 * measured cannot be staged through the handler deterministically.
 */
export async function readStagedExports(
	staged: readonly StagedExport[],
	cfg: ZoteroConfig,
	kindOf: ReadonlyMap<string, TargetKind>,
	errors: ReportLine[] = [],
	/** The batch's import ceiling (a gate passes its own bounds). */
	ceiling: ImportCeiling = openImportCeiling(),
): Promise<ReadBatch> {
	const batch = emptyBatch(errors, ceiling);
	let budget = ZOTERO_BATCH_MAX_BYTES;
	for (const file of staged) budget -= await readExport(file, budget, cfg, kindOf, batch);
	return batch;
}

/**
 * One mapped item as the key lookup reads it (T1-7 library, ruling 2026-11-27):
 * its LIBRARY-SCOPED identity, the as-written id as the other spelling, and the
 * legacy bare key — asked only when no record holds the identity.
 */
function codedRecord({ mapped }: AddressedItem): CodedRecord {
	return {
		code: mapped.code,
		altCodes: mapped.spellings,
		fallbackCodes: mapped.legacyKey === null ? [] : [mapped.legacyKey],
		fields: mapped.fields,
		links: mapped.links,
	};
}

/**
 * Two items of the batch that reach ONE record refuse the RUN (nothing written):
 * distinct identities can only meet on a record through the legacy leg — a
 * bare key stored without its library, claimed by the same key of two libraries
 * — and that record cannot be bound to both (first claim binds).
 */
function refuseSharedRecord(items: readonly AddressedItem[], byKey: readonly MappedRecord[]): void {
	const reached = new Map<number, AddressedItem[]>();
	for (const [index, record] of byKey.entries()) {
		if (record.sectionId === null) continue;
		const sharing = reached.get(record.sectionId) ?? [];
		sharing.push(items[index] as AddressedItem);
		reached.set(record.sectionId, sharing);
	}
	for (const [sectionId, sharing] of reached) {
		if (sharing.length < 2) continue;
		const keys = [...new Set(sharing.map(({ mapped }) => mapped.key ?? ''))];
		const identities = sharing.map(({ mapped }) => mapped.code ?? '');
		const sentence =
			`The Zotero item key '${keys.join("', '")}' of ${sharing.length} items of this import ` +
			`(${identities.join(', ')}) names ONE record, record ${sectionId}, which holds the key ` +
			`without its library — it cannot belong to both libraries. Nothing was imported — import ` +
			`the libraries in separate runs (the first binds the record), or split the record first.`;
		throw new DedaloError('request.invalid', { message: sentence, publicMessage: sentence });
	}
}

/**
 * THE IDENTIFIERS BECOME ADDRESSES HERE, once, before anything is written:
 *
 *   1. each item's call-number as a record number (call_number_address.ts — a
 *      value that is not one, or one an earlier item carries, refuses THAT item);
 *   2. the Zotero KEY, for the whole batch (the DATA-08 code lookup MARC21
 *      shares — a key twice in the batch, or held by two records, refuses the
 *      RUN), asked of the WHOLE SECTION (owner ruling 2026-11-18): a holder
 *      outside the importer's projects is seen, named by section_id only, and
 *      asked of the record door before it is written (`unscopedMatch`);
 *   3. the call-number over the key: an item whose key names another record than
 *      its call-number is refused; one with a call-number is written AT that id.
 *
 * Answers the items that go on and their records, index-aligned.
 */
async function resolveItems(
	batch: ReadBatch,
	cfg: ZoteroConfig,
	sectionTipo: string,
	/** The job's stop: it ends the lookups, and the items not looked up are `unresolved`. */
	signal: AbortSignal | undefined,
): Promise<{ items: AddressedItem[]; records: MappedRecord[]; unresolved: number }> {
	const variable = cfg.fieldToSectionId ?? '';
	const screened = screenAddresses(batch.mapped, variable, batch.refusals);
	const byKey = await resolveMappedCodesInWholeSection(
		screened.map(codedRecord),
		sectionTipo,
		cfg.idTarget,
		'ruling 2026-11-18: a Zotero key identifies ONE record of the section — a holder outside the importer’s projects must be seen, or the import writes the key onto a second record; only its section_id is answered, and the record door is asked before any write',
		'Zotero item key',
		signal,
	);
	const resolved = screened.slice(0, byKey.length);
	refuseSharedRecord(resolved, byKey);
	const scope = { variable, idTarget: cfg.idTarget, sectionTipo };
	const kept = addressRecords(resolved, byKey, scope, batch.refusals);
	return { ...kept, unresolved: screened.length - resolved.length };
}

/**
 * Every `.json` entry of the batch, read and mapped (PHP: the batch filtered to
 * .json). Every export is resolved and MEASURED before a byte is read: a batch
 * over the ceiling is refused here, having read and written nothing (RCD-49).
 */
async function readBatch(
	filesData: readonly FileEntry[],
	dir: string,
	cfg: ZoteroConfig,
	kindOf: ReadonlyMap<string, TargetKind>,
): Promise<ReadBatch> {
	const errors: ReportLine[] = [];
	const staged = stageExports(filesData, dir, errors);
	assertExportsWithinCeiling(staged);
	return readStagedExports(staged, cfg, kindOf, errors);
}

/** The run's notices: the per-item ones (named by the item's key) and the unmapped variables, once. */
function runNotices(batch: Pick<ReadBatch, 'notices'>, items: readonly AddressedItem[]): string[] {
	const notices = [...batch.notices];
	const unmapped = new Set<string>();
	for (const { who, mapped } of items) {
		notices.push(...mapped.notices.map((notice) => `${who}: ${notice}`));
		for (const name of mapped.unmapped) unmapped.add(name);
	}
	if (unmapped.size > 0) {
		notices.push(
			`Not in the Zotero map, so not imported: ${[...unmapped].sort().join(', ')}. Add a map entry in the Tools configuration to import them.`,
		);
	}
	return notices;
}

// ---------------------------------------------------------------------------
// ATTACHMENTS — after the records commit (files never roll back)
// ---------------------------------------------------------------------------

/** Where one record's attachments go, and who imports them. */
interface AttachmentScope {
	ctx: ToolActionContext;
	cfg: ZoteroConfig;
	sectionTipo: string;
	dir: string;
	keyDir: string;
	/** The uploaded files by display name (filesByDisplayName). */
	filesByName: ReadonlyMap<string, FileEntry>;
	/** The run the attachments' media write-backs join (the records' own run). */
	bulkProcessId: number | null;
}

/** The write door for one media component of a committed record. */
async function authorizeMedia(
	scope: AttachmentScope,
	sectionId: number,
	tipo: string,
): Promise<void> {
	await authorizeRecordAccess(
		scope.ctx.principal,
		{ section_tipo: scope.sectionTipo, component_tipo: tipo, section_id: sectionId },
		{ mode: 'write', level: 2, sectionFloor: 1, door: DOOR },
	);
}

/** A media component's resolved ingest context (identity, spec, paths). */
type MediaContext = Awaited<ReturnType<typeof resolveMediaToolContext>>;

/** The write door passed, the component resolved: what an ingest needs. */
async function prepareIngest(
	scope: AttachmentScope,
	sectionId: number,
	tipo: string,
): Promise<MediaContext> {
	await authorizeMedia(scope, sectionId, tipo);
	return resolveMediaToolContext({
		component_tipo: tipo,
		section_tipo: scope.sectionTipo,
		section_id: sectionId,
	});
}

/** What one ingest left for the report: its non-fatal failures and its notices. */
interface IngestOutcome {
	warnings: string[];
	notices: string[];
}

/**
 * Ingest one staged file into a prepared media component of a committed record —
 * the disk half AND the record half, through THE ingest door (ingestAndPersist),
 * like every upload door. Answers the non-fatal derivative failures and the
 * notices (a non-PDF original, a replaced transcription).
 */
async function ingestPrepared(
	scope: AttachmentScope,
	media: MediaContext,
	tmpName: string,
	originalFileName: string,
): Promise<IngestOutcome> {
	const extension = (tmpName.split('.').pop() ?? '').toLowerCase();
	// THE ingest door: ingest, persist, then the av transcode (ingest_and_persist.ts).
	const result = await ingestAndPersist(
		{
			spec: media.spec,
			identity: media.identity,
			pathOpts: media.pathOpts,
			userId: scope.ctx.userId,
			keyDir: scope.keyDir,
			tmpName,
			extension,
			originalFileName,
		},
		{
			originalFileName,
			nameKeys: nameKeysForQuality(media.spec, undefined),
			bulkProcessId: scope.bulkProcessId,
		},
	);
	return { warnings: result.derivativeErrors, notices: result.notices };
}

/** Where the PDF's rendered cover lives (the first cover extension), or null when the type has none. */
function pdfCoverPath(media: MediaContext): string | null {
	const extension = media.spec.coverExtensions[0];
	if (extension === undefined) return null;
	return buildMediaLocation(
		media.spec,
		media.identity,
		media.spec.defaultQuality,
		extension,
		media.pathOpts,
	).absolutePath;
}

/**
 * The cover file's on-disk identity (inode, size, ns mtime/ctime), or null when
 * there is none. A PROBE: the catch is the answer ("no file").
 */
function fileStamp(path: string | null): string | null {
	if (path === null) return null;
	try {
		const stat = statSync(path, { bigint: true });
		return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	} catch {
		// swallow:probe missing cover file yields null stamp
		return null;
	}
}

/**
 * The cover THIS ingest rendered, or null. A cover file that merely EXISTS is not
 * enough: a re-import whose new archive could not be rendered (no Ghostscript,
 * the page ceiling, a corrupt page) or is not a PDF rendition (.doc/.odt — no
 * rebuild at all) leaves the PREVIOUS document's cover in place, and taking it
 * would make an old picture the record's identifying image. So the file must be
 * new or changed against its stamp taken before the ingest.
 */
function coverBuiltByIngest(coverPath: string | null, before: string | null): string | null {
	const after = fileStamp(coverPath);
	return after !== null && after !== before ? coverPath : null;
}

/**
 * One attachment failure as its report line — and in the server log, typed
 * (CONVENTIONS §1: the attachments run after the records COMMITTED, best effort
 * per record like PHP's per-file import; the line is the defined degraded
 * result). A caller-facing refusal names its public sentence; anything else is
 * an engine fault: logged as one (internal.unexpected, errors_total) and the
 * line says so and names the request, never a generic "could not be imported".
 */
function attachmentFailure(scope: AttachmentScope, label: string, error: unknown): string {
	const requestId = toolRequestId(scope.ctx);
	const typed = toDedaloError(error);
	logError(typed, { subsystem: TOOL_NAME, ...(requestId === '' ? {} : { requestId }) });
	if (isDedaloError(error) && error.publicMessage !== undefined) {
		return `${label}: not imported — ${error.publicMessage}`;
	}
	if (isDedaloError(error) && typed.code !== 'internal.unexpected') {
		return `${label}: not imported — ${error.code}`;
	}
	const ref = requestId === '' ? '' : ` (request ${requestId})`;
	return `${label}: not imported — an internal error occurred; the server log names it${ref}`;
}

/**
 * The PDF's cover into main.identifying_image (PHP create_image + add_file):
 * the cover the pdf ingest just rendered, copied into the staging dir and
 * ingested like an upload. Answers the report lines. ITS OWN FAILURE IS ITS OWN
 * LINE: the PDF is already persisted when this runs, so a refused or failed
 * cover must never read as the PDF 'not imported'.
 */
async function importCover(
	scope: AttachmentScope,
	sectionId: number,
	cover: string | null,
	archive: string,
): Promise<string[]> {
	const imageTipo = scope.cfg.imageTipo;
	if (imageTipo === undefined) return [];
	if (cover === null) {
		return [
			`${archive}: no cover image — this import rendered none, so the record's identifying image is unchanged`,
		];
	}
	const tmpName = `zotero_cover_${sectionId}.${cover.split('.').pop()}`;
	const staged = resolve(scope.dir, tmpName);
	let copied = false;
	let result: { kind: 'ok'; warnings: string[] } | { kind: 'failed'; error: unknown };
	try {
		const media = await prepareIngest(scope, sectionId, imageTipo);
		await copyFile(cover, staged);
		copied = true;
		const { warnings } = await ingestPrepared(scope, media, tmpName, `${archive} cover`);
		result = { kind: 'ok', warnings };
	} catch (error) {
		result = { kind: 'failed', error };
	} finally {
		// The ingest moves the staged copy; a failed one leaves it behind. Only OUR
		// copy is removed — a path the copy never wrote is not this run's.
		if (copied) rmSync(staged, { force: true });
	}
	if (result.kind !== 'ok') return [attachmentFailure(scope, `${archive} cover`, result.error)];
	return result.warnings.map((warning) => `${archive} cover: imported, but ${warning}`);
}

/**
 * The uploaded files by display name (the FIRST of a name kept — `find`'s
 * answer), built once per run: a scan per committed item cost items ×
 * files_data, both caller-sized (review 2026-12-13).
 */
function filesByDisplayName(filesData: readonly FileEntry[]): ReadonlyMap<string, FileEntry> {
	const index = new Map<string, FileEntry>();
	for (const file of filesData) {
		const key = displayName(file);
		if (!index.has(key)) index.set(key, file);
	}
	return index;
}

async function ingestArchivePdf(
	scope: AttachmentScope,
	sectionId: number,
	pdfTipo: string,
	staged: string,
	archive: string,
): Promise<
	{ kind: 'ok'; pdf: IngestOutcome; cover: string | null } | { kind: 'failed'; error: unknown }
> {
	try {
		const media = await prepareIngest(scope, sectionId, pdfTipo);
		const coverPath = pdfCoverPath(media);
		const before = fileStamp(coverPath);
		const pdf = await ingestPrepared(scope, media, basename(staged), archive);
		return { kind: 'ok', pdf, cover: coverBuiltByIngest(coverPath, before) };
	} catch (error) {
		return { kind: 'failed', error };
	}
}

/**
 * The line of an archive with no staged file. An earlier run of the same upload may have
 * attached it (an ingest MOVES its file, so a run after a stop finds only the ones left):
 * the record's PDF component then holds it, and the line says so (RDA-1204). Asked behind the
 * component's write door, as the ingest would be.
 */
async function absentArchiveLine(
	scope: AttachmentScope,
	sectionId: number,
	pdfTipo: string,
	archive: string,
	absent: ReportLine,
): Promise<ReportLine> {
	let held: { kind: 'ok'; same: boolean } | { kind: 'failed'; error: unknown };
	try {
		await authorizeMedia(scope, sectionId, pdfTipo);
		const items = await readStoredMediaItems(scope.sectionTipo, sectionId, pdfTipo);
		held = { kind: 'ok', same: items.some((item) => item.original_file_name === archive) };
	} catch (error) {
		held = { kind: 'failed', error };
	}
	if (held.kind === 'failed') return attachmentFailure(scope, archive, held.error);
	return held.same ? `${archive}: not imported again — the record already holds this file` : absent;
}

/** One record's `archive` PDF (+ its cover), as report lines. */
async function importArchive(
	scope: AttachmentScope,
	sectionId: number,
	archive: string,
): Promise<ReportLine[]> {
	const pdfTipo = scope.cfg.pdfTipo;
	if (pdfTipo === undefined) {
		return [`${archive}: not imported — the Zotero config 'main' names no 'pdf' component`];
	}
	const entry = scope.filesByName.get(archive);
	if (entry === undefined) {
		const absent = `${archive}: not imported — the file was not uploaded with the export`;
		return [await absentArchiveLine(scope, sectionId, pdfTipo, archive, absent)];
	}
	const staged = stagedPath(scope.dir, archive, entry.tmp_name ?? null, `${archive}: not imported`);
	if (typeof staged !== 'string') {
		return [
			await absentArchiveLine(scope, sectionId, pdfTipo, archive, notImportedLine(staged.error)),
		];
	}
	const result = await ingestArchivePdf(scope, sectionId, pdfTipo, staged, archive);
	if (result.kind !== 'ok') return [attachmentFailure(scope, archive, result.error)];
	const { pdf, cover } = result;
	const lines = [
		...pdf.warnings.map((warning) => `${archive}: imported, but ${warning}`),
		...pdf.notices.map((notice) => `${archive}: imported — ${notice}`),
	];
	return [...lines, ...(await importCover(scope, sectionId, cover, archive))];
}

/**
 * Every committed record's attachments. A failure is that record's report line, never the run's.
 * `left`: the attachments a stop left out — the run is then a stopped one (RDA-720).
 */
async function importAttachments(
	scope: AttachmentScope,
	mapped: readonly ZoteroMappedRecord[],
	results: readonly RecordResult[],
): Promise<{ lines: ReportLine[]; left: number }> {
	const lines: ReportLine[] = [];
	let left = 0;
	for (const { index, sectionId } of results) {
		const archive = mapped[index]?.archive ?? null;
		if (archive === null) continue;
		if (scope.ctx.signal?.aborted === true) {
			lines.push(`${archive}: not imported — the import was stopped`);
			left++;
			continue;
		}
		lines.push(
			...(sectionId === null
				? [`${archive}: not imported — its record was not written`]
				: await importArchive(scope, sectionId, archive)),
		);
	}
	return { lines, left };
}

/**
 * The uploaded files the run made no use of, one line each: a file no item names (its item was
 * refused, or names another file), and a second file of one name (the first was used).
 */
function unusedUploads(
	filesData: readonly FileEntry[],
	filesByName: ReadonlyMap<string, FileEntry>,
	items: readonly AddressedItem[],
): string[] {
	const named = new Set(items.map((item) => item.mapped.archive));
	return filesData.flatMap((file) => {
		const name = displayName(file);
		if (isExportEntry(file)) return [];
		if (!named.has(name)) return [`${name}: not imported — no imported item names this file`];
		return filesByName.get(name) === file
			? []
			: [`${name}: not imported — another file with this name was uploaded before it`];
	});
}

// ---------------------------------------------------------------------------
// THE ACTION
// ---------------------------------------------------------------------------

/** The Values form APPLIED after each record's mapped fields (a form value wins). */
function withFormValues(
	records: readonly MappedRecord[],
	formFields: readonly MappedField[],
): MappedRecord[] {
	if (formFields.length === 0) return [...records];
	return records.map((record) => ({ ...record, fields: [...record.fields, ...formFields] }));
}

/** CONSUME the staging form (WC-079) — only after a run that wrote something. Best effort. */
async function clearForm(userId: number): Promise<void> {
	try {
		const { clearTemporalScratch } = await import(
			'../../../src/core/section/record/temporal_store.ts'
		);
		await clearTemporalScratch(userId, TOOL_NAME);
	} catch (error) {
		reportDegraded('tool_import_zotero', 'scratch_clear_failed', error);
	}
}

/** The staged config + Values form, validated before anything is read. */
async function prepareRun(ctx: ToolActionContext, sectionTipo: string) {
	const cfg = readZoteroConfig(await getToolConfig(TOOL_NAME));
	assertConfigSection(cfg, sectionTipo);
	const o = ctx.options;
	const formFields = formValueFields(
		clientDdoMap(o.tool_config),
		(Array.isArray(o.components_temp_data) ? o.components_temp_data : []) as TempDataEntry[],
		sectionTipo,
		DOOR,
	);
	return { cfg, formFields, kindOf: await targetKinds(cfg) };
}

async function importFiles(ctx: ToolActionContext): Promise<ToolResponse> {
	const { sectionTipo, filesData, keyDir } = requestOf(ctx.options);
	const { cfg, formFields, kindOf } = await prepareRun(ctx, sectionTipo);
	// key_dir is TOP-LEVEL and server-sanitized; the dir is rebuilt from the
	// CURRENT user id, so no payload can reach another user's staged uploads.
	const dir = stagingDir(ctx.userId, keyDir);

	const batch = await readBatch(filesData, dir, cfg, kindOf);
	const { items, records, unresolved } = await resolveItems(batch, cfg, sectionTipo, ctx.signal);
	const filesByName = filesByDisplayName(filesData);
	const attachments: ReportLine[] = [];
	let attachmentsLeft = 0;
	// The attachments are part of the run: written while it is live, so a revert waits for them.
	const whileLive = async ({ bulkProcessId, records: results }: ImportReport): Promise<void> => {
		const scope = { ctx, cfg, sectionTipo, dir, keyDir, filesByName, bulkProcessId };
		const mapped = items.map((item) => item.mapped);
		const { lines, left } = await importAttachments(scope, mapped, results);
		attachments.push(...lines);
		attachmentsLeft = left;
	};
	const report = await importMappedRecords(
		withFormValues(records, formFields),
		sectionTipo,
		ctx.principal,
		{
			bulkLabel: 'Zotero import',
			sourceFile: batch.names.join(', '),
			// The call-number address is THIS door's named exception (import_execute.ts).
			addressDoor: DOOR,
			// A large counter raise to a call-number: judged (global admin) in importMappedRecords.
			confirmLargeRaise: ctx.options[CONFIRM_LARGE_RAISE_OPTION],
			signal: ctx.signal,
			whileLive,
		},
	);
	const scope = { variable: cfg.fieldToSectionId ?? '', idTarget: cfg.idTarget };
	const atId = addressOutcome(items, report, scope, batch.refusals);
	attachments.push(...unusedUploads(filesData, filesByName, items));
	// THE ONE VERDICT of the stop — the summary, `stopped`, the uploads and the form follow it.
	const notReached = report.notReached + unresolved;
	const stopped = notReached + attachmentsLeft > 0;
	// A stopped run keeps its form, its export and the PDFs not attached yet (an attached one
	// was moved into its record): the operator runs it again.
	if (!stopped) {
		for (const staged of batch.consumed) rmSync(staged, { force: true });
		if (report.created + report.updated > 0) await clearForm(ctx.userId);
	}
	// A per-file, per-item or per-field failure never fails the batch: every list
	// is PAYLOAD, and the client renders each one (render_tool_import_zotero.js).
	// What the user must act on beyond the lines — a call-number past the limit, a
	// record they may not change, a key-less item against a keyed record — is a
	// NOTICE: coded, labelled (owner 2026-11-18).
	const notices = refusalNotices(batch.refusals, scope.variable);
	return ok(reportPayload(report, batch, { items, atId, attachments, notReached, stopped }), {
		requestId: toolRequestId(ctx),
		...(notices.length === 0 ? {} : { notices }),
	});
}

/** The most EXPORTS (.json) one import reads (SEC7-038). Their PDFs do not count (RDA-173). */
const MAX_ZOTERO_EXPORTS = 64;

const isExportEntry = (entry: FileEntry): boolean =>
	displayName(entry).toLowerCase().endsWith('.json');

/**
 * Validate and narrow options.files_data (SEC7-038): the export AND every PDF it names come
 * in one list, so the list is bounded as any list a request carries (tool_import_files'
 * law) and only the exports by {@link MAX_ZOTERO_EXPORTS}.
 */
function parseZoteroFilesData(raw: unknown): FileEntry[] {
	if (raw !== undefined && !Array.isArray(raw)) {
		throw invalidRequest('files_data must be an array');
	}
	const filesData = (Array.isArray(raw) ? raw : []) as FileEntry[];
	const { maxArray } = requestStructureLimits();
	if (filesData.length > maxArray) {
		throw requestBudgetExceeded('array', maxArray, `${TOOL_NAME}.files_data`);
	}
	chargeRequestBudget(filesData.length, `${TOOL_NAME}.files_data`);
	const exports = filesData.filter(isExportEntry).length;
	if (exports > MAX_ZOTERO_EXPORTS) {
		throw invalidRequest(
			`This import holds ${exports} Zotero exports; one import reads at most ${MAX_ZOTERO_EXPORTS}. Import them in smaller batches (their PDFs do not count)`,
		);
	}
	return filesData;
}

/** The request's own options, or the refusal of an empty one. */
function requestOf(o: Record<string, unknown>): {
	sectionTipo: string;
	filesData: FileEntry[];
	keyDir: string;
} {
	const sectionTipo = String(o.section_tipo ?? '');
	const filesData = parseZoteroFilesData(o.files_data);
	if (sectionTipo === '' || filesData.length === 0) {
		throw invalidRequest('Missing section_tipo or files_data');
	}
	return { sectionTipo, filesData, keyDir: String(o.key_dir ?? '') };
}

/** `, N <what>` for a summary — nothing when N is 0. */
function counted(count: number, what: string): string {
	return count > 0 ? `, ${count} ${what}` : '';
}

/**
 * The run's report — the wire payload (WC-2026-11-12-zotero-csl-json-import).
 * `created_at_id` / `updated_at_id` / `taken_over_at_id` / `refused` list what
 * the call-number addresses came to, SEPARATELY (owner ruling 2026-11-17, rule
 * 7); `errors` stays the per-FILE list. A record TAKEN OVER (it had no Zotero
 * key and holds the item's now — owner ruling 2026-11-18, c) is counted in
 * `taken_over`, never in `updated`: the three counts are disjoint. Every list is a
 * sample (run_report.ts): a library of thousands of references whose PDFs were not
 * uploaded must not put thousands of lines in the answer and the job's frame (RDA-1098).
 */
function reportPayload(
	report: ImportReport,
	batch: Pick<ReadBatch, 'errors' | 'notices' | 'refusals'>,
	run: {
		items: readonly AddressedItem[];
		atId: AddressOutcome;
		attachments: ReportLine[];
		notReached: number;
		stopped: boolean;
	},
): Record<string, unknown> {
	const lists = mappedReportLists(report);
	const refused = batch.refusals.refused.slice(0, REPORT_LINES_MAX);
	const takenOver = run.atId.takenOverAtId.length;
	const updated = report.updated - takenOver;
	const takenOverCount = counted(takenOver, 'taken over');
	const refusedCount = counted(batch.refusals.refused.length, 'refused');
	const failedCount = counted(report.failed.length, 'failed');
	const unreadCount = counted(batch.errors.length, 'files not read');
	const alteredCount = counted(report.warnings.length, 'stored differently');
	return {
		summary: `${run.stopped ? 'Stopped. Zotero import not finished.' : 'Zotero import done.'} Created ${report.created}, updated ${updated}${takenOverCount}${refusedCount}${failedCount}${unreadCount}${alteredCount}.`,
		created: report.created,
		updated,
		taken_over: takenOver,
		created_at_id: sampledLines(run.atId.createdAtId, 'records'),
		updated_at_id: sampledLines(run.atId.updatedAtId, 'records'),
		taken_over_at_id: sampledLines(run.atId.takenOverAtId, 'records'),
		refused,
		refused_total: batch.refusals.refused.length,
		failed: lists.failed,
		failed_total: lists.failed_total,
		warnings: lists.warnings,
		warnings_total: lists.warnings_total,
		errors: [
			...stoppedImportLines(run.notReached),
			...lists.omitted,
			...omittedLines(
				batch.refusals.refused.length - refused.length,
				refused.length,
				'refused items',
			),
			...batch.errors,
		],
		stopped: run.stopped,
		notices: sampledLines(runNotices(batch, run.items), 'notices'),
		attachments: sampledLines(run.attachments, 'attachments'),
		attachments_total: run.attachments.length,
		bulk_process_id: report.bulkProcessId,
	};
}

/**
 * The WRITE TARGETS a Zotero import can name BEFORE it runs — what the
 * 'targets' gate authorizes (audit CARRY-08 / TOOLS-04): the caller pair, plus
 * every `input_component` row of the client `tool_config.ddo_map` (the Values
 * form, written into each imported record).
 *
 * The FIELD MAP's components are not here: the map is the server's (dd996 /
 * dd1633), read by the handler at run time — this extractor is pure over the
 * options and may not read the database (module.ts `targets`). They are
 * RE-AUTHORIZED IN THE HANDLER: the shared executor asks the write door for
 * every mapped field of every record, a link create asks it for the linked
 * section and its name component (import_link.ts), and an attachment asks it
 * for the media component of its committed record. The map's own sections are
 * pinned to the import section before any read (`assertConfigSection`), and a
 * Values field of another section is refused before any write.
 */
export function importZoteroTargets(options: Record<string, unknown>): WriteTarget[] {
	const formTargets = clientDdoMap(options.tool_config)
		.filter((ddo) => ddo?.role === 'input_component')
		.map((ddo) => ({ section_tipo: ddo.section_tipo, tipo: ddo.tipo }));
	return [{ section_tipo: options.section_tipo, tipo: options.tipo }, ...formTargets];
}

export const tool: ToolServerModule = {
	name: TOOL_NAME,
	apiActions: {
		import_files: {
			permission: 'targets',
			minLevel: 2,
			targets: importZoteroTargets,
			handler: importFiles,
		},
	},
	backgroundRunnable: ['import_files'],
	// THE NAMED EXCEPTION (module.ts `operatorAddressActions`): this door alone may
	// write AT a record id the file names — the call-number (call_number_address.ts).
	operatorAddressActions: {
		import_files:
			"owner ruling 2026-11-17: the Zotero call-number IS the record's section_id — Zotero has no editable id, so the operator writes it there",
	},
	// A bulk import — operator work (PERF-11 lane declaration).
	backgroundLanes: { import_files: 'maintenance' },
};

/** Reached by the gate only: 250 records at a call number are 250 real writes otherwise. */
export const __test = { reportPayload };
