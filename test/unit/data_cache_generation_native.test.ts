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

import { describe, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { withTransaction } from '../../src/core/db/postgres.ts';
import { runWithQueryTap } from '../../src/core/db/query_tap.ts';
import * as recordGeneration from '../../src/core/db/record_generation.ts';
import * as resolver from '../../src/core/ontology/resolver.ts';
import * as children from '../../src/core/relations/children.ts';
import { getDatalist } from '../../src/core/relations/datalist.ts';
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
	getLangCodeBySectionId,
	getSelectLangDatalist,
} from '../../src/core/relations/select_lang.ts';
import { buildPageGlobals } from '../../src/core/resolve/environment.ts';
import { getLangNameFromCode } from '../../src/core/resolve/lang_names.ts';
import { tmReadSource } from '../../src/core/resolve/read_tm.ts';
import {
	currentSectionDataGeneration,
	fireSaveEvent,
} from '../../src/core/section_record/save_event.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { getMainLang, getTermTextByLocator } from '../../src/core/ts_object/term_resolver.ts';
import { getCountDataGroupBy } from '../../src/core/ts_object/ts_object.ts';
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
 * The OUTCOME of the guard, measured where identity cannot be (a primitive, a
 * fresh array per call): the query tap COUNTS the statements a read issues. A
 * read that overlapped a record-write clear must NOT have been memoized — the
 * next read goes back to the database (fresh > 0 statements) — while a read
 * with no clear in between is (cached issues fewer). One reverted call site
 * (an ontology-only memoizeAtGeneration, a bare .set) memoizes the raced read,
 * so the fresh read is a hit and `fresh === cached` — red, however it is
 * spelled. `section` is the record-write channel the cache listens on; the
 * first notification is the clear.
 */
async function tappedRaceAcrossClear(
	read: () => Promise<unknown>,
	section: string,
): Promise<{ fresh: number; cached: number }> {
	await fireSaveEvent(section); // clear
	const inflight = read(); // the read is in flight…
	await fireSaveEvent(section); // …a committed record write clears the cache
	await inflight;
	const fresh = (await runWithQueryTap('raced→fresh', read)).report.count;
	const cached = (await runWithQueryTap('fresh→cached', read)).report.count;
	return { fresh, cached };
}

/**
 * {@link tappedRaceAcrossClear} for a read whose generation capture FOLLOWS an
 * await (getCountDataGroupBy resolves its index config first; the datalist asks
 * the model source first; the TM count builds its WHERE first): a clear fired
 * from outside would land BEFORE the capture and the raced read would
 * legitimately memoize. So the clear fires from INSIDE the read — from a
 * dependency it calls after its capture and before its rows (a call-through
 * spy, once) — deterministic, no lock, no sleep. `fired` proves the seam ran.
 */
async function spiedRaceAcrossClear<M extends object, K extends keyof M & string>(
	module: M,
	seam: K,
	read: () => Promise<unknown>,
	section: string,
): Promise<{ fresh: number; cached: number; fired: boolean }> {
	await fireSaveEvent(section); // clear
	const original = module[seam] as unknown as (...args: unknown[]) => unknown;
	let fired = false;
	const spy = spyOn(module, seam as never) as unknown as {
		mockImplementationOnce(fn: (...args: unknown[]) => unknown): void;
		mockRestore(): void;
	};
	spy.mockImplementationOnce(async (...args: unknown[]) => {
		fired = true;
		await fireSaveEvent(section); // the read holds its capture; its rows are not back
		return original(...args);
	});
	try {
		await read();
	} finally {
		spy.mockRestore();
	}
	const fresh = (await runWithQueryTap('raced→fresh', read)).report.count;
	const cached = (await runWithQueryTap('fresh→cached', read)).report.count;
	return { fresh, cached, fired };
}

/** A datalist owner listing the suite's real `test3` records (cache_lifecycle_wsb shape). */
const DATALIST_TARGET = 'test3';
const DATALIST_PROPERTIES = {
	source: {
		request_config: [
			{ api_engine: 'dedalo', sqo: { section_tipo: [DATALIST_TARGET] }, show: { ddo_map: [] } },
		],
	},
};

