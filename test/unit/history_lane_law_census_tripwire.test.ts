/**
 * EVERY HISTORY DOOR CUTS A KEY'S LANES BY THE ONE LIVE LAW (review fold
 * 1d60f9897b S2 #1; WC-2026-12-06-translatable-media-lanes).
 *
 * A key's Time Machine lanes are decided by components/registry.ts
 * `isLangSlicedKey` / `keyLaneLaw` (a lang-sliced class, or a translatable media
 * key — whose items carry their own language). Before 2026-12-06 every door read
 * `isLangSlicedModel` (the CLASS answer) and built `laneLaw(...)` itself; a door
 * that drifts back to that cuts a translatable media key as ONE lg-nolan lane and
 * a one-language restore / save / revert / propagate drops the other languages.
 * Census over the engine corpus (src/, tools/, scripts/; tests excluded),
 * following each file's import BINDINGS (alias included), not spellings alone:
 *
 *  L1 the lane-law BUILDERS `laneLaw` / `lawOfKey` (relations/main_lanes.ts)
 *     are called only inside main_lanes.ts and at the LAW_BUILDER_SITES — the
 *     registry's live law (`keyLaneLaw`) and a law built from what a recorded
 *     pair says — each counted and reasoned;
 *  L2 `isLangSlicedModel` is called, ANYWHERE in the corpus (a whole walk, not
 *     a hand list of doors), only at the LITERAL_LAW_SITES — a class law
 *     (literal emptiness, translation ids, a literal-only tool, the key law's
 *     own definition), never a lane decision — each counted and reasoned;
 *  L3 floor: each LIVE_LAW_READERS door calls `keyLaneLaw` / `isLangSlicedKey` /
 *     `isItemLaneKey` (a walk that reads nothing is red).
 * Planted controls: an aliased `laneLaw` call in a door, a namespace
 * `isLangSlicedModel` call in a door, a destructured-dynamic `isLangSlicedModel`
 * and an aliased `lawOfKey` in a file no list names, and a reader that lost its
 * live-law call (or keeps it only in a comment) are each found.
 * Honest limits (cab8db2710 S3 #5): CALLS are counted, not references — a
 * function passed as a value (`f(isLangSlicedModel)`), rebound by assignment
 * (`const g = isLangSlicedModel`) or re-exported and then called through that
 * other name is not seen; a non-literal `import()` is not followed. Indexed: engineering/TRIPWIRES.md (own row).
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from '../helpers/strip_comments.ts';
import { REPO_ROOT, writePathSourceFiles } from '../helpers/write_path_corpus.ts';

/**
 * L1 — the lane-law BUILDERS (relations/main_lanes.ts) called outside
 * main_lanes.ts: name → file → [count, reason]. `laneLaw` builds a law from any
 * two booleans, `lawOfKey` from the registry's two answers; only the registry
 * (the live law, `keyLaneLaw`) and a RECORDED-law site may call them.
 */
const LAW_BUILDER_SITES: Record<string, Record<string, [number, string]>> = {
	laneLaw: {
		'tools/tool_time_machine/server/bulk_revert_undo.ts': [
			1,
			'recordedKeyLaneLaw: a revert key keeps the law its run pairs were recorded with (key.sliced from rowIsSliced) — a pre-lane pair of a translatable media key stays whole',
		],
	},
	lawOfKey: {
		'src/core/components/registry.ts': [
			1,
			'keyLaneLaw: THE live law — lawOfKey over isLangSlicedKey and isLangSlicedModel, the one caller-facing door',
		],
	},
};

/**
 * L2 — EVERY `isLangSlicedModel` call in the corpus (whole walk, not a hand
 * list of doors): file → [count, reason]. Each is a CLASS law — literal
 * emptiness, literal translation ids, a literal-only tool, the definition of
 * the key law itself — never a lane cut of a key's history.
 */
