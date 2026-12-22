/**
 * BOUNDARY-SEAM FACADE RULE (S3-02 / DEC-12) — the core→diffusion seam is
 * allowed to grow only through the FACADE, never through internals.
 *
 * Background: diffusion_boundaries.test.ts enforces the dependency DIRECTION
 * (diffusion → core, one dynamic-import seam class). S3-02 documented its
 * erosion mode: the seam allowlist grew, and the new seam imported diffusion
 * INTERNALS (jobs/queue, jobs/scheduler, writers/registry) instead of the
 * src/diffusion/api/ facade — every internal import couples core to module
 * layout the diffusion subsystem is free to change.
 *
 * This gate freezes the seam at IMPORT-SPECIFIER granularity:
 *  - every reference from non-diffusion src/ AND from tools/ (the tools'
 *    server modules are peers of core: tool_export imported
 *    diffusion/writers/files.ts + csv.ts internals before 2026-09-24, one
 *    directory over from where this gate looked) into src/diffusion/** (static,
 *    type-only, and dynamic alike — type imports still couple core to the
 *    internal layout even if erased at runtime) must be a ledgered pair;
 *  - NEW pairs are legal only when they target the facade (src/diffusion/api/);
 *  - grandfathered internal pairs are listed below with their lifecycle:
 *    the list may only SHRINK.
 *
 * ALLOWLIST LIFECYCLE (DEC-12 refinement — who clears these and when):
 *  - server.ts scheduler/queue/schema wiring: cleared when the diffusion boot
 *    facade lands (WS-C S2-30 re-home — expose one start/stop/health surface
 *    from diffusion/api/).
 *  - widget_request.ts internals: cleared when the in-flight
 *    diffusion_server_control widget work (user WIP) lands and reads through
 *    diffusion/api/info.ts, or when WS-C re-homes the maintenance cluster.
 *  - dispatch.ts plan/compile.ts: cleared when validateElementPlan is
 *    re-exported through diffusion/api/actions.ts.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { Glob } from 'bun';
import { type EdgeKind, type ModuleGraph, moduleGraph } from '../helpers/door_census.ts';

const SRC_DIR = join(import.meta.dir, '..', '..', 'src');
/** The tools tree: its server modules reach src/ by relative path (`../../../src/...`). */
const TOOLS_DIR = join(import.meta.dir, '..', '..', 'tools');

/**
 * The facade subtrees: the only legal targets for NEW core→subsystem imports.
 * One entry per PEER subsystem of src/core (diffusion, external, ai — the last
 * since Q2.2, 2026-12-20: every core→ai edge goes through src/ai/api/, and
 * peer_boot_closure_tripwire holds those edges lazy). Adding a peer subsystem
 * means adding its facade prefix here, or the seam grows through its internals.
 */
const FACADE_PREFIX = new Set(['diffusion/api/', 'external/api/', 'ai/api/']);

/** The subsystem directories this gate governs (under src/), in target form. */
const GOVERNED_SUBSYSTEMS = ['diffusion', 'external', 'ai'];

/**
 * Grandfathered NON-facade pairs (file → set of imported diffusion modules).
 * Shrink-only — see the lifecycle notes in the header. Facade imports
 * (diffusion/api/*) never need an entry.
 */
const GRANDFATHERED_INTERNAL: Record<string, readonly string[]> = {
	'core/area_maintenance/widgets/diffusion_server_control.ts': [
		'diffusion/jobs/queue.ts', // type DiffusionJobRow + dashboard reads
		'diffusion/jobs/scheduler.ts',
		'diffusion/writers/registry.ts',
	],
	// WS-C S2-25: the dd_diffusion_api handlers moved out of dispatch.ts into
	// their class file; the ONE grandfathered internal pair moved with them.
	'core/api/handlers/dd_diffusion_api.ts': [
		'diffusion/plan/compile.ts', // validateElementPlan (facade re-export pending)
	],
	'server.ts': [
		'diffusion/jobs/scheduler.ts', // boot/stop wiring (boot facade pending)
		'diffusion/jobs/schema.ts',
		'diffusion/jobs/queue.ts',
		// (the 2026-12-11 delete_record / media_index boot edges left server.ts with
		// 9529ef8e7b: both processes now wire them through write_process_boot.ts)
	],
	// Made VISIBLE 2026-12-11 (the scan went full-text; these split `import(\n'…')`
	// edges were live and unseen): the record-delete unpublish hook and the
	// media-index seam, wired for every write process (boot facade pending).
	'write_process_boot.ts': [
		'diffusion/targets/mariadb/delete_record.ts',
		'diffusion/targets/mediastore/media_index.ts',
	],
};

