/**
 * PEER BOOT CLOSURE TRIPWIRE (plan Q2.1/Q2.3/Q2.6; audit P3-24, owned by the
 * code-quality program): core reaches a PEER only through `<peer>/api/`, and only
 * lazily.
 *
 * THE INVARIANT. `ai`, `diffusion` and `external` are PEERS of core. Their imports
 * point peer → core, and core reaches them only by an `import()` of their facade
 * (CONVENTIONS §2 rationale 2). So the STATIC import closure of the boot holds NO
 * peer module. The boot's roots are:
 *   - the server entry (`src/server.ts`);
 *   - the write-process boot (`src/write_process_boot.ts`);
 *   - every module of `src/core/**` (the boot warm-up evaluates them all);
 *   - every `tools/<tool>/server/index.ts` (the tool loader imports each at boot).
 * Before this gate the closure held 48 of 60 `src/ai` files and all 16
 * `src/external` internals.
 *
 * WHAT COUNTS AS STATIC:
 *   - an `import` / `export … from` that loads at runtime (type-only imports are
 *     erased and reach nothing);
 *   - an `import()` / `require()` evaluated with its module: a top-level
 *     `await import()`, or one inside an IIFE, a Promise executor, a
 *     `.then` / `queueMicrotask` / `setTimeout` callback or a synchronous
 *     iteration callback (`.forEach`, `.map`, `Array.from`) at module scope
 *     (door_census `eager`).
 * An `import()` inside a function body is the sanctioned lazy seam. KNOWN
 * LIMIT of the READING: an inline callback handed to any other function (a
 * registration such as `on('save', cb)`) and a module-scope call of a NAMED
 * local function are judged deferred. The warm-up's own EVALUATION is measured
 * too (below), so a peer loaded through such a shape at evaluation is still red.
 * OUT OF SCOPE: the boot FUNCTIONS the entries run after evaluation
 * (`startServer`, `registerWriteProcessHooks`) are boot orchestration: their
 * switch-gated loads are judged by the outcome legs, not by this closure.
 *
 * TWO REASONED EXCEPTIONS, each a table below, each proved still reached (a stale
 * entry is red):
 *   - a PEER LEAF: a module under `<peer>/api/` that the boot may import
 *     statically because its own closure loads no peer module but other leaves;
 *   - an ACCEPTED FACADE: a peer feature every install runs, whose closure the
 *     boot evaluates on purpose (tool_export's export engine).
 *
 * An ACCEPTED FACADE's closure is still judged for OTHER peers, and a boot-time
 * `import()` whose specifier is computed fails closed (its target is unreadable).
 *
 * BEYOND THE STATIC CLOSURE, measured as outcomes:
 *   - With RAG off, no dd_rag_api action calls the peer loader (a counting
 *     loader, positive control with RAG on). With RAG and the assistant off, a
 *     child process runs every dd_rag_api and dd_mcp_api action, the capability
 *     flags, the write process's RAG registration and the boot's reconcile
 *     registration, then reads the loaded-module registry: no AI module but the
 *     leaves and the PINNED RAG reconcile definition, which constructs no SQL
 *     client at module scope.
 *   - The boot warm plan (`core/api/peer_warm_set.ts`), read AND evaluated in a
 *     child process exactly as the warm-up runs it: with every switch off, it
 *     evaluates exactly a PINNED AI set (the always-warmed identify facade's
 *     closure, shrink-only until plan Q2.4), nothing RAG alone needs, and no
 *     diffusion module. `warmCoreModuleGraph` imports exactly what a
 *     one-argument `bootWarmPlan` call (the live switches) returned (AST,
 *     planted red).
 *
 * Corpus: `engineServerFiles()` (src/** + tools/<tool>/server/**), floored and
 * proved ⊇ the git index. Each peer's own population is floored too, so a walk
 * that lost a peer cannot pass as "no peer in the closure". Built on the F1
 * census toolkit (test/helpers/door_census.ts). It overlaps diffusion_boundaries
 * rule (c) for diffusion (that gate also forbids a static import that a type
 * would not need); this one is the measured closure across every peer.
 */

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { walkAst } from '../helpers/ast_walk.ts';
import {
	type AstNode,
	type EdgeKind,
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	exemption,
	exemptionTable,
	isEngineServerPath,
	type PlantedCase,
	parseLinks,
	parseProgram,
	plantedMismatches,
	REPO_ROOT,
	resolveSpecifier,
	staleExemptions,
	trackedEngineFiles,
	trackedGap,
} from '../helpers/door_census.ts';

/** The peer subsystems of core (CONVENTIONS §2 rationale 2). */
const PEERS = ['src/ai/', 'src/diffusion/', 'src/external/'] as const;

/** Anti-vacuity floors per peer: far below the measured trees (60 / 92 / 19 on 2026-12-20). */
const PEER_FLOORS: Readonly<Record<(typeof PEERS)[number], number>> = {
	'src/ai/': 40,
	'src/diffusion/': 60,
	'src/external/': 12,
};

/** The boot entries beside `src/core/**`: the server and the write-process boot. */
const BOOT_ENTRIES = ['src/server.ts', 'src/write_process_boot.ts'] as const;

/** Every module of core is a root: the boot warm-up evaluates the whole `src/core` tree. */
const CORE_ROOT = 'src/core/';

/**
 * Every tool's server entry is a root too: the serving boot's `startToolBootHooks`
 * runs the tool loader (core/tools/loader.ts scanRoots), which imports EVERY
 * `tools/<tool>/server/index.ts` before the first request. The loader's specifier
 * is computed, so the graph cannot follow it; the roots name its convention instead.
 */
const TOOL_ENTRY = /^tools\/[^/]+\/server\/index\.ts$/;

