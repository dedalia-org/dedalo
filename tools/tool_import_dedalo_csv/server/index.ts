/**
 * tool_import_dedalo_csv server module (PHP tool_import_dedalo_csv).
 *
 * The tool is the API SURFACE; the import engine lives in core:
 *   - src/core/tools/import_csv.ts      — parse + plan (per-cell conform)
 *   - src/core/tools/import_conform.ts  — the per-model parsers (importConform facet)
 *   - src/core/tools/import_csv_execute.ts — apply the plan (one tx per row)
 *   - src/core/tools/import_wire.ts     — the typed report + progress contract
 *
 * Actions:
 *   get_section_components_list — the section's components for the column mapper.
 *   get_csv_files              — per-file column analysis + sample rows.
 *   delete_csv_file            — soft-delete a CSV in the per-user import dir.
 *   process_uploaded_file      — move a staged upload into the import dir.
 *   validate_import            — PREFLIGHT: check the column map + dry-run the
 *                                conform over a sample, before anything is written.
 *   import_files (background)  — the run. Publishes ImportProgressFrame ticks and
 *                                returns the per-file report batch.
 */

import { existsSync, readdirSync, renameSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { config } from '../../../src/config/config.ts';
import { envSnapshot } from '../../../src/config/env.ts';
import { chargeRequestBudget } from '../../../src/core/api/request_budget.ts';
import { getImportAppendPolicy, isDerivedModel } from '../../../src/core/components/registry.ts';
import type { ImportAppendPolicy } from '../../../src/core/components/types.ts';
import { AUDIT_TIPOS, BULK_PROCESS_TIPOS } from '../../../src/core/concepts/section.ts';
import { ExplicitIdRun } from '../../../src/core/db/explicit_id_guard.ts';
import { withTransaction } from '../../../src/core/db/postgres.ts';
import { DedaloError, ok } from '../../../src/core/errors/index.ts';
import { type ReportIssue, reportIssue } from '../../../src/core/errors/report_issue.ts';
import { emit } from '../../../src/core/log/emit.ts';
import { sanitizeSegment } from '../../../src/core/media/ingest/add_file.ts';
import { assertMediaMounted, ensureMediaDir } from '../../../src/core/media/mounted_tree.ts';
import { assertTestMediaRoot } from '../../../src/core/media/test_media_root.ts';
import { resolveDataTipo } from '../../../src/core/ontology/alias.ts';
import { termByTipo } from '../../../src/core/ontology/labels.ts';
import { getModelByTipo, getTranslatableByTipo } from '../../../src/core/ontology/resolver.ts';
import { isFrameMainOfSlot } from '../../../src/core/relations/dataframe_slots.ts';
import { currentApplicationLang, currentDataLang } from '../../../src/core/resolve/request_lang.ts';
import { createSectionRecord } from '../../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../../src/core/section/record/save_component.ts';
import { resolveInside } from '../../../src/core/security/path_confinement.ts';
import type { Principal } from '../../../src/core/security/permissions.ts';
import { withLiveBulkRun } from '../../../src/core/tools/bulk_run_registry.ts';
import { importCeilingLimits } from '../../../src/core/tools/import_ceiling.ts';
import {
	assertCsvHeaderWidth,
	assertCsvStructure,
	CSV_INGEST_MAX_BYTES,
	type CsvAnalysis,
	type CsvColumn,
	type CsvParseResult,
	type CsvPlanCeiling,
	csvPlanSource,
	HEADER_CELL_MAX_CHARS,
	type ImportMode,
	type PlannedRecord,
	planCsvImport,
	rowChars,
	SAMPLE_MAX_CHARS,
	shownHeader,
} from '../../../src/core/tools/import_csv.ts';
import {
	CsvIssues,
	csvPlanFrameTipos,
	executeCsvImport,
	type FrameNames,
	frameNamedTipos,
} from '../../../src/core/tools/import_csv_execute.ts';
import {
	foreignComponentTipos,
	importSectionComponents,
} from '../../../src/core/tools/import_section_members.ts';
import type { ImportFileReport, ImportProgressFrame } from '../../../src/core/tools/import_wire.ts';
import {
	oversizedIngestSentence,
	readIngestTextFile,
} from '../../../src/core/tools/ingest_encoding.ts';
import {
	CONFIRM_LARGE_RAISE_OPTION,
	largeRaiseConfirmed,
} from '../../../src/core/tools/large_raise_confirm.ts';
import {
	type ToolActionContext,
	type ToolResponse,
	type ToolServerModule,
	toolRequestId,
} from '../../../src/core/tools/module.ts';
import { CappedLines, cutText, reportedLines } from '../../../src/core/tools/run_report.ts';
import { CsvWorkerSlots, type SlotRequest } from './worker_slots.ts';

/**
 * A caller fault. `message` AND `publicMessage`: import_files is
 * backgroundRunnable, and the executor records the converter's wire sentence
 * on the job (background.ts `wireMessage`: this `publicMessage`, the code's
 * disclosure being public) — `message` is the log line only.
 */
function invalidRequest(message: string): DedaloError {
	return new DedaloError('request.invalid_options', { message, publicMessage: message });
}

/** The tool's name — the `[subsystem]` of its report issues' log lines. */
const TOOL_NAME = 'tool_import_dedalo_csv';

/**
 * A file refused or failed as a whole, as its `files[].errors` entry: a REPORT
 * ISSUE (P2-23) naming the file — a typed refusal keeps its code and public
 * sentence, anything else is `tool.action_failed`; the thrown text is logged.
 */
function fileIssue(error: unknown, fileName: string): ReportIssue {
	return reportIssue(error, {
		subsystem: TOOL_NAME,
		subject: fileName,
		code: 'tool.action_failed',
	});
}

/**
 * MEDIA_PATH unset. An OPERATOR fact (the import dir hangs off the media root),
 * not a caller one — registry English on the wire, the sentence in the log.
 */
function mediaRootMissing(): DedaloError {
	return new DedaloError('tool.dependency_unavailable', {
		coordinates: { tool: 'tool_import_dedalo_csv' },
		message: 'media root is not configured',
	});
}

/**
 * A fresh CSV worker that sees THIS process's environment. A Bun Worker started
 * without `env` gets the LAUNCH environment, not process.env as it stands now —
 * under `bun test` that is the environment before the suite preload pinned the
 * suite database, and the parser's import graph builds the matrix pool, which a
 * test process refuses to aim at the installation's database
 * (src/config/suite_database.ts). The server's own env (envSnapshot: process env
 * over ../private/.env) is the right one anyway.
 */
function newCsvWorker(): Worker {
	const env = Object.fromEntries(
		Object.entries(envSnapshot()).filter(
			(entry): entry is [string, string] => entry[1] !== undefined,
		),
	);
	return new Worker(new URL('./csv_worker.ts', import.meta.url).href, { env } as WorkerOptions);
}

/** What a CSV worker answers: one of a result, an operator refusal, or an engine fault. */
interface CsvWorkerReply<T> {
	result?: T;
	analysis?: T;
	refusal?: string;
	/** An engine fault: the thrown VALUE (structured clone keeps name, message, stack) — never text. */
	error?: unknown;
}

/**
 * Run ONE CSV parse in a fresh worker (audit S3-42): startup is milliseconds
 * against multi-second parses, and no idle thread lingers. The parse charges
 * THE IMPORT CEILING (import_ceiling.ts) with this process's configured bounds;
 * a refusal comes back typed (request.invalid, the operator's public sentence).
 */
/** Maximum number of CSV files allowed in a user's import directory and listing (SEC7-039). */
export const MAX_CSV_IMPORT_FILES = 64;
/** Cross-request CSV worker concurrency ceilings (SEC7-039). */
export const MAX_CSV_WORKERS_GLOBAL = 2;
export const MAX_CSV_WORKERS_PER_USER = 1;
/** Per-worker parse/analysis wall-clock timeout (SEC7-039). */
export const CSV_WORKER_TIMEOUT_MS = 30_000;

/** Every read of a staged CSV takes its turn here (worker_slots.ts). */
const csvSlots = new CsvWorkerSlots(MAX_CSV_WORKERS_GLOBAL, MAX_CSV_WORKERS_PER_USER);

/** An interactive request waits, over all its files, no longer than one whole worker's limit. */
const interactivePatience = () => ({ leftMs: CSV_WORKER_TIMEOUT_MS });

function runCsvWorker<T>(
	message: {
		text: string;
		delimiter?: string;
		analyze?: boolean;
		label: string;
		keepRows?: number;
		sampleRoom?: number;
	},
	pick: (reply: CsvWorkerReply<T>) => T,
	signal?: AbortSignal,
): Promise<T> {
	if (signal?.aborted) {
		return Promise.reject(
			new DedaloError('request.invalid', {
				message: 'CSV worker cancelled before start',
				publicMessage: 'The request was cancelled.',
			}),
		);
	}
	const worker = newCsvWorker();
	let settled = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abortHandler: (() => void) | undefined;
	return new Promise<T>((resolvePromise, rejectPromise) => {
		abortHandler = (): void => {
			if (settled) return;
			settled = true;
			worker.terminate();
			rejectPromise(
				new DedaloError('request.invalid', {
					message: 'CSV worker aborted by client disconnect',
					publicMessage: 'The request was cancelled.',
				}),
			);
		};
		timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			worker.terminate();
			rejectPromise(
				new DedaloError('rate.limited', {
					message: `CSV worker exceeded timeout of ${CSV_WORKER_TIMEOUT_MS}ms`,
					coordinates: { tool: TOOL_NAME, label: message.label },
				}),
			);
		}, CSV_WORKER_TIMEOUT_MS);
		timer.unref?.();
		signal?.addEventListener('abort', abortHandler, { once: true });
		worker.onmessage = (event: MessageEvent) => {
			if (settled) return;
			settled = true;
			const reply = event.data as CsvWorkerReply<T>;
			if (reply.refusal !== undefined) rejectPromise(csvRefusal(reply.refusal));
			// re-raised AS the value: the request's one catch logs it, the wire answers the registered body
			else if (reply.error !== undefined) rejectPromise(reply.error);
			else resolvePromise(pick(reply));
		};
		worker.onerror = (event: ErrorEvent) => {
			if (settled) return;
			settled = true;
			rejectPromise(new Error(String(event.message ?? 'csv worker failed')));
		};
		worker.postMessage({ ...message, limits: importCeilingLimits() });
	}).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
		if (abortHandler !== undefined) signal?.removeEventListener('abort', abortHandler);
		worker.terminate();
	});
}

