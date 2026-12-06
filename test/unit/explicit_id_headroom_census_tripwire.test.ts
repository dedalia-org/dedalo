/**
 * TRIPWIRE — EVERY EXPLICIT-ID CREATE SITE IS CLASSIFIED; every USER-INPUT one asks the
 * counter headroom first (RCX-079 review fold 72cdbc1a9b #3;
 * WC-2026-11-30-explicit-id-ceiling, WC-2026-12-06-import-files-matcher-and-ids).
 *
 * A create AT an explicit id raises the section's record counter — irreversibly. The
 * id from a CSV key, a filename's digits or a call-number is USER INPUT: one typo
 * raises the counter by millions (or to INT4_MAX, ending every later create), so those
 * doors must call `assertExplicitIdHeadroom` (db/explicit_id_guard.ts) before the create.
 * The sites are DERIVED (test/helpers/explicit_id_create_census.ts: every create-primitive
 * call passing an id, by enclosing declaration); a site with no row here is RED, a row
 * whose site vanished is RED.
 *
 *   user   — the id is user input: the declaration MUST ask the headroom before the call
 *            (checked on source), and its outcome gate is named: it must exist AND name
 *            the `door:` string the declaration asks under — `<door>: section_id` inside
 *            an `expect(…)` assertion, comments blanked (the refusal names it).
 *
 * Calls are seen bare, as members (`ns.createSectionRecord(`, a namespace import) and
 * through `as` aliases. THE CONFIRMATION: every value written under a
 * `confirmedLargeRaise:` / `largeRaiseConfirmed:` key must be the judge's output
 * (`largeRaiseConfirmed(principal, requested)` — a global admin's `true` only), a read of
 * a judged field, or a parameter every in-file call feeds one of those — never a raw
 * request option (review fold 17be5efb3e..79bfb54068 #5/#13).
 *
 * Honest limit: lexical — a shorthand property (`{ largeRaiseConfirmed }`), a spread of a
 * raw options object, or a primitive reached through a re-export under a NEW name in
 * another file and called there by that name are not seen.
 *   engine — the id is the engine's own (provisioning, an undelete/restore, a wrapper
 *            primitive, a race-tolerant re-insert, a test fixture): `reason` says why.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
	confirmationWrites,
	confirmationWritesIn,
	doorAssertedIn,
	explicitIdCorpus,
	explicitIdCreateSites,
	explicitIdSitesIn,
	JUDGED_FIELD_READS,
} from '../helpers/explicit_id_create_census.ts';
import { WRITE_PATH_CORPUS_FLOOR } from '../helpers/write_path_corpus.ts';

const ROOT = resolve(import.meta.dir, '../..');

type Row = { kind: 'user'; gate: string } | { kind: 'engine'; reason: string };

const TEST_FIXTURE =
	'suite test-data writer: marked suite DB only (assertTestDatabase), repo-owned ids';
const NO_ID_SPREAD =
	'spread of runBirth(): its tuple type pins the id slot to `undefined` — counter-allocated';

const CENSUS: Record<string, Row> = {
	// ── user input: the headroom is asked ───────────────────────────────────────
	'src/core/tools/import_csv_execute.ts#executeCsvImport': {
		kind: 'user',
		gate: 'test/unit/import_explicit_id_headroom_native.test.ts',
	},
	'src/core/tools/import_execute.ts#createAtAddress': {
		kind: 'user',
		gate: 'test/unit/import_explicit_id_headroom_native.test.ts',
	},
	'tools/tool_import_files/server/index.ts#importFiles': {
		kind: 'user',
		gate: 'test/unit/tool_import_files_bounds_native.test.ts',
	},
	// ── the primitives' own wrappers ────────────────────────────────────────────
	'src/core/section/record/create_record.ts#createSectionRecord': {
		kind: 'engine',
		reason: 'the create primitive itself: its callers are the rows here',
	},
	'src/core/db/matrix_write.ts#insertMatrixRecordIfAbsent': {
		kind: 'engine',
		reason: 'explicit-id insert primitive (EXPLICIT_ID_CEILING enforced inside)',
	},
	'src/core/db/matrix_write.ts#insertMatrixRecordWithExplicitId': {
		kind: 'engine',
		reason: 'explicit-id insert primitive (EXPLICIT_ID_CEILING enforced inside)',
	},
	// ── engine-known ids ────────────────────────────────────────────────────────
	'src/core/archive/restore.ts#writeRecordRow': {
		kind: 'engine',
		reason: "archive restore: the ids are the archived records' own, never typed by a person",
	},
	'src/core/section_record/record_write.ts#writeBirth': {
		kind: 'engine',
		reason: 'save path lost-create race: re-inserts the id the allocator already minted',
	},
	'src/core/ontology/hierarchy_provision.ts#provisionVirtualSections': {
		kind: 'engine',
		reason: 'hierarchy provisioning: the fixed root/model term ids 1 and 2',
	},
	'src/core/ontology/ontology_write.ts#ensureMatrixRecord': {
		kind: 'engine',
		reason: "ontology write: the node's own section_id parsed from its tipo",
	},
	'tools/tool_numisdata_acquisition/server/index.ts#resolveCompanyEntityId': {
		kind: 'engine',
		reason: NO_ID_SPREAD,
	},
	'tools/tool_numisdata_acquisition/server/index.ts#findOrCreateAuction': {
		kind: 'engine',
		reason: NO_ID_SPREAD,
	},
	'tools/tool_numisdata_acquisition/server/index.ts#commitOneLot': {
		kind: 'engine',
		reason: NO_ID_SPREAD,
	},
	'tools/tool_bibliography_acquisition/server/index.ts#findOrCreateSeries': {
		kind: 'engine',
		reason: NO_ID_SPREAD,
	},
	'tools/tool_bibliography_acquisition/server/index.ts#findOrCreatePerson': {
		kind: 'engine',
		reason: NO_ID_SPREAD,
	},
	'tools/tool_bibliography_acquisition/server/index.ts#commitOnePublication': {
		kind: 'engine',
		reason: NO_ID_SPREAD,
	},
	// ── suite fixtures ──────────────────────────────────────────────────────────
	'src/core/test_data/test_corpus/ensure.ts#ensureTestCorpus': {
		kind: 'engine',
		reason: TEST_FIXTURE,
	},
	'src/core/test_data/test_corpus/ensure.ts#ensureTestHierarchyRegistry': {
		kind: 'engine',
		reason: TEST_FIXTURE,
	},
	'src/core/test_data/relation_index_pointer_fixture.ts#ensureSuiteIndexPointerFixture': {
		kind: 'engine',
		reason: TEST_FIXTURE,
	},
	'src/core/test_data/synthetic_hierarchy_fixture.ts#seedTermRows': {
		kind: 'engine',
		reason: TEST_FIXTURE,
	},
	'src/core/test_data/situations/situation.ts#ensureSituation': {
		kind: 'engine',
		reason: TEST_FIXTURE,
	},
	'src/core/test_data/map_of_grapes_fixture.ts#ensureMapOfGrapesFixture': {
		kind: 'engine',
		reason: TEST_FIXTURE,
	},
	'src/core/test_data/test_tld_materialize.ts#writeOntologyRecords': {
		kind: 'engine',
		reason: TEST_FIXTURE,
	},
};

const CORPUS = explicitIdCorpus();
const SITES = explicitIdCreateSites();
const CALLERS = [...new Set(SITES.map((site) => site.caller))].sort();

describe('explicit-id create census (RCX-079)', () => {
	test('the derivation is not vacuous (the three import doors are found)', () => {
		expect(CORPUS.length).toBeGreaterThanOrEqual(WRITE_PATH_CORPUS_FLOOR);
		expect(CALLERS.length).toBeGreaterThan(10);
		for (const [caller, row] of Object.entries(CENSUS)) {
			if (row.kind === 'user') expect(CALLERS).toContain(caller);
		}
	});

	test('every derived explicit-id caller has a row; no row outlives its caller', () => {
		expect(CALLERS.filter((caller) => !(caller in CENSUS))).toEqual([]);
		expect(Object.keys(CENSUS).filter((caller) => !CALLERS.includes(caller))).toEqual([]);
	});

	test('every USER-input site asks the headroom BEFORE its create; its gate exists', () => {
		for (const site of SITES) {
			const row = CENSUS[site.caller];
			if (row?.kind !== 'user') continue;
			expect(site.asksHeadroom, `${site.caller} creates at ${site.idArgument} unguarded`).toBe(
				true,
			);
			expect(existsSync(resolve(ROOT, row.gate)), row.gate).toBe(true);
			expect(site.doors.length, `${site.caller} asks under no door string`).toBeGreaterThan(0);
			const gate = readFileSync(resolve(ROOT, row.gate), 'utf8');
			for (const door of site.doors) {
				expect(
					doorAssertedIn(gate, door),
					`${row.gate} never asserts '${door}: section_id' in an expect`,
				).toBe(true);
			}
		}
	});

	test("every large-raise confirmation written is the JUDGE's (never a raw option)", () => {
		const writes = confirmationWrites();
		// the three doors' confirmations are found (anti-vacuity)
		expect(writes.length).toBeGreaterThanOrEqual(5);
		expect(writes.filter((write) => write.refusal !== null)).toEqual([]);
	});

	test('every accepted judged-field read names its stamping site, itself a judged write', () => {
		const judged = new Set(
			confirmationWrites()
				.filter((write) => write.refusal === null)
				.map((write) => write.caller),
		);
		expect(Object.keys(JUDGED_FIELD_READS).length).toBeGreaterThanOrEqual(2);
		for (const [read, stampedBy] of Object.entries(JUDGED_FIELD_READS)) {
			expect(
				judged.has(stampedBy),
				`${read}: stamping site ${stampedBy} is not a judged write`,
			).toBe(true);
		}
	});

	test('every engine row states its reason', () => {
		for (const row of Object.values(CENSUS)) {
			if (row.kind === 'engine') expect(row.reason.length).toBeGreaterThan(20);
		}
	});

	test('planted control: the scanner sees an unguarded door, a guarded one, and no prose', () => {
		const planted = `
export async function unguarded(id: number) {
	// createSectionRecord(s, u, d, 7) in a comment is no call
	const text = 'createSectionRecord(s, u, d, 9)';
	await createSectionRecord(s, user, new Date(), id, { conflictTolerant: true });
}
async function guarded(id: number) {
	await assertExplicitIdHeadroom(t, s, id, { door: 'x' });
	await createSectionRecord(
		s,
		user,
		new Date(),
		id,
	);
}
async function counterAllocated() {
	await createSectionRecord(s, user, new Date(), undefined, {});
	await createSectionRecord(s, user);
}
`;
		const sites = explicitIdSitesIn('planted.ts', planted);
		expect(sites.map((site) => [site.caller, site.asksHeadroom, site.doors])).toEqual([
			['planted.ts#unguarded', false, []],
			['planted.ts#guarded', true, ['x']],
		]);
	});

	test('planted control: member calls, namespace imports and `as` aliases are calls', () => {
		const planted = `
import * as cr from './create_record.ts';
import { createSectionRecord as mint } from './create_record.ts';
import { insertMatrixRecordWithExplicitId as raw } from './matrix_write.ts';
export async function viaMember(id: number) {
	await cr.createSectionRecord(s, user, new Date(), id);
}
export async function viaAlias(id: number) {
	await mint(s, user, new Date(), id);
}
export async function viaInsertAlias(id: number) {
	await raw(t, s, id, {});
}
export async function counterAllocated() {
	await cr.createSectionRecord(s, user);
	await mint(s, user, new Date(), undefined);
}
`;
		expect(
			explicitIdSitesIn('planted.ts', planted).map((site) => [site.caller, site.primitive]),
		).toEqual([
			['planted.ts#viaMember', 'createSectionRecord'],
			['planted.ts#viaAlias', 'createSectionRecord'],
			['planted.ts#viaInsertAlias', 'insertMatrixRecordWithExplicitId'],
		]);
	});

	test('planted control: a raw option as the confirmation is refused; the judge, a stamped field and a fed parameter pass', () => {
		const FILE = 'src/core/tools/import_execute.ts';
		const planted = `
import { largeRaiseConfirmed } from './large_raise_confirm.ts';
export async function raw(options: Record<string, unknown>) {
	await assertExplicitIdHeadroom(t, s, id, {
		door: 'x',
		confirmedLargeRaise: options.confirm_large_raise === true,
	});
}
export async function judged(principal: Principal, options: Record<string, unknown>) {
	await assertExplicitIdHeadroom(t, s, id, {
		door: 'x',
		confirmedLargeRaise: largeRaiseConfirmed(principal, options.confirm_large_raise),
	});
}
function fed(id: number, largeRaiseConfirmed: boolean) {
	return assertExplicitIdHeadroom(t, s, id, { door: 'x', confirmedLargeRaise: largeRaiseConfirmed });
}
async function addressedTarget(address: Address) {
	return fed(1, address.largeRaiseConfirmed === true);
}
function viaOptions(ctx: ToolActionContext) {
	return { confirmedLargeRaise: ctx.options.largeRaiseConfirmed };
}
function viaBody(body: Body) {
	return { confirmedLargeRaise: body.largeRaiseConfirmed === true };
}
function viaRawRequest(request: { largeRaiseConfirmed?: boolean }) {
	return { confirmedLargeRaise: request.largeRaiseConfirmed === true };
}
function shadowedByParameter(largeRaiseConfirmed) {
	return { confirmedLargeRaise: largeRaiseConfirmed(p, true) };
}
function stamped(records: Rec[], confirmed: boolean) {
	return records.map((r) => ({ ...r, largeRaiseConfirmed: confirmed }));
}
function feedsRaw(records: Rec[], options: Record<string, unknown>) {
	return stamped(records, options.confirm_large_raise === true);
}
interface Typed { largeRaiseConfirmed: boolean; confirmedLargeRaise?: boolean }
`;
		const verdicts = confirmationWritesIn(FILE, planted).map((write) => [
			write.caller.split('#')[1],
			write.refusal === null,
		]);
		expect(verdicts).toEqual([
			['raw', false],
			['judged', true],
			['fed', true], // fed only by addressedTarget's STAMPED `address` field
			['viaOptions', false],
			['viaBody', false],
			['viaRawRequest', false], // `request` is a stamped receiver only in executeCsvImport
			['shadowedByParameter', false],
			['stamped', false],
		]);
	});

	test('planted control: a judge call is the judge only when IMPORTED from its module and not shadowed', () => {
		const call = `
export function write(principal: Principal, options: Options) {
	return { confirmedLargeRaise: largeRaiseConfirmed(principal, options.confirm) };
}`;
		const verdict = (file: string, head: string) =>
			confirmationWritesIn(file, head + call).map((write) => write.refusal === null);
		const imported = "import { largeRaiseConfirmed } from './large_raise_confirm.ts';";
		expect(verdict('src/core/tools/x.ts', imported)).toEqual([true]);
		expect(
			verdict(
				'tools/t/server/index.ts',
				"import { largeRaiseConfirmed } from '../../../src/core/tools/large_raise_confirm.ts';",
			),
		).toEqual([true]);
		// not imported / imported from another module / shadowed by a local declaration
		expect(verdict('src/core/tools/x.ts', '')).toEqual([false]);
		expect(
			verdict('src/core/tools/x.ts', "import { largeRaiseConfirmed } from './my_judge.ts';"),
		).toEqual([false]);
		expect(
			verdict(
				'src/core/tools/x.ts',
				`${imported}\nfunction largeRaiseConfirmed() { return true; }`,
			),
		).toEqual([false]);
		expect(
			verdict('src/core/tools/x.ts', `${imported}\nconst largeRaiseConfirmed = () => true;`),
		).toEqual([false]);
	});

	test('planted control (two files): an EXPORTED fed parameter is refused — its other-file callers go unjudged', () => {
		const door = `
export function fedExported(id: number, confirmed: boolean) {
	return assertExplicitIdHeadroom(t, s, id, { door: 'x', confirmedLargeRaise: confirmed });
}
function judgedHere(principal: Principal) {
	return fedExported(1, largeRaiseConfirmed(principal, true));
}`;
		// the other file feeds it a raw option — a call this per-file census cannot see
		const caller = `
import { fedExported } from './door.ts';
export function rawCaller(body: Body) {
	return fedExported(1, body.confirm_large_raise === true);
}`;
		const head = "import { largeRaiseConfirmed } from './large_raise_confirm.ts';";
		const writes = confirmationWritesIn('src/core/tools/door.ts', head + door);
		expect(writes.map((write) => write.refusal)).toEqual([
			'fedExported(confirmed) is exported: its callers in other files are not judged',
		]);
		expect(confirmationWritesIn('src/core/tools/caller.ts', caller)).toEqual([]);
		// the same declaration NOT exported, its only caller in-file judged: passes
		const local = confirmationWritesIn(
			'src/core/tools/door.ts',
			head + door.replace('export function', 'function'),
		);
		expect(local.map((write) => write.refusal)).toEqual([null]);
	});

	test('planted control: the door is ASSERTED only inside an expect chain, never in a comment or bare string', () => {
		const door = 'import_csv.create';
		expect(doorAssertedIn(`expect(report.msg).toContain('${door}: section_id');`, door)).toBe(true);
		expect(
			doorAssertedIn(`await expect(run()).rejects.toThrow(\n\t'${door}: section_id',\n);`, door),
		).toBe(true);
		expect(
			doorAssertedIn(`// expect(x).toContain('${door}: section_id')\nexpect(x).toBe(1);`, door),
		).toBe(false);
		expect(doorAssertedIn(`/* '${door}: section_id' */ expect(x).toBe(1);`, door)).toBe(false);
		expect(doorAssertedIn(`const label = '${door}: section_id';\nexpect(x).toBe(1);`, door)).toBe(
			false,
		);
		expect(doorAssertedIn(`expect(x).toContain('${door}');`, door)).toBe(false);
	});
});
