/**
 * NO SECURITY CACHE REFILLS A REVOKED GRANT (RC deep audit RCX-046 / 047 / 048).
 *
 * Every authorization cache was read-then-store; the invalidation runs after
 * the revoking COMMIT. A read whose SELECT predated the COMMIT and whose store
 * landed after the clear put the pre-revocation value back — profile tables,
 * the dd478 allow-list, the tool grants and the active-tool registry, three of
 * them with no TTL at all.
 *
 * THE MATRIX IS DERIVED: it iterates `listSecurityCaches()` — every cache
 * built through security/security_cache.ts — after importing the modules that
 * own them, and floors on the caches named by the audit so an emptied registry
 * cannot pass. For each cache and each section that invalidates it, a read is
 * held between its load and its store while the REAL save-event channel fires
 * for that section (fireSaveEvent, the post-COMMIT clear); the held value must
 * not be memoized. The same for a named clear. A control read with no
 * interleave IS memoized (the cache still caches), and the TTL backstop
 * expires an entry.
 *
 * A SecurityCache has no `set`: a value enters only through `read`, so every
 * store in production is the guarded one by construction.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dirname, join as joinPosix, normalize as normalizePosix } from 'node:path/posix';
import { parse } from '@babel/parser';
import { seedProcessEnv, unsetProcessEnv } from '../../src/config/env.ts';
import { isInTransaction, withTransaction } from '../../src/core/db/postgres.ts';
import {
	type CacheOrigin,
	forgetCacheOrigin,
	listCacheOrigins,
	MAX_CACHE_ORIGINS,
	recordCacheOrigin,
	stackFrames,
	stackSourceModules,
} from '../../src/core/ontology/cache_origins.ts';
import {
	fireSaveEvent,
	registerSectionDataListener as plantListener,
	unregisterSectionDataListener as unplantListener,
} from '../../src/core/section_record/save_event.ts';
import '../../src/core/security/filter_records.ts';
import '../../src/core/security/permissions.ts';
import {
	createSecurityCache,
	listSecurityCaches,
	type SecurityCache,
} from '../../src/core/security/security_cache.ts';
import '../../src/core/tools/registry.ts';
import { type AstNode, nameOf, walkAst } from '../helpers/ast_walk.ts';
import { plantEager, plantWrappedListener } from '../helpers/cache_census_plants.ts';
import { writePathSourceFiles } from '../helpers/write_path_corpus.ts';

/** A key no production read uses: a user id no record holds, or the registry key. */
function scratchKeyOf(cache: SecurityCache<unknown, unknown>): unknown {
	return ['registered_tools', 'active_tool_rows'].includes(cache.name) ? 'all' : -987_654_321;
}

/** A load held open until `release()` — the window between SELECT and store. */
function heldLoad<V>(value: V): { load: () => Promise<V>; release: () => void } {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	return {
		load: async () => {
			await gate;
			return value;
		},
		release,
	};
}

/**
 * Caches nobody listed: every leg below judges them too, so the guard comes with the
 * factory. One has a single invalidating section; the other has two, and each section
 * alone must clear it.
 */
createSecurityCache<unknown, unknown>('census_probe', ['zzseccensus']);
createSecurityCache<number, number>('census_probe_two_sections', ['zzseccensusa', 'zzseccensusb']);

/**
 * The engine's caches plus this file's own probes. A probe another test file registered in
 * the same process (its sections are all zz* too) is that file's: judging it would make
 * this file's assertion count depend on which files share the process.
 */
const caches = () =>
	listSecurityCaches().filter(
		(cache) =>
			cache.name.startsWith('census_probe') ||
			!cache.invalidatedBy.every((section) => section.startsWith('zz')),
	);

afterEach(() => {
	for (const cache of caches()) cache.clear();
	unsetProcessEnv(['PERMISSIONS_CACHE_TTL_SECONDS']);
});

describe('the derived census', () => {
	test('every audited security cache is a guarded SecurityCache', () => {
		const names = caches().map((cache) => cache.name);
		for (const name of [
			'principal',
			'user_projects',
			'permissions_table',
			'filter_records',
			'profile_tool_grants',
			'registered_tools',
			'active_tool_rows',
			'census_probe',
			'census_probe_two_sections',
		]) {
			expect(names).toContain(name);
		}
		for (const cache of caches())
			expect([cache.name, cache.invalidatedBy.length > 0]).toEqual([cache.name, true]);
	});
});

