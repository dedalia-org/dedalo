/**
 * tool_import_rdf — the EXECUTOR: applies the operation list the mapping plan
 * (rdf_import_plan.ts) derived from a remote RDF graph and the external
 * ontology, into the caller record and the records it links to.
 *
 * The port of v6 `tool_import_rdf::get_resource_to_dd_object` (search-or-create
 * through `get_resource_match`, `set_data_into_component`, `create_new_resource`),
 * on the engine's own doors, with the v6 write defects fixed rather than ported:
 *
 *   - NEVER OVERWRITES (v6 `set_data_into_component` only filled an empty value,
 *     but its relation branch wrote a bare locator in place of the list). A
 *     literal is written only when its language slice is EMPTY; an IRI is
 *     appended unless that IRI is already stored (any lang); a locator is
 *     appended through the relation INSERT LAW (dedup by address, read grant on
 *     the target, selection cap). Every write is an `appendImport` save
 *     (append_merge.ts), so even a value written concurrently between the
 *     emptiness read and the save is kept beside, never replaced. A single-choice
 *     model (select/radio — its descriptor REFUSES append) is written with a plain
 *     replace only when it holds nothing at all.
 *   - FIND BEFORE CREATE (v6 `get_resource_match` glued the value into a raw SQO
 *     string). A linked resource is found by its identifier through the engine's
 *     own code lookup (`findSectionIdByCode` — the search assembler, a byte-exact
 *     second read, ambiguity refused), scoped to the importing principal. A term
 *     no record holds by its own identifier is looked up by its EQUIVALENTS (the
 *     IRIs its fetched document writes into the match component — skos:exactMatch
 *     on the live mapping; decision 2026-10-02, `matchTerm`): ONE record holding
 *     any is the term (linked, its own identifier appended), several are a
 *     conflict (nothing linked or created). Only an identifier no visible record
 *     carries, directly or through an equivalent, creates one. A resource with NO
 *     identifier is never created: it could never be found again, and every run
 *     would add another copy. An INTERMEDIATE record (v6 `create_new_resource`,
 *     the ddo_map branch — creators → person → URI) is found among the records
 *     the target already links to, by walking the ddo_map path down to the
 *     resource's identifier; v6 answered null for an existing one and so skipped
 *     its children — here it is bound, and its children run. A term's lookup
 *     runs UNDER ITS CLAIM (RCD-22, `claimTermIdentifiers`): the value claim
 *     lock of every identifier the plan's terms name, taken first in the IRI's
 *     transaction, sorted — two concurrent imports linking one new term create
 *     ONE record.
 *   - EVERY WRITE ASKS THE WRITE DOOR, as the importing principal: an existing
 *     record's component through `authorizeRecordAccess` (section floor, the
 *     dd128-aware pair, the write scope — `assertRecordWriteTarget` — of a record
 *     the run bound at run time); a create through `authorizeSectionTarget` at the
 *     section (and at the match component, so a record is never born without the
 *     identifier that finds it again), the new record's components at the pair. A
 *     refused write is SKIPPED and reported; it never aborts the IRI.
 *   - THE TARGET CHECK FIRST (rdf_import_prune.ts): a link into a section its
 *     component does not target — an ontology node mapping the wrong section —
 *     is skipped with that reason before anything is found, fetched or created.
 *     Then THE MEMBERSHIP CHECK (rdf_import_membership.ts, RCD-50): an op whose
 *     component is not a member of its record's section is skipped the same way
 *     (`request.invalid_data`) — the write door cannot see it (a global admin
 *     holds level 3 on every tipo).
 *   - ONE TRANSACTION PER IRI, ONE SAVEPOINT PER OP. A partial failure is
 *     partial: an op the engine REFUSES (a caller/permission/conflict error —
 *     `relation.insert_refused`, `perm.denied`, `request.invalid_data`,
 *     `resource.conflict` …) rolls back to its savepoint and is a skip with its
 *     code; every op naming the record it failed to bind is skipped as depending
 *     on it; the rest commits. The groups that must stay atomic are one op: a
 *     find_or_create with its identifier write, an intermediate with the op
 *     that completes its path — and a born record whose identifier write is
 *     SKIPPED rather than thrown is refused all the same (`writeIdentity`,
 *     `tool.rdf_identifier_unwritable`): a record born without what finds it
 *     again would be re-created by every run. A term created by its own op
 *     STAYS when the separate link to it is refused (a selection cap, a term not
 *     selectable, the read grant — off_target never gets that far): it is a
 *     complete authority record, found again by the next run, reverted with the
 *     run's dd800. A FAULT (internal.*, a database error that is no refusal, a
 *     save answered `ok:false`) rolls the whole IRI back and is reported; the
 *     run continues with the next IRI.
 *   - ONE dd800 BULK PROCESS PER RUN (`createBulkProcessRecord`, shared with the
 *     mapped-record executor), minted LAZILY by the first write or create: every
 *     TM row and every birth carries it, so a wrong import is revertable as one
 *     operation; a run that changes nothing (a re-run) mints none.
 *
 * The operation list is DATA the plan builder produces with no database access;
 * this module trusts none of it beyond its shape: tipos go through the write
 * door's grammar, languages through the install's declared set, records through
 * the search and the scope. The op's `model` is re-read from the ontology,
 * never taken from the plan.
 */

import { chargeRequestBudget } from '../../../src/core/api/request_budget.ts';
import { getComponentModel, getImportAppendPolicy } from '../../../src/core/components/registry.ts';
import { compareLocators, type Locator } from '../../../src/core/concepts/locator.ts';
import {
	type MatrixJsonbColumn,
	type MatrixRecord,
	readMatrixRecord,
} from '../../../src/core/db/matrix.ts';
import { readMatrixKeyForUpdate } from '../../../src/core/db/matrix_write.ts';
import {
	acquireNodeLock,
	acquireValueClaimLock,
	withSavepoint,
	withTransaction,
} from '../../../src/core/db/postgres.ts';
import { wireMessage } from '../../../src/core/errors/convert.ts';
import { DedaloError, isDedaloError, spec } from '../../../src/core/errors/dedalo_error.ts';
import { type ReportIssue, reportIssue } from '../../../src/core/errors/report_issue.ts';
import { resolveDataTipo } from '../../../src/core/ontology/alias.ts';
import {
	getColumnNameByModel,
	getMatrixTableFromTipo,
	getModelByTipo,
	savesInRequestLang,
} from '../../../src/core/ontology/resolver.ts';
import type { PendingParentItems } from '../../../src/core/relations/parent.ts';
import { filterItemsByLang, readComponentItems } from '../../../src/core/resolve/component_data.ts';
import { containsDedaloTag } from '../../../src/core/section/record/append_merge.ts';
import { createSectionRecord } from '../../../src/core/section/record/create_record.ts';
import {
	isInstalledDataLang,
	isJudgeableIriAppend,
	isJudgeableRelationAppend,
	judgeIriAppend,
	judgeRelationAppend,
	type SaveRequest,
	saveComponentData,
} from '../../../src/core/section/record/save_component.ts';
import type { Principal } from '../../../src/core/security/permissions.ts';
import {
	authorizeRecordAccess,
	authorizeSectionTarget,
	isRecordDoorRefusal,
} from '../../../src/core/security/write_door.ts';
import { withLazyLiveBulkRun } from '../../../src/core/tools/bulk_run_registry.ts';
import {
	type CodeLookupOptions,
	findSectionIdByCode,
	findSectionIdsByCodes,
	type ImportCodeTarget,
	itemAsText,
} from '../../../src/core/tools/import_code_lookup.ts';
import { createBulkProcessRecord } from '../../../src/core/tools/import_execute.ts';
import { IMPORT_MAX_RECORD_LOCKS } from '../../../src/core/tools/import_lock_bound.ts';
import { withEquivalents } from './rdf_import_equivalents.ts';
import { pruneWritable } from './rdf_import_membership.ts';
import {
	isWebIri,
	planBoundsRefusal,
	RDF_GEO_TAG,
	type RdfDdoStep,
	type RdfFindOrCreateOp,
	type RdfImportOp,
	type RdfImportPlan,
	type RdfIntermediateOp,
	type RdfLinkOp,
	type RdfPlanItem,
	type RdfSetOp,
	type RdfSkipOp,
	type RecordRef,
} from './rdf_import_plan.ts';
import { CALLER_KEY, dependsOn, inboundLinks } from './rdf_import_prune.ts';

// ---------------------------------------------------------------------------
// The request and the report
// ---------------------------------------------------------------------------

/** The record the tool was opened on: every plan's `{kind:'caller'}` target. */
export interface RdfCallerLocator {
	readonly section_tipo: string;
	readonly section_id: number;
}

export interface RdfWrittenEntry {
	section_tipo: string;
	section_id: number;
	component_tipo: string;
	lang: string;
	/** A short human rendering of what was added (never the stored bytes). */
	value_summary: string;
}

export interface RdfCreatedEntry {
	section_tipo: string;
	section_id: number;
	/** The identifier the record was created for (the resource IRI, the matched text). */
	label: string;
}

export interface RdfSkippedEntry {
	/** The component the op addressed ('' when the plan named none). */
	component_tipo: string;
	reason: string;
	/**
	 * The registry code of the refusal the op met (or, for a pruned link, would
	 * have met; for a dependent, the one its record met) — absent for a skip that
	 * is a fact, not a refusal ('already present', 'not empty in …').
	 */
	code?: string;
	/** The record the skipped op addressed, when it was resolved. */
	section_tipo?: string;
	section_id?: number;
}

/**
 * One IRI's outcome. A refused op is a `skipped` entry beside what the IRI did
 * write and create (its savepoint rolled back, the rest committed); `error` set
 * ⇒ an INTERNAL fault rolled the whole IRI back: `written`/`created`/`skipped`
 * are empty.
 */
export interface RdfIriReport {
	/** The plan's subject IRI. */
	iri: string;
	written: RdfWrittenEntry[];
	created: RdfCreatedEntry[];
	skipped: RdfSkippedEntry[];
	/** The rollback's cause as the error system's sentence (its thrown value is logged). */
	error: string | null;
	/** The rollback's cause itself, present only on a rolled-back IRI. */
	failure?: unknown;
	/** …and as the wire carries it: the registered body and the request id of its log line. */
	issue?: ReportIssue;
}

export interface RdfImportReport {
	/** The run's dd800 record (revert handle); null when nothing was written or created. */
	bulk_process_id: number | null;
	/** Flattened across every COMMITTED IRI, in plan order. */
	written: RdfWrittenEntry[];
	created: RdfCreatedEntry[];
	skipped: RdfSkippedEntry[];
	/** Per-IRI detail (including the rolled-back ones and why). */
	iris: RdfIriReport[];
}