/** The worker's operator refusal, re-raised typed on this thread. */
function csvRefusal(sentence: string): DedaloError {
	return new DedaloError('request.invalid', { message: sentence, publicMessage: sentence });
}

/**
 * Parse CSV text OFF the serving event loop — the full result (import_files needs
 * the rows), or only the first `keepRows` of them (validate_import's sample: the
 * whole file is still read and judged in the worker, only the prefix crosses).
 */
function parseCsvOffLoop(
	text: string,
	label: string,
	keepRows?: number,
	signal?: AbortSignal,
): Promise<CsvParseResult> {
	return runCsvWorker<CsvParseResult>(
		{ text, label, keepRows },
		(reply) => reply.result ?? { rows: [], unterminatedEnclosureRow: null },
		signal,
	);
}

/**
 * Compute the get_csv_files summary OFF the serving event loop (audit S3-42): the
 * worker does the full parse AND the per-row malformed-JSON scan and returns only
 * the bounded summary — the full row set never crosses the thread boundary.
 */
function analyzeCsvOffLoop(
	text: string,
	label: string,
	sampleRoom: number,
	signal?: AbortSignal,
): Promise<CsvAnalysis | null> {
	return runCsvWorker<CsvAnalysis | null>(
		{ text, analyze: true, label, sampleRoom },
		(reply) => reply.analysis ?? null,
		signal,
	);
}

/** The per-user CSV import dir (PHP DEDALO_TOOL_IMPORT_DEDALO_CSV_FOLDER_PATH/<user>). */
function importDir(userId: number): string {
	const configured = config.media.rootPath;
	if (configured === null || configured === '') throw mediaRootMissing();
	// This door mkdirs and WRITES inside the media tree without going through
	// path.ts, so it asks the test-media guard itself (inert outside the seam).
	const root = assertTestMediaRoot(configured, 'tool_import_dedalo_csv.importDir');
	const dir = resolve(root, 'import/files', String(userId));
	const base = resolve(root, 'import/files');
	if (dir !== base && !dir.startsWith(base + sep)) {
		throw new DedaloError('internal.invariant', {
			message: 'import dir escapes the import root',
		});
	}
	assertMediaMounted(dir); // the folder may already stand on an unmounted volume's mount point
	ensureMediaDir(dir, { mode: 0o775 });
	return dir;
}

/** Confine a user-supplied file name inside the import dir (no traversal). */
function safeImportFile(dir: string, fileName: string, mustExist = false): string {
	// SEC7-149: single-segment non-dot .csv basename only (rejects traversal, dotfiles, 'deleted', target===dir).
	if (
		fileName === '' ||
		fileName === '.' ||
		fileName === '..' ||
		fileName.startsWith('.') ||
		fileName.toLowerCase() === 'deleted' ||
		/[/\\\0]/.test(fileName) ||
		!fileName.toLowerCase().endsWith('.csv')
	) {
		throw invalidRequest('invalid file name');
	}
	const target = resolve(dir, fileName);
	if (target === dir || !target.startsWith(dir + sep)) throw invalidRequest('invalid file name');
	if (mustExist || existsSync(target)) {
		const real = resolveInside(dir, fileName, { realpath: true });
		if (real === null || real === dir) throw invalidRequest('invalid file name');
		return real;
	}
	return target;
}

/**
 * Every mapped column whose target is NOT a component of `sectionTipo`, as one
 * sentence each (RCD-50; PHP verify_csv_map). The superuser holds level 3 on
 * every tipo, so the write door would let such a column land as an invisible
 * foreign key in section records: membership is the import door's own check,
 * reported by validate_import and refusing the file in import_files.
 */
async function foreignColumnErrors(
	columns: readonly (CsvColumn | null)[],
	sectionTipo: string,
	principal: Principal,
	/** The foreign tipos already resolved ({@link foreignColumnTipos}); absent: resolved here. */
	known?: ReadonlySet<string>,
): Promise<string[]> {
	const mapped = plannedColumnsOf(columns);
	let foreign = known;
	if (foreign === undefined) {
		foreign = await foreignColumnTipos(columns, sectionTipo, principal);
	}
	return mapped
		.filter((column) => foreign.has(column.tipo))
		.map(
			(column) =>
				`Column '${cutText(column.columnName)}' maps to '${column.tipo}', which is not a component of section '${sectionTipo}'`,
		);
}

/** The mapped value columns (the section_id key excluded). */
function plannedColumnsOf(columns: readonly (CsvColumn | null)[]): CsvColumn[] {
	return columns.filter(
		(column): column is CsvColumn => column !== null && column.model !== 'component_section_id',
	);
}

/** The mapped column tipos that are NOT components of `sectionTipo` (for this principal). */
async function foreignColumnTipos(
	columns: readonly (CsvColumn | null)[],
	sectionTipo: string,
	principal: Principal,
): Promise<Set<string>> {
	const tipos = plannedColumnsOf(columns).map((column) => column.tipo);
	return new Set(await foreignComponentTipos(tipos, sectionTipo, principal));
}

/**
 * import_files' file refusals, BEFORE the dd800 record exists (a refusal
 * leaves no trace): a refused APPEND (never downgraded to replace), no mapped
 * column, a column outside the target section.
 */
async function assertImportableColumns(
	columns: readonly (CsvColumn | null)[],
	refusals: readonly string[],
	sectionTipo: string,
	principal: Principal,
): Promise<void> {
	if (refusals.length > 0) throw invalidRequest(refusals.join('; '));
	if (!columns.some((column) => column !== null && column.model !== 'component_section_id')) {
		throw invalidRequest('No column is mapped for import');
	}
	const foreign = await foreignColumnErrors(columns, sectionTipo, principal);
	if (foreign.length > 0) throw invalidRequest(`${foreign.join('; ')} — nothing was written`);
}

/**
 * Every slot / main a file's FRAMES name must be a component of `sectionTipo`
 * (RCX-235 — RCD-50's membership law, past the column tipo): a legacy envelope
 * or a slot column carried over from another section's export would otherwise
 * store frames under a foreign slot key, paired to a main this section does not
 * have. Refused whole, before the dd800 mint (a refusal leaves no trace).
 * `frameTipos` is the WHOLE file's slots + (main, slot) pairs (csvPlanFrameTipos, the
 * validation pass) — each main judged against its slot by the save door's own predicate.
 */
async function assertFrameMembers(
	frameTipos: FrameNames,
	sectionTipo: string,
	principal: Principal,
): Promise<void> {
	const sentences = await foreignFrameErrors(frameTipos, sectionTipo, principal);
	if (sentences.length === 0) return;
	throw invalidRequest(`${sentences.join('; ')} — nothing was written`);
}

/**
 * The frame-membership sentences of `plan` — the ONE wording import_files refuses
 * with and validate_import reports (review fold 3120a5c189 #7: the preflight passed a
 * file the import then refused).
 */
