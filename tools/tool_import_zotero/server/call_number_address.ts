/**
 * THE CALL-NUMBER IS THE RECORD'S ADDRESS (owner ruling 2026-11-17).
 *
 * Zotero has no editable id, so the cataloguer who wants a reference to live at
 * a given record writes that record's section_id in the field the config names
 * (`main.field_to_section_id`, default `call-number`). That value is an
 * OPERATOR-CHOSEN ADDRESS — the one named exception to the law that an imported
 * identifier is a code looked up in a component and never a record number
 * (audit DATA-08, src/core/tools/import_code_lookup.ts), for THIS door only.
 * The Zotero KEY keeps that law (`resolveMappedCodesInWholeSection`).
 *
 * The rules, each gated in test/unit/tool_import_zotero_native.test.ts:
 *
 *   1. Only a canonical positive int4 (`recordNumberOf`) is an address. Anything
 *      else refuses THAT item, naming the value (PHP cast it — '12abc' wrote
 *      record 12 — or skipped the item in silence). THE LIMIT IS THE IMPORT'S
 *      (owner ruling 2026-11-18): the highest section_id (int4, 2147483647) is
 *      the highest call-number, with no lower bound drawn — a whole number
 *      ABOVE it is refused under its own code and the run WARNS the user.
 *   2. A record lives at the id → it is UPDATED. If it already holds a Zotero
 *      key that is not the item's → refused (`resource.conflict`): an import
 *      never re-keys a record. No key yet → adopted (the key is written), and
 *      REPORTED APART (owner ruling 2026-11-18, c): a record that had no Zotero
 *      key and now holds the item's was TAKEN OVER — `taken_over_at_id`, never
 *      `updated_at_id`. HOLDS is what was written, not what was meant: the key
 *      goes through the per-field write door like any value, so when the key's
 *      field was NOT written (the importer may not write that component, or the
 *      value was refused — a `failed` line) the record took nothing over and is
 *      listed `updated_at_id`. An item that carries NO key against a record that holds
 *      one stays refused (ruling d) under its own code,
 *      `tool.zotero_item_without_key`, whose sentence and labelled notice say
 *      why and what to do.
 *   3. No record at the id → CREATED there (the engine's explicit-id insert; the
 *      counter rises with GREATEST) — also when the id is free because its
 *      record was DELETED: re-importing after a detected error is legitimate.
 *   4. No call-number on the item → its Zotero key decides, as before.
 *   5. Key and call-number name two different records → refused. The key is
 *      looked up in the WHOLE section (owner ruling 2026-11-18,
 *      `resolveMappedCodesInWholeSection`), so a holder outside the importer's
 *      projects is seen too: the refusal names it by section_id only.
 *   6. One call-number on two items of one run → the SECOND is refused (the
 *      call-number's posture is per item; a duplicated KEY still refuses the run).
 *
 * Rules 1, 5 and 6 are decided here, before any write. Rules 2 and 3 are decided
 * by the executor INSIDE the record's transaction (import_execute.ts
 * `addressedTarget`), on what is true when the record is written — this module
 * hands it the guard (`refusalFor`) and reads the outcome back for the report.
 * The write door and the create permission apply as to any import: a record
 * the importer may NOT change — the one living at the call-number, or the one
 * that holds the item's key — refuses the item (`perm.*`) before anything of it
 * is read, and the user is TOLD which record (owner ruling 2026-11-18): the
 * `refused` line and one labelled notice for the run name its section_id, and
 * nothing it holds.
 *
 * THE RUN'S WARNINGS are envelope notices (`refusalNotices`): registered codes
 * whose labels are the user's language, never report text —
 * `tool.zotero_call_number_above_limit`, `tool.zotero_record_not_writable`,
 * `tool.zotero_item_without_key`.
 *
 * ALL OF IT IS THIS DOOR'S (owner ruling 2026-11-18, scope): no limit, refusal
 * or warning here reaches another import — the CSV section_id column is read
 * and written as before (gate: test/unit/import_csv_execute.test.ts).
 *
 * The executor writes the ADDRESSED items first, highest call-number first
 * (import_execute.ts `writeOrder`): whatever the run allocates — an item without
 * a call-number, a linked record — takes the counter's next id, and must never
 * take one an item of the same export names.
 */

