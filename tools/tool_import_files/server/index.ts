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

import { copyFileSync, existsSync, rmSync } from 'node:fs';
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
import { getMediaFileDate, withDedaloTime } from '../../../src/core/media/file_date.ts';
import { sanitizeSegment, stagingDir } from '../../../src/core/media/ingest/add_file.ts';
import { ingestAndPersist } from '../../../src/core/media/ingest/ingest_and_persist.ts';
import { requireMediaSpec } from '../../../src/core/media/ingest/process_uploaded_file.ts';
import { resolveStagedName } from '../../../src/core/media/ingest/staged_files.ts';
import { resolveMediaToolContext } from '../../../src/core/media/tool_support.ts';
import { cropCoinPair } from '../../../src/core/media/tools/crop_coin_pair.ts';
import { resolveDataTipo } from '../../../src/core/ontology/alias.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	getTranslatableByTipo,
} from '../../../src/core/ontology/resolver.ts';
import { toolAddNewElementAccess } from '../../../src/core/relations/save.ts';
import { readComponentItems } from '../../../src/core/resolve/component_data.ts';
import { currentDataLang } from '../../../src/core/resolve/request_lang.ts';
import {
	bornInCurrentTransaction,
	createSectionRecord,
} from '../../../src/core/section/record/create_record.ts';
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
		// A staging dir/file we could not reach is the sweeper's job, not this
		// refusal's.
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

/** Marks a record born inside a file's transaction (forgotten if it rolls back). */
type Born = (sectionTipo: string, sectionId: number) => void;

/**
 * WHERE ONE FILE LANDS — its HOST record (import_files `planHost`). An EXISTING
 * one is bound and proven writable before anything is written; one the import
 * CREATES is PLANNED and created inside the file's transaction (RCZ-117: a
 * refused value leaves no host behind).
 */
type FileHost =
	| { kind: 'existing'; id: number }
	| {
			kind: 'planned';
			/** Inside the file's transaction (the run minted before it): create the host, answer its id. */
			create: (run: number | null, born: Born) => Promise<number>;
			/** After the commit: what the batch remembers of the host (a named group's id). */
			committed: (id: number) => void;
	  };

/** Where one unit's media lands: the host itself, or the portal child its transaction bore. */
interface MediaDestination {
	sectionTipo: string;
	sectionId: number;
}

/**
 * ONE UNIT OF AN IMPORTED FILE — the upload, or one output of a processor that
 * splits it — authorized and dated BEFORE the file's transaction (import_files
 * `runFile`): `write` runs inside it, `ingest` after it commits.
 */
