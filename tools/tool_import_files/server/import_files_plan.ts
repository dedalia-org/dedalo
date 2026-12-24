/**
 * Planning, state, and progress helpers for `importFiles` in `./index.ts`.
 * Acyclic DAG leaf: imports only `./filename_grammar.ts` and core pure/db/error modules.
 */

import type { DdDate } from '../../../src/core/concepts/dd_date_time.ts';
import { INT4_MAX } from '../../../src/core/concepts/section_id.ts';
import { readMatrixRecord } from '../../../src/core/db/matrix.ts';
import { withTransaction } from '../../../src/core/db/postgres.ts';
import { DedaloError } from '../../../src/core/errors/dedalo_error.ts';
import { getMatrixTableFromTipo } from '../../../src/core/ontology/resolver.ts';
import { bornInCurrentTransaction } from '../../../src/core/section/record/create_record.ts';
import { parseRecordIdCell } from '../../../src/core/tools/import_csv.ts';
import { parseFilename } from './filename_grammar.ts';
import type { MemberMemo } from './import_files_members.ts';
import type { ImportFileData } from './index.ts';

function invalidRequest(message: string): DedaloError {
	return new DedaloError('request.invalid_options', { message, publicMessage: message });
}

/** Entry in `tool_config.ddo_map` (minimal structural shape used by import helpers). */
export interface ImportDdoEntry {
	role?: string;
	tipo?: string;
	section_tipo?: string;
	target_section_tipo?: string;
	[key: string]: unknown;
}

/** One entry of `options.files_data` (canonical wire type owned by `./index.ts`). */
export type ImportFileEntry = ImportFileData;

/** Parsed `tool_config` fields for one `import_files` request. */
interface ImportToolConfig {
	import_mode?: string;
	import_file_name_mode?: string | null;
	ddo_map?: ImportDdoEntry[];
	file_processor?: unknown[];
}

/** Parsed request parameters shared by all phases of one `importFiles` run. */
export interface ImportRunConfig {
	toolConfig: ImportToolConfig;
	importMode: string;
	nameMode: string;
	ddoMap: ImportDdoEntry[];
	sectionTipo: string;
	componentTipo: string;
	callerSectionId: number | null;
	optionsKeyDir: string;
	customTargetQuality: string | undefined;
	filesData: ImportFileEntry[];
	targetDdoComponent: ImportDdoEntry | null;
	targetComponentTipo: string;
	targetComponentModel: string;
	writesTargetDate: boolean;
	dataLang: string;
	memberMemo: MemberMemo;
	componentsTempData: unknown[];
}

/** Marks a record born inside a file's transaction (forgotten if it rolls back). */
export type ImportBorn = (sectionTipo: string, sectionId: number) => void;

/** Where one unit's media lands: the host itself, or a portal child created in the tx. */
export interface ImportMediaDestination {
	sectionTipo: string;
	sectionId: number;
}

/** Resolved host destination for one file: existing record or planned tx-scoped create. */
export type ImportFileHost =
	| { kind: 'existing'; id: number }
	| {
			kind: 'planned';
			create: (run: number | null, born: ImportBorn) => Promise<number>;
			committed: (id: number) => void;
	  };

/** One prepared unit of an imported file (the upload, or one processor output). */
export interface ImportFileUnit {
	fileName: string;
	linksPortal: boolean;
	write: (hostId: number, run: number | null, born: ImportBorn) => Promise<ImportMediaDestination>;
	writeRehearsed: (hostId: number) => Promise<ImportMediaDestination>;
	ingest: (destination: ImportMediaDestination) => Promise<void>;
}

/** Mutable per-run counters, memo sets, and progress throttle state. */
export interface ImportRunState {
	writableRecords: Set<string>;
	bornRecords: Set<string>;
	writableComponents: Set<string>;
	namedGroups: Map<string, number>;
	imported: number;
	filesProcessed: number;
	errors: string[];
	counter: number;
	/** The files a stop left out, by staged name (the client keeps their rows — RDA-768). */
	filesNotReached: string[];
	totalFiles: number;
	runStartedAt: number;
	lastPublishAt: number;
	bulkProcessId: number | null;
}

