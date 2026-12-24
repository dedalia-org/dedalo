/**
 * Shared import executor — turn mapped records (from any format: MARC21,
 * Zotero CSL-JSON, RDF) into section records. For each mapped record: create a new record
 * (or reuse a matched section_id), conform each field's value(s) through the
 * import engine, and save via the standard component save path (TM-audited).
 *
 * Reused by tool_import_marc21 / tool_import_zotero / tool_import_rdf so the
 * write path is identical to the CSV import (which is scratch-twin verified).
 *
 * THREE PROPERTIES THIS EXECUTOR OWES ITS CALLERS (P0-7, audit DATA-01/DATA-20),
 * all of which the CSV door already had and this one did not:
 *
 *   1. THE RUN IS ONE dd800 BULK PROCESS. Every TM row it writes carries that
 *      run's id, which is the ONLY thing that makes a wrong import revertable as
 *      one operation instead of row by row. The dd800 record is created BEFORE
 *      any data row is touched, ATOMICALLY (the row and its label are one
 *      transaction, so a failed label leaves no orphan), and a failure to create
 *      it REFUSES the run — an unattributable import is worse than no import. A
 *      run with NO mapped records mints nothing: there is no event to file.
 *   2. ONE TRANSACTION PER RECORD. A mid-record failure used to leave a
 *      half-written record committed; now the record's create and every one of
 *      its component saves commit or roll back together, and a failed record is
 *      reported instead of aborting (and discarding) the whole run.
 *      A CONSEQUENCE, deliberate and ledgered in the WC entry: an observer
 *      propagation failure now rolls the record back instead of being swallowed
 *      per record. Inside an ambient transaction a failed statement has already
 *      ABORTED it (observers.ts B6), so the swallow could only hide the cause
 *      and hand the record's remaining saves a poisoned transaction.
 *   4. EVERY WRITE IS ASKED OF THE WRITE DOOR (closure Step 3 req 10), as the
 *      importing principal: a matched record's field through
 *      `authorizeRecordAccess` (section floor, the dd128-aware pair — an import
 *      into dd128 must not set a user-manager's own dd1725 — and the write
 *      scope); a new record's section and every field's pair through
 *      `authorizeSectionTarget` before the create. The door the run's doors
 *      asked (the section, once) never named a record. A refused field is NOT
 *      written and is reported, like a refused value.
 *   3. THE WRITE LANGUAGE IS THE REQUEST'S. It comes from the request-language
 *      ALS (`currentDataLang()`), never from the static DEDALO_DATA_LANG: the
 *      write is lang-sliced, so the install default REPLACED the operator's
 *      actual working language and an empty cell CLEARED it. A backgrounded run
 *      keeps the session's lang because the job manager PINS the submit-time
 *      langs around the worker (media/jobs.ts JobRunScope) — a pin, not an
 *      accident of ALS inheritance.
 *   5. A DERIVED FIELD REFUSES THE RUN, before the dd800 mint and any write
 *      (assertNoDerivedField — the CSV door's posture).
 *   6. A RECORD IS ADDRESSED BY ID FOR ONE NAMED DOOR ONLY (`MappedRecord.address`,
 *      owner ruling 2026-11-17 — the Zotero call-number). Every other door's
 *      identifier is a CODE looked up by import_code_lookup.ts (audit DATA-08);
 *      an address from a door whose tool does not DECLARE it
 *      (`ToolServerModule.operatorAddressActions`) refuses the run before the
 *      dd800 mint (assertAddressDoor; gate marc_identity_native).
 *      ADDRESSED RECORDS ARE WRITTEN FIRST, highest id first (`writeOrder`), so
 *      the run's own counter allocations can never take an id the file names;
 *      the report keeps the input order. A record ALREADY LIVING at an address is asked of the
 *      record door before anything of it is read (`livingRecordRefusal`).
 *   7. A RECORD MATCHED PAST THE IMPORTER'S SCOPE IS ASKED AS A RECORD FIRST
 *      (`MappedRecord.unscopedMatch`, owner ruling 2026-11-18 — the Zotero key
 *      is looked up in the WHOLE section, import_code_lookup.ts
 *      `resolveMappedCodesInWholeSection`). A scoped lookup can only ever match
 *      a record the importer reaches; an unscoped one can match any, so the
 *      record door is asked for the record as a whole before any field: a
 *      `perm.*` refusal refuses the ITEM (`RecordResult.refusal`, naming the
 *      record), never "updated" with every field ignored.
 */

import { getImportAppendPolicy, isDerivedModel } from '../components/registry.ts';
import { BULK_PROCESS_TIPOS } from '../concepts/section.ts';
import { INT4_MAX } from '../concepts/section_id.ts';
import {
	assertExplicitIdHeadroom,
	ExplicitIdRun,
	type LargeRaiseConfirmation,
} from '../db/explicit_id_guard.ts';
import { readExistingSectionIds } from '../db/matrix.ts';
import { acquireValueClaimLock, withTransaction } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { isDedaloError } from '../errors/index.ts';
import type { ErrorCode } from '../errors/registry.ts';
import { reportIssue } from '../errors/report_issue.ts';
import { resolveDataTipo } from '../ontology/alias.ts';
import {
	getMatrixTableFromTipo,
	getModelByTipo,
	getTranslatableByTipo,
} from '../ontology/resolver.ts';
import { currentDataLang } from '../resolve/request_lang.ts';
import { bornInCurrentTransaction, createSectionRecord } from '../section/record/create_record.ts';
import { saveComponentData } from '../section/record/save_component.ts';
import type { Principal } from '../security/permissions.ts';
import {
	authorizeRecordAccess,
	authorizeSectionTarget,
	type FrameOf,
} from '../security/write_door.ts';
import { withLiveBulkRun } from './bulk_run_registry.ts';
import {
	type ConformFailure,
	type ConformResult,
	conformImportData,
	groupItemsByLang,
	replaceLangGroups,
} from './import_data.ts';
import { coveredSlotImportRefusal, isFieldWriteRefusal } from './import_field_refusal.ts';
import {
	IRI_LABEL_MODEL,
	IRI_LABEL_SLOT,
	type LabelLocks,
	type LabelledIriItem,
	labelFrame,
	labelledItemsOf,
	lockLabelTexts,
	preallocateLabelledIds,
	resolveIriLabels,
} from './import_iri_label.ts';
import { lockLinkNames, resolveLinkFields } from './import_link.ts';
import { assertRecordLocks } from './import_lock_bound.ts';
import { assertSectionMembers } from './import_section_members.ts';
import { largeRaiseConfirmed } from './large_raise_confirm.ts';
import { omittedLines, sampledIssues } from './run_report.ts';

export interface MappedField {
	component_tipo: string;
	/** One or more flat values (multi-occurrence) to conform into this component. */
	values: string[];
	/**
	 * The values are TEXT taken from a source format that has no cell grammar
	 * (MARC21): conform reads them as text, never as a JSON/CSV cell — a MARC
	 * '[1987]' is a bracketed inferred date, not the number 1987. Absent = a cell.
	 */
	literal?: boolean;
	/**
	 * The mapper already refused the value (a MARC transform that produced
	 * nothing storable): reported as IGNORED, never written. Absent = none.
	 */
	refusal?: string;
	/**
	 * The mapper stored less than the source says (a MARC span kept as its first
	 * year): one `warnings` line once the field is written. Absent = none.
	 */
	warning?: string;
}

/**
 * A LINK: the record of `target.sectionTipo` whose name component
 * (`target.componentTipo`) holds exactly `text` — found, else CREATED with that
 * name — stored as a locator in `component_tipo` (Zotero container-title →
 * Series). Resolved INSIDE the record's transaction (import_link.ts): a created
 * name record carries the run's birth marker and rolls back with its record.
 */
export interface LinkField {
	component_tipo: string;
	target: { sectionTipo: string; componentTipo: string };
	text: string;
}

/**
 * AN OPERATOR-CHOSEN RECORD ADDRESS (owner ruling 2026-11-17): the section_id
 * the source file itself names for the record. THE NAMED EXCEPTION to the law
 * that an imported identifier is a code, never an address (audit DATA-08,
 * import_code_lookup.ts) — for the doors whose tool declares it
 * (`ToolServerModule.operatorAddressActions`, module.ts) only: Zotero has no
 * editable id, so the cataloguer writes it in `call-number`.
 */