const LITERAL_LAW_SITES: Record<string, [number, string]> = {
	'src/core/components/registry.ts': [
		2,
		'the key law itself: isLangSlicedKey (class OR item-sliced translatable media) and keyLaneLaw (slicedClass, which tells nolanWholeKey apart)',
	],
	'src/core/section/record/save_component.ts': [
		1,
		'literal class laws only: `langSliced` (emptiness, collapse, sibling ids, append) — the lane region is `laneSliced` (isLangSlicedKey)',
	],
	'src/core/section/record/item_content_law.ts': [
		1,
		'fieldlessValueRefusal: the class emptiness rule of a LITERAL — judges incoming items, reads no lane',
	],
	'src/core/resolve/read_tm.ts': [
		1,
		'keepsLangVersions: a transliterable LITERAL keeps lang versions — a class property, not a lane cut',
	],
	'src/core/section/record/item_lanes.ts': [
		1,
		'isItemLaneKey = isLangSlicedKey ∧ ¬isLangSlicedModel: the class answer is what tells an item-lane key from a lang-sliced class',
	],
	'src/core/section/record/temporal.ts': [
		1,
		'applyTemporalLiteralChanges: the LITERAL family of the temporal (unsaved) door — no media key reaches it, and it writes no history',
	],
	'src/core/tools/import_csv_execute.ts': [
		1,
		'translation-group id sharing of a LITERAL column (append policy text): sibling ids are a translation rule, never an item-lane one',
	],
	'tools/tool_tc/server/index.ts': [
		1,
		'tool_tc retimes a transcription TEXT (a literal class): it reads the slice the literal save writes',
	],
	'src/core/search/sql_assembler.ts': [
		1,
		'sort expression of a literal value column: per-lang value path vs flat — a read projection, no history',
	],
	'src/core/api/handlers/dd_core_api/save.ts': [
		1,
		"save echo of a literal translation: the saved language's slice; a media key echoes every item, as its emit does",
	],
};

/** L3 — doors that must read the live law themselves. */
const LIVE_LAW_READERS = [
	'src/core/relations/dataframe_slots.ts',
	'src/core/resolve/read_tm.ts',
	'src/core/section/record/bulk_capture.ts',
	'src/core/section/record/save_component.ts',
	'src/core/section/record/save_request_lang.ts',
	'src/core/tm_record/frame_as_of.ts',
	'tools/tool_propagate_component_data/server/index.ts',
	'tools/tool_time_machine/server/bulk_revert_plan.ts',
	'tools/tool_time_machine/server/bulk_revert_records.ts',
];

/**
 * The call spellings a file binds `name` to: a named import / destructured
 * dynamic import (alias included) and `<ns>.<name>` for a namespace import or a
 * whole-module dynamic import; the file's own declaration counts as `name`.
 */
function bindingsOf(code: string, name: string): string[] {
	const out = new Set<string>();
	if (new RegExp(`\\bfunction ${name}\\b`).test(code)) out.add(name);
	for (const list of code.matchAll(
		/(?:import\s*(?:type\s*)?|const\s*)\{([^}]*)\}\s*(?:from|=\s*await\s+import\s*\()/g,
	)) {
		for (const spec of (list[1] as string).split(',')) {
			const found = new RegExp(`^\\s*${name}\\s*(?:(?:as|:)\\s*(\\w+))?\\s*$`).exec(spec);
			if (found !== null) out.add(found[1] ?? name);
		}
	}
	for (const ns of code.matchAll(
		/(?:import\s*\*\s*as\s+(\w+)\s+from|const\s+(\w+)\s*=\s*await\s+import\s*\()/g,
	)) {
		out.add(`${ns[1] ?? ns[2]}.${name}`);
	}
	return [...out];
}

/** How many times `code` calls `name` through any binding (a declaration is not a call). */
function callsOf(code: string, name: string): number {
	let count = 0;
	for (const binding of bindingsOf(code, name)) {
		const spelled = binding.replace('.', '\\s*\\.\\s*');
		const pattern = new RegExp(`(?<![\\w.])${spelled}\\s*\\(`, 'g');
		for (const call of code.matchAll(pattern)) {
			const before = code.slice(Math.max(0, (call.index ?? 0) - 20), call.index ?? 0);
			if (!/function\s+$/.test(before)) count += 1;
		}
	}
	return count;
}

/** Each file's calls of `name` against its declared sites: the drift as sentences. */
function siteDrift(
	sources: Record<string, string>,
	name: string,
	sites: Record<string, [number, string]>,
	skip: string | null,
): string[] {
	const drift: string[] = [];
	for (const file of new Set([...Object.keys(sources), ...Object.keys(sites)])) {
		if (file === skip) continue;
		const calls = callsOf(sources[file] ?? '', name);
		const allowed = sites[file]?.[0] ?? 0;
		if (calls !== allowed)
			drift.push(`${file}: ${calls} ${name} call(s), ${allowed} declared site(s)`);
	}
	return drift;
}

/** L1–L3 over `{path: source}`. */
function laneLawCensus(sources: Record<string, string>): string[] {
	const violations: string[] = [];
	for (const [name, sites] of Object.entries(LAW_BUILDER_SITES))
		violations.push(...siteDrift(sources, name, sites, 'src/core/relations/main_lanes.ts'));
	violations.push(...siteDrift(sources, 'isLangSlicedModel', LITERAL_LAW_SITES, null));
	for (const file of LIVE_LAW_READERS) {
		const code = sources[file] ?? '';
		const live = ['keyLaneLaw', 'isLangSlicedKey', 'isItemLaneKey'].reduce(
			(sum, name) => sum + callsOf(code, name),
			0,
		);
		if (live === 0) violations.push(`${file}: reads no live lane law`);
	}
	return violations;
}

/** The corpus with comments stripped: a doc comment SPELLING a call is no call. */
function productionSources(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const file of writePathSourceFiles())
		out[file] = stripComments(readFileSync(join(REPO_ROOT, file), 'utf8'));
	return out;
}