async function foreignFrameErrors(
	frameTipos: FrameNames,
	sectionTipo: string,
	principal: Principal,
): Promise<string[]> {
	const foreign = await foreignComponentTipos(frameTipos.slots, sectionTipo, principal);
	// each main against the slot it pairs with, by the save door's own predicate (D3)
	for (const [main, slots] of frameTipos.mainSlots) {
		if (foreign.includes(main)) continue;
		for (const slot of slots) {
			if (await isFrameMainOfSlot(main, slot, sectionTipo)) continue;
			foreign.push(main);
			break;
		}
	}
	// the names are the file's: one cell may hold a million frames, each naming its own
	const sentences = new CappedLines();
	for (const tipo of foreign) {
		sentences.addBuilt(
			() =>
				`A dataframe frame names '${cutText(tipo)}', which is not a component of section '${sectionTipo}'`,
		);
	}
	return reportedLines([['foreign frame names', sentences]]);
}

/**
 * The audit tipos every section stamps (created/modified by/date). The engine
 * owns them — an import may REPLACE them (PHP parity: a re-import of an export
 * restores its stamps) but never APPEND to them: a record has one creation
 * date. Refused BY TIPO, because their models (date, select) say nothing about it.
 */
const AUDIT_TIPO_SET: ReadonlySet<string> = new Set(Object.values(AUDIT_TIPOS));

/**
 * Why an APPEND-mode column on (tipo, model) is refused, or null when it is
 * allowed. `model` MUST be the server-resolved model (getModelByTipo), never
 * the client's echo; `dataTipo` the tipo whose slot holds the data
 * (resolveDataTipo — the alias target for a component_alias). Refused: the section_id record key, the audit tipos, and
 * every model whose registry `importAppend` policy is `{refuse}` (media,
 * single-choice/opaque, derived). A model with no policy at all (not a
 * registered component) is refused with a fixed sentence and its report issue
 * (the registry's own text is logged, P2-23) — loud, never a silent replace.
 */
function appendRefusal(tipo: string, model: string, dataTipo: string = tipo): AppendRefusal | null {
	if (tipo === 'section_id' || model === 'component_section_id' || model === 'section_id') {
		return { reason: 'the section_id column is the record key; it cannot be appended to' };
	}
	// BOTH tipos: a component_alias of an audit tipo stores into the audit
	// tipo's slot (resolveDataTipo), so it is that audit field.
	const audit = [tipo, dataTipo].find((candidate) => AUDIT_TIPO_SET.has(candidate));
	if (audit !== undefined) {
		return {
			reason: `'${audit}' is a record audit field (created/modified by/date); it cannot be appended to`,
		};
	}
	const policy = registryAppendPolicy(model);
	if (typeof policy !== 'object') return null;
	return 'reason' in policy ? policy : { reason: policy.refuse };
}

/**
 * Why an append is refused: a fixed sentence, plus — when the refusal is an
 * engine fault (the registry has no policy for the model) — its REPORT ISSUE
 * (P2-23: the registry's own text goes to the log, never the report).
 */
interface AppendRefusal {
	readonly reason: string;
	readonly error?: ReportIssue;
}

/** The model's registry append policy, or — none registered, an engine fault, logged — its refusal. */
function registryAppendPolicy(model: string): ImportAppendPolicy | AppendRefusal {
	try {
		return getImportAppendPolicy(model);
	} catch (error) {
		return {
			reason: `'${model}' has no import append policy in the component registry`,
			error: reportIssue(error, { subsystem: TOOL_NAME, subject: model }),
		};
	}
}

/** A mapped column's refusal (a DERIVED model in any mode, or a refused append), or null. */
interface ColumnRefusal extends AppendRefusal {
	readonly derived: boolean;
}

/** A mapped column's mode verdict; a refusal's engine fault rides as its report issue. */
function columnModeReport(
	column: Omit<ColumnModeReport, 'refused' | 'error'>,
	refusal: ColumnRefusal | null,
): ColumnModeReport {
	const report: ColumnModeReport = { ...column, refused: refusal?.reason ?? null };
	if (refusal?.error !== undefined) report.error = refusal.error;
	return report;
}

/** The refusal line of one column, e.g. `Column 3 ('Title' → test52, component_x): append refused — …`. */
function columnRefusalLine(report: ColumnModeReport, refusal: ColumnRefusal): string {
	const what = refusal.derived ? 'refused' : 'append refused';
	return `Column ${report.index} ('${report.column}' → ${report.tipo}, ${report.model}): ${what} — ${refusal.reason}`;
}

/** The refusal of a column mapped to `mapTo` (server-resolved `model`, data tipo `dataTipo`), or null. */
function columnRefusal(
	mapTo: string,
	model: string,
	mode: ImportMode,
	dataTipo: string,
): ColumnRefusal | null {
	if (isDerivedModel(model)) return { reason: derivedRefusal(model), derived: true };
	if (mode !== 'append') return null;
	const append = appendRefusal(mapTo, model, dataTipo);
	return append === null ? null : { ...append, derived: false };
}

/**
 * Why a column on a DERIVED model is refused (any mode): the model's own
 * `importAppend` refusal, which names what to import instead.
 */
function derivedRefusal(model: string): string {
	const policy = getImportAppendPolicy(model);
	return typeof policy === 'object'
		? policy.refuse
		: `'${model}' is derived (computed, nothing stored) — it cannot be imported`;
}

/**
 * The model the import door judges a column on `tipo` by: getModelByTipo,
 * which hops a component_alias to its TARGET's model (resolveMappedColumns
 * reads exactly this). `listedModel` (the subtree node's own model) is the
 * fallback only when the resolver knows no model.
 */
async function doorModel(tipo: string, listedModel: string): Promise<string> {
	return (await getModelByTipo(tipo)) ?? listedModel;
}

/**
 * The component-list `import_append` field: the model's append policy
 * ('items' | 'geo_layer' | 'text_paragraphs'), or null when append is refused
 * for this component (the same verdict appendRefusal gives the import door,
 * so the mapper never offers a mode the server would refuse).
 */
async function wireAppendPolicy(
	tipo: string,
	listedModel: string,
): Promise<ImportAppendPolicy | null> {
	// An alias is listed under its own model; the door judges the TARGET's
	// model and data tipo (resolveMappedColumns), so the offer must too.
	const dataTipo = await resolveDataTipo(tipo);
	const model = await doorModel(tipo, listedModel);
	if (appendRefusal(tipo, model, dataTipo) !== null) return null;
	return getImportAppendPolicy(model);
}

/**
 * get_section_components_list: the section's components as
 * {label,value,model,import_append} for the CSV column-mapper dropdown, PLUS a
 * top-level `label` (the section term). `import_append` is the model's append
 * policy, or null when an append-mode column on it would be refused.
 *
 * DERIVED models (registry isDerivedModel: component_inverse, _relation_children,
 * _relation_index, _external — and an alias whose TARGET is one) are NOT
 * offered: the door refuses a column on them in EVERY mode (resolveMappedColumns
 * derivedRefusal), and the mapper never offers a column the door refuses
 * (user decision 2026-10-07). Membership (importSectionComponents) still holds
 * them, so a hand-crafted map onto one gets the precise derived refusal, not
 * "not a component of section".
 */
async function getSectionComponentsList(ctx: ToolActionContext): Promise<ToolResponse> {
	const sectionTipo = String(ctx.options.section_tipo ?? '');
	if (sectionTipo === '') throw invalidRequest('Missing section_tipo');
	const members = await importSectionComponents(sectionTipo, ctx.principal);
	const derived = await Promise.all(
		members.map(async (t) => isDerivedModel(await doorModel(t.tipo, t.model))),
	);
	const tipos = members.filter((_, index) => !derived[index]);
	const components = await Promise.all(
		tipos.map(async (t) => ({
			label: await termByTipo(t.tipo, currentApplicationLang()),
			value: t.tipo,
			model: t.model,
			import_append: await wireAppendPolicy(t.tipo, t.model),
		})),
	);
	const label = await termByTipo(sectionTipo, currentApplicationLang());
	return ok({ components, label }, { requestId: toolRequestId(ctx) });
}

/**
 * The SHAPE of a mappable header cell: a tipo (PHP safe_tipo, `[a-z]+[0-9]+`),
 * optionally followed by the documented `_<suffix>` parts — the date order
 * (`test145_dmy`) or the relation target (`test80_test3`).
 */
const MAPPABLE_HEADER = /^[a-z]+[0-9]+(?:_[A-Za-z0-9]+)*$/;

/**
 * May this header cell be LOOKED UP in the ontology (RCY-018 follow-up)? Every
 * lookup of an unknown tipo is a cached miss in the resolver's node cache
 * (10 000 entries): a header of thousands of distinct made-up cells flushed it
 * and pinned their keys. A cell that is not tipo-shaped, or longer than any tipo
 * plus suffix, names no component — it is unmapped without a lookup (also when
 * its text before the first `_` is a tipo: `test52_my notes` names no column).
 */