/** Any import/export/import() specifier reaching into a governed subsystem. */
const SUBSYSTEM_SPECIFIER = new RegExp(
	`(?:from\\s*|import\\s*\\(\\s*)['"\`]([^'"\`]*\\/(?:${GOVERNED_SUBSYSTEMS.join('|')})\\/[^'"\`]+)['"\`]`,
	'g',
);

interface SeamEdge {
	file: string;
	line: number;
	target: string; // normalized 'diffusion/...' module path
}

/** The repo path a ledger key names: `tools/…` as is, every other key under src/. */
function repoPathOf(file: string): string {
	return file.startsWith('tools/') ? file : `src/${file}`;
}

/**
 * The seam edges of ONE source text (`file` is its ledger key). FULL-TEXT: `\s*`
 * spans newlines, so a formatter-split `await import(\n\t'…')` is an
 * edge too (review 2026-12-11 — the per-line scan never saw that shape).
 * The target is the specifier RESOLVED against the importer (2026-12-20): a
 * stripped spelling could otherwise confuse a sibling directory under src/core/
 * with a governed peer.
 */
function seamEdgesOf(file: string, text: string): SeamEdge[] {
	const edges: SeamEdge[] = [];
	const governed = new RegExp(`^src/((?:${GOVERNED_SUBSYSTEMS.join('|')})/.+)$`);
	for (const match of text.matchAll(SUBSYSTEM_SPECIFIER)) {
		const specifier = match[1] as string;
		const resolved = posix.normalize(posix.join(posix.dirname(repoPathOf(file)), specifier));
		const target = governed.exec(resolved)?.[1];
		if (target === undefined) continue; // not a governed peer (a sibling dir under src/core/)
		// Inside a governed subsystem only its OWN tree is free: a peer → peer edge
		// (ai → diffusion internals) goes through the other peer's facade like core's.
		if (target.split('/')[0] === file.split('/')[0]) continue;
		const line = text.slice(0, match.index ?? 0).split('\n').length;
		edges.push({ file, line, target });
	}
	return edges;
}

function scanSeamEdges(): { edges: SeamEdge[]; srcSources: Map<string, string> } {
	const edges: SeamEdge[] = [];
	const srcSources = new Map<string, string>();
	const glob = new Glob('**/*.ts');
	// Every src/ file, the governed subsystems included (2026-12-20): their edges
	// into ANOTHER governed peer are judged too (seamEdgesOf skips their own tree).
	for (const relativePath of glob.scanSync({ cwd: SRC_DIR })) {
		const text = readFileSync(join(SRC_DIR, relativePath), 'utf8');
		srcSources.set(`src/${relativePath}`, text);
		edges.push(...seamEdgesOf(relativePath, text));
	}
	// tools/: keyed 'tools/<path>' (every tool file is outside the subsystems)
	for (const relativePath of glob.scanSync({ cwd: TOOLS_DIR })) {
		const key = `tools/${relativePath}`;
		edges.push(...seamEdgesOf(key, readFileSync(join(TOOLS_DIR, relativePath), 'utf8')));
	}
	return { edges, srcSources };
}

const SCANNED_SEAMS = scanSeamEdges();