/** Thin effect callbacks injected by `importFiles` so tripwire-pinned doors stay direct. */
export interface ImportFileOps {
	userId: number;
	signal: AbortSignal | undefined;
	publish: ((payload: Record<string, unknown>) => void) | undefined;
	currentRunId: () => number | null;
	ensureRunId: () => Promise<number | null>;
	assertRecord: (sectionTipo: string, sectionId: number) => Promise<void>;
	assertWritableComponent: (sectionTipo: string, sectionId: number, tipo: string) => Promise<void>;
	assertCreatableComponent: (sectionTipo: string, tipo: string) => Promise<void>;
	/**
	 * The counter headroom of an id a filename names. `creates`: asked right before the
	 * create, so the id counts against what the whole batch skipped (RDA-1727); the other
	 * asks (before the run is filed, of a record that exists) judge the id alone.
	 */
	assertHeadroom: (sectionTipo: string, explicitId: number, creates: boolean) => Promise<void>;
	createHost: (
		sectionTipo: string,
		explicitId: number | undefined,
		options: { conflictTolerant?: boolean; bulkProcessId: number | null },
		kind: 'fresh' | 'planned-enum' | 'existing-enum',
	) => Promise<number>;
	addPortalChild: (
		portalTipo: string,
		portalSectionTipo: string,
		hostSectionId: number,
		portalTarget: string,
		run: number | null,
	) => Promise<number>;
	setRoles: (options: {
		targetSectionTipo: string;
		targetSectionId: number;
		sectionId: number | null;
		currentFileName: string;
		mediaFilePath: string;
		mediaDate: DdDate | null | undefined;
		bulkProcessId: number | null | (() => Promise<number | null>);
	}) => Promise<void>;
	rehearseAndPersistRoles: (options: {
		targetSectionTipo: string;
		targetSectionId: number;
		sectionId: number | null;
		currentFileName: string;
		mediaFilePath: string;
		mediaDate: DdDate | null | undefined;
	}) => Promise<void>;
	ingest: (
		targetSectionTipo: string,
		targetSectionId: number,
		keyDir: string,
		tmpName: string,
		extension: string,
		originalFileName: string,
	) => Promise<void>;
	/** The extension a file processor's staged output is ingested under; throws when it is not accepted. */
	outputExtension: (tmpName: string) => string;
	reportFileFailure: (name: string, error: unknown) => string;
	mediaDateOf: (
		path: string,
		model: string,
		dates: Map<string, DdDate | null>,
	) => Promise<DdDate | null>;
	portalTargetSectionTipo: (
		portalTipo: string,
		portalSectionTipo: string,
	) => Promise<string | null>;
	assertPortalTargetWritable: (portalTarget: string) => Promise<void>;
	portalUnitNotRehearsable: (fileName: string) => Error;
	matchTargets: (
		preMatched: number | string | null | undefined,
		match: {
			parsedSectionId: string | null | undefined;
			fileName: string;
			targetSectionTipo: string;
			filenameTipo: string;
		},
	) => Promise<number[]>;
	authorizeRoleWritesForTarget: (
		targetSectionTipo: string,
		targetSectionId: number,
	) => Promise<unknown>;
	rehearseRoleBatch: (
		items: Array<{
			writes: unknown;
			fileName: string;
			stagedOriginalPath: string;
			mediaDate: DdDate | null | undefined;
		}>,
	) => Promise<void>;
	buildCopyPlan: (
		matches: number[],
		fileName: string,
		tmpName: string,
	) => Array<{ targetSectionId: number; tmpName: string; fileName: string; isLast: boolean }>;
	stagedFileMissing: (fileName: string) => Error;
}

/** Progress frames of one import_files run: at most one per this many ms (the last always). */
const IMPORT_FILES_PROGRESS_THROTTLE_MS = 200;

/** The per-file errors one progress frame carries (the tail; `errors_total` counts them all). */
const IMPORT_FILES_FRAME_ERRORS = 20;

/** Parse three-state caller `section_id`: real safe integer, absent (`null`), or invalid throw. */
function parseCallerSectionId(raw: unknown): number | null {
	if (raw === null || raw === undefined || raw === '') return null;
	const value = Number(raw);
	if (!Number.isSafeInteger(value)) {
		throw invalidRequest(`Invalid section_id (caller record address): ${JSON.stringify(raw)}`);
	}
	return value;
}

