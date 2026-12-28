/**
 * ReDoS LINT — every regular expression the server tree compiles is PROVEN
 * free of super-linear backtracking, or is named here with a reason and a
 * timing proof (RC deep audit W3, the G2 class: "no request may cost
 * super-linear CPU, before or after auth").
 *
 * ── WHY ──────────────────────────────────────────────────────────────────────
 * The audit found the same defect a dozen times, each a regex that looked
 * harmless: `/\s+(\*)/g` in the search tokenizer, `[ws]+$` in the match trim,
 * `\s*["']?\s*` in svg_safety, `\S+\.jpg"` over an 8 MB envelope, the RDF
 * attribute reader, the auction price parsers… Each held the ONE event loop for
 * minutes on an input a user (or a remote page) could send. Fixing instances
 * did not close the class; this gate does, by construction: a NEW regex anywhere
 * in `src/` or `tools/<tool>/server/` that the checker cannot prove linear is red
 * the day it lands.
 *
 * ── THE MEASURE ──────────────────────────────────────────────────────────────
 * The census (test/helpers/regex_census.ts) finds every site by AST: regex
 * literals; `new RegExp(…)` / `RegExp(…)` / a QUALIFIED `new globalThis.RegExp(…)`;
 * the IMPLICIT compiles `.match/.search/.matchAll(<not provably a RegExp>)`;
 * and any reference to the constructor used as a VALUE (`const R = RegExp`),
 * which is a dynamic site itself. A pattern constant-folds through literals,
 * `const`s RESOLVED IN THE SCOPE OF THE SITE (a parameter or `let` that shadows
 * a same-named const elsewhere is a runtime value, RCY-375), imports,
 * `.source`, `String.raw` and joins. Each distinct pattern goes to
 * `recheck` (pinned devDependency) in AUTOMATON mode (test/helpers/redos_worker.ts):
 *  - `safe`        — proven: no ambiguity backtracking can amplify;
 *  - `vulnerable`  — a polynomial/exponential attack exists: RED;
 *  - `unknown`     — lookaround/backreference the automaton cannot model:
 *                    UNPROVEN, RED. (A pattern that only ran out of its parallel
 *                    budget is re-checked ALONE with no budget first: the
 *                    verdict never depends on how loaded the machine is.)
 * A STICKY regex is checked unanchored — the scanner loops that use `y` retry it
 * position by position, which is what that analysis models.
 * A site whose pattern does not fold (it embeds a runtime value) is DYNAMIC:
 * the checker cannot see it, so it is UNPROVEN too.
 *
 * ── THE RULE: FAIL CLOSED, SHRINK-ONLY, PROVEN EXEMPTIONS ────────────────────
 * The unproven sites of each file must equal UNPROVEN exactly, SITE BY SITE
 * (`/source/flags`, or the `new RegExp(…)` as written) — each with a reason and
 * a PROOF: the title of a REGISTERED test on a live path (no skip/todo/if/skipIf
 * ancestor, no uncalled function, not a comment — found by AST) in a REDOS_PROOF_GLOB file whose body calls assertLinear, driving the code that
 * holds that regex at N and 4N (test/helpers/linear_timing.ts). A new unproven
 * site is red (prove it, rewrite it, or add an exemption WITH its proof), even
 * when it replaces an exempted one; a stale exemption is red (drop it the same
 * commit); a proof no registered test carries is red. Every affected_tipos
 * `/regex/` a tools/<tool>/register.json ships must be proven safe (unknown =
 * unproven, as in the census) or listed in UNPROVEN_SHIPPED with its proof.
 *
 * ── HONEST LIMITS ────────────────────────────────────────────────────────────
 * Static: a regex built by a helper in ANOTHER shape (a function returning a
 * RegExp from a parameter) is a dynamic site at the `new RegExp` line, which
 * is exactly where it must be exempted. An implicit compile is recognised by
 * METHOD NAME (`.match/.search/.matchAll`), so a same-named method of a
 * non-string receiver is counted too — the strict direction. Not followed:
 * `Reflect.construct`, `Function.prototype.call/apply` on a String method, and an
 * imported regex's `.source`. `publication/*` (isolated daemon packages with
 * their own suites) and the browser `client/` are out of scope.
 */