describe('core→subsystem seams are facade-only (S3-02 tripwire)', () => {
	const edges = SCANNED_SEAMS.edges;

	test('every non-facade seam edge is grandfathered (shrink-only list)', () => {
		const violations = edges.filter((edge) => {
			if ([...FACADE_PREFIX].some((prefix) => edge.target.startsWith(prefix))) return false;
			const allowed = GRANDFATHERED_INTERNAL[edge.file];
			return allowed === undefined || !allowed.includes(edge.target);
		});
		expect(
			violations.map((v) => `${v.file}:${v.line} → ${v.target}`),
			'NEW core→diffusion imports must target src/diffusion/api/ (the facade). Internal imports are frozen — route through the facade instead:',
		).toEqual([]);
	});

	test('the grandfather list carries no dead entries (shrink it when cleared)', () => {
		for (const [file, targets] of Object.entries(GRANDFATHERED_INTERNAL)) {
			for (const target of targets) {
				const alive = edges.some((edge) => edge.file === file && edge.target === target);
				expect(
					alive,
					`grandfathered pair no longer present — remove it from the list: ${file} → ${target}`,
				).toBe(true);
			}
		}
	});

	test('the tools/ tree is really scanned (non-vacuity) and a tool reaching an internal is red', () => {
		// tool_export reaches the export engine — through the facade.
		const toolEdges = edges.filter((edge) => edge.file.startsWith('tools/'));
		expect(toolEdges.length).toBeGreaterThan(0);
		expect(toolEdges.some((edge) => edge.target.startsWith('diffusion/api/'))).toBe(true);
		expect(
			toolEdges.filter(
				(edge) =>
					![...FACADE_PREFIX].some((prefix) => edge.target.startsWith(prefix)) &&
					!(GRANDFATHERED_INTERNAL[edge.file] ?? []).includes(edge.target),
			),
		).toEqual([]);
		// Positive control: the pre-2026-09-24 spelling of tool_export's zip import
		// is an internal edge the rule refuses (not a facade, not grandfathered).
		const planted = seamEdgesOf(
			'tools/tool_export/server/writers/xlsx.ts',
			"import { openZipStream } from '../../../../src/diffusion/writers/files.ts';",
		);
		expect(planted.map((edge) => edge.target)).toEqual(['diffusion/writers/files.ts']);
		const plantedEdge = planted[0] as SeamEdge;
		expect([...FACADE_PREFIX].some((prefix) => plantedEdge.target.startsWith(prefix))).toBe(false);
		expect(GRANDFATHERED_INTERNAL[plantedEdge.file]).toBeUndefined();
		// A formatter-split dynamic import is an edge too (planted).
		expect(
			seamEdgesOf(
				'core/x.ts',
				"const { f } = await import(\n\t'../diffusion/resolve/resolver.ts'\n);",
			).map((edge) => [edge.line, edge.target]),
		).toEqual([[1, 'diffusion/resolve/resolver.ts']]);
	});

	test('every governed facade exists (rule sanity)', () => {
		expect(() => readFileSync(join(SRC_DIR, 'diffusion/api/actions.ts'))).not.toThrow();
		expect(() => readFileSync(join(SRC_DIR, 'external/api/index.ts'))).not.toThrow();
		expect(() => readFileSync(join(SRC_DIR, 'diffusion/api/export.ts'))).not.toThrow();
		expect(() => readFileSync(join(SRC_DIR, 'ai/api/rag.ts'))).not.toThrow();
	});

	test('a sibling dir under src/core/ with a peer name is not the AI peer; a core→ai internal is red (planted)', () => {
		expect(
			seamEdgesOf(
				'core/geoip/download.ts',
				"import { x } from '../model_store/model_integrity.ts';",
			),
		).toEqual([]);
		expect(
			seamEdgesOf('core/geoip/download.ts', "import { x } from '../ai/model_integrity.ts';"),
		).toEqual([]);
		const planted = seamEdgesOf(
			'core/api/handlers/dd_x.ts',
			"import { queryDense } from '../../../ai/rag/vector_store.ts';",
		);
		expect(planted.map((edge) => edge.target)).toEqual(['ai/rag/vector_store.ts']);
		expect(GRANDFATHERED_INTERNAL[(planted[0] as SeamEdge).file]).toBeUndefined();
		expect(
			seamEdgesOf('core/api/handlers/dd_x.ts', "await import('../../../ai/api/rag.ts')").map(
				(edge) => edge.target,
			),
		).toEqual(['ai/api/rag.ts']);
	});

	test('a peer → peer internal edge is judged; a peer inside its own tree is free (planted)', () => {
		// src/ai reaching a diffusion internal: an edge, not a facade, not grandfathered.
		const planted = seamEdgesOf(
			'ai/rag/x.ts',
			"import { enqueue } from '../../diffusion/jobs/queue.ts';",
		);
		expect(planted.map((edge) => edge.target)).toEqual(['diffusion/jobs/queue.ts']);
		expect([...FACADE_PREFIX].some((prefix) => 'diffusion/jobs/queue.ts'.startsWith(prefix))).toBe(
			false,
		);
		expect(GRANDFATHERED_INTERNAL['ai/rag/x.ts']).toBeUndefined();
		// Non-vacuity: the real scan reads inside the governed trees (diffusion reaches
		// the external facade lazily for its external-value columns).
		expect(
			edges.some(
				(edge) => edge.file.startsWith('diffusion/') && edge.target.startsWith('external/api/'),
			),
		).toBe(true);
		// Its own tree is free, whatever the spelling.
		expect(seamEdgesOf('ai/identify/x.ts', "import { a } from '../../ai/rag/fusion.ts';")).toEqual(
			[],
		);
	});
});

