/**
 * Standing concurrency-interleave test — the persistent-runtime discipline
 * invariant (spec §4 request isolation): concurrent requests with DIFFERENT
 * users/principals AND DIFFERENT languages must never observe each other's
 * request-scoped state. Any module-level state leak (a cached principal, a
 * shared mutable "current user"/lang) makes this fail nondeterministically —
 * run it on every merge.
 *
 * Three layers:
 *  1. MECHANISM (deterministic, no DB): the request-context + language ALS
 *     scopes that dispatchRqo opens keep the principal and langs isolated across
 *     concurrent, interleaved async trees. This is the direct proof of the §4
 *     invariant for the seeded principal.
 *  2. DISPATCH INTEGRATION (deterministic, Postgres-free): two concurrent
 *     authenticated requests through the REAL dispatchRqo path (gates → seed →
 *     scope open → handler) mutate only their own session — no cross-request
 *     bleed at the actual chokepoint.
 *  3. RESOLVER lang read (DB-backed): interleaved lg-spa/lg-eng section reads
 *     each carry their own request's language and values.
 *  4. GRID-COLUMNS cache (DB-backed, S1-12): the descriptor-grid column cache
 *     is keyed by the application lang and hub-cleared — a Spanish-first
 *     process must serve English labels to a later lg-eng request.
 *  5. TOOLS REGISTRY cache (DB-backed, S1-13): getElementTools resolves labels
 *     per call from lang-independent cached rows — an lg-eng request after an
 *     lg-spa build must receive English labels, never cache-owned objects.
 */
// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rule). Install tipos
// were replaced by their twins from src/core/test_data/test_tld_tipo_map.json; the
// seed-shipped ones (rsc/dd/hierarchy/ontology/lg) have no twin and stay, because they
// ship with every installation.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ApiRequestContext, dispatchRqo } from '../../src/core/api/dispatch.ts';
import { resolveGridColumns } from '../../src/core/components/component_info/widgets/grid.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { insertMatrixRecordWithExplicitId } from '../../src/core/db/matrix_write.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import {
	currentApplicationLang,
	currentDataLang,
	runWithRequestLangs,
} from '../../src/core/resolve/request_lang.ts';
import {
	buildStructureContext,
	clearStructureContextCache,
	type StructureContextCore,
	type StructureContextEntry,
} from '../../src/core/resolve/structure_context.ts';
import { readSectionRows } from '../../src/core/section/read.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { TEST_CORPUS_TABLE } from '../../src/core/test_data/test_corpus/ensure.ts';
import { invalidateAllToolCaches } from '../../src/core/tools/cache.ts';

/** Repo root, for the ISO-02 key-shape pin at the end of this file. */
const REPO_ROOT_ISO = join(import.meta.dir, '..', '..');

import {
	currentPrincipal,
	runWithRequestContext,
} from '../../src/core/security/request_context.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { getElementTools } from '../../src/core/tools/registry.ts';
import { profileIdentities } from '../helpers/profile_identities.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

/** Seed-shipped tipo, spelled so the census sees a reference, not a binding. */
const seed = <T extends string, N extends number>(tld: T, id: N): `${T}${N}` => `${tld}${id}`;

// Generic-TLD migration 2026-08-20 (AGENTS.md hard rule). The `rsc`/`oh` tipos this
// gate names are SEED-SHIPPED ontology — they exist on every installation, so they are
// generic already and stay. They are spelled through `seed()` so the census can tell an
// install BINDING from a seed reference, and so the intent is explicit at each site.

registerSessionCleanup();

// --- Layer 1: mechanism (the seeded principal + langs never bleed) ----------

const ADMIN: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const USER: Principal = { userId: 42, isGlobalAdmin: false, isDeveloper: false };

/**
 * Run inside the same nested scopes dispatchRqo opens, then repeatedly yield to
 * the event loop and assert the accessors STILL return this branch's values —
 * so a concurrent branch with a different principal/lang cannot corrupt them.
 */