/** Parse and validate basic request shape before target-spec lookup. */
export function parseImportBaseOptions(
	options: Record<string, unknown>,
	filesData: ImportFileEntry[],
): {
	toolConfig: ImportToolConfig;
	importMode: string;
	nameMode: string;
	ddoMap: ImportDdoEntry[];
	sectionTipo: string;
	componentTipo: string;
	callerSectionId: number | null;
	optionsKeyDir: string;
	customTargetQuality: string | undefined;
	targetDdoComponent: ImportDdoEntry | null;
	targetComponentTipo: string;
	componentsTempData: unknown[];
} {
	const toolConfig = (options.tool_config ?? {}) as ImportToolConfig;
	const ddoMap = Array.isArray(toolConfig.ddo_map) ? toolConfig.ddo_map : [];
	const { sectionTipo, componentTipo } = requireBaseTargets(options, filesData.length);
	const targetDdoComponent = requireTargetDdoComponent(ddoMap);
	return {
		toolConfig,
		...parseModeOptions(toolConfig),
		ddoMap,
		sectionTipo,
		componentTipo,
		callerSectionId: parseCallerSectionId(options.section_id),
		optionsKeyDir: String(options.key_dir ?? ''),
		customTargetQuality: parseOptionalQuality(options.custom_target_quality),
		targetDdoComponent,
		targetComponentTipo: String(targetDdoComponent?.tipo ?? componentTipo),
		componentsTempData: parseTempDataList(options.components_temp_data),
	};
}

function requireBaseTargets(
	options: Record<string, unknown>,
	fileCount: number,
): { sectionTipo: string; componentTipo: string } {
	const sectionTipo = String(options.section_tipo ?? '');
	const componentTipo = String(options.tipo ?? '');
	if (sectionTipo === '' || componentTipo === '' || fileCount === 0) {
		throw invalidRequest('Missing section_tipo, tipo or files_data');
	}
	return { sectionTipo, componentTipo };
}

function requireTargetDdoComponent(ddoMap: readonly ImportDdoEntry[]): ImportDdoEntry | null {
	const found = ddoMap.find((ddo) => ddo.role === 'target_component') ?? null;
	if (ddoMap.length > 0 && found === null) {
		throw invalidRequest(
			'Invalid target_component. Role "target_component" is not defined in Ontology tool configuration properties.',
		);
	}
	return found;
}

function parseModeOptions(toolConfig: ImportToolConfig): {
	importMode: string;
	nameMode: string;
} {
	return {
		importMode: String(toolConfig.import_mode ?? 'default'),
		nameMode: String(toolConfig.import_file_name_mode ?? 'default'),
	};
}

function parseTempDataList(raw: unknown): unknown[] {
	return (raw ?? []) as unknown[];
}

function parseOptionalQuality(raw: unknown): string | undefined {
	return typeof raw === 'string' && raw !== '' ? raw : undefined;
}

/** Allocate mutable per-run state. */
export function createImportRunState(totalFiles: number): ImportRunState {
	return {
		writableRecords: new Set(),
		bornRecords: new Set(),
		writableComponents: new Set(),
		namedGroups: new Map(),
		imported: 0,
		filesProcessed: 0,
		errors: [],
		counter: 0,
		filesNotReached: [],
		totalFiles,
		runStartedAt: Date.now(),
		lastPublishAt: Number.NEGATIVE_INFINITY,
		bulkProcessId: null,
	};
}

/** Key string for one `(sectionTipo, sectionId)` pair in the run memo sets. */
export function importRecordKey(sectionTipo: string, sectionId: number): string {
	return `${sectionTipo}/${sectionId}`;
}

/** Mark one record as born in this run (skips prior-record scope probe). */
export function markBornInRun(state: ImportRunState, sectionTipo: string, sectionId: number): void {
	const key = importRecordKey(sectionTipo, sectionId);
	state.writableRecords.add(key);
	state.bornRecords.add(key);
}

/** Undo a birth whose transaction rolled back (RCZ-117). */
export function forgetBornInRun(
	state: ImportRunState,
	sectionTipo: string,
	sectionId: number,
): void {
	const key = importRecordKey(sectionTipo, sectionId);
	state.writableRecords.delete(key);
	state.bornRecords.delete(key);
	for (const component of state.writableComponents) {
		if (component.startsWith(`${key}/`)) state.writableComponents.delete(component);
	}
}