describe('every RCX-271 adopter: a read across its record-write clear is served, NOT memoized (outcome)', () => {
	const legs: [string, () => Promise<unknown>, string][] = [
		['term_resolver getMainLang (hierarchy1)', () => getMainLang('test3'), 'hierarchy1'],
		[
			'term_resolver getTermTextByLocator (the record section)',
			() => getTermTextByLocator({ section_tipo: 'test3', section_id: 1 }, 'lg-eng', true),
			'test3',
		],
		['select_lang getLangCodeBySectionId (lg1)', () => getLangCodeBySectionId(1), 'lg1'],
		['select_lang resolveProjectLangs (lg1)', () => getSelectLangDatalist('lg-eng'), 'lg1'],
		['lang_names getLangNameFromCode (lg1)', () => getLangNameFromCode('lg-eng', 'lg-eng'), 'lg1'],
		['environment getProjectsDefaultLangs (lg1)', () => buildPageGlobals(null, null), 'lg1'],
	];
	for (const [name, read, section] of legs) {
		test(name, async () => {
			const { fresh, cached } = await asAdmin(() => tappedRaceAcrossClear(read, section));
			expect(fresh).toBeGreaterThan(cached); // the raced read was not memoized
		});
	}

	const seamed: [string, object, string, () => Promise<unknown>, string][] = [
		[
			'ts_object getCountDataGroupBy — the recursive child set (any record write)',
			children,
			'getChildrenRecursive',
			() => getCountDataGroupBy('test3', 1, 'zzdcgcount1', { show_data: 'dd' } as never),
			'test3',
		],
		[
			'datalist — the target-section option list (test3; the capture follows the model-source await)',
			resolver,
			'getMatrixTableFromTipo',
			() =>
				getDatalist(
					'zzdcgdatalist1',
					DATALIST_PROPERTIES,
					{ section_tipo: DATALIST_TARGET, section_id: null },
					'lg-eng',
				),
			DATALIST_TARGET,
		],
		[
			'read_tm tmCount — the bare browse count (any record write)',
			recordGeneration,
			'ensureTmHistoryReady',
			() => tmReadSource.count({} as never),
			'test3',
		],
	];
	for (const [name, module, seam, read, section] of seamed) {
		test(name, async () => {
			const { fresh, cached, fired } = await asAdmin(() =>
				spiedRaceAcrossClear(module as Record<string, unknown>, seam, read, section),
			);
			expect(fired).toBe(true); // the clear really landed inside the read
			expect(fresh).toBeGreaterThan(cached); // the raced read was not memoized
		});
	}
});

/**
 * THE CENSUS (RCX-271 class — the rule is the CHANNEL's, and it is judged PER
 * CACHE, PER WRITE SITE; review 4 of ab052a0e6f). A data cache is any cache the
 * record-write channel clears: a `createDataCache` binding, or a map / slot a
 * `registerSectionDataListener` callback clears (`.clear()`/`.delete(` or `= null`
 * in the callback, or inside a same-file function the callback calls) — a
 * createOntologyCache cleared there IS a data cache. EVERY write to one goes
 * through memoizeDataReadAt / memoizeDerivedReadAt (a slot: assigned on a line
 * guarded by mayMemoizeDataReadAt / mayMemoizeDerivedAt). memoizeAtGeneration,
 * cacheSet, a bare `.set(`, or any other call handed the cache is UNGUARDED: the
 * ontology generation does not move on a record write. Comments are stripped
 * first — a guard name in a comment guards nothing. Files whose caches carry
 * their own mechanism are pinned whole below; a guarded registrant in which the
 * census finds NO data cache is red (the listener reaches its cache by a road
 * this reader cannot see — pin it with the reason, or make it visible).
 */