async function isolatedProbe(
	principal: Principal,
	langs: { applicationLang: string; dataLang: string },
	rounds: number,
): Promise<number | undefined> {
	return runWithRequestContext(
		{ principal, session: null, requestId: `r-${principal.userId}`, clientIp: 'x' },
		() =>
			runWithRequestLangs(langs, async () => {
				for (let round = 0; round < rounds; round++) {
					await Promise.resolve();
					await new Promise((resolve) => setTimeout(resolve, 0)); // yield: force interleave
					expect(currentPrincipal()?.userId).toBe(principal.userId);
					expect(currentPrincipal()?.isGlobalAdmin).toBe(principal.isGlobalAdmin);
					expect(currentApplicationLang()).toBe(langs.applicationLang);
					expect(currentDataLang()).toBe(langs.dataLang);
				}
				return currentPrincipal()?.userId;
			}),
	);
}

describe('request isolation — mechanism (principal + langs)', () => {
	test('concurrent interleaved requests with different principals + langs never bleed', async () => {
		const [adminResult, userResult] = await Promise.all([
			isolatedProbe(ADMIN, { applicationLang: 'lg-spa', dataLang: 'lg-spa' }, 40),
			isolatedProbe(USER, { applicationLang: 'lg-eng', dataLang: 'lg-cat' }, 40),
		]);
		expect(adminResult).toBe(-1);
		expect(userResult).toBe(42);
	}, 30000);

	test('accessors fall back to install defaults outside any request scope', () => {
		expect(currentPrincipal()).toBeUndefined();
		expect(typeof currentApplicationLang()).toBe('string');
	});
});

// --- Layer 2: dispatch integration (the real chokepoint isolates per session) --

function changeLangRqo(applicationLang: string): Rqo {
	return {
		action: 'change_lang',
		dd_api: 'dd_utils_api',
		options: { dedalo_application_lang: applicationLang },
	} as unknown as Rqo;
}

function contextForToken(token: string): ApiRequestContext {
	const session = getSession(token);
	return {
		requestId: token.slice(0, 6),
		clientIp: 'local',
		session,
		sessionToken: token,
		csrfCandidate: session?.csrfToken ?? null,
	};
}

describe('request isolation — dispatch integration', () => {
	test('two concurrent change_lang requests through dispatchRqo mutate only their own session', async () => {
		// Two distinct authenticated sessions (root resolves the principal in
		// memory — Postgres-free). Each drives change_lang to a DIFFERENT interface
		// language through the full gate → seed → scope path, concurrently.
		const tokenA = createSession(-1, 'rootA', true);
		const tokenB = createSession(-1, 'rootB', true);
		await Promise.all([
			dispatchRqo(changeLangRqo('lg-eng'), contextForToken(tokenA)),
			dispatchRqo(changeLangRqo('lg-cat'), contextForToken(tokenB)),
		]);
		// No cross-request bleed: each session persisted only its own choice.
		expect(getSession(tokenA)?.applicationLang).toBe('lg-eng');
		expect(getSession(tokenB)?.applicationLang).toBe('lg-cat');
	});
});

// --- Layer 3: resolver-level lang read (DB-backed) --------------------------

/** The generic mint section, its translatable name (component_input_text), and this gate's records. */
const LANG_SECTION = 'testmint1';
const LANG_COMPONENT = 'testmint1002';
const LANG_RECORDS = [990201, 990202, 990203] as const;
const valueIn = (lang: string, id: number) => `${lang} name of ${id}`;

/** A list read of the three records; `lang` null = the RQO names none (the request scope decides). */
function buildReadRqo(lang: string | null): Rqo {
	const spoken = lang === null ? {} : { lang };
	return {
		action: 'read',
		source: {
			model: 'section',
			tipo: LANG_SECTION,
			section_tipo: LANG_SECTION,
			mode: 'list',
			action: 'search',
			...spoken,
		},
		sqo: {
			section_tipo: [LANG_SECTION],
			filter_by_locators: LANG_RECORDS.map((section_id) => ({
				section_tipo: LANG_SECTION,
				section_id,
			})),
			limit: 3,
			offset: 0,
		},
		show: {
			ddo_map: [
				{ tipo: LANG_COMPONENT, section_tipo: 'self', parent: 'self', mode: 'list', ...spoken },
			],
		},
	} as unknown as Rqo;
}

