/**
 * THE IMPORT IDENTIFIER IS CLAIMED UNDER LOCK, INSIDE THE RECORD'S TRANSACTION —
 * the gate for audit finding RCD-22 (2026-11-27 RC delta).
 *
 * THE DEFECT. A mapped import (MARC21, Zotero) turns each identifier into an
 * address at PLAN time (import_code_lookup.ts `resolveMappedCodes` / its
 * whole-section twin): a plain search, outside any record transaction, with no
 * lock. "No holder" became `sectionId: null`, and the executor later CREATED a
 * record for it — with no lock on the identifier and no second look. Two runs of
 * one export (the maintenance lane runs two jobs at once) both planned "none"
 * and both created: two records holding one key. Every later run carrying that
 * key was then refused `resource.conflict` ("held by more than one record …
 * Nothing was imported") until a human merged them.
 *
 * THE LAW. A record that carries an identifier and was planned as a CREATE (or
 * an ADDRESS) claims the identifier first in its transaction — the claim lock of
 * the value (`acquireValueClaimLock(section, code component, spelling)`, every
 * spelling, sorted, before the label and link locks) — and asks the plan's
 * lookup AGAIN under it. A holder found then is written as a match (the update a
 * sequential run would have made); an ADDRESSED record whose identifier is now
 * held by ANOTHER record is refused (`resource.conflict`), never a second holder.
 *
 * WHAT THIS FILE BUILDS: its own codes (RUN-scoped) in the generic `test` TLD's
 * test3 playground, records born only through the engine's write path, swept
 * with their history and the dd800 runs they minted. The Zotero door's own
 * cases (two concurrent runs of one export, a holder outside the importer's
 * projects) live in tool_import_zotero_native.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { currentCounterFloor, EXPLICIT_ID_MAX_GAP } from '../../src/core/db/explicit_id_guard.ts';
import { acquireValueClaimLock, sql, withTransaction } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	type CodedRecord,
	resolveMappedCodes,
	resolveMappedCodesInWholeSection,
} from '../../src/core/tools/import_code_lookup.ts';
import {
	type ImportReport,
	importMappedRecords,
	type MappedRecord,
} from '../../src/core/tools/import_execute.ts';
import { loadToolModules } from '../../src/core/tools/loader.ts';

const SECTION = 'test3';
const TABLE = 'matrix_test';
/** component_input_text, NON-translatable — the code carrier. */
const CODE = 'test162';
/** component_input_text — where the title lands, so an update is visible. */
const TITLE = 'test52';
const ID_TARGET = { sectionTipo: SECTION, componentTipo: CODE };
const ADDRESS_DOOR = 'tool_import_zotero.import_files';
const RUN = `rcd22${Date.now().toString(36)}`;
const code = (name: string) => `${RUN}-${name}`;

const runIds = new Set<number>();
const touchedCodes = new Set<string>();
const addressedIds = new Set<number>();
let root: Principal;

/** One mapped record carrying `identifier` (written into the code component) and a title. */
function coded(identifier: string, title: string): CodedRecord {
	touchedCodes.add(identifier);
	return {
		code: identifier,
		fields: [
			{ component_tipo: CODE, values: [identifier] },
			{ component_tipo: TITLE, values: [title] },
		],
	};
}

/** The MARC21 door's plan: the caller-scoped lookup. */
async function planScoped(identifier: string, title: string): Promise<MappedRecord[]> {
	return resolveMappedCodes([coded(identifier, title)], SECTION, ID_TARGET, root);
}

/** The Zotero door's plan: the whole-section lookup. */
async function planWholeSection(identifier: string, title: string): Promise<MappedRecord[]> {
	return resolveMappedCodesInWholeSection(
		[coded(identifier, title)],
		SECTION,
		ID_TARGET,
		'RCD-22 gate: the whole-section key lookup the Zotero door makes',
		'Zotero item key',
	);
}

async function execute(
	records: MappedRecord[],
	options: { addressDoor?: string } = {},
): Promise<ImportReport> {
	const report = await importMappedRecords(records, SECTION, root, {
		bulkLabel: 'RCD-22 code claim gate',
		...options,
	});
	if (report.bulkProcessId !== null) runIds.add(report.bulkProcessId);
	return report;
}

/** Every test3 record whose code component holds `identifier`. */
async function holdersOf(identifier: string): Promise<number[]> {
	const rows = (await sql.unsafe(
		`SELECT section_id FROM ${TABLE}
		  WHERE section_tipo = $1 AND string -> $2::text @> $3::text::jsonb
		  ORDER BY section_id`,
		[SECTION, CODE, JSON.stringify([{ value: identifier }])],
	)) as { section_id: number }[];
	return rows.map((row) => Number(row.section_id));
}

