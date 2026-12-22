/**
 * tool_import_files server module (PHP tool_import_files) — import MEDIA files,
 * matching each to records by the filename stored in a target_filename component.
 *
 * get_media_section_match_from_souce: walk a SOURCE record's relation locators to
 *   the target section, match by stored filename basename (relation-driven).
 * get_media_section_match: free-name match — one exact-anchored, bounded
 *   narrowing of the target_filename component's first item (db/matrix.ts
 *   readFirstItemBasenameCandidates, RCX-080), confirmed by the exact basename
 *   comparison; reports only records in the reader's scope (RCX-233).
 * file_processor: run a REGISTERED named processor on a staged file (SEC-053 →
 *   allowlist: only registered names run. crop_50 — the numisdata coin-split
 *   splitter — is the first ported entry, registered at module load below; the
 *   per-file import_files flow is what consumes a splitter's outputs).
 * import_files (backgroundRunnable): media import across all name-modes —
 *   default (create) / enumerate (filename numeric prefix → section_id) / named
 *   (base_name grouping) / match + match_freename (matcher-driven, with the
 *   multi-target copy loop) — plus the tool_config.ddo_map role writes
 *   (setComponentsData) and the component_option PORTAL chain (create the media
 *   record through the portal and link it, PHP :1108-1267).
 *
 * DDO-map roles (PHP set_components_data :1592):
 *   target_component — the media component that receives the file (no data write);
 *   target_filename  — original filename into a text component, ONLY when empty;
 *   target_date      — EXIF/container/PDF capture date of the staged file
 *                      (media/file_date.ts getMediaFileDate), ONLY when empty;
 *                      no readable date keeps PHP's skip-when-empty path;
 *   input_component  — import-form values from components_temp_data. The wire
 *                      key is `entries` (WC-001), NOT `value`. Translatable
 *                      components are written per-lang from the entries the
 *                      client ships (each carries its own `lang`), since a
 *                      save call writes exactly ONE lang slice — PHP instead
 *                      copied all langs out of a temp-session component;
 *   component_option — import routing (the portal), never a data write.
 *
 * All component writes go through saveComponentData (tx-wrapped, TM-audited);
 * the portal link reuses the add_new_element relation hook (relations/save.ts).
 */

import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
	chargeRequestBudget,
	requestBudgetExceeded,
	requestStructureLimits,
} from '../../../src/core/api/request_budget.ts';
import type { DdDate } from '../../../src/core/concepts/dd_date_time.ts';
import type { MediaTypeSpec } from '../../../src/core/concepts/media.ts';
import { INT4_MAX } from '../../../src/core/concepts/section_id.ts';
import { CLIENT_MAX_LIMIT } from '../../../src/core/concepts/sqo.ts';
import { assertExplicitIdHeadroom } from '../../../src/core/db/explicit_id_guard.ts';
import {
	isMatrixTable,
	type MatrixJsonbColumn,
	readFirstItemBasenameCandidates,
	readMatrixRecord,
} from '../../../src/core/db/matrix.ts';
import { readMatrixKeyForUpdate } from '../../../src/core/db/matrix_write.ts';
import { isInTransaction, withTransaction } from '../../../src/core/db/postgres.ts';
import { DedaloError, ok, toDedaloError, wireMessage } from '../../../src/core/errors/index.ts';
import { reportDegraded } from '../../../src/core/errors/swallow.ts';
import { getMediaFileDate, withDedaloTime } from '../../../src/core/media/file_date.ts';
import { sanitizeSegment, stagingDir } from '../../../src/core/media/ingest/add_file.ts';
import { ingestAndPersist } from '../../../src/core/media/ingest/ingest_and_persist.ts';
import { requireMediaSpec } from '../../../src/core/media/ingest/process_uploaded_file.ts';
import { resolveMediaToolContext } from '../../../src/core/media/tool_support.ts';
import { cropCoinPair } from '../../../src/core/media/tools/crop_coin_pair.ts';
import { resolveDataTipo } from '../../../src/core/ontology/alias.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getTranslatableByTipo,
} from '../../../src/core/ontology/resolver.ts';
import {
	type ToolAddNewElementAccess,
	toolAddNewElementAccess,
} from '../../../src/core/relations/save.ts';
import { readComponentItems } from '../../../src/core/resolve/component_data.ts';
import { currentDataLang } from '../../../src/core/resolve/request_lang.ts';
import { createSectionRecord } from '../../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../../src/core/section/record/save_component.ts';
import { getPermissions, type Principal } from '../../../src/core/security/permissions.ts';
import {
	assertRecordWriteTarget,
	principalCanAccessRecord,
	rowScopeFor,
} from '../../../src/core/security/record_scope.ts';
import {
	authorizeRecordAccess,
	authorizeSectionTarget,
	type RecordGrant,
} from '../../../src/core/security/write_door.ts';
import {
	type FirstWriteRun,
	withRunMintedOnFirstWrite,
} from '../../../src/core/tools/bulk_run_registry.ts';
import { parseRecordIdCell } from '../../../src/core/tools/import_csv.ts';
import { createBulkProcessRecord } from '../../../src/core/tools/import_execute.ts';
import {
	basenamesMatch,
	type FileProcessorOutput,
	fileBasename,
	getFileProcessor,
	registerFileProcessor,
} from '../../../src/core/tools/import_files_match.ts';
import { formValueItems, type TempDataEntry } from '../../../src/core/tools/import_form_values.ts';
import {
	CONFIRM_LARGE_RAISE_OPTION,
	largeRaiseConfirmed,
} from '../../../src/core/tools/large_raise_confirm.ts';
import {
	type ToolActionContext,
	type ToolResponse,
	type ToolServerModule,
	toolRequestId,
	type WriteTarget,
} from '../../../src/core/tools/module.ts';
import { parseFilename } from './filename_grammar.ts';
import {
	assertImportedComponentMember,
	assertImportFilesMembers,
	type MemberMemo,
	portalTargetSectionTipo,
	processorPortalTipos,
} from './import_files_members.ts';
import {
	buildImportSummary,
	createImportRunState,
	type ImportFileOps,
	type ImportRunConfig,
	importRecordKey,
	parseImportBaseOptions,
} from './import_files_plan.ts';
import { runImportBatch } from './import_files_runner.ts';

// Registered at module load — the tool loader imports this module once, so
// this runs exactly once per process. Keeps the SEC-053 allowlist model
// intact (getFileProcessor still refuses anything not explicitly registered
// here) while giving crop_50 a real implementation instead of the previous
// permanently-empty registry.
registerFileProcessor('crop_50', cropCoinPair);

/**
 * A caller fault. `message` AND `publicMessage`: import_files is
 * backgroundRunnable, and the executor records the converter's wire sentence
 * on the job (background.ts `wireMessage`: this `publicMessage`, the code's
 * disclosure being public) — `message` is the log line only.
 */
function invalidRequest(message: string): DedaloError {
	return new DedaloError('request.invalid_options', { message, publicMessage: message });
}

/**
 * The import door's bound on `tool_config.ddo_map` (C10 review fold): a declared
 * role list longer than one request array may be (request_budget.ts
 * `requestStructureLimits().maxArray`) is refused whole — `request.invalid_options`,
 * before membership, before any file. The targets gate bounds the DISTINCT write
 * targets only, so a map that repeats one role N times passed it and then cost N
 * authorizations and N saves PER FILE (and per matched target).
 */
function assertDdoMapBounded(ddoMap: readonly unknown[]): void {
	const limit = requestStructureLimits().maxArray;
	if (ddoMap.length > limit) {
		throw invalidRequest(
			`tool_config.ddo_map declares ${ddoMap.length} entries; at most ${limit} are accepted`,
		);
	}
}

/** A role write the save layer refused. The engine sentence stays log-only. */
function saveRefused(message: string, tipo: string): DedaloError {
	return new DedaloError('record.save_failed', {
		coordinates: { tool: 'tool_import_files', tipo },
		message,
	});
}

/** A locator as READ from a stored `relation` jsonb bag. The union is stored-
 * legacy passthrough: an install not yet swept by
 * scripts/migrate_section_id_locators.ts still holds the PHP string form
 * (WC-2026-08-10-section-id-int-canonical) — narrows at contraction. */
interface Locator {
	section_tipo?: string;
	section_id?: number | string;
}

/** One tool_config.ddo_map entry (PHP ontology tool configuration properties). */
export interface DdoMapEntry {
	role?: string;
	tipo?: string;
	section_tipo?: string;
	/** Portal ddos may pin the target section explicitly (PHP :1214). */
	target_section_tipo?: string;
	/** target_filename: store only the parsed base_name (PHP :1661). */
	only_basename?: boolean;
	model?: string;
	label?: string;
}

/**
 * One components_temp_data entry (the import-form component payload) — the
 * shared shape of every import door's Values form (src/core/tools/import_form_values.ts).
 */
export type { TempDataEntry } from '../../../src/core/tools/import_form_values.ts';

/** Raw stored items of one component on one record (empty when none). */
async function readStoredItems(
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
): Promise<unknown[]> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) return [];
	const record = await readMatrixRecord(table, sectionTipo, sectionId);
	if (record === null) return [];
	const model = await getModelByTipo(componentTipo);
	if (model === null) return [];
	return readComponentItems(record, componentTipo, model) ?? [];
}

/**
 * THE FILL-WHEN-EMPTY DECISION IS TAKEN ON THE LOCKED ROW (RCD-40 twin). The
 * target_filename / target_date roles write only into an EMPTY component, and
 * the destination may be a pre-existing record a curator is editing: an
 * unlocked check let a human save committed between the check and the
 * `set_data` be overwritten. `readMatrixKeyForUpdate` holds the row to COMMIT
 * (and refuses outside a transaction, so the lock cannot be silently lost); the
 * items are then decoded through the read chokepoint on the same connection,
 * after the lock — the version the save that follows is judged against. A
 * vanished row reads as empty: the save that follows refuses it (saveRefused).
 */