export function isMappableHeaderCell(header: string): boolean {
	return header.length <= HEADER_CELL_MAX_CHARS && MAPPABLE_HEADER.test(header);
}

/** One column of the CSV header → its component map ({tipo,label,model}) or null. */
async function resolveColumnMap(
	header: string,
): Promise<{ tipo: string; label: string; model: string } | null> {
	if (header === 'section_id')
		return { tipo: 'section_id', label: 'Section ID', model: 'section_id' };
	if (!isMappableHeaderCell(header)) return null;
	// The lookup uses the BASE tipo (strip a date/relation suffix), but the returned
	// `tipo` keeps the full header so import matches the CSV column exactly (PHP parity).
	const base = header.includes('_') ? header.slice(0, header.indexOf('_')) : header;
	const model = await getModelByTipo(base);
	if (model === null) return null;
	const label = await termByTipo(base, currentApplicationLang());
	return { tipo: header, label, model };
}

/** How many header lookups run at once (each is an ontology read; the pool is shared). */
const COLUMN_MAP_CONCURRENCY = 8;

/**
 * The column map of a header (RCY-053): the width law first (a header wider
 * than DEDALO_TABLE_MAX_COLUMNS is refused before any lookup), the work charged
 * to the request budget (one unit per DISTINCT cell — a repeated cell is looked
 * up once), and the lookups run a few at a time, never one promise per cell at
 * once on the shared pool.
 */
async function resolveHeaderColumnMaps(
	header: readonly string[],
	fileName: string,
): Promise<({ tipo: string; label: string; model: string } | null)[]> {
	assertCsvHeaderWidth(header, fileName);
	const distinct = [...new Set(header)];
	chargeRequestBudget(distinct.length, 'tool_import_dedalo_csv.column_map');
	const resolved = new Map<string, { tipo: string; label: string; model: string } | null>();
	for (let from = 0; from < distinct.length; from += COLUMN_MAP_CONCURRENCY) {
		const slice = distinct.slice(from, from + COLUMN_MAP_CONCURRENCY);
		const maps = await Promise.all(slice.map((cell) => resolveColumnMap(cell)));
		for (const [index, cell] of slice.entries()) resolved.set(cell, maps[index] ?? null);
	}
	return header.map((cell) => resolved.get(cell) ?? null);
}

/** The characters an analysis took of the answer's sample room (its larger sample). */
function sampledChars(analysis: CsvAnalysis): number {
	const chars = (rows: string[][]): number => rows.reduce((sum, row) => sum + rowChars(row), 0);
	return Math.max(chars(analysis.sample_data), chars(analysis.sample_data_errors));
}

/**
 * get_csv_files: list the user's CSVs, each with the column analysis the client
 * renders (PHP get_csv_files): name/dir, n_records/n_columns, file_info (header),
 * ar_columns_map (per-column {tipo,label,model}), sample_data (first DATA rows, no header) and
 * sample_data_errors (rows with malformed JSON cells). The parse + per-row scan
 * runs off the serving event loop (audit S3-42) and returns only the bounded
 * summary; only the ontology column-map lookup (header-sized) stays on-thread.
 */
async function getCsvFiles(ctx: ToolActionContext): Promise<ToolResponse> {
	const dir = importDir(ctx.userId);
	const filesInfo: Record<string, unknown>[] = [];
	const errors: string[] = [];
	// A conversion is NOT a read error (see the report contract in
	// import_csv_execute.ts): it travels in its own channel at every door.
	const notices: string[] = [];
	const allCsvNames = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.csv'));
	if (allCsvNames.length > MAX_CSV_IMPORT_FILES) {
		notices.push(
			`Showing the first ${MAX_CSV_IMPORT_FILES} of ${allCsvNames.length} CSV files (limit ${MAX_CSV_IMPORT_FILES}). Delete processed files to list the rest.`,
		);
	}
	const signal = ctx.clientSignal ?? ctx.signal;
	const turn: SlotRequest = { userId: ctx.userId, signal, patience: interactivePatience() };
	const names = allCsvNames.slice(0, MAX_CSV_IMPORT_FILES);
	// ONE SAMPLE_MAX_CHARS for the whole answer (RDA-609): each file may use an even part
	// of what is left, so what a small file does not need goes to the files after it.
	let sampleLeft = SAMPLE_MAX_CHARS;
	for (const [index, name] of names.entries()) {
		if (signal?.aborted) break;
		const sampleRoom = Math.floor(sampleLeft / (names.length - index));
		try {
			// DATA-09: decode DELIBERATELY (convert or refuse), never `Bun.file().text()`
			// — that is a fatal:false UTF-8 decode, and every byte it cannot read becomes
			// an irreversible U+FFFD in the preview the operator maps their columns from.
			// T1-S18: bounded in BYTES before a byte is buffered — the same ceiling as
			// validate_import / import_files, so what previews here will import.
			const { decoded, analysis } = await csvSlots.run(turn, async () => {
				const read = await readIngestTextFile(resolve(dir, name), name, CSV_INGEST_MAX_BYTES);
				return {
					decoded: read,
					analysis: await analyzeCsvOffLoop(read.text, name, sampleRoom, signal),
				};
			});
			if (decoded.notice !== null) notices.push(decoded.notice);
			if (analysis === null) {
				errors.push(`error reading file: ${name}`);
				// SEC7-151: return media-root-relative dir, never absolute MEDIA_PATH.
				filesInfo.push({
					dir: `import/files/${ctx.userId}`,
					name,
					read_error: `error reading file: ${name}`,
				});
				continue;
			}
			sampleLeft -= sampledChars(analysis);
			const arColumnsMap = await resolveHeaderColumnMaps(analysis.header, name);
			filesInfo.push({
				dir: `import/files/${ctx.userId}`,
				name,
				n_records: analysis.n_records,
				n_columns: analysis.n_columns,
				file_info: analysis.header,
				ar_columns_map: arColumnsMap,
				sample_data: analysis.sample_data,
				sample_data_errors: analysis.sample_data_errors,
			});
		} catch (error) {
			// The read refusals (readIngestTextFile) are DedaloErrors carrying a vetted
			// public sentence (oversized, not text, damaged); anything else is a raw
			// filesystem message — LOGGED (it embeds absolute paths, SEC-17), never on
			// the wire: the operator reads a deliberate sentence.
			let sentence: string;
			if (error instanceof DedaloError && error.code === 'rate.limited') {
				// No turn in time, or a parse past its limit: THIS file is not analysed, and the
				// rest of the listing stands (RDA-145).
				sentence = 'the server is busy reading other CSV files; open the tool again to read it';
				emit({
					severity: 'warn',
					subsystem: 'tool_import_dedalo_csv',
					event: 'csv_not_analysed',
					fields: { file: name },
					error,
				});
			} else if (error instanceof DedaloError && error.publicMessage !== undefined) {
				sentence = error.publicMessage;
			} else {
				console.warn(
					'[tool_import_dedalo_csv] get_csv_files: staged file could not be read:',
					name,
					(error as Error).message,
				);
				sentence = 'the file could not be read (the server log names the cause)';
			}
			errors.push(`Error on read file ${name}: ${sentence}`);
			// C51 (owner 2026-11-13): the file the panel cannot read is STILL LISTED, so
			// the operator can delete it from the panel — before, it was only in
			// `errors` and had no card, so no delete button: the staged file could not
			// be removed from the UI at all. The entry carries no column analysis;
			// `read_error` is the sentence and the client renders a delete-only card.
			// WC-2026-11-13-csv-staged-file-read-error-card.
			filesInfo.push({ dir: `import/files/${ctx.userId}`, name, read_error: sentence });
		}
	}
	// `errors` is the per-file read problem list — payload, not a failed request
	// (one unreadable CSV must not hide the files that DID parse). `notices` is
	// the same shape for what we DID to a file we could read. A file in `errors`
	// is ALSO in `files`, as a `read_error` entry (C51).
	return ok({ files: filesInfo, errors, notices }, { requestId: toolRequestId(ctx) });
}

async function deleteCsvFile(ctx: ToolActionContext): Promise<ToolResponse> {
	const fileName = String(ctx.options.file_name ?? '');
	if (fileName === '') throw invalidRequest('Missing file_name');
	const dir = importDir(ctx.userId);
	const target = safeImportFile(dir, fileName, true);
	if (!existsSync(target) || !statSync(target).isFile()) {
		throw new DedaloError('tool.target_not_found', {
			coordinates: { tool: 'tool_import_dedalo_csv', file: fileName },
			message: 'This path does not correspond to a file. Ignored delete_csv_file',
		});
	}
	const deletedDir = resolve(dir, 'deleted');
	ensureMediaDir(deletedDir, { mode: 0o775 });
	const dest = resolveInside(deletedDir, `${Date.now()}_${fileName}`);
	if (dest === null || dest === deletedDir) throw invalidRequest('invalid file name');
	renameSync(target, dest);
	return ok({ deleted: fileName }, { requestId: toolRequestId(ctx) });
}