async function titlesOf(sectionId: number): Promise<unknown[]> {
	const rows = (await sql.unsafe(
		`SELECT string -> $3::text AS items FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId, TITLE],
	)) as { items: { value?: unknown }[] | null }[];
	return (rows[0]?.items ?? []).map((item) => item.value);
}

async function recordExists(sectionId: number): Promise<boolean> {
	const rows = (await sql.unsafe(
		`SELECT 1 FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	)) as unknown[];
	return rows.length > 0;
}

/**
 * A test3 id no record lives at: above the counter (so no counter create of a
 * run allocates it before this file uses it) and INSIDE the explicit-id headroom
 * (RCX-079: an import address may not raise the counter by more than
 * EXPLICIT_ID_MAX_GAP — explicit_id_guard.ts).
 */
async function freeId(): Promise<number> {
	const floor = await currentCounterFloor(TABLE, SECTION);
	const id = floor + 1000 + Math.floor(Math.random() * (EXPLICIT_ID_MAX_GAP - 2000));
	expect(await recordExists(id)).toBe(false);
	addressedIds.add(id);
	return id;
}

/** Does any backend wait on a lock `pid` holds? (identity, not a sleep) */
async function waitUntilBlockedBy(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM pg_stat_activity
			  WHERE wait_event_type = 'Lock' AND $1::int = ANY(pg_blocking_pids(pid))`,
			[String(pid)],
		)) as { n: number }[];
		if ((rows[0]?.n ?? 0) > 0) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return false;
}

/**
 * ANOTHER IMPORT, mid-flight: it holds the identifier's claim and has CREATED its
 * holder, uncommitted, until `release()`. `ready` resolves once both are true.
 */
function claimingWriter(identifier: string) {
	let release: () => void = () => {};
	const hold = new Promise<void>((resolveHold) => {
		release = resolveHold;
	});
	let signalReady: (value: { pid: number; holder: number }) => void = () => {};
	const ready = new Promise<{ pid: number; holder: number }>((resolveReady) => {
		signalReady = resolveReady;
	});
	const done = withTransaction(async () => {
		const pidRows = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
		await acquireValueClaimLock(SECTION, CODE, identifier);
		const holder = await createSectionRecord(SECTION, -1, new Date());
		const saved = await saveComponentData({
			componentTipo: CODE,
			sectionTipo: SECTION,
			sectionId: holder,
			lang: 'lg-nolan',
			changedData: [{ action: 'set_data', id: null, value: [{ value: identifier }] }],
			userId: -1,
		});
		expect(saved.ok).toBe(true);
		signalReady({ pid: Number(pidRows[0]?.pid ?? 0), holder });
		await hold;
	});
	return { ready, release: () => release(), done };
}

beforeAll(async () => {
	await assertTestDatabase('import_code_claim_native');
	root = await resolvePrincipal(-1);
	// The address door is a DECLARED capability of a loaded tool (assertAddressDoor).
	await loadToolModules();
});

afterAll(async () => {
	await assertTestDatabase('import_code_claim_native');
	const records = new Set<number>(addressedIds);
	for (const identifier of touchedCodes) {
		for (const id of await holdersOf(identifier)) records.add(id);
	}
	for (const id of records) {
		await sql.unsafe(`DELETE FROM ${TABLE} WHERE section_tipo = $1 AND section_id = $2`, [
			SECTION,
			id,
		]);
		await sql.unsafe(
			`DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, id],
		);
	}
	for (const id of runIds) {
		await sql.unsafe(`DELETE FROM matrix_notes WHERE section_tipo = 'dd800' AND section_id = $1`, [
			id,
		]);
		await sql.unsafe(
			`DELETE FROM matrix_time_machine WHERE section_tipo = 'dd800' AND section_id = $1`,
			[id],
		);
	}
});

