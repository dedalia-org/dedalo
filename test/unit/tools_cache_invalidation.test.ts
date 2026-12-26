/**
 * TOOL CACHE INVALIDATION — the "single entry point" invariant, made mechanical
 * (DEC-12: an invariant stated only in a header rots).
 *
 * `src/core/tools/cache.ts::invalidateAllToolCaches()` is documented as THE one
 * place every tools cache is dropped, and `section_record/save_event.ts` is
 * documented as routing dd1324 (tools registry) / dd996 (install config) /
 * dd234 (profiles) writes into it. Both claims were prose only. A missed hop
 * means a tool stays in — or vanishes from — a user's menu until the server
 * restarts, which is exactly the class of bug the post-cutover "no TTL, pure
 * invalidation" posture removed the safety net for.
 *
 * Three things are gated here:
 *
 *  1. ROUTING (behavioural). `fireSaveEvent(<tipo>)` must actually invalidate for
 *     each of the three tipos, and must NOT for anything else. The observable
 *     signal is cache IDENTITY: `getRoots()` and `loadToolModules()` are memoized,
 *     so they return the SAME object on every call until something clears them.
 *  2. REACHABILITY (behavioural). Routing is worthless if a write path never
 *     REACHES `fireSaveEvent`. `duplicateSectionRecord` and `createSectionRecord`
 *     call `insertMatrixRecordWithCounter` DIRECTLY — they are the two record
 *     writers that do NOT go through the record_write.ts chokepoint that fires
 *     for every other write — so each must fire for itself (PHP parity:
 *     section_record::create() :2074 and duplicate()'s closing save() both fire
 *     save_event). Duplicating a dd1324 row clones a tool's NAME and its ACTIVE
 *     flag into the registry: without the fire the tool stays wrong in every
 *     user's menu until the process restarts — the post-cutover posture deleted
 *     the TTL that used to bound that.
 *     Observed through the public `registerSectionDataListener` seam, which
 *     `fireSaveEvent` fans out to BEFORE its tipo switch: seeing the tipo there
 *     proves the switch was reached WITH it, and (1) proves what the switch then
 *     does with dd1324 / dd996 / dd234. The composition is deliberate — seeding a
 *     real tool row into the suite registry to assert the dd1324 leg end-to-end
 *     would make every other tools gate in the suite see a ghost tool. The
 *     NEGATIVE half is asserted directly: a scratch (non-tool) create/duplicate
 *     must leave the tool caches intact, so "fix it by always invalidating"
 *     fails here.
 *  3. TOTALITY (source). Every reset a tools module declares must be registered with
 *     cache.ts at module load, and `invalidateAllToolCaches` must run all of them. Adding a fifth cache to the subsystem and
 *     forgetting to clear it here is the silent-staleness bug; this fails the day
 *     the reset is added, not the day a user notices a stale menu.
 */
// Migrated to the generic `test` TLD 2026-08-19: the negative half only needs section
// tipos that are NOT a tool-cache trigger, so it names generic `test` sections.

import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import { sql } from '../../src/core/db/postgres.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { duplicateSectionRecord } from '../../src/core/section/record/duplicate_record.ts';
import {
	fireSaveEvent,
	registerSectionDataListener,
} from '../../src/core/section_record/save_event.ts';
import { invalidateAllToolCaches, registerToolCacheReset } from '../../src/core/tools/cache.ts';
import { loadToolModules } from '../../src/core/tools/loader.ts';
import {
	DD64_SECTION_TIPO,
	PROFILE_SECTION_TIPO,
	TIPO,
	TOOLS_CONFIG_SECTION_TIPO,
	TOOLS_REGISTER_SECTION_TIPO,
} from '../../src/core/tools/ontology_map.ts';
import { getRoots } from '../../src/core/tools/paths.ts';
import { importTools } from '../../src/core/tools/register.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const src = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

/**
 * A memoized-cache identity probe: prime both caches and hand back a checker that
 * says whether they are still the SAME objects. `getRoots` memoizes the roots
 * array (paths.ts rootsCache); `loadToolModules` memoizes the loaded-module Map
 * (loader.ts loadedTools). Either being rebuilt means the invalidation ran.
 */