// ---------------------------------------------------------------------------
// Q2.7: no src/core/<peer>/ shadow directories for any governed peer
// ---------------------------------------------------------------------------

/** Return governed peer names that also appear as subdirectories of src/core/. */
function findCorePeerShadowDirs(
	peers: readonly string[],
	coreDirNames: readonly string[],
): string[] {
	const coreSet = new Set(coreDirNames);
	return peers.filter((peer) => coreSet.has(peer));
}

describe('Q2.7: no src/core/<peer>/ shadow directories', () => {
	test('src/core/ contains no directory matching any governed peer (ai, diffusion, external)', () => {
		const coreDirNames = [
			...new Set(
				[...SCANNED_SEAMS.srcSources.keys()]
					.filter((path) => path.startsWith('src/core/'))
					.map((path) => path.slice('src/core/'.length))
					.filter((rest) => rest.includes('/'))
					.map((rest) => rest.split('/')[0] as string),
			),
		];
		expect(coreDirNames.length).toBeGreaterThanOrEqual(30);
		expect(coreDirNames).toContain('model_store');
		expect(findCorePeerShadowDirs(GOVERNED_SUBSYSTEMS, coreDirNames)).toEqual([]);
	});

	test('positive control: a planted src/core/ai/ shadow directory is flagged', () => {
		expect(findCorePeerShadowDirs(GOVERNED_SUBSYSTEMS, ['model_store', 'ai'])).toEqual(['ai']);
	});
});

// ---------------------------------------------------------------------------
// Q2.8: AST directory edge-matrix over src/<dir>/
// ---------------------------------------------------------------------------

const ALL_EDGE_KINDS: ReadonlySet<EdgeKind> = new Set(['static', 'reexport', 'dynamic', 'require']);
const PEER_SET: ReadonlySet<string> = new Set(GOVERNED_SUBSYSTEMS);

/**
 * Frozen shrink-only allowlist of peer → peer facade edges that exist today
 * (diffusion resolves external-value columns lazily via external/api/index.ts,
 * also pinned by the non-vacuity assertion above). All other peer → peer edges
 * are forbidden.
 */
const ALLOWED_PEER_TO_PEER_FACADE: ReadonlySet<string> = new Set([
	'diffusion -> external/api/index.ts',
]);

function srcTopDir(repoPath: string): string {
	const rest = repoPath.startsWith('src/') ? repoPath.slice(4) : repoPath;
	const slash = rest.indexOf('/');
	return slash === -1 ? '<root>' : rest.slice(0, slash);
}

interface DirectoryMatrixViolations {
	crossEdgeCount: number;
	configOutgoing: string[];
	peerToPeerDisallowed: string[];
	coreToPeerInternal: string[];
	peerToPeerFacadeSeen: Set<string>;
}