/** The peer leaves the boot may import statically — each proved a leaf below. */
const PEER_LEAVES = exemptionTable([
	exemption({
		key: 'src/ai/api/settings.ts',
		reason:
			'The AI switches (DEDALO_RAG_ENABLED, DEDALO_AGENT_HTTP_ENABLED, the image layer settings) must be read BEFORE the AI facade is imported, so a disabled peer refuses with its typed code and never evaluates; it imports only src/config.',
		finding: 'Q2.2',
	}),
	exemption({
		key: 'src/ai/api/capabilities.ts',
		reason:
			'The AI capability flags are read on every page load (the environment payload) and by every tool listing, whatever is enabled; computed from configuration only, they load the model catalog lazily and only with the assistant switch on.',
		finding: 'Q2.2',
	}),
	exemption({
		key: 'src/external/api/publish.ts',
		reason:
			'The api_config publication shaper is called synchronously on the hot read path by the structure-context echo and the parsed request_config, so it cannot be lazy; it is a pure function that imports no other external module at runtime.',
		finding: 'Q2.5',
	}),
]);

/**
 * Facades whose WHOLE closure the boot may evaluate: a peer feature every install
 * runs, so evaluating it at boot is the warm-up working, not a leak. The closure
 * is accepted, not traversed (what lies behind it is the facade's business); the
 * facade itself must stay under `<peer>/api/` and still be reached (stale = red).
 */
const BOOT_ACCEPTED_FACADES = exemptionTable([
	exemption({
		key: 'src/diffusion/api/export.ts',
		reason:
			'tool_export is the export every install offers (no enable switch; the diffusion export engine IS its body), and the tool loader evaluates every tool server entry at boot, so the export engine is evaluated serially at boot exactly like core.',
		finding: 'Q2.1',
	}),
]);

/** The edge kinds a module evaluation follows unconditionally. */
const STATIC_KINDS: ReadonlySet<EdgeKind> = new Set(['static', 'reexport']);

/** The peer a repo path belongs to, or null. */
function peerOf(file: string): string | null {
	return PEERS.find((peer) => file.startsWith(peer)) ?? null;
}

/** file → the files it loads when it is EVALUATED (static, re-export, eager `import()`). */
function evaluationGraph(sources: ReadonlyMap<string, string>): Map<string, string[]> {
	return evaluation(sources).graph;
}

/**
 * The evaluation graph AND, per file, the lines of its boot-time loads whose
 * specifier is not a literal (door_census `opaqueEager`): what such a load
 * reaches cannot be read, so the judge fails closed on it.
 */
function evaluation(sources: ReadonlyMap<string, string>): {
	graph: Map<string, string[]>;
	opaqueEager: Map<string, number[]>;
} {
	const graph = new Map<string, string[]>();
	const opaqueEager = new Map<string, number[]>();
	for (const [file, source] of sources) {
		const targets: string[] = [];
		const links = parseLinks(file, source);
		if (links.opaqueEager.length > 0) opaqueEager.set(file, links.opaqueEager);
		for (const edge of links.edges) {
			if (!STATIC_KINDS.has(edge.kind) && edge.eager !== true) continue;
			const to = resolveSpecifier(file, edge.specifier, sources);
			if (to !== null) targets.push(to);
		}
		graph.set(file, targets);
	}
	return { graph, opaqueEager };
}

/**
 * The closure from `roots`, each reached file mapped to the file that first reached
 * it. A file of `stop` is reached but not expanded.
 */
function closureOf(
	graph: ReadonlyMap<string, string[]>,
	roots: readonly string[],
	stop: ReadonlySet<string> = new Set(),
) {
	const via = new Map<string, string | null>(roots.map((root) => [root, null]));
	const pending = [...roots];
	while (pending.length > 0) {
		const node = pending.pop() as string;
		if (stop.has(node)) continue;
		for (const to of graph.get(node) ?? []) {
			if (via.has(to)) continue;
			via.set(to, node);
			pending.push(to);
		}
	}
	return via;
}

/** The import chain from a root to `file` (for the failure message). */
function chainTo(via: ReadonlyMap<string, string | null>, file: string): string {
	const chain = [file];
	let at = via.get(file) ?? null;
	while (at !== null && chain.length < 40) {
		chain.push(at);
		at = via.get(at) ?? null;
	}
	return chain.reverse().join(' → ');
}

interface ClosureVerdict {
	/** Peer modules in the boot closure that are not proved leaves (with their chain). */
	internals: string[];
	/** Leaves that are not leaves: outside `<peer>/api/`, or loading another peer module. */
	leafViolations: string[];
	/** The leaves the boot closure actually holds. */
	reachedLeaves: string[];
	/** The accepted facades the boot closure actually holds. */
	reachedAccepted: string[];
}