describe('a read straddling the revoking COMMIT is never memoized', () => {
	test('the save-event clear of every invalidating section, for every cache', async () => {
		for (const cache of caches()) {
			for (const section of cache.invalidatedBy) {
				cache.clear();
				const key = scratchKeyOf(cache);
				const held = heldLoad(`stale:${cache.name}:${section}`);
				const pending = cache.read(key, held.load);
				// the revoking write COMMITs; its post-commit clear runs now
				await fireSaveEvent(section);
				held.release();
				// served to the request that read it…
				expect(await pending).toBe(`stale:${cache.name}:${section}`);
				// …never remembered for the next one
				expect([cache.name, section, cache.peek(key)]).toEqual([cache.name, section, undefined]);
			}
		}
	});

	test('a named clear (the explicit invalidation path) — every cache', async () => {
		for (const cache of caches()) {
			const key = scratchKeyOf(cache);
			const held = heldLoad('stale');
			const pending = cache.read(key, held.load);
			cache.clear();
			held.release();
			await pending;
			expect([cache.name, cache.peek(key)]).toEqual([cache.name, undefined]);
		}
	});

	test('a per-key delete — every cache', async () => {
		for (const cache of caches()) {
			const key = scratchKeyOf(cache);
			const held = heldLoad('stale');
			const pending = cache.read(key, held.load);
			cache.delete(key);
			held.release();
			await pending;
			expect([cache.name, cache.peek(key)]).toEqual([cache.name, undefined]);
		}
	});

	test('control: with no interleave the answer IS memoized', async () => {
		for (const cache of caches()) {
			const key = scratchKeyOf(cache);
			await cache.read(key, async () => 'fresh');
			expect([cache.name, cache.peek(key)]).toEqual([cache.name, 'fresh']);
		}
	});
});

describe('a load run inside an open transaction is never memoized (S1-14 rule)', () => {
	test('every cache: served inside the transaction, absent afterwards', async () => {
		for (const cache of caches()) {
			cache.clear();
			const key = scratchKeyOf(cache);
			let sawTransaction = false;
			const served = await withTransaction(async () =>
				cache.read(key, async () => {
					sawTransaction = isInTransaction();
					return `in-tx:${cache.name}`;
				}),
			);
			expect([cache.name, sawTransaction]).toEqual([cache.name, true]); // the leg is not vacuous
			expect(served).toBe(`in-tx:${cache.name}`);
			expect([cache.name, cache.peek(key)]).toEqual([cache.name, undefined]);
			// control: the identical read outside a transaction IS memoized
			await cache.read(key, async () => `out:${cache.name}`);
			expect([cache.name, cache.peek(key)]).toEqual([cache.name, `out:${cache.name}`]);
		}
	});
});

/**
 * THE CENSUS (W4 review #4; review 2 #4; review 3 #1-#7; review 4): every cache built in
 * the authorization modules is a SecurityCache, or a NAMED exemption with its
 * reason. Two halves, each covering what the other cannot see:
 *
 * - RUNTIME (core/ontology/cache_origins.ts): each invalidation-channel
 *   registration records its repo source frames and its CALL SITE, so an
 *   aliased import, a wrapper in another module or a direct channel
 *   registration is attributed to the module that built it. Every in-scope
 *   module is LOADED here first. A SecurityCache is an origin whose call site
 *   is THE one factory site in security_cache.ts — never "any stack through
 *   that module" — and their number EQUALS listSecurityCaches().length.
 * - SOURCE (babel AST, aliases and namespace imports resolved): every call of
 *   a raw factory or channel in a scope module must have RUN — a recorded
 *   origin whose call site is that call — or be a named exemption. Every
 *   top-level function of the scope that calls a factory (fixpoint: or such a
 *   function) is a WRAPPER, and each CALL of it is a site of its own that must
 *   appear on a recorded stack — so a cache built lazily (on first call) is
 *   NAMED, even through a wrapper (createSecurityCache included) that another
 *   caller ran eagerly.
 *
 * Honest limits: a raw cache built lazily through a wrapper defined OUTSIDE
 * the scope, or through a class method, is in neither half; a wrapper CALL in
 * tail position (`return wrapper(…)`) loses its frame and reds as never-run
 * (fail-closed); module_state_tripwire owns module-level state.
 */