export interface RecordAddress {
	/** The section_id: a canonical positive int4 (the door validated the text). */
	sectionId: number;
	/**
	 * A large counter raise to this address is confirmed (RCX-079): SET BY
	 * importMappedRecords ONLY, from its `confirmLargeRaise` option judged against
	 * the principal (large_raise_confirm.ts) — a door's own value is overwritten.
	 */
	largeRaiseConfirmed?: LargeRaiseConfirmation;
	/** The ids this run skipped (RDA-1727): SET BY importMappedRecords ONLY, one for the run. */
	explicitIds?: ExplicitIdRun;
	/**
	 * Asked INSIDE the record's transaction when a record ALREADY LIVES at the
	 * address (this write did not bear it), before any field is written — and
	 * only of a record the importer MAY WRITE (the record door is asked first,
	 * so this guard never reads a record outside the importer's scope): the
	 * refusal sentence, or null to write into it. A refusal rolls the record
	 * back and is reported as `RecordResult.refusal` (`resource.conflict`) — not
	 * a `failed` line.
	 */
	refusalFor?: (existing: {
		table: string;
		sectionTipo: string;
		sectionId: number;
	}) => Promise<string | null>;
}

/**
 * Why an EXISTING record was not written into: the record door's own refusal
 * (`perm.*` — a record the importer may not write: the one living at an
 * `address`, or one matched past the importer's scope,
 * {@link MappedRecord.unscopedMatch}) or the door's guard on an addressed record
 * (`resource.conflict`, {@link RecordAddress.refusalFor}).
 */
export interface RecordRefusal {
	code: ErrorCode;
	message: string;
	/** The record that refused the write — its id only, nothing it holds. */
	sectionId: number;
}

export interface MappedRecord {
	/** Existing section_id to update, or null to create a new record. */
	sectionId: number | null;
	/**
	 * Write AT this id instead: the record living there is updated, an absent
	 * one is CREATED at it (the counter raised with GREATEST). Requires
	 * `sectionId: null` and a run that names its `addressDoor`.
	 */
	address?: RecordAddress;
	/**
	 * `sectionId` was matched by a lookup that sees PAST the importer's scope
	 * (import_code_lookup.ts `resolveMappedCodesInWholeSection`): the record door
	 * is asked for the record AS A WHOLE, inside its transaction, before any
	 * field. Refused (`perm.*`) → the record is not written and the refusal is
	 * reported as `RecordResult.refusal` — which the door that set this MUST
	 * report (it is not a `failed` line).
	 */
	unscopedMatch?: true;
	/**
	 * The door's guard on the record a lookup MATCHED (`sectionId`), asked INSIDE
	 * the record's transaction before any field — after the record door when the
	 * match is `unscopedMatch` — with the same contract as
	 * {@link RecordAddress.refusalFor}: the refusal sentence (`resource.conflict`,
	 * reported as `RecordResult.refusal`, the record rolled back) or null to write.
	 * The match was made at PLAN time; this is where a door re-checks under the row
	 * lock that the record is still the one it matched (Zotero: a concurrent run of
	 * another library may have bound a legacy record since — U08 review).
	 */
	matchGuard?: RecordAddress['refusalFor'];
	/**
	 * The identifier this record carries, as the plan's lookup found it
	 * (import_code_lookup.ts `resolveMappedCodes` and its whole-section twin).
	 * A record planned as a CREATE or an ADDRESS claims it FIRST in its
	 * transaction and asks the lookup again under the claim (`claimedRecord`,
	 * RCD-22): the plan was made outside any transaction, so a concurrent run may
	 * have created the holder since. Ignored on a record the plan matched (its
	 * row lock serialises it, and `matchGuard` re-checks it).
	 */
	codeClaim?: CodeClaim;
	fields: MappedField[];
	/** Links resolved in the record's transaction (absent = none). */
	links?: LinkField[];
}

/**
 * One record's identifier claim (`MappedRecord.codeClaim`): the code component
 * it lives in, every spelling of it, and the plan's own lookup to ask again.
 */
export interface CodeClaim {
	/** The section whose code component holds the identifier (the one imported into). */
	sectionTipo: string;
	/** The code component. */
	componentTipo: string;
	/** Every spelling the lookup matched (the identifier and its `altCodes`): each claimed. */
	codes: readonly string[];
	/** The plan's lookup, asked again: the record holding the identifier now, or null. */
	holder: () => Promise<number | null>;
	/**
	 * The lookup saw the WHOLE section: a holder found under the claim is an
	 * `unscopedMatch` (asked of the record door as a record before any field).
	 */
	unscoped?: true;
}

/** What happened to one input record, in input order. */
export interface RecordResult {
	/** The record's index in the `records` the run was given. */
	index: number;
	/** The committed record id, or null when its transaction rolled back. */
	sectionId: number | null;
	/** True when the committed record was BORN by this run (false: updated, or rolled back). */
	created: boolean;
	/**
	 * Why the EXISTING record this one names (at its `address`, or its
	 * `unscopedMatch`) was not written into — the record door's refusal or
	 * `RecordAddress.refusalFor`'s; the record rolled back. Absent for every
	 * other outcome.
	 */
	refusal?: RecordRefusal;
}

export interface ImportReport {
	created: number;
	updated: number;
	failed: ConformFailure[];
	/**
	 * What a COMMITTED record stores differently from, or besides, what the source
	 * said (a number its field shortens, a label found on several records). Written,
	 * so never in `failed`; the door reports it (RDA-033).
	 */
	warnings: ConformFailure[];
	/** The section_ids of records CREATED by this run (for cleanup / reporting). */
	createdIds: number[];
	/**
	 * Every input record's outcome, in input order — what a door that acts on a
	 * record AFTER it committed (Zotero's PDF attachments) needs to address it.
	 */
	records: RecordResult[];
	/**
	 * The dd800 bulk-process record this run is attributed to. Every TM row the
	 * run wrote carries it, so `bulk_revert_process` can undo the whole import as
	 * ONE operation (audit DATA-20). Present whenever the run had anything to
	 * write — a run that refuses to mint one writes nothing at all.
	 *
	 * NULL means the run was EMPTY: no mapped records, so no data row was touched
	 * and there is nothing to attribute or revert. A dd800 minted for that would
	 * file an event that never happened in the operator's Processes list.
	 */
	bulkProcessId: number | null;
	/**
	 * Records the job was stopped before (a tray Cancel, the lane's deadline):
	 * nothing of them was written. 0 = the run reached every record.
	 */
	notReached: number;
}

/** The issue lists of a mapped import's ANSWER ({@link mappedReportLists}). */
export interface MappedReportLists {
	failed: ConformFailure[];
	failed_total: number;
	warnings: ConformFailure[];
	warnings_total: number;
	/** What the lists leave out, one `errors` line per list; none when they list everything. */
	omitted: string[];
}

/** Is this line about a record of which nothing was written (a rollback, the row verdict)? */
function isWholeRecordLine(line: ConformFailure): boolean {
	return line.component_tipo === '' || line.error !== undefined;
}

/**
 * The report's `failed` / `warnings` as a door ANSWERS them (RDA-713): samples of the
 * run_report.ts size, the exact counts beside them. One refused field per record of a
 * 200 000-record file was 300 MB of lines in the job's file and in every browser that
 * watched it. The {@link ImportReport} itself keeps every line: a door decides on it.
 */
export function mappedReportLists(
	report: Pick<ImportReport, 'failed' | 'warnings'>,
): MappedReportLists {
	const failed = sampledIssues(report.failed, isWholeRecordLine);
	const warnings = sampledIssues(report.warnings);
	const moreFailed = report.failed.length - failed.length;
	const moreWarnings = report.warnings.length - warnings.length;
	return {
		failed,
		failed_total: report.failed.length,
		warnings,
		warnings_total: report.warnings.length,
		omitted: [
			...omittedLines(moreFailed, failed.length, 'refused fields'),
			...omittedLines(moreWarnings, warnings.length, 'values stored differently'),
		],
	};
}

/** What a stopped run says in its report's `errors`; nothing when it was not stopped. */
export function stoppedImportLines(notReached: number, what = 'records'): string[] {
	return notReached > 0
		? [
				`The import was stopped: ${notReached} ${what} were not imported. What was imported before stays.`,
			]
		: [];
}

/**
 * The dd800 record that owns this import run — the twin of the CSV door's own
 * `createBulkProcessRecord`. Created BEFORE any data row is touched: a failure
 * here fails the RUN rather than importing unattributably. Exported for the one
 * other mapped door that writes through its own executor, tool_import_rdf's
 * ontology-driven import (tools/tool_import_rdf/server/rdf_import_execute.ts):
 * one mint, one label shape, never a second copy.
 */