import { describe, expect, test } from 'bun:test';
import { availableParallelism, loadavg } from 'node:os';
import { join } from 'node:path';
import type { RedosRequest, RedosVerdict } from '../helpers/redos_worker.ts';
import {
	censusOfSource,
	redosProofTexts,
	regexCensus,
	registeredTests,
	shippedTipoPatterns,
} from '../helpers/regex_census.ts';

const REPO = join(import.meta.dir, '../..');

/**
 * Per-regex checker budget for the parallel pass. A pattern that runs out of it is
 * re-checked ALONE with no budget before any verdict (see settledVerdicts): the
 * lint's answer never depends on how loaded the machine is (489c464d57 review #1).
 */
const CHECK_TIMEOUT_MS = 12_000;

/** One exempted unproven SITE: its identity, why it is acceptable, and its timing proof. */
interface Exemption {
	/** The site as the census names it: a dynamic `new RegExp(…)` as written
	 * (whitespace collapsed), or a static `/source/flags`. */
	readonly site: string;
	readonly reason: string;
	/** The title of a REGISTERED (not skipped) test in a REDOS_PROOF_GLOB file that calls assertLinear. */
	readonly proof: string;
}

/**
 * The unproven regex SITES each file may keep — per site, never a per-file count:
 * replacing an exempted site with a new unproven one is red (489c464d57 review #5).
 * Shrink-only.
 */