const REPO_ROOT = join(import.meta.dir, '..', '..');
const SELF = 'test/unit/security_cache_generation_native.test.ts';
const PLANTS = 'test/helpers/cache_census_plants.ts';
/** The census scope, as repo-relative path prefixes (a directory ends in `/`, a module is exact). */
const CENSUS_SCOPE = ['src/core/security/', 'src/core/tools/registry.ts'];
const SECURITY_CACHE_MODULE = 'src/core/security/security_cache.ts';
/** The raw factories and the two invalidation channels — what builds an invalidated cache. */
const RAW_FACTORIES: ReadonlySet<string> = new Set([
	'createDataCache',
	'createOntologyCache',
	'registerSectionDataListener',
	'registerOntologyCacheClearer',
]);
/** In-scope module → how many raw (non-SecurityCache) caches it may build, and why. */
const RAW_CACHE_EXEMPTIONS: Readonly<Record<string, { count: number; reason: string }>> = {
	'src/core/security/permissions.ts': {
		count: 1,
		reason:
			"tmNoteFactsCache — a PROMISE cache: the entry is stored before the load's first await, so a save-event clear mid-read evicts it (no refill after the clear); a read inside an open transaction is served and not stored (tmNoteFacts). Bounded by TM_NOTE_FACTS_MAX_ENTRIES (tm_note_facts_cache_bound_native).",
	},
};
/** `module:firstLine` of a factory or wrapper call that may legitimately not run at load, and why. Empty. */
const NOT_RUN_AT_LOAD_EXEMPTIONS: Readonly<Record<string, string>> = {};

interface SourceSite {
	module: string;
	firstLine: number;
	lastLine: number;
	kind: 'raw' | 'wrapper';
}

/** The scope, narrowed from the registered write-path lister (census_derivation_tripwire: a gate never chooses its own walk root). */
function scopeFiles(): string[] {
	return writePathSourceFiles().filter((file) =>
		CENSUS_SCOPE.some((prefix) => file.startsWith(prefix)),
	);
}

interface ModuleFacts {
	module: string;
	program: AstNode;
	/** local name → the module it is imported from (repo-relative, null if a package) + the imported name */
	imports: Map<string, { from: string | null; name: string }>;
	/** namespace local → its module */
	namespaces: Map<string, string | null>;
	/** top-level function (declaration or const = arrow/function) name → node */
	functions: Map<string, AstNode>;
	/** exported name → local name */
	exportsAs: Map<string, string>;
}

type CalleeTarget = { module: string | null; name: string; local: boolean };

function resolveSpecifier(module: string, specifier: string): string | null {
	return specifier.startsWith('.') ? normalizePosix(joinPosix(dirname(module), specifier)) : null;
}

function isFunctionNode(node: unknown): node is AstNode {
	const type = (node as AstNode | null)?.type;
	return type === 'ArrowFunctionExpression' || type === 'FunctionExpression';
}

function collectDeclaration(facts: ModuleFacts, declaration: AstNode, exported: boolean): void {
	const named = (name: string, node: AstNode) => {
		facts.functions.set(name, node);
		if (exported) facts.exportsAs.set(name, name);
	};
	if (declaration.type === 'FunctionDeclaration' && declaration.id)
		named(nameOf(declaration.id), declaration);
	if (declaration.type !== 'VariableDeclaration') return;
	for (const declarator of declaration.declarations as AstNode[]) {
		if (isFunctionNode(declarator.init)) named(nameOf(declarator.id), declarator.init);
	}
}

function collectImport(facts: ModuleFacts, statement: AstNode): void {
	const from = resolveSpecifier(facts.module, String((statement.source as AstNode).value));
	for (const specifier of statement.specifiers as AstNode[]) {
		const local = nameOf(specifier.local);
		if (specifier.type === 'ImportNamespaceSpecifier') facts.namespaces.set(local, from);
		else if (specifier.type === 'ImportSpecifier')
			facts.imports.set(local, { from, name: nameOf(specifier.imported) });
	}
}

function moduleFacts(module: string): ModuleFacts {
	const program = parse(readFileSync(join(REPO_ROOT, module), 'utf8'), {
		sourceType: 'module',
		plugins: ['typescript', 'decorators-legacy'],
	}).program as unknown as AstNode;
	const facts: ModuleFacts = {
		module,
		program,
		imports: new Map(),
		namespaces: new Map(),
		functions: new Map(),
		exportsAs: new Map(),
	};
	for (const statement of program.body as AstNode[]) {
		if (statement.type === 'ImportDeclaration') collectImport(facts, statement);
		else if (statement.type === 'ExportNamedDeclaration' && statement.declaration)
			collectDeclaration(facts, statement.declaration as AstNode, true);
		else if (statement.type === 'ExportNamedDeclaration' && !statement.source) {
			for (const specifier of statement.specifiers as AstNode[])
				facts.exportsAs.set(nameOf(specifier.exported), nameOf(specifier.local));
		} else collectDeclaration(facts, statement, false);
	}
	return facts;
}

