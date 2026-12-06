/**
 * DATA-LISTENER CACHES MUST NOT RE-SEED ACROSS A RECORD-WRITE CLEAR (RC deep
 * audit W1: RCX-271, WC-2026-12-06-data-cache-generation;
 * section_record/save_event.ts sectionDataGeneration).
 *
 * The request_config caches cleared by a RECORD write — the hierarchy_types
 * target list (hierarchy1), the all-ontologies list (ontology35), the active
 * dd1244 presets — were build-then-set with only the ONTOLOGY generation (or,
 * for presets, no guard at all): a read that missed, overlapped a registry /
 * preset write whose post-commit listener cleared the cache, then memoized its
 * pre-write rows — process-wide, until the next write to that section. Each
 * read now captures the section-data generation before its first await and
 * memoizes only when no data clear ran meanwhile, and never inside a
 * transaction.
 *
 * Read-only: the reads run against whatever the suite DB holds (identity of the
 * returned array is what is asserted, not its content); the "write" is the
 * save-event notification itself (fireSaveEvent), which is what a committed
 * record write fires.
 *
 * Mutants: no bump in notifySectionDataListeners → the bump leg + the
 * hierarchy1 and dd1244 raced legs red; the ontology35 leg stays GREEN by
 * design — fireSaveEvent('ontology35') also clears the ontology caches, so the
 * ontology generation holds that leg too (double-held, not vacuous). Presets
 * without the guard → its raced leg and its transaction leg red.
 */

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { withTransaction } from '../../src/core/db/postgres.ts';
import {
	clearFilterProjectsCache,
	getUserAuthorizedProjects,
} from '../../src/core/relations/filter_projects.ts';
import {
	clearHierarchySectionsCache,
	clearOntologySectionsCache,
	resolveHierarchySectionsFromTypes,
	resolveOntologySections,
} from '../../src/core/relations/request_config/explicit.ts';
import {
	clearRequestConfigPresetsCache,
	getActiveRequestConfigPresets,
} from '../../src/core/relations/request_config/presets.ts';
import {
	currentSectionDataGeneration,
	fireSaveEvent,
} from '../../src/core/section_record/save_event.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { REPO_ROOT, writePathSourceFiles } from '../helpers/write_path_corpus.ts';

/** A cache-miss read, a record-write clear of `section` while it is in flight, then reads again. */
async function raceAcrossClear<T>(
	clear: () => void,
	read: () => Promise<T>,
	section: string,
): Promise<{ raced: T; fresh: T; cached: T }> {
	clear();
	const inflight = read(); // the SELECT is in flight…
	await fireSaveEvent(section); // …a committed record write clears the cache
	const raced = await inflight;
	const fresh = await read();
	const cached = await read();
	return { raced, fresh, cached };
}

describe('the section-data generation', () => {
	test('every section-data notification bumps it', async () => {
		const before = currentSectionDataGeneration();
		await fireSaveEvent('hierarchy1');
		expect(currentSectionDataGeneration()).toBe(before + 1);
	});
});

describe('a read across a record-write clear is served but NOT memoized (RCX-271)', () => {
	test('hierarchy_types target list (hierarchy1)', async () => {
		const { raced, fresh, cached } = await raceAcrossClear(
			clearHierarchySectionsCache,
			() => resolveHierarchySectionsFromTypes([1]),
			'hierarchy1',
		);
		expect(fresh).not.toBe(raced); // re-read: the raced answer was not cached
		expect(fresh).toEqual(raced);
		expect(cached).toBe(fresh); // control: no clear in between → memoized
	});

	test('all-ontologies list (ontology35)', async () => {
		const { raced, fresh, cached } = await raceAcrossClear(
			clearOntologySectionsCache,
			resolveOntologySections,
			'ontology35',
		);
		expect(fresh).not.toBe(raced);
		expect(fresh).toEqual(raced);
		expect(cached).toBe(fresh);
	});

	test('active request_config presets (dd1244)', async () => {
		const { raced, fresh, cached } = await raceAcrossClear(
			clearRequestConfigPresetsCache,
			getActiveRequestConfigPresets,
			'dd1244',
		);
		expect(fresh).not.toBe(raced);
		expect(fresh).toEqual(raced);
		expect(cached).toBe(fresh);
	});
});

describe('a read inside an open transaction is never memoized', () => {
	test('active presets read inside a transaction are re-read after it', async () => {
		clearRequestConfigPresetsCache();
		// Boxed: the tx door (Bun sql.begin) resolves an ARRAY result element-wise
		// into a NEW array, which would make the identity check vacuous.
		const { inside } = await withTransaction(async () => ({
			inside: await getActiveRequestConfigPresets(),
		}));
		const after = await getActiveRequestConfigPresets();
		expect(after).not.toBe(inside);
		expect(await getActiveRequestConfigPresets()).toBe(after); // control
	});
});

/** A global admin anchored the way the dispatch path anchors a request. */
const ADMIN = { userId: -1, isGlobalAdmin: true, isDeveloper: true } as Principal;
const asAdmin = <T>(fn: () => Promise<T>): Promise<T> =>
	runWithRequestContext(
		{
			principal: ADMIN,
			session: null,
			requestId: 'data_cache_generation_native',
			clientIp: '127.0.0.1',
		},
		fn,
	);

describe('the RCX-271 class: the record-derived caches the review named (6e0dc8f440..02aafadd0f S2)', () => {
	test('authorized projects (dd153) — served across a dd153 write, not memoized', async () => {
		const { raced, fresh, cached } = await asAdmin(() =>
			raceAcrossClear(clearFilterProjectsCache, getUserAuthorizedProjects, 'dd153'),
		);
		expect(fresh).not.toBe(raced);
		expect(fresh).toEqual(raced);
		expect(cached).toBe(fresh);
	});
});