import { type ApiNotice, type ErrorCode, specOf } from '../../../src/core/errors/index.ts';
import {
	type ImportCodeTarget,
	readStoredCodesForUpdate,
} from '../../../src/core/tools/import_code_lookup.ts';
import type {
	ImportReport,
	MappedRecord,
	RecordAddress,
	RecordRefusal,
	RecordResult,
} from '../../../src/core/tools/import_execute.ts';
import {
	RECORD_NUMBER_LIMIT,
	recordNumberAboveLimit,
	recordNumberOf,
	type ZoteroMappedRecord,
} from '../../../src/core/tools/zotero_map.ts';

/** The code of an item whose call-number is a whole number above the limit — and of the run's warning. */
const ABOVE_LIMIT = 'tool.zotero_call_number_above_limit';
/** The code of the run's alert naming the records the importer may not change. */
const NOT_WRITABLE = 'tool.zotero_record_not_writable';
/**
 * The code of an item that carries NO Zotero key and whose call-number names a
 * record that already holds one (owner ruling 2026-11-18, d) — and of the
 * run's notice explaining it.
 */
const ITEM_WITHOUT_KEY = 'tool.zotero_item_without_key';

/**
 * One item the run refused: which, the refusal's code, and its sentence (the
 * operator's own file). `request.invalid_data` (rules 1, 6),
 * `tool.zotero_call_number_above_limit` (rule 1, past the limit),
 * `resource.conflict` (rules 2, 5), `tool.zotero_item_without_key` (rule 2, an
 * item with no key against a keyed record), or the record door's `perm.*` code
 * (a record the importer may not change).
 */
export interface ItemRefusal {
	item: string;
	code: ErrorCode;
	message: string;
}

/**
 * What the run refused, and what it must WARN the user of. The report's
 * `refused` list carries every line; the two other lists are the facts the
 * run's notices name ({@link refusalNotices}).
 */
export interface RefusalLedger {
	refused: ItemRefusal[];
	/** The call-numbers above the limit, as a sentence quotes them. */
	aboveLimit: string[];
	/** The section_id of each record an item named that the importer may not change. */
	notWritable: number[];
	/** The section_id of each keyed record a key-less item named by its call-number. */
	withoutKey: number[];
}

/** An empty ledger. */
export function refusalLedger(): RefusalLedger {
	return { refused: [], aboveLimit: [], notWritable: [], withoutKey: [] };
}

/**
 * What rule 2's guard FOUND at an item's address, under the row lock — the two
 * findings the report names apart (owner rulings 2026-11-18, c and d):
 *  - `keyless_record`: the record held no Zotero key and the item carries one —
 *    written, the record is TAKEN OVER (it holds the item's key from then on);
 *  - `item_without_key`: the record holds a key and the item carries none —
 *    refused, nothing says it is that reference.
 */
export type AddressFinding = 'keyless_record' | 'item_without_key';

/** One item of the batch, past the call-number screen. */
export interface AddressedItem {
	/** Its name in a report line: its Zotero key, else its position in the export. */
	who: string;
	mapped: ZoteroMappedRecord;
	/** The record number its call-number names (null = none: the key decides). */
	address: number | null;
	/**
	 * Set by rule 2's guard when it is asked for this item (`keyGuard`), inside
	 * the record's transaction; read back by {@link addressOutcome} once the
	 * record's own result is known — a finding counts only for what was committed
	 * or refused, and `keyless_record` is only what the guard SAW before the
	 * write: whether the key then landed is the run's `failed` lines' to say
	 * ({@link addressOutcome}). Null: no record lived at the address, or neither finding.
	 */
	found: AddressFinding | null;
}