async function readLockedStoredItems(grant: {
	sectionTipo: string;
	sectionId: number;
	componentTipo: string;
}): Promise<unknown[]> {
	const { sectionTipo, sectionId, componentTipo } = grant;
	const table = await getMatrixTableFromTipo(sectionTipo);
	const model = await getModelByTipo(componentTipo);
	const column = model === null ? null : getColumnNameByModel(model);
	if (table === null || model === null || column === null) {
		throw new DedaloError('request.invalid_tipo', {
			coordinates: { tipo: componentTipo, section_tipo: sectionTipo },
		});
	}
	const locked = await readMatrixKeyForUpdate(
		table,
		sectionTipo,
		sectionId,
		column as MatrixJsonbColumn,
		componentTipo,
	);
	const record = locked === null ? null : await readMatrixRecord(table, sectionTipo, sectionId);
	return record === null ? [] : (readComponentItems(record, componentTipo, model) ?? []);
}

/** Read the first stored value of a (filename) component on a record. */
async function readFilenameValue(
	sectionTipo: string,
	sectionId: number,
	componentTipo: string,
): Promise<string> {
	const items = await readStoredItems(sectionTipo, sectionId, componentTipo);
	const first = items[0];
	if (first === null || first === undefined) return '';
	return typeof first === 'object'
		? String((first as { value?: unknown }).value ?? '')
		: String(first);
}

/**
 * Relation-driven match (PHP get_media_section_match_from_souce :1391): walk
 * the SOURCE record's relation locators to the target section and compare the
 * stored filename basenames against the uploaded name.
 *
 * SCOPED, LIKE EVERY MATCHER (RCY-338, the RCX-233 sibling): a matcher compares
 * a GUESSED name against stored filename values, so an answer about a record
 * the caller cannot read is that record's content. The source record is walked
 * only when `principal` may read it (an unreadable source answers nothing — its
 * locators are its content too), and a target record is COMPARED only when
 * `principal` may read it: an out-of-scope target is never read, never
 * reported. The same function serves the wire read and the import loop, so
 * neither can answer past the caller's scope.
 */
async function matchFromSource(
	source: { sectionTipo: string; sectionId: number },
	targetSectionTipo: string,
	fullName: string,
	filenameTipo: string,
	principal: Principal,
): Promise<number[]> {
	const relationColumn = await readableSourceRelations(source, principal);
	const matches: number[] = [];
	for (const targetId of targetLocatorIds(relationColumn, targetSectionTipo)) {
		if (!(await reportable(targetSectionTipo, targetId, principal))) continue;
		const value = await readFilenameValue(targetSectionTipo, targetId, filenameTipo);
		if (basenamesMatch(value, fullName)) matches.push(targetId);
	}
	return matches;
}

/**
 * The SOURCE record's relation column — empty when the record does not exist
 * or `principal` may not read it (RCY-338: nothing of an unreadable source is
 * walked, so a match can never be derived from its locators).
 */
async function readableSourceRelations(
	source: { sectionTipo: string; sectionId: number },
	principal: Principal,
): Promise<Record<string, Locator[]>> {
	const table = await getMatrixTableFromTipo(source.sectionTipo);
	if (table === null) {
		throw new DedaloError('request.invalid_tipo', {
			message: 'no matrix table for source section',
			coordinates: { section_tipo: source.sectionTipo },
		});
	}
	// A source id that is no record number (a match-mode filename without a numeric
	// prefix) addresses no record: nothing to walk.
	if (!Number.isInteger(source.sectionId)) return {};
	if (!(await reportable(source.sectionTipo, source.sectionId, principal))) return {};
	const record = await readMatrixRecord(table, source.sectionTipo, source.sectionId);
	return (record?.columns.relation ?? {}) as Record<string, Locator[]>;
}

/**
 * Every distinct record id the source's locators name in the target section, in
 * locator order (a stored legacy string id is read as its number; a locator
 * that names no positive id is skipped — it addresses no record).
 */
function targetLocatorIds(
	relationColumn: Record<string, Locator[]>,
	targetSectionTipo: string,
): number[] {
	const ids = new Set<number>();
	for (const locators of Object.values(relationColumn)) {
		for (const locator of locators) {
			if (locator.section_tipo !== targetSectionTipo) continue;
			const id = Number(locator.section_id);
			if (Number.isInteger(id) && id > 0) ids.add(id);
		}
	}
	return [...ids];
}

/**
 * Free-name match (PHP get_media_section_match :1490): the records of the target
 * section whose FIRST stored filename item has the uploaded file's
 * extension-stripped basename (basenamesMatch — first stored item, any lang,
 * readFilenameValue's contract).
 *
 * RCX-080: the SQL stage is ONE exact-anchored narrowing in the record store's
 * read home (db/matrix.ts readFirstItemBasenameCandidates), every value bound —
 * so ANY basename (accents, parentheses, a leading '_') narrows, never the old
 * not-empty `'*'` fallback that pulled every record of the section with all ten
 * jsonb columns, once per file. It selects the id and the one item, and at most
 * CLIENT_MAX_LIMIT candidates: a full window is REFUSED (`resource.conflict`),
 * because a truncated candidate set is no answer — the exact holder could lie
 * outside it.
 *
 * SCOPED FOR EVERY CALLER (RCX-233 for the wire read, RCY-382 for the import
 * loop): a hit outside `principal`'s scope is not a hit. The import loop used to
 * match ACROSS projects (PHP skip_projects_filter) and let assertWritableRecord
 * refuse the hit — whose refusal named the foreign record's section_id in the
 * file's error: a cross-project existence + id oracle from a guessed filename,
 * with no upload needed. Now an out-of-scope record reads exactly like no
 * record ("no target record matched"); a global admin still matches everything.
 * A hit in scope is still proven WRITABLE per record by the loop.
 */
async function matchFreeName(
	fullName: string,
	filenameTipo: string,
	targetSectionTipo: string,
	principal: Principal,
): Promise<number[]> {
	const candidates = await freeNameCandidates(fullName, filenameTipo, targetSectionTipo, principal);
	const matches: number[] = [];
	for (const candidate of candidates) {
		if (!basenamesMatch(firstItemText(candidate.item), fullName)) continue;
		if (await reportable(targetSectionTipo, candidate.section_id, principal)) {
			matches.push(candidate.section_id);
		}
	}
	return matches;
}

/**
 * The bounded candidate window of {@link matchFreeName}; a full window is refused.
 * `cap` is CLIENT_MAX_LIMIT on every door (exported with it for the gate, which pins
 * a small window instead of minting the host's DEDALO_SEARCH_CLIENT_MAX_LIMIT + 1).
 *
 * The window holds only records `principal` may READ (RCY-382 review fold): the
 * read scope rides IN the candidate statement (record_scope.ts rowScopeFor → the
 * assembler's own per-record predicate), so the refusal below counts readable
 * records only. Counted over every record, it told a confined caller whether
 * more than `cap` records OUTSIDE its scope hold a guessed name — a threshold
 * oracle the per-hit `reportable` filter, applied after the window, could not
 * close.
 */
export async function freeNameCandidates(
	fullName: string,
	filenameTipo: string,
	targetSectionTipo: string,
	principal: Principal,
	cap: number = CLIENT_MAX_LIMIT,
): Promise<{ section_id: number; item: unknown }[]> {
	const table = await getMatrixTableFromTipo(targetSectionTipo);
	// The stored key: a component_alias stores under its target's tipo.
	const dataTipo = await resolveDataTipo(filenameTipo);
	const column = getColumnNameByModel((await getModelByTipo(dataTipo)) ?? '');
	if (table === null || column === null || !isMatrixTable(table)) return [];
	const candidates = await readFirstItemBasenameCandidates(
		table,
		targetSectionTipo,
		column as MatrixJsonbColumn,
		dataTipo,
		fileBasename(fullName),
		cap + 1,
		rowScopeFor(principal),
	);
	if (candidates.length <= cap) return candidates;
	const sentence = `${fullName}: more than ${cap} records of ${targetSectionTipo} may hold this file name, so the match cannot be trusted either way. Nothing was matched.`;
	throw new DedaloError('resource.conflict', {
		message: sentence,
		publicMessage: sentence,
		coordinates: { section_tipo: targetSectionTipo, component_tipo: filenameTipo },
	});
}

/** A stored filename item as text — readFilenameValue's reading of the first item. */
function firstItemText(item: unknown): string {
	return typeof item === 'object' && item !== null
		? String((item as { value?: unknown }).value ?? '')
		: String(item);
}

/**
 * Whether a matcher may look at / report a record: only one `principal` may
 * READ (a global admin: every positive id). The ONE scope rule of both matchers
 * and of both their callers (the wire reads and the import loop).
 */
async function reportable(
	sectionTipo: string,
	sectionId: number,
	principal: Principal,
): Promise<boolean> {
	return principalCanAccessRecord(sectionTipo, sectionId, principal);
}

/**
 * The permission targets of the two MATCHER actions (the 'targets' gate, at
 * level 1 — both are reads).
 *
 * Both read records — the SOURCE record and, more importantly, the TARGET
 * section's stored filename values (`target_filename.tipo`, the component the
 * match scans) — and neither posts a top-level `section_tipo` in the shape its
 * handler understands. A plain 'section' spec therefore (a) missed the target
 * section entirely on `..._from_souce`, so the section whose data is actually
 * read was ungated, and (b) denied `get_media_section_match` outright
 * ("invalid section target"), because that handler only ever receives
 * `target_filename.section_tipo`. The targets name the PAIR the handler reads
 * (target section × filename component) and the source record's scope.
 *
 * NOTE the action name `get_media_section_match_from_souce` keeps PHP's typo:
 * it is the literal API_ACTIONS entry of the oracle
 * (class.tool_import_files.php :74) and therefore a WIRE fact, not a slip.
 */