interface FileUnit {
	/** The unit's own file name — the upload's, or the processor output's (its per-file error line). */
	fileName: string;
	/** Does the unit add a portal child (a birth: only the file's transaction may hold it)? */
	linksPortal: boolean;
	/** Inside the file's transaction: the portal add and the role writes onto the host. */
	write: (hostId: number, run: number | null, born: Born) => Promise<MediaDestination>;
	/**
	 * A unit that adds NO portal child, on an EXISTING host: authorize, rehearse and
	 * write with a lazy run instead (a unit that links a portal refuses it).
	 */
	writeRehearsed: (hostId: number) => Promise<MediaDestination>;
	/** After the commit: the media into its destination (disk work joins no transaction). */
	ingest: (destination: MediaDestination) => Promise<void>;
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

interface ImportFileData {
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

async function importFiles(ctx: ToolActionContext): Promise<ToolResponse> {
	const o = ctx.options;
	const toolConfig = (o.tool_config ?? {}) as {
		import_mode?: string;
		import_file_name_mode?: string | null;
		ddo_map?: DdoMapEntry[];
		/** file_processor_properties on the wire (PHP naming) — processor descriptors + custom_arguments. */
		file_processor?: unknown[];
	};
	const importMode = String(toolConfig.import_mode ?? 'default');
	const nameMode = String(toolConfig.import_file_name_mode ?? 'default');
	const ddoMap = Array.isArray(toolConfig.ddo_map) ? toolConfig.ddo_map : [];
	assertDdoMapBounded(ddoMap);
	const sectionTipo = String(o.section_tipo ?? '');
	const componentTipo = String(o.tipo ?? '');
	// NEVER `?? 0`: 0 is a real, structurally-valid section_id elsewhere in this
	// engine (concepts/section_id.ts), so silently defaulting a MISSING id to 0
	// does not fail loud — it addresses whatever record happens to sit at 0 (or,
	// worse, materializes a fresh one there). But ABSENT is legitimate here too:
	// a caller with no open record at all (the section-LIST "Add images" button
	// — `numisdata256`'s `button_import`) sends no section_id on purpose, because
	// its whole job is to CREATE a fresh record per file, same as `enumerate`/
	// `named`/the plain-default branch below already do. So this stays a
	// distinct three-state value (real id / absent / garbage) rather than a
	// boolean gate — `callerSectionId` is `null` for "no caller record", and
	// each call site below decides for itself whether that is fine (creating a
	// fresh destination) or a real error (writing onto "the calling record",
	// which requires one to exist).
	const rawCallerSectionId = o.section_id;
	const callerSectionIdIsAbsent =
		rawCallerSectionId === null || rawCallerSectionId === undefined || rawCallerSectionId === '';
	if (!callerSectionIdIsAbsent && !Number.isSafeInteger(Number(rawCallerSectionId))) {
		throw invalidRequest(
			`Invalid section_id (caller record address): ${JSON.stringify(rawCallerSectionId)}`,
		);
	}
	const callerSectionId: number | null = callerSectionIdIsAbsent
		? null
		: Number(rawCallerSectionId);
	const componentsTempData = (o.components_temp_data ?? []) as TempDataEntry[];
	const optionsKeyDir = String(o.key_dir ?? '');
	// The Quality selector's choice (render_tool_import_files.js :989). PHP
	// set_quality()'d the component with it before add_file; undefined ⇒ the
	// component's original tier. add_file validates it against the ladder.
	const customTargetQuality =
		typeof o.custom_target_quality === 'string' && o.custom_target_quality !== ''
			? o.custom_target_quality
			: undefined;
	const filesData = boundedFilesData(o);
	if (sectionTipo === '' || componentTipo === '' || filesData.length === 0) {
		throw invalidRequest('Missing section_tipo, tipo or files_data');
	}

	// Target media component: ddo_map role 'target_component' (PHP :818-827);
	// without a ddo_map, options.tipo is the media component (module contract).
	const targetDdoComponent = ddoMap.find((ddo) => ddo.role === 'target_component') ?? null;
	if (ddoMap.length > 0 && targetDdoComponent === null) {
		throw invalidRequest(
			'Invalid target_component. Role "target_component" is not defined in Ontology tool configuration properties.',
		);
	}
	const targetComponentTipo = String(targetDdoComponent?.tipo ?? componentTipo);
	const targetComponentModel = await getModelByTipo(targetComponentTipo);
	let spec: MediaTypeSpec;
	try {
		spec = requireMediaSpec(targetComponentModel ?? '');
	} catch (error) {
		throw new DedaloError('tool.unsupported_target', {
			cause: error,
			publicMessage: `'${targetComponentTipo}' is not a media component`,
			coordinates: { tipo: targetComponentTipo, model: targetComponentModel ?? '' },
		});
	}

	// THE MEMBERSHIP LAW, static half (RCD-50, import_files_members.ts): every
	// pair the request names whose section is known now — refused whole, before
	// the first file and before any record is created.
	// The memo carries every proven pair through the run (one walk per pair).
	const memberMemo: MemberMemo = new Set();
	await assertImportFilesMembers(
		{
			sectionTipo,
			componentTipo,
			ddoMap,
			importMode,
			nameMode,
			processorPortals: processorPortalTipos(filesData, toolConfig.file_processor ?? []),
		},
		ctx.principal,
		memberMemo,
	);

	// (No pre-flight refusal of translatable input_components: the
	// setComponentsData input_component branch now saves them per-lang from the
	// client payload. The old check rejected the ENTIRE batch before touching a
	// single file, which made the tool unusable with the shipped import form.)

	// Capture the request data language NOW, while still in request scope, and
	// thread it into every setComponentsData call (Rule 6) — the translatable
	// role writes must not read the ALS from a leaf on the background path.
	const dataLang = currentDataLang();

	// THE RECORD HALF OF THE GATE, IN-HANDLER (audit CARRY-08, record axis). The
	// declarative 'targets' gate (importFilesTargets) authorizes every
	// (section, component) pair the request names and the records it names
	// EXPLICITLY (files_data[].section_id, the caller record). But this handler
	// binds most of its destination records at RUN TIME — a filename's numeric
	// prefix in enumerate mode, a matcher hit in the match modes, a row created
	// a moment ago — and a request that could not spell a record id was never
	// scope-checked for it. So every record this run writes into passes the
	// save door's own rule (record_scope.ts assertRecordWriteTarget: a positive
	// id, inside the caller's scope; global admins unscoped) at the point it is
	// bound, BEFORE the first write into it. Memoized per run: one probe per
	// distinct record, not one per write.
	//
	// A record BORN IN THIS RUN (a fresh create, the portal's add_new_element)
	// is admitted without the probe, as the framework's own create rule admits a
	// create (security.ts scopeIfRecordTargeted: no prior record, no scope to
	// check — the section write grant is the whole authorization). Its
	// reachability afterwards is the birth defaults' business
	// (record_defaults.ts), not this handler's.
	const writableRecords = new Set<string>();
	const recordKey = (recordSectionTipo: string, recordSectionId: number): string =>
		`${recordSectionTipo}/${recordSectionId}`;
	const bornRecords = new Set<string>();
	const bornInThisRun = (recordSectionTipo: string, recordSectionId: number): void => {
		writableRecords.add(recordKey(recordSectionTipo, recordSectionId));
		bornRecords.add(recordKey(recordSectionTipo, recordSectionId));
	};
	/**
	 * UNDO a birth whose transaction ROLLED BACK (RCZ-117): the record does not
	 * exist, and its id goes back to the counter — a later create (another
	 * user's included) may take it. Left marked, that someone else's record would
	 * be admitted as born in this run: no scope probe (the 286fc181f9 race class).
	 */
	const forgetBirth = (recordSectionTipo: string, recordSectionId: number): void => {
		const key = recordKey(recordSectionTipo, recordSectionId);
		writableRecords.delete(key);
		bornRecords.delete(key);
		for (const component of writableComponents) {
			if (component.startsWith(`${key}/`)) writableComponents.delete(component);
		}
	};
	const assertWritableRecord = async (
		recordSectionTipo: string,
		recordSectionId: number,
	): Promise<void> => {
		const key = recordKey(recordSectionTipo, recordSectionId);
		if (writableRecords.has(key)) return;
		await assertRecordWriteTarget(
			recordSectionTipo,
			recordSectionId,
			ctx.principal,
			'tool_import_files.import_files',
		);
		writableRecords.add(key);
	};
	// THE WRITE DOOR PER COMPONENT (closure Step 3 req 10). assertWritableRecord
	// proves the RECORD (scope) at its binding point; the component this run
	// writes INTO that record — the media component, the portal that links the
	// new media record — is asked of the door as a triple: section floor, the
	// dd128-aware pair (the own-record downgrade needs the record), the scope. A
	// record born in this run has no prior state to scope: its pair is asked as
	// a section target (the create rule, `assertCreatableComponent`). Memoized
	// per (record, component).
	const writableComponents = new Set<string>();
	const door = 'tool_import_files.import_files';
	const assertWritableComponent = async (
		recordSectionTipo: string,
		recordSectionId: number,
		componentTipo: string,
	): Promise<void> => {
		const key = `${recordKey(recordSectionTipo, recordSectionId)}/${componentTipo}`;
		if (writableComponents.has(key)) return;
		if (bornRecords.has(recordKey(recordSectionTipo, recordSectionId))) {
			await assertCreatableComponent(recordSectionTipo, componentTipo);
		} else {
			// THE MEMBERSHIP LAW (RCD-50) at the write: a component bound at run time
			// (a processor's portal, the media target of a resolved portal) too.
			await assertImportedComponentMember(
				recordSectionTipo,
				componentTipo,
				ctx.principal,
				door,
				memberMemo,
			);
			await authorizeRecordAccess(
				ctx.principal,
				{
					section_tipo: recordSectionTipo,
					component_tipo: componentTipo,
					section_id: recordSectionId,
				},
				{ mode: 'write', level: 2, sectionFloor: 1, door },
			);
		}
		writableComponents.add(key);
	};
	/**
	 * The door for a component of a record CREATED in this run — born already, or
	 * planned for the file's transaction (`assertHostComponent`): the membership
	 * law, then the pair as a section target (no prior record, no scope to check).
	 */
	const assertCreatableComponent = async (
		recordSectionTipo: string,
		componentTipo: string,
	): Promise<void> => {
		await assertImportedComponentMember(
			recordSectionTipo,
			componentTipo,
			ctx.principal,
			door,
			memberMemo,
		);
		await authorizeSectionTarget(
			ctx.principal,
			{ section_tipo: recordSectionTipo, tipo: componentTipo },
			{ level: 2, door },
		);
	};

	const namedGroups = new Map<string, number>();
	// `imported` = total RECORDS created (a file_processor can turn one upload
	// into several — crop_50: 1 photo -> 2 portal-CHILD records on ONE host
	// record). `filesProcessed` = how many of `filesData` actually produced
	// something, which is what "N of TOTAL" in the summary must count — using
	// `imported` there read as "Imported 2 of 1", nonsensical for a single split
	// upload. Both are reported; they only diverge when a processor's output
	// count isn't 1:1.
	let imported = 0;
	let filesProcessed = 0;
	const errors: string[] = [];

	/**
	 * THE RUN (RCX-146): the batch is ONE dd800 bulk run — every record it
	 * creates and every component it saves carries the run's id, so
	 * `bulk_revert_process` undoes the import as a whole. Minted at the batch's
	 * FIRST write (bulk_run_registry.ts withRunMintedOnFirstWrite): a batch whose
	 * every file is skipped leaves no empty dd800 behind. `runId()` mints on the
	 * first call and must be asked OUTSIDE any transaction — so each write site
	 * asks it before its own transaction opens. The media write-back IS part of
	 * the run (owner ruling 2026-12-06): an upload is an audited user edit —
	 * persistUploadedMedia writes the save path's Time Machine row and the record
	 * chokepoint's obligations (files_info_persist.ts) — and asks `runId` only
	 * AFTER a successful ingest, so a successful media-only import into an
	 * existing record mints a run, and a failed ingest mints none.
	 */
	let firstWriteRun: FirstWriteRun | null = null;
	const runId = async (): Promise<number | null> =>
		firstWriteRun === null ? null : await firstWriteRun.ensure();

	/**
	 * Move one staged file into a target record's media component, AND record it
	 * on the record.
	 *
	 * (!) BOTH HALVES ARE REQUIRED. `processUploadedFile` only touches the DISK —
	 * add_file + derivatives + a files_info SCAN which it returns. Writing that
	 * scan onto the record is a separate call, and this importer used to skip it:
	 * the files landed in image/original, image/1.5MB and image/thumb while the
	 * matrix `media` key stayed NULL, so the record did not know its own files.
	 * tool_media_versions reported exactly that — `files_info_db: []` against
	 * three disk entries — and unlike component_av (re-scanned on every emit)
	 * an image has no read-time rescue, so the loss was permanent.
	 * PHP did persist here: process_uploaded_file → regenerate_component →
	 * update_component_data_files_info + save.
	 *
	 * The persist lives INSIDE this closure so both call sites — the multi-match
	 * copy loop and the default single-target path — are covered by construction.
	 */
	const ingest = async (
		targetSectionTipo: string,
		targetSectionId: number,
		keyDir: string,
		tmpName: string,
		extension: string,
		originalFileName: string,
	): Promise<void> => {
		// The media write lands on THIS record's media component: prove the record
		// writable (memoized — usually already done at the binding point) and the
		// component through the write door (req 10).
		await assertWritableRecord(targetSectionTipo, targetSectionId);
		await assertWritableComponent(targetSectionTipo, targetSectionId, targetComponentTipo);
		// The context is RE-RESOLVED per call (stored items read fresh), so importing
		// several files into the SAME record accumulates instead of each one clobbering
		// the last.
		const { identity, pathOpts } = await resolveMediaToolContext({
			component_tipo: targetComponentTipo,
			section_tipo: targetSectionTipo,
			section_id: targetSectionId,
		});
		// THE ingest door: ingest, persist, then the av transcode — the av build
		// claim released whatever throws (ingest_and_persist.ts).
		const { nameKeysForQuality } = await import(
			'../../../src/core/media/tools/files_info_persist.ts'
		);
		const result = await ingestAndPersist(
			{
				spec,
				identity,
				pathOpts,
				userId: ctx.userId,
				keyDir,
				tmpName,
				extension,
				quality: customTargetQuality,
			},
			{
				// The name the operator recognises. NOTE it is not always human-readable:
				// a dropzone row restored from the server listing carries the SANITIZED
				// staged name, because that is what the listing reports.
				originalFileName,
				// Provenance follows the tier the file landed in (PHP :778) — an import
				// into a non-original tier records no original_*/modified_* names.
				nameKeys: nameKeysForQuality(spec, customTargetQuality),
				// The media write-back is AUDITED and joins the batch's run (owner ruling
				// 2026-12-06): a run's revert undoes it, and a record the run bore is no
				// longer held by an unattributed media value. LAZY: asked only once the
				// ingest succeeded, so a failed ingest mints no empty run.
				bulkProcessId: runId,
			},
		);
		// A derivative failure is NOT an import failure: the original landed and
		// is now indexed by the persist above, so the file counts as imported and
		// the missing tiers can be rebuilt (tool_media_versions / repair). Report
		// it per file so the operator knows a tier is missing.
		//
		// Reported through the EXISTING `errors[]` — the ONE channel the panel
		// reads: render_tool_import_files.js:605-609 renders
		// `sse_response.data.errors` and nothing else, so a `warnings` field
		// would be dropped on the floor and the failure would be silent.
		for (const message of result.derivativeErrors) {
			errors.push(
				`${originalFileName || result.originalFileName}: imported, but a derivative could not be built — ${message}`,
			);
		}
	};

	/**
	 * WHERE ONE FILE LANDS — its HOST record, by the enumerate / named / default
	 * name-mode (PHP :916-1070) — resolved WITHOUT writing anything a refusal
	 * could leave behind. An EXISTING record (the caller's own, a pre-matched id,
	 * an enumerate id that exists, a named group an earlier file of the batch
	 * committed) is bound now. A record the import CREATES — the plain default
	 * (the section-LIST "Add images" button: a fresh record per file), a new named
	 * group, a free enumerate id — is PLANNED: created inside the file's
	 * transaction (`runFile`), so a value the save door refuses rolls the host
	 * back with the portal child and every role (RCZ-117, coordinator ruling
	 * 2026-12-17 after the owner's (b)). Shared by the ordinary path and the
	 * file_processor branch (crop_50 attaches both outputs to ONE host), so
	 * neither keeps a second, drifting copy of the resolution.
	 *
	 * Returns `null` when the file should be skipped (already pushed its own
	 * error) — either an incompatible mode combination, or `import_mode:
	 * 'default'` with no caller record to attach to (that mode's whole contract
	 * is "the CALLING record's own portal", PHP's `else` branch at :1141 — there
	 * is no fresh-record fallback for it, unlike every other mode here).
	 *
	 * An EXISTING host is PROVEN WRITABLE here (audit CARRY-08, the record axis):
	 * it is bound at RUN TIME, so no declarative gate could have named it, and
	 * every consumer of the id writes into it next. A planned host is admitted by
	 * the create rule — unless a concurrent create took its id first, which the
	 * transaction then probes like any existing record.
	 */
	const planHost = async (
		resolvedFileName: string,
		sectionIdHint: number | string | null | undefined,
	): Promise<FileHost | null> => {
		const existing = async (id: number): Promise<FileHost> => {
			await assertWritableRecord(sectionTipo, id);
			return { kind: 'existing', id };
		};
		if (
			ddoMap.length > 0 &&
			nameMode === 'enumerate' &&
			importMode !== 'section' &&
			importMode !== 'section_resource'
		) {
			// PHP :916-926: enumerate needs a section import mode.
			errors.push(
				`${resolvedFileName}: Incompatible import mode: '${importMode}' with import_file_name_mode: 'enumerate'. Ignored action`,
			);
			return null;
		}

		const parsedForResolve = parseFilename(resolvedFileName);
		if (ddoMap.length > 0 && importMode === 'default') {
			// PHP 'default' import_mode (:1132-1141): files go into the portal
			// on the CALLING record — no record is created per name mode, so a
			// missing caller here is a real error, not "create one instead".
			if (callerSectionId === null) {
				errors.push(
					`${resolvedFileName}: import_mode 'default' targets the calling record's own portal, but no caller section_id was provided`,
				);
				return null;
			}
			return existing(callerSectionId);
		}
		if (sectionIdHint != null) {
			return existing(Number(sectionIdHint)); // pre-matched
		}
		if (nameMode === 'enumerate' && parsedForResolve.section_id) {
			// PHP :1060-1070: the numeric prefix is the explicit section_id;
			// create_record() returns the existing id without duplicating.
			//
			// THE ID IS USER INPUT (RCX-230 / RCX-079): the shared record-id grammar
			// (1..INT4_MAX, digits only — '0', '000' are no record number), then the
			// counter headroom (explicit_id_guard.ts): a filename's digits may never
			// raise the section's counter by more than EXPLICIT_ID_MAX_GAP — the raise
			// is irreversible and an INT4_MAX one ends every later create.
			const explicitId = enumeratedRecordId(parsedForResolve.section_id);
			if (explicitId === null) {
				errors.push(
					`${resolvedFileName}: '${parsedForResolve.section_id}' is not a record number (1 to ${INT4_MAX}). Ignored file`,
				);
				return null;
			}
			const assertHeadroom = async (): Promise<void> => {
				const hostTable = await getMatrixTableFromTipo(sectionTipo);
				if (hostTable === null) return;
				await assertExplicitIdHeadroom(hostTable, sectionTipo, explicitId, {
					door: 'tool_import_files.import_files',
					// A global admin may confirm a large raise (large_raise_confirm.ts).
					confirmedLargeRaise: largeRaiseConfirmed(
						ctx.principal,
						ctx.options[CONFIRM_LARGE_RAISE_OPTION],
					),
				});
			};
			// Asked BEFORE the run is minted (outside any transaction, as the mint
			// must be): a refused id leaves no empty dd800 behind. The check inside
			// the create's transaction stays the authoritative one.
			await assertHeadroom();
			// Asked unlocked, before the mint (which must be outside any transaction);
			// the create's own answer stays the authority either way.
			const hostTable = await getMatrixTableFromTipo(sectionTipo);
			const exists =
				hostTable !== null && (await readMatrixRecord(hostTable, sectionTipo, explicitId)) !== null;
			if (!exists) {
				// A FREE id: the host is born in the file's transaction. BORN = THE
				// CREATE'S OWN ANSWER, never the existence read above (refuter-surviving,
				// closure Step 3 — the 286fc181f9 race class): a concurrent create may
				// take the free id first, this conflict-tolerant insert is then a no-op,
				// and the record is SOMEONE ELSE'S — so the row's xmin decides
				// (bornInCurrentTransaction), and a record not born here is probed for
				// scope like any existing one.
				return {
					kind: 'planned',
					create: async (run, born) => {
						await assertHeadroom();
						await createSectionRecord(sectionTipo, ctx.userId, new Date(), explicitId, {
							conflictTolerant: true,
							bulkProcessId: run,
						});
						// Non-null here: the create above refuses a section with no matrix table.
						const table = await getMatrixTableFromTipo(sectionTipo);
						if (
							table !== null &&
							(await bornInCurrentTransaction(table, sectionTipo, explicitId))
						) {
							born(sectionTipo, explicitId);
						} else {
							await assertWritableRecord(sectionTipo, explicitId);
						}
						return explicitId;
					},
					committed: () => {},
				};
			}
			// AN EXISTING RECORD IS NOT CREATED, so its create mints no run (review fold
			// d8173b887b #4: an existing record's create is no write). Its media write-back
			// asks the lazy run itself, after a successful ingest (owner ruling 2026-12-06:
			// the upload is an audited edit in the run). A record SEEN here that vanished
			// before the create and is BORN by it (no run was minted for it) is refused,
			// rolled back — never a birth outside the run. Gate: tool_import_files_bounds_native
			// 'a record deleted between the existence read and the create is refused'.
			await withTransaction(async () => {
				await assertHeadroom();
				await createSectionRecord(sectionTipo, ctx.userId, new Date(), explicitId, {
					conflictTolerant: true,
					// the run if an earlier file minted one — this create mints none: it
					// writes nothing, and a birth here is refused below
					bulkProcessId: firstWriteRun?.current() ?? null,
				});
				const table = await getMatrixTableFromTipo(sectionTipo);
				if (table !== null && (await bornInCurrentTransaction(table, sectionTipo, explicitId))) {
					throw new DedaloError('resource.conflict', {
						message: `record ${explicitId} was deleted while the import ran — import the file again`,
						publicMessage: `record ${explicitId} was deleted while the import ran — import the file again`,
						coordinates: { section_tipo: sectionTipo, section_id: explicitId },
					});
				}
			});
			return existing(explicitId);
		}
		if (nameMode === 'named') {
			const key = parsedForResolve.base_name || parsedForResolve.section_id || resolvedFileName;
			const grouped = namedGroups.get(key);
			if (grouped !== undefined) return existing(grouped);
			// The group's id is remembered only once its file COMMITTED: a file refused
			// by value takes its host with it, and the group's next file creates anew.
			return {
				kind: 'planned',
				create: (run, born) => createFreshHost(run, born),
				committed: (id) => namedGroups.set(key, id),
			};
		}
		// Plain default: a brand-new record per file — this is the branch the
		// section-LIST "Add images" button rides (import_mode 'section', no
		// name_mode, no caller record at all: each upload becomes its own record).
		return {
			kind: 'planned',
			create: (run, born) => createFreshHost(run, born),
			committed: () => {},
		};
	};

	/** Inside the file's transaction: a fresh host at the counter's next id, born into the run. */
	const createFreshHost = async (run: number | null, born: Born): Promise<number> => {
		const fresh = await createSectionRecord(sectionTipo, ctx.userId, new Date(), undefined, {
			bulkProcessId: run,
		});
		born(sectionTipo, fresh);
		return fresh;
	};

	/**
	 * The write door for a component of the HOST, asked BEFORE the file's
	 * transaction (req 10): the record's triple for an existing host; the create
	 * rule for a planned one (it has no id yet). `write` re-asks it on the record
	 * inside the transaction once the host has an id — memoized for an existing or
	 * a born host, the record's own rule for an id a concurrent create took.
	 */
	const assertHostComponent = async (
		host: FileHost,
		componentSectionTipo: string,
		componentTipo: string,
	): Promise<void> => {
		if (host.kind === 'existing') {
			await assertWritableComponent(componentSectionTipo, host.id, componentTipo);
			return;
		}
		await assertCreatableComponent(componentSectionTipo, componentTipo);
	};

	/** Does the ddo_map write a target_date role (its capture date must be read first)? */
	const writesTargetDate = ddoMap.some((ddo) => dataRoleOf(ddo) === 'target_date');

	/** The capture date a unit's role writes take, read BEFORE any transaction (RCZ-132). */
	const unitMediaDate = async (
		mediaFilePath: string,
		dates: Map<string, DdDate | null>,
	): Promise<DdDate | null | undefined> =>
		ddoMap.length > 0 && writesTargetDate
			? await mediaDateOf(mediaFilePath, targetComponentModel ?? '', dates)
			: undefined;

	/**
	 * ONE FILE IS ONE TRANSACTION (RCZ-117, owner ruling 2026-12-17 (b) and the
	 * coordinator's ruling of the same day on a created host). On the non-match
	 * paths the host record the import creates, the portal child, the host's
	 * locator and each role used to commit one by one: a role value the save door
	 * refused (judged only by the save on these paths) left the host, the child,
	 * the link and every earlier role behind, and a retry linked a second child.
	 * Now the host's creation and every unit's `write` — a processor that splits
	 * the upload contributes one unit per output — run in ONE transaction: a
	 * refusal rolls all of it back, and every birth it marked is forgotten
	 * (`forgetBirth`); a named group remembers its host only after the commit.
	 *
	 * What may NOT run inside a transaction is taken BEFORE it opens: the run (the
	 * first-write mint refuses inside one — the transaction always writes, a host
	 * or a portal child, so minting it up front is what the create did before) and
	 * each unit's capture date (`unitMediaDate`, at its preparation). A refusal
	 * inside rolls the file back but leaves the run, possibly empty: the
	 * first-write registry's stated contract (bulk_run_registry.ts
	 * withRunMintedOnFirstWrite). The media ingests run AFTER the commit: disk
	 * work cannot join a transaction. Every unit's ingest is TRIED, on both paths
	 * (review folds 4b6546be36, a8078fb694 — `ingestReported`): one failing does not
	 * leave its siblings' written records without media; each failure is its own
	 * error line, named by the unit's file. Answers how many ingests failed (each
	 * already reported).
	 *
	 * An EXISTING host whose units add no portal child births nothing: the
	 * transaction is skipped for the rehearsed path (`writeRehearsed`), so a role
	 * that finds its component filled mints no run.
	 */
	const runFile = async (
		host: FileHost,
		units: readonly FileUnit[],
		onIngested: () => void,
	): Promise<number> => {
		if (host.kind === 'existing' && units.every((unit) => !unit.linksPortal)) {
			let failed = 0;
			for (const unit of units) {
				const destination = await unit.writeRehearsed(host.id);
				if (!(await ingestReported(unit, destination))) failed += 1;
				else onIngested();
			}
			return failed;
		}
		const run = await runId();
		const births: [string, number][] = [];
		const born: Born = (tipo, id) => {
			births.push([tipo, id]);
			bornInThisRun(tipo, id);
		};
		let hostId = 0;
		const written: { unit: FileUnit; destination: MediaDestination }[] = [];
		try {
			await withTransaction(async () => {
				hostId = host.kind === 'existing' ? host.id : await host.create(run, born);
				for (const unit of units) {
					written.push({ unit, destination: await unit.write(hostId, run, born) });
				}
			});
		} catch (error) {
			for (const [tipo, id] of births) forgetBirth(tipo, id);
			throw error;
		}
		if (host.kind === 'planned') host.committed(hostId);
		let failed = 0;
		for (const { unit, destination } of written) {
			if (!(await ingestReported(unit, destination))) failed += 1;
			else onIngested();
		}
		return failed;
	};

	/** One unit's ingest; a failure is reported as its own line (named by the unit's file), never thrown. */
	const ingestReported = async (
		unit: FileUnit,
		destination: MediaDestination,
	): Promise<boolean> => {
		try {
			await unit.ingest(destination);
			return true;
		} catch (error) {
			reportFileFailure(unit.fileName, error);
			return false;
		}
	};

	/**
	 * THE FILE'S SENTENCE, never `.message` (RCZ-152): a raw fs error names absolute
	 * server paths, and a DedaloError's `message` is LOG-ONLY. The thrower's vetted
	 * operator sentence when it wrote one, else the code's wire sentence — the import
	 * tools' one rule (MARC21 / Zotero reports). The log keeps the original — the
	 * first few per run (a batch of a thousand cheap failures must not become a
	 * thousand log writes).
	 */
	const reportFileFailure = (name: string, error: unknown): void => {
		if (errors.length < IMPORT_FILES_FRAME_ERRORS) {
			console.warn(`[tool_import_files] ${name}:`, (error as Error)?.message ?? error);
		}
		errors.push(`${name}: ${importFileSentence(error)}`);
	};

	/**
	 * Create + link ONE media record through `portalTipo` on the host — the
	 * add_new_element relation hook (relations/save.ts) inside the TM-audited
	 * saveComponentData (PHP :1217-1232). Runs inside the file's transaction
	 * (`runFile`), so `run` was minted before it opened. Answers the born record's
	 * id; a failed create aborts the batch (PHP :1220-1227).
	 */
	const addPortalChild = async (
		portalTipo: string,
		portalSectionTipo: string,
		hostSectionId: number,
		portalTarget: string,
		run: number | null,
	): Promise<number> => {
		const save = await saveComponentData({
			componentTipo: portalTipo,
			sectionTipo: portalSectionTipo,
			sectionId: hostSectionId,
			lang: 'lg-nolan',
			changedData: [{ action: 'add_new_element', id: null, value: portalTarget }],
			userId: ctx.userId,
			principal: ctx.principal,
			// T0-2 / D3 REVISED: the portal create is a TOOL's — the server-minted
			// access asks the SECTION level + target_sections, not the New button.
			toolCreateAccess: toolAddNewElementAccess(ctx.principal, 'tool_import_files'),
			// the new media record is born into the run (bulk revert removes it)
			bulkProcessId: run,
		});
		const created = (save as { ok: boolean; created_section_id?: number }).created_section_id;
		if (!save.ok || created == null) {
			throw new DedaloError('record.save_failed', {
				coordinates: {
					tool: 'tool_import_files',
					section_tipo: portalSectionTipo,
					tipo: portalTipo,
				},
				message: `Error on create portal children: ${save.message}`,
			});
		}
		return created;
	};

	/**
	 * Prepare ONE staged file for its host (the component_option portal chain +
	 * the ddo_map role writes + the ingest) — the unit every non-matcher file
	 * becomes, authorized and dated BEFORE the file's transaction (`runFile`).
	 *
	 * Factored out of the main loop so a `file_processor` that SPLITS one upload
	 * into several files (crop_50: one photo -> obverse + reverse) can prepare one
	 * unit per output, exactly as if each output had been uploaded directly —
	 * without duplicating the portal logic a second time.
	 *
	 * `componentOption` is the ORIGINAL file entry's `component_option`
	 * (pre-matched routing), reused unchanged for every output of a
	 * processor-split file — the routing choice was made once, by the operator,
	 * for the upload as a whole. Answers `null` when the file is skipped (its
	 * error already pushed).
	 */
	const prepareResolvedUnit = async (
		resolvedFileName: string,
		resolvedTmpName: string,
		resolvedExtension: string,
		resolvedKeyDir: string,
		host: FileHost,
		componentOption: string | undefined,
		dates: Map<string, DdDate | null>,
	): Promise<FileUnit | null> => {
		/** The authorized portal that will receive the new media record (null: the host itself). */
		let portal: { tipo: string; sectionTipo: string; target: string } | null = null;
		if (ddoMap.length > 0 && importMode !== 'section_resource') {
			// PORTAL-LINKING chain (PHP :1108-1251): the component_option ddo
			// is the portal that receives the new media record's locator.
			let portalDdo: DdoMapEntry;
			if (importMode === 'section') {
				const optionTipo = String(componentOption ?? '');
				const found = ddoMap.find(
					(ddo) => ddo.role === 'component_option' && ddo.tipo === optionTipo,
				);
				if (found === undefined) {
					// PHP :1113-1122 skips the file. (TS checks BEFORE the host is
					// created — a planned host is created only in the file's transaction —
					// so a config error leaves no orphan row: deliberate improvement over PHP.)
					errors.push(
						`${resolvedFileName}: empty target_ddo for role "component_option" and tipo "${optionTipo}"`,
					);
					return null;
				}
				// 'self' placeholder substitution (PHP :1128-1130).
				portalDdo = found.section_tipo === 'self' ? { ...found, section_tipo: sectionTipo } : found;
			} else {
				// PHP 'default' import_mode: the CALLING component is the portal.
				portalDdo = { tipo: componentTipo, section_tipo: sectionTipo };
			}
			const portalTipo = String(portalDdo.tipo ?? '');
			const portalSectionTipo = String(portalDdo.section_tipo ?? '');
			// The portal receives the locator ON THE HOST, whose id is an address in
			// the caller's section only — a component_option ddo declared in another
			// section would write a record of THAT section at the same number.
			// Refused per file (a configuration error).
			if (portalSectionTipo !== sectionTipo) {
				errors.push(
					`${resolvedFileName}: component_option '${portalTipo}' lives in '${portalSectionTipo}', not in the caller section '${sectionTipo}'`,
				);
				return null;
			}
			const portalTarget =
				portalDdo.target_section_tipo ??
				(await portalTargetSectionTipo(portalTipo, portalSectionTipo));
			if (portalTarget == null || portalTarget === '') {
				throw new DedaloError('tool.unsupported_target', {
					coordinates: { tool: 'tool_import_files', tipo: portalTipo },
					message: `cannot resolve the portal target section for '${portalTipo}' (no target_section_tipo and no resolvable request_config)`,
				});
			}
			// The ontology-resolved target is the one section the declarative
			// gate could not see (importFilesTargets) — authorize it HERE, before
			// the record is created in it. Runs on the declared form too: cheap
			// (cached), and it keeps the handler honest if the extractor drifts.
			await assertPortalTargetWritable(
				ctx.principal,
				portalTarget,
				targetComponentTipo,
				memberMemo,
			);
			// The portal on the HOST is written (the new locator): the write door (req 10).
			await assertHostComponent(host, portalSectionTipo, portalTipo);
			portal = { tipo: portalTipo, sectionTipo: portalSectionTipo, target: portalTarget };
		} else {
			// The media lands on the HOST itself: its media component, asked before
			// anything of the file is written (the ingest re-asks it, memoized).
			await assertHostComponent(host, sectionTipo, targetComponentTipo);
		}

		// The role writes run BEFORE the media move (PHP order :1254-1285), the
		// staged file still in place for the target_date capture read.
		const mediaFilePath = join(
			stagingDir(ctx.userId, resolvedKeyDir),
			sanitizeSegment(resolvedTmpName),
		);
		const mediaDate = await unitMediaDate(mediaFilePath, dates);
		const roleOptions = (
			hostId: number,
			destination: MediaDestination,
		): SetComponentsDataOptions => ({
			ddoMap,
			sectionTipo,
			sectionId: hostId,
			targetSectionTipo: destination.sectionTipo,
			targetSectionId: destination.sectionId,
			currentFileName: resolvedFileName,
			mediaFilePath,
			mediaDate,
			targetComponentModel: targetComponentModel ?? '',
			componentsTempData,
			userId: ctx.userId,
			principal: ctx.principal,
			dataLang,
			memberMemo,
		});
		const linked = portal;
		return {
			fileName: resolvedFileName,
			write: async (hostId, run, born) => {
				let destination: MediaDestination = { sectionTipo, sectionId: hostId };
				if (linked !== null) {
					await assertWritableComponent(linked.sectionTipo, hostId, linked.tipo);
					const child = await addPortalChild(
						linked.tipo,
						linked.sectionTipo,
						hostId,
						linked.target,
						run,
					);
					born(linked.target, child);
					destination = { sectionTipo: linked.target, sectionId: child };
				}
				if (ddoMap.length > 0) {
					await setComponentsData({ ...roleOptions(hostId, destination), bulkProcessId: run });
				}
				return destination;
			},
			linksPortal: linked !== null,
			// No portal on an existing host: nothing is born, so the run stays LAZY (a
			// role that finds its component filled must mint none). The roles are
			// authorized, then their VALUES judged by the save door in a rolled-back
			// rehearsal — as the match modes do — so a refused value leaves no earlier
			// role behind (RCZ-117); only then written, each save minting the run
			// right before it lands.
			writeRehearsed: async (hostId) => {
				if (linked !== null) throw portalUnitNotRehearsable(resolvedFileName);
				const destination: MediaDestination = { sectionTipo, sectionId: hostId };
				if (ddoMap.length === 0) return destination;
				const inputs = { ...roleOptions(hostId, destination), bulkProcessId: runId };
				const writes = await authorizeRoleWrites(inputs);
				await rehearseRoleWrites([{ writes, inputs }]);
				await persistRoleWrites(writes, inputs);
				return destination;
			},
			ingest: (destination) =>
				ingest(
					destination.sectionTipo,
					destination.sectionId,
					resolvedKeyDir,
					resolvedTmpName,
					resolvedExtension,
					resolvedFileName,
				),
		};
	};

	/**
	 * Prepare ONE processor output as a new child through a SPECIFIC portal, on
	 * the HOST — never a fresh top-level record of its own. This is the exact PHP
	 * crop_50 behaviour (:139-171): `component_portal->add_new_element` called
	 * once per `custom_arguments` destination — which is why "splitting a photo"
	 * reads as filling two portals on ONE record: two new portal-CHILD records,
	 * never new top-level rows.
	 *
	 * The host is NOT always the caller's own record — `planHost` resolved it
	 * before the processor ran: opening an existing record's own Other-images
	 * field uses that record directly, but the section-LIST "Add images" button
	 * (no caller record at all) PLANS a fresh host per photo, created in the
	 * file's transaction with both crop outputs' children. Passing
	 * `callerSectionId` straight through — an earlier version — produced an
	 * unaddressable `section_id: 0` record: a portal write with no real host.
	 *
	 * ROLE-WRITE SOURCING (PHP crop_50 parity): `sourceFileName`/`sourceFilePath`
	 * are the ORIGINAL upload's name and staged path, not the output file's —
	 * PHP fed `$file_name`/`$file_data` into set_components_data for every crop
	 * child (crop_50.php :255-272), so the target_filename role records the name
	 * the OPERATOR uploaded (which is what the matchers match on) and the
	 * target_date role reads the capture date from the original bytes. The crop
	 * output's own name (`resolvedFileName`) is used ONLY for the media file's
	 * recorded human name, exactly like PHP's set_media_file `name`.
	 *
	 * Deliberately NOT `prepareResolvedUnit`: that one chooses the portal
	 * (component_option) — a decision this path never makes, because the
	 * processor already named the exact portal.
	 */
	const preparePortalUnit = async (
		resolvedFileName: string,
		resolvedTmpName: string,
		resolvedExtension: string,
		resolvedKeyDir: string,
		portalComponentTipo: string,
		host: FileHost,
		sourceFileName: string,
		sourceFilePath: string,
		dates: Map<string, DdDate | null>,
	): Promise<FileUnit> => {
		const portalTarget = await portalTargetSectionTipo(portalComponentTipo, sectionTipo);
		if (portalTarget == null || portalTarget === '') {
			throw new DedaloError('tool.unsupported_target', {
				coordinates: { tool: 'tool_import_files', tipo: portalComponentTipo },
				message: `cannot resolve the portal target section for '${portalComponentTipo}' (no resolvable request_config)`,
			});
		}
		// Same in-handler authorization as the ordinary portal chain: this target
		// section is resolved from the ontology at run time — and here the portal
		// is named by the PROCESSOR (crop_50's custom_arguments), which the
		// declarative extractor sees even less of. Authorize before creating.
		await assertPortalTargetWritable(ctx.principal, portalTarget, targetComponentTipo, memberMemo);
		// The processor's portal on the HOST — the write door's triple (req 10).
		await assertHostComponent(host, sectionTipo, portalComponentTipo);
		const mediaDate = await unitMediaDate(sourceFilePath, dates);
		return {
			fileName: resolvedFileName,
			write: async (hostId, run, born) => {
				await assertWritableComponent(sectionTipo, hostId, portalComponentTipo);
				const created = await addPortalChild(
					portalComponentTipo,
					sectionTipo,
					hostId,
					portalTarget,
					run,
				);
				born(portalTarget, created);
				if (ddoMap.length > 0) {
					await setComponentsData({
						ddoMap,
						sectionTipo,
						sectionId: hostId,
						targetSectionTipo: portalTarget,
						targetSectionId: created,
						currentFileName: sourceFileName,
						mediaFilePath: sourceFilePath,
						mediaDate,
						targetComponentModel: targetComponentModel ?? '',
						componentsTempData,
						userId: ctx.userId,
						principal: ctx.principal,
						dataLang,
						memberMemo,
						bulkProcessId: run,
					});
				}
				return { sectionTipo: portalTarget, sectionId: created };
			},
			linksPortal: true,
			writeRehearsed: async () => {
				throw portalUnitNotRehearsable(resolvedFileName);
			},
			ingest: (destination) =>
				ingest(
					destination.sectionTipo,
					destination.sectionId,
					resolvedKeyDir,
					resolvedTmpName,
					resolvedExtension,
					resolvedFileName,
				),
		};
	};

	/**
	 * The records ONE file matches in the match modes: the id the client
	 * pre-matched (through the matcher actions), else the matcher's hits —
	 * relation-driven from the source record its numeric prefix names ('match'),
	 * or by free name ('match_freename'). Both matchers are SCOPED to the caller
	 * (RCY-338 / RCY-382): an out-of-scope record is never a hit, so its id can
	 * never reach a refusal sentence. A client-named id is the client's own
	 * input: it is proven writable like every hit, by `authorizeMatchedFile`.
	 */
	const matchedTargetIds = async (
		preMatched: number | string | null | undefined,
		match: {
			parsedSectionId: string | null | undefined;
			fileName: string;
			targetSectionTipo: string;
			filenameTipo: string;
		},
	): Promise<number[]> => {
		if (preMatched != null) return [Number(preMatched)];
		const { fileName, targetSectionTipo, filenameTipo } = match;
		if (nameMode === 'match') {
			const source = { sectionTipo, sectionId: Number(match.parsedSectionId) };
			return matchFromSource(source, targetSectionTipo, fileName, filenameTipo, ctx.principal);
		}
		return matchFreeName(fileName, filenameTipo, targetSectionTipo, ctx.principal);
	};

	/**
	 * EVERY WRITE ONE MATCHED FILE WILL CAUSE, asked before its first copy or
	 * ingest (RCY-177) — per target: the record (scope, assertWritableRecord),
	 * the media component the ingest writes (the door's triple,
	 * assertWritableComponent) and EVERY role write of the ddo_map
	 * (`authorizeRoleWrites`: section routing, membership, the caller record
	 * the caller-section roles need, the door's triple). Then the role VALUES,
	 * every target's, judged by the save door in a rolled-back rehearsal
	 * (`rehearseRoleWrites`, review fold): a form value the model refuses used
	 * to be refused by the save AFTER target 1's ingest. The media used to be
	 * ingested into target 1 before target 1's role writes were asked; a refused
	 * role then reported the file as failed with its media and a dd800 run already
	 * on target 1 — and a retry imported it twice. Writes nothing, mints no run.
	 */
	const authorizeMatchedFile = async (
		plan: readonly MultiMatchCopyStep[],
		targetSectionTipo: string,
		stagedOriginalPath: string,
	): Promise<DdDate | null | undefined> => {
		// The capture date, read ONCE for the file and outside any transaction
		// (RCZ-132): every target's rehearsal and real write share it.
		const fileDate = ddoMap.some((ddo) => dataRoleOf(ddo) === 'target_date')
			? await mediaDateOf(stagedOriginalPath, targetComponentModel ?? '', new Map())
			: undefined;
		const rehearsals: RoleRehearsal[] = [];
		for (const step of plan) {
			const { targetSectionId } = step;
			await assertWritableRecord(targetSectionTipo, targetSectionId);
			await assertWritableComponent(targetSectionTipo, targetSectionId, targetComponentTipo);
			const writes = await authorizeRoleWrites({
				ddoMap,
				sectionTipo,
				sectionId: callerSectionId,
				targetSectionTipo,
				targetSectionId,
				principal: ctx.principal,
				dataLang,
				memberMemo,
			});
			rehearsals.push({
				writes,
				inputs: { ...matchedRoleInputs(step.fileName, stagedOriginalPath), mediaDate: fileDate },
			});
		}
		await rehearseRoleWrites(rehearsals);
		return fileDate;
	};

	/** What one matched target's role saves read (the rehearsal's and the real one's). */
	const matchedRoleInputs = (fileName: string, stagedOriginalPath: string): RoleWriteInputs => ({
		currentFileName: fileName,
		mediaFilePath: stagedOriginalPath,
		targetComponentModel: targetComponentModel ?? '',
		componentsTempData,
		userId: ctx.userId,
		bulkProcessId: runId,
	});

	// Live progress + cooperative cancellation. `import_files` runs under the
	// background executor (backgroundRunnable below), which supplies both
	// publishProgress and signal; a direct call has neither, so both are
	// optional here. Frame keys are the ones the client's compound_msg reads
	// verbatim (render_tool_import_files.js:597-620) — msg / counter / total /
	// total_ms / current_time / errors. `current_time` is the PER-FILE ms: the
	// panel averages it over a rolling window to estimate time remaining, so
	// it must be one file's cost, NOT the elapsed total.
	const publish = ctx.publishProgress;
	const totalFiles = filesData.length;
	const runStartedAt = Date.now();
	let counter = 0;
	// THROTTLED (RCZ-009): every frame rewrites the job's pfile and reaches every
	// subscriber, so a run of cheap-failing files published per file was
	// O(files × errors) synchronous serialization. A frame goes at most every
	// IMPORT_FILES_PROGRESS_THROTTLE_MS, the last file's always; it carries the
	// error COUNT and a bounded tail, never the whole list (the terminal report
	// carries the list — bounded by files_data's own bound).
	let lastPublishAt = Number.NEGATIVE_INFINITY;
	const publishSettled = (fileName: string, fileStartedAt: number): void => {
		const now = Date.now();
		const last = counter >= totalFiles;
		if (!last && now - lastPublishAt < IMPORT_FILES_PROGRESS_THROTTLE_MS) return;
		lastPublishAt = now;
		publish?.({
			msg: `Importing ${fileName}`,
			counter,
			total: totalFiles,
			total_ms: now - runStartedAt,
			current_time: now - fileStartedAt,
			file: fileName,
			errors: errors.slice(-IMPORT_FILES_FRAME_ERRORS),
			errors_total: errors.length,
		});
	};
	let bulkProcessId: number | null = null;

	await withRunMintedOnFirstWrite(
		() =>
			createBulkProcessRecord(sectionTipo, ctx.userId, {
				bulkLabel: `Import files: ${filesData.length} file(s) into ${sectionTipo}`,
			}),
		async (run) => {
			firstWriteRun = run;
			try {
				await importEveryFile();
			} finally {
				firstWriteRun = null;
				bulkProcessId = run.current();
			}
		},
	);

	async function importEveryFile(): Promise<void> {
		for (const file of filesData) {
			// ONE EVENT-LOOP TURN PER FILE (RCZ-009): a file that fails before any I/O
			// (an unsafe key_dir, an unknown processor) awaits nothing, so a batch of
			// them ran as one synchronous block — Stop, the lane deadline and every
			// other request waited for the whole batch.
			await nextFileTurn();
			// Cancellation is checked at the loop boundary: a file is imported whole
			// or not at all, so an abort never leaves a half-ingested record behind.
			if (ctx.signal?.aborted) {
				errors.push(`Import cancelled after ${counter} of ${totalFiles} files`);
				break;
			}
			const fileStartedAt = Date.now();
			counter++;
			// The client's display name arrives URI-encoded (tool_import_files.js
			// applies encodeURI; PHP applied rawurldecode here). Decode defensively:
			// a name containing a bare '%' is not a valid escape sequence and must
			// survive untouched. Declared OUTSIDE the try so the `finally` progress
			// frame and the error message can both name the file.
			const rawName = String(file.name ?? '');
			let fileName: string;
			try {
				fileName = decodeURIComponent(rawName);
			} catch {
				fileName = rawName;
			}
			try {
				const keyDir = String(file.key_dir ?? optionsKeyDir);
				// The STAGED name is not the client name: it is SERVER-ASSIGNED
				// (upload.ts claimStagedName). Anything outside [A-Za-z0-9_.-] became
				// '_', so 'DSC 001.jpg' / 'María.jpg' / 'photo (1).jpg' are on disk
				// under a different name — and two names that sanitize alike are kept
				// apart with a '-1', '-2' … suffix, which no transform can reproduce.
				// service_dropzone echoes the server's tmp_name back into files_data;
				// resolveStagedName takes it when present and falls back to the legacy
				// transform otherwise, REFUSING (throwing, reported as this file's
				// error) rather than guessing when suffixed candidates exist.
				const tmpName = resolveStagedName(
					stagingDir(ctx.userId, keyDir),
					fileName,
					typeof file.tmp_name === 'string' ? file.tmp_name : null,
				);
				const parsed = parseFilename(fileName);
				// Extension resolution. parseFilename implements the PHP IMPORT-NAME
				// grammar, whose extension group is `[a-zA-Z]{3,4}` — ALPHA ONLY. That
				// grammar exists to split section_id / base_name / letter for the
				// matching modes; it is NOT a media-extension parser, and using it as
				// the only source made every digit-bearing extension resolve to '' —
				// so .mp4, .mp3, .jp2, .3gp and .m4v (the dominant AV formats) each
				// died with 'Invalid media extension (empty)'.
				// Order: the server-staged extension (authoritative — the receiver
				// sniffed the magic bytes against it), then the grammar, then a plain
				// last-dot split as the honest fallback.
				const lastDot = fileName.lastIndexOf('.');
				const plainExtension = lastDot > 0 ? fileName.slice(lastDot + 1).toLowerCase() : '';
				const extension = String(file.extension ?? parsed.extension ?? plainExtension ?? '');

				// Per-file named-processor selection (SEC-053: allowlist, only a
				// REGISTERED name runs). A processor that splits one upload into
				// several files (crop_50) reports them as `outputs`. An output that
				// names its own `portalComponentTipo` (crop_50 does, from
				// custom_arguments) is added through THAT portal on the calling
				// record via `preparePortalUnit` — no new top-level record. An output
				// with no portal tipo falls back to `prepareResolvedUnit`, the
				// ordinary component_option path, for a future processor that
				// transforms a file without also choosing its destination. Every
				// output is a unit of the ONE file transaction (`runFile`).
				if (file.file_processor) {
					const processorName = String(file.file_processor);
					const processor = getFileProcessor(processorName);
					if (processor === null) {
						errors.push(
							`${fileName}: file_processor '${processorName}' is not a registered processor`,
						);
						continue;
					}
					// Resolve the host BEFORE running the processor — the same
					// enumerate/named/create-fresh resolution an ordinary file goes
					// through. crop_50's two outputs need ONE real host to attach their
					// portals to; using the raw, possibly-absent `callerSectionId` here is
					// what produced an unaddressable `section_id: 0` record when this
					// tool was launched with no caller record at all (the section-LIST
					// "Add images" button). A host the import CREATES does not exist yet:
					// it is born in the file's transaction with the outputs' children, so
					// the processor is told no id (it only produces files — FileProcessor).
					const host = await planHost(fileName, file.section_id);
					if (host === null) continue; // planHost already logged why
					const sourcePath = join(stagingDir(ctx.userId, keyDir), sanitizeSegment(tmpName));
					const outcome = await processor({
						file_name: fileName,
						file_path: sourcePath,
						user_id: ctx.userId,
						key_dir: keyDir,
						section_tipo: sectionTipo,
						section_id: host.kind === 'existing' ? host.id : null,
						tool_config: toolConfig,
						// PHP naming (options->file_processor_properties): the button's OWN
						// tool_config.file_processor array, carrying this processor's
						// custom_arguments — a SEPARATE field from tool_config on the wire,
						// kept that way here too rather than folded into tool_config.
						file_processor_properties: toolConfig.file_processor ?? [],
						custom_target_quality: customTargetQuality ?? null,
						components_temp_data: componentsTempData,
					});
					if (!outcome.ok || outcome.outputs === undefined || outcome.outputs.length === 0) {
						errors.push(
							`${fileName}: ${outcome.message || `file_processor '${processorName}' produced no output`}`,
						);
						continue;
					}
					const dates = new Map<string, DdDate | null>();
					const units: FileUnit[] = [];
					for (const output of outcome.outputs) {
						const unit =
							output.portalComponentTipo !== undefined
								? await preparePortalUnit(
										output.fileName,
										output.tmpName,
										extension,
										keyDir,
										output.portalComponentTipo,
										host,
										// Role writes read the ORIGINAL upload (PHP crop_50
										// parity): target_filename records the operator's name,
										// target_date reads the source bytes' capture date.
										fileName,
										sourcePath,
										dates,
									)
								: await prepareResolvedUnit(
										output.fileName,
										output.tmpName,
										extension,
										keyDir,
										host,
										file.component_option,
										dates,
									);
						if (unit !== null) units.push(unit);
					}
					let producedAny = false;
					let failedIngests = 0;
					if (units.length > 0) {
						failedIngests = await runFile(host, units, () => {
							imported += 1;
							producedAny = true;
						});
					}
					if (producedAny) {
						filesProcessed += 1;
					} else if (failedIngests === 0) {
						// (a failed ingest already reported its own line)
						errors.push(
							`${fileName}: file_processor '${processorName}' produced no importable output`,
						);
					}
					continue;
				}

				// ── match / match_freename: matcher-driven multi-target copy loop
				// (PHP :934-1051) ───────────────────────────────────────────────
				if (
					targetDdoComponent !== null &&
					(importMode === 'section' || importMode === 'section_resource') &&
					(nameMode === 'match' || nameMode === 'match_freename')
				) {
					// NO caller-record guard here. Matching resolves its target BY
					// FILENAME, so the mode runs without an open record — and the
					// record-scope probe on every hit is what must speak first, before
					// any write and before any other complaint (a caller the operator
					// cannot reach is a refusal, not a configuration note). A
					// caller-section role write with no caller record is refused by
					// destinationSectionIdFor — in the preflight below, before any write.
					const targetSectionTipo = String(targetDdoComponent.section_tipo ?? '');
					const targetFilenameDdo = ddoMap.find(
						(ddo) => ddo.role === 'target_filename' && ddo.section_tipo === targetSectionTipo,
					);
					const filenameTipo = String(targetFilenameDdo?.tipo ?? '');
					const matches = await matchedTargetIds(file.section_id, {
						parsedSectionId: parsed.section_id,
						fileName,
						targetSectionTipo,
						filenameTipo,
					});
					const plan = buildMultiMatchCopyPlan(matches, fileName, tmpName);
					// EVERY WRITE THE FILE WILL CAUSE, ASKED BEFORE THE FIRST COPY OR
					// INGEST (RCY-177): a file is imported whole or not at all, so one
					// refused target — its record, its media component, any of its role
					// writes — refuses the whole file before anything of it lands.
					const stagedOriginalPath = join(stagingDir(ctx.userId, keyDir), sanitizeSegment(tmpName));
					// The staged source must exist before the copy loop: a copy of a missing
					// one threw the filesystem's own text (RCZ-152), naming server paths.
					if (plan.length > 1 && !existsSync(stagedOriginalPath)) throw stagedFileMissing(fileName);
					const fileDate = await authorizeMatchedFile(plan, targetSectionTipo, stagedOriginalPath);

					for (const step of plan) {
						if (!step.isLast) {
							// Copy the staged file so the original survives for the next
							// target (PHP :991-1008); the LAST ingest consumes the original.
							const dir = stagingDir(ctx.userId, keyDir);
							copyFileSync(
								join(dir, sanitizeSegment(tmpName)),
								join(dir, sanitizeSegment(step.tmpName)),
							);
						}
						await ingest(
							targetSectionTipo,
							step.targetSectionId,
							keyDir,
							step.tmpName,
							extension,
							fileName,
						);
						await setComponentsData({
							ddoMap,
							sectionTipo,
							sectionId: callerSectionId,
							targetSectionTipo,
							targetSectionId: step.targetSectionId,
							// PHP file_data['file_path'] stays the ORIGINAL staged file for
							// every target; on the LAST step the ingest above has already
							// consumed it → the date read skips (PHP-identical ordering).
							// The others reuse the ONE read made before the rehearsal (RCZ-132);
							// the last one is the consumed original's null, without a read.
							...matchedRoleInputs(step.fileName, stagedOriginalPath),
							mediaDate: step.isLast ? null : fileDate,
							// the run, spelled at the call (bulk_process_id census reads the call's arguments)
							bulkProcessId: runId,
							principal: ctx.principal,
							dataLang,
							memberMemo,
						});
					}
					// A zero-match file ingests nothing (plan is empty): report it as a
					// per-file note instead of silently counting a no-op as imported.
					if (plan.length === 0) {
						errors.push(`${fileName}: no target record matched`);
					} else {
						imported += 1;
						filesProcessed += 1;
					}
					continue;
				}

				// ── enumerate / named / default: resolve the destination record,
				// portal chain, role writes and ingest ──────────────────────────
				const host = await planHost(fileName, file.section_id);
				if (host === null) continue; // planHost already logged why
				const unit = await prepareResolvedUnit(
					fileName,
					tmpName,
					extension,
					keyDir,
					host,
					file.component_option,
					new Map(),
				);
				if (unit === null) continue; // its error already pushed
				await runFile(host, [unit], () => {
					imported += 1;
					filesProcessed += 1;
				});
			} catch (error) {
				reportFileFailure(fileName, error);
			} finally {
				// Publish AFTER the file settles (in `finally`, so a failed file still
				// advances the counter — otherwise the bar stalls on the first error),
				// throttled and bounded (publishSettled).
				publishSettled(fileName, fileStartedAt);
			}
		}
	}
	// CONSUME the staging form (WC-079). The "Values" the operator typed have
	// now been written into real records, so the scratch rows must go or the
	// NEXT batch silently inherits this run's metadata.
	//
	// Server-side, on the code path that actually consumed them — not a client
	// hook. That is what makes it survive a closed tab, and what gives
	// tool_import_marc21 / tool_import_zotero the same behaviour without either
	// of them growing an on_done handler they never had.
	//
	// Best effort, and only when something was ACTUALLY imported. `ok:true` is
	// not success here — this handler answers it for a run where every single
	// file failed (each per-file error is collected into `errors` and the loop
	// carries on), so clearing on it would wipe the form after a run that wrote
	// nothing and leave the operator retyping it.
	if (imported > 0) {
		try {
			const { clearTemporalScratch } = await import(
				'../../../src/core/section/record/temporal_store.ts'
			);
			await clearTemporalScratch(ctx.userId, 'tool_import_files');
		} catch (error) {
			console.warn('[tool_import_files] scratch clear failed:', (error as Error).message);
		}
	}
	// The record-count aside only appears when it would say something the "N of
	// TOTAL" phrase doesn't already: a 1:1 run (the overwhelming common case)
	// never shows "(1 record created)" noise, but a crop_50 run reads "Imported
	// 1 of 1 (1 record created)" -> "(2 records created)", not "Imported 2 of 1".
	const recordCountNote =
		imported !== filesProcessed ? ` (${imported} record${imported === 1 ? '' : 's'} created)` : '';
	// Per-file failures are PAYLOAD: the batch never aborts on one file.
	return ok(
		{
			summary: `OK. Imported ${filesProcessed} of ${filesData.length} (${nameMode} mode)${recordCountNote}${errors.length > 0 ? ' with errors' : ''}.`,
			errors,
			imported,
			// the run to revert the whole import by (null: nothing was written)
			bulk_process_id: bulkProcessId,
		},
		{ requestId: toolRequestId(ctx) },
	);
}

/** Progress frames of one import_files run: at most one per this many ms (the last always). */
const IMPORT_FILES_PROGRESS_THROTTLE_MS = 200;

/** The per-file errors one progress frame carries (the tail; `errors_total` counts them all). */
const IMPORT_FILES_FRAME_ERRORS = 20;

/** A failed file's report sentence: the vetted operator sentence, else the code's wire sentence. */
function importFileSentence(error: unknown): string {
	const typed = toDedaloError(error);
	return typed.publicMessage ?? wireMessage(typed);
}

/** Resolve on a macrotask — one event-loop turn between two files (RCZ-009). */
function nextFileTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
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