export interface RdfImportRequest {
	caller: RdfCallerLocator;
	/** One per IRI, each applied in its own transaction, ops in order. */
	plans: readonly RdfImportPlan[];
	principal: Principal;
	/** The dd800 label; defaults to a sentence naming the caller record. */
	bulkLabel?: string;
	sourceFile?: string;
}

// ---------------------------------------------------------------------------
// Run state (per IRI, never module-level)
// ---------------------------------------------------------------------------

/** A record a ref resolved to; `born` ⇒ created inside THIS IRI's transaction. */
interface BoundRecord {
	section_tipo: string;
	section_id: number;
	born: boolean;
	/**
	 * A linked term matched by an EQUIVALENT ({@link bindMatch}): the record gains
	 * the term's own identifier and nothing else — every op that would write INTO
	 * it is withheld ({@link writableTarget}). Links TO it stand.
	 */
	byEquivalent?: true;
	/**
	 * A term CREATED by this IRI: the identifiers it is (its own and its
	 * equivalents, with their http/https twins) in its match component — what a
	 * later term of the same IRI is matched against before the ops that write
	 * them have run ({@link bornMatch}).
	 */
	identity?: { readonly component_tipo: string; readonly values: readonly string[] };
}

/**
 * An intermediate not created (yet): it is created only when an op COMPLETES its
 * path — see {@link applyIntermediate}. The ops on it that came first wait here.
 */
interface PendingIntermediate {
	readonly op: RdfIntermediateOp;
	readonly deferred: (RdfSetOp | RdfLinkOp)[];
}

/**
 * The run's dd800, minted LAZILY: by the first op that really writes or
 * creates (a re-run that changes nothing leaves no bulk record and no TM row
 * behind). The mint joins that op's savepoint, so a rollback of it — the op's
 * or the IRI's — takes the row with it and {@link forgetMint} forgets the id.
 */
interface LazyBulk {
	id: number | null;
	readonly caller: RdfCallerLocator;
	readonly userId: number;
	readonly label: string;
	readonly sourceFile: string | undefined;
	/** The live-run registration (bulk_run_registry withLazyLiveBulkRun). */
	readonly enter: (bulkId: number) => void;
	readonly leave: (bulkId: number) => void;
}

interface IriRun {
	principal: Principal;
	bulk: LazyBulk;
	/** Keyed by {@link refName}: the caller, and every find_or_create / intermediate key bound so far. */
	readonly refs: Map<string, BoundRecord>;
	/** Keyed by {@link keyName}: the intermediates waiting for the op that completes their path. */
	readonly pending: Map<string, PendingIntermediate>;
	/** Key → the refusal code of its op (rolled back to its savepoint): what names it is skipped. */
	failed: Map<string, string>;
	/** The terms whose turn passed without a record (reported where it was decided). */
	readonly unbound: Set<string>;
	/** Each record → the records that link it ({@link inboundLinks}). */
	readonly inbound: ReadonlyMap<string, readonly string[]>;
	report: RdfIriReport;
	/**
	 * The rows this IRI's transaction has read, by {@link rowKey} (RCY-052): finding
	 * an intermediate walks the target's links and each candidate's ddo_map path,
	 * and N intermediates re-read the same growing link list N times — N² record
	 * reads in one request. A row is read once and FORGOTTEN by every write into
	 * it ({@link forgetRow}), so a read still sees this transaction's own writes;
	 * a savepoint rollback restores the map with the rest of the run.
	 */
	readonly rows: Map<string, MatrixRecord | null>;
	/**
	 * The terms THIS IRI created, by `${section}\0${component}\0${identifier}` →
	 * their ids ({@link bornMatch}): looked up per identifier instead of a scan of
	 * every bound record per term.
	 */
	readonly born: Map<string, readonly number[]>;
	/**
	 * THE UNDO LOG (RCY-052): every change to `refs`, `pending`, a pending entry's
	 * `deferred`, `rows` and `born` pushes the step that reverts it. A savepoint's
	 * snapshot is the log's LENGTH; its restore replays the steps above it
	 * backwards. (It used to COPY refs and every pending list per op — the run's
	 * whole state once per op, N² for N ops.) Emptied after each top-level op:
	 * no savepoint encloses it any more.
	 */
	readonly undo: (() => void)[];
	/**
	 * THE STAGED APPENDS (RCY-052), by {@link fieldKey}: the relation items an op
	 * ACCEPTED into a field (judged where the op runs, under its savepoint — see
	 * {@link stageItems}) and that ONE save per field writes when every op has
	 * run ({@link flushStaged}). Saved op by op, each save wrote the field's whole
	 * growing array — its row, its Time Machine pair and their WAL: O(N²) bytes
	 * for the N links of one field. Every read of a field sees its staged items
	 * ({@link storedItems}); journaled like the rest of the run.
	 */
	readonly staged: Map<string, StagedField>;
}

/** One field's staged relation appends, in the order its ops accepted them. */
interface StagedField {
	readonly record: BoundRecord;
	readonly componentTipo: string;
	readonly items: RdfPlanItem[];
}

// ---------------------------------------------------------------------------
// Run state changes, journaled (see IriRun.undo)
// ---------------------------------------------------------------------------

/** Set `key` in one of the run's maps, journaling the value it replaces. */
function journalSet<V>(run: IriRun, map: Map<string, V>, key: string, value: V): void {
	const had = map.has(key);
	const previous = map.get(key) as V;
	map.set(key, value);
	run.undo.push(() => {
		if (had) map.set(key, previous);
		else map.delete(key);
	});
}

/** Delete `key` from one of the run's maps, journaling the value it held. */
function journalDelete<V>(run: IriRun, map: Map<string, V>, key: string): void {
	if (!map.has(key)) return;
	const previous = map.get(key) as V;
	map.delete(key);
	run.undo.push(() => map.set(key, previous));
}

/** Bind a ref (journaled). */
function bindRef(run: IriRun, name: string, record: BoundRecord): void {
	journalSet(run, run.refs, name, record);
}

/** An op waits for its pending intermediate (journaled: the list is cut back on restore). */
function deferOp(run: IriRun, pending: PendingIntermediate, op: RdfSetOp | RdfLinkOp): void {
	const length = pending.deferred.length;
	pending.deferred.push(op);
	run.undo.push(() => {
		pending.deferred.length = length;
	});
}

function rowKey(record: { section_tipo: string; section_id: number }): string {
	return `${record.section_tipo}\u0000${record.section_id}`;
}

function fieldKey(
	record: { section_tipo: string; section_id: number },
	componentTipo: string,
): string {
	return `${rowKey(record)}\u0000${componentTipo}`;
}

/** Stage `items` into the field (journaled: a rollback cuts the field back). */
function stage(
	run: IriRun,
	record: BoundRecord,
	componentTipo: string,
	items: RdfPlanItem[],
): void {
	const key = fieldKey(record, componentTipo);
	let field = run.staged.get(key);
	if (field === undefined) {
		field = { record, componentTipo, items: [] };
		journalSet(run, run.staged, key, field);
	}
	const staged = field;
	const length = staged.items.length;
	staged.items.push(...items);
	run.undo.push(() => {
		staged.items.length = length;
	});
}

/** The record's row as this transaction sees it — read once, until a write forgets it. */
async function cachedRow(
	run: IriRun,
	record: { section_tipo: string; section_id: number },
): Promise<MatrixRecord | null> {
	const key = rowKey(record);
	if (run.rows.has(key)) return run.rows.get(key) ?? null;
	const table = await getMatrixTableFromTipo(record.section_tipo);
	const row =
		table === null ? null : await readMatrixRecord(table, record.section_tipo, record.section_id);
	journalSet(run, run.rows, key, row);
	return row;
}

/** A write into the record: its cached row is stale (journaled — a rollback makes it right again). */
function forgetRow(run: IriRun, record: { section_tipo: string; section_id: number }): void {
	journalDelete(run, run.rows, rowKey(record));
}

/** The door name every grant/log line of this executor carries. */
const DOOR = 'tool_import_rdf.import';

/** The skip of an IRI that is not http(s). */
const UNSUPPORTED_IRI = 'unsupported IRI scheme (http/https only) — not written';

/**
 * The skip of an op that would write into a record a linked term was matched to
 * by an EQUIVALENT: that record only gains the term's own identifier (see
 * {@link bindMatch}), never the fetched term's other fields.
 */
export const RDF_EQUIVALENT_WITHHELD =
	'matched by an equivalent identifier — only its own identifier is added, not the fetched fields';

/** The map key of a RecordRef — the caller's can never collide with a plan key. */
function refName(ref: RecordRef): string {
	return ref.kind === 'caller' ? '\u0000caller' : `key:${ref.key}`;
}

function keyName(key: string): string {
	return refName({ kind: 'found_or_created', key });
}

/** A write the door refused (a level, the scope, a malformed address). */
function isRefusal(error: unknown): error is DedaloError {
	return isRecordDoorRefusal(error);
}

function skip(
	run: IriRun,
	componentTipo: string,
	reason: string,
	record?: BoundRecord,
	code?: string,
): void {
	const entry: RdfSkippedEntry = { component_tipo: componentTipo, reason };
	if (code !== undefined) entry.code = code;
	if (record !== undefined) {
		entry.section_tipo = record.section_tipo;
		entry.section_id = record.section_id;
	}
	run.report.skipped.push(entry);
}

/**
 * A link to `record`, its `type` LEFT to the save door, which derives it from the
 * component's own config_relation (RCZ-056): the ontology decides what kind of
 * link a mapped field holds, not the importer.
 */
function locatorTo(record: BoundRecord, componentTipo: string): RdfPlanItem {
	return {
		section_tipo: record.section_tipo,
		section_id: record.section_id,
		from_component_tipo: componentTipo,
	};
}

// ---------------------------------------------------------------------------
// The write door
// ---------------------------------------------------------------------------

/**
 * The door for ONE component of ONE record: a record born in this IRI's
 * transaction at the pair (nothing references it yet — the import_execute
 * posture); any other record — the caller, a found term — through
 * `authorizeRecordAccess` (section floor 1, the dd128-aware pair at 2, the
 * write scope). THROWS the door's refusal.
 */
async function authorizeWrite(
	principal: Principal,
	record: BoundRecord,
	componentTipo: string,
): Promise<void> {
	if (record.born) {
		await authorizeSectionTarget(
			principal,
			{ section_tipo: record.section_tipo, tipo: componentTipo },
			{ level: 2, door: DOOR },
		);
		return;
	}
	await authorizeRecordAccess(
		principal,
		{
			section_tipo: record.section_tipo,
			component_tipo: componentTipo,
			section_id: record.section_id,
		},
		{ mode: 'write', level: 2, sectionFloor: 1, door: DOOR },
	);
}