export async function createBulkProcessRecord(
	sectionTipo: string,
	userId: number,
	options: { bulkLabel?: string; sourceFile?: string },
): Promise<number> {
	// ATOMIC (P0-7 review): the row and its label/file are ONE mint. Without the
	// wrap a failing label save correctly refused the run but left an ORPHAN
	// dd800 behind — an unlabelled row in the operator's Processes list,
	// attributed to nothing, that no revert will ever name.
	return await withTransaction(async () => {
		const bulkProcessId = await createSectionRecord(BULK_PROCESS_TIPOS.section, userId);
		const entries: [string, string][] = [
			[BULK_PROCESS_TIPOS.label, options.bulkLabel ?? `Mapped import into ${sectionTipo}`],
		];
		// The file name is the caller's to know (MARC21/Zotero/RDF each name their
		// own source): omitted rather than invented when the caller did not say.
		if (options.sourceFile !== undefined && options.sourceFile !== '') {
			entries.push([BULK_PROCESS_TIPOS.file, options.sourceFile]);
		}
		for (const [tipo, value] of entries) {
			await saveComponentData({
				componentTipo: tipo,
				sectionTipo: BULK_PROCESS_TIPOS.section,
				sectionId: bulkProcessId,
				lang: 'lg-nolan',
				changedData: [{ action: 'set_data', id: null, value: [{ value }] }],
				userId,
			});
		}
		return bulkProcessId;
	});
}

/** One mapped record's write, as it happened. Counters move only on a COMMIT. */
interface RecordOutcome {
	sectionId: number;
	wasCreated: boolean;
	failed: ConformFailure[];
}

/**
 * THE WRITE DOOR for one field (closure Step 3 req 10): a MATCHED record's
 * field through authorizeRecordAccess (grammar, section floor 1, the dd128-aware
 * pair, the write scope); a NEW record's field through authorizeSectionTarget
 * (the pair level — nothing references a record born in this transaction).
 * Answers the refusal sentence (IGNORED, never written) or null. Anything that
 * is not the door's refusal propagates (the record rolls back, the run reports).
 */
async function fieldRefusal(
	principal: Principal,
	sectionTipo: string,
	componentTipo: string,
	matchedId: number | null,
	frameOf?: FrameOf,
): Promise<string | null> {
	try {
		await authorizeImportField(principal, sectionTipo, componentTipo, matchedId, frameOf);
	} catch (error) {
		if (isFieldWriteRefusal(error)) {
			return `IGNORED: not writable by the importer (${error.code}) — the field was NOT written`;
		}
		throw error;
	}
	// A frame (frameOf) never writes the main's data: only a main field can be a
	// covered observer slot (reported and skipped — coveredSlotImportRefusal).
	return frameOf === undefined ? coveredSlotImportRefusal(componentTipo) : null;
}

/** Ask the write door for one field: the section pair for a NEW record, the record door for a matched one. */
async function authorizeImportField(
	principal: Principal,
	sectionTipo: string,
	componentTipo: string,
	matchedId: number | null,
	frameOf?: FrameOf,
): Promise<void> {
	if (matchedId === null) {
		await authorizeSectionTarget(
			principal,
			{ section_tipo: sectionTipo, tipo: componentTipo },
			{ level: 2, door: 'import_execute.field', frameOf },
		);
		return;
	}
	await authorizeRecordAccess(
		principal,
		{ section_tipo: sectionTipo, component_tipo: componentTipo, section_id: matchedId },
		{ mode: 'write', level: 2, sectionFloor: 1, door: 'import_execute.field', frameOf },
	);
}

/** Where one mapped record is written. */
interface RecordTarget {
	sectionId: number;
	/** The record this write found (null = a record this write CREATED). */
	matchedId: number | null;
}

/** One record's issues, kept OUTSIDE its transaction (a rolled-back record still reports them). */
interface RecordIssues {
	failed: ConformFailure[];
	/** What was written with a caveat — reported only when the record commits. */
	warnings: ConformFailure[];
	/** Set when the existing record refused the write (`livingRecordRefusal`, `matchedTarget`). */
	refusal: RecordRefusal | null;
	/**
	 * Set (to the record's id) when a FOUND record had NO field written — the
	 * RCY-176 row verdict (`writeMappedRecord`): reported with the CSV door's row
	 * line, never as a rollback of something.
	 */
	nothingWrittenInto: number | null;
}

/** THE WRITE DOOR for a create: the section level, consultation-capped. A refusal throws. */
async function authorizeCreate(principal: Principal, sectionTipo: string): Promise<void> {
	await authorizeSectionTarget(
		principal,
		{ section_tipo: sectionTipo },
		{ level: 2, door: 'import_execute.create' },
	);
}

/**
 * The record a mapped record writes into: the one at its ADDRESS, its matched
 * id, or a NEW record — asked of the write door first (a refusal throws and the
 * record's transaction rolls back), then born with the run's birth marker
 * (tm_role 3) so a revert knows the run made it (D2).
 */
async function recordTargetFor(
	record: MappedRecord,
	sectionTipo: string,
	principal: Principal,
	bulkProcessId: number,
	issues: RecordIssues,
): Promise<RecordTarget> {
	if (record.address !== undefined) {
		return addressedTarget(record.address, sectionTipo, principal, bulkProcessId, issues);
	}
	if (record.sectionId !== null) {
		return matchedTarget(record, record.sectionId, sectionTipo, principal, issues);
	}
	await authorizeCreate(principal, sectionTipo);
	const sectionId = await createSectionRecord(
		sectionTipo,
		principal.userId,
		new Date(),
		undefined,
		{
			bulkProcessId,
		},
	);
	return { sectionId, matchedId: null };
}

/**
 * The record a lookup MATCHED. One matched in the importer's own scope is
 * written as it always was (each field asks the record door). One matched past
 * that scope (`unscopedMatch`) is asked of the record door AS A RECORD first: a
 * record the importer may not write refuses the item — the id is named, nothing
 * of the record is read.
 */
async function matchedTarget(
	record: MappedRecord,
	sectionId: number,
	sectionTipo: string,
	principal: Principal,
	issues: RecordIssues,
): Promise<RecordTarget> {
	if (record.unscopedMatch === true) {
		const denied = await recordDoorRefusal(principal, sectionTipo, sectionId, MATCH_DOOR);
		if (denied !== null) throw refusedRecord(denied, sectionTipo, issues);
	}
	if (record.matchGuard !== undefined) {
		const table = await matrixTableOf(sectionTipo);
		const conflict = await record.matchGuard({ table, sectionTipo, sectionId });
		if (conflict !== null) {
			const refusal: RecordRefusal = { code: 'resource.conflict', message: conflict, sectionId };
			throw refusedRecord(refusal, sectionTipo, issues);
		}
	}
	return { sectionId, matchedId: sectionId };
}

/**
 * Note the refusal on the record's issues (it outlives the rollback) and answer
 * the throw that rolls the record's transaction back.
 */
function refusedRecord(
	refusal: RecordRefusal,
	sectionTipo: string,
	issues: RecordIssues,
): DedaloError {
	issues.refusal = refusal;
	return new DedaloError(refusal.code, {
		message: refusal.message,
		publicMessage: refusal.message,
		coordinates: { section_tipo: sectionTipo, section_id: refusal.sectionId },
	});
}

/**
 * Every address stamped with the run's judged confirmation and its one id account (a door's
 * own values never count).
 */
function withRaiseConfirmation(
	records: readonly MappedRecord[],
	confirmed: LargeRaiseConfirmation,
): readonly MappedRecord[] {
	const stamp = { largeRaiseConfirmed: confirmed, explicitIds: new ExplicitIdRun() };
	return records.map((record) =>
		record.address === undefined ? record : { ...record, address: { ...record.address, ...stamp } },
	);
}

/**
 * The record at an operator-chosen ADDRESS (`RecordAddress`). Decided INSIDE
 * the record's transaction, on what is true when it is written:
 *
 *  - NO record there (never one, or DELETED — a re-import after an error is a
 *    legitimate use) → CREATED at the id through the engine's explicit-id
 *    insert, after the create door. The counter rises with GREATEST; an address
 *    carrying a dead record's history opens a new generation epoch
 *    (createSectionRecord).
 *  - A record there — including one a concurrent writer bore since the door
 *    looked (the conflict-tolerant insert is then a no-op,
 *    `bornInCurrentTransaction` says so; never an earlier record of THIS run:
 *    `writeOrder`) → {@link livingRecordRefusal}: the record door, then
 *    `refusalFor`. Admitted, it is written as a MATCHED record: every field
 *    passes the record door (scope, the dd128-aware pair), never the create grant.
 */
async function addressedTarget(
	address: RecordAddress,
	sectionTipo: string,
	principal: Principal,
	bulkProcessId: number,
	issues: RecordIssues,
): Promise<RecordTarget> {
	const sectionId = address.sectionId;
	const table = await matrixTableOf(sectionTipo);
	const existed = (await readExistingSectionIds(table, sectionTipo, [sectionId])).has(sectionId);
	if (!existed && (await createAtAddress(table, sectionTipo, address, principal, bulkProcessId))) {
		return { sectionId, matchedId: null };
	}
	const refusal = await livingRecordRefusal(address, { table, sectionTipo, sectionId }, principal);
	// Thrown to roll the record's transaction back; reported from `issues`.
	if (refusal !== null) throw refusedRecord(refusal, sectionTipo, issues);
	return { sectionId, matchedId: sectionId };
}