export function matchFromSourceTargets(options: Record<string, unknown>): WriteTarget[] {
	const targetFilename = (options.target_filename ?? {}) as { tipo?: unknown };
	const sourceId = Number(options.section_id ?? 0);
	return [
		{
			section_tipo: options.section_tipo,
			...(Number.isInteger(sourceId) && sourceId > 0 ? { section_id: sourceId } : {}),
		},
		...(options.target_section_tipo === undefined
			? []
			: [{ section_tipo: options.target_section_tipo, tipo: targetFilename.tipo }]),
	];
}

export function matchFreeNameTargets(options: Record<string, unknown>): WriteTarget[] {
	const targetFilename = (options.target_filename ?? {}) as {
		section_tipo?: unknown;
		tipo?: unknown;
	};
	return targetFilename.section_tipo === undefined
		? []
		: [{ section_tipo: targetFilename.section_tipo, tipo: targetFilename.tipo }];
}

/** get_media_section_match_from_souce: relation-driven match (PHP parity). */
async function getMediaSectionMatchFromSource(ctx: ToolActionContext): Promise<ToolResponse> {
	const o = ctx.options;
	const sectionTipo = String(o.section_tipo ?? '');
	const sectionId = Number(o.section_id);
	const targetSectionTipo = String(o.target_section_tipo ?? '');
	const fullName = String(o.full_name ?? '');
	const targetFilename = (o.target_filename ?? {}) as { tipo?: string };
	const filenameTipo = String(targetFilename.tipo ?? '');
	if (
		sectionTipo === '' ||
		!Number.isInteger(sectionId) ||
		targetSectionTipo === '' ||
		filenameTipo === ''
	) {
		throw invalidRequest('Missing required parameters');
	}
	// RCY-338: a READ — only target records inside the reader's scope are compared
	// and reported (the targets gate proved the SOURCE record and the target PAIR,
	// never a target record).
	const matches = await matchFromSource(
		{ sectionTipo, sectionId },
		targetSectionTipo,
		fullName,
		filenameTipo,
		ctx.principal,
	);
	return ok(matches, { requestId: toolRequestId(ctx) });
}

/** get_media_section_match: free-name match by scanning the target section. */
async function getMediaSectionMatch(ctx: ToolActionContext): Promise<ToolResponse> {
	const o = ctx.options;
	const fullName = String(o.full_name ?? '');
	const targetFilename = (o.target_filename ?? {}) as { tipo?: string; section_tipo?: string };
	const filenameTipo = String(targetFilename.tipo ?? '');
	const targetSectionTipo = String(targetFilename.section_tipo ?? '');
	if (fullName === '' || filenameTipo === '' || targetSectionTipo === '') {
		throw invalidRequest('Missing required parameters');
	}
	// RCX-233: a READ — only records inside the reader's scope are reported.
	const matches = await matchFreeName(fullName, filenameTipo, targetSectionTipo, ctx.principal);
	return ok(matches, { requestId: toolRequestId(ctx) });
}

/**
 * Best-effort removal of the files a splitter processor just staged, used when
 * the standalone `file_processor` action refuses an output-producing processor
 * (see `fileProcessor`). The action cannot ingest `outputs` — the import_files
 * per-file loop is the only consumer — so without removal the refusal would
 * leave records-less files behind in the caller's staging dir. Anything we
 * cannot remove is left for the staging sweeper; the refusal is the point.
 */
function removeStagedProcessorOutputs(
	userId: number,
	keyDir: string,
	outputs: FileProcessorOutput[],
): void {
	if (keyDir === '') return;
	try {
		const dir = stagingDir(userId, keyDir);
		for (const output of outputs) {
			rmSync(join(dir, sanitizeSegment(output.tmpName)), { force: true });
		}
	} catch {
		// swallow:cleanup unreachable staged processor outputs are left for the sweeper
	}
}

/**
 * The standalone action's processor input (RCY-175). The staged source is
 * addressed by the two client segments the upload answered (`key_dir`,
 * `tmp_name`), each sanitized, under the SESSION user's staging dir; the user
 * id is the session's. Only the keys a registered processor reads are
 * copied, by name, never spread — a client `file_path` / `user_id` has no way in.
 */
export function processorInputFor(ctx: ToolActionContext): Record<string, unknown> {
	const options = ctx.options;
	const rawKeyDir = String(options.key_dir ?? '');
	const rawTmpName = String(options.tmp_name ?? '');
	if (rawKeyDir === '' || rawTmpName === '') {
		throw invalidRequest('file_processor needs the key_dir and tmp_name of a staged upload');
	}
	const keyDir = sanitizeSegment(rawKeyDir);
	const tmpName = sanitizeSegment(rawTmpName);
	return {
		file_name: String(options.file_name ?? tmpName),
		file_path: join(stagingDir(ctx.userId, keyDir), tmpName),
		user_id: ctx.userId,
		key_dir: keyDir,
		// the processor's own descriptor (its custom_arguments): what a
		// registered processor reads besides the staged file. No record target
		// and no nested client map travel — this action writes no record (a
		// split is refused below), so none is the processor's to address.
		file_processor_properties: options.file_processor_properties ?? [],
	};
}

/** file_processor: run a REGISTERED named processor (SEC-053 allowlist — crop_50 is the first ported entry, registered at module load). */
async function fileProcessor(ctx: ToolActionContext): Promise<ToolResponse> {
	const name = String(ctx.options.file_processor ?? '');
	const processor = getFileProcessor(name);
	if (processor === null) {
		// SEC-053 collapse: only registered names run, so any unregistered
		// request fails closed rather than executing arbitrary code.
		throw new DedaloError('tool.unsupported_target', {
			publicMessage: `file_processor '${name}' is not a registered processor`,
			coordinates: { file_processor: name },
		});
	}
	// RCY-175: the processor input is BUILT here from the session and sanitized
	// segments, never the client's options object — `file_path` and `user_id` on
	// the wire would otherwise pick any server path and any user's staging dir.
	const input = processorInputFor(ctx);
	// The processor answers with its own internal outcome object; a false one is a
	// failed operation, not a body.
	const outcome = await processor(input);
	if (!outcome.ok) {
		throw new DedaloError('tool.action_failed', {
			coordinates: { tool: 'tool_import_files', file_processor: name },
			message: outcome.message,
		});
	}
	// A processor that SPLITS one upload into several new files (crop_50) reports
	// them as `outputs` — staged files only the import_files per-file loop consumes.
	// This standalone action has no destination-resolution/portal machinery to
	// ingest them, so an `ok:true` here would silently report a split that left
	// nothing behind but two records-less staged files. Refuse, after removing
	// what the processor just produced.
	if (outcome.outputs !== undefined && outcome.outputs.length > 0) {
		removeStagedProcessorOutputs(ctx.userId, String(input.key_dir), outcome.outputs);
		throw new DedaloError('tool.unsupported_target', {
			publicMessage:
				`file_processor '${name}' splits one upload into output files; run it through the ` +
				'import_files per-file processor flow, not the file_processor action',
			coordinates: { file_processor: name, output_count: outcome.outputs.length },
		});
	}
	return ok(outcome.ok, { requestId: toolRequestId(ctx) });
}

/**
 * Destination routing (PHP set_components_data :1635): a ddo living in the
 * CALLER's section writes to the calling record; anything else writes to the
 * freshly created/matched target media record.
 *
 * `callerSectionId` is NULLABLE because a request need not carry one (the
 * record-less list-button flows, and match/match_freename, which matches BY
 * FILENAME and needs no open record). A caller-section ddo in that state has no
 * destination at all, and `Number(… ?? 0)` used to invent one: record 0, a
 * structurally valid address nothing downstream rejected, so the role write
 * landed on an unaddressable orphan. Refused here instead — at the ONE place
 * that knows the write needs the caller record.
 */
export function destinationSectionIdFor(
	ddoSectionTipo: string,
	callerSectionTipo: string,
	callerSectionId: number | null,
	targetSectionId: number,
): number {
	if (ddoSectionTipo !== callerSectionTipo) return targetSectionId;
	if (callerSectionId === null) {
		throw invalidRequest(
			`a ddo_map entry in the caller section '${callerSectionTipo}' writes to the CALLING record, but no caller section_id was provided`,
		);
	}
	return callerSectionId;
}

/**
 * target_filename value (PHP :1661): the full original name, or — with
 * only_basename — the parsed descriptive base_name segment ('portrait' from
 * '73-portrait-A.jpg').
 */
export function filenameValueFor(currentFileName: string, onlyBasename: boolean): string {
	if (!onlyBasename) return currentFileName;
	return parseFilename(currentFileName).base_name ?? '';
}

/** '<stem>_<sectionId>.<ext>' (PHP :993-996 multi-section copy naming). */
function suffixName(name: string, sectionId: number): string {
	const dot = name.lastIndexOf('.');
	if (dot <= 0) return `${name}_${sectionId}`;
	return `${name.slice(0, dot)}_${sectionId}.${name.slice(dot + 1)}`;
}

export interface MultiMatchCopyStep {
	targetSectionId: number;
	/** The staged file to ingest — a suffixed copy except for the last target. */
	tmpName: string;
	/** The filename recorded on the target (PHP current_file_name :1036). */
	fileName: string;
	/** True = this ingest consumes the ORIGINAL staged file (no copy made). */
	isLast: boolean;
}

/**
 * Multi-match copy plan (PHP :974-1041): when one staged file matches several
 * target records, every target except the LAST gets a '<stem>_<id>.<ext>' copy
 * (so the original survives for the next iteration); the last target consumes
 * the original staged file.
 */
export function buildMultiMatchCopyPlan(
	matches: number[],
	fileName: string,
	tmpName: string,
): MultiMatchCopyStep[] {
	return matches.map((targetSectionId, index) => {
		const isLast = index === matches.length - 1;
		if (isLast) return { targetSectionId, tmpName, fileName, isLast };
		return {
			targetSectionId,
			tmpName: suffixName(tmpName, targetSectionId),
			fileName: suffixName(fileName, targetSectionId),
			isLast,
		};
	});
}