const UNPROVEN: Readonly<Record<string, readonly Exemption[]>> = {
	'src/core/install/host/production/address_claims.ts': [
		{
			site: 'new RegExp(`^${body}$`)',
			reason:
				'globRegExp turns an nginx include glob (root-owned `nginx -T` output) into ^…$; `*` → [^/]*, ' +
				'never crossing `/`, tested against filesystem paths. Polynomial only in the glob STAR count.',
			proof: 'ReDoS proof: address_claims nginx include glob',
		},
	],
	'src/core/install/instance_name.ts': [
		{
			site: "new RegExp( `^(?!(?:${RESERVED_INSTANCE_NAMES.join('|')})$)[a-z][a-z0-9_]{0,27}$`, )",
			reason:
				'INSTANCE_PATTERN is built from RESERVED_INSTANCE_NAMES (a reserved-name lookahead), anchored, ' +
				'body bounded {0,27}: a long name fails at the bound. Exported RegExp (its .source is operator text).',
			proof: 'ReDoS proof: instance_name INSTANCE_PATTERN',
		},
	],
	'src/core/publication_host/kit.ts': [
		{
			site: "new RegExp(shValue(installSh, 'KIT_PATH_RE'))",
			reason:
				'KIT_PATH_RE / KIT_DOT_SEGMENT_RE are read from the SHIPPED publication/host_agent/deploy/install.sh ' +
				'(the one grammar both sides enforce), never from request or stored data.',
			proof: 'ReDoS proof: kit install.sh path grammar',
		},
		{
			site: "new RegExp(shValue(installSh, 'KIT_DOT_SEGMENT_RE'))",
			reason:
				'KIT_PATH_RE / KIT_DOT_SEGMENT_RE are read from the SHIPPED publication/host_agent/deploy/install.sh ' +
				'(the one grammar both sides enforce), never from request or stored data.',
			proof: 'ReDoS proof: kit install.sh path grammar',
		},
	],
	'src/core/resolve/html_text.ts': [
		{
			site: "new RegExp(keep.length === 0 ? '<' : `<(?!\\\\/?(?:${keep.join('|')})\\\\b)`, 'iy')",
			reason:
				'stripTagsExcept opener `<(?!\\/?(?:keep…)\\b)` (sticky): keep names validated [a-z][a-z0-9]*; the ' +
				'bounded lookahead is tried once per `<`, htmlTags owns the linear walk.',
			proof: 'html_text.ts: the stripTagsExcept keep-list opener scales linearly',
		},
	],
	'src/core/resolve/tr_mark_scan.ts': [
		{
			site: "new RegExp(source, 'y')",
			reason:
				'markShape sticky head: a literal type alternation, every quantifier bounded ({n,6}).',
			proof: 'tr_mark_scan.ts: the markShape head regex scales linearly',
		},
	],
	'src/core/section/record/append_merge.ts': [
		{
			site: "new RegExp( `\\\\[\\\\/?(?:${TAG_FAMILIES.join('|')})-[a-z]-[0-9]{0,6}(\\\\]|-)`, 'g', )",
			reason:
				'BRACKET_TAG_HEAD (from the TAG_WIDTHS keys) and the TC_PATTERN.source copy: literal ' +
				'alternations, bounded quantifiers.',
			proof: 'append_merge.ts: the bracket-tag head and the TC detector scale linearly',
		},
		{
			site: 'new RegExp(TC_PATTERN.source)',
			reason:
				'BRACKET_TAG_HEAD (from the TAG_WIDTHS keys) and the TC_PATTERN.source copy: literal ' +
				'alternations, bounded quantifiers.',
			proof: 'append_merge.ts: the bracket-tag head and the TC detector scale linearly',
		},
	],
	'src/core/security/html_scan.ts': [
		{
			site: "new RegExp(`</${name}(?=[\\\\t\\\\n\\\\f\\\\r />])`, 'gi')",
			reason:
				'closingTextTag: `name` is one of the fixed HTML text elements (title, textarea, style…), a literal ' +
				'with one lookahead character: every attempt fails or matches at a fixed length.',
			proof: 'html_scan.ts: the attribute grammar and the text element end tag scale linearly',
		},
		{
			site: '/([^\\t\\n\\f\\r />][^\\t\\n\\f\\r />=]*)(?:[\\t\\n\\f\\r ]*=[\\t\\n\\f\\r ]*(?:"([^"]*)"|\'([^\']*)\'|([^\\t\\n\\f\\r >"\'][^\\t\\n\\f\\r >]*)|(?=>)|(["\'])))?/y',
			reason:
				'One attribute of an open tag, sticky: the classes on both sides of `=` exclude each other, so a ' +
				'missing value gives back one run of blanks, once per name. The checker cannot follow the lookahead.',
			proof: 'html_scan.ts: the attribute grammar and the text element end tag scale linearly',
		},
	],
	'src/core/tools/tipo_match.ts': [
		{
			site: 'new RegExp(delimited[1] as string, delimited[2])',
			reason:
				'The pattern IS data: an admin-authored affected_tipos `/regex/flags` (PHP preg_match parity), ' +
				'tested against a tipo (a short id); every pattern the repo ships is timed.',
			proof: 'tipo_match.ts: compiled affected_tipos patterns scale linearly',
		},
	],
	'src/core/update/image_registries.ts': [
		{
			site: 'new RegExp(value)',
			reason:
				'identityProblems only COMPILES the operator identity_regexp to validate it (a SyntaxError is the ' +
				'refusal); the compiled pattern is never run here.',
			proof: 'ReDoS proof: image_registries identity regexp compile',
		},
	],
	'src/diffusion/targets/mediastore/media_copy.ts': [
		{
			site: "new RegExp( `\\\\.(?:${[...MEDIA_WORKING_FILE_EXTENSIONS, ...MEDIA_ACTIVE_DOCUMENT_EXTENSIONS].join('|')}|${MEDIA_SCRIPT_DENY_PATTERN})$`, 'i', )",
			reason:
				'HARDENING_DENIED (an extension alternation from constants) and Rule B (the runtime quality list, ' +
				'may hold `/`), both anchored.',
			proof: 'media_copy.ts: the hardening denial and the Rule B classifier scale linearly',
		},
		{
			site: 'new RegExp(`^(?:${ruleBPathPattern(allowed)})`)',
			reason:
				'Rule B as generated for the web server (protection.ts ruleBPathPattern over the runtime quality ' +
				'list): anchored; each crossable segment is a fixed-literal lookahead then `[^/.][^/]*/`, so a ' +
				'segment is consumed one way only (Z6, RCZ-271).',
			proof: 'media_copy.ts: the hardening denial and the Rule B classifier scale linearly',
		},
	],
	'src/core/media/protection.ts': [
		{
			site: 'new RegExp(`^(?:${ruleBRefusedAlternation()})$`)',
			reason:
				'Rule B refused segment names (case-classed master tiers + `deleted`, config-derived): an ' +
				'anchored literal alternation, tested per path segment. The ONE compile (the copy ' +
				'locator, the media_copy classifier and the public-gate probe share it).',
			proof:
				'protection.ts: the refused-segment matcher and the copy_scope quality locator scale linearly',
		},
	],
};