/** What the address rules need of the run. */
export interface AddressScope {
	/** The config's `field_to_section_id` variable — named in every sentence. */
	variable: string;
	/** The code component holding the Zotero key (the map's `id` entry). */
	idTarget: ImportCodeTarget | undefined;
	sectionTipo: string;
}

/** The value as a sentence quotes it (a pathological one is cut, never dropped). */
function shown(raw: string): string {
	return raw.length > 80 ? `${raw.slice(0, 80)}…` : raw;
}

/** Why one call-number names no record: the refusal's code and its sentence. */
interface AddressRefusal {
	code: ItemRefusal['code'];
	message: string;
}

/** A call-number that is not an address: past the limit (its own code), or not a record number at all. */
function notAnAddress(raw: string, variable: string): AddressRefusal {
	if (recordNumberAboveLimit(raw)) {
		return {
			code: ABOVE_LIMIT,
			message: `${variable} '${shown(raw)}' is above ${RECORD_NUMBER_LIMIT}, the highest record number (section_id) there is, so it names no record — the item was not imported. Write a lower number there, or clear it to match the reference by its Zotero key.`,
		};
	}
	return {
		code: 'request.invalid_data',
		message: `${variable} '${shown(raw)}' is not a record number, so it names no record — the item was not imported. Write the record's section_id there as a whole number (1 to ${RECORD_NUMBER_LIMIT}, digits only), or clear it to match the reference by its Zotero key.`,
	};
}

/** One call-number, judged: the record number (null = none), or why the item is refused. */
function screenAddress(
	raw: string | null,
	variable: string,
	seen: Set<number>,
): { sectionId: number | null } | { refusal: AddressRefusal } {
	if (raw === null) return { sectionId: null };
	const sectionId = recordNumberOf(raw);
	if (sectionId === null) return { refusal: notAnAddress(raw, variable) };
	if (seen.has(sectionId)) {
		return {
			refusal: {
				code: 'request.invalid_data',
				message: `${variable} '${sectionId}' is carried by an earlier item of this import, so two items name one record — the item was not imported. Fix the export.`,
			},
		};
	}
	seen.add(sectionId);
	return { sectionId };
}

/**
 * Rules 1 and 6, for the whole batch, before anything is looked up: each item's
 * call-number as a record number. A refused item leaves the batch (its line goes
 * to the ledger — a value past the limit also to its warning); the rest proceed.
 */
export function screenAddresses(
	mapped: readonly ZoteroMappedRecord[],
	variable: string,
	ledger: RefusalLedger,
): AddressedItem[] {
	const kept: AddressedItem[] = [];
	const seen = new Set<number>();
	for (const [index, record] of mapped.entries()) {
		const who = record.key ?? `item #${index + 1}`;
		const screened = screenAddress(record.address, variable, seen);
		if ('refusal' in screened) {
			ledger.refused.push({ item: who, ...screened.refusal });
			if (screened.refusal.code === ABOVE_LIMIT)
				ledger.aboveLimit.push(shown(record.address ?? ''));
		} else kept.push({ who, mapped: record, address: screened.sectionId, found: null });
	}
	return kept;
}

/**
 * Rule 2's guard, asked by the executor inside the record's transaction when a
 * record already lives at the address: its stored key(s), read under the row
 * lock. None → adopt (TAKEN OVER when the item carries a key to leave there —
 * `found`). The item's own identity (its library-scoped URI, an as-written
 * spelling, or its legacy bare key) → the same reference. Anything else — another
 * key, or the same key of another library → refused; so is an item
 * that carries NO key against a record that holds one (nothing says it is that
 * reference — `found`, its own sentence). The stored value is never quoted.
 */