describe('every history door cuts lanes by the one live law', () => {
	test('L1–L3 the engine: laneLaw/lawOfKey only at their declared sites, isLangSlicedModel (whole corpus) only at class-law sites, every reader on the live law', () => {
		const sources = productionSources();
		expect(Object.keys(sources).length).toBeGreaterThan(500); // FLOOR: the walk read the corpus
		const declared = [
			...Object.values(LAW_BUILDER_SITES).flatMap((sites) => Object.values(sites)),
			...Object.values(LITERAL_LAW_SITES),
		];
		for (const [, reason] of declared) expect(reason.length).toBeGreaterThan(40);
		// FLOOR: the whole walk COUNTED the declared class-law calls (a blind
		// census would read zero everywhere and declare nothing)
		const counted = Object.values(sources).reduce(
			(sum, code) => sum + callsOf(code, 'isLangSlicedModel'),
			0,
		);
		expect(counted).toBeGreaterThanOrEqual(11);
		expect(laneLawCensus(sources)).toEqual([]);
	});

	test('planted controls: an aliased laneLaw, a namespace isLangSlicedModel, a hand lawOfKey + class call in a file no list names, a reader off the live law (its call only in a comment)', () => {
		const sources = productionSources();
		const plan = 'tools/tool_time_machine/server/bulk_revert_plan.ts';
		const records = 'tools/tool_time_machine/server/bulk_revert_records.ts';
		const elsewhere = 'src/core/media/svg_overlay.ts';
		expect(sources[elsewhere]).toBeDefined(); // FLOOR: the walk holds a file no list names
		const planted = {
			...sources,
			[plan]: `${sources[plan]}\nimport { laneLaw as cut } from '../../../src/core/relations/main_lanes.ts';\nexport const drift = cut(true, true);`,
			'tools/tool_propagate_component_data/server/index.ts': `${sources['tools/tool_propagate_component_data/server/index.ts']}\nimport * as reg from '../../../src/core/components/registry.ts';\nexport const drift2 = reg.isLangSlicedModel('component_pdf');`,
			[records]: (sources[records] as string).replaceAll('isLangSlicedKey(', 'isLangSliced_gone('),
			// a file in NO list (the whole walk): a lawOfKey built by hand + a class-law call
			[elsewhere]: `${sources[elsewhere]}\nimport { lawOfKey as law } from '../relations/main_lanes.ts';\nexport async function drift3(m: string) { const { isLangSlicedModel: cls } = await import('../components/registry.ts'); return law(cls(m), true); }`,
		};
		// the reader's live call survives only as a doc comment → stripped → red
		const commented = 'tools/tool_propagate_component_data/server/index.ts';
		const raw = readFileSync(join(REPO_ROOT, commented), 'utf8').replace(
			/isLangSlicedKey\(model, await getTranslatableByTipo\(componentTipo\)\)/,
			'false /* isLangSlicedKey(model, translatable) */',
		);
		expect(raw).toContain('false /* isLangSlicedKey(');
		expect(laneLawCensus({ ...sources, [commented]: stripComments(raw) })).toContain(
			`${commented}: reads no live lane law`,
		);
		expect(laneLawCensus(planted)).toEqual(
			expect.arrayContaining([
				`${plan}: 1 laneLaw call(s), 0 declared site(s)`,
				'tools/tool_propagate_component_data/server/index.ts: 1 isLangSlicedModel call(s), 0 declared site(s)',
				`${records}: reads no live lane law`,
				`${elsewhere}: 1 lawOfKey call(s), 0 declared site(s)`,
				`${elsewhere}: 1 isLangSlicedModel call(s), 0 declared site(s)`,
			]),
		);
	});
});