const UNGUARDED_DATA_REGISTRANTS: Record<string, string> = {
	'src/core/section_record/save_event.ts':
		'the channel itself: defines registerSectionDataListener and the guards, holds no record-derived cache',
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

/** One write site the census cannot hold to the guard, `file#cache`, with its reason. */
const SITE_EXCEPTIONS: Record<string, string> = {
	'src/core/relations/datalist.ts#datalistKeysBySection':
		'the eviction INDEX (target section → cache keys), not record data: written only after the same mayMemoizeSectionsAt / mayMemoizeDerivedAt early return as the datalistCache store it indexes (rememberDatalist), in one synchronous block',
};

const DATA_REGISTRANT = /registerSectionDataListener\s*\(|createDataCache\s*[<(]/;
// memoizeSectionsReadAt (RCZ-089): the same guard narrowed to the sections whose
// notification evicts the entry — a guarded writer like the two above
const GUARDED_WRITERS = new Set([
	'memoizeDataReadAt',
	'memoizeDerivedReadAt',
	'memoizeSectionsReadAt',
]);
const SLOT_GUARD = /mayMemoizeDataReadAt\(|mayMemoizeDerivedAt\(|mayMemoizeSectionsAt\(/;
/** Callees that only READ a cache handed to them (none today; a reader is named, never assumed). */
const CACHE_READERS = new Set<string>();

/** Comments out, string contents kept (a `//` inside a quote is not a comment). */
function stripComments(text: string): string {
	return text
		.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
		.split('\n')
		.map((line) => {
			let quote: string | null = null;
			for (let index = 0; index < line.length; index++) {
				const char = line[index];
				if (quote !== null) {
					if (char === '\\') index++;
					else if (char === quote) quote = null;
				} else if (char === "'" || char === '"' || char === '`') quote = char;
				else if (char === '/' && line[index + 1] === '/') return line.slice(0, index);
			}
			return line;
		})
		.join('\n');
}

/** The balanced `open…close` span starting at `start` (which holds `open`). */
function balanced(text: string, start: number, open: string, close: string): string {
	let depth = 0;
	for (let index = start; index < text.length; index++) {
		if (text[index] === open) depth++;
		else if (text[index] === close && --depth === 0) return text.slice(start, index + 1);
	}
	return text.slice(start);
}

/** What one source holds: its data caches, and the writes to them the guard does not cover. */
function dataCacheWrites(source: string): {
	caches: string[];
	slots: string[];
	unguarded: string[];
} {
	const text = stripComments(source);
	const maps = new Set<string>();
	const slots = new Set<string>();
	for (const match of text.matchAll(/const (\w+)(?:\s*:[^=\n]+)? = createDataCache\b/g)) {
		maps.add(match[1] as string);
	}
	const functionBody = (name: string): string => {
		const at = text.search(new RegExp(`function ${name}\\s*\\(`));
		if (at < 0) return '';
		return balanced(text, text.indexOf('{', at), '{', '}');
	};
	for (const match of text.matchAll(/registerSectionDataListener\s*\(/g)) {
		const callback = balanced(text, (match.index ?? 0) + match[0].length - 1, '(', ')');
		const reached = [callback];
		for (const call of callback.matchAll(/\b(\w+)\s*\(/g))
			reached.push(functionBody(call[1] as string));
		const bare = /^\(\s*(\w+)\s*\)$/.exec(callback); // registerSectionDataListener(namedFn)
		if (bare) reached.push(functionBody(bare[1] as string));
		for (const body of reached) {
			for (const hit of body.matchAll(/\b(\w+)\.(?:clear|delete)\(/g)) {
				if (hit[1] !== 'cache') maps.add(hit[1] as string);
			}
			for (const hit of body.matchAll(/\b(\w+) = null\b/g)) slots.add(hit[1] as string);
		}
	}
	const unguarded: string[] = [];
	for (const name of maps) {
		if (new RegExp(`\\b${name}\\.set\\(`).test(text)) unguarded.push(`${name}.set`);
		for (const call of text.matchAll(new RegExp(`\\b(\\w+)\\(\\s*${name}\\s*,`, 'g'))) {
			const callee = call[1] as string;
			if (!GUARDED_WRITERS.has(callee) && !CACHE_READERS.has(callee)) {
				unguarded.push(`${callee}(${name})`);
			}
		}
	}
	for (const name of slots) {
		for (const line of text.split('\n')) {
			if (!new RegExp(`(^|[^.\\w])${name} = (?!null\\b)`).test(line)) continue;
			if (line.trimStart().startsWith('let ')) continue;
			if (!SLOT_GUARD.test(line)) unguarded.push(`${name} =`);
		}
	}
	return { caches: [...maps].sort(), slots: [...slots].sort(), unguarded: [...new Set(unguarded)] };
}

/** A whole-file pin no longer needed: it calls the data guard, or every data cache it holds is guarded. */
function pinIsStale(source: string): boolean {
	const text = stripComments(source);
	if (
		/(?<!function\s)\b(?:memoizeDataReadAt|memoizeDerivedReadAt|memoizeSectionsReadAt)\s*\(/.test(
			text,
		)
	) {
		return true;
	}
	const census = dataCacheWrites(source);
	return census.caches.length + census.slots.length > 0 && census.unguarded.length === 0;
}

async function dataRegistrantTexts(): Promise<Map<string, string>> {
	const texts = new Map<string, string>();
	// the registered engine-process corpus (src/ tools/ scripts/) — never a root chosen here
	for (const path of writePathSourceFiles()) {
		const text = await Bun.file(join(REPO_ROOT, path)).text();
		if (DATA_REGISTRANT.test(stripComments(text))) texts.set(path, text);
	}
	return texts;
}

/** The caches this census must find (anti-vacuity: the reader still sees each shape). */
const ADOPTED_CACHES: Record<string, string[]> = {
	'src/core/relations/filter_projects.ts': ['authorizedProjectsCache'],
	'src/core/relations/datalist.ts': ['datalistCache', 'datalistKeysBySection'],
	'src/core/relations/select_lang.ts': ['langCodeCache', 'resolvedLangsCache'],
	'src/core/relations/request_config/explicit.ts': [
		'hierarchySectionsCache',
		'ontologySectionsCache',
	],
	'src/core/relations/request_config/presets.ts': ['activePresetsCache'],
	'src/core/resolve/environment.ts': ['projectsLangsCache'],
	'src/core/resolve/lang_names.ts': ['nameCache'],
	'src/core/resolve/read_tm.ts': ['tmBareCountCache'],
	'src/core/ts_object/term_resolver.ts': ['mainLangCache', 'termByLocatorCache'],
	'src/core/ts_object/ts_object.ts': ['resolvedChildCache'],
};

describe('RCX-271 census: every write to a record-write-channel cache goes through the data guard', () => {
	test('every unpinned registrant holds a data cache, and no write to one is unguarded', async () => {
		const texts = await dataRegistrantTexts();
		const registrants = [...texts.keys()];
		// floor: the walk reaches the channel (20 registrants on 2026-12-06)
		expect(registrants.length).toBeGreaterThan(15);
		const blind: string[] = [];
		const unguarded: string[] = [];
		const seen = new Map<string, string[]>();
		for (const [path, text] of texts) {
			if (Object.hasOwn(UNGUARDED_DATA_REGISTRANTS, path)) continue;
			const census = dataCacheWrites(text);
			const found = [...census.caches, ...census.slots];
			seen.set(path, found);
			if (found.length === 0) blind.push(path);
			for (const write of census.unguarded) {
				const cache = write.replace(/^\w+\((\w+)\)$/, '$1').replace(/(\.set| =)$/, '');
				if (!Object.hasOwn(SITE_EXCEPTIONS, `${path}#${cache}`))
					unguarded.push(`${path}: ${write}`);
			}
		}
		// a whole-file pin is EXACT: one that adopted the guard (or whose every data
		// cache is now guarded) is stale and must be dropped — it would hide that
		// file's next unguarded cache from the census
		const stale = Object.keys(UNGUARDED_DATA_REGISTRANTS).filter((path) =>
			pinIsStale(texts.get(path) ?? ''),
		);
		expect(stale).toEqual([]);
		// floor: the reader still finds every adopted cache (a listener shape it lost is red)
		for (const [path, caches] of Object.entries(ADOPTED_CACHES)) {
			for (const cache of caches) expect(`${path}: ${seen.get(path) ?? []}`).toContain(cache);
		}
		expect(blind).toEqual([]);
		expect(unguarded).toEqual([]);
		// every pin still names a registrant, and every site exception a live cache
		for (const path of Object.keys(UNGUARDED_DATA_REGISTRANTS))
			expect([...texts.keys()]).toContain(path);
		for (const key of Object.keys(SITE_EXCEPTIONS)) {
			const [path, cache] = key.split('#') as [string, string];
			expect(seen.get(path) ?? []).toContain(cache);
		}
	});
});

/**
 * The NARROWED guard (mayMemoizeSectionsAt / memoizeSectionsReadAt, RCZ-089)
 * trusts its caller's section list: a cache whose value also reads a section
 * left off that list serves a stale value after that section's write. So its
 * callers are a CLOSED census, exact both ways, each naming the native gate
 * that must prove its dependency set (an unrelated write keeps the memo, a
 * dependency's write refuses it, an undeclarable dependency falls back to every
 * write). A caller is any module that REFERENCES either guard (see
 * NARROWED_GUARD) — aliased, namespaced, dynamically imported, re-exported or
 * passed as a value, not only a literal call. The
 * census checks the named gate imports the caller and drives section writes
 * (fireSaveEvent); what those legs assert is the gate's own review (review-diff
 * 2026-12-17 #19, pass 2 #14).
 */
const NARROWED_GUARD_CALLERS: Record<string, string> = {
	'src/core/relations/datalist.ts': 'test/unit/datalist_section_generation_native.test.ts',
};
/**
 * ANY reference to either narrowed guard outside a comment: a named or aliased
 * import, a namespace member (`ns.mayMemoizeSectionsAt(`), a destructured
 * dynamic import, a barrel re-export (and so its importers, which name it too)
 * — review pass 3: an import-syntax match lost the namespace / dynamic / barrel
 * forms the call-spelling match had caught.
 */
const NARROWED_GUARD = /\b(?:mayMemoizeSectionsAt|memoizeSectionsReadAt)\b/;

describe('the narrowed section guard: a closed caller census, each naming its dependency gate', () => {
	test('every importer is listed, every listed file imports it, its gate imports it and writes', async () => {
		const callers: string[] = [];
		// the registered engine-process corpus (src/ tools/ scripts/)
		for (const path of writePathSourceFiles()) {
			if (path === 'src/core/section_record/save_event.ts') continue; // the definition
			const text = stripComments(await Bun.file(join(REPO_ROOT, path)).text());
			if (NARROWED_GUARD.test(text)) callers.push(path);
		}
		expect(callers.length).toBeGreaterThan(0); // FLOOR: the walk finds the adopter
		expect(callers.sort()).toEqual(Object.keys(NARROWED_GUARD_CALLERS).sort());
		for (const [caller, gate] of Object.entries(NARROWED_GUARD_CALLERS)) {
			const gateText = await Bun.file(join(REPO_ROOT, gate)).text();
			const module = caller.replace(/^src\//, '').replace(/\.ts$/, '');
			expect(gateText, `${gate} imports ${caller}`).toContain(`/src/${module}.ts'`);
			expect(gateText, `${gate} drives section writes`).toMatch(/\bfireSaveEvent\(/);
		}
	});

	test('controls: every binding form is a caller; a comment or another guard is not', () => {
		const from = "from '../section_record/save_event.ts';";
		const caller = (code: string) => NARROWED_GUARD.test(stripComments(code));
		expect(caller(`import { mayMemoizeSectionsAt as fresh } ${from}`)).toBe(true);
		expect(caller(`export { memoizeSectionsReadAt } ${from}`)).toBe(true);
		expect(caller(`import * as events ${from}\nevents.mayMemoizeSectionsAt(g, s);`)).toBe(true);
		expect(
			caller("const { memoizeSectionsReadAt } = await import('../section_record/save_event.ts');"),
		).toBe(true);
		expect(caller(`import { mayMemoizeDerivedAt } ${from}`)).toBe(false);
		expect(caller('// mayMemoizeSectionsAt is not called here')).toBe(false);
	});
});

describe('the per-cache reader: planted controls', () => {
	const guarded = `
const termCache = createDataCache<string, string>((cache) => cache.clear());
const listCache = createOntologyCache<string, string[]>();
let slotCache: string[] | null = null;
function clearLists(): void { listCache.clear(); }
registerSectionDataListener((tipo) => { if (tipo === 'x') clearLists(); slotCache = null; });
async function a() { const g = currentDerivedGenerations(); memoizeDerivedReadAt(termCache, 'k', 'v', g); }
async function b() { const g = currentSectionDataGeneration(); memoizeDataReadAt(listCache, 'k', [], g); }
async function c() { const g = currentSectionDataGeneration(); if (mayMemoizeDataReadAt(g)) slotCache = []; }
`;
	test('a fully guarded source: every cache found, nothing unguarded', () => {
		const census = dataCacheWrites(guarded);
		expect(census.caches).toEqual(['listCache', 'termCache']);
		expect(census.slots).toEqual(['slotCache']);
		expect(census.unguarded).toEqual([]);
	});
	test('ONE site reverted to the ontology-only memoizeAtGeneration is red, beside a guarded one', () => {
		const planted = `${guarded}\nasync function d() { memoizeAtGeneration(termCache, 'k2', 'v', currentOntologyGeneration()); }`;
		expect(dataCacheWrites(planted).unguarded).toEqual(['memoizeAtGeneration(termCache)']);
	});
	test('a createOntologyCache the listener clears (through a named function) is a data cache', () => {
		const planted = `${guarded}\nasync function d() { listCache.set('k', []); }`;
		expect(dataCacheWrites(planted).unguarded).toEqual(['listCache.set']);
	});
	test('cacheSet is unguarded too', () => {
		const planted = `${guarded}\nfunction d() { cacheSet(listCache, 'k', []); }`;
		expect(dataCacheWrites(planted).unguarded).toEqual(['cacheSet(listCache)']);
	});
	test('a guard name in a COMMENT guards nothing', () => {
		const planted = `${guarded}\nfunction d() { termCache.set('k', 'v'); } // memoizeDataReadAt\n/* memoizeDerivedReadAt */`;
		expect(dataCacheWrites(planted).unguarded).toEqual(['termCache.set']);
	});
	test('a slot assigned off a guard line is red', () => {
		const planted = `${guarded}\nasync function d() { slotCache = ['x']; }`;
		expect(dataCacheWrites(planted).unguarded).toEqual(['slotCache =']);
	});
	test('a pinned file that adopted the guard, or whose every data cache is guarded, is a STALE pin', () => {
		expect(pinIsStale(guarded)).toBe(true); // every cache guarded
		const adopted = `const memo = new Map();\nregisterSectionDataListener(() => memo.clear());\nfunction w() { memoizeDataReadAt(memo, 1, 2, 0); }`;
		expect(pinIsStale(adopted)).toBe(true); // calls the guard
		const own = `const memo = new Map();\nregisterSectionDataListener(() => memo.clear());\nfunction w() { if (ok()) memo.set(1, 2); }`;
		expect(pinIsStale(own)).toBe(false); // its own mechanism: the pin is needed
		expect(pinIsStale('export function memoizeDataReadAt(cache) {}')).toBe(false); // a definition is not a call
	});

	test('a listener handed a named function is followed', () => {
		const planted = `const m = new Map();\nfunction drop(): void { m.clear(); }\nregisterSectionDataListener(drop);\nfunction w() { m.set(1, 2); }`;
		const census = dataCacheWrites(planted);
		expect(census.caches).toEqual(['m']);
		expect(census.unguarded).toEqual(['m.set']);
	});
});