/**
 * Shipped affected_tipos `/regex/` entries the automaton cannot prove (same law
 * as UNPROVEN: per site, with a reason and a registered timing proof; stale = red).
 */
const UNPROVEN_SHIPPED: readonly Exemption[] = [
	{
		site: '/^(?!localontology0)[a-z]+0$/',
		reason:
			'tool_ontology excludes the local-ontology root by a negative lookahead, which recheck ' +
			'reports unsupported; the lookahead is a fixed literal at ^, the rest one bounded class run',
		proof: 'tipo_match.ts: compiled affected_tipos patterns scale linearly',
	},
];

/**
 * Worker-pool size: the cores NOT already busy (load average), at most 8, at least 1.
 * A smaller pool on a loaded host only makes the pass slower — the verdict is settled
 * serially for whatever times out (settledVerdicts), so it cannot change the answer.
 */
function poolSizeFor(jobs: number): number {
	const idle = availableParallelism() - 1 - Math.ceil(loadavg()[0] ?? 0);
	return Math.max(1, Math.min(8, idle, jobs));
}

/**
 * The outer wall clock of ONE no-budget re-check. recheck's own budget is off
 * there (null) so the verdict does not depend on machine load; this bound is
 * only the backstop against a checker that never returns. Generous (a starved
 * pattern settles in well under a second alone); on expiry the worker is
 * terminated and that site is UNPROVEN, named with its verdict detail.
 */
const SETTLE_WALL_MS = 120_000;

/** One request on `worker`, raced against `wallMs` (null = no wall); undefined = the wall expired. */
function checkOne(
	worker: Worker,
	request: RedosRequest,
	wallMs: number | null,
): Promise<RedosVerdict | undefined> {
	return new Promise<RedosVerdict | undefined>((resolve, reject) => {
		const timer = wallMs === null ? undefined : setTimeout(() => resolve(undefined), wallMs);
		worker.onmessage = (event: MessageEvent<RedosVerdict>) => {
			clearTimeout(timer);
			resolve(event.data);
		};
		worker.onerror = (event) => {
			clearTimeout(timer);
			reject(new Error(`redos worker failed: ${event.message}`));
		};
		worker.postMessage(request);
	});
}

/**
 * Check `requests` on a pool of `poolSize` workers; verdicts by id. With
 * `wallMs`, a request that does not answer in time is `unknown` (the worker is
 * terminated and replaced for the rest of the queue).
 */