/** Decode a URI-encoded display filename without failing on bare `%`. */
export function decodeImportFileName(rawName: string): string {
	try {
		return decodeURIComponent(rawName);
	} catch (error) {
		if (error instanceof URIError) {
			// swallow:probe bare percent escape in raw display filename survives undecoded
			return rawName;
		}
		throw error;
	}
}

/** Resolve extension in priority order: staged extension, grammar, plain last-dot fallback. */
export function resolveImportExtension(
	fileExtension: unknown,
	parsedExtension: string | undefined,
	fileName: string,
): string {
	const lastDot = fileName.lastIndexOf('.');
	const plainExtension = lastDot > 0 ? fileName.slice(lastDot + 1).toLowerCase() : '';
	return String(fileExtension ?? parsedExtension ?? plainExtension ?? '');
}

/** Emit a throttled progress frame (always emitted for the last file). */
export function publishImportSettled(
	state: ImportRunState,
	ops: ImportFileOps,
	fileName: string,
	fileStartedAt: number,
): void {
	const now = Date.now();
	const last = state.counter >= state.totalFiles;
	if (!last && now - state.lastPublishAt < IMPORT_FILES_PROGRESS_THROTTLE_MS) return;
	state.lastPublishAt = now;
	ops.publish?.({
		msg: `Importing ${fileName}`,
		counter: state.counter,
		total: state.totalFiles,
		total_ms: now - state.runStartedAt,
		current_time: now - fileStartedAt,
		file: fileName,
		errors: state.errors.slice(-IMPORT_FILES_FRAME_ERRORS),
		errors_total: state.errors.length,
	});
}

function parseEnumeratedId(digits: string | null): number | null {
	if (digits === null || digits === '') return null;
	const id = parseRecordIdCell(digits);
	return id !== null && id <= INT4_MAX ? id : null;
}

/** Resolve a file's host record without writing anything a refusal could leave behind. */
export async function planImportHost(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	resolvedFileName: string,
	sectionIdHint: number | string | null | undefined,
): Promise<ImportFileHost | null> {
	const existing = async (id: number): Promise<ImportFileHost> => {
		await ops.assertRecord(cfg.sectionTipo, id);
		return { kind: 'existing', id };
	};
	if (isIncompatibleEnumerateMode(cfg)) {
		state.errors.push(
			`${resolvedFileName}: Incompatible import mode: '${cfg.importMode}' with import_file_name_mode: 'enumerate'. Ignored action`,
		);
		return null;
	}
	if (cfg.ddoMap.length > 0 && cfg.importMode === 'default') {
		return resolveDefaultCallerHost(cfg, state, existing, resolvedFileName);
	}
	if (sectionIdHint != null) return existing(Number(sectionIdHint));
	return planHostByNameMode(cfg, state, ops, existing, resolvedFileName);
}

async function planHostByNameMode(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	existing: (id: number) => Promise<ImportFileHost>,
	resolvedFileName: string,
): Promise<ImportFileHost | null> {
	const parsed = parseFilename(resolvedFileName);
	if (cfg.nameMode === 'enumerate' && parsed.section_id) {
		return planEnumeratedHost(cfg, state, ops, existing, resolvedFileName, parsed.section_id);
	}
	if (cfg.nameMode === 'named') {
		return planNamedHost(cfg, state, ops, existing, parsed, resolvedFileName);
	}
	return {
		kind: 'planned',
		create: (run, born) => createFreshImportHost(cfg.sectionTipo, ops, run, born),
		committed: () => {},
	};
}

function isIncompatibleEnumerateMode(cfg: ImportRunConfig): boolean {
	return (
		cfg.ddoMap.length > 0 &&
		cfg.nameMode === 'enumerate' &&
		cfg.importMode !== 'section' &&
		cfg.importMode !== 'section_resource'
	);
}

async function resolveDefaultCallerHost(
	cfg: ImportRunConfig,
	state: ImportRunState,
	existing: (id: number) => Promise<ImportFileHost>,
	resolvedFileName: string,
): Promise<ImportFileHost | null> {
	if (cfg.callerSectionId === null) {
		state.errors.push(
			`${resolvedFileName}: import_mode 'default' targets the calling record's own portal, but no caller section_id was provided`,
		);
		return null;
	}
	return existing(cfg.callerSectionId);
}