describe('RCD-22: a planned CREATE claims its identifier and looks again under the lock', () => {
	test('a STALE plan (scoped, the MARC21 law): the second run updates the record the first created — never a second holder', async () => {
		const identifier = code('stale');
		const first = await planScoped(identifier, 'first title');
		const second = await planScoped(identifier, 'second title');
		// Both plans were made before either wrote: both say "create".
		expect(first[0]?.sectionId).toBeNull();
		expect(second[0]?.sectionId).toBeNull();
		const a = await execute(first);
		expect({ created: a.created, updated: a.updated, failed: a.failed }).toEqual({
			created: 1,
			updated: 0,
			failed: [],
		});
		const b = await execute(second);
		expect({ created: b.created, updated: b.updated, failed: b.failed }).toEqual({
			created: 0,
			updated: 1,
			failed: [],
		});
		const holders = await holdersOf(identifier);
		expect(holders).toEqual(a.createdIds);
		expect(b.records[0]?.sectionId).toBe(holders[0]);
		expect(await titlesOf(holders[0] as number)).toEqual(['second title']);
		// …and the key is not blocked: a third plan finds ONE record.
		const third = await planScoped(identifier, 'third title');
		expect(third[0]?.sectionId).toBe(holders[0]);
	});

	test('the same stale plan through the WHOLE-SECTION lookup (the Zotero key): one holder, the adoption asked as an unscoped match', async () => {
		const identifier = code('stale-whole');
		const first = await planWholeSection(identifier, 'first');
		const second = await planWholeSection(identifier, 'second');
		expect(second[0]?.sectionId).toBeNull();
		const a = await execute(first);
		const b = await execute(second);
		expect([a.created, b.created, b.updated]).toEqual([1, 0, 1]);
		expect(await holdersOf(identifier)).toEqual(a.createdIds);
	});

	test('two CONCURRENT runs of one planned export: exactly one record, one created and one updated', async () => {
		const identifier = code('concurrent');
		const plans = [await planScoped(identifier, 'run A'), await planScoped(identifier, 'run B')];
		const reports = await Promise.all(plans.map((plan) => execute(plan)));
		expect(reports.map((r) => r.failed)).toEqual([[], []]);
		expect(reports.map((r) => r.created).sort()).toEqual([0, 1]);
		expect(reports.map((r) => r.updated).sort()).toEqual([0, 1]);
		expect(await holdersOf(identifier)).toHaveLength(1);
	});

	test('the claim is WAITED ON: a run blocks on a concurrent import holding the claim, then updates the holder it committed', async () => {
		const identifier = code('waits');
		const plan = await planScoped(identifier, 'after the wait');
		expect(plan[0]?.sectionId).toBeNull();
		const writer = claimingWriter(identifier);
		const { pid, holder } = await writer.ready;
		touchedCodes.add(identifier);
		const importing = execute(plan);
		const blocked = await waitUntilBlockedBy(pid, 15_000);
		writer.release();
		await writer.done;
		const report = await importing;
		expect(blocked).toBe(true);
		expect({ created: report.created, updated: report.updated, failed: report.failed }).toEqual({
			created: 0,
			updated: 1,
			failed: [],
		});
		expect(await holdersOf(identifier)).toEqual([holder]);
		expect(await titlesOf(holder)).toEqual(['after the wait']);
	});

	test('every spelling is claimed: a writer holding the claim of the OTHER spelling is waited on too', async () => {
		const identifier = code('spelling');
		const other = `${identifier}-uri`;
		touchedCodes.add(other);
		const plan = await resolveMappedCodes(
			[{ ...coded(identifier, 'by spelling'), altCodes: [other] }],
			SECTION,
			ID_TARGET,
			root,
		);
		const writer = claimingWriter(other);
		const { pid, holder } = await writer.ready;
		const importing = execute(plan);
		const blocked = await waitUntilBlockedBy(pid, 15_000);
		writer.release();
		await writer.done;
		const report = await importing;
		expect(blocked).toBe(true);
		expect({ created: report.created, updated: report.updated }).toEqual({
			created: 0,
			updated: 1,
		});
		expect(report.records[0]?.sectionId).toBe(holder);
	});
});

describe('RCD-22: an ADDRESSED record whose identifier another record now holds is refused', () => {
	test('the plan found no holder; a run since created one elsewhere — the addressed item is refused (resource.conflict), its address not created, ONE holder', async () => {
		const identifier = code('addressed');
		const address = await freeId();
		const planned = await planWholeSection(identifier, 'addressed');
		expect(planned[0]?.sectionId).toBeNull();
		const addressed: MappedRecord[] = [
			{ ...(planned[0] as MappedRecord), address: { sectionId: address } },
		];
		const elsewhere = await execute(await planWholeSection(identifier, 'elsewhere'));
		expect(elsewhere.created).toBe(1);
		const report = await execute(addressed, { addressDoor: ADDRESS_DOOR });
		expect({ created: report.created, updated: report.updated }).toEqual({
			created: 0,
			updated: 0,
		});
		const refusal = report.records[0]?.refusal;
		expect(refusal?.code).toBe('resource.conflict');
		expect(refusal?.sectionId).toBe(address);
		expect(refusal?.message).toContain(`record ${elsewhere.createdIds[0]}`);
		expect(await recordExists(address)).toBe(false);
		expect(await holdersOf(identifier)).toEqual(elsewhere.createdIds);
	});

	test('the control: the identifier held by the ADDRESSED record itself is no conflict — updated there', async () => {
		const identifier = code('addressed-self');
		const address = await freeId();
		const planned = await planWholeSection(identifier, 'self');
		const first = await execute(
			[{ ...(planned[0] as MappedRecord), address: { sectionId: address } }],
			{ addressDoor: ADDRESS_DOOR },
		);
		expect(first.createdIds).toEqual([address]);
		const again = await execute(
			[{ ...(planned[0] as MappedRecord), address: { sectionId: address } }],
			{ addressDoor: ADDRESS_DOOR },
		);
		expect({ created: again.created, updated: again.updated }).toEqual({ created: 0, updated: 1 });
		expect(again.records[0]?.refusal).toBeUndefined();
		expect(await holdersOf(identifier)).toEqual([address]);
	});
});