async function primeCaches(): Promise<() => Promise<boolean>> {
	const roots = getRoots();
	const modules = await loadToolModules();
	// Sanity: they really are memoized, or the probe proves nothing.
	expect(getRoots()).toBe(roots);
	expect(await loadToolModules()).toBe(modules);
	return async () => getRoots() === roots && (await loadToolModules()) === modules;
}

/**
 * Reachability fixture. `test3` + `createSectionRecord(-1)` is the documented
 * scratch convention (test/helpers/test_data.ts header); every id is swept in
 * afterAll. test3 is NOT one of the three tool tipos — which is exactly what
 * lets the same fixture serve the negative half.
 */
const SCRATCH_SECTION = 'test3';
const SCRATCH_TABLE = 'matrix_test';
const SCRATCH_COMPONENT = 'test52'; // component_input_text, translatable
const ROOT_USER = -1;
const scratchIds: number[] = [];

/** Every section tipo fireSaveEvent has fanned out since the last reset. */
const firedTipos: string[] = [];
registerSectionDataListener((sectionTipo) => {
	firedTipos.push(sectionTipo);
});

/** A scratch source carrying a real component value (so a duplicate of it
 * exercises the copy + Time Machine path, not just the bare insert). */
async function seedScratchSource(): Promise<number> {
	const sectionId = await createSectionRecord(SCRATCH_SECTION, ROOT_USER);
	scratchIds.push(sectionId);
	await sql.unsafe(
		`UPDATE ${SCRATCH_TABLE} SET string = jsonb_build_object($3::text, $4::text::jsonb)
		 WHERE section_tipo = $1 AND section_id = $2`,
		[
			SCRATCH_SECTION,
			sectionId,
			SCRATCH_COMPONENT,
			JSON.stringify([{ id: 1, lang: 'lg-spa', value: 'cache-fire' }]),
		],
	);
	return sectionId;
}

afterAll(async () => {
	for (const sectionId of scratchIds) {
		if (sectionId > 0) await cleanScratchRecord(SCRATCH_SECTION, sectionId, SCRATCH_TABLE);
	}
});

describe('the two chokepoint-bypassing record writers reach the save event', () => {
	test('createSectionRecord fires for the created section', async () => {
		firedTipos.length = 0;
		const sectionId = await createSectionRecord(SCRATCH_SECTION, ROOT_USER);
		scratchIds.push(sectionId);
		expect(sectionId).toBeGreaterThan(0);
		expect(firedTipos.filter((tipo) => tipo === SCRATCH_SECTION)).toEqual([SCRATCH_SECTION]);
	});

	test('duplicateSectionRecord fires for the duplicated section', async () => {
		const sourceId = await seedScratchSource();
		firedTipos.length = 0;
		const dupId = await duplicateSectionRecord(SCRATCH_SECTION, sourceId, ROOT_USER);
		scratchIds.push(dupId);
		expect(dupId).toBeGreaterThan(0);
		expect(dupId).not.toBe(sourceId);
		// EXACTLY once: fired after the whole duplicate landed (copy + media +
		// Time Machine + observers), not once per inner write.
		expect(firedTipos.filter((tipo) => tipo === SCRATCH_SECTION)).toEqual([SCRATCH_SECTION]);
	});

	test('neither invalidates the tool caches for a NON-tool section', async () => {
		// Guards the lazy fix ("just call invalidateAllToolCaches() in duplicate"),
		// which would re-scan the whole tools tree on every record create in the
		// install. The fire must carry the tipo and let the switch decide.
		const sourceId = await seedScratchSource();
		const stillCached = await primeCaches();
		scratchIds.push(await createSectionRecord(SCRATCH_SECTION, ROOT_USER));
		scratchIds.push(await duplicateSectionRecord(SCRATCH_SECTION, sourceId, ROOT_USER));
		expect(await stillCached()).toBe(true);
	});
});