export interface SetComponentsDataOptions {
	ddoMap: DdoMapEntry[];
	/**
	 * Caller section tipo/id (the record the tool was opened from). `sectionId`
	 * is `null` when the request carries no open record — legal for the modes
	 * that need none; refused by `destinationSectionIdFor` the moment a
	 * caller-section role write actually needs it.
	 */
	sectionTipo: string;
	sectionId: number | null;
	/**
	 * The TARGET record's section — the one section besides the caller's a
	 * role write may land in (the media record: the caller section itself in
	 * section_resource mode, the matcher's target section, or the portal
	 * target). A write-role ddo living anywhere else is REFUSED: its
	 * destination id would be a record of a third section that merely shares
	 * the target's number.
	 */
	targetSectionTipo: string;
	/** The created/matched target media record id. */
	targetSectionId: number;
	/** Decoded filename recorded by the target_filename role. */
	currentFileName: string;
	/**
	 * Absolute path of the ORIGINAL staged source file — the target_date role
	 * reads its capture date from here (PHP file_data['file_path'], always the
	 * tmp-dir original). Null/consumed paths skip the date write (PHP's
	 * empty-tool-output path — in match mode the LAST target's original has
	 * already been moved by the ingest, exactly as in PHP).
	 */
	mediaFilePath: string | null;
	/**
	 * The file's capture date when the caller already read it, outside any
	 * transaction (RCZ-132: a matched file's targets share one read). Omitted:
	 * the target_date write reads it from `mediaFilePath`.
	 */
	mediaDate?: DdDate | null;
	/** The media component model (component_image/av/pdf) driving the date reader. */
	targetComponentModel: string;
	componentsTempData: TempDataEntry[];
	userId: number;
	/**
	 * The actor. Every role write is scope-checked against it (record_scope.ts
	 * assertRecordWriteTarget — the save door's own rule) BEFORE the save: the
	 * destination record is resolved at run time (a filename prefix, a matcher
	 * hit, a freshly created row), so no declarative gate could have named it.
	 */
	principal: Principal;
	/**
	 * The request data language for translatable role writes (PHP DEDALO_DATA_LANG).
	 * Threaded EXPLICITLY (captured by importFiles at its entry) rather than read
	 * from currentDataLang() at each leaf: explicit is the testable form. Under the
	 * background executor the ambient value importFiles reads IS the submitter's —
	 * the job manager pins the submit-time langs around the worker (media/jobs.ts
	 * JobRunScope; engineering/REQUEST_ISOLATION.md rule 3) — but a leaf read
	 * would still backstop to the installation default in any scope-less caller.
	 */
	dataLang: string;
	/** The run's proven member pairs (import_files_members.ts MemberMemo); absent = walk each. */
	memberMemo?: MemberMemo;
	/**
	 * The import's dd800 run (RCX-146): every role save joins its undo log, so
	 * the batch reverts as one. A FUNCTION is the batch's lazy run (review fold
	 * d8173b887b #4): asked right before a save that will happen — outside its
	 * transaction, where no run may be minted — so a map whose roles write nothing
	 * mints none.
	 */
	bulkProcessId?: number | null | (() => Promise<number | null>);
}

/** What deciding a file's role writes needs — the write itself is not part of it. */
export type RoleWriteScope = Pick<
	SetComponentsDataOptions,
	| 'ddoMap'
	| 'sectionTipo'
	| 'sectionId'
	| 'targetSectionTipo'
	| 'targetSectionId'
	| 'principal'
	| 'dataLang'
	| 'memberMemo'
>;

/** The three ddo_map roles that WRITE data (target_component / component_option never do). */
type DataRole = 'target_filename' | 'target_date' | 'input_component';

/** One role write, AUTHORIZED: where it lands, in which lang, and the door's grant for it. */
export interface AuthorizedRoleWrite {
	role: DataRole;
	ddo: DdoMapEntry;
	/** The component written (the ddo's tipo). */
	tipo: string;
	/** The section the destination record lives in (the ddo's section). */
	ddoSectionTipo: string;
	/** The component is translatable (its form items keep their own lang slices). */
	translatable: boolean;
	/** lg-nolan, or the request data lang for a translatable component. */
	lang: string;
	/** The write door's grant for (ddoSectionTipo, tipo, destination record) — it addresses the save. */
	grant: RecordGrant;
}

/**
 * The data role a ddo_map entry WRITES, or null for one that writes nothing:
 * component_option drives import routing and target_component receives the
 * media file itself — neither is a role data write (PHP :1624 + default); an
 * entry naming no tipo or no section addresses nothing.
 */
function dataRoleOf(ddo: DdoMapEntry): DataRole | null {
	if (!namesTipoAndSection(ddo)) return null;
	return DATA_ROLES.find((role) => role === ddo.role) ?? null;
}

/** The roles that write data, in no particular order. */
const DATA_ROLES: readonly DataRole[] = ['target_filename', 'target_date', 'input_component'];

/** True when a ddo_map entry names both its component and its section. */
function namesTipoAndSection(ddo: DdoMapEntry): boolean {
	return String(ddo.tipo ?? '') !== '' && String(ddo.section_tipo ?? '') !== '';
}

/**
 * ASK THE DOOR FOR ONE ROLE WRITE, writing nothing (RCY-177). The destination is
 * EITHER the caller record OR the target record — there is no third: an id
 * resolved in the target section addresses nothing in any other section, so a
 * ddo declared there would write a record of a third section that happens to
 * share the number (audit CARRY-08, the record axis) — refused, never silently
 * routed. Then THE MEMBERSHIP LAW (RCD-50: the component must be one of the
 * destination section's), the destination record (`destinationSectionIdFor`
 * refuses a caller-section write with no caller record) and THE WRITE DOOR for
 * the whole triple (closure Step 3 req 10): grammar, section floor, the
 * dd128-aware pair (the own-record downgrade needs the record), the write scope.
 * The declarative 'targets' gate proved the PAIR with no record named; the
 * record is only known here.
 */
async function authorizeRoleWrite(
	ddo: DdoMapEntry,
	role: DataRole,
	scope: RoleWriteScope,
): Promise<AuthorizedRoleWrite> {
	const tipo = String(ddo.tipo ?? '');
	const ddoSectionTipo = String(ddo.section_tipo ?? '');
	if (ddoSectionTipo !== scope.sectionTipo && ddoSectionTipo !== scope.targetSectionTipo) {
		throw invalidRequest(
			`ddo_map '${ddo.role}' entry '${tipo}' lives in '${ddoSectionTipo}', which is neither the caller section '${scope.sectionTipo}' nor the target section '${scope.targetSectionTipo}'`,
		);
	}
	const door = `tool_import_files.import_files.${role}`;
	await assertImportedComponentMember(
		ddoSectionTipo,
		tipo,
		scope.principal,
		door,
		scope.memberMemo,
	);
	const destinationSectionId = destinationSectionIdFor(
		ddoSectionTipo,
		scope.sectionTipo,
		scope.sectionId,
		scope.targetSectionId,
	);
	const grant = await authorizeRecordAccess(
		scope.principal,
		{ section_tipo: ddoSectionTipo, component_tipo: tipo, section_id: destinationSectionId },
		{ mode: 'write', level: 2, sectionFloor: 1, door },
	);
	// PHP :1630: translatable → the request data lang (threaded by importFiles from
	// request scope — SetComponentsDataOptions.dataLang), else lg-nolan.
	const translatable = await getTranslatableByTipo(tipo);
	const lang = translatable ? scope.dataLang : 'lg-nolan';
	return { role, ddo, tipo, ddoSectionTipo, translatable, lang, grant };
}

/**
 * EVERY role write of ONE file into ONE target, authorized BEFORE ANY of them is
 * written (RCY-177). A file is imported whole or not at all: a refusal of the
 * map's third entry used to land after the first two had saved. The caller that
 * writes media (the match modes) asks this for EVERY target before the first
 * copy or ingest, so a refused role leaves no media behind either. Writes
 * nothing, mints no run.
 */
export async function authorizeRoleWrites(scope: RoleWriteScope): Promise<AuthorizedRoleWrite[]> {
	const writes: AuthorizedRoleWrite[] = [];
	for (const ddo of scope.ddoMap) {
		const role = dataRoleOf(ddo);
		if (role !== null) writes.push(await authorizeRoleWrite(ddo, role, scope));
	}
	return writes;
}

/**
 * PHP tool_import_files::set_components_data (:1592) — iterate the ddo_map and
 * persist the import-related role data into the target/caller records. Every
 * write goes through saveComponentData (tx + TM audit).
 *
 * TWO PHASES (RCY-177): every role write is AUTHORIZED first
 * (`authorizeRoleWrites`: routing, membership, the door's triple), THEN written —
 * so no AUTHORIZATION refusal lands after a save. The VALUES are judged only by
 * the save itself here: a value the door refuses (`saveRefused`) throws after
 * the roles before it in ddo_map order have committed. The match modes rule that
 * out by rehearsing every value first (`rehearseRoleWrites`, authorizeMatchedFile);
 * the non-match paths call this INSIDE the file's one transaction, which also
 * creates the host the import makes and adds the portal child (RCZ-117, owner
 * ruling 2026-12-17 (b) and the coordinator's of the same day: `runFile`) — a
 * refused value rolls back the host, the child, its locator and every earlier role. Inside a transaction the caller
 * passes the run (`bulkProcessId` as a number) and the capture date (`mediaDate`)
 * read BEFORE it opened: neither may be asked inside one. The no-portal path
 * rehearses then calls `persistRoleWrites` (no birth to roll back, a lazy run).
 */
export async function setComponentsData(options: SetComponentsDataOptions): Promise<void> {
	await persistRoleWrites(await authorizeRoleWrites(options), options);
}

/** Write role saves `authorizeRoleWrites` already authorized, in ddo_map order. */
export async function persistRoleWrites(
	writes: readonly AuthorizedRoleWrite[],
	inputs: RoleWriteInputs,
): Promise<void> {
	const context = roleWriteContext(inputs);
	for (const write of writes) await persistRoleWrite(write, context);
}