/**
 * T1-S18: refuse a staged CSV over the ingest ceiling BEFORE it enters the import
 * dir — early feedback in the upload panel. NOT the guard: files can reach the
 * import dir other ways, so the read door (readIngestTextFile) enforces the same
 * bound. The refused file stays staged (the staging sweep collects it).
 */
function assertStagedCsvSize(staged: string, fileName: string): void {
	const size = statSync(staged).size;
	if (size <= CSV_INGEST_MAX_BYTES) return;
	const sentence = oversizedIngestSentence(fileName, size, CSV_INGEST_MAX_BYTES);
	throw new DedaloError('media.too_large', { message: sentence, publicMessage: sentence });
}

/** The longest file name (UTF-8 bytes) staged: the disk holds 255, and a deleted file gains a prefix. */
const IMPORT_FILE_NAME_MAX_BYTES = 200;

/**
 * The name an upload takes in the import folder: the user's own (`name`, what the upload
 * endpoint answers), so two names that differ only in their letters stay two files. The staged
 * `tmp_name` is ASCII only: `Αθήνα-x.csv` and `Πάτρα-x.csv` were both `_____-x.csv`, and the
 * second replaced the first (RDA-1094). NFC: the same name typed on another system is the same file.
 */
function importFileName(name: unknown, tmpName: string): string {
	const chosen = typeof name === 'string' && name !== '' ? name.normalize('NFC') : tmpName;
	if (Buffer.byteLength(chosen, 'utf8') > IMPORT_FILE_NAME_MAX_BYTES) {
		throw invalidRequest('The file name is too long. Shorten it and upload the file again.');
	}
	return chosen;
}

/** Refuse a NEW file past the folder's limit; one that replaces a staged file adds none (RDA-1397). */
function assertRoomForCsv(dir: string, target: string): void {
	if (existsSync(target)) return;
	const staged = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.csv')).length;
	if (staged < MAX_CSV_IMPORT_FILES) return;
	throw new DedaloError('request.invalid', {
		message: `tool_import_dedalo_csv: import dir reached max ${MAX_CSV_IMPORT_FILES} CSV files`,
		publicMessage: `Too many CSV files in your import folder (max ${MAX_CSV_IMPORT_FILES}). Delete processed files first.`,
	});
}

async function processUploadedFile(ctx: ToolActionContext): Promise<ToolResponse> {
	const fileData = (ctx.options.file_data ?? {}) as {
		key_dir?: string;
		tmp_name?: string;
		name?: unknown;
	};
	const rawKeyDir = String(fileData.key_dir ?? '');
	const rawTmpName = String(fileData.tmp_name ?? '');
	if (rawTmpName === '') throw invalidRequest('Missing staged file (tmp_name)');
	// SEC (parity with PHP sanitize_key_dir): the staged source is REBUILT
	// server-side from the staging root + the CURRENT user id + sanitized
	// segments — never a client-supplied path. Without this, key_dir='../<uid>'
	// stays inside the shared staging root (so the root-confinement check below
	// passes) and lets one user claim another's staged upload. key_dir is
	// optional: empty means "no sub-dir", any non-empty value must sanitize.
	const keyDir = rawKeyDir === '' ? '' : sanitizeSegment(rawKeyDir);
	const tmpName = sanitizeSegment(rawTmpName);
	const fileName = importFileName(fileData.name, tmpName);
	const configuredRoot = config.media.rootPath;
	if (configuredRoot === null) throw mediaRootMissing();
	const root = assertTestMediaRoot(configuredRoot, 'tool_import_dedalo_csv.stagedFile');
	const staged = resolve(root, config.media.upload.tmpSubdir, String(ctx.userId), keyDir, tmpName);
	const stagingBase = resolve(root, config.media.upload.tmpSubdir);
	if (!staged.startsWith(stagingBase + sep)) {
		throw new DedaloError('internal.invariant', {
			message: 'staged path escapes the upload root',
		});
	}
	if (!existsSync(staged)) {
		throw new DedaloError('tool.target_not_found', {
			coordinates: { tool: 'tool_import_dedalo_csv' },
			message: 'staged file not found',
		});
	}
	assertStagedCsvSize(staged, fileName);
	const dir = importDir(ctx.userId);
	const target = safeImportFile(dir, fileName);
	assertRoomForCsv(dir, target);
	renameSync(staged, target);
	return ok({ file_name: fileName }, { requestId: toolRequestId(ctx) });
}

/**
 * One entry of the client's `ar_columns_map` — INDEX-ALIGNED with the CSV header
 * (the mapper builds one per header cell). `tipo` is the header cell it was built
 * for; `map_to` is the component the user chose as the target (usually the same,
 * but the mapper lets them re-point a column); `checked` is the per-column import
 * switch; `decimal` is the number column's separator choice; `import_mode` is
 * the column's write mode ('replace' | 'append', absent = 'replace').
 */
interface CsvColumnMapEntry {
	tipo?: unknown;
	model?: unknown;
	checked?: unknown;
	map_to?: unknown;
	decimal?: unknown;
	import_mode?: unknown;
}

/**
 * One column's mode verdict, reported by validate_import (`columns[]`) so the
 * operator sees, per column, what the run will do — and which append the
 * server refuses — before anything is written.
 */
interface ColumnModeReport {
	index: number;
	column: string;
	tipo: string;
	model: string;
	mode: ImportMode;
	/** Why the append is refused (the whole file is refused with it), or null. */
	refused: string | null;
	/** The engine fault behind `refused`, when it is one (a report issue — never its text). */
	error?: ReportIssue;
}

/** The resolved column plan + the per-column mode verdicts. */
interface ResolvedColumns {
	columns: (CsvColumn | null)[];
	modes: ColumnModeReport[];
	/** One sentence per refused append column; non-empty = the file is refused. */
	refusals: string[];
}

/**
 * Parse `import_mode` STRICTLY: absent (undefined/null) is 'replace'; anything
 * but 'replace' | 'append' refuses the WHOLE file — an unknown mode must never
 * be guessed (a typo of 'append' silently replacing would destroy data).
 */
function parseImportMode(entry: CsvColumnMapEntry, index: number, headerCell: string): ImportMode {
	const raw = entry.import_mode;
	if (raw === undefined || raw === null) return 'replace';
	if (raw === 'replace' || raw === 'append') return raw;
	throw invalidRequest(
		`Column ${index} ('${headerCell}'): unknown import_mode ${JSON.stringify(raw)} (expected 'replace' or 'append')`,
	);
}

/** One file of the client's import batch (options.files[]). */
interface CsvImportFile {
	file?: unknown;
	section_tipo?: unknown;
	ar_columns_map?: unknown;
	bulk_process_label?: unknown;
}

/** One file of a batch, and how many times the request listed it. */
interface DistinctImportFile {
	entry: CsvImportFile;
	listed: number;
}

/**
 * The batch, ONE ENTRY PER FILE NAME, in first-seen order (RCY-018 follow-up).
 * N copies of one {file, section_tipo} are ONE distinct target to the
 * 'section_list' gate, so they used to cost N full reads and parses — or N
 * imports of the same rows. A repeated file is read once, with its FIRST entry
 * (section, column map); the report says so (repeatedFileNotice).
 */
function distinctImportFiles(files: readonly CsvImportFile[]): DistinctImportFile[] {
	const byName = new Map<string, DistinctImportFile>();
	for (const entry of files) {
		const name = String(entry?.file ?? '');
		const seen = byName.get(name);
		if (seen === undefined) byName.set(name, { entry, listed: 1 });
		else seen.listed += 1;
	}
	return [...byName.values()];
}

/** The report's notice for a file the request listed more than once (none for a single listing). */
function repeatedFileNotice(file: DistinctImportFile, done: 'validated' | 'imported'): string[] {
	if (file.listed < 2) return [];
	return [
		`${String(file.entry?.file ?? '')}: listed ${file.listed} times in this request — ${done} once, with its first entry's section and column map`,
	];
}

/** Was this map entry built for the column? By the header cell itself, or by its shown form. */
function namesColumn(entry: CsvColumnMapEntry, headerCell: string, shown: string): boolean {
	const named = String(entry.tipo ?? '');
	return named === headerCell || named === shown;
}