/**
 * Why the record ALREADY LIVING at an address is not written into, or null.
 *
 * THE RECORD DOOR FIRST: an address reaches ANY id of the section — unlike the
 * code lookup, which only ever finds records in the importer's scope — so the
 * record is asked as a write target (section floor, the dd128-aware section
 * pair, the write scope) before the door's guard reads anything of it. A record
 * the importer may not write is REFUSED as an item — never "updated" with every
 * field ignored — and the guard's sentence (which tells whether the record
 * holds a key) is never built for it. Then the door's own guard (`refusalFor`).
 */
async function livingRecordRefusal(
	address: RecordAddress,
	existing: { table: string; sectionTipo: string; sectionId: number },
	principal: Principal,
): Promise<RecordRefusal | null> {
	const denied = await recordDoorRefusal(
		principal,
		existing.sectionTipo,
		existing.sectionId,
		ADDRESS_DOOR,
	);
	if (denied !== null) return denied;
	const conflict = (await address.refusalFor?.(existing)) ?? null;
	return conflict === null
		? null
		: { code: 'resource.conflict', message: conflict, sectionId: existing.sectionId };
}

/** The record door's name for a record living at an operator-chosen address. */
const ADDRESS_DOOR = 'import_execute.address';
/** …and for a record a lookup matched past the importer's scope. */
const MATCH_DOOR = 'import_execute.match';

/**
 * THE WRITE DOOR for an existing record, as a whole (the one at an address, or
 * one matched past the importer's scope): the level every field write
 * presupposes (section floor 1 — each field then needs its own pair at 2) and
 * the write scope. Answers the door's `perm.*` refusal, or null; anything else
 * propagates (the record rolls back, the run reports it).
 */
async function recordDoorRefusal(
	principal: Principal,
	sectionTipo: string,
	sectionId: number,
	door: typeof ADDRESS_DOOR | typeof MATCH_DOOR,
): Promise<RecordRefusal | null> {
	try {
		await authorizeRecordAccess(
			principal,
			{ section_tipo: sectionTipo, section_id: sectionId },
			{ mode: 'write', level: 1, sectionFloor: 1, door },
		);
		return null;
	} catch (error) {
		if (!isDedaloError(error) || !error.code.startsWith('perm.')) throw error;
		return {
			code: error.code,
			message: `record ${sectionId} exists and is not writable by the importer (${error.code}) — nothing was written into it`,
			sectionId,
		};
	}
}

/** Create the record AT the address; true when THIS transaction bore it (false: someone else's). */
async function createAtAddress(
	table: string,
	sectionTipo: string,
	address: RecordAddress,
	principal: Principal,
	bulkProcessId: number,
): Promise<boolean> {
	const { sectionId, explicitIds } = address;
	await authorizeCreate(principal, sectionTipo);
	// RCX-079: the address is USER INPUT (a call-number) — it may not raise the
	// section's counter past the headroom (explicit_id_guard.ts, W5's door)
	// unless a global admin confirmed the raise (large_raise_confirm.ts).
	await assertExplicitIdHeadroom(table, sectionTipo, sectionId, {
		door: 'import_execute.address',
		confirmedLargeRaise: address.largeRaiseConfirmed,
		...(explicitIds === undefined ? {} : { run: explicitIds }),
	});
	// conflictTolerant: the id may have been taken since the existence read; the
	// insert is then a no-op and writes no birth marker (the CSV door's posture).
	await createSectionRecord(sectionTipo, principal.userId, new Date(), sectionId, {
		conflictTolerant: true,
		bulkProcessId,
	});
	return bornInCurrentTransaction(table, sectionTipo, sectionId);
}

/** The section's matrix table, or the refusal of a section that has none. */
async function matrixTableOf(sectionTipo: string): Promise<string> {
	const table = await getMatrixTableFromTipo(sectionTipo);
	if (table === null) {
		throw new DedaloError('request.invalid_tipo', {
			message: `no matrix table for section '${sectionTipo}'`,
			coordinates: { section_tipo: sectionTipo },
		});
	}
	return table;
}

/** True (and the refusal reported) when the MAPPER refused this field's value. */
function mapperRefused(field: MappedField, sectionId: number, failed: ConformFailure[]): boolean {
	if (field.refusal === undefined) return false;
	failed.push({
		section_id: sectionId,
		data: field.values,
		component_tipo: field.component_tipo,
		msg: `IGNORED: ${field.refusal} — the field was NOT written`,
	});
	return true;
}

/**
 * True (and the refusal reported) when this field is not written: the MAPPER
 * already refused its value, or the write door refuses the field.
 */
async function refusedField(
	principal: Principal,
	sectionTipo: string,
	field: MappedField,
	matchedId: number | null,
	sectionId: number,
	failed: ConformFailure[],
): Promise<boolean> {
	if (mapperRefused(field, sectionId, failed)) return true;
	const refusal = await fieldRefusal(principal, sectionTipo, field.component_tipo, matchedId);
	if (refusal === null) return false;
	failed.push({
		section_id: sectionId,
		data: field.values,
		component_tipo: field.component_tipo,
		msg: refusal,
	});
	return true;
}

/**
 * Write ONE mapped record. Runs inside the caller's per-record transaction, so
 * everything it does — the record create and every component save — commits or
 * rolls back together.
 *
 * THE ROW VERDICT (RCY-176 — the CSV door's RCX-232 rule, in the ONE mapped
 * executor): a record this write FOUND (matched, or living at its address) of
 * which NO field was written was not updated — every field refused by the
 * door, by the mapper, by conform or by the save. It is not counted in
 * `updated` (its `RecordResult.sectionId` is null): every field's refusal line,
 * then the CSV door's row line "no field of this record was written — record N
 * was not updated". Its transaction is rolled back (nothing of it was written;
 * a link-name record a refused link created goes too). A record this write
 * CREATED stays created (its birth is a write).
 */
async function writeMappedRecord(
	record: MappedRecord,
	sectionTipo: string,
	principal: Principal,
	bulkProcessId: number,
	dataLang: string,
	issues: RecordIssues,
): Promise<RecordOutcome> {
	const failed = issues.failed;
	// FIRST, before the create and every field write: the record's identifier
	// claim (RCD-22 — its spellings, sorted, and the plan's lookup asked again),
	// THEN its iri label locks, once each, in sorted fold order (T0-12 — no
	// crossed-order deadlock), THEN its link-name locks, sorted too. One global
	// order (identifiers, labels, links, then records) leaves no cycle between
	// two records of two runs.
	const claimed = await claimedRecord(record, sectionTipo, issues);
	const locks = await lockRecordLabels(claimed, sectionTipo, dataLang);
	await lockRecordLinks(claimed);
	const written = await recordTargetFor(claimed, sectionTipo, principal, bulkProcessId, issues);
	const { sectionId, matchedId } = written;
	const scope: FieldWriteScope = {
		principal,
		sectionTipo,
		sectionId,
		matchedId,
		bulkProcessId,
		dataLang,
		failed,
		warnings: issues.warnings,
		locks,
	};
	const linkFields = await recordLinkFields(record, scope);
	let fieldsWritten = 0;
	for (const field of [...record.fields, ...linkFields]) {
		if (await writeMappedField(field, scope)) fieldsWritten++;
	}
	if (matchedId !== null && fieldsWritten === 0) {
		issues.nothingWrittenInto = sectionId;
		throw nothingWrittenInto(sectionTipo, sectionId);
	}
	return { sectionId, wasCreated: matchedId === null, failed };
}

/** What every field write of one record needs. */
interface FieldWriteScope {
	principal: Principal;
	sectionTipo: string;
	sectionId: number;
	/** The record this write found (null = a record this write CREATED). */
	matchedId: number | null;
	bulkProcessId: number;
	dataLang: string;
	/** The record's report lines (kept outside its transaction). */
	failed: ConformFailure[];
	warnings: ConformFailure[];
	/** The record's iri label locks, taken before its first write. */
	locks: LabelLocks;
}

/**
 * The RCY-176 verdict as the throw that ends the record's transaction: a found
 * record of which no field was written. Rolled back rather than committed, so a
 * link-name record a refused link field created goes with it — nothing of the
 * item is written. Reported from `issues.nothingWrittenInto`
 * (`reportNothingWritten`), never as a rollback line.
 */
function nothingWrittenInto(sectionTipo: string, sectionId: number): DedaloError {
	return new DedaloError('record.save_failed', {
		message: `no field of record ${sectionId} was written — not updated`,
		coordinates: { section_tipo: sectionTipo, section_id: sectionId },
	});
}