/** The refusal sentence, or null when the door admits the write. */
async function writeRefusal(
	principal: Principal,
	record: BoundRecord,
	componentTipo: string,
): Promise<string | null> {
	try {
		await authorizeWrite(principal, record, componentTipo);
		return null;
	} catch (error) {
		if (isRefusal(error)) return `not writable by the importer (${error.code})`;
		throw error;
	}
}

/**
 * The door for a CREATE in `sectionTipo`: the section at 2 (consultation-capped),
 * and — when the record is identified by a component — that component's pair at
 * 2: a record born without its identifier could never be found again, so the
 * next run would create a duplicate of it. Answers the refusal sentence or null.
 */
async function createRefusal(
	principal: Principal,
	sectionTipo: string,
	identifierTipo: string | null,
): Promise<string | null> {
	try {
		await authorizeSectionTarget(
			principal,
			{ section_tipo: sectionTipo },
			{ level: 2, door: DOOR },
		);
		if (identifierTipo !== null) {
			await authorizeSectionTarget(
				principal,
				{ section_tipo: sectionTipo, tipo: identifierTipo },
				{ level: 2, door: DOOR },
			);
		}
		return null;
	} catch (error) {
		if (isRefusal(error)) return `not created: refused (${error.code})`;
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Never overwrite: what of the incoming items may still be written
// ---------------------------------------------------------------------------

/**
 * The component's stored items on the record (empty when the record or key is
 * absent), through the IRI's row cache ({@link cachedRow}).
 */
async function storedItems(
	run: IriRun,
	record: { section_tipo: string; section_id: number },
	componentTipo: string,
	model: string,
): Promise<unknown[]> {
	// stored and staged data are keyed by the alias's TARGET (RDA-085)
	const dataTipo = await resolveDataTipo(componentTipo);
	const row = await cachedRow(run, record);
	const stored = row === null ? [] : (readComponentItems(row, dataTipo, model) ?? []);
	const staged = run.staged.get(fieldKey(record, dataTipo))?.items ?? [];
	return staged.length === 0 ? stored : [...stored, ...staged];
}

/** The incoming items left to write, or the reason none is. */
interface WritePlan {
	items: RdfPlanItem[];
	reason: string | null;
}

/** Is `item`'s address (section_tipo + section_id, the locator equality law) already stored? */
function isLinked(stored: readonly unknown[], item: RdfPlanItem): boolean {
	return stored.some(
		(candidate) =>
			typeof candidate === 'object' &&
			candidate !== null &&
			compareLocators(item as Locator, candidate as Locator, ['section_tipo', 'section_id']),
	);
}

/**
 * A relation column: only the locators not already linked (decided HERE, before
 * the save, so a re-run reaches no save — and mints no dd800 — for a link it
 * already made; the insert law dedups again at the save); a single-choice model
 * only fills an empty one.
 */
function relationWritePlan(
	model: string,
	stored: readonly unknown[],
	items: RdfPlanItem[],
): WritePlan {
	const singleChoice = typeof getImportAppendPolicy(model) === 'object';
	if (singleChoice && stored.length > 0) {
		return { items: [], reason: 'already set (single choice) — never overwritten' };
	}
	const fresh = items.filter((item) => !isLinked(stored, item));
	return fresh.length === 0
		? { items: [], reason: 'already present' }
		: { items: fresh, reason: null };
}

const iriOf = (item: unknown): string => String((item as { iri?: unknown }).iri ?? '').trim();

/**
 * An IRI component: append only the WEB IRIs (http/https — the plan's own rule,
 * re-checked here: a `javascript:` IRI from a remote document would be served
 * as a live link) not already stored in ANY language.
 */
function iriWritePlan(stored: readonly unknown[], items: RdfPlanItem[]): WritePlan {
	const web = items.filter((item) => isWebIri(iriOf(item)));
	if (web.length === 0) return { items: [], reason: UNSUPPORTED_IRI };
	const known = new Set(stored.map(iriOf));
	const fresh = web.filter((item) => !known.has(iriOf(item)));
	return fresh.length === 0
		? { items: [], reason: 'already present' }
		: { items: fresh, reason: null };
}

/** Any other literal: written only into an EMPTY language slice. */
async function literalWritePlan(
	componentTipo: string,
	model: string,
	lang: string,
	stored: unknown[],
	items: RdfPlanItem[],
): Promise<WritePlan> {
	// The slice the write would land in: a component that saves in the request
	// lang — translatable, or TRANSLITERABLE (with_lang_versions: an lg-nolan
	// base beside per-language versions) — is judged on THAT lang's slice only,
	// so a stored lg-ell version never blocks importing the lg-nolan base (and
	// vice versa). Every other literal stores one lg-nolan slice: the whole array.
	const slice = (await savesInRequestLang(componentTipo, model))
		? filterItemsByLang(stored, lang)
		: stored;
	return slice.length > 0
		? { items: [], reason: `not empty in ${lang} — never overwritten` }
		: { items, reason: null };
}

/**
 * THE NEVER-OVERWRITE DECISION IS TAKEN ON THE LOCKED ROW (RCD-40 twin). The
 * plan below fills only an EMPTY slice (a single choice only an empty one), and
 * the target may be a pre-existing record a curator is editing: an unlocked read
 * saw an uncommitted curator save as empty, the save then waited on the
 * curator's row lock and, once it committed, REPLACED the curator's choice (or
 * appended a remote value into the now-filled slice). `readMatrixKeyForUpdate`
 * holds the row to the IRI's COMMIT (and refuses outside a transaction — every
 * op runs inside the IRI's, so the lock cannot be silently lost); the items are
 * then decoded through the read chokepoint on the same connection, after the
 * lock — the version the save that follows is judged against. A vanished row
 * reads as empty: the save that follows refuses it.
 */
async function lockedStoredItems(
	run: IriRun,
	record: { section_tipo: string; section_id: number },
	componentTipo: string,
	model: string,
): Promise<unknown[]> {
	const table = await getMatrixTableFromTipo(record.section_tipo);
	const column = getColumnNameByModel(model);
	if (table === null || column === null) {
		throw new DedaloError('request.invalid_tipo', {
			coordinates: { tipo: componentTipo, section_tipo: record.section_tipo },
		});
	}
	const locked = await readMatrixKeyForUpdate(
		table,
		record.section_tipo,
		record.section_id,
		column as MatrixJsonbColumn,
		await resolveDataTipo(componentTipo),
	);
	if (locked === null) return [];
	// AFTER the lock: the committed version, never a row cached before it
	forgetRow(run, record);
	return storedItems(run, record, componentTipo, model);
}

async function writePlanFor(
	run: IriRun,
	record: BoundRecord,
	componentTipo: string,
	model: string,
	lang: string,
	items: RdfPlanItem[],
): Promise<WritePlan> {
	const stored = await lockedStoredItems(run, record, componentTipo, model);
	if (getColumnNameByModel(model) === 'relation') return relationWritePlan(model, stored, items);
	if (model === 'component_iri') return iriWritePlan(stored, items);
	return literalWritePlan(componentTipo, model, lang, stored, items);
}

/** Why the component cannot take a value at all, or null. */
function componentRefusal(model: string | null, lang: string): string | null {
	if (model === null || getComponentModel(model) === undefined) return 'unknown component';
	if (!isInstalledDataLang(lang)) return `language ${lang} is not installed`;
	return null;
}

// ---------------------------------------------------------------------------
// The save
// ---------------------------------------------------------------------------

/** A short human rendering of one item: its text, IRI, title or locator address. */
function itemSummary(item: RdfPlanItem): string {
	const text = item.value ?? item.iri ?? item.title;
	if (typeof text === 'string' || typeof text === 'number') return String(text);
	if (item.section_tipo !== undefined) {
		return `${String(item.section_tipo)}/${String(item.section_id)}`;
	}
	return JSON.stringify(item);
}

function valueSummary(items: readonly RdfPlanItem[]): string {
	const text = items.map(itemSummary).join(' | ');
	return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/** The plan's OWN geo tag (rdf_import_plan geoTagItem), bare or as one paragraph. */
function isPlanGeoTag(value: unknown): boolean {
	return value === RDF_GEO_TAG || value === `<p>${RDF_GEO_TAG}</p>`;
}

function carriesTag(item: RdfPlanItem): boolean {
	return typeof item.value === 'string' && containsDedaloTag(item.value);
}

/**
 * Why `items` may not be written as text: a value carrying Dédalo tag syntax
 * that is not the plan's own geo tag. Every other text is REMOTE (a label, a
 * definition from a third-party document), and a bracket tag in it would be
 * stored as a real tag — an index or reference naming any locator the document
 * chose. Null when every tag present is the geo tag.
 */
function tagRefusal(items: readonly RdfPlanItem[]): string | null {
	const foreign = items.some((item) => carriesTag(item) && !isPlanGeoTag(item.value));
	return foreign ? 'remote text carries Dédalo tag syntax — not written' : null;
}

/**
 * Whether the save is an APPEND merge. Not for a single-choice model (its
 * descriptor refuses append; reached only when it is empty), nor for the plan's
 * OWN geo tag (`[geo-n-1-1-data::data]`, the only tag that reaches the save —
 * tagRefusal): the text-paragraph merge refuses any tag — it cannot re-key one
 * — and would roll the whole IRI back. Both reach the save only for an EMPTY
 * slice (relationWritePlan / literalWritePlan, read inside this transaction), so
 * a plain `set_data` of that slice replaces nothing.
 */
function appendsInto(model: string, items: readonly RdfPlanItem[]): boolean {
	if (typeof getImportAppendPolicy(model) === 'object') return false;
	return !items.some((item) => isPlanGeoTag(item.value));
}

/**
 * The run's dd800 id, minting it now when this is the run's first write or
 * create — inside the op's savepoint (createBulkProcessRecord joins the IRI's
 * transaction), registered live right away.
 */
async function bulkId(run: IriRun): Promise<number> {
	const bulk = run.bulk;
	if (bulk.id !== null) return bulk.id;
	const minted = await createBulkProcessRecord(bulk.caller.section_tipo, bulk.userId, {
		bulkLabel: bulk.label,
		sourceFile: bulk.sourceFile,
	});
	bulk.enter(minted);
	bulk.id = minted;
	return minted;
}

/** A rollback removed the dd800 minted since `before` (null): forget it. */
function forgetMint(bulk: LazyBulk, before: number | null): void {
	if (before !== null || bulk.id === null) return;
	bulk.leave(bulk.id);
	bulk.id = null;
}

/**
 * The save itself, as an APPEND (never a replace) unless the model refuses
 * append — then a plain replace, reached only for an empty component. A refused
 * save (`ok:false`, a refusal the save door could not name) is THROWN as
 * `record.save_failed` — an INTERNAL fault: the whole IRI rolls back. A typed
 * refusal the save throws (`relation.insert_refused`, `perm.denied` …) rolls
 * back only the op's savepoint (see {@link applyIsolated}). Answers how many
 * items the append found already stored.
 */
async function saveItems(
	run: IriRun,
	record: BoundRecord,
	componentTipo: string,
	lang: string,
	items: RdfPlanItem[],
	model: string,
): Promise<number> {
	const append = appendsInto(model, items);
	const outcome = await saveComponentData({
		...saveRequestOf(run, record, componentTipo, lang, items),
		bulkProcessId: await bulkId(run),
		...(append ? { appendImport: true as const } : {}),
	});
	forgetRow(run, record);
	if (outcome.ok === false) throw saveFailed(record, componentTipo, outcome.message);
	return outcome.appendSkipped ?? 0;
}

/** The save of `items` into one field of `record`, as this run's principal. */
function saveRequestOf(
	run: IriRun,
	record: BoundRecord,
	componentTipo: string,
	lang: string,
	items: RdfPlanItem[],
): SaveRequest {
	return {
		componentTipo,
		sectionTipo: record.section_tipo,
		sectionId: record.section_id,
		lang,
		changedData: [{ action: 'set_data', id: null, value: items }],
		userId: run.principal.userId,
		principal: run.principal,
	};
}

/** A save the engine refused without a typed error: an INTERNAL fault (the whole IRI rolls back). */
function saveFailed(record: BoundRecord, componentTipo: string, why: string): DedaloError {
	return new DedaloError('record.save_failed', {
		message: `tool_import_rdf: ${record.section_tipo}/${record.section_id} ${componentTipo} refused: ${why}`,
		coordinates: { section_tipo: record.section_tipo, tipo: componentTipo },
	});
}

/**
 * An APPEND the save door can judge item by item (lg-nolan; a relation —
 * isJudgeableRelationAppend: no covered slot, no alias — or a component_iri —
 * isJudgeableIriAppend: no chokepoint key rule) is staged ({@link stageItems}); every other write is saved now
 * ({@link saveItems}). Answers how many items were already stored.
 */
async function writeOrStage(
	run: IriRun,
	record: BoundRecord,
	componentTipo: string,
	lang: string,
	items: RdfPlanItem[],
	model: string,
): Promise<number> {
	const stageable =
		lang === 'lg-nolan' &&
		appendsInto(model, items) &&
		(await isJudgeableAppend(record, componentTipo, model));
	if (stageable) return stageItems(run, record, componentTipo, items, model);
	await flushParentsBeforeTreeWrite(run, componentTipo);
	return saveItems(run, record, componentTipo, lang, items, model);
}

/** The models whose save writes a parent key (a children write writes each child's). */
const TREE_KEY_MODELS: ReadonlySet<string> = new Set([
	'component_relation_parent',
	'component_relation_children',
]);

/**
 * A write saved NOW that writes a parent key — a children link (children_write
 * sets each child's parent key), or a parent link out of the judge's scope (an
 * alias) — runs the chokepoint's cycle check against the DATABASE, where the
 * parent links this IRI staged are not yet. So every staged parent field is
 * written first ({@link flushField}) and taken off the stage, journaled: a
 * refused op's savepoint takes the writes back and the journal puts the items
 * back on the stage. A loop with a staged link is then the save's own refusal
 * at its op (`tree.cycle`, a skip), never a fault at the final flush.
 */
async function flushParentsBeforeTreeWrite(run: IriRun, componentTipo: string): Promise<void> {
	const model = await getModelByTipo(await resolveDataTipo(componentTipo));
	if (model === null || !TREE_KEY_MODELS.has(model)) return;
	for (const field of run.staged.values()) {
		if ((await getModelByTipo(field.componentTipo)) !== 'component_relation_parent') continue;
		await flushField(run, field);
		unstage(run, field);
	}
}

/** Take a written field's items off the stage (journaled: a rollback puts them back). */
function unstage(run: IriRun, field: StagedField): void {
	const items = field.items.splice(0);
	run.undo.push(() => {
		field.items.push(...items);
	});
}

/** A field the save door's verdict doors judge: a relation append, or a component_iri one. */
async function isJudgeableAppend(
	record: BoundRecord,
	componentTipo: string,
	model: string,
): Promise<boolean> {
	if (model === 'component_iri') return isJudgeableIriAppend(record.section_tipo, componentTipo);
	return isJudgeableRelationAppend(componentTipo);
}

/**
 * Judge an append where the op runs — the save door's own verdict
 * (judgeRelationAppend: its merge, its insert law, a parent link's rule and
 * cycle check over the staged links; judgeIriAppend for a component_iri: its
 * merge; a refusal THROWS the save's
 * typed error, so the op's savepoint takes it back exactly as a refused save)
 * — against the field as this IRI has it so far (stored + staged), and stage
 * what it accepts. Nothing is written here: {@link flushStaged} writes the
 * field ONCE. Answers how many items were already present.
 */
async function stageItems(
	run: IriRun,
	record: BoundRecord,
	componentTipo: string,
	items: RdfPlanItem[],
	model: string,
): Promise<number> {
	const existing = await rawFieldItems(run, record, componentTipo, model);
	const request = {
		...saveRequestOf(run, record, componentTipo, 'lg-nolan', items),
		appendImport: true as const,
	};
	const verdicts =
		model === 'component_iri'
			? await judgeIriAppend(request, existing)
			: await judgeRelationAppend(request, existing, stagedParentItems(run));
	const accepted = items.filter((_, index) => verdicts[index] === 'added');
	if (accepted.length > 0) stage(run, record, componentTipo, accepted);
	return verdicts.filter((verdict) => verdict === 'duplicate').length;
}

/**
 * The parent links this IRI has staged and not written yet, by node — the
 * cycle walk of a parent-link append reads them as stored (judgeRelationAppend),
 * so two staged links can never close a loop the final saves would meet.
 */
function stagedParentItems(run: IriRun): PendingParentItems {
	return (node, parentTipo) => run.staged.get(fieldKey(node, parentTipo))?.items ?? [];
}

/**
 * The field's items as the SAVE reads them under its lock — the raw key of the model's column
 * (holes kept: the cap counts them) — then its staged items. The judge's
 * baseline must be the final save's, item for item.
 */
async function rawFieldItems(
	run: IriRun,
	record: BoundRecord,
	componentTipo: string,
	model: string,
): Promise<unknown[]> {
	const row = await cachedRow(run, record);
	const column = getColumnNameByModel(model) ?? 'relation';
	const bag = (row?.columns as Record<string, Record<string, unknown> | null> | undefined)?.[
		column
	];
	const raw = bag?.[componentTipo];
	const stored = Array.isArray(raw) ? raw : [];
	const staged = run.staged.get(fieldKey(record, componentTipo))?.items ?? [];
	return [...stored, ...staged];
}

/**
 * Write every staged field — ONE append save per field, after every op ran,
 * inside the IRI's transaction (RCY-052). The save replays the sequence each op
 * was judged against, so its per-item verdicts must all be `added`: anything
 * else (or a refusal) is a FAULT, and the whole IRI rolls back.
 */
async function flushStaged(run: IriRun): Promise<void> {
	for (const field of run.staged.values()) await flushField(run, field);
}

async function flushField(run: IriRun, field: StagedField): Promise<void> {
	const { record, componentTipo, items } = field;
	if (items.length === 0) return;
	const outcome = await saveComponentData({
		...saveRequestOf(run, record, componentTipo, 'lg-nolan', items),
		bulkProcessId: await bulkId(run),
		appendImport: true,
	});
	forgetRow(run, record);
	if (outcome.ok === false) throw saveFailed(record, componentTipo, outcome.message);
	const verdicts = outcome.appendVerdicts ?? [];
	const drifted = verdicts.length !== items.length || verdicts.some((v) => v !== 'added');
	if (drifted) {
		throw saveFailed(
			record,
			componentTipo,
			`staged appends judged differently (${verdicts.join(', ')})`,
		);
	}
}

/** Write `items` into one component of one record, never overwriting; report what happened. */
async function writeItems(
	run: IriRun,
	record: BoundRecord,
	componentTipo: string,
	lang: string,
	items: readonly RdfPlanItem[],
): Promise<void> {
	const model = await getModelByTipo(componentTipo);
	const unwritable =
		componentRefusal(model, lang) ??
		tagRefusal(items) ??
		(await writeRefusal(run.principal, record, componentTipo));
	if (unwritable !== null) return skip(run, componentTipo, unwritable, record);
	const plan = await writePlanFor(run, record, componentTipo, model as string, lang, [...items]);
	if (plan.reason !== null) return skip(run, componentTipo, plan.reason, record);
	const duplicates = await writeOrStage(
		run,
		record,
		componentTipo,
		lang,
		plan.items,
		model as string,
	);
	if (duplicates >= plan.items.length) return skip(run, componentTipo, 'already present', record);
	run.report.written.push({
		section_tipo: record.section_tipo,
		section_id: record.section_id,
		component_tipo: componentTipo,
		lang,
		value_summary: valueSummary(plan.items),
	});
}

// ---------------------------------------------------------------------------
// Records: create, find, find through a ddo_map path
// ---------------------------------------------------------------------------

/** Create a record of `sectionTipo` with the run's birth marker, bind it, report it. */
async function bornRecord(
	run: IriRun,
	sectionTipo: string,
	key: string,
	label: string,
): Promise<BoundRecord> {
	const sectionId = await createSectionRecord(
		sectionTipo,
		run.principal.userId,
		new Date(),
		undefined,
		{ bulkProcessId: await bulkId(run) },
	);
	const record: BoundRecord = { section_tipo: sectionTipo, section_id: sectionId, born: true };
	forgetRow(run, record);
	bindRef(run, keyName(key), record);
	run.report.created.push({ section_tipo: sectionTipo, section_id: sectionId, label });
	return record;
}

/** The term fields the lookup reads. */
export type TermLookupOp = Pick<
	RdfFindOrCreateOp,
	'section_tipo' | 'match_component_tipo' | 'match_value' | 'match_equivalents'
>;

/**
 * How many EQUIVALENT identifiers one search carries (an `$or` of that many
 * leaves). A term naming more is searched in several such searches, ALL of them
 * — it bounds the statement, never the answer: searching only a prefix could
 * miss a second record (a false single match) or the only one (a false "none",
 * a duplicate created). The walk stops once two records are found (a conflict
 * already). 32: a live Nomisma term names 7 (`ar`), a place or mint rarely more
 * than a dozen — one search.
 */
export const RDF_EQUIVALENTS_PER_SEARCH = 32;

/**
 * What the lookup found for a term: no record, the record holding its OWN
 * identifier, the ONE record holding one of its equivalents (the source
 * identifier is then appended to it), or a conflict (the refusal sentence,
 * naming the candidates).
 */
export type TermMatch =
	| { readonly kind: 'none' }
	| { readonly kind: 'own' | 'equivalent'; readonly section_id: number }
	| { readonly kind: 'conflict'; readonly reason: string };

const NO_MATCH: TermMatch = Object.freeze({ kind: 'none' });

/**
 * A code lookup ACROSS PROJECTS (v6 `get_resource_match`'s
 * `skip_projects_filter`): a term another project holds is the same authority,
 * so it is LINKED, never created again — a copy would also make every later
 * lookup ambiguous. The lookup's `resource.conflict` (a code two records share,
 * a full candidate window) is answered as its refusal sentence.
 */
async function acrossProjects<T>(
	op: TermLookupOp,
	lookup: (target: ImportCodeTarget, options: CodeLookupOptions) => Promise<T>,
): Promise<T | string> {
	try {
		return await lookup(
			{ sectionTipo: op.section_tipo, componentTipo: op.match_component_tipo },
			{ skipProjectsFilter: true },
		);
	} catch (error) {
		// Its PUBLIC refusal sentence (wireMessage) — `.message` is the log's (P2-23).
		if (isDedaloError(error) && error.code === 'resource.conflict') return wireMessage(error);
		throw error;
	}
}

/**
 * The same web address under the other http scheme (`http://x` ↔ `https://x`);
 * anything else is returned as it is. One resource for the run's fetch
 * (rdf_import_run.ts `subjectOf`) and for the equivalents' lookup.
 */
export function schemeTwin(iri: string): string {
	if (iri.startsWith('https://')) return `http://${iri.slice('https://'.length)}`;
	if (iri.startsWith('http://')) return `https://${iri.slice('http://'.length)}`;
	return iri;
}

/**
 * The term's equivalents worth a search: its `match_equivalents` and the
 * http/https TWIN of each and of its own identifier (one authority publishes
 * both: Getty, Wikidata, Nomisma), trimmed, not blank, not its own, distinct
 * (ALL of them). Each is still compared byte for byte; a trailing slash or any
 * other spelling is another identifier.
 */
function equivalentValues(op: TermLookupOp): string[] {
	const own = op.match_value.trim();
	const given = [own, ...(op.match_equivalents ?? []).map((value) => value.trim())];
	const values = given.flatMap((value) => [value, schemeTwin(value)]);
	return [...new Set(values.filter((value) => value !== '' && value !== own))];
}

async function ownMatch(op: TermLookupOp, principal: Principal): Promise<TermMatch | null> {
	const found = await acrossProjects(op, (target, options) =>
		findSectionIdByCode(target, op.match_value, principal, options),
	);
	if (found === null) return null;
	return typeof found === 'string'
		? { kind: 'conflict', reason: found }
		: { kind: 'own', section_id: found };
}

/**
 * The records the equivalents name: one is the term, several name none of
 * them. EVERY equivalent is searched, {@link RDF_EQUIVALENTS_PER_SEARCH} per
 * search, until two records are found.
 */
async function equivalentMatch(op: TermLookupOp, principal: Principal): Promise<TermMatch> {
	const values = equivalentValues(op);
	const ids = new Set<number>();
	for (let start = 0; start < values.length && ids.size < 2; start += RDF_EQUIVALENTS_PER_SEARCH) {
		const chunk = values.slice(start, start + RDF_EQUIVALENTS_PER_SEARCH);
		const found = await acrossProjects(op, (target, options) =>
			findSectionIdsByCodes(target, chunk, principal, options),
		);
		if (typeof found === 'string') return { kind: 'conflict', reason: found };
		for (const id of found) ids.add(id);
	}
	return matchOfRecords(op, ids);
}

/** No record (none), ONE (the term), or several (a conflict naming them). */
function matchOfRecords(op: TermLookupOp, ids: ReadonlySet<number>): TermMatch {
	if (ids.size === 0) return NO_MATCH;
	const [first] = ids;
	if (ids.size === 1) return { kind: 'equivalent', section_id: first as number };
	const reason =
		`The linked term '${op.match_value.trim()}' is held by no record of section ${op.section_tipo}, ` +
		`but its equivalent identifiers are held by ${ids.size} different records (${[...ids].join(', ')}), ` +
		`so it names none of them. Not linked, not created — merge the duplicate records in ` +
		`${op.match_component_tipo} first.`;
	return { kind: 'conflict', reason };
}

/**
 * THE LOOKUP RULE of a linked term, one for the run (match first, fetch only
 * new) and the executor (find before create): its own identifier first; when no
 * record holds it, its EQUIVALENTS (`match_equivalents`, the decision of
 * 2026-10-02) — exactly one record holding any of them is the term, more than
 * one is a conflict. Every search is the code lookup's, principal-scoped and
 * across projects ({@link acrossProjects}): one for the own identifier, then one
 * per {@link RDF_EQUIVALENTS_PER_SEARCH} equivalents — all of them, never a
 * prefix answer.
 */
export async function matchTerm(op: TermLookupOp, principal: Principal): Promise<TermMatch> {
	// RCX-234: the equivalents are REMOTE content — a term naming more identifiers
	// than one term may claim is refused BEFORE any search (a conflict: linked to
	// nothing, created as nothing — never a false "none"). Its searches are then at
	// most 1 + ceil(RDF_MAX_TERM_IDENTIFIERS / RDF_EQUIVALENTS_PER_SEARCH).
	if (overClaimed(op)) return overClaimedMatch(op);
	return (await ownMatch(op, principal)) ?? equivalentMatch(op, principal);
}

function overClaimedMatch(op: TermLookupOp): TermMatch {
	return {
		kind: 'conflict',
		reason: `The linked term '${op.match_value.trim()}' names ${TOO_MANY_IDENTIFIERS}`,
	};
}

/**
 * The record of `op.section_tipo` that IS the term ({@link matchTerm}): its id,
 * null when none is, or a STRING (the refusal sentence) when the identifiers
 * name more than one record. Exported for the action, which looks a linked term
 * up BEFORE deciding to fetch it (the 2026-10-01 decision: match first, fetch
 * only new terms) — and again, by its equivalents, once it was fetched.
 */
export async function findTermRecord(
	op: TermLookupOp,
	principal: Principal,
): Promise<number | null | string> {
	const match = await matchTerm(op, principal);
	if (match.kind === 'conflict') return match.reason;
	return match.kind === 'none' ? null : match.section_id;
}

/**
 * Why `op`'s identifier can never name a record, or null: a blank one (it could
 * never be found again), or a non-web IRI in an IRI component (never stored —
 * see iriWritePlan — so a record born for it would be born without it).
 */
async function identifierRefusal(op: RdfFindOrCreateOp): Promise<string | null> {
	const value = op.match_value.trim();
	if (value === '') return 'no identifier — not matched, not created';
	if (overClaimed(op)) return TOO_MANY_IDENTIFIERS;
	const model = await getModelByTipo(op.match_component_tipo);
	return model === 'component_iri' && !isWebIri(value) ? UNSUPPORTED_IRI : null;
}

async function findOrCreate(run: IriRun, op: RdfFindOrCreateOp): Promise<void> {
	await bindTerm(run, op);
	if (!run.refs.has(keyName(op.key))) run.unbound.add(op.key);
}

async function bindTerm(run: IriRun, op: RdfFindOrCreateOp): Promise<void> {
	if (run.refs.has(keyName(op.key))) return; // one resource reached twice in one graph: bound once
	const unusable = ledToByNone(run, op.key) ? NOT_LINKED : await identifierRefusal(op);
	if (unusable !== null) return skip(run, op.match_component_tipo, unusable);
	const match = await termMatch(run, op);
	if (match.kind === 'none') return createTerm(run, op);
	return bindMatch(run, op, match);
}

/** Why a term the import would link to nothing is left alone (RDA-743). */
const NOT_LINKED = 'not imported — no record of this import links to it';

/**
 * Do only records this import does not write link the term — not bound (refused,
 * a conflict, led to by none itself), or matched by an equivalent, whose own
 * fields are withheld? Created, it would be a record nothing points to. A record
 * whose turn has not come yet counts as one that will link it.
 */
function ledToByNone(run: IriRun, key: string): boolean {
	const sources = run.inbound.get(key) ?? [];
	return sources.length > 0 && sources.every((source) => writesNoLink(run, source));
}

function writesNoLink(run: IriRun, source: string): boolean {
	if (source === CALLER_KEY) return false;
	const record = run.refs.get(keyName(source));
	if (record !== undefined) return record.byEquivalent === true;
	return run.failed.has(source) || run.unbound.has(source);
}

/**
 * The lookup rule ({@link matchTerm}), then — when no record answers — the
 * terms THIS IRI created ({@link bornMatch}): a record born a few ops earlier
 * does not hold its equivalents yet (the ops writing them come after every term
 * the plan names), so without this two linked terms sharing one would both be
 * created, and every later lookup by it would be a conflict.
 */
async function termMatch(run: IriRun, op: RdfFindOrCreateOp): Promise<TermMatch> {
	const match = await matchTerm(op, run.principal);
	return match.kind === 'none' ? bornMatch(run, op) : match;
}

/** The term's own identifier and its equivalents, as {@link BoundRecord.identity} keeps them. */
function identityOf(op: TermLookupOp): string[] {
	return [op.match_value.trim(), ...equivalentValues(op)];
}

function bornKey(sectionTipo: string, componentTipo: string, value: string): string {
	return `${sectionTipo}\u0000${componentTipo}\u0000${value}`;
}

/**
 * The records THIS IRI created whose identity shares one of `op`'s identifiers
 * — looked up per identifier in `run.born` (RCY-052: it scanned every bound
 * record per term).
 */
function bornMatch(run: IriRun, op: RdfFindOrCreateOp): TermMatch {
	const ids = new Set<number>();
	for (const value of identityOf(op)) {
		for (const id of run.born.get(bornKey(op.section_tipo, op.match_component_tipo, value)) ?? []) {
			ids.add(id);
		}
	}
	return matchOfRecords(op, ids);
}

/** Index a born term by every identifier of its identity (journaled). */
function indexBorn(run: IriRun, record: BoundRecord): void {
	const identity = record.identity;
	if (identity === undefined) return;
	for (const value of new Set(identity.values)) {
		const key = bornKey(record.section_tipo, identity.component_tipo, value);
		journalSet(run, run.born, key, [...(run.born.get(key) ?? []), record.section_id]);
	}
}

/** One identifier a term of the plan claims: `value` in `component_tipo` of `section_tipo`. */
interface TermClaim {
	readonly section_tipo: string;
	readonly component_tipo: string;
	readonly value: string;
}

/**
 * How many identifiers ONE term may be claimed by (its own, its equivalents,
 * the http/https twin of each). Each is one advisory lock held to the IRI's
 * COMMIT, in Postgres's SHARED lock table (max_locks_per_transaction ×
 * max_connections slots for the whole server): the equivalents are REMOTE
 * content, so an unbounded claim would let one fetched document exhaust it
 * ('out of shared memory') for every session. 128: a live Nomisma term names 7
 * equivalents (16 identifiers); a place or mint rarely more than a dozen.
 */
export const RDF_MAX_TERM_IDENTIFIERS = 128;

/**
 * How many claims ONE IRI may take in all (its terms, deduped). Past it the IRI
 * is REFUSED before any claim — `tool.rdf_graph_too_large`, bound `term_claims`
 * — fail closed, never a prefix of the claims (an unclaimed term is the RCD-22
 * race again). The bound of every mapped import (1024): 32 fetched terms of 16 identifiers each is 512.
 */
export const RDF_MAX_IRI_CLAIMS = IMPORT_MAX_RECORD_LOCKS;

const TOO_MANY_IDENTIFIERS =
	`more than ${RDF_MAX_TERM_IDENTIFIERS} identifiers (its own, its equivalents and their ` +
	'http/https twins) — not matched, not created';

/** Does the term name more identifiers than one term may claim? (refused, never claimed) */
function overClaimed(op: TermLookupOp): boolean {
	return identityOf(op).length > RDF_MAX_TERM_IDENTIFIERS;
}

/** The claims of one op: every identifier a find_or_create looks its term up by, none for any other op. */
function opClaims(op: RdfImportOp): TermClaim[] {
	if (op.op !== 'find_or_create' || overClaimed(op)) return [];
	return identityOf(op)
		.filter((value) => value !== '')
		.map((value) => ({
			section_tipo: op.section_tipo,
			component_tipo: op.match_component_tipo,
			value,
		}));
}

/** Every claim of `ops`, deduped, in ONE order (the sorted claim key) whatever the plan's order. */
function termClaims(ops: readonly RdfImportOp[]): TermClaim[] {
	const byKey = new Map<string, TermClaim>();
	for (const claim of ops.flatMap(opClaims)) {
		byKey.set(`${claim.section_tipo}\u0000${claim.component_tipo}\u0000${claim.value}`, claim);
	}
	return [...byKey.keys()].sort().map((key) => byKey.get(key) as TermClaim);
}

/**
 * THE TERM CLAIM (RCD-22, the law of the mapped importers — import_execute.ts
 * `claimedRecord`): FIRST in the IRI's transaction, before any op, the value
 * claim lock of every identifier every find_or_create names (its own, each
 * equivalent, the http/https twins), sorted. The lookup then runs under it: a
 * term a concurrent import is creating is waited on and FOUND, never created a
 * second time (two records holding one IRI make every later lookup a
 * conflict). All taken up front in one order, so two runs naming the same
 * terms in different orders never deadlock. Released at COMMIT/ROLLBACK.
 */
export async function claimTermIdentifiers(ops: readonly RdfImportOp[]): Promise<void> {
	const claims = termClaims(ops);
	if (claims.length > RDF_MAX_IRI_CLAIMS) {
		throw new DedaloError('tool.rdf_graph_too_large', {
			message: `tool_import_rdf: the IRI's terms name ${claims.length} identifiers to claim`,
			details: { limit: RDF_MAX_IRI_CLAIMS },
			coordinates: { bound: 'term_claims' },
		});
	}
	// RCX-082: lock the STORED key — an alias and its target are one claim — and
	// keep ONE global order over the resolved keys (no crossed-order deadlock).
	const resolved = new Map<string, [string, string, string]>();
	for (const claim of claims) {
		const dataTipo = await resolveDataTipo(claim.component_tipo);
		resolved.set(`${claim.section_tipo}\u0000${dataTipo}\u0000${claim.value}`, [
			claim.section_tipo,
			dataTipo,
			claim.value,
		]);
	}
	for (const key of [...resolved.keys()].sort()) {
		const [sectionTipo, dataTipo, value] = resolved.get(key) as [string, string, string];
		await acquireValueClaimLock(sectionTipo, dataTipo, value);
	}
}

/**
 * THE CALLER CLAIM (the intermediate sibling of RCD-22): an intermediate linked
 * from the CALLER is found by reading the caller's links (see
 * {@link linkedIntermediate}) and, when none leads to the resource, created —
 * no identifier claim covers it (its path may end in a plain value, no term).
 * Two imports into ONE caller would both see none and both create one: two
 * intermediates for one resource, and every later run binds whichever matches
 * first. So, when the plan has one, the caller's node lock
 * (`acquireNodeLock`) is taken FIRST in the IRI's transaction — before the
 * term claims, one per run, so no cycle — and the second import waits for the
 * first's COMMIT, then FINDS its intermediate. An intermediate under a term is
 * serialized by that term's claim; one under an intermediate, by its root's.
 */
async function claimCaller(caller: RdfCallerLocator, ops: readonly RdfImportOp[]): Promise<void> {
	const fromCaller = ops.some((op) => op.op === 'intermediate' && op.target.kind === 'caller');
	if (fromCaller) await acquireNodeLock(caller.section_tipo, caller.section_id);
}

/**
 * Bind the record the lookup found (`born:false`: any write into it passes the
 * importer's record scope). Found by an EQUIVALENT, it is given the term's own
 * identifier (`match_item`, appended — never an overwrite, deduped), so the next
 * run finds it directly, with no fetch; the term's other equivalents it lacks are
 * NOT added (the decision of 2026-10-02 asks for the source identifier only). A
 * refused append is a skip; the link still stands.
 */
async function bindMatch(
	run: IriRun,
	op: RdfFindOrCreateOp,
	match: Exclude<TermMatch, { kind: 'none' }>,
): Promise<void> {
	if (match.kind === 'conflict') return skip(run, op.match_component_tipo, match.reason);
	const record: BoundRecord = {
		section_tipo: op.section_tipo,
		section_id: match.section_id,
		born: false,
	};
	if (match.kind === 'equivalent') record.byEquivalent = true;
	bindRef(run, keyName(op.key), record);
	if (match.kind === 'equivalent') {
		await writeItems(run, record, op.match_component_tipo, op.match_lang, [op.match_item]);
	}
}

/** No record is the term: create it, with the identifier that finds it again (atomic). */
async function createTerm(run: IriRun, op: RdfFindOrCreateOp): Promise<void> {
	const refused = await createRefusal(run.principal, op.section_tipo, op.match_component_tipo);
	if (refused !== null) return skip(run, op.match_component_tipo, refused);
	const born = await bornRecord(run, op.section_tipo, op.key, op.match_value);
	const identity = { component_tipo: op.match_component_tipo, values: identityOf(op) };
	const record: BoundRecord = { ...born, identity };
	bindRef(run, keyName(op.key), record);
	indexBorn(run, record);
	await writeIdentity(run, () =>
		writeItems(run, record, op.match_component_tipo, op.match_lang, [op.match_item]),
	);
}

/**
 * Run the write that makes a BORN record findable again — a term's identifier,
 * the op that completes an intermediate's path. A born record left WITHOUT it
 * (the write skipped, not thrown: a component grant, remote text carrying tag
 * syntax, an undeclared language) could never be found again, and every run
 * would add another. So a skip here is THROWN as a refusal
 * (`tool.rdf_identifier_unwritable`, the skip sentence as its reason): the op's
 * savepoint takes the record, its link and the ops that waited for it back.
 */
async function writeIdentity(run: IriRun, write: () => Promise<void>): Promise<void> {
	const before = run.report.written.length;
	await write();
	if (run.report.written.length > before) return;
	throw unidentifiable(run.report.skipped.at(-1)?.reason ?? 'not written');
}

/** The refusal of a born record left without what finds it again (`reason`: the skip sentence). */
function unidentifiable(reason: string): DedaloError {
	return new DedaloError('tool.rdf_identifier_unwritable', {
		message: `tool_import_rdf: a born record cannot hold its identifier: ${reason}`,
		details: { reason },
	});
}

/**
 * Does one of `items` (of a component of `model`) hold the identifier `wanted`?
 * Compared as the code lookup compares: the trimmed text of the item's value or
 * IRI, an HTML component's on its paragraph text.
 */
function holdsIdentifier(model: string, items: readonly unknown[], wanted: string): boolean {
	const html = getComponentModel(model)?.render === 'html';
	return items.some((item) => itemAsText(item, html) === wanted);
}

/**
 * Does the ddo_map path from `step` on `record` lead to `wanted`? A step whose
 * component has a child step in `remaining` is a relation hop (follow its
 * locators into the child's section); a step with none is the LEAF, which holds
 * the identifier (compared as the code lookup compares: trimmed bytes of the
 * item's value or IRI). Each step is consumed once, so a path can never loop.
 */
async function pathLeadsTo(
	run: IriRun,
	record: { section_tipo: string; section_id: number },
	step: RdfDdoStep,
	remaining: readonly RdfDdoStep[],
	wanted: string,
): Promise<boolean> {
	const model = await getModelByTipo(step.component_tipo);
	if (model === null) return false;
	const items = await storedItems(run, record, step.component_tipo, model);
	const child = remaining.find((candidate) => candidate.parent === step.component_tipo);
	if (child === undefined) return holdsIdentifier(model, items, wanted);
	const rest = remaining.filter((candidate) => candidate !== child);
	for (const target of linkedIn(items, child.section_tipo)) {
		if (await pathLeadsTo(run, target, child, rest, wanted)) return true;
	}
	return false;
}

/** The record addresses of the locators among `items` that point into `sectionTipo`. */
function linkedIn(
	items: readonly unknown[],
	sectionTipo: string,
): { section_tipo: string; section_id: number }[] {
	return items
		.filter((item) => (item as { section_tipo?: unknown }).section_tipo === sectionTipo)
		.map((item) => ({
			section_tipo: sectionTipo,
			section_id: Number((item as { section_id?: unknown }).section_id),
		}));
}

/** The intermediate record `from` already links to whose path holds the identifier, or null. */
async function linkedIntermediate(
	run: IriRun,
	from: BoundRecord,
	op: RdfIntermediateOp,
): Promise<number | null> {
	const model = await getModelByTipo(op.component_tipo);
	const next = op.path.find((step) => step.parent === op.component_tipo);
	if (model === null || next === undefined) return null;
	const linked = linkedIn(
		await storedItems(run, from, op.component_tipo, model),
		next.section_tipo,
	);
	const rest = op.path.filter((step) => step !== next);
	for (const candidate of linked) {
		if (await pathLeadsTo(run, candidate, next, rest, op.match_value.trim())) {
			return candidate.section_id;
		}
	}
	return null;
}

/** The refusal of creating `op`'s record and linking it from `from`, or null. */
async function intermediateRefusal(
	run: IriRun,
	from: BoundRecord,
	op: RdfIntermediateOp,
): Promise<string | null> {
	return (
		(await writeRefusal(run.principal, from, op.component_tipo)) ??
		(await createRefusal(run.principal, op.intermediate_section_tipo, null))
	);
}

/** Is `key` already bound, or waiting for its path? (one resource reached twice: once). */
function isKnownKey(run: IriRun, key: string): boolean {
	return run.refs.has(keyName(key)) || run.pending.has(keyName(key));
}

/**
 * The record BETWEEN the target and a resource (creators → person → URI): the
 * one the target already links to whose path leads to the resource is bound.
 * Otherwise a new one is due — when the target's link to it is writable and its
 * section creatable (an unlinked intermediate would be an orphan no later run
 * could find) — but it is NOT created here: it waits, PENDING, for the op that
 * completes its path (the link to the resource's record, or the identifier
 * itself). Created before, an intermediate whose resource is then not bound (an
 * ambiguous or refused find, a skipped term) would commit EMPTY, linked from the
 * target; no later run could find it through its path, so every run would add
 * another. An intermediate under a pending one waits with it.
 */
async function resolveOrPendIntermediate(
	run: IriRun,
	from: BoundRecord,
	op: RdfIntermediateOp,
): Promise<void> {
	// SEC7-152: enforce caller-field write authorization BEFORE probing linkedIntermediate().
	// Keep createRefusal AFTER linkedIntermediate() so owner decision (i) still binds an
	// already-linked intermediate when the actor can write the caller's tree picker.
	const writeRefused = await writeRefusal(run.principal, from, op.component_tipo);
	if (writeRefused !== null) return skip(run, op.component_tipo, writeRefused, from);
	const found = await linkedIntermediate(run, from, op);
	if (found !== null) {
		const record = { section_tipo: op.intermediate_section_tipo, section_id: found, born: false };
		bindRef(run, keyName(op.key), record);
		return;
	}
	const createRefused = await createRefusal(run.principal, op.intermediate_section_tipo, null);
	if (createRefused !== null) return skip(run, op.component_tipo, createRefused, from);
	journalSet(run, run.pending, keyName(op.key), { op, deferred: [] });
}

/**
 * An intermediate under a PENDING one: nothing can hold it yet, so it waits — unless the
 * importer may not write the link to it or create it. Asked now, on the section of the record
 * above (not born yet): refused only at {@link realize}, the resource it leads to would
 * already be created, linked by nothing (RDA-1503).
 */
async function pendUnderPending(
	run: IriRun,
	above: RdfIntermediateOp,
	op: RdfIntermediateOp,
): Promise<void> {
	const unborn = { section_tipo: above.intermediate_section_tipo, section_id: 0, born: true };
	const refused = await intermediateRefusal(run, unborn, op);
	if (refused !== null) return skip(run, op.component_tipo, refused);
	journalSet(run, run.pending, keyName(op.key), { op, deferred: [] });
}

async function applyIntermediate(run: IriRun, op: RdfIntermediateOp): Promise<void> {
	if (isKnownKey(run, op.key)) return;
	const above = run.pending.get(refName(op.target));
	if (above !== undefined) await pendUnderPending(run, above.op, op);
	else {
		const from = writableTarget(run, op.target, op.component_tipo);
		if (from !== null) await resolveOrPendIntermediate(run, from, op);
	}
	// its turn is over: refused, it will link nothing (ledToByNone, RDA-1503)
	if (!isKnownKey(run, op.key)) run.unbound.add(op.key);
}

/**
 * Does `op` (on the pending intermediate) COMPLETE its path — write the
 * component its path continues through with what leads to its resource: the
 * identifier itself (a leaf), or a link to a record whose own path holds it?
 */
async function completesPath(
	run: IriRun,
	pending: RdfIntermediateOp,
	op: RdfSetOp | RdfLinkOp,
): Promise<boolean> {
	const step = pending.path.find((candidate) => candidate.parent === pending.component_tipo);
	if (step === undefined || op.component_tipo !== step.component_tipo) return false;
	const rest = pending.path.filter((candidate) => candidate !== step);
	return stepCompletes(run, step, rest, op, pending.match_value.trim());
}

async function stepCompletes(
	run: IriRun,
	step: RdfDdoStep,
	rest: readonly RdfDdoStep[],
	op: RdfSetOp | RdfLinkOp,
	wanted: string,
): Promise<boolean> {
	const child = rest.find((candidate) => candidate.parent === step.component_tipo);
	if (op.op === 'set') return child === undefined && (await setHolds(op, wanted));
	const to = run.refs.get(refName(op.to));
	if (child === undefined || to?.section_tipo !== child.section_tipo) return false;
	return pathLeadsTo(
		run,
		to,
		child,
		rest.filter((candidate) => candidate !== child),
		wanted,
	);
}

async function setHolds(op: RdfSetOp, wanted: string): Promise<boolean> {
	const model = await getModelByTipo(op.component_tipo);
	return model !== null && holdsIdentifier(model, op.value, wanted);
}

/**
 * An op on a PENDING intermediate: it waits — or, when it completes the path,
 * the intermediate is created first (see {@link realize}). False: the op's
 * target is not pending, apply it as usual.
 */
async function throughPending(run: IriRun, op: RdfSetOp | RdfLinkOp): Promise<boolean> {
	const pending = run.pending.get(refName(op.target));
	if (pending === undefined) return false;
	if (!(await completesPath(run, pending.op, op))) {
		deferOp(run, pending, op);
		return true;
	}
	// Realized (created and linked — or THROWN, see createIntermediate): the op is
	// what makes it findable again.
	await realize(run, pending);
	await writeIdentity(run, () => applyOp(run, op));
	return true;
}

/**
 * Create a pending intermediate — its pending ancestors first — link it from its
 * target, then apply the ops that waited for it, in order — EACH under its own
 * (nested) savepoint: a waiting op the engine refuses is a skip, never the end
 * of the intermediate (only the op that completes its path is atomic with it).
 * A create refused now THROWS (see {@link createIntermediate}).
 */
async function realize(run: IriRun, pending: PendingIntermediate): Promise<void> {
	const { op } = pending;
	journalDelete(run, run.pending, keyName(op.key));
	const ancestor = run.pending.get(refName(op.target));
	if (ancestor !== undefined) await realize(run, ancestor);
	await createIntermediate(run, op);
	for (const waiting of pending.deferred) await applyIsolated(run, waiting);
}

/**
 * Create `op`'s record and link it from its target. A create REFUSED here (asked
 * once already, when the op's turn came: {@link pendUnderPending}) is THROWN as `tool.rdf_identifier_unwritable`, never
 * reported as a skip: the ancestors this realize already created (and linked
 * from the caller) could no longer reach their resource, so every run would add
 * another. The completing op's savepoint takes them all back. So does a link that
 * is skipped, not refused ({@link writeIdentity}).
 */
async function createIntermediate(run: IriRun, op: RdfIntermediateOp): Promise<void> {
	const from = run.refs.get(refName(op.target));
	if (from === undefined) throw unidentifiable(`record '${refKeyOf(op.target)}' not resolved`);
	const refused = await intermediateRefusal(run, from, op);
	if (refused !== null) throw unidentifiable(refused);
	const record = await bornRecord(run, op.intermediate_section_tipo, op.key, op.match_value);
	// a link SKIPPED (the field took its single choice meanwhile) would leave the record
	// unreachable, and every run would add another: refused as its identifier is
	await writeIdentity(run, () =>
		writeItems(run, from, op.component_tipo, 'lg-nolan', [locatorTo(record, op.component_tipo)]),
	);
}

/** The intermediates no op completed: never created, reported with what waited for them. */
function reportUnrealized(run: IriRun): void {
	for (const { op, deferred } of run.pending.values()) {
		const reason = `intermediate not created — no record of ${op.match_value} was linked`;
		skip(run, op.component_tipo, reason, run.refs.get(refName(op.target)));
		for (const waiting of deferred) {
			skip(run, waiting.component_tipo, `record '${op.key}' not created`);
		}
	}
}

// ---------------------------------------------------------------------------
// The other operations
// ---------------------------------------------------------------------------

/** Report an op whose record is not bound (a refused/ambiguous find, a skipped term). */
function skipUnbound(run: IriRun, componentTipo: string, ref: RecordRef): void {
	skip(run, componentTipo, `record '${refKeyOf(ref)}' not resolved`);
}

/** A ref as the report names it. */
function refKeyOf(ref: RecordRef): string {
	return ref.kind === 'caller' ? 'caller' : ref.key;
}

/**
 * The record `ref` names, to be written INTO — or null, reported: not bound, or
 * a term matched by an equivalent (it gains only its own identifier; the
 * fetched term's fields are withheld — the decision of 2026-10-02 asks for the
 * source identifier only, and holds it however the match was reached: at the
 * run's lookup, or only here, when an earlier IRI or op created the record).
 */
function writableTarget(run: IriRun, ref: RecordRef, componentTipo: string): BoundRecord | null {
	const record = run.refs.get(refName(ref));
	if (record === undefined) {
		skipUnbound(run, componentTipo, ref);
		return null;
	}
	if (record.byEquivalent === true) {
		skip(run, componentTipo, RDF_EQUIVALENT_WITHHELD, record);
		return null;
	}
	return record;
}

async function applySet(run: IriRun, op: RdfSetOp): Promise<void> {
	if (await throughPending(run, op)) return;
	const record = writableTarget(run, op.target, op.component_tipo);
	if (record === null) return;
	await writeItems(run, record, op.component_tipo, op.lang, op.value);
}

async function applyLink(run: IriRun, op: RdfLinkOp): Promise<void> {
	if (await throughPending(run, op)) return;
	const from = writableTarget(run, op.target, op.component_tipo);
	if (from === null) return;
	const to = run.refs.get(refName(op.to));
	if (to === undefined) return skipUnbound(run, op.component_tipo, op.to);
	await writeItems(run, from, op.component_tipo, 'lg-nolan', [locatorTo(to, op.component_tipo)]);
}

/** A predicate the plan could map but not write: reported, never silent. */
function applySkip(run: IriRun, op: RdfSkipOp): void {
	skip(run, op.component_tipo ?? '', `${op.reason} (${op.rdf_predicate})`);
}

async function applyOp(run: IriRun, op: RdfImportOp): Promise<void> {
	switch (op.op) {
		case 'find_or_create':
			return findOrCreate(run, op);
		case 'intermediate':
			return applyIntermediate(run, op);
		case 'set':
			return applySet(run, op);
		case 'link':
			return applyLink(run, op);
		case 'skip':
			return applySkip(run, op);
	}
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

function emptyIriReport(iri: string): RdfIriReport {
	return { iri, written: [], created: [], skipped: [], error: null };
}

// ---------------------------------------------------------------------------
// Per-op isolation: a refused op rolls back ALONE
// ---------------------------------------------------------------------------

/**
 * A refusal of the CALLER, PERMISSION or CONFLICT category (the registry's,
 * never a code list kept here): the op asked for something the engine
 * declines — a link off its component's targets, a write the door refuses, a
 * value the save rejects, an identifier two records share. It rolls back to the
 * op's savepoint and becomes a skip. Anything else — internal.*, a database
 * fault that is not a refusal, an untyped throw — is a FAULT: it aborts the IRI.
 */
function isOpRefusal(error: unknown): error is DedaloError {
	if (!isDedaloError(error)) return false;
	const { category } = spec(error);
	return category === 'caller' || category === 'permission' || category === 'conflict';
}

/** The refusal as the report tells it: the registry's message and its public details. */
function refusalReason(error: DedaloError): string {
	const keys = spec(error).details_keys ?? [];
	const details = keys
		.map((key) => error.details?.[key])
		.filter((value) => value !== undefined && value !== null && value !== '');
	const suffix = details.length > 0 ? ` (${details.join(', ')})` : '';
	return `refused: ${spec(error).message}${suffix}`;
}

/** The keys an op names: what it emits, the record it writes, the record it links. */
function namedKeys(op: RdfImportOp): string[] {
	const refs: RecordRef[] =
		op.op === 'link' ? [op.target, op.to] : 'target' in op ? [op.target] : [];
	const keys = refs.flatMap((ref) => (ref.kind === 'found_or_created' ? [ref.key] : []));
	return op.op === 'find_or_create' || op.op === 'intermediate' ? [op.key, ...keys] : keys;
}

/** The component an op addresses (a term's: its identifier). */
function opComponent(op: RdfImportOp): string {
	return op.op === 'find_or_create' ? op.match_component_tipo : (op.component_tipo ?? '');
}

/**
 * What an op may change of the run, taken before its savepoint: O(1) — the
 * undo log's length and the report's lengths (RCY-052).
 */
interface OpSnapshot {
	undo: number;
	lengths: [number, number, number];
	bulk: number | null;
}

function snapshotOf(run: IriRun): OpSnapshot {
	const { written, created, skipped } = run.report;
	return {
		undo: run.undo.length,
		lengths: [written.length, created.length, skipped.length],
		bulk: run.bulk.id,
	};
}

/** The run as it was before the op whose savepoint was just rolled back: its journal replayed backwards. */
function restore(run: IriRun, snapshot: OpSnapshot): void {
	while (run.undo.length > snapshot.undo) (run.undo.pop() as () => void)();
	const [written, created, skipped] = snapshot.lengths;
	run.report.written.length = written;
	run.report.created.length = created;
	run.report.skipped.length = skipped;
	forgetMint(run.bulk, snapshot.bulk);
}

/**
 * The records a refused op leaves unbound: the one it emits, and the PENDING
 * intermediate it was completing (realized in its savepoint, gone with it) —
 * whose waiting ops are skipped now, as depending on it.
 */
function markFailed(run: IriRun, op: RdfImportOp, code: string): void {
	if (op.op === 'find_or_create' || op.op === 'intermediate') run.failed.set(op.key, code);
	for (const key of namedKeys(op)) failPending(run, key, code);
}

function failPending(run: IriRun, key: string, code: string): void {
	const pending = run.pending.get(keyName(key));
	if (pending === undefined) return;
	run.failed.set(key, code);
	journalDelete(run, run.pending, keyName(key));
	for (const waiting of pending.deferred) {
		skip(run, waiting.component_tipo, dependsOn(key), undefined, code);
	}
}

/** An op naming a failed record: skipped with its code — and a record it emits fails too. */
function skipDependent(run: IriRun, op: RdfImportOp, blocked: string): void {
	const code = run.failed.get(blocked) as string;
	if (op.op === 'find_or_create' || op.op === 'intermediate') run.failed.set(op.key, code);
	skip(run, opComponent(op), dependsOn(blocked), undefined, code);
}

/**
 * Apply ONE op under its own SAVEPOINT. An op that names a record whose op was
 * refused is skipped ('depends on <key>, which failed') — and, when it emits a
 * record itself, that one fails with it. A refusal ({@link isOpRefusal}) rolls
 * the op back — the rows, the run's bindings, its report lines, a dd800 it
 * minted — and is reported as a skip with its code; a fault propagates and
 * aborts the IRI. The groups that must stay atomic are ONE op here: a
 * find_or_create with its identifier write, a pending intermediate with the op
 * that completes its path and the ops that waited for it ({@link writeIdentity}
 * makes a skipped completing write a refusal too).
 */
async function applyIsolated(run: IriRun, op: RdfImportOp): Promise<void> {
	const blocked = namedKeys(op).find((key) => run.failed.has(key));
	if (blocked !== undefined) return skipDependent(run, op, blocked);
	const snapshot = snapshotOf(run);
	try {
		await withSavepoint(() => applyOp(run, op));
	} catch (error) {
		if (!isOpRefusal(error)) throw error;
		// swallow:probe op refusal recorded as skipped after savepoint rollback
		restore(run, snapshot);
		markFailed(run, op, error.code);
		skip(run, opComponent(op), refusalReason(error), undefined, error.code);
	}
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/**
 * The IRI's ops, in ONE transaction, the term claims first
 * ({@link claimTermIdentifiers}), each op under its own savepoint
 * ({@link applyIsolated}): a refused op is a skip, the rest commits. The target
 * check runs first, outside the transaction (rdf_import_prune.ts): a link the
 * ontology maps off target is skipped before anything is found or created. A
 * FAULT, of that check too, rolls the whole IRI back and is reported: thrown out
 * of the run, it would lose the report of the IRIs already committed (RDA-1699).
 */
async function runIri(
	plan: RdfImportPlan,
	caller: RdfCallerLocator,
	principal: Principal,
	bulk: LazyBulk,
): Promise<RdfIriReport> {
	const report = emptyIriReport(plan.subject);
	// THE PLAN'S BOUNDS first (RCY-052): a plan handed here directly is held to
	// the bounds the run's plans were built under — refused before any prune,
	// claim or write, as a failed IRI.
	const refusal = planBoundsRefusal(plan.ops);
	if (refusal !== null) return failedReport(report, refusal);
	const mintedBefore = bulk.id;
	try {
		const onTarget = await pruneWritable(plan.ops, caller.section_tipo, principal);
		report.skipped.push(...onTarget.skipped);
		const ops = withEquivalents(onTarget.ops);
		const run = newIriRun(caller, principal, bulk, report, ops);
		await withTransaction(async () => {
			await claimCaller(caller, ops);
			await claimTermIdentifiers(ops);
			for (const op of ops) {
				await applyIsolated(run, op);
				// no savepoint encloses a top-level op once it is done: its undo steps are dead
				run.undo.length = 0;
			}
			await flushStaged(run);
			reportUnrealized(run);
		});
	} catch (error) {
		// Nothing of the IRI happened: what it wrote, created or found already
		// present was inside the rolled-back transaction — a dd800 it minted too.
		// The error says why.
		forgetMint(bulk, mintedBefore);
		return failedReport(report, error);
	}
	return report;
}

function newIriRun(
	caller: RdfCallerLocator,
	principal: Principal,
	bulk: LazyBulk,
	report: RdfIriReport,
	ops: readonly RdfImportOp[],
): IriRun {
	const callerRecord: BoundRecord = { ...caller, born: false };
	return {
		principal,
		bulk,
		refs: new Map([[refName({ kind: 'caller' }), callerRecord]]),
		pending: new Map(),
		failed: new Map(),
		unbound: new Set(),
		inbound: inboundLinks(ops),
		report,
		rows: new Map(),
		born: new Map(),
		undo: [],
		staged: new Map(),
	};
}

/**
 * What a caught failure of one IRI is reported as: the thrown value goes to the server log (with
 * the request id), the line carries the registered body and that id (RDA-1257). The report names
 * the IRI beside it, so the log line alone names it here (by its site: a logged address is cut).
 */
export function iriIssue(error: unknown, iri: string): ReportIssue {
	return reportIssue(error, { subsystem: 'tool_import_rdf', coordinates: { iri } });
}

/**
 * The report of an IRI of which nothing happened, and why. The thrown value goes
 * to the SERVER LOG here, once, and rides on as `failure`; `issue` is what the wire
 * carries (the registered body and that line's request id) and `error` its sentence,
 * never the exception's text (P2-23).
 */
function failedReport(report: RdfIriReport, error: unknown): RdfIriReport {
	report.written = [];
	report.created = [];
	report.skipped = [];
	report.issue = iriIssue(error, report.iri);
	report.error = report.issue.message;
	report.failure = error;
	return report;
}

function flatten(bulkProcessId: number | null, iris: RdfIriReport[]): RdfImportReport {
	return {
		bulk_process_id: bulkProcessId,
		written: iris.flatMap((iri) => iri.written),
		created: iris.flatMap((iri) => iri.created),
		skipped: iris.flatMap((iri) => iri.skipped),
		iris,
	};
}

/**
 * Apply every IRI's plan for the caller record, as `principal`: one
 * transaction per IRI, one savepoint per op, and ONE dd800 bulk process for the
 * run — minted by its first write or create, never before (a run that changes
 * nothing leaves no bulk record; `bulk_process_id` is then null).
 */
export async function executeRdfImport(request: RdfImportRequest): Promise<RdfImportReport> {
	const { caller, plans, principal } = request;
	if (plans.every((plan) => plan.ops.length === 0)) {
		return flatten(
			null,
			plans.map((plan) => emptyIriReport(plan.subject)),
		);
	}
	// Each op is a find, a write or a create: the request pays for EVERY IRI's ops
	// BEFORE the first IRI commits (C3; RCZ-262). Charged per IRI, the charge of IRI
	// n threw out of the run after IRIs 1..n-1 had committed — their records stayed,
	// the caller got an error instead of the report naming them. A plan past its
	// bounds is not charged: runIri fails it before any work.
	chargeRequestBudget(
		plans.reduce(
			(units, plan) => (planBoundsRefusal(plan.ops) === null ? units + plan.ops.length : units),
			0,
		),
		'tool_import_rdf.execute_ops',
	);
	const iris: RdfIriReport[] = [];
	return withLazyLiveBulkRun(async ({ enter, leave }) => {
		const bulk: LazyBulk = {
			id: null,
			caller,
			userId: principal.userId,
			label: request.bulkLabel ?? `RDF import into ${caller.section_tipo}/${caller.section_id}`,
			sourceFile: request.sourceFile,
			enter,
			leave,
		};
		for (const plan of plans) iris.push(await runIri(plan, caller, principal, bulk));
		return flatten(bulk.id, iris);
	});
}