/**
 * A unit that adds a portal child BEARS a record: only the file's transaction
 * may hold it (`runFile` never takes the rehearsed path for one).
 */
function portalUnitNotRehearsable(fileName: string): DedaloError {
	return new DedaloError('internal.invariant', {
		coordinates: { tool: 'tool_import_files' },
		message: `${fileName}: a unit that adds a portal child has no rehearsed path`,
	});
}

/** What the role saves share: the file, the form, the actor and the run. */
interface RoleWriteContext {
	currentFileName: string;
	mediaFilePath: string | null;
	/** The file's capture date, read BEFORE any transaction (undefined: read at the write). */
	mediaDate: DdDate | null | undefined;
	targetComponentModel: string;
	/** components_temp_data indexed by `${tipo}\0${section_tipo}` (PHP :1610). */
	tempData: ReadonlyMap<string, TempDataEntry>;
	userId: number;
	/** The run's id, asked right before a save that will happen (outside its transaction). */
	runFor: () => Promise<number | null>;
}

/** What one file's role saves read besides the authorized writes themselves. */
export type RoleWriteInputs = Pick<
	SetComponentsDataOptions,
	| 'currentFileName'
	| 'mediaFilePath'
	| 'mediaDate'
	| 'targetComponentModel'
	| 'componentsTempData'
	| 'userId'
	| 'bulkProcessId'
>;

/** The role saves' shared context: the form indexed once, the run made lazy. */
function roleWriteContext(options: RoleWriteInputs): RoleWriteContext {
	const runOption = options.bulkProcessId ?? null;
	const tempData = new Map<string, TempDataEntry>();
	for (const item of options.componentsTempData) {
		if (item?.tipo && item?.section_tipo) tempData.set(`${item.tipo}\0${item.section_tipo}`, item);
	}
	return {
		currentFileName: options.currentFileName,
		mediaFilePath: options.mediaFilePath,
		mediaDate: options.mediaDate,
		targetComponentModel: options.targetComponentModel,
		tempData,
		userId: options.userId,
		runFor: async () => (typeof runOption === 'function' ? await runOption() : runOption),
	};
}

/** One target's authorized role writes and what their saves read. */
export interface RoleRehearsal {
	writes: readonly AuthorizedRoleWrite[];
	inputs: RoleWriteInputs;
}

/**
 * JUDGE THE ROLE VALUES BEFORE ANY MEDIA LANDS (RCY-177 review fold): every
 * role save of every target of ONE file is run through THE SAVE DOOR ITSELF
 * (`persistRoleWrite` → saveComponentData: the value-shape law, the item-id law,
 * the model's value gates, the locked fill-when-empty decision) inside ONE
 * transaction that is then rolled back — so nothing of it stays: no value, no
 * Time Machine row, no counter, no commit-only obligation (those drain on
 * COMMIT only). A value the door refuses (a form entry the model does not
 * store) refuses the file HERE, before its first copy or ingest.
 *
 * WHY A REHEARSAL, not a reorder: the media ingest is disk work + its own
 * audited persist, and it consumes the staged original; it cannot join one
 * transaction with the role saves (the run is minted outside any transaction,
 * the derivative build would hold the record locks for its whole duration, and
 * a rollback would leave the written files behind). And WHY NOT A COPY of the
 * save's checks: a second statement of the law drifts — the rehearsal asks the
 * law that will write. The run is not asked (`bulkProcessId` null): nothing is
 * committed, so no run is minted for a refused file.
 *
 * Must open its OWN transaction (a joined one could not be rolled back alone).
 */
export async function rehearseRoleWrites(rehearsals: readonly RoleRehearsal[]): Promise<void> {
	if (rehearsals.every((rehearsal) => rehearsal.writes.length === 0)) return;
	if (isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message: 'rehearseRoleWrites: called inside a transaction — it could not roll back alone',
		});
	}
	const rolledBack = new DedaloError('internal.invariant', {
		message: 'tool_import_files: role-write rehearsal rolled back (never surfaces)',
	});
	const dated = await withMediaDates(rehearsals);
	try {
		await withTransaction(async () => {
			await persistEveryRehearsal(dated);
			throw rolledBack;
		});
	} catch (error) {
		if (error !== rolledBack) throw error;
		// swallow:probe intentional rehearsal rollback sentinel is consumed
	}
}

/**
 * Every rehearsal with its capture date READ NOW, before the rehearsal's
 * transaction opens (RCZ-132): the date reader spawns identify/ffprobe/pdfinfo,
 * and inside the rehearsal it ran once PER TARGET while the transaction held
 * every target row lock taken so far and a pooled connection idle in it. Read
 * once per distinct (file, model) — a matched file's targets share one original.
 * A rehearsal with no target_date role, or that already carries its date, is
 * passed through unchanged.
 */
async function withMediaDates(rehearsals: readonly RoleRehearsal[]): Promise<RoleRehearsal[]> {
	const read = new Map<string, DdDate | null>();
	const dated: RoleRehearsal[] = [];
	for (const rehearsal of rehearsals) {
		const { inputs } = rehearsal;
		const needsDate =
			inputs.mediaDate === undefined &&
			rehearsal.writes.some((write) => write.role === 'target_date');
		if (!needsDate) {
			dated.push(rehearsal);
			continue;
		}
		const mediaDate = await mediaDateOf(inputs.mediaFilePath, inputs.targetComponentModel, read);
		dated.push({ writes: rehearsal.writes, inputs: { ...inputs, mediaDate } });
	}
	return dated;
}

/** The file's capture date, read once per (file, model) into `read`. Never inside a transaction. */
async function mediaDateOf(
	mediaFilePath: string | null,
	model: string,
	read: Map<string, DdDate | null>,
): Promise<DdDate | null> {
	if (mediaFilePath === null) return null;
	const key = JSON.stringify([mediaFilePath, model]);
	const known = read.get(key);
	if (known !== undefined) return known;
	const date = await readMediaDateOutsideTransaction(mediaFilePath, model);
	read.set(key, date);
	return date;
}

/**
 * The ONE call of the date reader on the role path. It spawns a subprocess, so
 * it REFUSES to run inside a transaction (RCZ-132): a caller that reaches it
 * there would hold that transaction's row locks and connection across the
 * extraction — read the date first (withMediaDates) and pass it in.
 */
async function readMediaDateOutsideTransaction(
	mediaFilePath: string,
	model: string,
): Promise<DdDate | null> {
	if (isInTransaction()) {
		throw new DedaloError('internal.invariant', {
			message:
				'tool_import_files: the media date reader ran inside a transaction — read the date before it opens (RCZ-132)',
		});
	}
	return getMediaFileDate(mediaFilePath, model);
}

/** Every rehearsal's role saves, in order, with no run. */
async function persistEveryRehearsal(rehearsals: readonly RoleRehearsal[]): Promise<void> {
	for (const { writes, inputs } of rehearsals) {
		const context = roleWriteContext({ ...inputs, bulkProcessId: null });
		for (const write of writes) await persistRoleWrite(write, context);
	}
}

/** Write ONE authorized role. */
async function persistRoleWrite(
	write: AuthorizedRoleWrite,
	context: RoleWriteContext,
): Promise<void> {
	if (write.role === 'target_filename') await writeTargetFilename(write, context);
	else if (write.role === 'target_date') await writeTargetDate(write, context);
	else await writeInputComponent(write, context);
}

/**
 * Save `value` into an EMPTY role component — the fill-when-empty decision taken
 * on the LOCKED row, in the save's transaction (RCD-40 twin): a curator save
 * committed meanwhile is SEEN and wins. A refused save rolls back (saveRefused).
 */
async function saveIntoEmpty(
	write: AuthorizedRoleWrite,
	value: unknown[],
	save: { userId: number; bulkProcessId: number | null },
): Promise<void> {
	const { grant } = write;
	await withTransaction(async () => {
		if ((await readLockedStoredItems(grant)).length > 0) return;
		const outcome = await saveComponentData({
			componentTipo: grant.componentTipo,
			sectionTipo: grant.sectionTipo,
			sectionId: grant.sectionId,
			lang: write.lang,
			changedData: [{ action: 'set_data', id: null, value }],
			userId: save.userId,
			bulkProcessId: save.bulkProcessId,
		});
		if (!outcome.ok) {
			throw saveRefused(
				`${write.role} save failed on '${write.tipo}': ${outcome.message}`,
				write.tipo,
			);
		}
	});
}

/** The stored items of the role's destination component (the unlocked pre-read). */
async function storedRoleItems(write: AuthorizedRoleWrite): Promise<unknown[]> {
	return readStoredItems(write.ddoSectionTipo, write.grant.sectionId, write.tipo);
}

/**
 * target_filename: fill ONLY when the component is currently empty (PHP
 * :1653-1654) — re-importing never overwrites a manually edited value. The check
 * is across ALL langs (readComponentItems raw items): more conservative than
 * PHP's instance-lang get_data, same protective intent. The unlocked read only
 * spares the run's mint on a filled record (review fold ba5db4eb54..cc70e0e665
 * #4: a re-import into it left an EMPTY dd800); the locked re-check in
 * `saveIntoEmpty` stays the authority.
 */
async function writeTargetFilename(
	write: AuthorizedRoleWrite,
	context: RoleWriteContext,
): Promise<void> {
	if ((await storedRoleItems(write)).length > 0) return;
	const value = filenameValueFor(context.currentFileName, write.ddo.only_basename === true);
	const bulkProcessId = await context.runFor();
	await saveIntoEmpty(write, [{ value, lang: write.lang }], {
		userId: context.userId,
		bulkProcessId,
	});
}