function keyGuard(item: AddressedItem, scope: AddressScope): RecordAddress['refusalFor'] {
	// The item's own: its identity, its as-written spelling, and the LEGACY bare
	// key (a record holding the key without its library is this reference too —
	// adopted and rebound to the item's URI; T1-7 library, ruling 2026-11-27).
	const { code, spellings, legacyKey } = item.mapped;
	const own = new Set([code, ...spellings, legacyKey].filter((value) => value !== null));
	return async ({ sectionId }) => {
		// Asked afresh each time the record is written: a finding is this attempt's.
		item.found = null;
		if (scope.idTarget === undefined) return null;
		const target = { sectionTipo: scope.sectionTipo, componentTipo: scope.idTarget.componentTipo };
		const held = ((await readStoredCodesForUpdate(target, sectionId)) ?? []).filter(
			(code) => code !== '',
		);
		if (held.length === 0) {
			if (item.mapped.code !== null) item.found = 'keyless_record';
			return null;
		}
		if (held.some((code) => own.has(code))) return null;
		if (own.size === 0) {
			item.found = 'item_without_key';
			return withoutKeySentence(scope.variable, sectionId);
		}
		return `${scope.variable} '${sectionId}' names record ${sectionId}, which already holds a Zotero key that is not this item's (another key, or the same key of another Zotero library) — an import never re-keys a record, so the item was not imported. Correct the ${scope.variable}, or clear that record's code first.`;
	};
}

/**
 * The guard on a record the Zotero KEY matched (no call-number), asked by the
 * executor inside the record's transaction (`MappedRecord.matchGuard`) — on the
 * plan's match, or on the holder the executor found under the key's claim
 * (RCD-22): its stored key(s), read under the row lock. The match was made at plan time — a
 * legacy bare-key record may since have been BOUND by a concurrent run of
 * ANOTHER library (first claim binds, T1-7 library ruling 2026-11-27; U08
 * review): a record that now holds a key, none of them this item's own, is
 * refused — an import never re-keys a record. No key (cleared since) → written.
 */
function matchedKeyGuard(item: AddressedItem, scope: AddressScope): RecordAddress['refusalFor'] {
	const { code, spellings, legacyKey } = item.mapped;
	const own = new Set([code, ...spellings, legacyKey].filter((value) => value !== null));
	return async ({ sectionId }) => {
		if (scope.idTarget === undefined) return null;
		const target = { sectionTipo: scope.sectionTipo, componentTipo: scope.idTarget.componentTipo };
		const held = ((await readStoredCodesForUpdate(target, sectionId)) ?? []).filter(
			(stored) => stored !== '',
		);
		if (held.length === 0 || held.some((stored) => own.has(stored))) return null;
		return `this item's Zotero key matched record ${sectionId}, which now holds a Zotero key that is not this item's (another key, or the same key of another Zotero library — bound since this import looked) — an import never re-keys a record, so the item was not imported. Import it again: it gets its own record.`;
	};
}

/**
 * Ruling (d)'s explanation, as the report's line: WHY the item was refused and
 * WHAT TO DO — naming the record by its number only, nothing it holds.
 */
function withoutKeySentence(variable: string, sectionId: number): string {
	return `${variable} '${sectionId}' names record ${sectionId}, which already belongs to another Zotero reference (it holds a Zotero key), and this item carries no Zotero key — the import cannot tell whether it is the same reference, so the item was not imported and the record was not changed. Export the reference from Zotero again so that it carries its key, or remove its ${variable} to create a new record.`;
}

/** One item's record with its address applied (rule 5), or why it is refused. */
function addressRecord(
	item: AddressedItem,
	byKey: MappedRecord,
	scope: AddressScope,
): { record: MappedRecord } | { refusal: string } {
	// No call-number: the key's record — matched now, or found by the executor
	// under the key's claim when the plan said "create" (RCD-22: a concurrent run
	// created it since) — is written only past the guard.
	if (item.address === null) {
		return { record: { ...byKey, matchGuard: matchedKeyGuard(item, scope) } };
	}
	if (byKey.sectionId !== null && byKey.sectionId !== item.address) {
		return {
			refusal: `${scope.variable} '${item.address}' names record ${item.address}, but this item's Zotero key is held by record ${byKey.sectionId} — the import cannot tell which record the item means, so it was not imported. Correct the ${scope.variable}, or resolve the two records first.`,
		};
	}
	// The address replaces the key's match (the same record, or none): the
	// executor asks the record door for whatever lives AT it.
	const { unscopedMatch: _matchedByKey, ...rest } = byKey;
	return {
		record: {
			...rest,
			sectionId: null,
			address: { sectionId: item.address, refusalFor: keyGuard(item, scope) },
		},
	};
}

