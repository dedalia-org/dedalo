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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
	BRAND_DECLARATION,
	BRAND_PRODUCER,
	brandCasts,
	brandCastsIn,
	doorAssertedIn,
	explicitIdCorpus,
	explicitIdCreateSites,
	explicitIdSitesIn,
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
	'src/core/tools/import_csv_execute.ts#createRowRecord': {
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
	'src/core/archive/restore.ts#reserveArchivedIds': {
		kind: 'engine',
		reason:
			"archive restore (RCZ-245): raises each section's counter to its highest archived id before the chunks — the archived records' own ids, never typed by a person (EXPLICIT_ID_CEILING enforced inside)",
	},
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
	// RCZ-277: the id is a stored typology id / grouper address — person-edited data
	// (createParentGrouper, ensureGrouperParent): the door asks the headroom itself.
	'src/core/ontology/ontology_write.ts#ensureMatrixRecord': {
		kind: 'user',
		gate: 'test/unit/ontology_grouper_explicit_id_native.test.ts',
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
		// negated, or only expect's own failure message: no assertion of the refusal
		expect(doorAssertedIn(`expect(msg).not.toContain('${door}: section_id');`, door)).toBe(false);
		expect(
			doorAssertedIn(`await expect(run()).rejects.not.toThrow('${door}: section_id');`, door),
		).toBe(false);
		expect(doorAssertedIn(`expect(ok, '${door}: section_id').toBe(true);`, door)).toBe(false);
	});

	/**
	 * THE CONFIRMATION'S PROVENANCE IS A TYPE (review fold 0d3bbc764a S2): the branded
	 * `LargeRaiseConfirmation` has ONE producer, the judge. tsc refuses a raw value where
	 * a confirmation is carried (planted: test/helpers/large_raise_confirmation_planted.ts,
	 * typechecked here alone and in the whole-tree `tsc --noEmit`); what stays lexical is
	 * that nothing else mints the brand.
	 */
	test("the brand is minted only by its producer: one cast, in the judge's file", () => {
		expect(brandCasts()).toEqual([`${BRAND_PRODUCER}: a cast to the brand`]);
	});

	test('planted control: a cast, an alias or a cast under a confirmation key mints the brand', () => {
		const planted = [
			'const a = raw as LargeRaiseConfirmation;',
			'const b = <LargeRaiseConfirmation>raw;',
			'type Confirmed = LargeRaiseConfirmation;',
			'type Judged = ReturnType<typeof largeRaiseConfirmed>;',
			"await assertExplicitIdHeadroom(t, s, id, { door: 'x', confirmedLargeRaise: body.x as never });",
			'const address = { sectionId: 1, largeRaiseConfirmed: raw as unknown as Confirmed };',
			'// raw as LargeRaiseConfirmation in a comment mints nothing',
			"const text = 'as LargeRaiseConfirmation';",
			'const judged = { confirmedLargeRaise: largeRaiseConfirmed(principal, options.confirm) };',
		].join('\n');
		expect(brandCastsIn('src/core/tools/x.ts', planted)).toEqual([
			'src/core/tools/x.ts: a cast to the brand',
			'src/core/tools/x.ts: an angle-bracket cast to the brand',
			'src/core/tools/x.ts: an alias of the brand',
			"src/core/tools/x.ts: an alias of the judge's return type",
			'src/core/tools/x.ts: an escape cast in a confirmation-carrying file',
			'src/core/tools/x.ts: an escape cast in a confirmation-carrying file',
			'src/core/tools/x.ts: a cast under a confirmation key',
			'src/core/tools/x.ts: a cast under a confirmation key',
		]);
	});

	test('planted control: casts that never name the brand (review fold e59b288c98 #1)', () => {
		const carrier =
			"import { assertExplicitIdHeadroom, type RecordAddress } from '../tools/import_execute.ts';\n";
		const forms = [
			"const a = raw as RecordAddress['largeRaiseConfirmed'];",
			'const b = raw as NonNullable<Parameters<typeof assertExplicitIdHeadroom>[3]["confirmedLargeRaise"]>;',
			"type C = RecordAddress['largeRaiseConfirmed'];",
			'const d = raw as never;',
			'await assertExplicitIdHeadroom(t, s, id, opts as any);',
			'const e = raw as unknown as boolean;',
		].join('\n');
		expect(brandCastsIn('src/core/tools/x.ts', carrier + forms)).toEqual([
			"src/core/tools/x.ts: a cast to a carrier's confirmation type",
			"src/core/tools/x.ts: a cast to a carrier's confirmation type",
			"src/core/tools/x.ts: an alias of a carrier's confirmation type",
			'src/core/tools/x.ts: an escape cast in a confirmation-carrying file',
			'src/core/tools/x.ts: an escape cast in a confirmation-carrying file',
			'src/core/tools/x.ts: an escape cast in a confirmation-carrying file',
		]);
		// an escape cast only counts where a confirmation is carried: a file importing no
		// carrier (or one from another module) and writing no confirmation key is the
		// honest limit (TRIPWIRES.md), not a finding
		const elsewhere = "import type { RecordAddress } from './types.ts';\nconst d = raw as never;";
		expect(brandCastsIn('src/core/x.ts', elsewhere)).toEqual([]);
	});

	test('planted control: every import spelling makes a carrier; angle-bracket escapes count (fold 679979e65a S3 #6)', () => {
		const escapeCast = 'const d = raw as never;';
		const flagged = ['src/core/tools/x.ts: an escape cast in a confirmation-carrying file'];
		const spellings = [
			"import * as Exec from '../tools/import_execute.ts';",
			"import execute from '../tools/import_execute.ts';",
			"import { assertExplicitIdHeadroom as headroom } from '../db/explicit_id_guard.ts';",
			"import type { RecordAddress as Address } from '../tools/import_execute.ts';",
			"const exec = await import('../tools/import_execute.ts');",
			"const exec = require('../tools/import_csv_execute');",
			'const exec = await import(`../tools/import_execute.ts`);',
			"export * from '../tools/large_raise_confirm.ts';",
			"export { assertExplicitIdHeadroom } from '../db/explicit_id_guard.ts';",
			"import '../tools/import_execute.ts';",
		];
		for (const spelling of spellings) {
			expect(brandCastsIn('src/core/tools/x.ts', `${spelling}\n${escapeCast}`), spelling).toEqual(
				flagged,
			);
		}
		// the angle-bracket escapes, in a carrier
		const carrier = `${spellings[0]}\n`;
		for (const cast of [
			'const a = <never>raw;',
			'const b = < any >raw;',
			'f(<unknown>raw);',
			'return <any>raw;',
			'const g = () => <never>raw;',
			'const h = async (x) =>\n\t<any>x;',
		]) {
			expect(brandCastsIn('src/core/tools/x.ts', carrier + cast), cast).toEqual(flagged);
		}
		// controls: a type ARGUMENT is not a cast; a non-carrier module is not a carrier
		for (const generic of [
			'const p = new Promise<never>(() => {});',
			'const m: Map<string, any> = new Map<string, any>();',
			'type F = Array<unknown>;',
		]) {
			expect(brandCastsIn('src/core/tools/x.ts', carrier + generic), generic).toEqual([]);
		}
		expect(
			brandCastsIn(
				'src/core/x.ts',
				"import * as other from './import_executer.ts';\nconst x = await import('./executor.ts');\nconst d = raw as never;",
			),
		).toEqual([]);
	});

	test('planted control: the declaration file may hold its ONE declaration line, no other alias (fold e59b288c98 #2)', () => {
		const real = readFileSync(join(ROOT, BRAND_DECLARATION), 'utf8');
		expect(brandCastsIn(BRAND_DECLARATION, real)).toEqual([]);
		const laundered = `${real}\ntype Alias = LargeRaiseConfirmation;\nexport const x = raw as Alias;`;
		expect(brandCastsIn(BRAND_DECLARATION, laundered)).toEqual([
			`${BRAND_DECLARATION}: an alias of the brand`,
		]);
		// a reworded declaration moves the gate, never passes silently
		const reworded = real.replace('boolean & {', 'boolean &{');
		expect(() => brandCastsIn(BRAND_DECLARATION, reworded)).toThrow(/exactly once/);
	});

	test('the planted raw confirmations do not type-check; the judge and an absent one do', () => {
		const dir = mkdtempSync(join(tmpdir(), 'brand-tsc-'));
		try {
			const config = join(dir, 'tsconfig.json');
			writeFileSync(
				config,
				JSON.stringify({
					extends: join(ROOT, 'tsconfig.json'),
					// `types: ["bun"]` resolves against the CONFIG's directory: point it home
					compilerOptions: { typeRoots: [join(ROOT, 'node_modules/@types')] },
					include: [],
					files: [join(ROOT, 'test/helpers/large_raise_confirmation_planted.ts')],
				}),
			);
			// every @ts-expect-error must be consumed (an unused one is TS2578) and every
			// control must type-check: exit 0, no diagnostic
			// the repo's own tsc (never bunx: no network, no other version), bounded — a
			// hung compiler is killed and reported, never a hung suite (fold e59b288c98 #3).
			// Run UNDER BUN, never the `node_modules/.bin/tsc` shim: its `#!/usr/bin/env node`
			// exits 127 where no node is installed (the CI image) — same law as
			// daemon_typecheck_scope_tripwire.
			const tscEntry = join(ROOT, 'node_modules/typescript/bin/tsc');
			const tsc = Bun.spawnSync([process.execPath, tscEntry, '--noEmit', '-p', config], {
				cwd: ROOT,
				timeout: 90_000,
				killSignal: 'SIGKILL',
			});
			const out = `${tsc.stdout.toString()}${tsc.stderr.toString()}`;
			expect(tsc.exitedDueToTimeout ?? false, 'tsc timed out (90 s)').toBe(false);
			expect(out, out).not.toContain('error TS');
			expect(tsc.exitCode, out).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 120_000);
});