/**
 * Write ONE mapped field into the record; true when it was WRITTEN (at least one
 * lang slice saved — an explicit empty is a written clear). Every refusal — the
 * door's, the mapper's, an unknown tipo, conform, the label step, the save — is
 * a report line and answers false.
 */
async function writeMappedField(field: MappedField, scope: FieldWriteScope): Promise<boolean> {
	const { principal, sectionTipo, sectionId, matchedId, failed } = scope;
	if (await refusedField(principal, sectionTipo, field, matchedId, sectionId, failed)) {
		return false;
	}
	const model = await getModelByTipo(field.component_tipo);
	if (model === null) {
		failed.push({
			section_id: sectionId,
			data: '',
			component_tipo: field.component_tipo,
			msg: 'IGNORED: unknown component tipo',
		});
		return false;
	}
	const conformed = await conformFieldValues(field, model, scope);
	if (conformed === null) return false;
	const labels = await prepareFieldLabels(
		{ ...scope, field },
		conformed.groups,
		conformed.labelled,
	);
	if (labels.refusal !== null) {
		failed.push({
			section_id: sectionId,
			data: field.values,
			component_tipo: field.component_tipo,
			msg: labels.refusal,
		});
		return false;
	}
	const mainRefusals = await saveFieldGroups(labels.groups, {
		field,
		sectionTipo,
		sectionId,
		userId: principal.userId,
		bulkProcessId: scope.bulkProcessId,
		failed,
	});
	// A refused main save of a LABELLED field throws inside: the record rolls back.
	await writeFieldLabelFrames(labels, mainRefusals, { ...scope });
	return mainRefusals.length < labels.groups.size;
}

/**
 * Conform every value of one field, grouped by lang — or null when the field is
 * REFUSED (its lines pushed).
 *
 * Group by lang across ALL of the field's values: a lang-keyed conform result
 * (a translatable export) or v7 raw items carrying their own lang must be saved
 * ONE LANG AT A TIME — set_data is lang-sliced (PHP set_data_lang), and a flat
 * merged save would lose translations.
 *
 * A REFUSED cell and an EXPLICIT EMPTY are opposite intents and must not share a
 * write. `set_data []` is the import's CLEAR — the source said "no value". A
 * conform error says the cell was never readable, and the refusal message
 * promises the stored value was left untouched; so a field with ANY refused
 * value is not written at all. Same per-column all-or-nothing the CSV executor
 * applies (import_csv_execute.ts: an errored column is skipped before any
 * saveComponentData).
 */
async function conformFieldValues(
	field: MappedField,
	model: string,
	scope: FieldWriteScope,
): Promise<{ groups: Map<string, unknown[]>; labelled: LabelledIriItem[] } | null> {
	// THE REQUEST's data language, not the install default (audit DATA-01).
	const translatable = await getTranslatableByTipo(field.component_tipo);
	const componentLang = translatable ? scope.dataLang : 'lg-nolan';
	const groups = new Map<string, unknown[]>();
	// T0-12: the iri label intents of every value, as item references.
	const labelled: LabelledIriItem[] = [];
	let refused = false;
	for (const value of field.values) {
		const conform = await conformImportData({
			model,
			importValue: value,
			columnName: field.component_tipo,
			sectionTipo: scope.sectionTipo,
			sectionId: scope.sectionId,
			componentTipo: field.component_tipo,
			lang: componentLang,
			literal: field.literal,
		});
		if (conform.errors.length > 0) {
			scope.failed.push(...conform.errors);
			refused = true;
			continue;
		}
		reportWarnings(field, conform, scope);
		labelled.push(...labelledItemsOf(conform.result, conform.derivedFrames));
		mergeLangGroups(groups, conform.result, componentLang);
	}
	if (refused) {
		reportDroppedSiblings(field, groups, scope);
		return null;
	}
	const saved = await savedLangGroups({ field, model, componentLang }, groups, scope);
	if (saved === null) return null;
	reportMapperWarning(field, scope);
	return { groups: saved, labelled };
}

/** The mapper's own warning of a field that is written (MappedField.warning). */
function reportMapperWarning(field: MappedField, scope: FieldWriteScope): void {
	if (field.warning === undefined) return;
	scope.warnings.push({
		section_id: scope.sectionId,
		data: field.values,
		component_tipo: field.component_tipo,
		msg: field.warning,
	});
}

/** One value's warnings as report lines, and one line for those it does not list. */
function reportWarnings(field: MappedField, conform: ConformResult, scope: FieldWriteScope): void {
	const { warnings, warningsOmitted = 0 } = conform;
	scope.warnings.push(...warnings);
	for (const msg of omittedLines(warningsOmitted, warnings.length, 'warnings of this value')) {
		scope.warnings.push({
			section_id: scope.sectionId,
			data: null,
			component_tipo: field.component_tipo,
			msg,
		});
	}
}

/**
 * The language groups the field saves, or null when it is REFUSED (its line pushed).
 * Judged over the field's values TOGETHER: each may bring one language (RDA-604).
 */
async function savedLangGroups(
	target: { field: MappedField; model: string; componentLang: string },
	groups: Map<string, unknown[]>,
	scope: FieldWriteScope,
): Promise<Map<string, unknown[]> | null> {
	const { field, model, componentLang } = target;
	// no value at all is one empty save: the clear
	if (groups.size === 0) return new Map([[componentLang, []]]);
	const lanes = await replaceLangGroups(groups, { tipo: field.component_tipo, model });
	if ('groups' in lanes) return lanes.groups;
	scope.failed.push({
		section_id: scope.sectionId,
		data: field.values,
		component_tipo: field.component_tipo,
		msg: lanes.failure,
	});
	return null;
}

/** Add one conformed value's items to the field's per-lang groups. */
function mergeLangGroups(
	groups: Map<string, unknown[]>,
	result: unknown,
	componentLang: string,
): void {
	for (const [lang, items] of groupItemsByLang(result, componentLang)) {
		const group = groups.get(lang);
		if (group === undefined) groups.set(lang, [...items]);
		else group.push(...items);
	}
}

/**
 * The dropped-siblings line: a multi-occurrence field whose other values DID
 * conform is still not written, so say so — silence here would read as "only
 * the bad one was skipped".
 */
function reportDroppedSiblings(
	field: MappedField,
	groups: ReadonlyMap<string, unknown[]>,
	scope: FieldWriteScope,
): void {
	if (groups.size === 0) return;
	scope.failed.push({
		section_id: scope.sectionId,
		data: field.values,
		component_tipo: field.component_tipo,
		msg: 'IGNORED: the field was NOT written — one of its values was refused, so the record keeps its stored value',
	});
}

/**
 * THE IDENTIFIER CLAIM (audit RCD-22). The plan turned the record's identifier
 * into an address OUTSIDE any transaction, so "no holder" may be stale: a
 * concurrent run of the same export creates the holder in between, and a
 * create here would be a SECOND record with one key — after which every run
 * carrying it is refused as ambiguous. So a record planned as a CREATE or an
 * ADDRESS claims every spelling of its identifier (the value-claim lock, sorted)
 * and asks the plan's lookup again UNDER the claim: a concurrent claimant has
 * committed by then (READ COMMITTED sees its holder) or has not started.
 * A record the plan MATCHED is returned as it is.
 */
async function claimedRecord(
	record: MappedRecord,
	sectionTipo: string,
	issues: RecordIssues,
): Promise<MappedRecord> {
	const claim = record.codeClaim;
	if (claim === undefined || record.sectionId !== null) return record;
	await lockCodeClaim(claim);
	return reconciledRecord(record, claim, await claim.holder(), { sectionTipo, issues });
}

/**
 * Take a code claim's value-claim locks — every spelling once, SORTED (one global
 * order: no crossed-order deadlock between two claimants of overlapping spellings).
 * The ONE door every creator keyed by a code queues on: the mapped importers here,
 * and the bibliography acquisition's Publication create (publication_claim.ts) —
 * a private key beside it is a second queue, i.e. two records for one key.
 * Inside the claiming transaction (the primitive refuses outside one).
 */
export async function lockCodeClaim(
	claim: Pick<CodeClaim, 'sectionTipo' | 'componentTipo' | 'codes'>,
): Promise<void> {
	// RCX-082: the claim keys the STORED component — a component_alias and its
	// target are one key, so two runs naming the same identifier through either
	// spelling queue on ONE lock.
	const dataTipo = await resolveDataTipo(claim.componentTipo);
	const codes = [...new Set(claim.codes)].sort();
	assertRecordLocks(codes.length, 'identifiers');
	for (const code of codes) {
		await acquireValueClaimLock(claim.sectionTipo, dataTipo, code);
	}
}