describe('request isolation — resolver lang read', () => {
	/** Only this gate's own records: the section belongs to other gates too. */
	const sweepLangRecords = async () => {
		for (const id of LANG_RECORDS) await cleanScratchRecord(LANG_SECTION, id, TEST_CORPUS_TABLE);
	};

	// The gate BUILDS its records, one value per language (RDA-1627): the suite database holds
	// no corpus, and a loop over the rows of an empty section asserted nothing.
	beforeAll(async () => {
		await sweepLangRecords();
		for (const id of LANG_RECORDS) {
			await insertMatrixRecordWithExplicitId(TEST_CORPUS_TABLE, LANG_SECTION, id, {
				data: { section_id: id, section_tipo: LANG_SECTION },
				string: {
					[LANG_COMPONENT]: ['lg-spa', 'lg-eng'].map((lang, index) => ({
						id: index + 1,
						lang,
						value: valueIn(lang, id),
					})),
				},
			});
		}
	});
	afterAll(async () => {
		await sweepLangRecords();
	});

	/** Every name the read emitted: record → [item lang, its values]. */
	const namesOf = async (scope: string, rqoLang: string | null) => {
		const items = await runWithRequestLangs({ applicationLang: scope, dataLang: scope }, () =>
			readSectionRows(buildReadRqo(rqoLang)),
		);
		return (items as unknown as Record<string, unknown>[])
			.filter((item) => item.tipo === LANG_COMPONENT)
			.map((item) => [
				Number(item.section_id),
				item.lang,
				(item.entries as { value: string }[]).map((entry) => entry.value),
			])
			.sort((a, b) => Number(a[0]) - Number(b[0]));
	};
	const expected = (lang: string) => LANG_RECORDS.map((id) => [id, lang, [valueIn(lang, id)]]);

	// `explicit`: the RQO names the language; else only the request scope does, which is what a
	// module-level language capture in the resolver would get wrong.
	for (const explicit of [true, false]) {
		test(`10 interleaved rounds of lg-spa vs lg-eng reads never cross-contaminate (${explicit ? 'the language in the RQO' : 'the language of the request scope'})`, async () => {
			const rounds = Array.from({ length: 10 }, async () => {
				const [spanish, english] = await Promise.all(
					['lg-spa', 'lg-eng'].map((lang) => namesOf(lang, explicit ? lang : null)),
				);
				expect(spanish).toEqual(expected('lg-spa'));
				expect(english).toEqual(expected('lg-eng'));
			});
			await Promise.all(rounds);
		}, 30000);
	}
});

// --- Layer 4: grid-columns cache — application-lang keyed + hub-cleared (S1-12) --

/**
 * rsc860 is the descriptors-grid component the test6883 widget targets: its
 * request_config carries show.get_ddo_map {model:'section_map'}, so its
 * dynamic columns resolve section_map term labels in the APPLICATION lang.
 * Ontology-only — no oral-history record data is needed to resolve columns.
 */
const GRID_COMPONENT = seed('rsc', 860);
const GRID_OWNER_SECTION = 'test6813';

function gridLabels(lang: string): Promise<string[]> {
	return runWithRequestLangs({ applicationLang: lang, dataLang: lang }, async () =>
		(await resolveGridColumns(GRID_COMPONENT, GRID_OWNER_SECTION)).map((column) => column.label),
	);
}

describe('request isolation — grid-columns cache (S1-12)', () => {
	test('lg-eng after an lg-spa build receives English labels (no first-lang poisoning)', async () => {
		// Spanish FIRST so its build populates the cache before English asks.
		const spanish = await gridLabels('lg-spa');
		const english = await gridLabels('lg-eng');
		expect(spanish).toContain('Término');
		expect(english).toContain('Term');
		expect(english).not.toContain('Término');

		// Interleaved rounds: concurrent requests stay isolated too.
		await Promise.all([
			(async () => expect(await gridLabels('lg-spa')).toEqual(spanish))(),
			(async () => expect(await gridLabels('lg-eng')).toEqual(english))(),
		]);
	}, 30000);

	test('the cache is registered with the ontology invalidation hub', async () => {
		const before = await runWithRequestLangs(
			{ applicationLang: 'lg-spa', dataLang: 'lg-spa' },
			() => resolveGridColumns(GRID_COMPONENT, GRID_OWNER_SECTION),
		);
		const cachedAgain = await runWithRequestLangs(
			{ applicationLang: 'lg-spa', dataLang: 'lg-spa' },
			() => resolveGridColumns(GRID_COMPONENT, GRID_OWNER_SECTION),
		);
		expect(cachedAgain).toBe(before); // cache hit: same array identity

		await clearOntologyDerivedCaches();
		const after = await runWithRequestLangs({ applicationLang: 'lg-spa', dataLang: 'lg-spa' }, () =>
			resolveGridColumns(GRID_COMPONENT, GRID_OWNER_SECTION),
		);
		expect(after).not.toBe(before); // hub fire dropped the entry → rebuilt
		expect(after).toEqual(before);
	}, 30000);
});