/**
 * target_date (PHP :1674-1688 + get_media_file_date :421): the staged file's
 * EXIF/container/PDF capture date, filled ONLY when the component is currently
 * empty; no readable date SILENTLY SKIPS. The unlocked read only spares the date
 * extraction on a filled record; the DECISION is re-taken on the locked row
 * (`saveIntoEmpty`) — the extraction itself runs unlocked. Persisted shape (PHP
 * :1683-1686 + component_date::save add_time): one {start: dd_date} element
 * with the server-computed 'time'.
 */
async function writeTargetDate(
	write: AuthorizedRoleWrite,
	context: RoleWriteContext,
): Promise<void> {
	if ((await storedRoleItems(write)).length > 0) return;
	const mediaDate =
		context.mediaDate !== undefined
			? context.mediaDate
			: context.mediaFilePath === null
				? null
				: await readMediaDateOutsideTransaction(
						context.mediaFilePath,
						context.targetComponentModel,
					);
	if (mediaDate === null) return; // PHP skip-when-empty
	const bulkProcessId = await context.runFor();
	await saveIntoEmpty(write, [{ start: withDedaloTime(mediaDate) }], {
		userId: context.userId,
		bulkProcessId,
	});
}

/**
 * input_component: the client ships the full component payload in
 * components_temp_data; extract the value and save it (PHP :1698-1705). WC-001:
 * the engine's wire key is `entries` — `value` is the PHP-era fallback only. PHP
 * !empty guard; null/'' holes are dropped (never persist [null]) — the ONE
 * reading of a form entry, shared with the mapped doors.
 */
async function writeInputComponent(
	write: AuthorizedRoleWrite,
	context: RoleWriteContext,
): Promise<void> {
	const rawItems = formValueItems(context.tempData.get(`${write.tipo}\0${write.ddoSectionTipo}`));
	if (rawItems.length === 0) return;
	const bulkProcessId = await context.runFor();
	for (const [groupLang, groupItems] of inputItemsByLang(write, rawItems)) {
		const save = await saveComponentData({
			componentTipo: write.grant.componentTipo,
			sectionTipo: write.grant.sectionTipo,
			sectionId: write.grant.sectionId,
			lang: groupLang,
			changedData: [{ action: 'set_data', id: null, value: groupItems }],
			userId: context.userId,
			bulkProcessId,
		});
		if (!save.ok) {
			throw saveRefused(
				`input_component save failed on '${write.tipo}': ${save.message}`,
				write.tipo,
			);
		}
	}
}

/**
 * The form items of an input_component, one group per lang SLICE.
 *
 * PHP set_data auto-assigns the instance lang to lang-less items — the
 * component lang is stamped here so the stored data matches. TRANSLATABLE
 * components are stored as per-language slices: applySaveComponentData writes
 * exactly ONE lang per call, so the items are grouped by their own `lang` and
 * saved one group at a time — reaching the languages the operator actually
 * filled in, without PHP's temp-session twin. (This used to THROW, making the
 * tool unusable with any translatable field on the import form — the shipped
 * configuration.) A non-translatable component (lg-nolan) is one group.
 */
function inputItemsByLang(
	write: AuthorizedRoleWrite,
	rawItems: readonly unknown[],
): Map<string, unknown[]> {
	const groups = new Map<string, unknown[]>();
	for (const raw of rawItems) {
		const item = withItemLang(raw, write.lang);
		const itemLang = write.translatable ? itemLangOf(item, write.lang) : write.lang;
		const bucket = groups.get(itemLang);
		if (bucket === undefined) groups.set(itemLang, [item]);
		else bucket.push(item);
	}
	return groups;
}

/** A lang-less object item stamped with `lang`; anything else unchanged. */
function withItemLang(entry: unknown, lang: string): unknown {
	if (entry === null || typeof entry !== 'object') return entry;
	if ((entry as { lang?: string }).lang != null) return entry;
	return { ...(entry as Record<string, unknown>), lang };
}

/** An item's own `lang` (an object's), else `fallback`. */
function itemLangOf(item: unknown, fallback: string): string {
	if (item === null || typeof item !== 'object') return fallback;
	return (item as { lang?: string }).lang ?? fallback;
}

export interface ImportFileData {
	name?: string;
	tmp_name?: string;
	extension?: string;
	key_dir?: string;
	/** Pre-matched target address, echoed back by the CLIENT from a matcher
	 * response. Union kept: this RQO-body door still accepts the legacy numeric
	 * STRING form (coerced at each use) until the contraction release —
	 * WC-2026-08-10-section-id-int-canonical. */
	section_id?: number | string;
	/** The component_option ddo tipo chosen per file in the UI (portal routing). */
	component_option?: string;
	/** Per-file named-processor selection (SEC-053 allowlist — crop_50 is registered at module load). */
	file_processor?: string;
}

/**
 * import_files: media import across all name-modes (PHP import_files :764).
 * The target record per file is resolved by import_file_name_mode — 'enumerate'
 * uses the filename's numeric prefix as the section_id (record created when
 * missing), 'named' groups files by base_name into one record, 'default'
 * creates a fresh record; 'match'/'match_freename' resolve target(s) via the
 * matchers (multi-target copy loop: every target but the last gets a staged
 * COPY; the last consumes the original). With a tool_config.ddo_map:
 * import_mode 'section'/'default' runs the component_option PORTAL chain
 * (create the media record through the portal + link it, PHP :1108-1267),
 * 'section_resource' targets the resolved record itself; after each ingest the
 * ddo_map role writes run (setComponentsData). Without a ddo_map the module
 * keeps its pre-ddo_map contract: options.tipo is the media component on the
 * caller's section.
 */
/**
 * The record id an enumerate-mode filename names: its leading digits read by the
 * SHARED record-id grammar (`parseRecordIdCell`, the CSV key's — positive,
 * digits only) and at most INT4_MAX; null when the digits name no record.
 */
export function enumeratedRecordId(digits: string | null): number | null {
	if (digits === null || digits === '') return null;
	const id = parseRecordIdCell(digits);
	return id !== null && id <= INT4_MAX ? id : null;
}

/** Resolve media type spec for the target component, mapping failures to `tool.unsupported_target`. */
async function resolveImportMediaSpec(
	targetComponentTipo: string,
): Promise<{ targetComponentModel: string; spec: MediaTypeSpec }> {
	const model = (await getModelByTipo(targetComponentTipo)) ?? '';
	try {
		return { targetComponentModel: model, spec: requireMediaSpec(model) };
	} catch (error) {
		throw new DedaloError('tool.unsupported_target', {
			cause: error,
			publicMessage: `'${targetComponentTipo}' is not a media component`,
			coordinates: { tipo: targetComponentTipo, model },
		});
	}
}

/** Resolve a matched target list without cluttering `importFiles`. */
function resolveMatchedTargetsForImport(
	sectionTipo: string,
	nameMode: string,
	principal: Principal,
	preMatched: number | string | null | undefined,
	match: {
		parsedSectionId: string | null | undefined;
		fileName: string;
		targetSectionTipo: string;
		filenameTipo: string;
	},
): Promise<number[]> {
	if (preMatched != null) return Promise.resolve([Number(preMatched)]);
	if (nameMode === 'match') {
		return matchFromSource(
			{ sectionTipo, sectionId: Number(match.parsedSectionId) },
			match.targetSectionTipo,
			match.fileName,
			match.filenameTipo,
			principal,
		);
	}
	return matchFreeName(match.fileName, match.filenameTipo, match.targetSectionTipo, principal);
}

/** Check created portal save response and return its id, or throw `record.save_failed`. */
function requireCreatedPortalChildId(
	save: { ok: boolean; message?: string; created_section_id?: number },
	portalSectionTipo: string,
	portalTipo: string,
): number {
	const created = save.created_section_id;
	if (!save.ok || created == null) {
		throw new DedaloError('record.save_failed', {
			coordinates: { tool: 'tool_import_files', section_tipo: portalSectionTipo, tipo: portalTipo },
			message: `Error on create portal children: ${save.message}`,
		});
	}
	return created;
}

/** Append derivative build errors from an ingest result into the run's error channel. */
function recordDerivativeErrors(
	errors: string[],
	origName: string,
	result: { originalFileName: string; derivativeErrors: readonly string[] },
): void {
	for (const msg of result.derivativeErrors) {
		errors.push(
			`${origName || result.originalFileName}: imported, but a derivative could not be built — ${msg}`,
		);
	}
}

/** Assemble `SetComponentsDataOptions` for one import unit or matched target write. */
function buildImportRoleOptions(
	cfg: ImportRunConfig,
	userId: number,
	principal: Principal,
	r: {
		targetSectionTipo: string;
		targetSectionId: number;
		sectionId: number | null;
		currentFileName: string;
		mediaFilePath: string;
		mediaDate: DdDate | null | undefined;
	},
	bulkProcessId: number | null | (() => Promise<number | null>),
): SetComponentsDataOptions {
	return {
		ddoMap: cfg.ddoMap as DdoMapEntry[],
		sectionTipo: cfg.sectionTipo,
		sectionId: r.sectionId,
		targetSectionTipo: r.targetSectionTipo,
		targetSectionId: r.targetSectionId,
		currentFileName: r.currentFileName,
		mediaFilePath: r.mediaFilePath,
		mediaDate: r.mediaDate,
		targetComponentModel: cfg.targetComponentModel,
		componentsTempData: cfg.componentsTempData as TempDataEntry[],
		userId,
		principal,
		dataLang: cfg.dataLang,
		memberMemo: cfg.memberMemo,
		bulkProcessId,
	};
}