/** The section targets of an import batch — the 'section_list' gate reads these. */
function batchSectionTipos(options: Record<string, unknown>): unknown[] {
	const files = Array.isArray(options.files) ? (options.files as CsvImportFile[]) : [];
	return files.map((file) => file?.section_tipo);
}

/**
 * Resolve the user's column map against the CSV header into the plan's column
 * array. A null entry means "skip this column". The filters, in PHP's order:
 *   - the section_id column is the record KEY, never written as a component;
 *   - unchecked / unmapped columns were deselected in the UI;
 *   - a map entry whose `tipo` no longer equals the header cell at its index was
 *     built for a DIFFERENT csv layout — skip rather than write to the wrong
 *     component (this is why the map is matched positionally AND by name).
 *
 * import_mode (per column): parsed strictly on every entry (an unknown value
 * THROWS — the whole file is refused, before the caller creates its dd800
 * bulk-process record). An APPEND column is checked against the SERVER-resolved
 * model (appendRefusal); a column on a DERIVED model (isDerivedModel) is
 * refused in ANY mode; a refused column lands in `refusals`, and both callers
 * refuse the file on a non-empty list — import_files before any write,
 * validate_import in its report.
 */
async function resolveMappedColumns(
	header: readonly string[],
	columnsMap: readonly (CsvColumnMapEntry | null)[],
	errors: string[],
): Promise<ResolvedColumns> {
	const columns: (CsvColumn | null)[] = [];
	const modes: ColumnModeReport[] = [];
	const refusals: string[] = [];
	const shown = shownHeader(header);
	for (let i = 0; i < header.length; i++) {
		const entry = columnsMap[i] ?? null;
		// the name as the client was shown it: what the map carries, and all a report quotes
		const headerCell = shown[i] ?? '';
		const rawCell = header[i] ?? '';
		if (entry === null || typeof entry !== 'object') {
			columns.push(null);
			continue;
		}
		const mode = parseImportMode(entry, i, headerCell);
		// The record key: the planner reads it to match/create, never saves it.
		// It is an imported column like any other: it ALWAYS has its columns[]
		// entry (replace — the planner's key — or a refused append).
		if (entry.model === 'section_id' || entry.model === 'component_section_id') {
			const reason =
				mode === 'append'
					? (appendRefusal('section_id', 'component_section_id')?.reason ?? null)
					: null;
			if (reason !== null) {
				refusals.push(`Column ${i} ('${headerCell}'): append refused — ${reason}`);
			}
			modes.push({
				index: i,
				column: headerCell,
				tipo: 'section_id',
				model: 'component_section_id',
				mode,
				refused: reason,
			});
			columns.push({
				tipo: 'section_id',
				model: 'component_section_id',
				columnName: headerCell,
				lang: 'lg-nolan',
			});
			continue;
		}
		const mapTo = typeof entry.map_to === 'string' ? entry.map_to : '';
		if (entry.checked !== true || mapTo === '') {
			columns.push(null);
			continue;
		}
		if (!namesColumn(entry, rawCell, headerCell)) {
			errors.push(
				`Ignored column ${i} ('${headerCell}'): the column map was built for '${cutText(String(entry.tipo ?? ''))}'`,
			);
			columns.push(null);
			continue;
		}
		const model = await getModelByTipo(mapTo);
		if (model === null) {
			errors.push(
				`Ignored column ${i} ('${headerCell}'): unknown target component '${cutText(mapTo)}'`,
			);
			columns.push(null);
			continue;
		}
		// columnName keeps the FULL header cell: the conform facets read its suffix
		// (tipo_dmy → the date order; tipo_<section_tipo> → the relation target).
		// tipo is the TARGET (map_to), which may differ from the header.
		// The append gate reads the SERVER-resolved model (above), never entry.model.
		// The data tipo (the alias TARGET for a component_alias): the audit
		// refusal must see through an alias, and the executor keys every
		// stored-data read, id allocation and frame pairing by it.
		const dataTipo = await resolveDataTipo(mapTo);
		// A DERIVED component (registry isDerivedModel) owns no stored value: a
		// column on it is refused in EVERY mode — a replace would write leftover
		// bytes no read serves (or, for component_relation_children, re-parent
		// records from a cell). Its append policy's reason says what to import
		// instead (user decision 2026-09-27: refuse, import the child's parent).
		const refusal = columnRefusal(mapTo, model, mode, dataTipo);
		const report = columnModeReport(
			{ index: i, column: headerCell, tipo: mapTo, model, mode },
			refusal,
		);
		if (refusal !== null) refusals.push(columnRefusalLine(report, refusal));
		modes.push(report);
		const translatable = await getTranslatableByTipo(mapTo);
		columns.push({
			tipo: mapTo,
			model,
			...(dataTipo !== mapTo ? { dataTipo } : {}),
			columnName: rawCell,
			// THE REQUEST's data language (audit DATA-01), never the static
			// DEDALO_DATA_LANG: the write is lang-sliced, so the install default
			// REPLACED the operator's actual working language and an empty cell
			// CLEARED it. currentDataLang() is the SUBMITTER's inside the background
			// job this import runs in: the job manager pins the submit-time langs
			// around the worker (media/jobs.ts JobRunScope).
			lang: translatable ? currentDataLang() : 'lg-nolan',
			decimal: typeof entry.decimal === 'string' ? entry.decimal : undefined,
			mode,
		});
	}
	return { columns, modes, refusals };
}

/**
 * The dd800 record that owns this import run. Every save the run makes is
 * attributed to its id (its undo pair + visible TM row), so the whole import
 * can be reverted as ONE operation. Created BEFORE any data row is touched — a
 * failure here fails the file rather than importing unattributably — and ATOMIC:
 * the row, its file and its label are ONE transaction, so a refused label
 * leaves no orphan dd800 in the operator's Processes list (the twin of
 * import_execute's mint).
 */
async function createBulkProcessRecord(
	fileName: string,
	label: string,
	userId: number,
): Promise<number> {
	return await withTransaction(async () => {
		const bulkProcessId = await createSectionRecord(BULK_PROCESS_TIPOS.section, userId);
		for (const [tipo, value] of [
			[BULK_PROCESS_TIPOS.file, fileName],
			[BULK_PROCESS_TIPOS.label, label],
		] as const) {
			const outcome = await saveComponentData({
				componentTipo: tipo,
				sectionTipo: BULK_PROCESS_TIPOS.section,
				sectionId: bulkProcessId,
				lang: 'lg-nolan',
				changedData: [{ action: 'set_data', id: null, value: [{ value }] }],
				userId,
			});
			if (outcome.ok === false) {
				throw new DedaloError('record.save_failed', {
					message: `the dd800 run record was refused: ${outcome.message}`,
					coordinates: { section_tipo: BULK_PROCESS_TIPOS.section, tipo },
				});
			}
		}
		return bulkProcessId;
	});
}

/**
 * Read + parse one staged CSV, or throw with a caller-facing message.
 *
 * THE INGEST DOOR (DATA-04/DATA-09). Three things happen here and nowhere else:
 * the bytes are decoded deliberately (converted or refused, never substituted),
 * the parse result is checked for a shape we can trust (an unterminated
 * enclosure, a row that disagrees with the header), and only then do the rows
 * reach the planner. `notices` are the operator-facing facts about the read
 * itself — the caller folds them into the file's report.
 */
async function readCsvRows(
	/** The caller's turn on the CSV slots; its signal also ends the parse. */
	turn: SlotRequest,
	fileName: string,
	/** Keep only this many rows (the header included); absent = all. */
	keepRows?: number,
): Promise<{
	rows: string[][];
	notices: string[];
	rowsTotal: number;
	/** The file's ceiling as its parse left it — the plan charges on from here (RCZ-008). */
	planCeiling: CsvPlanCeiling;
}> {
	const target = safeImportFile(importDir(turn.userId), fileName);
	if (!existsSync(target)) {
		throw new DedaloError('tool.target_not_found', {
			coordinates: { tool: 'tool_import_dedalo_csv' },
			message: `File not found: ${fileName}`,
		});
	}
	// T1-S18: the ceiling holds HERE, before the read — this door parses the
	// whole file and clones the rows it keeps back to this thread (all of them for
	// import_files; validate_import keeps its sample — keepRows).
	const { decoded, parsed } = await csvSlots.run(turn, async () => {
		const read = await readIngestTextFile(target, fileName, CSV_INGEST_MAX_BYTES);
		return {
			decoded: read,
			parsed: await parseCsvOffLoop(read.text, fileName, keepRows, turn.signal),
		};
	});
	assertCsvHeaderWidth(parsed.rows[0] ?? [], fileName);
	assertCsvStructure(parsed, fileName);
	const rows = parsed.rows;
	const rowsTotal = dataRowsOf(parsed);
	if (rows[0] === undefined || rowsTotal < 1) throw invalidRequest('CSV has no data rows');
	return {
		rows,
		notices: decoded.notice === null ? [] : [decoded.notice],
		rowsTotal,
		planCeiling: { label: fileName, parsedUnits: parsed.units ?? 0, signal: turn.signal },
	};
}