/** THE JUDGE: the boot's static closure over `sources`, against the peer rule. */
function judgeBootClosure(
	sources: ReadonlyMap<string, string>,
	leaves: ReadonlySet<string> = new Set(PEER_LEAVES.keys()),
	accepted: ReadonlySet<string> = new Set(BOOT_ACCEPTED_FACADES.keys()),
): ClosureVerdict {
	const { graph, opaqueEager } = evaluation(sources);
	const roots = [
		...BOOT_ENTRIES.filter((entry) => sources.has(entry)),
		...[...sources.keys()].filter((file) => file.startsWith(CORE_ROOT) || TOOL_ENTRY.test(file)),
	];
	const via = closureOf(graph, roots, accepted);
	const reached = [...via.keys()].filter((file) => peerOf(file) !== null);
	const internals = reached
		.filter((file) => !leaves.has(file) && !accepted.has(file))
		.sort()
		.map((file) => chainTo(via, file));
	// An accepted facade's closure is evaluated too: only its OWN peer is accepted
	// there. Any other peer module behind it is judged like one reached directly.
	const evaluated = new Set(via.keys());
	for (const facade of accepted) {
		if (!via.has(facade)) continue;
		const own = closureOf(graph, [facade]);
		for (const file of own.keys()) {
			evaluated.add(file);
			const peer = peerOf(file);
			if (peer === null || peer === peerOf(facade) || leaves.has(file)) continue;
			internals.push(`${chainTo(via, facade)} (accepted) → ${chainTo(own, file)}`);
		}
	}
	// FAIL CLOSED: a boot-time load whose target cannot be read may be a peer.
	for (const file of [...evaluated].sort()) {
		for (const line of opaqueEager.get(file) ?? []) {
			internals.push(
				`${file}:${line}: a boot-time import() with a computed specifier (unreadable target)`,
			);
		}
	}
	const leafViolations: string[] = [];
	for (const facade of accepted) {
		const peer = peerOf(facade);
		if (peer === null || !facade.startsWith(`${peer}api/`)) {
			leafViolations.push(`${facade}: an accepted facade lives under <peer>/api/`);
		}
	}
	for (const leaf of leaves) {
		const peer = peerOf(leaf);
		if (peer === null || !leaf.startsWith(`${peer}api/`)) {
			leafViolations.push(`${leaf}: a peer leaf lives under <peer>/api/`);
			continue;
		}
		// A leaf may load another proved leaf (capabilities → settings), nothing else of a peer.
		const own = closureOf(graph, [leaf]);
		for (const file of own.keys()) {
			if (file !== leaf && peerOf(file) !== null && !leaves.has(file)) {
				leafViolations.push(`${leaf} loads ${file}: ${chainTo(own, file)}`);
			}
		}
	}
	return {
		internals,
		leafViolations: leafViolations.sort(),
		reachedLeaves: reached.filter((f) => leaves.has(f)).sort(),
		reachedAccepted: reached.filter((f) => accepted.has(f)).sort(),
	};
}

/** Both legs as one finding list (for the planted runner). */
function findings(sources: ReadonlyMap<string, string>, leaves?: ReadonlySet<string>): string[] {
	const verdict = judgeBootClosure(sources, leaves);
	return [...verdict.internals, ...verdict.leafViolations];
}

const corpus = engineServerFiles();
const sources = new Map(corpus.map(({ file, source }) => [file, source]));

