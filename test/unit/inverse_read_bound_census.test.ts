/**
 * THE INVERSE-READ CENSUS (RCY-074 class gate, the RCX-045 family).
 *
 * `findInverseReferences` / `findInverseReferenceLocators` read every record that
 * points at a locator. Called with neither a `limit` nor the caller's `scope`, one
 * request materializes an install-sized backlink set (a project, a thesaurus term,
 * a mint is pointed at by everything). This census is DERIVED from the code
 * (comments stripped) and must equal the declared set below, one row per call site
 * (file + enclosing function [+ ordinal]):
 *   - `bounded` rows: the call names a `scope`, or a `limit` whose VALUE is a bound
 *     (namesBound: a literal/constant, a clamp, or a shorthand bound to one in the
 *     function) — checked mechanically here, so the claim cannot drift.
 *   - `unbounded` rows: a reason. SHRINK-ONLY: a new unbounded site is red until it
 *     is bounded or declared with its reason; a declared one that gains a bound is
 *     red until it moves to `bounded`.
 * The outcome leg of the RCY-074 site itself lives in
 * posterframe_identifying_image_native ('scoped in SQL and bounded').
 *
 * THE BREAKDOWN IS JUDGED STRICTER (RCZ-110, the RCY-158 class). A `limit` does
 * NOT bound `findInverseReferenceLocators` on a hub: past the owner cap it takes
 * the above-cap statement that cross-joins every owner row before the LIMIT. So a
 * breakdown call is `bounded` only when the function first REFUSES a hub
 * (`if (await inverseLocatorsExceed(…))` GUARDING the call — a probe whose
 * answer is ignored is no refusal) AND names a bound; a page reader goes through
 * the hub-bounded doors (`findInverseReferenceLocatorsBounded`,
 * `findInverseReferenceWindowBounded`) — bounded by construction: DB work by
 * the owner cap, the PAGE by `hubWindowLimit` (checked in the definition below,
 * so a caller forwarding a raw request limit still reads a bounded page).
 * The `unbounded` rows are SHRINK-ONLY by count too (UNBOUNDED_CEILING).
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
	'src/core/section/record/external_laws/inverse_search.ts searchReferencers': unbounded(
		'the LOCKED branch reads FREEZE+1; the unlocked branch (limit:false) is the dry-run diagnostic read, uncapped by its own docblock — owner observer/external-laws lane (reported by C5)',
	),
	'src/core/section/indexation_grid.ts buildIndexationGrid': unbounded(
		'limit = args.sqo.limit ?? 500: the caller sqo decides, and a false/huge sqo.limit is no bound at this site — owner indexation lane (reported by C5)',
	),
	'src/core/relations/related.ts inversePage': bounded,
	// RCZ-110: the relation_index readers go through the hub-bounded window door
	'src/core/relations/models/relation_index.ts emitOwnConfigIndexData': bounded,
	'src/core/relations/models/relation_index.ts emitRelationIndexData': bounded,
	'src/core/relations/models/relation_index.ts hostPointingSections': bounded,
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
	// bounded by C1 1f2ae522cf (RCY-130 review fold): RELATED_REFERENCES_PAGE
	'src/core/relations/related.ts getReferences': bounded,
	'src/core/relations/related.ts readInverseHop': unbounded(
		'the related-graph walk hop (RCZ-013): a MULTIDIRECTIONAL walk reads it at the node wall + 1 and refuses past it; a BIDIRECTIONAL hop (one hop, never walled) is COMPLETE by law — a cut related set is a wrong answer (related_graph_complete_native)',
	),
	'src/core/relations/locator_source.ts computedIndexLocators': unbounded(
		'the computed index source: a window-showing reader passes ceiling + 1 (relation_list targetCeiling, RCZ-018); the complete set stays for the export and the edit form',
	),
	'src/core/relations/children.ts findChildHits': unbounded(
		'children are a COMPLETE set by model (tree order, cycle guard); bound owned by the tree lane (reported by C5)',
	),
	'src/core/relations/children.ts getChildrenOfType': unbounded(
		'children are a COMPLETE set by model (tree walk); bound owned by the tree lane (reported by C5)',
	),
	// scoped in SQL (rowScopeFor) — the window is the caller's option
	'src/core/resolve/related_sections.ts scopedHits': bounded,
	// RCY-158: the page readers go through findInverseReferenceLocatorsBounded;
	// the whole-set (export) reader refuses past INVERSE_EXPORT_CEILING first
	'src/core/components/component_inverse/emit.ts resolveInverseEntries': bounded,
	'src/core/components/component_inverse/emit.ts boundedInverseEntries': bounded,
};

const CALL =
	/\b(findInverseReferences|findInverseReferenceLocators|findInverseReferenceLocatorsBounded|findInverseReferenceWindowBounded)\(/g;
/** The breakdown read: a limit bounds its rows, not its DB work on a hub (RCZ-110). */
const BREAKDOWN = 'findInverseReferenceLocators';
/**
 * The declared unbounded rows: EXACTLY this many — a row moved to `bounded`
 * lowers it in the same commit (slack would let a new unbounded read in
 * unseen). 11 = the count this ceiling was introduced over (readInverseHop is
 * complete on a bidirectional walk, review-diff 2026-12-17 #3).
 */