describe('save_event routes the three tool-owning sections into invalidateAllToolCaches', () => {
	test.each([
		['dd1324 tools registry', TOOLS_REGISTER_SECTION_TIPO],
		['dd996 install config', TOOLS_CONFIG_SECTION_TIPO],
		['dd234 profiles', PROFILE_SECTION_TIPO],
	])('a write to %s invalidates the tool caches', async (_label, sectionTipo) => {
		const stillCached = await primeCaches();
		await fireSaveEvent(sectionTipo);
		expect(await stillCached()).toBe(false);
	});

	test('a write to any OTHER section leaves the tool caches alone', async () => {
		// The negative half matters as much: if fireSaveEvent invalidated on every
		// write the tests above would pass while the subsystem re-scanned the whole
		// tools tree on every record save in the install.
		for (const sectionTipo of ['test3', 'test6099', 'ontology35', 'dd1244']) {
			const stillCached = await primeCaches();
			await fireSaveEvent(sectionTipo);
			expect({ sectionTipo, cached: await stillCached() }).toEqual({ sectionTipo, cached: true });
		}
	});
});

/**
 * The registry ROW cache (registry.ts activeToolRowsCache) is the one tool cache
 * with an observable identity, so it is the one that can be proved end-to-end
 * rather than at the source level.
 *
 * It exists because fetchActiveToolRows() is a constant query that every reader
 * calls — media_icons once per rendered list row, which cost 43ms per section list
 * read. Caching it moved gate 3 ("the tool must be ACTIVE in dd1324") from a
 * live read to a cached one, so the invalidation is now load-bearing for a
 * SECURITY gate: a deactivated tool that stays cached stays dispatchable. That
 * is asserted here against the real save-event channel, not a manual reset.
 */
describe('the active-registry row cache is invalidated by a real dd1324 write', () => {
	const SCRATCH_TOOL_ID = 999_733;

	async function deleteScratchTool(): Promise<void> {
		await sql`
			DELETE FROM matrix_tools
			WHERE section_tipo = ${TOOLS_REGISTER_SECTION_TIPO} AND section_id = ${SCRATCH_TOOL_ID}
		`;
	}

	afterAll(async () => {
		await deleteScratchTool();
		invalidateAllToolCaches();
	});

	test('a tool added and then removed becomes visible, and invisible, on the save event', async () => {
		await deleteScratchTool();
		invalidateAllToolCaches();

		const { getActiveToolMetaBySectionId } = await import('../../src/core/tools/registry.ts');
		expect((await getActiveToolMetaBySectionId()).has(SCRATCH_TOOL_ID)).toBe(false);

		// Raw insert: the registry's own writer bypasses the section chokepoint
		// too (writeRegistryRecord → matrix_write), which is why importTools
		// invalidates for itself.
		await sql.unsafe(
			`INSERT INTO matrix_tools (section_tipo, section_id, string, relation)
			 VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)`,
			[
				TOOLS_REGISTER_SECTION_TIPO,
				SCRATCH_TOOL_ID,
				JSON.stringify({ [TIPO.NAME]: [{ id: 1, value: 'tool_zz_cache_probe' }] }),
				JSON.stringify({
					[TIPO.ACTIVE]: [
						{
							id: 1,
							type: 'dd151',
							section_id: '1',
							section_tipo: DD64_SECTION_TIPO,
							from_component_tipo: TIPO.ACTIVE,
						},
					],
				}),
			],
		);

		// The cache is REAL: without invalidation the fresh row stays invisible.
		// (This is the staleness the cache buys — stated, not hidden.)
		expect((await getActiveToolMetaBySectionId()).has(SCRATCH_TOOL_ID)).toBe(false);

		// …and the production channel clears it.
		await fireSaveEvent(TOOLS_REGISTER_SECTION_TIPO);
		expect((await getActiveToolMetaBySectionId()).has(SCRATCH_TOOL_ID)).toBe(true);

		// The same must hold for DEACTIVATION, which is the direction that matters
		// for the gate: a removed tool must stop being served.
		await deleteScratchTool();
		await fireSaveEvent(TOOLS_REGISTER_SECTION_TIPO);
		expect((await getActiveToolMetaBySectionId()).has(SCRATCH_TOOL_ID)).toBe(false);
	});
});