function calleeTarget(facts: ModuleFacts, callee: AstNode): CalleeTarget | null {
	if (callee.type === 'Identifier') {
		const name = nameOf(callee);
		const imported = facts.imports.get(name);
		if (imported) return { module: imported.from, name: imported.name, local: false };
		return facts.functions.has(name) ? { module: facts.module, name, local: true } : null;
	}
	if (callee.type !== 'MemberExpression' || (callee.object as AstNode).type !== 'Identifier')
		return null;
	const namespace = nameOf(callee.object);
	if (!facts.namespaces.has(namespace)) return null;
	return {
		module: facts.namespaces.get(namespace) ?? null,
		name: nameOf(callee.property),
		local: false,
	};
}

/**
 * The factory call sites of a set of modules (source; comments excluded by the
 * parser). A RAW site calls a raw factory or channel (aliases and namespace
 * imports resolved). A WRAPPER is any top-level function of the set whose body
 * calls a raw factory or another wrapper (fixpoint, across the set's imports),
 * and a call of it is a WRAPPER site — so a lazy build through a wrapper that
 * also runs eagerly elsewhere is a site of its own, judged on its own.
 */
function factorySites(modules: readonly string[]): SourceSite[] {
	const all = new Map(modules.map((module) => [module, moduleFacts(module)]));
	const wrappers = new Set<string>();
	const wrapperKey = (target: CalleeTarget): string | null => {
		if (target.module === null) return null;
		const local = target.local
			? target.name
			: (all.get(target.module)?.exportsAs.get(target.name) ?? target.name);
		return `${target.module}:${local}`;
	};
	const kindOf = (facts: ModuleFacts, node: AstNode): SourceSite['kind'] | null => {
		const target = calleeTarget(facts, node.callee as AstNode);
		if (target === null) return null;
		if (!target.local && RAW_FACTORIES.has(target.name)) return 'raw';
		return wrappers.has(wrapperKey(target) ?? '') ? 'wrapper' : null;
	};
	const callsFactory = (facts: ModuleFacts, body: AstNode) => {
		let found = false;
		walkAst(body, [], (node) => {
			if (node.type === 'CallExpression' && kindOf(facts, node) !== null) found = true;
		});
		return found;
	};
	for (let grew = true; grew; ) {
		grew = false;
		for (const facts of all.values()) {
			for (const [name, node] of facts.functions) {
				const key = `${facts.module}:${name}`;
				if (wrappers.has(key) || !callsFactory(facts, node)) continue;
				wrappers.add(key);
				grew = true;
			}
		}
	}
	const sites: SourceSite[] = [];
	for (const facts of all.values()) {
		walkAst(facts.program, [], (node) => {
			if (node.type !== 'CallExpression') return;
			const kind = kindOf(facts, node);
			if (kind === null) return;
			const loc = node.loc as { start: { line: number }; end: { line: number } };
			sites.push({ module: facts.module, firstLine: loc.start.line, lastLine: loc.end.line, kind });
		});
	}
	return sites;
}

/** The RAW factory sites of one module. */
const rawFactorySites = (module: string) =>
	factorySites([module]).filter((site) => site.kind === 'raw');

const inSite = (frame: { module: string; line: number } | null, site: SourceSite) =>
	frame !== null &&
	frame.module === site.module &&
	frame.line >= site.firstLine &&
	frame.line <= site.lastLine;

/** A raw site ran when it is a registration's CALL SITE; a wrapper site when it is ANY frame of one. */
const ranAt = (origin: CacheOrigin, site: SourceSite) =>
	site.kind === 'raw'
		? inSite(origin.caller, site)
		: origin.frames.some((frame) => inSite(frame, site));

/** Source sites no recorded registration came from: they never ran. */
function sitesNeverRun(sites: readonly SourceSite[], origins: readonly CacheOrigin[]): string[] {
	return sites
		.filter((site) => !origins.some((origin) => ranAt(origin, site)))
		.map((site) => `${site.module}:${site.firstLine}`);
}

/** THE one factory site of the SecurityCache primitive (asserted single below). */
const securityCacheSite = () => rawFactorySites(SECURITY_CACHE_MODULE)[0] as SourceSite;