/**
 * Rule 5, and the address handed to the executor: `byKey` is the batch as the
 * Zotero KEY resolved it in the WHOLE section (`resolveMappedCodesInWholeSection`,
 * index-aligned with `items`). An item whose key names another record than its
 * call-number is refused and leaves the batch; one with an address is written
 * AT it; one without is written into its key's record — which the executor asks
 * of the record door first (`unscopedMatch`).
 */
export function addressRecords(
	items: readonly AddressedItem[],
	byKey: readonly MappedRecord[],
	scope: AddressScope,
	ledger: RefusalLedger,
): { items: AddressedItem[]; records: MappedRecord[] } {
	const kept: { items: AddressedItem[]; records: MappedRecord[] } = { items: [], records: [] };
	for (const [index, item] of items.entries()) {
		const addressed = addressRecord(item, byKey[index] as MappedRecord, scope);
		if ('refusal' in addressed) {
			ledger.refused.push({
				item: item.who,
				code: 'resource.conflict',
				message: addressed.refusal,
			});
			continue;
		}
		kept.items.push(item);
		kept.records.push(addressed.record);
	}
	return kept;
}

/** What the call-number addresses came to (rule 7's report lists). */
export interface AddressOutcome {
	/** Records created AT their call-number id. */
	createdAtId: number[];
	/**
	 * Records updated at their call-number id: they held the item's key, the item
	 * carries none, or the record had no key and the item's could NOT be written.
	 */
	updatedAtId: number[];
	/**
	 * Records TAKEN OVER at their call-number id (owner ruling 2026-11-18, c):
	 * they existed with NO Zotero key and now hold the item's — the key's field
	 * was WRITTEN (a record whose key field is a `failed` line is in
	 * `updatedAtId`). Never also in `updatedAtId`.
	 */
	takenOverAtId: number[];
}

/**
 * The run read back: of the items that carried an address, which were created
 * at it and which updated the record there; and every item the executor refused
 * when it came to write it — rule 2's guard, or a record the importer may not
 * change (the one at the call-number, or the one holding the item's key): its
 * line goes to the ledger, and the record to the run's alert.
 *
 * `report.failed` decides TAKEN OVER with the guard's finding: the Zotero key
 * is one more field of the record, written through the per-field door, so a
 * record whose key field was not written (a `failed` line on the key's
 * component) holds no key and took nothing over.
 */
export function addressOutcome(
	items: readonly AddressedItem[],
	report: Pick<ImportReport, 'records' | 'failed'>,
	scope: Pick<AddressScope, 'variable' | 'idTarget'>,
	ledger: RefusalLedger,
): AddressOutcome {
	const outcome: AddressOutcome = { createdAtId: [], updatedAtId: [], takenOverAtId: [] };
	const keyTipo = scope.idTarget?.componentTipo;
	const keyNotWritten = new Set(
		report.failed.filter((line) => line.component_tipo === keyTipo).map((line) => line.section_id),
	);
	for (const result of report.records) {
		const item = items[result.index];
		if (item === undefined) continue;
		if (result.refusal !== undefined) {
			noteWriteRefusal(item, scope.variable, result.refusal, ledger);
		} else if (item.address !== null) settleAddressed(item, result, outcome, keyNotWritten);
	}
	return outcome;
}

/**
 * The executor's refusal as the report's line. The guard's sentence (rule 2) is
 * this door's own; the record door's is said in the operator's terms: it names
 * the record they may not change, by section_id — and nothing the record holds.
 */
