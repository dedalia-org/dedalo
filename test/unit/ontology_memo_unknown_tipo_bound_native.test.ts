/**
 * THE UNKNOWN-TIPO RULE at the HUB'S memo door (cache_invalidation.ts
 * memoizeAtGeneration / memoizeOntologyRead, MemoSubject — the sibling of
 * resolver_unknown_tipo_bound_native, which covers the resolver's own caches).
 * About 30 modules memoize through this door, keyed by a tipo a request names
 * (section map, buttons, labels, external laws, aliases, virtual sections …):
 * each answer about an UNKNOWN tipo used to take a place — and, at the door's
 * 10k cap, push a REAL entry out.
 *
 *   A  N = UNKNOWN_TIPO_MEMO_CAP unknown tipos through the door's entry points,
 *      then 4N more: the entries held by EVERY factory ontology cache
 *      (ontologyCacheEntryCount) are the same after 4N as after N and as the
 *      known warm-up left them — the resolver's bounded unknown-tipo memo
 *      apart, which churns within its cap.            (red before: grew per tipo)
 *   B  the known entry is KEPT past the door's cap: MAX_MEMOIZED_ENTRIES + a tenth
 *      unknown tipos through ONE entry point (getSectionMap), then the known
 *      section's map is still a hit.        (red before: the cap evicted it)
 *   C  the door itself: an answer about a KNOWN tipo is memoized; about an unknown
 *      one (alone, or one of a pair) never; a subject naming no tipo always.
 *   E  N vs 4N INVENTED modes on the known section (the mode is the client's
 *      text): the structure-core cache holds what the real modes left, the real
 *      cores are kept, and each entry still carries the caller's own mode.
 *                                    (red before: one cached core per mode text)
 *   F  N vs 4N INVENTED language texts on the known tipo (the lang is the client's
 *      text: an RQO lang, a tool argument) through the three label resolvers: the
 *      factory caches hold what the first left, and each language still gets its own
 *      label (RCZ-070).          (red before: one cached label per language text)
 *   D  census over every door call (src + tools, code only): each names its
 *      subject, and a `null` subject goes only with a CONSTANT (string literal)
 *      key — a request-keyed memo can never opt out of the rule. The flood (A)
 *      measures 18 entry points; D covers the rest by construction.
 *
 * Read-only (dd_ontology SELECTs); the known section is the suite's own `test3`.
 * Mutants: the door memoizes whatever its subject → A + C red; the resolver never
 * registers its node probe (the door memoizes nothing about a tipo) → C red;
 * the structural core keyed by the raw mode text → E red; a label memo keyed by
 * `lang tipo` → F red.
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import {
	getEffectivePropertiesByTipo,
	resolveAliasTargetTipo,
} from '../../src/core/ontology/alias.ts';
import {
	currentOntologyGeneration,
	MAX_MEMOIZED_ENTRIES,
	memoizeAtGeneration,
	ontologyCacheEntryCount,
} from '../../src/core/ontology/cache_invalidation.ts';
import { getOntologyTermLabel, labelByTipo, termByTipo } from '../../src/core/ontology/labels.ts';
import {
	clearOntologyCaches,
	resolverCacheSizes,
	UNKNOWN_TIPO_MEMO_CAP,
} from '../../src/core/ontology/resolver.ts';
import { getSectionIdComponentTipo } from '../../src/core/ontology/section_id_component.ts';
import { getSectionMap } from '../../src/core/ontology/section_map.ts';
import { getVirtualSectionsOf } from '../../src/core/ontology/virtual_sections.ts';
import { getChildrenTipo, getParentTipo } from '../../src/core/relations/children.ts';
import { findSectionListChild } from '../../src/core/relations/request_config/build.ts';
import { isThesaurusTarget } from '../../src/core/resolve/dd_info.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import {
	buildStructureContext,
	structureContextCacheSize,
} from '../../src/core/resolve/structure_context.ts';
import { sectionButtonRows, sectionRelationListTipo } from '../../src/core/section/buttons.ts';
import { getDataframeChildTipos } from '../../src/core/section/list_definitions/section_list.ts';
import { getExternalLaw } from '../../src/core/section/record/external_laws/classify.ts';
import { getSectionDefaultsSpec } from '../../src/core/section/record/record_defaults.ts';
import { sectionRelationListTipos } from '../../src/core/section/related_list.ts';
import { stripComments } from '../helpers/strip_comments.ts';

const KNOWN = 'test3';
/** A core node whose term differs by language (leg F's answer control). */
const LABELLED = 'dd128';

async function ontologyTermOf(tipo: string): Promise<Record<string, string> | null> {
	const rows = (await sql.unsafe('SELECT term FROM dd_ontology WHERE tipo = $1', [tipo])) as {
		term: Record<string, string> | null;
	}[];
	return rows[0]?.term ?? null;
}
const ROOT = `${import.meta.dir}/../..`;