/**
 * The record as the claimed lookup found it: no holder → as planned; a holder
 * and no address → written INTO the holder, as the update a sequential run
 * makes (an `unscopedMatch` when the lookup saw the whole section); an address
 * whose identifier is held by ANOTHER record → refused (`resource.conflict`),
 * never a second holder.
 */
function reconciledRecord(
	record: MappedRecord,
	claim: CodeClaim,
	holder: number | null,
	scope: { sectionTipo: string; issues: RecordIssues },
): MappedRecord {
	if (holder === null) return record;
	const address = record.address;
	if (address === undefined) {
		return { ...record, sectionId: holder, ...(claim.unscoped ? { unscopedMatch: true } : {}) };
	}
	if (holder === address.sectionId) return record;
	const message = `the identifier '${claim.codes[0]}' this item carries is held by record ${holder} — created since this import looked — not by record ${address.sectionId}, the record it is addressed at. The import cannot tell which record the item means, so it was not imported. Correct the address, or resolve the two records first.`;
	throw refusedRecord(
		{ code: 'resource.conflict', message, sectionId: address.sectionId },
		scope.sectionTipo,
		scope.issues,
	);
}

/** The record's link-name locks (import_link.ts), after its label locks. */
async function lockRecordLinks(record: MappedRecord): Promise<void> {
	await lockLinkNames(record.links ?? []);
}

/**
 * The record's LINKS as mapped fields (import_link.ts): each link's component
 * asked of the write door first, then its record found or created inside this
 * transaction. A refused link is reported on the record and writes nothing.
 */
async function recordLinkFields(
	record: MappedRecord,
	target: {
		principal: Principal;
		sectionTipo: string;
		sectionId: number;
		/** The record this write found (null = one it created). */
		matchedId: number | null;
		bulkProcessId: number;
		dataLang: string;
		failed: ConformFailure[];
	},
): Promise<MappedField[]> {
	const { principal, sectionTipo, sectionId } = target;
	const scope = {
		principal,
		bulkProcessId: target.bulkProcessId,
		dataLang: target.dataLang,
		fieldRefusal: (componentTipo: string) =>
			fieldRefusal(principal, sectionTipo, componentTipo, target.matchedId),
	};
	return resolveLinkFields(record.links ?? [], scope, (line) =>
		target.failed.push({ ...line, section_id: sectionId }),
	);
}

/**
 * Save one field's lang groups, one set_data per lang. A REFUSED save is a
 * per-field failure, never a silent no-op: the write engine answers
 * `{ok:false, message}` for a refusal it wants the caller to show (ONT-TLD,
 * consultation-only, dataframe pairing …); discarding it reported "N updated,
 * 0 failed" for a run that wrote nothing, which is the one outcome an importer
 * must never produce. Answers the refusal messages ([] = EVERY lang saved).
 */
async function saveFieldGroups(
	groups: ReadonlyMap<string, unknown[]>,
	target: {
		field: MappedField;
		sectionTipo: string;
		sectionId: number;
		userId: number;
		bulkProcessId: number;
		failed: ConformFailure[];
	},
): Promise<string[]> {
	const refusals: string[] = [];
	for (const [lang, items] of groups) {
		const outcome = await saveComponentData({
			componentTipo: target.field.component_tipo,
			sectionTipo: target.sectionTipo,
			sectionId: target.sectionId,
			lang,
			changedData: [{ action: 'set_data', id: null, value: items }],
			userId: target.userId,
			// The run's attribution: without it the TM rows land with a NULL
			// bulk_process_id and the import cannot be reverted as one operation.
			bulkProcessId: target.bulkProcessId,
		});
		if (outcome.ok === false) {
			target.failed.push({
				section_id: target.sectionId,
				data: items,
				component_tipo: target.field.component_tipo,
				msg: `IGNORED: ${outcome.message}`,
			});
			refusals.push(`${lang}: ${outcome.message}`);
		}
	}
	return refusals;
}

// ---------------------------------------------------------------------------
// component_iri LABELS (T0-12) — the mapped door's half of the CSV executor's
// rule (import_csv_execute.ts writeLabelledIriColumn): the labels are resolved
// inside the record's transaction (import_iri_label.ts), the labelled items'
// ids pre-allocated, and one dd560 frame written per labelled item.
// ---------------------------------------------------------------------------

/**
 * The record's iri label locks, BEFORE its first write (import_iri_label.ts
 * `lockLabelTexts`): every value of every `component_iri` field conformed once
 * more (conform is pure — the main pass reports its errors, this one only reads
 * the label intents), the texts locked once each in sorted fold order. A field
 * later refused only locks a label it does not use.
 */
async function lockRecordLabels(
	record: MappedRecord,
	sectionTipo: string,
	dataLang: string,
): Promise<LabelLocks> {
	const labelled: LabelledIriItem[] = [];
	for (const field of record.fields) {
		const model = await getModelByTipo(field.component_tipo);
		if (model !== IRI_LABEL_MODEL) continue;
		for (const importValue of field.values) {
			const conform = await conformImportData({
				model,
				importValue,
				columnName: field.component_tipo,
				sectionTipo,
				sectionId: addressOf(record) ?? 0,
				componentTipo: field.component_tipo,
				lang: dataLang,
				literal: field.literal,
			});
			if (conform.errors.length > 0) continue; // the main pass refuses the field
			labelled.push(...labelledItemsOf(conform.result, conform.derivedFrames));
		}
	}
	return lockLabelTexts(labelled);
}

/** What a field's label step needs of the record being written. */
interface FieldLabelScope {
	principal: Principal;
	sectionTipo: string;
	sectionId: number;
	/** The matched record id (null = a record this run created). */
	matchedId: number | null;
	bulkProcessId: number;
	field: MappedField;
	warnings: ConformFailure[];
	/** The record's iri label locks, taken before its first write (`lockRecordLabels`). */
	locks: LabelLocks;
}

/** A field's groups to save, and the frames to write after them — or why the field is refused. */
interface FieldLabels {
	groups: Map<string, unknown[]>;
	/** The main data tipo the frames pair with (an alias's target). */
	mainTipo: string;
	pairings: { idKey: number; labelId: number }[];
	refusal: string | null;
}

/**
 * The label step of one field: nothing to do without labels. Otherwise the
 * label slot is asked of the write door (paired with its main, T0-4), the
 * labels resolved (a refusal — unknown label id, a label the importer may not
 * create — refuses the FIELD: nothing written, never an iri label-less) and
 * every labelled item's FINAL id pre-allocated in the transaction.
 */
async function prepareFieldLabels(
	scope: FieldLabelScope,
	groups: Map<string, unknown[]>,
	labelled: readonly LabelledIriItem[],
): Promise<FieldLabels> {
	const componentTipo = scope.field.component_tipo;
	const mainTipo = await resolveDataTipo(componentTipo);
	const unchanged: FieldLabels = { groups, mainTipo, pairings: [], refusal: null };
	if (labelled.length === 0) return unchanged;
	const doorRefusal = await fieldRefusal(
		scope.principal,
		scope.sectionTipo,
		IRI_LABEL_SLOT,
		scope.matchedId,
		{ mainTipo },
	);
	if (doorRefusal !== null) return { ...unchanged, refusal: doorRefusal };
	const resolution = await resolveIriLabels(labelled, {
		principal: scope.principal,
		userId: scope.principal.userId,
		bulkProcessId: scope.bulkProcessId,
		componentTipo,
		locks: scope.locks,
	});
	if (!resolution.ok) return { ...unchanged, refusal: resolution.refusal };
	for (const msg of resolution.warnings) {
		scope.warnings.push({
			section_id: scope.sectionId,
			data: null,
			component_tipo: componentTipo,
			msg,
		});
	}
	const table = await getMatrixTableFromTipo(scope.sectionTipo);
	if (table === null) {
		throw new DedaloError('request.invalid_tipo', {
			message: `no matrix table for section '${scope.sectionTipo}'`,
			coordinates: { section_tipo: scope.sectionTipo },
		});
	}
	const prepared = await preallocateLabelledIds(groups, labelled, {
		table,
		sectionTipo: scope.sectionTipo,
		sectionId: scope.sectionId,
		dataTipo: mainTipo,
	});
	const pairings = labelled.map(({ item }) => ({
		idKey: prepared.idOf.get(item) as number,
		labelId: resolution.labelOf.get(item) as number,
	}));
	return { groups: prepared.groups, mainTipo, pairings, refusal: null };
}