function noteWriteRefusal(
	item: AddressedItem,
	variable: string,
	refusal: RecordRefusal,
	ledger: RefusalLedger,
): void {
	if (refusal.code === 'resource.conflict') {
		// The guard's own refusal. A key-less item against a keyed record has its
		// own code — and its record goes to the run's notice (ruling d).
		const withoutKey = item.found === 'item_without_key';
		ledger.refused.push({
			item: item.who,
			code: withoutKey ? ITEM_WITHOUT_KEY : refusal.code,
			message: refusal.message,
		});
		if (withoutKey) ledger.withoutKey.push(refusal.sectionId);
		return;
	}
	const sectionId = refusal.sectionId;
	const named =
		item.address === null
			? `this item's Zotero key is held by record ${sectionId}, which you may not change (${refusal.code}) — the item was not imported. Ask for access to that record.`
			: `${variable} '${sectionId}' names record ${sectionId}, which you may not change (${refusal.code}) — the item was not imported. Correct the ${variable}, or ask for access to that record.`;
	ledger.refused.push({ item: item.who, code: refusal.code, message: named });
	ledger.notWritable.push(sectionId);
}

/**
 * One addressed record that was not refused: created at its id, TAKEN OVER there
 * (it had no Zotero key and holds the item's now — its key field was written),
 * updated there, or rolled back (none of them).
 */
function settleAddressed(
	item: AddressedItem,
	result: RecordResult,
	outcome: AddressOutcome,
	keyNotWritten: ReadonlySet<number>,
): void {
	const sectionId = result.sectionId;
	if (sectionId === null) return;
	if (result.created) outcome.createdAtId.push(sectionId);
	else if (item.found === 'keyless_record' && !keyNotWritten.has(sectionId)) {
		outcome.takenOverAtId.push(sectionId);
	} else outcome.updatedAtId.push(sectionId);
}

/** How many values one notice lists (the report's `refused` list carries every one). */
const NOTICE_LIST_MAX = 20;

/** A notice's list as one scalar: the first {@link NOTICE_LIST_MAX}, then an ellipsis. */
function listed(values: readonly (string | number)[]): string {
	const head = values.slice(0, NOTICE_LIST_MAX).join(', ');
	return values.length > NOTICE_LIST_MAX ? `${head}, …` : head;
}

/** One notice of a registered code, with its label and its details. */
function noticeOf(code: ErrorCode, details: NonNullable<ApiNotice['details']>): ApiNotice {
	const spec = specOf(code);
	return { code, label_key: spec.label_key, retryable: spec.retryable, details };
}

/**
 * THE RUN'S WARNINGS (owner rulings 2026-11-18), as envelope notices — coded
 * and LABELLED, so the user reads them in their language beside a report whose
 * lines quote their own file:
 *
 *  - call-numbers above the limit: how many references, the values, the limit;
 *  - records the importer may not change: how many references, and the records'
 *    section_ids (distinct, ascending) — never anything a record holds;
 *  - key-less items against keyed records (ruling d): how many references, the
 *    records' section_ids, and the variable to remove — the label says why the
 *    import refused them and what to do.
 *
 * None when the run has nothing to warn of.
 */
export function refusalNotices(ledger: RefusalLedger, variable: string): ApiNotice[] {
	const notices: ApiNotice[] = [];
	if (ledger.aboveLimit.length > 0) {
		notices.push(
			noticeOf(ABOVE_LIMIT, {
				count: ledger.aboveLimit.length,
				limit: RECORD_NUMBER_LIMIT,
				values: listed(ledger.aboveLimit),
				variable,
			}),
		);
	}
	if (ledger.notWritable.length > 0) {
		const records = [...new Set(ledger.notWritable)].sort((a, b) => a - b);
		notices.push(
			noticeOf(NOT_WRITABLE, {
				count: ledger.notWritable.length,
				section_ids: listed(records),
			}),
		);
	}
	if (ledger.withoutKey.length > 0) {
		const records = [...new Set(ledger.withoutKey)].sort((a, b) => a - b);
		notices.push(
			noticeOf(ITEM_WITHOUT_KEY, {
				count: ledger.withoutKey.length,
				section_ids: listed(records),
				variable,
			}),
		);
	}
	return notices;
}