describe('invalidateAllToolCaches is total', () => {
	test('it drops the memoized roots and the loaded-module registry', async () => {
		const stillCached = await primeCaches();
		invalidateAllToolCaches();
		expect(await stillCached()).toBe(false);
	});

	/**
	 * The four tools modules that own module-level cache state each export a
	 * reset. `invalidateAllToolCaches` must call ALL of them — that is the whole
	 * content of "THE single entry point". Two of the four (the registry reader
	 * and the config maps) have no externally observable identity, so this is
	 * asserted at the source level rather than not at all.
	 */
	test('every cache-owning module registers its reset with the one entry point', () => {
		// DERIVED FROM THE TREE (P2-20 / GATE-37). This was a hardcoded four-module
		// map while the header above promises the gate "fails the day the reset is
		// added". It could not: a fifth cache with a fifth reset was invisible, and
		// since the registry TTL was deleted at the cutover a missed hop is
		// UNBOUNDED staleness, not a slow refresh. Now every `reset*` declared in
		// src/core/tools/ is the census, so the promise is true.
		//
		// NOT every `reset*` is a CACHE reset — the derivation surfaced one that is
		// not, which is the point of deriving: it had to be judged rather than
		// silently omitted.
		const NOT_A_CACHE_RESET: Record<string, string> = {
			resetBackgroundJobs:
				'clears the in-flight background JOB TABLE, not a cache. Its own comment says ' +
				'"(tests)". Calling it from invalidateAllToolCaches would destroy running jobs ' +
				'every time a tool was imported — losing work, not stale reads.',
		};
		const owners: Record<string, string> = {};
		for (const rel of new Glob('*.ts').scanSync({ cwd: join(REPO_ROOT, 'src/core/tools') })) {
			const module = `src/core/tools/${rel}`;
			for (const match of src(module).matchAll(/^(?:export )?function (reset[A-Z]\w*)\(/gm)) {
				const name = match[1] as string;
				if (NOT_A_CACHE_RESET[name] !== undefined) continue;
				owners[module] = name;
			}
		}
		// Every exclusion must still exist, or it is hiding nothing and lying about it.
		for (const [name, reason] of Object.entries(NOT_A_CACHE_RESET)) {
			expect(reason.length).toBeGreaterThan(80);
			const stillThere = [...new Glob('*.ts').scanSync({ cwd: join(REPO_ROOT, 'src/core/tools') })]
				.map((rel) => src(`src/core/tools/${rel}`))
				.some((body) => body.includes(`function ${name}(`));
			expect(stillThere, `${name} is gone — DELETE its NOT_A_CACHE_RESET entry`).toBe(true);
		}
		// Anti-vacuity: the four known owners must still be found by the derivation.
		expect(Object.keys(owners).length).toBeGreaterThanOrEqual(4);
		for (const known of [
			'src/core/tools/registry.ts',
			'src/core/tools/config.ts',
			'src/core/tools/paths.ts',
			'src/core/tools/loader.ts',
		]) {
			expect(Object.keys(owners), `${known} must be discovered by the derivation`).toContain(known);
		}
		for (const [module, reset] of Object.entries(owners)) {
			// A module-level statement (column 0): it runs when the module loads, always.
			const registered = src(module).includes(`\nregisterToolCacheReset(${reset});\n`);
			expect({ reset, registered }).toEqual({ reset, registered: true });
		}
		// …and the single entry point runs every registered reset.
		let runs = 0;
		const probe = () => {
			runs++;
		};
		registerToolCacheReset(probe);
		invalidateAllToolCaches();
		expect(runs).toBe(1);
	});

	/**
	 * The registry-write path does NOT go through the section write chokepoint
	 * (writeRegistryRecord calls matrix_write directly), so importTools has to
	 * invalidate for itself. Stated in register.ts; asserted here, because losing
	 * that one line would leave every user's menu stale after a real import.
	 */
	test('a real (non-dry-run) importTools invalidates for itself; a dry run does not', async () => {
		for (const dryRun of [true, false]) {
			let runs = 0;
			registerToolCacheReset(() => {
				runs++;
			});
			await importTools({ dryRun, writeRecord: async () => {} });
			expect(runs > 0).toBe(!dryRun);
		}
	});
});