/**
 * ONE dd560 save for every labelled item of the field, each with its pairing:
 * the paired merge replaces THAT item's frames only. A refused frame save THROWS — the record's
 * transaction rolls back rather than keep an iri whose label was dropped.
 *
 * A LABELLED field whose main save was refused (any lang) THROWS too, before a
 * frame is written: the labels it may have CREATED and the lang slices that
 * DID save would otherwise commit without their frames (an orphan label, a
 * frameless iri). The record's transaction rolls it all back and the run
 * reports the record as not written, naming the refusal. An unlabelled field
 * keeps the per-field failure line (`mainRefusals` already pushed it).
 */
async function writeFieldLabelFrames(
	labels: FieldLabels,
	mainRefusals: readonly string[],
	record: { sectionTipo: string; sectionId: number; bulkProcessId: number; principal: Principal },
): Promise<void> {
	if (labels.pairings.length === 0) return;
	if (mainRefusals.length > 0) {
		throw new DedaloError('record.save_failed', {
			message: `the labelled iri field '${labels.mainTipo}' was refused (${mainRefusals.join('; ')}) — the record is rolled back with its labels and frames`,
			coordinates: { section_tipo: record.sectionTipo, tipo: labels.mainTipo },
		});
	}
	// ONE slot save for every labelled item (SaveRequest.frameBatch, owner ruling
	// 2026-12-14 "collapse per field per run"): N per-item saves each rewrote the
	// main's whole history pair — O(N²) bytes for one field.
	const outcome = await saveComponentData({
		componentTipo: IRI_LABEL_SLOT,
		sectionTipo: record.sectionTipo,
		sectionId: record.sectionId,
		lang: 'lg-nolan',
		changedData: labels.pairings.map(({ labelId }) => ({
			action: 'set_data' as const,
			id: null,
			value: [labelFrame(labelId)],
		})),
		callerDataframe: {
			main_component_tipo: labels.mainTipo,
			id_key: labels.pairings[0]?.idKey,
		},
		frameBatch: labels.pairings.map(({ idKey }) => idKey),
		userId: record.principal.userId,
		bulkProcessId: record.bulkProcessId,
	});
	if (outcome.ok === false) {
		throw new DedaloError('record.save_failed', {
			message: `iri label frames refused for '${labels.mainTipo}': ${outcome.message}`,
			coordinates: { tipo: IRI_LABEL_SLOT },
		});
	}
}

/**
 * 5. A DERIVED COMPONENT IS NEVER AN IMPORT TARGET (descriptor `derived`,
 * registry isDerivedModel — the twin of tool_import_dedalo_csv's column
 * refusal and import_csv_execute's backstop). A derived model owns no stored
 * value: a set_data on it would write bytes no read serves (component_inverse,
 * component_relation_index, component_external) or, for
 * component_relation_children, RE-PARENT records through the write-through from
 * a mapped cell. The whole run is refused — typed (`request.invalid`, public),
 * naming the field, its model and what to import instead — before the dd800
 * mint and before any record is touched. Checked on the field tipo AND its
 * data tipo (a component_alias onto a derived target is the same write).
 */
async function assertNoDerivedField(
	records: readonly MappedRecord[],
	sectionTipo: string,
): Promise<void> {
	const tipos = new Set(records.flatMap((record) => record.fields.map((f) => f.component_tipo)));
	for (const tipo of tipos) {
		const dataTipo = await resolveDataTipo(tipo);
		for (const candidate of new Set([tipo, dataTipo])) {
			const model = await getModelByTipo(candidate);
			if (model === null || !isDerivedModel(model)) continue;
			const policy = getImportAppendPolicy(model);
			const instead = typeof policy === 'object' ? ` — ${policy.refuse}` : '';
			throw new DedaloError('request.invalid', {
				message: `mapped import refused: field '${tipo}' (${model}) is derived — computed, nothing stored to import${instead}`,
				publicMessage: `Import refused: field '${tipo}' (${model}) is derived — computed, nothing stored to import${instead}`,
				coordinates: { section_tipo: sectionTipo, tipo },
			});
		}
	}
}

/** Every component tipo a run writes INTO its records: the fields and the link slots. */
function writtenTipos(records: readonly MappedRecord[]): string[] {
	return records.flatMap((record) => [
		...record.fields.map((field) => field.component_tipo),
		...(record.links ?? []).map((link) => link.component_tipo),
	]);
}

/** The id a mapped record names before it is written: its address, else its matched id. */
function addressOf(record: MappedRecord): number | null {
	return record.address?.sectionId ?? record.sectionId;
}

/** True when `sectionId` can be a matrix row's id: a positive int4. */
function isRecordNumber(sectionId: number): boolean {
	return Number.isInteger(sectionId) && sectionId >= 1 && sectionId <= INT4_MAX;
}

/**
 * Why `addressDoor` ('<tool>.<action>') may address a record by id: the reason
 * its OWN tool declares (`ToolServerModule.operatorAddressActions`), or null.
 * Core names no tool here (core_tool_edge_tripwire): the exception is declared
 * by the door that has it, validated at load, and the declaring set is pinned
 * by marc_identity_native. The loader is a DYNAMIC edge (it imports every tool,
 * and the import tools import this module — import_scc_tripwire).
 */
async function addressDoorReason(addressDoor: string | undefined): Promise<string | null> {
	const [toolName, action] = (addressDoor ?? '').split('.');
	if (toolName === undefined || action === undefined) return null;
	const { getLoadedTool } = await import('./loader.ts');
	const loaded = await getLoadedTool(toolName);
	return loaded?.module.operatorAddressActions?.[action] ?? null;
}

/**
 * 6. AN ADDRESS IS ONE NAMED DOOR'S (header). Any record carrying
 * `MappedRecord.address` refuses the RUN — `internal.invariant`, before the
 * dd800 mint and any write — unless the run names a door whose tool declares
 * the capability ({@link addressDoorReason}), the address is a positive int4
 * (the backstop of the door's own text check) and the record names no OTHER
 * id. A door that maps an external identifier (MARC21's control number) can
 * therefore never reach a record by id: it would have to build an address,
 * name itself here AND declare the capability in its own module.
 */
async function assertAddressDoor(
	records: readonly MappedRecord[],
	addressDoor: string | undefined,
): Promise<void> {
	const addressed = records.filter((record) => record.address !== undefined);
	if (addressed.length === 0) return;
	if ((await addressDoorReason(addressDoor)) === null) {
		throw new DedaloError('internal.invariant', {
			message: `mapped import refused: ${addressed.length} record(s) carry an operator-chosen address, but '${addressDoor ?? '(no door named)'}' is not a door that may address a record by id (its tool declares no operatorAddressActions entry for it) — an imported identifier is a code, never an address`,
		});
	}
	const malformed = addressed.find(
		(record) => record.sectionId !== null || !isRecordNumber(record.address?.sectionId ?? 0),
	);
	if (malformed !== undefined) {
		throw new DedaloError('internal.invariant', {
			message: `mapped import refused: an address must be a positive int4 on a record that names no other id (got address ${malformed.address?.sectionId}, sectionId ${malformed.sectionId})`,
		});
	}
}

/**
 * Report a record whose transaction rolled back. The row is rolled back, so the
 * run continues and REPORTS it — an engine fault used to escape here and discard
 * the whole report, `createdIds` included, leaving the operator with records
 * they could not find.
 */
function rollbackLines(
	record: MappedRecord,
	sectionTipo: string,
	error: unknown,
	recordFailed: readonly ConformFailure[],
): ConformFailure[] {
	const sectionId = addressOf(record) ?? 0;
	// The thrown value goes to the log; the line carries its registered body
	// (P2-23 — a driver message never reaches the report).
	const line: ConformFailure = {
		section_id: sectionId,
		data: '',
		component_tipo: sectionTipo,
		msg: 'IGNORED: the record was not written',
		error: reportIssue(error, {
			subsystem: 'import',
			subject: sectionId > 0 ? `record ${sectionId}` : 'new record',
			code: 'tool.action_failed',
			coordinates: { section_tipo: sectionTipo, section_id: sectionId },
		}),
	};
	// …and the record's OTHER issues (a conform refusal of another field …),
	// addressed like the rollback line: a created id was rolled back with it.
	return [line, ...recordFailed.map((issue) => ({ ...issue, section_id: sectionId }))];
}

/**
 * THE ROW VERDICT's lines (RCY-176), the CSV door's shape exactly
 * (import_csv_execute.ts, RCX-232): every field's refusal line, then ONE row
 * line naming the record that was not updated.
 */
function reportNothingWritten(
	failed: ConformFailure[],
	sectionId: number,
	fieldLines: readonly ConformFailure[],
): void {
	failed.push(...fieldLines, {
		section_id: sectionId,
		data: null,
		component_tipo: '',
		msg: `IGNORED: no field of this record was written — record ${sectionId} was not updated`,
	});
}

/** What every record of one run is written with. */
interface RunScope {
	sectionTipo: string;
	principal: Principal;
	bulkProcessId: number;
	dataLang: string;
}