async function checkAll(
	requests: readonly RedosRequest[],
	poolSize = poolSizeFor(requests.length),
	wallMs: number | null = null,
): Promise<Map<number, RedosVerdict>> {
	const verdicts = new Map<number, RedosVerdict>();
	const queue = [...requests];
	const spawn = () => new Worker(new URL('../helpers/redos_worker.ts', import.meta.url).href);
	const runWorker = async (): Promise<void> => {
		let worker = spawn();
		try {
			for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
				const verdict = await checkOne(worker, next, wallMs);
				if (verdict !== undefined) {
					verdicts.set(next.id, verdict);
					continue;
				}
				verdicts.set(next.id, {
					id: next.id,
					status: 'unknown',
					detail: `wall clock ${wallMs} ms expired on the no-budget re-check`,
				});
				worker.terminate();
				worker = spawn();
			}
		} finally {
			worker.terminate();
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, poolSize) }, runWorker));
	return verdicts;
}

/**
 * The verdicts, independent of machine load: the parallel pass first; then every
 * pattern whose ONLY problem was the clock (`unknown` / timeout) is re-checked
 * alone, one worker, with NO checker budget — bounded only by the outer
 * `wallMs` per site (SETTLE_WALL_MS), whose expiry leaves that site unproven.
 * `unsupported` (lookaround, backreference) stays unknown — that is a property
 * of the pattern, not of the machine.
 */
async function settledVerdicts(
	requests: readonly RedosRequest[],
	wallMs = SETTLE_WALL_MS,
): Promise<Map<number, RedosVerdict>> {
	const verdicts = await checkAll(requests);
	const timedOut = requests.filter((request) => {
		const verdict = verdicts.get(request.id);
		return verdict?.status === 'unknown' && verdict.detail === 'timeout';
	});
	const retried = await checkAll(
		timedOut.map((request) => ({ ...request, timeoutMs: null })),
		1,
		wallMs,
	);
	for (const [id, verdict] of retried) verdicts.set(id, verdict);
	return verdicts;
}

/** Distinct (source, flags) of the census, each with one request id. */
function distinctPatterns(statics: readonly { source: string; flags: string }[]): {
	requests: RedosRequest[];
	idOf: (source: string, flags: string) => number;
} {
	const ids = new Map<string, number>();
	const requests: RedosRequest[] = [];
	const keyOf = (source: string, flags: string) => `${flags}\u0000${source}`;
	for (const { source, flags } of statics) {
		const key = keyOf(source, flags);
		if (ids.has(key)) continue;
		ids.set(key, requests.length);
		requests.push({ id: requests.length, source, flags, timeoutMs: CHECK_TIMEOUT_MS });
	}
	return { requests, idOf: (source, flags) => ids.get(keyOf(source, flags)) as number };
}

/** Every exemption whose proof is not a registered, assertLinear-calling test in `proofFiles`. */
function unprovenProofs(
	exemptions: readonly (readonly [string, Exemption])[],
	proofFiles: readonly string[],
): string[] {
	const proven = new Set(
		proofFiles.flatMap((text) =>
			registeredTests(text)
				.filter((t) => t.assertsLinear)
				.map((t) => t.title),
		),
	);
	return exemptions
		.filter(([, exemption]) => exemption.reason.length < 20 || !proven.has(exemption.proof))
		.map(([file, exemption]) => `${file}: proof '${exemption.proof}'`);
}

const ALL_EXEMPTIONS = [
	...Object.entries(UNPROVEN).flatMap(([file, list]) =>
		list.map((exemption) => [file, exemption] as const),
	),
	...UNPROVEN_SHIPPED.map((exemption) => ['tools/<tool>/register.json', exemption] as const),
];