// --- Layer 5: tools registry — labels resolve per call, per request (S1-13) --

describe('request isolation — tools registry cache (S1-13)', () => {
	// A translatable text component: matches tool_time_machine via all_components
	// through the PRODUCTION entry (structure_context stamps entry.tools with this).
	const target = {
		model: 'component_input_text',
		tipo: 'test6836',
		sectionTipo: 'test3',
		mode: 'edit',
		isComponent: true,
		translatable: true,
		toolConfigKeys: [],
	};

	function toolLabel(tools: { name: string; label: string }[], name: string): string | undefined {
		return tools.find((tool) => tool.name === name)?.label;
	}

	test('lg-eng after an lg-spa cache build receives English labels', async () => {
		invalidateAllToolCaches(); // the lg-spa request below performs the build
		const spanish = await runWithRequestLangs(
			{ applicationLang: 'lg-spa', dataLang: 'lg-spa' },
			() => getElementTools(target),
		);
		expect(toolLabel(spanish.tools, 'tool_time_machine')).toBe('Máquina del tiempo');

		const english = await runWithRequestLangs(
			{ applicationLang: 'lg-eng', dataLang: 'lg-eng' },
			() => getElementTools(target),
		);
		expect(toolLabel(english.tools, 'tool_time_machine')).toBe('Time machine');
	}, 30000);

	test('callers receive fresh objects, never the cache-owned entries', async () => {
		const [first, second] = await Promise.all([
			runWithRequestLangs({ applicationLang: 'lg-spa', dataLang: 'lg-spa' }, () =>
				getElementTools(target),
			),
			runWithRequestLangs({ applicationLang: 'lg-spa', dataLang: 'lg-spa' }, () =>
				getElementTools(target),
			),
		]);
		expect(first.tools.length).toBeGreaterThan(0);
		expect(first.tools.map((tool) => tool.name)).toEqual(second.tools.map((tool) => tool.name));
		for (const [index, tool] of first.tools.entries()) {
			expect(tool).not.toBe(second.tools[index] as object); // per-call copies
			expect(tool).toEqual(second.tools[index] as typeof tool); // same content
		}
	}, 30000);
});

// --- Layer 6: the structure-context CORE cache (ISO-02, P2-35) --------------

/**
 * THE REGRESSION THE 2026-07 REMEDIATION PRESCRIBED AND NOBODY WROTE.
 *
 * ISO-02 was accepted as "open (test-only; low risk)" with an exact
 * prescription: "two different-level principals reading the same tipo get
 * different `entry.tools` while cached core stays empty". No file in the tree
 * implemented it. A remediation accepted on the strength of a test that does
 * not exist is the failure mode this whole audit is about.
 *
 * AND THE RULE CHANGED UNDERNEATH IT — which is precisely what the prescribed
 * regression existed to detect. `structure_context.ts` now states the opposite
 * of the prescription's premise: "THE GATE IS **MODE**, NEVER PERMISSIONS ... a
 * `permissions >= 3` gate here would mean SUPERUSER-ONLY ... and would silently
 * empty every toolbar for every real user". Authorization is the per-user
 * `user_tools` membership that getElementTools applies itself, not the
 * element's level.
 *
 * So the regression is written against the invariant the module ACTUALLY holds,
 * stated in its own header: `coreCache` is keyed
 * `applicationLang_tipo_sectionTipo_mode` with NO user dimension, therefore
 * every field on the cached core must be user-INDEPENDENT. `tools` and
 * `buttons` are empty there and stamped per call.
 *
 * Two real identities, each inside its own request scope (RDA-1624): the core built
 * COLD by each is the same (one cached object compared with itself proves nothing),
 * and over a WARM core each still gets their own level and tools.
 */