/** The two memo doors (hub + the resolver's own), and where each takes its subject. */
const DOORS = [
	{ name: 'memoizeAtGeneration', subjectAt: 4 },
	{ name: 'memoizeOntologyRead', subjectAt: 2 },
] as const;

/** The depth-0 arguments of the call whose `(` ends just before `from`. */
function callArguments(code: string, from: number): string[] {
	const args: string[] = [];
	let depth = 0;
	let current = '';
	for (let at = from; at < code.length; at++) {
		const char = code[at] as string;
		if (depth === 0 && (char === ',' || char === ')')) {
			if (current.trim() !== '') args.push(current.trim());
			if (char === ')') break;
			current = '';
			continue;
		}
		if ('([{'.includes(char)) depth++;
		if (')]}'.includes(char)) depth--;
		current += char;
	}
	return args;
}
const N = UNKNOWN_TIPO_MEMO_CAP;
/** The modes the structural core tells apart (structureCoreModeOf). */
const REAL_MODES = ['edit', 'list', 'list_thesaurus', 'search'] as const;
const BATCH = 32;

/** i → a letter string (0 → a, 25 → z, 26 → ba …): a tipo stem no install uses. */
function letters(i: number): string {
	let out = '';
	let n = i;
	do {
		out = String.fromCharCode(97 + (n % 26)) + out;
		n = Math.floor(n / 26);
	} while (n > 0);
	return out;
}

function unknownTipos(from: number, count: number): string[] {
	const out: string[] = [];
	for (let i = from; i < from + count; i++) out.push(`zzomu${letters(i)}${i + 1}`);
	return out;
}

/** The hub door's entry points a request reaches with an arbitrary tipo; a refusal is an answer too. */
const ENTRY_POINTS: ((tipo: string) => Promise<unknown>)[] = [
	getSectionMap,
	sectionButtonRows,
	sectionRelationListTipo,
	sectionRelationListTipos,
	getExternalLaw,
	getSectionDefaultsSpec,
	getDataframeChildTipos,
	(tipo) => findSectionListChild(tipo),
	getVirtualSectionsOf,
	(tipo) => labelByTipo(tipo, 'lg-eng'),
	(tipo) => termByTipo(tipo, 'lg-eng'),
	getOntologyTermLabel,
	getSectionIdComponentTipo,
	resolveAliasTargetTipo,
	getEffectivePropertiesByTipo,
	getChildrenTipo,
	getParentTipo,
	isThesaurusTarget,
];

async function touch(tipo: string): Promise<void> {
	for (const entry of ENTRY_POINTS) await entry(tipo).catch(() => null);
}

async function flood(
	tipos: readonly string[],
	entries: readonly ((tipo: string) => Promise<unknown>)[] = ENTRY_POINTS,
): Promise<void> {
	const one = async (tipo: string) => {
		for (const entry of entries) await entry(tipo).catch(() => null);
	};
	for (let at = 0; at < tipos.length; at += BATCH) {
		await Promise.all(tipos.slice(at, at + BATCH).map(one));
	}
}

/** Every factory cache's entries, the resolver's churning unknown-tipo memo apart. */
function heldEntries(): number {
	return ontologyCacheEntryCount() - (resolverCacheSizes().unknownTipo ?? 0);
}

/** The hub door's own memos: every factory cache minus the resolver's. */
function doorEntries(): number {
	const resolver = Object.values(resolverCacheSizes()).reduce((a, b) => a + b, 0);
	return ontologyCacheEntryCount() - resolver;
}

let warm: number;

beforeAll(async () => {
	clearOntologyCaches();
	await touch(KNOWN);
	warm = heldEntries();
	// anti-vacuity: the probe sees memos beyond the resolver's at all (that the DOOR
	// memoizes a known answer is leg C's)
	expect(doorEntries()).toBeGreaterThan(0);
}, 60_000);