/** The file's DATA rows (the header excluded) — every row read, the kept prefix or not. */
function dataRowsOf(parsed: CsvParseResult): number {
	return (parsed.rowCount ?? parsed.rows.length) - 1;
}

/** The component labels a progress tick may need, resolved ONCE per file. */
async function resolveColumnLabels(
	columns: readonly (CsvColumn | null)[],
): Promise<Map<string, string>> {
	const labels = new Map<string, string>();
	for (const column of columns) {
		if (column === null || column.model === 'component_section_id') continue;
		if (labels.has(column.tipo)) continue;
		labels.set(column.tipo, await termByTipo(column.tipo, currentApplicationLang()));
	}
	return labels;
}

/**
 * validate_import — the PREFLIGHT (PHP verify_csv_map, widened).
 *
 * PHP validated the column map only, and only at import time, throwing the file
 * away on the first bad tipo. This runs BEFORE any write and answers the two
 * questions the user actually has: is my mapping valid, and will my VALUES parse?
 * The conform is dry-run over a bounded sample of rows, so a 10k-row file with a
 * date column in the wrong order is caught in milliseconds instead of after a
 * 10k-row failed run.
 *
 * IT IS THE ONLY PREFLIGHT THE OPERATOR HAS, so everything the DOOR would refuse
 * or skip has to be visible HERE, or "validated clean" means nothing:
 *  - a STRUCTURAL refusal (a row whose width disagrees with the header, an
 *    unterminated enclosure) is raised by readCsvRows -> assertCsvStructure and
 *    lands in this file's `errors` through the catch below, with ok:false. It is
 *    the same refusal import_files makes, taken at the same door;
 *  - a row whose section_id cell is NOT A RECORD ID (DATA-22) is reported per
 *    row, because the import will SKIP that row: a file whose key column is
 *    unreadable used to validate clean and then import nothing.
 */
const VALIDATE_SAMPLE_ROWS = 20;

/** Build the per-file error entry when validate_import fails before reporting a plan. */
function failedValidateReport(
	fileName: string,
	sectionTipo: string,
	error: unknown,
	distinct: DistinctImportFile,
): Record<string, unknown> {
	return {
		ok: false,
		file: fileName,
		section_tipo: sectionTipo,
		errors: [fileIssue(error, fileName)],
		notices: repeatedFileNotice(distinct, 'validated'),
		failed: [],
		failed_total: 0,
		warnings: [],
		warnings_total: 0,
		columns: [],
	};
}

/**
 * What the sample's plan would report, through the import run's own door (CsvIssues):
 * the same line sizes, the same cap, every issue counted. A cell can hold two million
 * numbers and each may earn a warning, so the lists of a preview are a sample too
 * (RDA-578).
 */
function collectValidationIssues(plan: readonly PlannedRecord[]): CsvIssues {
	const issues = new CsvIssues();
	for (const record of plan) {
		for (const column of record.columns) issues.conformed(column.conform, record.row);
		if (record.keyError === null) continue;
		issues.rowFailed({
			section_id: 0,
			component_tipo: '',
			msg: `the row would be SKIPPED — ${record.keyError}`,
			data: null,
			row: record.row,
		});
	}
	return issues;
}

/**
 * The batch of a preflight or of a run: no more distinct files than an import folder may
 * hold. The whole answer is built in memory, so its size is bounded by the files it names.
 */
function importBatch(files: readonly CsvImportFile[]): DistinctImportFile[] {
	const batch = distinctImportFiles(files);
	if (batch.length <= MAX_CSV_IMPORT_FILES) return batch;
	throw invalidRequest(
		`${batch.length} files in one request — at most ${MAX_CSV_IMPORT_FILES} are read at once`,
	);
}

/** Refuse a file the caller was stopped before: nothing of it is written, no run is filed. */
function assertNotStopped(
	signal: AbortSignal | undefined,
	sentence = 'Not opened: the import was stopped',
): void {
	if (signal?.aborted === true) throw invalidRequest(sentence);
}

/** 1 for a file a stop ended before its run was filed, else 0. */
function notOpenedByStop(signal: AbortSignal | undefined, bulkProcessId: number | null): number {
	return bulkProcessId === null && signal?.aborted === true ? 1 : 0;
}

async function validateImport(ctx: ToolActionContext): Promise<ToolResponse> {
	const files = Array.isArray(ctx.options.files) ? (ctx.options.files as CsvImportFile[]) : [];
	if (files.length === 0) throw invalidRequest('Missing files');
	importDir(ctx.userId); // no import folder (an unmounted volume) refuses the request, not each file

	const result: Record<string, unknown>[] = [];
	const turn: SlotRequest = {
		userId: ctx.userId,
		signal: ctx.clientSignal ?? ctx.signal,
		patience: interactivePatience(),
	};
	for (const distinct of importBatch(files)) {
		const current = distinct.entry;
		const fileName = String(current.file ?? '');
		const sectionTipo = String(current.section_tipo ?? '');
		try {
			if (fileName === '' || sectionTipo === '')
				throw invalidRequest('Missing file or section_tipo');
			const { rows, notices, rowsTotal, planCeiling } = await readCsvRows(
				turn,
				fileName,
				1 + VALIDATE_SAMPLE_ROWS,
			);
			notices.push(...repeatedFileNotice(distinct, 'validated'));
			const header = rows[0] as string[];
			const errors: string[] = [];
			const columnsMap = Array.isArray(current.ar_columns_map)
				? (current.ar_columns_map as (CsvColumnMapEntry | null)[])
				: [];
			const { columns, modes, refusals } = await resolveMappedColumns(header, columnsMap, errors);
			errors.push(...refusals);

			const foreign = await foreignColumnTipos(columns, sectionTipo, ctx.principal);
			errors.push(...(await foreignColumnErrors(columns, sectionTipo, ctx.principal, foreign)));
			const mapped = columns.filter(
				(column) => column !== null && column.model !== 'component_section_id',
			);
			if (mapped.length === 0) errors.push('No column is mapped for import');
			if (!columns.some((column) => column?.model === 'component_section_id')) {
				errors.push('The CSV has no section_id column — rows cannot be matched to records');
			}

			const sample = rows.slice(1, 1 + VALIDATE_SAMPLE_ROWS);
			const planColumns = columns.map((column) =>
				column !== null && foreign.has(column.tipo) ? null : column,
			);
			const plan = await planCsvImport(sample, planColumns, sectionTipo, 2, planCeiling);
			// A stopped plan is partial: it would read as a clean sample.
			assertNotStopped(turn.signal, 'Not checked: the request ended');
			errors.push(...(await foreignFrameErrors(frameNamedTipos(plan), sectionTipo, ctx.principal)));
			const issues = collectValidationIssues(plan);

			result.push({
				ok: errors.length === 0 && issues.failedTotal === 0,
				file: fileName,
				section_tipo: sectionTipo,
				rows_total: rowsTotal,
				rows_sampled: sample.length,
				errors,
				notices,
				failed: issues.failedLines(),
				failed_total: issues.failedTotal,
				warnings: issues.warningLines(),
				warnings_total: issues.warningsTotal,
				columns: modes,
			});
		} catch (error) {
			result.push(failedValidateReport(fileName, sectionTipo, error, distinct));
		}
	}
	const ready = result.every((file) => file.ok === true);
	return ok(
		{
			ready,
			files: result,
			summary: ready
				? 'OK. The import is ready to run'
				: 'The import has problems — see the report',
		},
		{ requestId: toolRequestId(ctx) },
	);
}

/** Build the per-file error report entry when reading/importing a CSV file throws. */
function failedCsvFileReport(
	fileName: string,
	sectionTipo: string,
	bulkProcessId: number | null,
	error: unknown,
	distinct: DistinctImportFile,
): ImportFileReport {
	return {
		ok: false,
		file: fileName,
		section_tipo: sectionTipo,
		bulk_process_id: bulkProcessId,
		created: [],
		updated: [],
		failed: [],
		failed_total: 0,
		warnings: [],
		warnings_total: 0,
		errors: [fileIssue(error, fileName)],
		notices: repeatedFileNotice(distinct, 'imported'),
		rows_total: 0,
		rows_not_reached: 0,
		ms: 0,
	};
}

/** The progress frame of a file that is being read: no row yet. */
function readingFrame(file: string, fileIndex: number, filesTotal: number): ImportProgressFrame {
	return {
		phase: 'reading',
		file,
		file_index: fileIndex,
		files_total: filesTotal,
		row: 0,
		rows_total: 0,
		section_id: null,
		component_label: null,
		created: 0,
		updated: 0,
		failed: 0,
		warnings: 0,
	};
}

