/**
 * THE INVERSE-READ CENSUS (RCY-074 class gate, the RCX-045 family).
 *
 * `findInverseReferences` / `findInverseReferenceLocators` read every record that
 * points at a locator. Called with neither a `limit` nor the caller's `scope`, one
 * request materializes an install-sized backlink set (a project, a thesaurus term,
 * a mint is pointed at by everything). This census is DERIVED from the code
 * (comments stripped) and must equal the declared set below, one row per call site
 * (file + enclosing function [+ ordinal]):
 *   - `bounded` rows: the call text names a `limit` that is not `false`, or a
 *     `scope` — checked mechanically here, so the claim cannot drift.
 *   - `unbounded` rows: a reason. SHRINK-ONLY: a new unbounded site is red until it
 *     is bounded or declared with its reason; a declared one that gains a bound is
 *     red until it moves to `bounded`.
 * The outcome leg of the RCY-074 site itself lives in
 * posterframe_identifying_image_native ('scoped in SQL and bounded').
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from '../helpers/strip_comments.ts';

const ROOT = join(import.meta.dir, '..', '..');
const DEFINITION = 'src/core/search/search_related.ts';

type Row = { kind: 'bounded' } | { kind: 'unbounded'; reason: string };
const bounded: Row = { kind: 'bounded' };
const unbounded = (reason: string): Row => ({ kind: 'unbounded', reason });

const SITES: Record<string, Row> = {
	'tools/tool_posterframe/server/index.ts getArIdentifyingImage': bounded,
	'src/core/section/record/external_laws/inverse_search.ts searchReferencers': bounded,
	'src/core/section/indexation_grid.ts buildIndexationGrid': bounded,
	'src/core/relations/related.ts inversePage': bounded,
	'src/core/relations/models/relation_index.ts emitOwnConfigIndexData': bounded,
	'src/core/relations/models/relation_index.ts emitRelationIndexData': bounded,
	'src/core/relations/models/relation_index.ts readRelationIndexData': bounded,
	'src/core/relations/models/relation_index.ts contextSeedId': bounded,
	'src/core/resolve/relation_list.ts buildRelationList': bounded,
	'src/core/section/record/delete_record.ts removeAllInverseReferences': unbounded(
		'the delete door must strip EVERY pointer to the deleted record (completeness law); internal, no caller-shaped window',
	),
	'tools/tool_time_machine/server/bulk_revert_records.ts isReferenced': unbounded(
		'pre-existing: an existence probe read unbounded (limit:false) — could be limit 1; owner tool_time_machine (reported by C5)',
	),
	'src/diffusion/resolve/resolver.ts relationListLocators': unbounded(
		'diffusion publication walk: a published record carries every backlink by contract; runs in the diffusion job, not a request',
	),
	'src/diffusion/resolve/resolver.ts relationListLocators#2': unbounded(
		'diffusion publication walk (breakdown form) — same contract as the row above',
	),
	'src/core/section/record/external_laws/resolvers.ts inverseHostTargets': unbounded(
		'observer law: every host of an inverse mirror is recomputed (completeness); post-commit obligation, not a read window',
	),
	'src/core/relations/related.ts getReferences': unbounded(
		'pre-existing related-component resolve (limit:false, one section); request-reachable — bound owned by the relations lane (reported by C5)',
	),
	'src/core/relations/locator_source.ts computedIndexLocators': unbounded(
		'pre-existing computed index source (limit:false); request-reachable — bound owned by the relations lane (reported by C5)',
	),
	'src/core/relations/children.ts findChildHits': unbounded(
		'children are a COMPLETE set by model (tree order, cycle guard); bound owned by the tree lane (reported by C5)',
	),
	'src/core/relations/children.ts getChildrenOfType': unbounded(
		'children are a COMPLETE set by model (tree walk); bound owned by the tree lane (reported by C5)',
	),
	// scoped in SQL (rowScopeFor) — the window is the caller's option
	'src/core/resolve/related_sections.ts buildRelatedSections': bounded,
	// the RCX-045 emit passes CEILING+1; its `undefined` branch is the full-entries reader
	'src/core/components/component_inverse/emit.ts scanBacklinks': bounded,
};

const CALL = /\b(findInverseReferences|findInverseReferenceLocators)\(/g;
const FUNCTION =
	/(?:function\s+(\w+)|(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>)/g;

/** The balanced call text starting at the `(` after `index`. */
function callText(code: string, open: number): string {
	let depth = 0;
	for (let at = open; at < code.length; at += 1) {
		if (code[at] === '(') depth += 1;
		else if (code[at] === ')') {
			depth -= 1;
			if (depth === 0) return code.slice(open, at + 1);
		}
	}
	return code.slice(open);
}

