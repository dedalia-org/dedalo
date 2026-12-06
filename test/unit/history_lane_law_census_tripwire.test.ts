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
 *  L1 `laneLaw` (relations/main_lanes.ts, the pure builder) is called only inside
 *     main_lanes.ts and at the RECORDED_LAW_SITES — a law built from what a
 *     recorded pair says, never from the live model — each with its reason;
 *  L2 in a HISTORY DOOR file `isLangSlicedModel` is called only at the
 *     LITERAL_LAW_SITES — a literal class law (emptiness, lang versions, the
 *     literal collapse rules), never a lane decision — each counted and reasoned;
 *  L3 floor: each LIVE_LAW_READERS door calls `keyLaneLaw` / `isLangSlicedKey` /
 *     `isItemLaneKey` (a walk that reads nothing is red).
 * Planted controls: an aliased `laneLaw` call in a door, a namespace
 * `isLangSlicedModel` call in a door, and a reader that lost its live-law call
 * are each found. Indexed: engineering/TRIPWIRES.md (own row).
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from '../helpers/strip_comments.ts';
import { REPO_ROOT, writePathSourceFiles } from '../helpers/write_path_corpus.ts';

/** The files that read or write a key's history lanes. */
const HISTORY_DOORS = [
	'src/core/media/tools/files_info_persist.ts',
	'src/core/relations/dataframe_slots.ts',
	'src/core/resolve/read_tm.ts',
	'src/core/section/record/bulk_capture.ts',
	'src/core/section/record/item_lanes.ts',
	'src/core/section/record/save_component.ts',
	'src/core/section/record/save_request_lang.ts',
	'src/core/tm_record/frame_as_of.ts',
	'src/core/tm_record/lane_state.ts',
	'tools/tool_propagate_component_data/server/index.ts',
	'tools/tool_time_machine/server/bulk_revert.ts',
	'tools/tool_time_machine/server/bulk_revert_composed.ts',
	'tools/tool_time_machine/server/bulk_revert_plan.ts',
	'tools/tool_time_machine/server/bulk_revert_records.ts',
	'tools/tool_time_machine/server/bulk_revert_undo.ts',
	'tools/tool_time_machine/server/tool_time_machine.ts',
];

/** L1 — `laneLaw` calls allowed outside main_lanes.ts: file → [count, reason]. */
const RECORDED_LAW_SITES: Record<string, [number, string]> = {
	'tools/tool_time_machine/server/bulk_revert_undo.ts': [
		1,
		'recordedKeyLaneLaw: a revert key keeps the law its run pairs were recorded with (key.sliced from rowIsSliced) — a pre-lane pair of a translatable media key stays whole',
	],
};

/** L2 — `isLangSlicedModel` calls allowed in a history door: file → [count, reason]. */
const LITERAL_LAW_SITES: Record<string, [number, string]> = {
	'src/core/section/record/save_component.ts': [
		2,
		'literal class laws only: fieldlessValueRefusal (the class emptiness rule) and `langSliced` (emptiness, collapse, sibling ids, append) — the lane region is `laneSliced` (isLangSlicedKey)',
	],
	'src/core/resolve/read_tm.ts': [
		1,
		'keepsLangVersions: a transliterable LITERAL keeps lang versions — a class property, not a lane cut',
	],
	'src/core/section/record/item_lanes.ts': [
		1,
		'isItemLaneKey = isLangSlicedKey ∧ ¬isLangSlicedModel: the class answer is what tells an item-lane key from a lang-sliced class',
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

/** L1–L3 over `{path: source}`. */
function laneLawCensus(sources: Record<string, string>): string[] {
	const violations: string[] = [];
	for (const [file, code] of Object.entries(sources)) {
		if (file === 'src/core/relations/main_lanes.ts') continue;
		const built = callsOf(code, 'laneLaw');
		const allowed = RECORDED_LAW_SITES[file]?.[0] ?? 0;
		if (built !== allowed)
			violations.push(
				`${file}: ${built} laneLaw call(s), ${allowed} recorded-law site(s) declared`,
			);
	}
	for (const file of HISTORY_DOORS) {
		const code = sources[file];
		if (code === undefined) {
			violations.push(`${file}: history door missing from the corpus`);
			continue;
		}
		const classCalls = callsOf(code, 'isLangSlicedModel');
		const allowed = LITERAL_LAW_SITES[file]?.[0] ?? 0;
		if (classCalls !== allowed)
			violations.push(
				`${file}: ${classCalls} isLangSlicedModel call(s), ${allowed} literal-law site(s) declared`,
			);
	}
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
	test('L1–L3 the engine: laneLaw only at recorded-law sites, isLangSlicedModel only at literal-law sites, every reader on the live law', () => {
		const sources = productionSources();
		expect(Object.keys(sources).length).toBeGreaterThan(500); // FLOOR: the walk read the corpus
		for (const [, reason] of [
			...Object.values(RECORDED_LAW_SITES),
			...Object.values(LITERAL_LAW_SITES),
		])
			expect(reason.length).toBeGreaterThan(40);
		expect(laneLawCensus(sources)).toEqual([]);
	});

	test('planted controls: an aliased laneLaw, a namespace isLangSlicedModel, a reader off the live law (its call only in a comment)', () => {
		const sources = productionSources();
		const plan = 'tools/tool_time_machine/server/bulk_revert_plan.ts';
		const records = 'tools/tool_time_machine/server/bulk_revert_records.ts';
		const planted = {
			...sources,
			[plan]: `${sources[plan]}\nimport { laneLaw as cut } from '../../../src/core/relations/main_lanes.ts';\nexport const drift = cut(true, true);`,
			'tools/tool_propagate_component_data/server/index.ts': `${sources['tools/tool_propagate_component_data/server/index.ts']}\nimport * as reg from '../../../src/core/components/registry.ts';\nexport const drift2 = reg.isLangSlicedModel('component_pdf');`,
			[records]: (sources[records] as string).replaceAll('isLangSlicedKey(', 'isLangSliced_gone('),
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
				`${plan}: 1 laneLaw call(s), 0 recorded-law site(s) declared`,
				'tools/tool_propagate_component_data/server/index.ts: 1 isLangSlicedModel call(s), 0 literal-law site(s) declared',
				`${records}: reads no live lane law`,
			]),
		);
	});
});