const UNBOUNDED_CEILING = 11;
/** The doors whose DB work is bounded whatever points at the record (RCY-158, RCZ-110). */
const HUB_BOUNDED_DOORS = new Set([
	'findInverseReferenceLocatorsBounded',
	'findInverseReferenceWindowBounded',
]);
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

/** The last function declared before `index`: its name and where it starts. */
function enclosingFunction(code: string, index: number): { name: string; start: number } {
	let found = { name: '<module>', start: 0 };
	for (const match of code.slice(0, index).matchAll(FUNCTION)) {
		found = { name: match[1] ?? match[2] ?? found.name, start: match.index ?? 0 };
	}
	return found;
}

/** One call site: its call text, and the enclosing function's code before it. */
interface InverseReadSite {
	/** Which read: findInverseReferences, the breakdown, or a hub-bounded door. */
	read: string;
	call: string;
	before: string;
	/** The whole module (comments stripped): where an UPPER_CASE bound must be declared. */
	module: string;
}

/** Every call site of the two reads in `source`, keyed `file fn[#n]`. */
function inverseReadSites(file: string, source: string): Map<string, InverseReadSite> {
	const code = stripComments(source);
	const sites = new Map<string, InverseReadSite>();
	for (const match of code.matchAll(CALL)) {
		const at = match.index ?? 0;
		if (/function\s+$/.test(code.slice(Math.max(0, at - 20), at))) continue; // the definition
		const fn = enclosingFunction(code, at);
		const base = `${file} ${fn.name}`;
		let key = base;
		for (let n = 2; sites.has(key); n += 1) key = `${base}#${n}`;
		sites.set(key, {
			read: match[1] ?? '',
			call: callText(code, at + match[0].length - 1),
			before: code.slice(fn.start, at),
			module: code,
		});
	}
	return sites;
}

/**
 * Whether a call names a bound: a `scope`, or a `limit` whose VALUE is a bound —
 * judged by what it can be, not how it is spelled (review: a wrapper forwarding an
 * optional limit went green). `undefined`/`false` mean NO LIMIT (search_related's
 * pageWindow), so a value is a bound only when it is a numeric literal or an
 * UPPER_CASE constant DECLARED IN THE MODULE as a numeric literal (`const N = 100`;
 * an imported or non-numeric one fails closed), `+` another such operand, with no
 * branch that can yield no limit (`false`, `undefined`, `??`, a ternary arm) — or a
 * clamp call (clampClientLimit / inversePageLimit: finite whatever its arguments).
 * The shorthand `{ limit }` is judged by the function's own `const limit = …` (or a
 * `let` never reassigned) before the call; a parameter, a destructured field or a
 * forwarded `options.limit` is whatever the caller passes — NOT a bound.
 */