/** Audit a resolved src/ module graph against the Q2.8 directory boundary rules. */
function auditDirectoryEdgeMatrix(graph: ModuleGraph): DirectoryMatrixViolations {
	const configOutgoing: string[] = [];
	const peerToPeerDisallowed: string[] = [];
	const coreToPeerInternal: string[] = [];
	const peerToPeerFacadeSeen = new Set<string>();
	let crossEdgeCount = 0;

	for (const [from, edges] of graph) {
		const fromDir = srcTopDir(from);
		for (const edge of edges) {
			const toDir = srcTopDir(edge.to);
			if (fromDir === toDir) continue;
			crossEdgeCount += 1;
			const targetRel = edge.to.startsWith('src/') ? edge.to.slice(4) : edge.to;

			if (fromDir === 'config') {
				configOutgoing.push(`${from} -> ${edge.to} (${edge.kind})`);
			}
			if (PEER_SET.has(fromDir) && PEER_SET.has(toDir)) {
				const pairKey = `${fromDir} -> ${targetRel}`;
				if (ALLOWED_PEER_TO_PEER_FACADE.has(pairKey)) {
					peerToPeerFacadeSeen.add(pairKey);
				} else {
					peerToPeerDisallowed.push(`${from} -> ${edge.to} (${edge.kind})`);
				}
			}
			if (fromDir === 'core' && PEER_SET.has(toDir)) {
				const isFacade = [...FACADE_PREFIX].some((prefix) => targetRel.startsWith(prefix));
				const fromKey = from.slice(4);
				const grandfathered = GRANDFATHERED_INTERNAL[fromKey] ?? [];
				if (!isFacade && !grandfathered.includes(targetRel)) {
					coreToPeerInternal.push(`${from} -> ${edge.to} (${edge.kind})`);
				}
			}
		}
	}

	return {
		crossEdgeCount,
		configOutgoing,
		peerToPeerDisallowed,
		coreToPeerInternal,
		peerToPeerFacadeSeen,
	};
}

describe('Q2.8: top-level src/<dir>/ AST directory edge-matrix', () => {
	const sources = SCANNED_SEAMS.srcSources;
	const graph = moduleGraph(sources, ALL_EDGE_KINDS);
	const audit = auditDirectoryEdgeMatrix(graph);

	test('the AST graph covers src/ (corpus floors)', () => {
		expect(sources.size).toBeGreaterThanOrEqual(1300);
		const configCount = [...sources.keys()].filter((p) => srcTopDir(p) === 'config').length;
		expect(configCount).toBeGreaterThanOrEqual(40);
		expect(audit.crossEdgeCount).toBeGreaterThanOrEqual(500);
	});

	test('src/config/ is a pure leaf (0 outgoing edges to src/core/, peers, or root)', () => {
		expect(audit.configOutgoing).toEqual([]);
	});

	test('peer → peer edges stay within the frozen facade allowlist (0 internal, 0 unapproved)', () => {
		expect(audit.peerToPeerDisallowed).toEqual([]);
		for (const key of ALLOWED_PEER_TO_PEER_FACADE) {
			expect(
				audit.peerToPeerFacadeSeen.has(key),
				`allowlisted peer facade pair no longer live — shrink ALLOWED_PEER_TO_PEER_FACADE: ${key}`,
			).toBe(true);
		}
	});

	test('core reaches peers only through <peer>/api/ (or grandfathered internal)', () => {
		expect(audit.coreToPeerInternal).toEqual([]);
	});

	test('positive controls: planted config→core, peer→peer, and core→peer internal edges are red', () => {
		const plantedSources = new Map<string, string>([
			['src/config/x.ts', "import { a } from '../core/y.ts';"],
			['src/core/y.ts', "import { b } from '../diffusion/jobs/queue.ts';"],
			['src/ai/z.ts', "import { c } from '../external/api/index.ts';"],
			['src/diffusion/jobs/queue.ts', 'export const b = 1;'],
			['src/external/api/index.ts', 'export const c = 1;'],
		]);
		const planted = auditDirectoryEdgeMatrix(moduleGraph(plantedSources, ALL_EDGE_KINDS));
		expect(planted.configOutgoing).toEqual(['src/config/x.ts -> src/core/y.ts (static)']);
		expect(planted.peerToPeerDisallowed).toEqual([
			'src/ai/z.ts -> src/external/api/index.ts (static)',
		]);
		expect(planted.coreToPeerInternal).toEqual([
			'src/core/y.ts -> src/diffusion/jobs/queue.ts (static)',
		]);
	});
});
