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
 *            (checked on source), and its outcome gate is named (must exist).
 *   engine — the id is the engine's own (provisioning, an undelete/restore, a wrapper
 *            primitive, a race-tolerant re-insert, a test fixture): `reason` says why.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { explicitIdCreateSites, explicitIdSitesIn } from '../helpers/explicit_id_create_census.ts';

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

const SITES = explicitIdCreateSites(ROOT);
const CALLERS = [...new Set(SITES.map((site) => site.caller))].sort();

describe('explicit-id create census (RCX-079)', () => {
	test('the derivation is not vacuous (the three import doors are found)', () => {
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
		expect(sites.map((site) => [site.caller, site.asksHeadroom])).toEqual([
			['planted.ts#unguarded', false],
			['planted.ts#guarded', true],
		]);
	});
});