/**
 * The raw caches per building module: an origin whose stack reaches an in-scope
 * module and whose call site is NOT the SecurityCache primitive's factory call,
 * attributed to the OUTERMOST in-scope module on its stack (the one whose load
 * built it).
 */
function rawCachesByModule(
	origins: readonly CacheOrigin[],
	inScope: (module: string) => boolean,
): Record<string, number> {
	const primitive = securityCacheSite();
	const counts: Record<string, number> = {};
	for (const origin of origins) {
		if (ranAt(origin, primitive)) continue;
		const builder = origin.modules.filter(inScope).at(-1);
		if (builder === undefined) continue;
		counts[builder] = (counts[builder] ?? 0) + 1;
	}
	return counts;
}

function offenders(counts: Record<string, number>): string[] {
	return Object.entries(counts)
		.filter(([module, count]) => count !== (RAW_CACHE_EXEMPTIONS[module]?.count ?? 0))
		.map(([module, count]) => `${module}: ${count} raw cache(s)`);
}

async function loadScope(): Promise<string[]> {
	const files = scopeFiles();
	expect(files.length).toBeGreaterThan(20); // FLOOR: the scope was walked
	for (const file of files) await import(join(REPO_ROOT, file));
	return files;
}

describe('the security-cache census (runtime origins + source sites)', () => {
	test('runtime: every raw cache built in scope is a named exemption, exactly', async () => {
		const files = await loadScope();
		const counts = rawCachesByModule(listCacheOrigins(), (module) => files.includes(module));
		expect(offenders(counts)).toEqual([]);
		// no stale exemption: each exempted module still builds its raw cache(s)
		expect(
			Object.keys(RAW_CACHE_EXEMPTIONS).filter((module) => counts[module] === undefined),
		).toEqual([]);
	});

	test('the SecurityCache primitive: ONE factory site, its origins EQUAL the registry (≥7)', async () => {
		await loadScope();
		expect(rawFactorySites(SECURITY_CACHE_MODULE)).toHaveLength(1);
		const primitive = securityCacheSite();
		const built = listCacheOrigins().filter((origin) => ranAt(origin, primitive)).length;
		expect(built).toBe(listSecurityCaches().length);
		expect(built).toBeGreaterThanOrEqual(7);
	});

	test('source: every raw factory AND in-scope wrapper call RAN at load, or is a named exemption', async () => {
		const files = await loadScope();
		const sites = factorySites(files);
		// FLOOR: the primitive's raw site, the exempted permissions.ts cache, ≥7 SecurityCache calls
		expect(sites.filter((site) => site.kind === 'raw').length).toBeGreaterThanOrEqual(2);
		expect(sites.filter((site) => site.kind === 'wrapper').length).toBeGreaterThanOrEqual(7);
		const neverRun = sitesNeverRun(sites, listCacheOrigins());
		expect(neverRun.filter((site) => NOT_RUN_AT_LOAD_EXEMPTIONS[site] === undefined)).toEqual([]);
		expect(
			Object.keys(NOT_RUN_AT_LOAD_EXEMPTIONS).filter((site) => !neverRun.includes(site)),
		).toEqual([]);
	});

	test('the registry is not full (a full one may be incomplete)', async () => {
		await loadScope();
		expect(listCacheOrigins().length).toBeLessThan(MAX_CACHE_ORIGINS / 2);
	});
});