/** One input record as the run left it: its outcome and its report lines. */
interface WrittenRecord {
	result: RecordResult;
	failed: ConformFailure[];
	/** Present on a committed record only. */
	warnings?: readonly ConformFailure[];
}

/**
 * THE ORDER THE RECORDS ARE WRITTEN IN (input indexes): every ADDRESSED record
 * first, HIGHEST address first, then the rest in input order.
 *
 * Whatever the run allocates takes the section counter's next id: an
 * unaddressed record, and a record a LINK creates when its target is the
 * section imported into. Written in input order, such a record could be born
 * at the very id a LATER record of the same file names — an id that was free
 * when the run began. The later record then found "a record there": refused
 * when that record held a key (rule 3 says it is created there), and ADOPTED
 * when it held none — two references merged into one record, reported as an
 * update. The explicit-id insert raises the counter (GREATEST) to its id, so
 * once the HIGHEST address is written every allocation of the run lands beyond
 * every id the file names. A door without addresses (MARC21, RDF) keeps the
 * input order exactly.
 *
 * An addressed record that ROLLS BACK leaves its id free, and a later
 * allocation may take it: the item is then reported as not written, and no
 * reference is merged into another.
 */
function writeOrder(records: readonly MappedRecord[]): number[] {
	const addressed: { index: number; sectionId: number }[] = [];
	const rest: number[] = [];
	for (const [index, record] of records.entries()) {
		if (record.address === undefined) rest.push(index);
		else addressed.push({ index, sectionId: record.address.sectionId });
	}
	addressed.sort((a, b) => b.sectionId - a.sectionId);
	return [...addressed.map((entry) => entry.index), ...rest];
}

/**
 * ONE TRANSACTION PER RECORD (the CSV door's posture): a failure part-way
 * through a record leaves NO half-written record behind, and the run goes on.
 */
async function writeInOwnTransaction(
	record: MappedRecord,
	index: number,
	run: RunScope,
): Promise<WrittenRecord> {
	// The record's issues, kept OUTSIDE its transaction: a rolled-back record
	// still reports them next to the rollback line.
	const issues: RecordIssues = {
		failed: [],
		warnings: [],
		refusal: null,
		nothingWrittenInto: null,
	};
	const { sectionTipo, principal, bulkProcessId, dataLang } = run;
	try {
		const outcome = await withTransaction(() =>
			writeMappedRecord(record, sectionTipo, principal, bulkProcessId, dataLang, issues),
		);
		return {
			result: { index, sectionId: outcome.sectionId, created: outcome.wasCreated },
			failed: outcome.failed,
			warnings: issues.warnings,
		};
	} catch (error) {
		// swallow:probe rollback sentinel carries its payload in issues; any other error is reported on failed
		if (isDedaloError(error)) {
			const sentinel = sentinelResultForCode(error.code, index, issues);
			if (sentinel !== null) return sentinel;
		}
		return {
			result: { index, sectionId: null, created: false },
			failed: rollbackLines(record, sectionTipo, error, issues.failed),
		};
	}
}

function sentinelResultForCode(
	code: ErrorCode,
	index: number,
	issues: RecordIssues,
): WrittenRecord | null {
	if (issues.refusal !== null && code === issues.refusal.code) {
		return {
			result: { index, sectionId: null, created: false, refusal: issues.refusal },
			failed: [],
		};
	}
	if (code === 'record.save_failed' && issues.nothingWrittenInto !== null) {
		const failed: ConformFailure[] = [];
		reportNothingWritten(failed, issues.nothingWrittenInto, issues.failed);
		return { result: { index, sectionId: null, created: false }, failed };
	}
	return null;
}

/**
 * Execute an import of mapped records into `sectionTipo`. Creates a record per
 * mapped record when sectionId is null. Each field's flat values are conformed
 * (wrapping into {value} items for value-property models) and merged into a single
 * set_data. Per-field failures are collected, never aborting the run.
 *
 * `options` is how a door names its run in the dd800 Processes list; it is
 * optional so the existing MARC21/Zotero/RDF call sites keep working, and the
 * bulk process is created either way. `addressDoor` is the door's NAME
 * ('<tool>.<action>') when its records carry an operator-chosen `address`
 * (assertAddressDoor).
 */
export async function importMappedRecords(
	input: readonly MappedRecord[],
	sectionTipo: string,
	principal: Principal,
	options: {
		bulkLabel?: string;
		sourceFile?: string;
		addressDoor?: string;
		/** The request's large-raise confirmation, UNJUDGED: honoured for a global admin only. */
		confirmLargeRaise?: unknown;
		/** The job's stop signal, asked between records (each record is one transaction). */
		signal?: AbortSignal | undefined;
		/**
		 * What else the door writes under the run's id once its records committed (Zotero's
		 * attachments): done while the run is still LIVE, so no revert is accepted before it
		 * ends (bulk_run_registry.ts, "wrap EVERYTHING the run writes").
		 */
		whileLive?: (report: ImportReport) => Promise<void>;
	} = {},
): Promise<ImportReport> {
	const userId = principal.userId;
	const records = withRaiseConfirmation(
		input,
		largeRaiseConfirmed(principal, options.confirmLargeRaise),
	);

	// STOPPED BEFORE ITS FIRST WRITE (RDA-760): no record, so no run to file either.
	const stoppedBefore = options.signal?.aborted === true;
	// NOTHING TO WRITE, NOTHING TO ATTRIBUTE (P0-7 review). Every caller can reach
	// here with an empty mapped set — a MARC21 batch whose every staged file
	// failed to parse, a Zotero/RDF export with no subjects, a map that matched no
	// column — and each of them already reports its own parse errors. Minting a
	// dd800 for that files an event that never happened in the operator's
	// Processes list, and it is the one dd800 no revert can ever be about.
	if (records.length === 0 || stoppedBefore) {
		return {
			created: 0,
			updated: 0,
			failed: [],
			warnings: [],
			createdIds: [],
			records: [],
			bulkProcessId: null,
			notReached: records.length,
		};
	}

	// AN ADDRESS NEEDS ITS NAMED DOOR (6) — before the dd800 mint and any write.
	await assertAddressDoor(records, options.addressDoor);

	// DERIVED FIELDS ARE REFUSED, THE RUN BEFORE ANY WRITE (the CSV door's
	// posture). Ahead of the dd800 mint, so a refused run files no event.
	await assertNoDerivedField(records, sectionTipo);

	// EVERY FIELD A MEMBER OF THE TARGET SECTION (RCD-50) — the run, before the
	// dd800 mint and any write. The write door cannot see it (a global admin
	// holds level 3 on every tipo): a MARC map entry onto another section's
	// component would land as an invisible key in this section's records.
	await assertSectionMembers(writtenTipos(records), sectionTipo, principal, 'importMappedRecords');

	// REFUSE rather than proceed: a throw here reaches the caller before a single
	// data row is touched, which is the whole point of creating it first.
	const bulkProcessId = await createBulkProcessRecord(sectionTipo, userId, options);

	// Resolved ONCE for the run, outside the per-record transactions: every row of
	// one import belongs to one operator's working language, and a mid-run change
	// would split the file across two language slices.
	const run: RunScope = { sectionTipo, principal, bulkProcessId, dataLang: currentDataLang() };

	// The run is held in the active-run registry while it writes: a revert of it
	// is refused until it ends (decision D5).
	return withLiveBulkRun(bulkProcessId, async () => {
		const written = new Map<number, WrittenRecord>();
		for (const index of writeOrder(records)) {
			if (options.signal?.aborted === true) break;
			written.set(index, await writeInOwnTransaction(records[index] as MappedRecord, index, run));
		}
		const report = importReportOf(records.length, written, bulkProcessId);
		await options.whileLive?.(report);
		return report;
	});
}

/** THE REPORT, IN INPUT ORDER, whatever order the records were written in. */
function importReportOf(
	recordsTotal: number,
	written: ReadonlyMap<number, WrittenRecord>,
	bulkProcessId: number,
): ImportReport {
	const inInputOrder = Array.from(
		{ length: recordsTotal },
		(_, index): WrittenRecord =>
			written.get(index) ?? { result: { index, sectionId: null, created: false }, failed: [] },
	);
	const results = inInputOrder.map((record) => record.result);
	const createdIds = results
		.filter((result) => result.created)
		.map((result) => result.sectionId as number);
	return {
		created: createdIds.length,
		updated: results.filter((result) => result.sectionId !== null && !result.created).length,
		failed: inInputOrder.flatMap((record) => record.failed),
		warnings: inInputOrder.flatMap((record) => record.warnings ?? []),
		createdIds,
		records: results,
		bulkProcessId,
		notReached: recordsTotal - written.size,
	};
}