/** The name of the last function declared before `index`. */
function enclosingFunction(code: string, index: number): string {
	let name = '<module>';
	for (const match of code.slice(0, index).matchAll(FUNCTION)) name = match[1] ?? match[2] ?? name;
	return name;
}

/** Every call site of the two reads in `source`, keyed `file fn[#n]`, with its call text. */
export function inverseReadSites(file: string, source: string): Map<string, string> {
	const code = stripComments(source);
	const sites = new Map<string, string>();
	for (const match of code.matchAll(CALL)) {
		const at = match.index ?? 0;
		if (/function\s+$/.test(code.slice(Math.max(0, at - 20), at))) continue; // the definition
		const base = `${file} ${enclosingFunction(code, at)}`;
		let key = base;
		for (let n = 2; sites.has(key); n += 1) key = `${base}#${n}`;
		sites.set(key, callText(code, at + match[0].length - 1));
	}
	return sites;
}

/** Whether a call text names a bound: a non-false `limit`, or a `scope`. */
export function namesBound(text: string): boolean {
	const limit = /\blimit\s*:\s*([^,}\n]+)/.exec(text)?.[1]?.trim();
	const limitBound = limit !== undefined && limit !== 'false' && !/\?\?\s*false$/.test(limit);
	return limitBound || /\blimit\s*[,}]/.test(text) || /\bscope\s*[:,}]/.test(text);
}

function derivedSites(): Map<string, string> {
	const all = new Map<string, string>();
	for (const pattern of ['src/**/*.ts', 'tools/**/*.ts']) {
		for (const file of new Bun.Glob(pattern).scanSync({ cwd: ROOT })) {
			if (file === DEFINITION) continue;
			const source = readFileSync(join(ROOT, file), 'utf8');
			if (!source.includes('findInverseReference')) continue;
			for (const [key, text] of inverseReadSites(file, source)) all.set(key, text);
		}
	}
	return all;
}

describe('every inverse read names a bound or a reason (RCY-074 class)', () => {
	const found = derivedSites();

	test('the derived call sites equal the declared set', () => {
		expect([...found.keys()].sort()).toEqual(Object.keys(SITES).sort());
		expect(found.size).toBeGreaterThanOrEqual(19); // floor: the scan still sees the sites
	});

	test('a bounded row names its bound; an unbounded row does not (shrink-only)', () => {
		const wrong: string[] = [];
		for (const [key, row] of Object.entries(SITES)) {
			const text = found.get(key);
			if (text === undefined) continue;
			if ((row.kind === 'bounded') !== namesBound(text)) wrong.push(`${key}: declared ${row.kind}`);
			if (row.kind === 'unbounded') expect(row.reason.length).toBeGreaterThan(40);
		}
		expect(wrong).toEqual([]);
	});

	test('controls: the scanner and the bound reader', () => {
		const planted = inverseReadSites(
			'x.ts',
			'async function a() { await findInverseReferences(l, { limit: false }); }\n' +
				'// findInverseReferences(l)\nasync function b() { return findInverseReferenceLocators(l, { scope }); }',
		);
		expect([...planted.keys()]).toEqual(['x.ts a', 'x.ts b']);
		expect(namesBound(planted.get('x.ts a') ?? '')).toBe(false);
		expect(namesBound(planted.get('x.ts b') ?? '')).toBe(true);
		expect(namesBound('(l, { limit: CEILING + 1 })')).toBe(true);
		expect(namesBound('(l, { limit: options.limit ?? false })')).toBe(false);
		expect(namesBound('(l, { order: "section_id" })')).toBe(false);
	});
});