/** Build the `ImportFileConfig` and assert static member law before starting the batch. */
async function prepareImportRunConfig(ctx: ToolActionContext): Promise<{
	cfg: ImportRunConfig;
	spec: MediaTypeSpec;
}> {
	const filesData = boundedFilesData(ctx.options);
	const base = parseImportBaseOptions(ctx.options, filesData);
	assertDdoMapBounded(base.ddoMap as DdoMapEntry[]);
	const { targetComponentModel, spec } = await resolveImportMediaSpec(base.targetComponentTipo);
	const memberMemo: MemberMemo = new Set();
	await assertImportFilesMembers(
		{
			sectionTipo: base.sectionTipo,
			componentTipo: base.componentTipo,
			ddoMap: base.ddoMap as DdoMapEntry[],
			importMode: base.importMode,
			nameMode: base.nameMode,
			processorPortals: processorPortalTipos(filesData, base.toolConfig.file_processor ?? []),
		},
		ctx.principal,
		memberMemo,
	);
	return {
		spec,
		cfg: {
			...base,
			filesData,
			targetComponentModel,
			writesTargetDate: base.ddoMap.some((ddo) => dataRoleOf(ddo as DdoMapEntry) === 'target_date'),
			dataLang: currentDataLang(),
			memberMemo,
		},
	};
}

/** Build the memoized per-run record and component write-door guards. */
function createImportAccessGuards(
	principal: Principal,
	state: ReturnType<typeof createImportRunState>,
	memberMemo: MemberMemo,
	door: string,
) {
	const assertRecord = async (recSection: string, recId: number): Promise<void> => {
		const key = importRecordKey(recSection, recId);
		if (state.writableRecords.has(key)) return;
		await assertRecordWriteTarget(recSection, recId, principal, door);
		state.writableRecords.add(key);
	};
	const assertCreatable = async (recSection: string, tipo: string): Promise<void> => {
		await assertImportedComponentMember(recSection, tipo, principal, door, memberMemo);
		await authorizeSectionTarget(principal, { section_tipo: recSection, tipo }, { level: 2, door });
	};
	const assertWritable = async (recSection: string, recId: number, tipo: string): Promise<void> => {
		const key = `${importRecordKey(recSection, recId)}/${tipo}`;
		if (state.writableComponents.has(key)) return;
		if (state.bornRecords.has(importRecordKey(recSection, recId))) {
			await assertCreatable(recSection, tipo);
		} else {
			await assertImportedComponentMember(recSection, tipo, principal, door, memberMemo);
			await authorizeRecordAccess(
				principal,
				{ section_tipo: recSection, component_tipo: tipo, section_id: recId },
				{ mode: 'write', level: 2, sectionFloor: 1, door },
			);
		}
		state.writableComponents.add(key);
	};
	return { assertRecord, assertCreatable, assertWritable };
}

/** Build the role/matcher/copy-plan callbacks passed into `runImportBatch`. */
function createImportSupportOps(
	cfg: ImportRunConfig,
	ctx: ToolActionContext,
	runId: () => Promise<number | null>,
) {
	const { sectionTipo, ddoMap, nameMode, targetComponentTipo, memberMemo } = cfg;
	return {
		mediaDateOf,
		portalTargetSectionTipo,
		portalUnitNotRehearsable,
		buildCopyPlan: buildMultiMatchCopyPlan,
		stagedFileMissing,
		assertPortalTargetWritable: (target: string) =>
			assertPortalTargetWritable(ctx.principal, target, targetComponentTipo, memberMemo),
		setRoles: (r: Parameters<ImportFileOps['setRoles']>[0]) =>
			setComponentsData(buildImportRoleOptions(cfg, ctx.userId, ctx.principal, r, r.bulkProcessId)),
		rehearseAndPersistRoles: async (r: Parameters<ImportFileOps['rehearseAndPersistRoles']>[0]) => {
			const inputs = buildImportRoleOptions(cfg, ctx.userId, ctx.principal, r, runId);
			const writes = await authorizeRoleWrites(inputs);
			await rehearseRoleWrites([{ writes, inputs }]);
			await persistRoleWrites(writes, inputs);
		},
		matchTargets: (
			pre: number | string | null | undefined,
			match: Parameters<ImportFileOps['matchTargets']>[1],
		) => resolveMatchedTargetsForImport(sectionTipo, nameMode, ctx.principal, pre, match),
		authorizeRoleWritesForTarget: (tSection: string, tId: number) =>
			authorizeRoleWrites({
				ddoMap: ddoMap as DdoMapEntry[],
				sectionTipo,
				sectionId: cfg.callerSectionId,
				targetSectionTipo: tSection,
				targetSectionId: tId,
				principal: ctx.principal,
				dataLang: cfg.dataLang,
				memberMemo,
			}),
		rehearseRoleBatch: (items: Parameters<ImportFileOps['rehearseRoleBatch']>[0]) =>
			rehearseRoleWrites(
				items.map((it) => ({
					writes: it.writes as AuthorizedRoleWrite[],
					inputs: {
						currentFileName: it.fileName,
						mediaFilePath: it.stagedOriginalPath,
						targetComponentModel: cfg.targetComponentModel,
						componentsTempData: cfg.componentsTempData as TempDataEntry[],
						userId: ctx.userId,
						bulkProcessId: runId,
						mediaDate: it.mediaDate,
					},
				})),
			),
	};
}

/** Resolve target context and assemble `ingestAndPersist` args without bloating `importFiles`. */
async function prepareIngestArgs(
	cfg: ImportRunConfig,
	guards: ReturnType<typeof createImportAccessGuards>,
	spec: MediaTypeSpec,
	userId: number,
	target: { tSec: string; tId: number; keyDir: string; tmpName: string; ext: string },
) {
	await guards.assertRecord(target.tSec, target.tId);
	await guards.assertWritable(target.tSec, target.tId, cfg.targetComponentTipo);
	const { identity, pathOpts } = await resolveMediaToolContext({
		component_tipo: cfg.targetComponentTipo,
		section_tipo: target.tSec,
		section_id: target.tId,
	});
	return {
		spec,
		identity,
		pathOpts,
		userId,
		keyDir: target.keyDir,
		tmpName: target.tmpName,
		extension: target.ext,
		quality: cfg.customTargetQuality,
	};
}

/** Build `saveComponentData` args for adding one portal child in `importFiles`. */
function buildPortalChildSaveArgs(
	ctx: ToolActionContext,
	pTipo: string,
	pSection: string,
	hostId: number,
	pTarget: string,
	toolCreateAccess: ToolAddNewElementAccess,
) {
	return {
		componentTipo: pTipo,
		sectionTipo: pSection,
		sectionId: hostId,
		lang: 'lg-nolan',
		changedData: [{ action: 'add_new_element', id: null, value: pTarget }],
		userId: ctx.userId,
		principal: ctx.principal,
		toolCreateAccess,
	};
}

/** Build the `ImportFileOps` base fields excluding tripwire-pinned doors inside `importFiles`. */
function createImportOpsBase(
	cfg: ImportRunConfig,
	ctx: ToolActionContext,
	guards: ReturnType<typeof createImportAccessGuards>,
	runId: () => Promise<number | null>,
	currentRunId: () => number | null,
) {
	return {
		...createImportSupportOps(cfg, ctx, runId),
		userId: ctx.userId,
		signal: ctx.signal,
		publish: ctx.publishProgress,
		currentRunId,
		ensureRunId: runId,
		assertRecord: guards.assertRecord,
		assertWritableComponent: guards.assertWritable,
		assertCreatableComponent: guards.assertCreatable,
	};
}

async function importFiles(ctx: ToolActionContext): Promise<ToolResponse> {
	const { cfg, spec } = await prepareImportRunConfig(ctx);
	const { sectionTipo, nameMode, memberMemo } = cfg;
	const door = 'tool_import_files.import_files';
	const state = createImportRunState(cfg.filesData.length);
	const guards = createImportAccessGuards(ctx.principal, state, memberMemo, door);
	let firstWriteRun: FirstWriteRun | null = null;
	const runId = async (): Promise<number | null> =>
		firstWriteRun === null ? null : await firstWriteRun.ensure();
	const reportFileFailure = (name: string, error: unknown): string => {
		if (state.errors.length < IMPORT_FILES_FRAME_ERRORS) {
			console.warn(`[tool_import_files] ${name}:`, (error as Error)?.message ?? error);
		}
		return `${name}: ${importFileSentence(error)}`;
	};
	const ingest: ImportFileOps['ingest'] = async (tSec, tId, keyDir, tmpName, ext, origName) => {
		const args = await prepareIngestArgs(cfg, guards, spec, ctx.userId, {
			tSec,
			tId,
			keyDir,
			tmpName,
			ext,
		});
		const { nameKeysForQuality } = await import(
			'../../../src/core/media/tools/files_info_persist.ts'
		);
		const nameKeys = nameKeysForQuality(spec, cfg.customTargetQuality);
		const res = await ingestAndPersist(args, {
			originalFileName: origName,
			nameKeys,
			bulkProcessId: runId,
		});
		recordDerivativeErrors(state.errors, origName, res);
	};
	const ops: ImportFileOps = {
		...createImportOpsBase(cfg, ctx, guards, runId, () => firstWriteRun?.current() ?? null),
		ingest,
		reportFileFailure,
		assertHeadroom: async (sTipo, explicitId) => {
			const table = await getMatrixTableFromTipo(sTipo);
			if (table === null) return;
			const confirmedLargeRaise = largeRaiseConfirmed(
				ctx.principal,
				ctx.options[CONFIRM_LARGE_RAISE_OPTION],
			);
			await assertExplicitIdHeadroom(table, sTipo, explicitId, {
				door: 'tool_import_files.import_files',
				confirmedLargeRaise,
			});
		},
		createHost: (_sTipo, id, opts, kind) =>
			kind === 'fresh'
				? createSectionRecord(sectionTipo, ctx.userId, new Date(), undefined, {
						bulkProcessId: opts.bulkProcessId,
					})
				: kind === 'planned-enum'
					? createSectionRecord(sectionTipo, ctx.userId, new Date(), id, {
							conflictTolerant: true,
							bulkProcessId: opts.bulkProcessId,
						})
					: createSectionRecord(sectionTipo, ctx.userId, new Date(), id, {
							conflictTolerant: true,
							bulkProcessId: opts.bulkProcessId,
						}),
		addPortalChild: async (pTipo, pSection, hostId, pTarget, run) => {
			const access = toolAddNewElementAccess(ctx.principal, 'tool_import_files');
			const base = buildPortalChildSaveArgs(ctx, pTipo, pSection, hostId, pTarget, access);
			return requireCreatedPortalChildId(
				await saveComponentData({ ...base, bulkProcessId: run }),
				pSection,
				pTipo,
			);
		},
	};
	const label = `Import files: ${cfg.filesData.length} file(s) into ${sectionTipo}`;
	await withRunMintedOnFirstWrite(
		() => createBulkProcessRecord(sectionTipo, ctx.userId, { bulkLabel: label }),
		async (run) => {
			firstWriteRun = run;
			try {
				await runImportBatch(cfg, state, ops);
			} finally {
				firstWriteRun = null;
				state.bulkProcessId = run.current();
			}
		},
	);
	if (state.imported > 0) {
		try {
			const { clearTemporalScratch } = await import(
				'../../../src/core/section/record/temporal_store.ts'
			);
			await clearTemporalScratch(ctx.userId, 'tool_import_files');
		} catch (error) {
			reportDegraded('tool_import_files', 'scratch_clear_failed', error);
		}
	}
	return buildImportResponse(ctx, nameMode, cfg.filesData.length, state);
}