async function createFreshImportHost(
	sectionTipo: string,
	ops: ImportFileOps,
	run: number | null,
	born: ImportBorn,
): Promise<number> {
	const fresh = await ops.createHost(sectionTipo, undefined, { bulkProcessId: run }, 'fresh');
	born(sectionTipo, fresh);
	return fresh;
}

async function planNamedHost(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	existing: (id: number) => Promise<ImportFileHost>,
	parsed: { base_name?: string | null; section_id?: string | null },
	resolvedFileName: string,
): Promise<ImportFileHost> {
	const key = parsed.base_name || parsed.section_id || resolvedFileName;
	const grouped = state.namedGroups.get(key);
	if (grouped !== undefined) return existing(grouped);
	return {
		kind: 'planned',
		create: (run, born) => createFreshImportHost(cfg.sectionTipo, ops, run, born),
		committed: (id) => state.namedGroups.set(key, id),
	};
}

async function planEnumeratedHost(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	existing: (id: number) => Promise<ImportFileHost>,
	resolvedFileName: string,
	rawDigits: string,
): Promise<ImportFileHost | null> {
	const explicitId = parseEnumeratedId(rawDigits);
	if (explicitId === null) {
		state.errors.push(
			`${resolvedFileName}: '${rawDigits}' is not a record number (1 to ${INT4_MAX}). Ignored file`,
		);
		return null;
	}
	await ops.assertHeadroom(cfg.sectionTipo, explicitId, false);
	const hostTable = await getMatrixTableFromTipo(cfg.sectionTipo);
	const exists =
		hostTable !== null && (await readMatrixRecord(hostTable, cfg.sectionTipo, explicitId)) !== null;
	if (!exists) return makePlannedEnumeratedHost(cfg.sectionTipo, ops, explicitId);
	await confirmExistingEnumeratedHost(cfg.sectionTipo, ops, explicitId);
	return existing(explicitId);
}

function makePlannedEnumeratedHost(
	sectionTipo: string,
	ops: ImportFileOps,
	explicitId: number,
): ImportFileHost {
	return {
		kind: 'planned',
		create: async (run, born) => {
			await ops.assertHeadroom(sectionTipo, explicitId, true);
			await ops.createHost(
				sectionTipo,
				explicitId,
				{ conflictTolerant: true, bulkProcessId: run },
				'planned-enum',
			);
			const table = await getMatrixTableFromTipo(sectionTipo);
			if (table !== null && (await bornInCurrentTransaction(table, sectionTipo, explicitId))) {
				born(sectionTipo, explicitId);
			} else {
				await ops.assertRecord(sectionTipo, explicitId);
			}
			return explicitId;
		},
		committed: () => {},
	};
}

async function confirmExistingEnumeratedHost(
	sectionTipo: string,
	ops: ImportFileOps,
	explicitId: number,
): Promise<void> {
	await withTransaction(async () => {
		await ops.assertHeadroom(sectionTipo, explicitId, false);
		await ops.createHost(
			sectionTipo,
			explicitId,
			{
				conflictTolerant: true,
				bulkProcessId: ops.currentRunId(),
			},
			'existing-enum',
		);
		const table = await getMatrixTableFromTipo(sectionTipo);
		if (table !== null && (await bornInCurrentTransaction(table, sectionTipo, explicitId))) {
			throw new DedaloError('resource.conflict', {
				message: `record ${explicitId} was deleted while the import ran — import the file again`,
				publicMessage: `record ${explicitId} was deleted while the import ran — import the file again`,
				coordinates: { section_tipo: sectionTipo, section_id: explicitId },
			});
		}
	});
}

/** Build the summary note when record count diverges from processed file count. */
export function buildImportSummary(
	nameMode: string,
	filesProcessed: number,
	totalFiles: number,
	imported: number,
	errorCount: number,
	stopped: boolean,
): string {
	const note =
		imported !== filesProcessed ? ` (${imported} record${imported === 1 ? '' : 's'} created)` : '';
	return `${stopped ? 'Stopped.' : 'OK.'} Imported ${filesProcessed} of ${totalFiles} (${nameMode} mode)${note}${errorCount > 0 ? ' with errors' : ''}.`;
}