describe('peer boot closure (Q2.1 / P3-24): core reaches a peer only lazily, through <peer>/api/', () => {
	test('the corpus is floored and covers the git index', () => {
		expect(corpus.length).toBeGreaterThanOrEqual(ENGINE_SERVER_FLOOR);
		expect(trackedGap(corpus, trackedEngineFiles(), isEngineServerPath)).toEqual([]);
		for (const entry of BOOT_ENTRIES) expect(sources.has(entry)).toBe(true);
		for (const peer of PEERS) {
			const population = corpus.filter(({ file }) => file.startsWith(peer)).length;
			expect({ peer, population: population >= PEER_FLOORS[peer] }).toEqual({
				peer,
				population: true,
			});
		}
	});

	test('the boot static closure holds NO peer module but the proved leaves', () => {
		expect(
			judgeBootClosure(sources).internals,
			'a peer module joined the boot static closure (chain: root → … → peer file). Reach the peer through an `import()` of its <peer>/api/ facade inside the function that needs it (CONVENTIONS §2 rationale 2), or — for a synchronous, dependency-free entry — a reasoned PEER_LEAVES row',
		).toEqual([]);
	});

	test('every peer leaf IS a leaf: under <peer>/api/, loading no other module of its peer', () => {
		expect(judgeBootClosure(sources).leafViolations).toEqual([]);
	});

	test('no peer leaf and no accepted facade is stale: each is still in the boot closure', () => {
		const verdict = judgeBootClosure(sources);
		expect(staleExemptions(PEER_LEAVES, verdict.reachedLeaves)).toEqual([]);
		expect(staleExemptions(BOOT_ACCEPTED_FACADES, verdict.reachedAccepted)).toEqual([]);
	});

	test('the tool roots are real: the loader convention names tool entries in the corpus', () => {
		expect([...sources.keys()].filter((file) => TOOL_ENTRY.test(file)).length).toBeGreaterThan(20);
	});

	test('POSITIVE CONTROLS: the judge goes red on every way a peer can join the boot', () => {
		const cases: PlantedCase[] = [
			{
				name: 'a lazy facade import inside a function stays clean',
				files: {
					'src/core/x.ts': "export async function f() { return import('../ai/api/rag.ts'); }",
					'src/ai/api/rag.ts': "export * from '../rag/api.ts';",
					'src/ai/rag/api.ts': 'export const a = 1;',
				},
				expect: 'clean',
			},
			{
				name: 'a type-only import of a peer internal stays clean (erased)',
				files: {
					'src/core/x.ts':
						"import type { A } from '../ai/rag/api.ts'; export const x: A | null = null;",
					'src/ai/rag/api.ts': 'export type A = number;',
				},
				expect: 'clean',
			},
			{
				name: 'a static import of a peer internal from core is red',
				files: {
					'src/core/x.ts': "import { a } from '../ai/rag/vector_store.ts'; export const b = a;",
					'src/ai/rag/vector_store.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'a static import of a facade (not a leaf) is red — the facade loads its internals',
				files: {
					'src/core/x.ts': "import { a } from '../external/api/index.ts'; export const b = a;",
					'src/external/api/index.ts': "export { a } from '../transport.ts';",
					'src/external/transport.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'a top-level await import() is static (red)',
				files: {
					'src/core/x.ts': "const m = await import('../ai/api/rag.ts'); export const b = m;",
					'src/ai/api/rag.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'a static class field initializer import() is evaluated at load (red)',
				files: {
					'src/core/x.ts': "export class C { static m = import('../diffusion/api/actions.ts'); }",
					'src/diffusion/api/actions.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'the server entry is a root too (red)',
				files: {
					'src/server.ts': "import { a } from './external/transport.ts'; export const b = a;",
					'src/external/transport.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'reached through a non-peer hop (src/config) is still red',
				files: {
					'src/core/x.ts': "import { a } from '../config/y.ts'; export const b = a;",
					'src/config/y.ts': "export { a } from '../ai/rag/vector_store.ts';",
					'src/ai/rag/vector_store.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'a declared leaf that loads an internal of its peer is red',
				files: {
					'src/core/x.ts': "import { s } from '../ai/api/settings.ts'; export const b = s;",
					'src/ai/api/settings.ts':
						"import { p } from '../rag/vector_store.ts'; export const s = p;",
					'src/ai/rag/vector_store.ts': 'export const p = 1;',
				},
				expect: 'red',
			},
			{
				name: 'an import() in an IIFE at module scope runs at load (red)',
				files: {
					'src/core/x.ts': "void (async () => { await import('../ai/api/rag.ts'); })();",
					'src/ai/api/rag.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'an import() in a top-level .then callback runs at load (red)',
				files: {
					'src/core/x.ts': "Promise.resolve().then(() => import('../ai/rag/vector_store.ts'));",
					'src/ai/rag/vector_store.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'an import() in a queueMicrotask callback at module scope runs at load (red)',
				files: {
					'src/core/x.ts': "queueMicrotask(() => { void import('../ai/api/rag.ts'); });",
					'src/ai/api/rag.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'a CAST callback of a module-scope .then runs at load (red)',
				files: {
					'src/core/x.ts': "Promise.resolve().then((() => import('../ai/api/rag.ts')) as never);",
					'src/ai/api/rag.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'an OPTIONAL module-scope .then runs its callback at load (red)',
				files: {
					'src/core/x.ts':
						"declare const ready: Promise<void> | undefined; ready?.then(() => import('../ai/api/rag.ts'));",
					'src/ai/api/rag.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'an inline function invoked by .call at module scope runs at load (red)',
				files: {
					'src/core/x.ts': "(function () { void import('../ai/api/rag.ts'); }).call(null);",
					'src/ai/api/rag.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'a setInterval callback at module scope runs at load (red)',
				files: {
					'src/core/x.ts': "setInterval(() => { void import('../ai/api/rag.ts'); }, 1);",
					'src/ai/api/rag.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'an accepted facade whose closure reaches ANOTHER peer is red',
				files: {
					'tools/tool_zz/server/index.ts':
						"import { a } from '../../../src/diffusion/api/export.ts'; export const b = a;",
					'src/diffusion/api/export.ts': "export { a } from '../export/index.ts';",
					'src/diffusion/export/index.ts':
						"import { q } from '../../ai/rag/vector_store.ts'; export const a = q;",
					'src/ai/rag/vector_store.ts': 'export const q = 1;',
				},
				expect: 'red',
			},
			{
				name: 'a module-scope import() with a computed specifier fails closed (red)',
				files: {
					'src/core/x.ts': "const s = '../ai/api/' + 'rag.ts'; await import(s);",
				},
				expect: 'red',
			},
			{
				name: 'a computed import() inside a function is a lazy seam (clean)',
				files: {
					'src/core/x.ts': 'export async function f(s: string) { return import(s); }',
				},
				expect: 'clean',
			},
			{
				name: 'an import() in a Promise executor at module scope runs at load (red)',
				files: {
					'src/core/x.ts':
						"export const p = new Promise((resolve) => resolve(import('../ai/rag/vector_store.ts')));",
					'src/ai/rag/vector_store.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'an import() in a forEach callback at module scope runs at load (red)',
				files: {
					'src/core/x.ts': "['x'].forEach(() => { void import('../ai/rag/vector_store.ts'); });",
					'src/ai/rag/vector_store.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'a callback REGISTERED at module scope is deferred (clean)',
				files: {
					'src/core/x.ts':
						"import { on } from './bus.ts'; on('save', () => import('../ai/api/rag.ts'));",
					'src/core/bus.ts': 'export const on = (_e: string, _f: () => unknown) => {};',
					'src/ai/api/rag.ts': 'export const a = 1;',
				},
				expect: 'clean',
			},
			{
				name: 'an IIFE inside a function body is still deferred (clean)',
				files: {
					'src/core/x.ts':
						"export function f() { (async () => { await import('../ai/api/rag.ts'); })(); }",
					'src/ai/api/rag.ts': 'export const a = 1;',
				},
				expect: 'clean',
			},
			{
				name: 'a tool server entry is a boot root: its static peer import is red',
				files: {
					'tools/tool_zz/server/index.ts':
						"import { a } from '../../../src/ai/api/rag.ts'; export const b = a;",
					'src/ai/api/rag.ts': "export { a } from '../rag/api.ts';",
					'src/ai/rag/api.ts': 'export const a = 1;',
				},
				expect: 'red',
			},
			{
				name: 'a tool helper that is not the entry is reached only through the entry (clean when unreached)',
				files: {
					'tools/tool_zz/server/lib.ts':
						"import { a } from '../../../src/ai/rag/api.ts'; export const b = a;",
					'src/ai/rag/api.ts': 'export const a = 1;',
				},
				expect: 'clean',
			},
			{
				name: 'an accepted facade is reached without its closure being judged',
				files: {
					'tools/tool_zz/server/index.ts':
						"import { a } from '../../../src/diffusion/api/export.ts'; export const b = a;",
					'src/diffusion/api/export.ts': "export { a } from '../export/index.ts';",
					'src/diffusion/export/index.ts': 'export const a = 1;',
				},
				expect: 'clean',
			},
			{
				name: 'a declared leaf may load another declared leaf',
				files: {
					'src/core/x.ts': "import { c } from '../ai/api/capabilities.ts'; export const b = c;",
					'src/ai/api/capabilities.ts': "import { s } from './settings.ts'; export const c = s;",
					'src/ai/api/settings.ts': 'export const s = 1;',
				},
				expect: 'clean',
			},
			{
				name: 'a declared leaf that reaches only core and config stays clean',
				files: {
					'src/core/x.ts': "import { s } from '../ai/api/settings.ts'; export const b = s;",
					'src/ai/api/settings.ts':
						"import { r } from '../../config/readers.ts'; export const s = r;",
					'src/config/readers.ts': 'export const r = 1;',
				},
				expect: 'clean',
			},
		];
		expect(plantedMismatches(cases, (planted) => findings(planted))).toEqual([]);
		// A leaf outside <peer>/api/ is refused whatever it imports.
		expect(
			findings(
				new Map([
					['src/core/x.ts', "import { s } from '../ai/flags.ts'; export const b = s;"],
					['src/ai/flags.ts', 'export const s = 1;'],
				]),
				new Set(['src/ai/flags.ts']),
			),
		).toEqual(['src/ai/flags.ts: a peer leaf lives under <peer>/api/']);
	});
});

describe('dd_rag_api: core table and peer bodies agree (Q2.3)', () => {
	test('the core action table names exactly the peer handler table', async () => {
		const { RAG_API_ACTIONS } = await import('../../src/core/api/handlers/dd_rag_api.ts');
		const peer = await import('../../src/ai/rag/api.ts');
		const coreActions: string[] = [...RAG_API_ACTIONS];
		expect(coreActions).toEqual(Object.keys(peer.ragApiActions));
	});

	test('with RAG off, the core shell answers exactly what the peer answers, action by action', async () => {
		const { ragApiActions: shell } = await import('../../src/core/api/handlers/dd_rag_api.ts');
		const { ragApiActions: peer } = await import('../../src/ai/rag/api.ts');
		const prior = process.env.DEDALO_RAG_ENABLED;
		process.env.DEDALO_RAG_ENABLED = 'false';
		try {
			const settle = async (run: () => Promise<unknown>) => {
				try {
					return { answer: await run() };
				} catch (error) {
					return { thrown: (error as { code?: unknown }).code ?? String(error) };
				}
			};
			const context = { requestId: 'peer-boot-closure', session: null } as never;
			const rqo = { action: 'x', options: {} } as never;
			for (const action of Object.keys(peer)) {
				const peerHandler = peer[action as keyof typeof peer] as (
					r: never,
					c: never,
				) => Promise<unknown>;
				const fromShell = await settle(() =>
					(shell[action] as (r: never, c: never) => Promise<unknown>)(rqo, context),
				);
				const fromPeer = await settle(() => peerHandler(rqo, context));
				expect({ action, ...fromShell }).toEqual({ action, ...fromPeer });
			}
		} finally {
			if (prior === undefined) delete process.env.DEDALO_RAG_ENABLED;
			else process.env.DEDALO_RAG_ENABLED = prior;
		}
	});
});

/** Run `script` in a child bun with `env` over this process's env; its last stdout line, parsed. */
function childJson(script: string, env: Readonly<Record<string, string>>): unknown {
	const dir = mkdtempSync(join(tmpdir(), 'peer-boot-'));
	try {
		const file = join(dir, 'probe.ts');
		writeFileSync(file, script);
		const run = Bun.spawnSync(['bun', 'run', file], {
			cwd: REPO_ROOT,
			env: { ...(process.env as Record<string, string>), ...env },
			// A hung child fails this gate red instead of hanging the tier.
			timeout: 60_000,
		});
		expect(run.exitCode, run.stderr.toString()).toBe(0);
		const lines = run.stdout.toString().trim().split('\n');
		return JSON.parse(lines[lines.length - 1] as string);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe('the kill-switch answers BEFORE the AI peer loads (Q2.3, measured)', () => {
	test('with RAG off no dd_rag_api action calls the peer loader; with RAG on it does', async () => {
		const { buildRagApiActions, RAG_API_ACTIONS } = await import(
			'../../src/core/api/handlers/dd_rag_api.ts'
		);
		let loads = 0;
		const sentinel = { status: 200, body: { ok: true } };
		const loader = async () => {
			loads++;
			return Object.fromEntries(RAG_API_ACTIONS.map((action) => [action, async () => sentinel]));
		};
		const actions = buildRagApiActions(loader as never);
		const context = { requestId: 'peer-boot-closure', session: null } as never;
		const rqo = { action: 'x', options: {} } as never;
		const prior = process.env.DEDALO_RAG_ENABLED;
		try {
			process.env.DEDALO_RAG_ENABLED = 'false';
			for (const action of RAG_API_ACTIONS) {
				await (actions[action] as (r: never, c: never) => Promise<unknown>)(rqo, context).catch(
					() => undefined,
				);
			}
			expect(loads).toBe(0);
			// POSITIVE CONTROL: the same table with RAG on reaches the loader every time.
			process.env.DEDALO_RAG_ENABLED = 'true';
			for (const action of RAG_API_ACTIONS) {
				expect(
					await (actions[action] as (r: never, c: never) => Promise<unknown>)(rqo, context),
				).toBe(sentinel);
			}
			expect(loads).toBe(RAG_API_ACTIONS.length);
		} finally {
			if (prior === undefined) delete process.env.DEDALO_RAG_ENABLED;
			else process.env.DEDALO_RAG_ENABLED = prior;
		}
	});

	// THE OUTCOME, in a process of its own: with RAG and the assistant off, every
	// dd_rag_api action, every dd_mcp_api action, the capability flags, the write
	// process's RAG registration and the boot's reconcile registration run, then
	// the loaded-module registry is read. DB-free: with both switches off nothing
	// here queries (each action refuses first; the registrations are in memory).
	const probe = (extra: string) => `
		const root = ${JSON.stringify(REPO_ROOT)};
		const context = { requestId: 'peer-boot-probe', session: null };
		const rqo = { action: 'x', options: {} };
		const { ragApiActions } = await import(root + '/src/core/api/handlers/dd_rag_api.ts');
		for (const handler of Object.values(ragApiActions)) await handler(rqo, context).catch(() => undefined);
		const { mcpApiActions } = await import(root + '/src/core/api/handlers/dd_mcp_api.ts');
		for (const handler of Object.values(mcpApiActions)) await handler(rqo, context).catch(() => undefined);
		await (await import(root + '/src/ai/api/capabilities.ts')).aiCapabilities();
		await (await import(root + '/src/write_process_boot.ts')).registerRagHooks();
		await (await import(root + '/src/core/reconcile/catalog.ts')).registerAllReconciles();
		${extra}
		console.log(JSON.stringify(Object.keys(require.cache)
			.filter((file) => file.startsWith(root + '/src/ai/'))
			.map((file) => file.slice(root.length + 1)).sort()));
	`;
	const OFF = { DEDALO_RAG_ENABLED: 'false', DEDALO_AGENT_HTTP_ENABLED: 'false' };

	/**
	 * The RAG reconcile DEFINITION is registered at every boot, RAG on or off (an
	 * operator sweep). Its AI closure is the one AI territory beside the leaves a
	 * RAG-off process may load for it, PINNED here (shrink-only: a module joining
	 * it is red until it is reasoned in), and it builds no SQL client.
	 */
	const RECONCILE_AI = [
		'src/ai/api/reconcile.ts',
		'src/ai/rag/config.ts',
		// config.ts judges a read error with it: one function over the core error registry.
		'src/ai/rag/read_failure.ts',
		'src/ai/rag/reconcile.ts',
	];

	test("the reconcile definition's AI closure is exactly the pinned one", () => {
		const measured = [...closureOf(evaluationGraph(sources), ['src/ai/api/reconcile.ts']).keys()]
			.filter((file) => file.startsWith('src/ai/'))
			.sort();
		expect(measured).toEqual(RECONCILE_AI);
	});

	test('switches off: every action, the flags and the registrations load no AI module but the leaves and the reconcile definition', () => {
		const loaded = childJson(probe(''), OFF) as string[];
		expect(loaded.filter((file) => !PEER_LEAVES.has(file) && !RECONCILE_AI.includes(file))).toEqual(
			[],
		);
		// Non-vacuity: the reconcile registration really ran in the child.
		expect(loaded).toContain('src/ai/api/reconcile.ts');
	});

	test('neither the reconcile closure nor the vector store builds a SQL client at module scope (Q2.4)', () => {
		for (const file of RECONCILE_AI) {
			expect({ file, builds: constructsSqlAtModuleScope(file, sources.get(file) ?? '') }).toEqual({
				file,
				builds: false,
			});
		}
		// Q2.4: vector_store.ts builds its pool lazily inside ragPool(), so a RAG-off process
		// constructs no SQL client when the always-warmed identify facade loads it.
		expect(
			constructsSqlAtModuleScope(
				'src/ai/rag/vector_store.ts',
				sources.get('src/ai/rag/vector_store.ts') ?? '',
			),
		).toBe(false);
		// Every spelling of the constructor; one built inside a function is not module scope.
		for (const planted of [
			"import { SQL } from 'bun'; export const c = new SQL({ max: 4 });",
			"import { SQL as Pg } from 'bun'; export const c = new Pg({ max: 4 });",
			'export const c = new Bun.SQL({ max: 4 });',
		]) {
			expect({ planted, builds: constructsSqlAtModuleScope('src/ai/rag/x.ts', planted) }).toEqual({
				planted,
				builds: true,
			});
		}
		expect(
			constructsSqlAtModuleScope(
				'src/ai/rag/x.ts',
				"import { SQL } from 'bun'; export function pool() { return new SQL({ max: 4 }); }",
			),
		).toBe(false);
	});

	test('POSITIVE CONTROL: the probe sees AI loads (the RAG and agent facades imported in the same child)', () => {
		const loaded = childJson(
			probe(
				"await import(root + '/src/ai/api/rag.ts'); await import(root + '/src/ai/api/agent.ts');",
			),
			OFF,
		) as string[];
		expect(loaded).toContain('src/ai/rag/bootstrap.ts');
		expect(loaded).toContain('src/ai/agent/model_catalog.ts');
	});
});

/**
 * Does `source` construct a Postgres client (`new SQL(…)` under any local name
 * bound to bun's `SQL`, or `new Bun.SQL(…)`) outside every function body? KNOWN
 * LIMIT: a module-scope call of a FACTORY that builds one is not followed.
 */
function constructsSqlAtModuleScope(file: string, source: string): boolean {
	const program = parseProgram(file, source);
	const sqlNames = new Set<string>();
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'ImportDeclaration') continue;
		if ((statement.source as AstNode).value !== 'bun') continue;
		for (const binding of statement.specifiers as AstNode[]) {
			if (binding.type !== 'ImportSpecifier') continue;
			const imported = binding.imported as AstNode;
			if (imported.name === 'SQL') sqlNames.add(String((binding.local as AstNode).name));
		}
	}
	const isSqlCallee = (callee: AstNode): boolean =>
		(callee.type === 'Identifier' && sqlNames.has(String(callee.name))) ||
		(callee.type === 'MemberExpression' &&
			(callee.object as AstNode).type === 'Identifier' &&
			(callee.object as AstNode).name === 'Bun' &&
			(callee.property as AstNode).type === 'Identifier' &&
			(callee.property as AstNode).name === 'SQL');
	let found = false;
	const visit = (node: unknown, deferred: boolean): void => {
		if (Array.isArray(node)) {
			for (const child of node) visit(child, deferred);
			return;
		}
		if (node === null || typeof node !== 'object') return;
		const ast = node as AstNode;
		if (!deferred && ast.type === 'NewExpression' && isSqlCallee(ast.callee as AstNode))
			found = true;
		const inside =
			deferred ||
			/^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod)$/.test(
				ast.type,
			);
		for (const [key, child] of Object.entries(ast)) {
			if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
			if (typeof child === 'object') visit(child, inside);
		}
	};
	visit(program, false);
	return found;
}

describe('the boot warm plan (Q2.6): what the warm-up evaluates beside core', () => {
	const off = { rag: false, agent: false };

	test('each switch adds exactly its facades; external and identify are always planned', async () => {
		const { peerWarmSet } = await import('../../src/core/api/peer_warm_set.ts');
		const always = ['external/api/index.ts', 'ai/api/identify.ts'];
		expect(peerWarmSet(off)).toEqual(always);
		expect(peerWarmSet({ ...off, rag: true })).toEqual([...always, 'ai/api/rag.ts']);
		expect(peerWarmSet({ ...off, agent: true })).toEqual([...always, 'ai/api/agent.ts']);
	});

	test('every planned target exists and is a facade (<peer>/api/)', async () => {
		const { peerWarmSet } = await import('../../src/core/api/peer_warm_set.ts');
		for (const facade of peerWarmSet({ rag: true, agent: true })) {
			const file = `src/${facade}`;
			expect({ file, exists: sources.has(file) }).toEqual({ file, exists: true });
			const peer = peerOf(file);
			expect({ file, facade: peer !== null && file.startsWith(`${peer}api/`) }).toEqual({
				file,
				facade: true,
			});
		}
	});

	test('the plan is the core tree, sorted, then the facades relative to core/', async () => {
		const { bootWarmPlan } = await import('../../src/core/api/peer_warm_set.ts');
		expect(bootWarmPlan(['b.ts', 'a/x.ts'], { rag: true, agent: false })).toEqual([
			'a/x.ts',
			'b.ts',
			'../external/api/index.ts',
			'../ai/api/identify.ts',
			'../ai/api/rag.ts',
		]);
	});

	/**
	 * The AI modules an all-switches-off boot evaluates, PINNED (exact; shrink by
	 * editing, never grow): the always-warmed identify facade's closure, whose
	 * vision source shares the agent's model catalog and providers and whose
	 * neighbour vote holds the vector store. Since Q2.4 (lazy `ragPool()`),
	 * evaluating the vector store constructs no SQL client; a module joining this
	 * set is red until it is reasoned in here.
	 */
	const RAG_OFF_WARM_AI = [
		'src/ai/agent/anthropic_provider.ts',
		'src/ai/agent/egress.ts',
		'src/ai/agent/egress_door.ts',
		'src/ai/agent/model_catalog.ts',
		'src/ai/agent/openai_compat_provider.ts',
		'src/ai/agent/system_prompt.ts',
		'src/ai/api/identify.ts',
		'src/ai/api/settings.ts',
		'src/ai/bounds.ts',
		'src/ai/egress_decision.ts',
		'src/ai/identify/cluster.ts',
		// cluster.ts's shared-value rule: pure, no client, no I/O.
		'src/ai/identify/consensus.ts',
		'src/ai/identify/graph_diameter.ts',
		// propose.ts's reading of the models' numbers: pure, no client, no I/O.
		'src/ai/identify/number_votes.ts',
		'src/ai/identify/propose.ts',
		'src/ai/identify/vision.ts',
		'src/ai/provider_body.ts',
		'src/ai/rag/ask_config.ts',
		'src/ai/rag/characterizer.ts',
		// embed_source.ts takes the component header line from it: text code, no client, no I/O.
		'src/ai/rag/chunker.ts',
		'src/ai/rag/component_text.ts',
		'src/ai/rag/config.ts',
		'src/ai/rag/embed_source.ts',
		'src/ai/rag/embedding_provider.ts',
		'src/ai/rag/fusion.ts',
		// The candidate window loop of retrieval.ts and object_retrieval.ts, both warmed.
		'src/ai/rag/gated_window.ts',
		'src/ai/rag/image_source.ts',
		'src/ai/rag/llm_provider.ts',
		'src/ai/rag/multimodal_config.ts',
		'src/ai/rag/multimodal_embedding_provider.ts',
		'src/ai/rag/object_retrieval.ts',
		'src/ai/rag/read_failure.ts',
		'src/ai/rag/retrieval.ts',
		'src/ai/rag/test_rag_db.ts',
		// The bounds of the lazily built pool: opens nothing by itself.
		'src/ai/rag/vector_pool.ts',
		'src/ai/rag/vector_store.ts',
		'src/ai/usage_tokens.ts',
	];

	/**
	 * THE OUTCOME of the warm-up, not its reading: a child process evaluates the
	 * plan exactly as `warmCoreModuleGraph` does (every core file by the same glob,
	 * then `bootWarmPlan`'s facades, in order) and reads the loaded-module
	 * registry. Whatever shape loads a peer at evaluation — one the AST judge reads
	 * as deferred (a named wrapper called at module scope, a registration that runs
	 * its callback at once) included — shows here.
	 */
	const warmProbe = `
		const root = ${JSON.stringify(REPO_ROOT)};
		const { join } = await import('node:path');
		const coreDir = join(root, 'src/core');
		const coreFiles = [];
		for await (const rel of new Bun.Glob('**/*.ts').scan({ cwd: coreDir })) coreFiles.push(rel);
		const { bootWarmPlan } = await import(join(coreDir, 'api/peer_warm_set.ts'));
		for (const rel of bootWarmPlan(coreFiles)) await import(join(coreDir, rel));
		const keys = Object.keys(require.cache)
			.filter((file) => file.startsWith(root + '/src/'))
			.map((file) => file.slice(root.length + 1));
		console.log(JSON.stringify(keys.sort()));
	`;

	test('switches off, EVALUATED: the warm-up loads exactly the pinned AI set beside the leaves, and no diffusion', () => {
		const loaded = childJson(warmProbe, {
			DEDALO_RAG_ENABLED: 'false',
			DEDALO_AGENT_HTTP_ENABLED: 'false',
		}) as string[];
		// Non-vacuity: the child really evaluated the core tree.
		expect(loaded.filter((file) => file.startsWith('src/core/')).length).toBeGreaterThan(1000);
		expect(loaded.filter((file) => file.startsWith('src/ai/') && !PEER_LEAVES.has(file))).toEqual(
			RAG_OFF_WARM_AI.filter((file) => !PEER_LEAVES.has(file)),
		);
		expect(loaded.filter((file) => file.startsWith('src/diffusion/')).length).toBe(0);
	});

	test('POSITIVE CONTROL, EVALUATED: with RAG on the same probe loads the RAG handlers and hooks', () => {
		const loaded = childJson(warmProbe, {
			DEDALO_RAG_ENABLED: 'true',
			DEDALO_AGENT_HTTP_ENABLED: 'false',
		}) as string[];
		expect(loaded).toContain('src/ai/rag/bootstrap.ts');
		expect(loaded).toContain('src/ai/rag/api.ts');
	});

	test('all switches off: the warm-up evaluates exactly the pinned AI set, nothing RAG alone needs, and no diffusion', async () => {
		const { peerWarmSet } = await import('../../src/core/api/peer_warm_set.ts');
		const graph = evaluationGraph(sources);
		const warmedOff = closureOf(
			graph,
			peerWarmSet(off).map((facade) => `src/${facade}`),
		);
		expect([...warmedOff.keys()].filter((file) => file.startsWith('src/ai/')).sort()).toEqual(
			RAG_OFF_WARM_AI,
		);
		expect([...warmedOff.keys()].filter((file) => file.startsWith('src/diffusion/'))).toEqual([]);
		// What RAG ALONE brings (its facade's closure minus what is always warmed):
		// derived, floored, and absent from an all-off boot.
		const ragOn = closureOf(
			graph,
			peerWarmSet({ ...off, rag: true }).map((facade) => `src/${facade}`),
		);
		const ragOnly = [...ragOn.keys()].filter(
			(file) => !warmedOff.has(file) && file.startsWith('src/ai/'),
		);
		expect(ragOnly).toContain('src/ai/rag/bootstrap.ts');
		expect(ragOnly).toContain('src/ai/rag/api.ts');
	});

	/** Does `warmCoreModuleGraph` import exactly the list a `bootWarmPlan(...)` call returned? */
	function warmUpConsumesPlan(file: string, source: string): boolean {
		const program = parseProgram(file, source);
		let consumes = false;
		walkAst(program, [], (node: AstNode) => {
			if (node.type !== 'FunctionDeclaration') return;
			if ((node.id as AstNode | null)?.name !== 'warmCoreModuleGraph') return;
			const planned = new Set<string>();
			walkAst(node.body, [], (inner: AstNode) => {
				if (inner.type !== 'VariableDeclarator') return;
				const init = inner.init as AstNode | null;
				const callee = init?.type === 'CallExpression' ? (init.callee as AstNode) : null;
				const id = inner.id as AstNode;
				// ONE argument: the switches default to the live ones (peerSwitches()). A
				// boot that passes its own switches would warm what its config turned off.
				if (
					callee?.type === 'Identifier' &&
					callee.name === 'bootWarmPlan' &&
					(init?.arguments as unknown[]).length === 1 &&
					id.type === 'Identifier'
				)
					planned.add(String(id.name));
			});
			walkAst(node.body, [], (inner: AstNode) => {
				if (inner.type !== 'ForOfStatement') return;
				const right = inner.right as AstNode;
				if (right.type !== 'Identifier' || !planned.has(String(right.name))) return;
				walkAst(inner.body, [], (leaf: AstNode) => {
					if (leaf.type === 'ImportExpression') consumes = true;
					if (leaf.type === 'CallExpression' && (leaf.callee as AstNode).type === 'Import')
						consumes = true;
				});
			});
		});
		return consumes;
	}

	test('the boot consumes the plan: warmCoreModuleGraph imports what bootWarmPlan returned', () => {
		expect(warmUpConsumesPlan('src/server.ts', sources.get('src/server.ts') as string)).toBe(true);
	});

	test('POSITIVE CONTROL: a warm-up that globs core alone (the plan dropped) is red', () => {
		const planted = `async function warmCoreModuleGraph() {
			const files: string[] = [];
			for (const relPath of files) { await import(relPath); }
		}`;
		expect(warmUpConsumesPlan('src/server.ts', planted)).toBe(false);
		const plantedPlanUnused = `async function warmCoreModuleGraph() {
			const files = bootWarmPlan([]);
			const other: string[] = [];
			for (const relPath of other) { await import(relPath); }
		}`;
		expect(warmUpConsumesPlan('src/server.ts', plantedPlanUnused)).toBe(false);
		const plantedSwitchesHardcoded = `async function warmCoreModuleGraph() {
			const files = bootWarmPlan([], { rag: true, agent: true });
			for (const relPath of files) { await import(relPath); }
		}`;
		expect(warmUpConsumesPlan('src/server.ts', plantedSwitchesHardcoded)).toBe(false);
	});
});