/**
 * THE CENSUS (RCX-271 class — the rule is the CHANNEL's, not three caches'):
 * every record-write-channel registrant (registerSectionDataListener /
 * createDataCache, derived from src/ + tools/) memoizes through the
 * section-data guard (memoizeDataReadAt / memoizeDerivedReadAt /
 * mayMemoizeDataReadAt / mayMemoizeDerivedAt), or is pinned below with its
 * reason. Exact: adopting the guard drops the entry; a new unguarded
 * registrant is red. In a guarded file no createDataCache cache is written by
 * a bare `.set(`, and no `let …Cache = null` slot is assigned off a guard line.
 */
const UNGUARDED_DATA_REGISTRANTS: Record<string, string> = {
	'src/core/ontology/cache_factory.ts': 'the factory itself: constructs caches, reads nothing',
	'src/core/ontology/model_section.ts':
		'own pairingEpoch guard (the data listener bumps it; a raced build is served, not cached); the family cache is dd_ontology-derived (ontology census)',
	'src/core/section/record/observer_subscriptions.ts':
		'own seed-race build token (planted before the reads, wiped by every clear) + in-tx memo',
	'src/core/security/security_cache.ts':
		'own SECURITY generation (bumped by every clear; store refused when it moved or in a tx)',
	'src/core/security/permissions.ts':
		'tmNoteFactsCache stores the PROMISE before its first await (a clear evicts the in-flight build) and never in a tx',
	'src/core/resolve/security_access_datalist.ts':
		'memoPromise stores the PROMISE before its first await (a clear evicts it) and never in a tx',
	'src/core/search/bare_count.ts':
		'TTL-stamped browse COUNT estimate (tmCountCacheTtlMs; 0 = never cached): a raced count is at most one TTL stale by design',
	'src/core/search/search_store.ts':
		'DDL trigger presence: its data listener is a no-op (record writes never change it)',
	'src/core/search/sql_assembler.ts':
		'TTL-stamped planner estimates (section total, projects density — plan shape only, freshValue) + a DDL index cache with a no-op listener',
};

/** Single-slot caches in a guarded registrant that hold NO record data. `file#slot`. */
const SLOT_EXCEPTIONS: Record<string, string> = {
	'src/core/resolve/environment.ts#pgVersionCache':
		'PostgreSQL server version (SHOW server_version) — not record data, cannot change under a live pool',
};

const DATA_REGISTRANT = /registerSectionDataListener\s*\(|createDataCache\s*[<(]/;
const DATA_GUARD =
	/memoizeDataReadAt|memoizeDerivedReadAt|mayMemoizeDataReadAt|mayMemoizeDerivedAt/;
const SLOT_GUARD = /mayMemoizeDataReadAt\(|mayMemoizeDerivedAt\(/;

async function dataRegistrantTexts(): Promise<Map<string, string>> {
	const texts = new Map<string, string>();
	// the registered engine-process corpus (src/ tools/ scripts/) — never a root chosen here
	for (const path of writePathSourceFiles()) {
		const text = await Bun.file(join(REPO_ROOT, path)).text();
		if (DATA_REGISTRANT.test(text)) texts.set(path, text);
	}
	return texts;
}

describe('RCX-271 census: every record-write-channel registrant memoizes behind the data guard', () => {
	test('the registrants without the guard equal the pinned list', async () => {
		const texts = await dataRegistrantTexts();
		const unguarded = [...texts].filter(([, text]) => !DATA_GUARD.test(text)).map(([path]) => path);
		// floor: the scan sees the adopters (not a vacuous walk)
		for (const adopter of [
			'src/core/relations/filter_projects.ts',
			'src/core/relations/datalist.ts',
			'src/core/relations/select_lang.ts',
			'src/core/relations/request_config/explicit.ts',
			'src/core/relations/request_config/presets.ts',
			'src/core/resolve/environment.ts',
			'src/core/resolve/lang_names.ts',
			'src/core/resolve/read_tm.ts',
			'src/core/ts_object/term_resolver.ts',
			'src/core/ts_object/ts_object.ts',
		]) {
			expect([...texts.keys()]).toContain(adopter);
			expect(unguarded).not.toContain(adopter);
		}
		expect(unguarded.sort()).toEqual(Object.keys(UNGUARDED_DATA_REGISTRANTS).sort());
	});

	test('a guarded registrant writes no data cache by a bare .set( and no slot off a guard line', async () => {
		const texts = await dataRegistrantTexts();
		const bare: string[] = [];
		const slots: string[] = [];
		let slotCaches = 0;
		for (const [path, text] of texts) {
			if (Object.hasOwn(UNGUARDED_DATA_REGISTRANTS, path)) continue;
			for (const match of text.matchAll(/const (\w+) = createDataCache\b/g)) {
				if (new RegExp(`\\b${match[1]}\\.set\\(`).test(text)) bare.push(`${path}#${match[1]}`);
			}
			const lines = text.split('\n');
			for (const match of text.matchAll(/^let (\w+Cache)(?::[^=\n]+)? = null;$/gm)) {
				slotCaches++;
				const slot = match[1] as string;
				const unguardedWrite = lines.some(
					(line) =>
						new RegExp(`\\b${slot} = (?!null;)`).test(line) &&
						!SLOT_GUARD.test(line) &&
						!line.trimStart().startsWith('let '),
				);
				if (unguardedWrite) slots.push(`${path}#${slot}`);
			}
		}
		// floor: the slot sweep sees select_lang's resolvedLangsCache (+ explicit's)
		expect(slotCaches).toBeGreaterThanOrEqual(1);
		expect(bare).toEqual([]);
		expect(slots.sort()).toEqual(Object.keys(SLOT_EXCEPTIONS).sort());
	});
});