describe('ReDoS lint — controls (the checker and the census can fail)', () => {
	test('a known-quadratic, a known-exponential and a lookaround pattern are not proven; a linear one is', async () => {
		const verdicts = await checkAll([
			{ id: 0, source: String.raw`\s+$`, flags: '', timeoutMs: CHECK_TIMEOUT_MS },
			{ id: 1, source: '(a+)+$', flags: '', timeoutMs: CHECK_TIMEOUT_MS },
			{ id: 2, source: String.raw`\s+(?=\*)`, flags: 'g', timeoutMs: CHECK_TIMEOUT_MS },
			{ id: 3, source: String.raw`^[a-z]{1,8}-\d+$`, flags: '', timeoutMs: CHECK_TIMEOUT_MS },
			// sticky is checked UNANCHORED: a /\s+$/y driven position by position is quadratic
			{ id: 4, source: String.raw`\s+$`, flags: 'y', timeoutMs: CHECK_TIMEOUT_MS },
		]);
		expect(verdicts.get(0)?.status).toBe('vulnerable');
		expect(verdicts.get(1)?.status).toBe('vulnerable');
		expect(verdicts.get(2)?.status).not.toBe('safe');
		expect(verdicts.get(3)?.status).toBe('safe');
		expect(verdicts.get(4)?.status).toBe('vulnerable');
	}, 60_000);

	test('a pattern that only ran out of CLOCK is settled serially, never counted unproven', async () => {
		const starved = [
			{ id: 0, source: String.raw`^[a-z]{1,8}-\d+(?:\.[a-z]+)*$`, flags: '', timeoutMs: 0 },
		];
		expect((await checkAll(starved, 1)).get(0)).toMatchObject({
			status: 'unknown',
			detail: 'timeout',
		});
		expect((await settledVerdicts(starved)).get(0)?.status).toBe('safe');
	}, 120_000);

	test('the no-budget re-check has an outer wall: on expiry that site is UNPROVEN, named, and the queue goes on', async () => {
		const starved = [0, 1].map((id) => ({
			id,
			source: String.raw`^[a-z]{1,8}-\d+(?:\.[a-z]+)*$`,
			flags: '',
			timeoutMs: 0,
		}));
		// a 1 ms wall: the worker cannot even load the checker in time
		const verdicts = await settledVerdicts(starved, 1);
		for (const id of [0, 1])
			expect(verdicts.get(id)).toMatchObject({
				status: 'unknown',
				detail: 'wall clock 1 ms expired on the no-budget re-check',
			});
	}, 120_000);

	test('a proof must be a REGISTERED test on a LIVE path that times the code — no skip/todo/if ancestor, no uncalled function, not a comment', () => {
		const planted = [
			"test.skip('skipped proof', () => { assertLinear('x', (n) => n, () => 0, 1); });",
			"// test('commented proof', () => { assertLinear('x', (n) => n, () => 0, 1); });",
			"const note = 'string proof';",
			"test('untimed proof', () => { expect(1).toBe(1); });",
			"test('real proof', () => { assertLinear('x', (n) => n, () => 0, 1); });",
			"describe.skip('s', () => { test('under skip', () => { assertLinear('x', (n) => n, () => 0, 1); }); });",
			"describe.if(false)('s', () => { test('under if', () => { assertLinear('x', (n) => n, () => 0, 1); }); });",
			"describe.todo('s', () => { test('under todo', () => { assertLinear('x', (n) => n, () => 0, 1); }); });",
			"describe.skipIf(true)('s', () => { test('under skipIf', () => { assertLinear('x', (n) => n, () => 0, 1); }); });",
			"function never() { test('never called', () => { assertLinear('x', (n) => n, () => 0, 1); }); }",
			"if (false) { test('under a branch', () => { assertLinear('x', (n) => n, () => 0, 1); }); }",
			"describe('d', () => { describe('e', () => { test('nested real proof', () => { assertLinear('x', (n) => n, () => 0, 1); }); }); });",
		].join('\n');
		const exemption = (proof: string) =>
			['control.ts', { site: 's', reason: 'a planted control reason', proof }] as const;
		expect(
			unprovenProofs(
				[
					'skipped proof',
					'commented proof',
					'string proof',
					'untimed proof',
					'real proof',
					'under skip',
					'under if',
					'under todo',
					'under skipIf',
					'never called',
					'under a branch',
					'nested real proof',
				].map(exemption),
				[planted],
			),
		).toEqual([
			"control.ts: proof 'skipped proof'",
			"control.ts: proof 'commented proof'",
			"control.ts: proof 'string proof'",
			"control.ts: proof 'untimed proof'",
			"control.ts: proof 'under skip'",
			"control.ts: proof 'under if'",
			"control.ts: proof 'under todo'",
			"control.ts: proof 'under skipIf'",
			"control.ts: proof 'never called'",
			"control.ts: proof 'under a branch'",
		]);
	});

	test('the census folds constants and keeps runtime-built patterns dynamic, named as written', () => {
		const census = censusOfSource(
			'control.ts',
			[
				"const UNIT = 'mm';",
				'const A = /x+y/g;',
				'const B = new RegExp(`^\\\\d+${UNIT}$`, "i");',
				'const C = new RegExp(String.raw`\\s` + A.source);',
				'function d(name: string) { return new RegExp(`^${name}=`); }',
			].join('\n'),
		);
		expect(census.statics.map((site) => [site.source, site.flags, site.kind])).toEqual([
			['x+y', 'g', 'literal'],
			[String.raw`^\d+mm$`, 'i', 'folded'],
			[String.raw`\sx+y`, '', 'folded'],
		]);
		expect(census.dynamics.map((site) => [site.line, site.expression])).toEqual([
			[5, 'new RegExp(`^${name}=`)'],
		]);
	});

	test('a name resolves to the binding VISIBLE at the site, and implicit / qualified / aliased compiles are sites (RCY-375)', () => {
		const census = censusOfSource(
			'control.ts',
			[
				// 1-2: a parameter SHADOWING another function's same-named const is a runtime value
				"function a() { const pat = 'abc'; return pat; }",
				'export function b(pat: string, s: string) { return new RegExp(pat).test(s); }',
				// 3: String#match / #search / #matchAll compile a non-RegExp argument
				'export function c(q: string, s: string) { return s.match(q) ?? s.search(q); }',
				// 4: a qualified constructor
				'export function d(q: string) { return new globalThis.RegExp(q); }',
				// 5: an ALIASED constructor: the alias itself is the site
				'const R = RegExp; export function e(q: string) { return new R(q); }',
				// 6: a typed RegExp / a regex literal / a static string: no dynamic site
				"export function f(s: string, re: RegExp) { return s.match(re) ?? s.search(/x/) ?? [...s.matchAll('a+')]; }",
				// 7: a LOCAL const still folds (scope-aware, not scope-blind)
				"function g() { const P = 'k'; return new RegExp(P); }",
				// 8: a factory DECLARED `: RegExp` is not an implicit compile
				'const make = (): RegExp => /m/g; export function h(s: string) { return s.matchAll(make()); }',
				// 9: a let is never folded, even when initialised
				"export function i() { let L = 'z'; return new RegExp(L); }",
			].join('\n'),
		);
		expect(census.statics.map((site) => [site.line, site.source, site.flags, site.kind])).toEqual([
			[6, 'x', '', 'literal'],
			[6, 'a+', 'g', 'implicit'],
			[7, 'k', '', 'folded'],
			[8, 'm', 'g', 'literal'],
		]);
		expect(census.dynamics.map((site) => [site.line, site.expression])).toEqual([
			[2, 'new RegExp(pat)'],
			[3, 's.match(q)'],
			[3, 's.search(q)'],
			[4, 'new globalThis.RegExp(q)'],
			[5, 'R = RegExp'],
			[9, 'new RegExp(L)'],
		]);
	});
});