describe('request isolation — structure-context core cache (ISO-02)', () => {
	const TIPO = 'test6836';
	const SECTION_TIPO = 'test2';
	const IDENTITIES = profileIdentities('concurrency_interleave ISO-02', {
		reader: { userId: 945721, project: 945723, grants: [[SECTION_TIPO, TIPO, 1]] },
	});
	let reader: Principal;
	beforeAll(async () => {
		({ reader } = await IDENTITIES.install());
	}, 30000);
	afterAll(() => IDENTITIES.sweep());

	/** The context `principal`'s own request builds, at the level the request resolved. */
	const contextOf = async (principal: Principal, permissions: number) => {
		const entry = await runWithRequestContext(
			{ principal, session: null, requestId: 'iso-02', clientIp: '127.0.0.1' },
			() =>
				runWithRequestLangs({ applicationLang: 'lg-eng', dataLang: 'lg-eng' }, () =>
					buildStructureContext({
						configFrom: { source: 'own', reason: 'unit-test' },
						tipo: TIPO,
						sectionTipo: SECTION_TIPO,
						mode: 'edit',
						lang: 'lg-eng',
						permissions,
					}),
				),
		);
		if (entry === null) throw new Error('the fixture element did not resolve');
		return entry;
	};
	const toolNames = (entry: StructureContextEntry) =>
		(entry.tools as { name?: string }[]).map((tool) => tool.name);

	test('the core one user builds is the core another would build (each built cold)', async () => {
		clearStructureContextCache();
		const readerBuilt = await contextOf(reader, 1);
		clearStructureContextCache(); // else the second call only re-reads the first one's core
		const adminBuilt = await contextOf(ADMIN, 2);
		// Every field of StructureContextCore but `tools` / `buttons`, which are stamped per
		// call. One that differs can no longer be cached under a key with no user dimension:
		// make it a per-call stamp, or add the user to the key.
		const core = ({
			label,
			tipo,
			section_tipo,
			model,
			legacy_model,
			parent_grouper,
			mode,
			translatable,
			properties,
			css,
			sortable,
			render_class,
			delete_policy,
			declared_order,
			add_label,
		}: StructureContextEntry): Omit<StructureContextCore, 'tools' | 'buttons'> => ({
			label,
			tipo,
			section_tipo,
			model,
			legacy_model,
			parent_grouper,
			mode,
			translatable,
			properties,
			css,
			sortable,
			render_class,
			delete_policy,
			declared_order,
			add_label,
		});
		expect(core(adminBuilt).label).not.toBeNull();
		expect(core(adminBuilt)).toEqual(core(readerBuilt));
	}, 30000);

	test('a warm core serves each user their own level and tools', async () => {
		clearStructureContextCache();
		const readerFirst = await contextOf(reader, 1);
		const adminWarm = await contextOf(ADMIN, 2);
		const readerWarm = await contextOf(reader, 1);
		expect([readerFirst.permissions, adminWarm.permissions, readerWarm.permissions]).toEqual([
			1, 2, 1,
		]);
		expect(toolNames(readerWarm)).toEqual(toolNames(readerFirst));
		expect(toolNames(adminWarm).length).toBeGreaterThan(toolNames(readerWarm).length);
	}, 30000);

	test('the cache key still carries lang, tipo, section and mode — and no user', async () => {
		// Anti-vacuity for the test above: it only means something while the key is
		// user-free. If someone adds a user dimension, the equality assertion above
		// becomes trivially true and stops guarding anything — so the key's shape is
		// pinned here, and a change to it must be a deliberate edit in both places.
		const source = readFileSync(
			join(REPO_ROOT_ISO, 'src/core/resolve/structure_context.ts'),
			'utf8',
		);
		expect(source).toContain(
			'const cacheKey = `${currentApplicationLang()}_${tipo}_${sectionTipo}_${mode}`;',
		);
		// ...and the invariant is still written down where the next reader meets it.
		expect(source).toContain('this key MUST gain a user dimension');
	});
});
