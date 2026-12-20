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
 * stripped spelling read core's own `src/core/ai/` model store as the AI peer.
 */
function seamEdgesOf(file: string, text: string): SeamEdge[] {
	const edges: SeamEdge[] = [];
	const governed = new RegExp(`^src/((?:${GOVERNED_SUBSYSTEMS.join('|')})/.+)$`);
	for (const match of text.matchAll(SUBSYSTEM_SPECIFIER)) {
		const specifier = match[1] as string;
		const resolved = posix.normalize(posix.join(posix.dirname(repoPathOf(file)), specifier));
		const target = governed.exec(resolved)?.[1];
		if (target === undefined) continue; // not a governed peer (src/core/ai/, a sibling dir)
		// Inside a governed subsystem only its OWN tree is free: a peer → peer edge
		// (ai → diffusion internals) goes through the other peer's facade like core's.
		if (target.split('/')[0] === file.split('/')[0]) continue;
		const line = text.slice(0, match.index ?? 0).split('\n').length;
		edges.push({ file, line, target });
	}
	return edges;
}

function scanSeamEdges(): SeamEdge[] {
	const edges: SeamEdge[] = [];
	const glob = new Glob('**/*.ts');
	// Every src/ file, the governed subsystems included (2026-12-20): their edges
	// into ANOTHER governed peer are judged too (seamEdgesOf skips their own tree).
	for (const relativePath of glob.scanSync({ cwd: SRC_DIR })) {
		edges.push(...seamEdgesOf(relativePath, readFileSync(join(SRC_DIR, relativePath), 'utf8')));
	}
	// tools/: keyed 'tools/<path>' (every tool file is outside the subsystems)
	for (const relativePath of glob.scanSync({ cwd: TOOLS_DIR })) {
		const key = `tools/${relativePath}`;
		edges.push(...seamEdgesOf(key, readFileSync(join(TOOLS_DIR, relativePath), 'utf8')));
	}
	return edges;
}

describe('core→subsystem seams are facade-only (S3-02 tripwire)', () => {
	const edges = scanSeamEdges();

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

	test("core's own src/core/ai/ model store is not the AI peer; a core→ai internal is red (planted)", () => {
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