describe('ReDoS lint — the server tree', () => {
	test('every unproven regex SITE is an exemption with a timing proof, and every exemption is live', async () => {
		const census = regexCensus(REPO);
		expect(census.statics.length).toBeGreaterThan(500); // the census did not go blind
		const { requests, idOf } = distinctPatterns(census.statics);
		const verdicts = await settledVerdicts(requests);

		// Unproven sites per file, by identity: `/source/flags` (static) or the
		// construction as written (dynamic).
		const unprovenByFile = new Map<string, { site: string; line: string }[]>();
		const note = (file: string, site: string, line: string) =>
			unprovenByFile.set(file, [...(unprovenByFile.get(file) ?? []), { site, line }]);
		for (const site of census.statics) {
			const verdict = verdicts.get(idOf(site.source, site.flags));
			if (verdict?.status === 'safe') continue;
			note(
				site.file,
				`/${site.source}/${site.flags}`,
				`${site.file}:${site.line} /${site.source.slice(0, 90)}/${site.flags} — ${verdict?.status ?? 'unchecked'} ${verdict?.detail ?? ''}`,
			);
		}
		for (const site of census.dynamics)
			note(
				site.file,
				site.expression,
				`${site.file}:${site.line} ${site.expression.slice(0, 120)} — dynamic`,
			);

		const mismatches: string[] = [];
		for (const file of new Set([...unprovenByFile.keys(), ...Object.keys(UNPROVEN)])) {
			const unexempted = [...(UNPROVEN[file] ?? [])].map((exemption) => exemption.site);
			for (const { site, line } of unprovenByFile.get(file) ?? []) {
				const at = unexempted.indexOf(site);
				if (at === -1) mismatches.push(`UNPROVEN, not exempted: ${line}`);
				else unexempted.splice(at, 1);
			}
			for (const site of unexempted)
				mismatches.push(`STALE exemption: ${file} ${site} is no longer an unproven site`);
		}
		expect(mismatches).toEqual([]);
	}, 1200_000);

	test('every exemption names a reason and a registered timing proof', () => {
		const proofFiles = redosProofTexts(REPO);
		expect(proofFiles.length).toBeGreaterThan(1);
		expect(ALL_EXEMPTIONS.length).toBeGreaterThan(0);
		expect(unprovenProofs(ALL_EXEMPTIONS, proofFiles)).toEqual([]);
	});

	test('every affected_tipos pattern a tool registration ships is PROVEN safe (they run at runtime)', async () => {
		const shipped = shippedTipoPatterns(REPO);
		expect(shipped.length).toBeGreaterThanOrEqual(2);
		const requests = shipped.map((pattern, id) => {
			const delimited = /^\/(.+)\/([a-z]*)$/s.exec(pattern) as RegExpExecArray;
			return {
				id,
				source: delimited[1] as string,
				flags: delimited[2] as string,
				timeoutMs: CHECK_TIMEOUT_MS,
			};
		});
		const verdicts = await settledVerdicts(requests);
		// the same law as the census: only a PROOF passes — vulnerable, unsupported
		// (lookaround/backreference) and an expired wall are all unproven, red unless
		// UNPROVEN_SHIPPED lists that pattern (its proof is checked with the rest)
		const unproven = shipped
			.map((pattern, id) => ({ pattern, verdict: verdicts.get(id) }))
			.filter(({ verdict }) => verdict?.status !== 'safe')
			.map(({ pattern, verdict }) => ({
				pattern,
				line: `${pattern} — ${verdict?.status ?? 'unchecked'} ${verdict?.detail ?? ''}`,
			}));
		const unexempted = UNPROVEN_SHIPPED.map((exemption) => exemption.site);
		const mismatches: string[] = [];
		for (const { pattern, line } of unproven) {
			const at = unexempted.indexOf(pattern);
			if (at === -1) mismatches.push(`UNPROVEN, not exempted: ${line}`);
			else unexempted.splice(at, 1);
		}
		for (const site of unexempted)
			mismatches.push(`STALE exemption: ${site} is no longer an unproven shipped pattern`);
		expect(mismatches).toEqual([]);
	}, 300_000);
});