describe('census controls (planted, then removed)', () => {
	test('a LAZY raw cache (aliased factory, built on first call) is NAMED by the source half', async () => {
		await import(join(REPO_ROOT, PLANTS));
		const lazySite = rawFactorySites(PLANTS).find((site) =>
			readFileSync(join(REPO_ROOT, PLANTS), 'utf8')
				.split('\n')
				[site.firstLine - 1]?.includes('buildEvictingMap'),
		) as SourceSite;
		expect(lazySite).toBeDefined();
		// the runtime half alone is blind to it…
		expect(listCacheOrigins().some((origin) => ranAt(origin, lazySite))).toBe(false);
		// …the source half names it
		expect(sitesNeverRun([lazySite], listCacheOrigins())).toEqual([
			`${PLANTS}:${lazySite.firstLine}`,
		]);
	});

	test('an ALIASED channel registration and a WRAPPER in another module are attributed to their caller; disposed, both are gone', async () => {
		const before = listCacheOrigins().length;
		let calls = 0;
		const direct = () => {
			calls++;
		};
		const wrapped = () => {
			calls++;
		};
		plantListener(direct); // `registerSectionDataListener as plantListener`
		const dispose = plantWrappedListener(wrapped); // the wrapper → the channel
		try {
			const planted = listCacheOrigins().slice(before);
			expect(planted).toHaveLength(2);
			const counts = rawCachesByModule(planted, (module) => module === SELF);
			expect(counts).toEqual({ [SELF]: 2 });
			expect(offenders(counts)).toEqual([`${SELF}: 2 raw cache(s)`]);
			// the wrapper's own module is on the stack, and it is the CALL SITE…
			expect(planted[1]?.caller?.module).toBe(PLANTS);
			// …the source half finds that call site RAN
			const wrapperSite = rawFactorySites(PLANTS).filter((site) =>
				ranAt(planted[1] as CacheOrigin, site),
			);
			expect(wrapperSite).toHaveLength(1);
		} finally {
			unplantListener(direct);
			dispose();
		}
		// nothing left behind: no origin, no listener
		expect(listCacheOrigins().length).toBe(before);
		await fireSaveEvent('test3');
		expect(calls).toBe(0);
	});

	test('ONE in-scope wrapper called eagerly AND lazily: the lazy CALL SITE is named', async () => {
		const before = listCacheOrigins().length;
		const dispose = plantEager(() => {});
		try {
			const lines = readFileSync(join(REPO_ROOT, PLANTS), 'utf8').split('\n');
			const lineOf = (needle: string, after = 0) =>
				lines.findIndex((line, index) => index >= after && line.includes(needle)) + 1;
			const lazyCall = lineOf(
				'plantWrappedListener(listener)',
				lineOf('export function plantLazy'),
			);
			const lazyFactory = lineOf('buildEvictingMap<');
			const sites = factorySites([PLANTS]);
			// the wrapper's own raw site RAN (through plantEager)…
			const raw = sites.filter((site) => site.kind === 'raw');
			expect(sitesNeverRun(raw, listCacheOrigins())).toEqual([`${PLANTS}:${lazyFactory}`]);
			// …yet the lazy caller's wrapper site did not, and is named
			expect(sitesNeverRun(sites, listCacheOrigins())).toEqual([
				`${PLANTS}:${lazyFactory}`,
				`${PLANTS}:${lazyCall}`,
			]);
		} finally {
			dispose();
		}
		expect(listCacheOrigins().length).toBe(before);
	});

	test('frames are repo-relative: an ancestor directory named src/ is never the module', () => {
		const root = '/home/dev/src/master_dedalo';
		const stack = [
			'Error: cache origin',
			`    at createDataCache (${root}/src/core/ontology/cache_factory.ts:80:2)`,
			`    at module code (${root}/src/core/security/session_gate.ts:12:7)`,
			'    at other (/home/dev/src/elsewhere/src/core/x.ts:3:1)',
		].join('\n');
		expect(stackFrames(stack, root)).toEqual([
			{ module: 'src/core/ontology/cache_factory.ts', line: 80 },
			{ module: 'src/core/security/session_gate.ts', line: 12 },
		]);
		expect(stackSourceModules(stack, root)).toEqual([
			'src/core/ontology/cache_factory.ts',
			'src/core/security/session_gate.ts',
		]);
	});

	test('the registry is BOUNDED: past MAX_CACHE_ORIGINS nothing more is recorded', () => {
		const keys: object[] = [];
		try {
			const room = MAX_CACHE_ORIGINS - listCacheOrigins().length;
			for (let i = 0; i <= room; i++) {
				const key = {};
				keys.push(key);
				recordCacheOrigin('section_data', key);
			}
			expect(listCacheOrigins().length).toBe(MAX_CACHE_ORIGINS);
		} finally {
			for (const key of keys) forgetCacheOrigin(key);
		}
		expect(listCacheOrigins().length).toBeLessThan(MAX_CACHE_ORIGINS);
	});
});

describe('the TTL backstop', () => {
	test('an entry expires after PERMISSIONS_CACHE_TTL_SECONDS', async () => {
		seedProcessEnv({ PERMISSIONS_CACHE_TTL_SECONDS: '1' });
		const cache = caches()[0] as SecurityCache<unknown, unknown>;
		const key = scratchKeyOf(cache);
		await cache.read(key, async () => 'fresh');
		expect(cache.peek(key)).toBe('fresh');
		await Bun.sleep(1_050);
		expect(cache.peek(key)).toBe(undefined);
	});
});