function buildImportResponse(
	ctx: ToolActionContext,
	nameMode: string,
	totalFiles: number,
	state: ReturnType<typeof createImportRunState>,
): ToolResponse {
	const summary = buildImportSummary(
		nameMode,
		state.filesProcessed,
		totalFiles,
		state.imported,
		state.errors.length,
	);
	return ok(
		{
			summary,
			errors: state.errors,
			imported: state.imported,
			bulk_process_id: state.bulkProcessId,
		},
		{ requestId: toolRequestId(ctx) },
	);
}

/** The per-file errors one progress frame carries (the tail; `errors_total` counts them all). */
const IMPORT_FILES_FRAME_ERRORS = 20;

/** A failed file's report sentence: the vetted operator sentence, else the code's wire sentence. */
function importFileSentence(error: unknown): string {
	const typed = toDedaloError(error);
	return typed.publicMessage ?? wireMessage(typed);
}

/** A multi-target match whose staged source is not on disk: the file's own refusal. */
function stagedFileMissing(fileName: string): DedaloError {
	return new DedaloError('tool.target_not_found', {
		coordinates: { tool: 'tool_import_files' },
		message: `import_files: staged file for '${fileName}' is missing`,
		publicMessage: `The uploaded file '${fileName}' is no longer staged — upload it again`,
	});
}

/**
 * `files_data`, BOUNDED (RCZ-009) — read the same way by the request-time gate
 * (importFilesTargets, before the job forks) and the handler. One list of the
 * request, so the request's own list law holds: past SERVER_REQUEST_MAX_ARRAY
 * entries it is refused `request.budget_exceeded`, and its entries are charged
 * to the request budget before any is judged. Not an array: empty (refused as
 * missing by the handler).
 */
export function boundedFilesData(options: Record<string, unknown>): ImportFileData[] {
	const raw = options.files_data;
	const filesData = Array.isArray(raw) ? (raw as ImportFileData[]) : [];
	const { maxArray } = requestStructureLimits();
	if (filesData.length > maxArray) {
		throw requestBudgetExceeded('array', maxArray, 'tool_import_files.files_data');
	}
	chargeRequestBudget(filesData.length, 'tool_import_files.files_data');
	return filesData;
}

/** The ddo_map roles whose handling WRITES a component (setComponentsData +
 * the media ingest + the portal chain). `component_option` is the portal that
 * receives the add_new_element; `target_component` receives the file. */
const DDO_WRITE_ROLES: ReadonlySet<string> = new Set([
	'target_filename',
	'target_date',
	'input_component',
	'target_component',
	'component_option',
]);

/**
 * The WRITE TARGETS of an import_files request — what the 'targets' gate
 * authorizes (audit CARRY-08 / TOOLS-04). The handler writes into the sections
 * and components the CLIENT-SUPPLIED `tool_config.ddo_map` names (the role
 * writes of setComponentsData, the media component that receives the file, the
 * portal that receives the new locator and the section that portal creates
 * into), plus the caller pair and — when a file arrives pre-matched — the
 * matched record itself. A gate declared on `(options.section_tipo,
 * options.tipo)` alone authorized the caller's component and left every
 * ddo_map destination ungated. Read off the SAME keys the handler reads;
 * `'self'` is the caller section, exactly as the portal chain substitutes it.
 *
 * What cannot be named here, and is therefore authorized IN-HANDLER at the
 * point it is bound: a `component_option` portal with no `target_section_tipo`
 * resolves its target section from the ontology at run time
 * (portalTargetSectionTipo → assertPortalTargetWritable), and the RECORDS the
 * run writes into are mostly resolved at run time too — a filename's numeric
 * prefix (enumerate), a matcher hit (match / match_freename), a row created a
 * moment ago — so every one of them passes the save door's record-scope rule
 * (assertRecordWriteTarget) before the first write into it (importFiles
 * assertWritableRecord + setComponentsData). This extractor proves the PAIRS
 * and the EXPLICIT records; the handler proves the rest.
 */
export function importFilesTargets(options: Record<string, unknown>): WriteTarget[] {
	const callerSection = options.section_tipo;
	const callerId = Number(options.section_id ?? 0);
	const targets: WriteTarget[] = [
		{
			section_tipo: callerSection,
			tipo: options.tipo,
			...(Number.isInteger(callerId) && callerId > 0 ? { section_id: callerId } : {}),
		},
	];
	const toolConfig = (options.tool_config ?? {}) as {
		import_mode?: unknown;
		import_file_name_mode?: unknown;
		ddo_map?: unknown;
	};
	const ddoMap = (Array.isArray(toolConfig.ddo_map) ? toolConfig.ddo_map : []) as DdoMapEntry[];
	const sectionOf = (ddo: DdoMapEntry): unknown =>
		ddo.section_tipo === 'self' ? callerSection : ddo.section_tipo;
	for (const ddo of ddoMap) {
		if (ddo === null || typeof ddo !== 'object' || !DDO_WRITE_ROLES.has(String(ddo.role ?? ''))) {
			continue;
		}
		targets.push({ section_tipo: sectionOf(ddo), tipo: ddo.tipo });
		if (ddo.role === 'component_option' && ddo.target_section_tipo !== undefined) {
			targets.push({ section_tipo: ddo.target_section_tipo });
		}
	}
	// Pre-matched files (the matcher responses echoed back): in the match modes
	// the record lives in the target_component's section, otherwise it is the
	// caller section's record the handler resolves (importFiles' mode logic).
	const targetDdo = ddoMap.find((ddo) => ddo?.role === 'target_component');
	const importMode = String(toolConfig.import_mode ?? 'default');
	const nameMode = String(toolConfig.import_file_name_mode ?? 'default');
	const matchMode =
		targetDdo !== undefined &&
		(importMode === 'section' || importMode === 'section_resource') &&
		(nameMode === 'match' || nameMode === 'match_freename');
	// BOUNDED here, at the request, before the job forks (RCZ-009).
	const filesData = boundedFilesData(options);
	for (const file of filesData as { section_id?: unknown }[]) {
		if (file?.section_id == null) continue;
		targets.push(
			matchMode
				? { section_tipo: sectionOf(targetDdo), tipo: targetDdo.tipo, section_id: file.section_id }
				: { section_tipo: callerSection, section_id: file.section_id },
		);
	}
	return targets;
}

/**
 * The run-time half of the import_files gate: a `component_option` portal
 * without `target_section_tipo` resolves its target section from the ontology,
 * so the declarative extractor above cannot name it. Before the handler
 * creates a record there (the portal's add_new_element) and ingests the file
 * into `targetComponentTipo` on it, the caller must hold write on that section
 * AND on the pair — the same two checks the 'targets' gate would have run —
 * and the component must be a MEMBER of that section (RCD-50).
 */
export async function assertPortalTargetWritable(
	principal: Principal,
	targetSectionTipo: string,
	targetComponentTipo: string,
	memberMemo?: MemberMemo,
): Promise<void> {
	const sectionLevel = await getPermissions(principal, targetSectionTipo, targetSectionTipo);
	const pairLevel = await getPermissions(principal, targetSectionTipo, targetComponentTipo);
	if (sectionLevel < 2 || pairLevel < 2) {
		throw new DedaloError('perm.denied', {
			coordinates: { section_tipo: targetSectionTipo, tipo: targetComponentTipo, required: 2 },
			message: `import_files: no write grant on the portal target ${targetSectionTipo}/${targetComponentTipo}`,
		});
	}
	// And the media component must be one of the target section's (RCD-50) —
	// asked here, before the portal's child record is born.
	await assertImportedComponentMember(
		targetSectionTipo,
		targetComponentTipo,
		principal,
		undefined,
		memberMemo,
	);
}

export const tool: ToolServerModule = {
	name: 'tool_import_files',
	apiActions: {
		// Both matchers READ record data out of the TARGET section, which rides
		// inside the payload — so the gate is declared over the payload targets.
		get_media_section_match_from_souce: {
			permission: 'targets',
			minLevel: 1,
			targets: matchFromSourceTargets,
			handler: getMediaSectionMatchFromSource,
		},
		get_media_section_match: {
			permission: 'targets',
			minLevel: 1,
			targets: matchFreeNameTargets,
			handler: getMediaSectionMatch,
		},
		file_processor: { permission: 'section', minLevel: 2, handler: fileProcessor },
		// The write targets ride in the client's tool_config.ddo_map — the gate
		// is declared over THEM (importFilesTargets), not over the caller pair.
		import_files: {
			permission: 'targets',
			minLevel: 2,
			targets: importFilesTargets,
			handler: importFiles,
		},
	},
	backgroundRunnable: ['import_files'],
	// A bulk MEDIA import: it builds derivatives, so it spends the media budget
	// (PERF-11 lane declaration).
	backgroundLanes: { import_files: 'media' },
};