describe('the hub memo door: an unknown tipo never takes (or frees) a place', () => {
	test('A: N vs 4N unknown tipos → every factory cache holds what the known warm-up left', async () => {
		await flood(unknownTipos(0, N));
		const afterN = heldEntries();
		await flood(unknownTipos(N, 4 * N));
		const after4N = heldEntries();
		expect(after4N).toBe(afterN);
		expect(after4N).toBe(warm);
		expect(resolverCacheSizes().unknownTipo).toBeLessThanOrEqual(UNKNOWN_TIPO_MEMO_CAP);
	}, 300_000);

	test('C: the door itself — a KNOWN subject memoized, an unknown one (alone or in a pair) not, no subject always', async () => {
		const cache = new Map<string, number>();
		const generation = currentOntologyGeneration();
		await memoizeAtGeneration(cache, 'known', 1, generation, KNOWN);
		await memoizeAtGeneration(cache, 'unknown', 2, generation, 'zzomu9');
		await memoizeAtGeneration(cache, 'pair', 3, generation, [KNOWN, 'zzomu9']);
		await memoizeAtGeneration(cache, 'constant', 4, generation, null);
		expect([...cache.keys()].sort()).toEqual(['constant', 'known']);
	});

	test('B: a flood PAST the door cap through one entry point never evicts the known entry', async () => {
		// MAX_MEMOIZED_ENTRIES + a tenth unknown section tipos through getSectionMap alone:
		// the old door filled its 10k cap with them and dropped the oldest tenth —
		// test3's map among them — so the re-read below re-memoized it.
		await getSectionMap(KNOWN);
		await flood(unknownTipos(6 * N, MAX_MEMOIZED_ENTRIES + MAX_MEMOIZED_ENTRIES / 10), [
			getSectionMap,
		]);
		const before = heldEntries();
		await getSectionMap(KNOWN);
		expect(heldEntries()).toBe(before); // a hit: test3's entry survived the flood
	}, 300_000);

	test('E: N vs 4N INVENTED modes on a known section → the structure-core cache unchanged, real cores kept, each mode echoed', async () => {
		const build = (mode: string) =>
			buildStructureContext({
				configFrom: { source: 'own', reason: 'unit-test' },
				tipo: KNOWN,
				sectionTipo: KNOWN,
				mode,
				lang: 'lg-eng',
				permissions: 1,
				addRequestConfig: false,
			});
		for (const mode of REAL_MODES) await build(mode);
		const warmCores = structureContextCacheSize();
		const invent = async (from: number, count: number) => {
			for (let at = from; at < from + count; at += BATCH) {
				const modes = Array.from({ length: BATCH }, (_, i) => `zzomu${letters(at + i)}`);
				const entries = await Promise.all(modes.map(build));
				// the wire is unchanged: each entry carries the caller's own mode
				expect(entries.map((entry) => entry?.mode)).toEqual(modes);
			}
		};
		await invent(0, N);
		const afterN = structureContextCacheSize();
		await invent(N, 4 * N);
		expect(structureContextCacheSize()).toBe(afterN);
		expect(afterN).toBe(warmCores);
		// the real cores are kept: re-building every real mode adds nothing
		for (const mode of REAL_MODES) expect((await build(mode))?.mode).toBe(mode);
		expect(structureContextCacheSize()).toBe(warmCores);
	}, 600_000);

	test('F: N vs 4N INVENTED languages on a known tipo → every cache unchanged; each language keeps its own label', async () => {
		const ask = async (lang: string) => {
			await labelByTipo(KNOWN, lang);
			await termByTipo(KNOWN, lang);
			await runWithRequestLangs({ applicationLang: lang, dataLang: lang }, () =>
				getOntologyTermLabel(KNOWN),
			);
		};
		await ask('lg-eng');
		const warmLabels = heldEntries();
		const invent = async (from: number, count: number) => {
			for (let i = from; i < from + count; i++) await ask(`lg-${letters(i)}${'x'.repeat(64)}`);
		};
		await invent(0, N);
		expect(heldEntries()).toBe(warmLabels);
		await invent(N, 4 * N);
		expect(heldEntries()).toBe(warmLabels);
		// the memo is language-free, the ANSWER is not: two languages of one node, in both orders
		const term = (await ontologyTermOf(LABELLED)) as Record<string, string>;
		const [first, second] = Object.keys(term).filter((lang) => term[lang] !== '') as string[];
		expect(term[first as string]).not.toBe(term[second as string]);
		for (const lang of [first, second, first] as string[]) {
			expect(await labelByTipo(LABELLED, lang)).toBe(term[lang] as string);
		}
	}, 300_000);

	test('D: census — a door call names its subject; `null` only for a CONSTANT key', async () => {
		const calls: { site: string; key: string; subject: string | undefined }[] = [];
		for await (const path of new Bun.Glob('{src,tools}/**/*.ts').scan({ cwd: ROOT })) {
			const code = stripComments(await Bun.file(`${ROOT}/${path}`).text());
			for (const door of DOORS) {
				for (const match of code.matchAll(
					new RegExp(`(?<!function )\\b${door.name}(?:<[^>(]*>)?\\(`, 'g'),
				)) {
					const args = callArguments(code, (match.index ?? 0) + match[0].length);
					calls.push({
						site: `${path}:${door.name}`,
						key: args[1] ?? '',
						subject: args[door.subjectAt],
					});
				}
			}
		}
		expect(calls.length).toBeGreaterThan(40); // floor: the walk sees the adopters
		expect(calls.filter((call) => call.subject === undefined)).toEqual([]);
		const nullSubjectWithVariableKey = calls.filter(
			(call) => call.subject === 'null' && !/^(['"])[^'"]*\1$/.test(call.key),
		);
		expect(nullSubjectWithVariableKey).toEqual([]);
	});
});