/** What one request says of the ids its files choose: the confirmation, and ONE run's gap (RDA-1727). */
function explicitIdRulesOf(ctx: ToolActionContext) {
	return {
		largeRaiseConfirmed: largeRaiseConfirmed(
			ctx.principal,
			ctx.options[CONFIRM_LARGE_RAISE_OPTION],
		),
		explicitIds: new ExplicitIdRun(),
	};
}

/**
 * import_files: the client posts a BATCH — options.files[] = {file, section_tipo,
 * ar_columns_map, bulk_process_label}. Each file carries its
 * own section target and column map, so the write gate is per file; it has already
 * run in the dispatcher ('section_list' spec below), i.e. BEFORE the background
 * fork, where a denial is still observable to the caller.
 *
 * Returns the per-file report batch and publishes ImportProgressFrame ticks while it
 * runs (ctx.publishProgress → the job's subscribers → the client's panel).
 */
async function importFiles(ctx: ToolActionContext): Promise<ToolResponse> {
	const files = Array.isArray(ctx.options.files) ? (ctx.options.files as CsvImportFile[]) : [];
	if (files.length === 0) throw invalidRequest('Missing files');
	importDir(ctx.userId); // no import folder (an unmounted volume) refuses the request, not each file
	// NO TIME-MACHINE OPT-OUT (decision D1, WC bulk-revert-undo-log). PHP's
	// `time_machine_save` flag is retired: every save of a run records its
	// BEFORE/AFTER undo pair and a visible after-row, because a run that left no
	// record of what it replaced could not be reverted exactly. A legacy caller
	// still sending the flag is not refused — the flag can only ask for LESS
	// history, and none is withheld — it is simply not read.
	const publish = ctx.publishProgress ?? ((): void => {});

	const report: ImportFileReport[] = [];
	const batch = importBatch(files);
	const explicitIdRules = explicitIdRulesOf(ctx);
	let unopened = 0;
	for (const [index, distinct] of batch.entries()) {
		const current = distinct.entry;
		const fileName = String(current.file ?? '');
		const sectionTipo = String(current.section_tipo ?? '');
		// The run's dd800 id once minted. The catch reports IT, never a blanket
		// null: a failure after the mint must name the run record it left behind
		// (revertable, in the Processes list), and a refusal before the mint
		// honestly answers null (gate C of csv_ingest_ceiling_native counts it).
		let bulkProcessId: number | null = null;
		try {
			assertNotStopped(ctx.signal);
			if (fileName === '' || sectionTipo === '')
				throw invalidRequest('Missing file or section_tipo');

			publish(readingFrame(fileName, index + 1, batch.length));

			// The RUN's stop alone, never clientSignal: a client that leaves does not cut a batch
			// that began writing (RDA-186). No patience: a file waits its turn, it is not failed.
			const { rows, notices, planCeiling } = await readCsvRows(
				{ userId: ctx.userId, signal: ctx.signal },
				fileName,
			);
			notices.push(...repeatedFileNotice(distinct, 'imported'));
			const header = rows[0] as string[];

			// `errors` starts EMPTY: the read's notices ride the report's NOTICE
			// channel instead. The panel paints `errors` red, and an intended,
			// successful encoding conversion reported as a failure is a lie about a
			// good import — the report is still the only place the operator learns
			// of the conversion, just not in the colour of a refusal.
			const errors: string[] = [];
			const columnsMap = Array.isArray(current.ar_columns_map)
				? (current.ar_columns_map as (CsvColumnMapEntry | null)[])
				: [];
			const { columns, refusals } = await resolveMappedColumns(header, columnsMap, errors);
			// Refused HERE — before the dd800 record below exists.
			await assertImportableColumns(columns, refusals, sectionTipo, ctx.principal);
			// THE PLAN IS NEVER HELD WHOLE (RCY-018). The source plans the parsed
			// rows one chunk at a time, on demand, yielding the event loop between
			// chunks; it is walked TWICE:
			//   1. the VALIDATION pass — the whole file, keeping only the frames'
			//      tipo names: RCX-235 (the frames' slots and mains are members
			//      too) refuses the file WHOLE, still before the dd800 record
			//      exists, whichever row the foreign frame sits in;
			//   2. the WRITE pass (executeCsvImport) — each chunk planned, written,
			//      dropped. Rows commit one by one, as they always did.
			const plan = csvPlanSource(rows, columns, sectionTipo, planCeiling);
			const frames = await csvPlanFrameTipos(plan);
			// The walk ends at a stop (RDA-760): its names are partial, and no run is filed.
			assertNotStopped(ctx.signal);
			await assertFrameMembers(frames, sectionTipo, ctx.principal);

			bulkProcessId = await createBulkProcessRecord(
				fileName,
				String(current.bulk_process_label ?? fileName),
				ctx.userId,
			);
			const labels = await resolveColumnLabels(columns);
			// The run is held in the active-run registry while it writes: a revert
			// of it is refused until it ends (decision D5).
			const runId = bulkProcessId;
			const fileReport = await withLiveBulkRun(runId, () =>
				executeCsvImport({
					plan,
					sectionTipo,
					principal: ctx.principal,
					bulkProcessId: runId,
					...explicitIdRules,
					errors,
					notices,
					signal: ctx.signal,
					progress: {
						file: fileName,
						fileIndex: index + 1,
						filesTotal: batch.length,
						labels,
						publish,
					},
				}),
			);
			report.push(fileReport);
		} catch (error) {
			unopened += notOpenedByStop(ctx.signal, bulkProcessId);
			report.push(failedCsvFileReport(fileName, sectionTipo, bulkProcessId, error, distinct));
		}
	}

	const created = report.reduce((sum, file) => sum + file.created.length, 0);
	const updated = report.reduce((sum, file) => sum + file.updated.length, 0);
	const failed = report.reduce((sum, file) => sum + file.failed_total, 0);
	const stopped = unopened > 0 || report.some((file) => file.rows_not_reached > 0);
	const outcome = stopped ? 'Import stopped before its end.' : 'Import done.';
	// Per-file failures are PAYLOAD (`files[].errors`): a batch where one file
	// failed still imported the others, and the panel renders the whole report.
	return ok(
		{
			files: report,
			summary: `${outcome} Created ${created}, updated ${updated}, failed ${failed}.`,
			stopped,
			created,
			updated,
			failed,
		},
		{ requestId: toolRequestId(ctx) },
	);
}

export const tool: ToolServerModule = {
	name: 'tool_import_dedalo_csv',
	apiActions: {
		get_section_components_list: {
			permission: 'section',
			minLevel: 1,
			handler: getSectionComponentsList,
		},
		get_csv_files: {
			permission: null,
			gatedInHandler:
				"NOT AN AUTHORIZATION GATE — importDir(ctx.userId) confines the listing to the caller's OWN staging directory, rebuilt server-side from the authenticated user id, so there is no cross-user reach and no ontology target to gate on. No permission is checked; the CSV column map it returns resolves ontology labels for any header cell the file names.",
			handler: getCsvFiles,
		},
		delete_csv_file: {
			permission: null,
			gatedInHandler:
				"NOT AN AUTHORIZATION GATE — importDir(ctx.userId) + safeImportFile() rebuild the target path from the authenticated user id and a sanitized name, so the delete cannot leave the caller's own staging directory. Nothing else is checked; the file is the caller's own upload, not a record.",
			handler: deleteCsvFile,
		},
		process_uploaded_file: {
			permission: null,
			gatedInHandler:
				"NOT AN AUTHORIZATION GATE — sanitizeSegment() + the staging-root confinement rebuild BOTH ends from ctx.userId (parity with PHP sanitize_key_dir), so one user cannot claim another's staged upload; importDir(ctx.userId) is the destination. No permission is checked and none applies: no record is written. The write gate lives on import_files, where the section targets exist.",
			handler: processUploadedFile,
		},
		// The preflight READS the same targets the import writes, so it is gated at
		// READ level on every one of them — it must never become a way to probe a
		// section the caller cannot see.
		validate_import: {
			permission: 'section_list',
			minLevel: 1,
			sectionTipos: batchSectionTipos,
			handler: validateImport,
		},
		// The batch's targets ride inside options.files[], one section per file, so
		// the gate asserts WRITE on every one before the fork (SEC-024 §9.2).
		import_files: {
			permission: 'section_list',
			minLevel: 2,
			sectionTipos: batchSectionTipos,
			handler: importFiles,
		},
	},
	backgroundRunnable: ['import_files'],
	// A bulk import — operator work (PERF-11 lane declaration).
	backgroundLanes: { import_files: 'maintenance' },
};