function namesBound(call: string, before = '', module = '', read = ''): boolean {
	if (HUB_BOUNDED_DOORS.has(read)) return true;
	// a breakdown names a bound only behind a hub refusal (RCZ-110)
	if (read === BREAKDOWN && !/\bif\s*\(\s*await\s+inverseLocatorsExceed\(/.test(before))
		return false;
	if (/\bscope\s*[:,}]/.test(call)) return true;
	const value = /\blimit\s*:\s*([^,}\n]+)/.exec(call)?.[1]?.trim();
	if (value !== undefined) return isBoundValue(value, module);
	if (!/\blimit\s*[,}]/.test(call)) return false;
	const bindings = [...before.matchAll(/\b(?:const|let)\s+limit\s*=\s*([^;]+);/g)];
	const last = bindings.at(-1);
	if (last === undefined) return false;
	// a reassignment after the binding makes the value whatever was assigned last
	const after = before.slice((last.index ?? 0) + last[0].length);
	if (/(?:^|[^.\w])limit\s*[-+*/]?=(?!=)/.test(after)) return false;
	return isBoundValue(String(last[1]).trim(), module);
}

function isBoundValue(value: string, module: string): boolean {
	if (/^(?:clampClientLimit|inversePageLimit)\(/.test(value)) return true;
	const operands = /^(\d+|[A-Z][A-Z0-9_]{2,})(?:\s*\+\s*(\d+|[A-Z][A-Z0-9_]{2,}))?$/.exec(value);
	if (operands === null) return false;
	return operands
		.slice(1)
		.filter((operand): operand is string => operand !== undefined)
		.every((operand) => /^\d+$/.test(operand) || declaresNumber(module, operand));
}

/** Whether `module` declares `const NAME = <numeric literal>` (underscores allowed). */
function declaresNumber(module: string, name: string): boolean {
	return new RegExp(`\\bconst\\s+${name}\\s*(?::\\s*number\\s*)?=\\s*\\d[\\d_]*\\s*;`).test(module);
}

/** Whether the door `name`'s body (balanced braces) calls hubWindowLimit. */
function doorClampsPage(code: string, name: string): boolean {
	const start = code.search(new RegExp(`function\\s+${name}\\s*\\(`));
	if (start < 0) return false;
	const open = code.indexOf('{', code.indexOf(')', start));
	let depth = 0;
	for (let at = open; at < code.length; at += 1) {
		if (code[at] === '{') depth += 1;
		else if (code[at] === '}') {
			depth -= 1;
			if (depth === 0) return /\bhubWindowLimit\(/.test(code.slice(open, at));
		}
	}
	return false;
}

function derivedSites(): Map<string, InverseReadSite> {
	const all = new Map<string, InverseReadSite>();
	for (const pattern of ['src/**/*.ts', 'tools/**/*.ts']) {
		for (const file of new Bun.Glob(pattern).scanSync({ cwd: ROOT })) {
			if (file === DEFINITION) continue;
			const source = readFileSync(join(ROOT, file), 'utf8');
			if (!source.includes('findInverseReference')) continue;
			for (const [key, site] of inverseReadSites(file, source)) all.set(key, site);
		}
	}
	return all;
}

describe('every inverse read names a bound or a reason (RCY-074 class)', () => {
	const found = derivedSites();

	test('the derived call sites equal the declared set', () => {
		expect([...found.keys()].sort()).toEqual(Object.keys(SITES).sort());
		expect(found.size).toBeGreaterThanOrEqual(20); // floor: the scan still sees the sites
	});

	test('the unbounded rows are exactly the ceiling (shrink-only, no slack)', () => {
		const declared = Object.values(SITES).filter((row) => row.kind === 'unbounded').length;
		expect(declared).toBeGreaterThan(0); // FLOOR
		expect(
			declared,
			'the unbounded rows changed: a new one needs a ruling; one fewer lowers UNBOUNDED_CEILING in the same commit',
		).toBe(UNBOUNDED_CEILING);
	});

	test('the hub-bounded doors clamp their page in the definition (hubWindowLimit)', () => {
		const code = stripComments(readFileSync(join(ROOT, DEFINITION), 'utf8'));
		for (const door of HUB_BOUNDED_DOORS) {
			expect(doorClampsPage(code, door), door).toBe(true);
		}
		// controls: a door body without the clamp, and one with it
		expect(doorClampsPage('export async function d(l, limit) { return x(l, limit); }', 'd')).toBe(
			false,
		);
		expect(
			doorClampsPage('export async function d(l, n) { const limit = hubWindowLimit(n); }', 'd'),
		).toBe(true);
	});

	test('a bounded row names its bound; an unbounded row does not (shrink-only)', () => {
		const wrong: string[] = [];
		for (const [key, row] of Object.entries(SITES)) {
			const site = found.get(key);
			if (site === undefined) continue;
			if ((row.kind === 'bounded') !== namesBound(site.call, site.before, site.module, site.read)) {
				wrong.push(`${key}: declared ${row.kind}`);
			}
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
		expect(namesBound(planted.get('x.ts a')?.call ?? '')).toBe(false);
		expect(namesBound(planted.get('x.ts b')?.call ?? '')).toBe(true);
		// the breakdown (RCZ-110): a limit alone is no bound — a hub refusal first is
		expect(namesBound('(l, { limit: 50 })', '', '', BREAKDOWN)).toBe(false);
		expect(namesBound('(l, { scope })', '', '', BREAKDOWN)).toBe(false);
		const refused = 'if (await inverseLocatorsExceed(t, CEILING)) throw x;';
		expect(namesBound('(l, { limit: 50 })', refused, '', BREAKDOWN)).toBe(true);
		// a probe whose answer is ignored is no refusal (review-diff 2026-12-17)
		const ignored = 'const big = await inverseLocatorsExceed(t, CEILING);';
		expect(namesBound('(l, { limit: 50 })', ignored, '', BREAKDOWN)).toBe(false);
		expect(namesBound('(l, { limit: false })', refused, '', BREAKDOWN)).toBe(false);
		// the hub-bounded doors are bounded by construction, and censused
		expect(namesBound('(l, { limit })', '', '', 'findInverseReferenceWindowBounded')).toBe(true);
		const doors = inverseReadSites(
			'y.ts',
			'async function c() { return findInverseReferenceWindowBounded(l, { limit: 1 }); }\n' +
				'async function d() { return findInverseReferenceLocatorsBounded(l, 5); }',
		);
		expect([...doors.values()].map((site) => site.read)).toEqual([
			'findInverseReferenceWindowBounded',
			'findInverseReferenceLocatorsBounded',
		]);
		const consts = 'const CEILING = 1_000; const NO_CAP = false; const MAX = Infinity;';
		expect(namesBound('(l, { limit: CEILING + 1 })', '', consts)).toBe(true);
		expect(namesBound('(l, { limit: 50 })')).toBe(true);
		// a constant is judged by its DECLARATION, not its case (review round 2)
		expect(namesBound('(l, { limit: NO_CAP })', '', consts)).toBe(false);
		expect(namesBound('(l, { limit: MAX })', '', consts)).toBe(false);
		expect(namesBound('(l, { limit: IMPORTED_CAP })', '', consts)).toBe(false);
		// what a limit CAN be, not how it is spelled (review: these went green)
		expect(namesBound('(l, { limit: options.limit ?? false })')).toBe(false);
		expect(namesBound('(l, { limit: opts.limit })')).toBe(false);
		expect(namesBound('(l, { limit: lock ? FREEZE + 1 : false })')).toBe(false);
		expect(namesBound('(l, x === undefined ? { order } : { order, limit })')).toBe(false);
		expect(namesBound('(l, { order: "section_id" })')).toBe(false);
		// shorthand: judged by the function's own binding
		const shorthand = '(l, { limit, offset })';
		expect(namesBound(shorthand, 'function f(limit: number) {')).toBe(false);
		expect(namesBound(shorthand, 'const limit = args.sqo.limit ?? 500;')).toBe(false);
		expect(namesBound(shorthand, 'const limit = clampClientLimit(raw, "x");')).toBe(true);
		expect(namesBound(shorthand, 'const limit = PAGE;', 'const PAGE = 20;')).toBe(true);
		expect(namesBound(shorthand, 'let limit = 20; limit = opts.limit;')).toBe(false);
		expect(namesBound(shorthand, 'let limit = 20; if (limit === 3) {}')).toBe(true);
	});
});
