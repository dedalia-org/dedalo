/**
 * BOUNDED GRAPH DIAMETER — `maxChainHops` of an identification cluster
 * (RCY-084). A cluster is ONE connected component of up to the pool cap
 * (2000 members) × 2·top-k links each; the naive answer (a BFS from every
 * member, O(V·(V+E))) took 10–24 s of the shared event loop on a dense
 * component. This module answers with iFUB (iterative fringe upper bound,
 * Crescenzi et al. 2013): one BFS from a central member, then BFS only from
 * the members of the outermost fringes until the lower bound proves the upper
 * one. On real similarity graphs that is a handful of BFS runs — and the work
 * is CAPPED (`CLUSTER_DIAMETER_WORK_MAX`, adjacency visits): when the cap is
 * reached before the proof, the answer is the proven LOWER bound and says so
 * (`exact: false`) — never a guess presented as a measurement.
 *
 * Gate: test/unit/identify_graph_diameter.test.ts (brute-force agreement,
 * honest lower bound under a tiny budget, the dense V=2000 pool + wire).
 */

import { CLUSTER_DIAMETER_WORK_MAX } from '../bounds.ts';

/** The longest shortest path, and whether it was proven or only bounded. */
export interface DiameterAnswer {
	/** Exact diameter when `exact`, else a proven lower bound. */
	hops: number;
	exact: boolean;
	/** Adjacency visits spent: never past the budget, except the first BFS. */
	visits: number;
}

/**
 * The graph as compact integer arrays (CSR): BFS over string-keyed Sets costs
 * ~0.5 µs a visit, over Int32Arrays a few ns — the budget below is counted in
 * visits, so the representation decides what a visit costs in wall time.
 */
interface CompactGraph {
	offsets: Int32Array;
	targets: Int32Array;
	/** Index of the highest-degree node (first on ties): a central start. */
	central: number;
}

function compact<K>(adjacency: ReadonlyMap<K, ReadonlySet<K>>): CompactGraph {
	const index = new Map<K, number>();
	for (const node of adjacency.keys()) index.set(node, index.size);
	const offsets = new Int32Array(index.size + 1);
	let total = 0;
	let central = 0;
	let bestDegree = -1;
	for (const [node, neighbours] of adjacency) {
		const at = index.get(node) as number;
		offsets[at] = total;
		total += neighbours.size;
		if (neighbours.size > bestDegree) {
			bestDegree = neighbours.size;
			central = at;
		}
	}
	offsets[index.size] = total;
	const targets = new Int32Array(total);
	let cursor = 0;
	for (const neighbours of adjacency.values()) {
		for (const next of neighbours) targets[cursor++] = index.get(next) ?? -1;
	}
	return { offsets, targets, central };
}

/** One BFS: the outermost level it reached, every node's level, and the work it cost. */
interface BfsResult {
	eccentricity: number;
	level: Int32Array;
	visits: number;
}

function bfs(graph: CompactGraph, start: number): BfsResult {
	const { offsets, targets } = graph;
	const size = offsets.length - 1;
	const level = new Int32Array(size).fill(-1);
	const queue = new Int32Array(size);
	level[start] = 0;
	queue[0] = start;
	let tail = 1;
	let visits = 0;
	for (let head = 0; head < tail; head++) {
		const current = queue[head] as number;
		const from = offsets[current] as number;
		const to = offsets[current + 1] as number;
		visits += to - from + 1;
		for (let edge = from; edge < to; edge++) {
			const next = targets[edge] as number;
			if (next < 0 || (level[next] as number) >= 0) continue;
			level[next] = (level[current] as number) + 1;
			queue[tail++] = next;
		}
	}
	return { eccentricity: level[queue[tail - 1] as number] as number, level, visits };
}

/** The nodes at exactly `distance` from the root BFS, in index order. */
function fringe(root: BfsResult, distance: number): number[] {
	const nodes: number[] = [];
	for (let node = 0; node < root.level.length; node++)
		if (root.level[node] === distance) nodes.push(node);
	return nodes;
}

/**
 * The diameter of a CONNECTED graph, within `workBudget` adjacency visits.
 * The first BFS always runs (it is linear in a graph the caller already
 * built); every later one runs only while the budget still covers it.
 */
export function boundedDiameter<K>(
	adjacency: ReadonlyMap<K, ReadonlySet<K>>,
	workBudget: number = CLUSTER_DIAMETER_WORK_MAX,
): DiameterAnswer {
	if (adjacency.size === 0) return { hops: 0, exact: true, visits: 0 };
	const graph = compact(adjacency);
	const root = bfs(graph, graph.central);
	let spent = root.visits;
	let distance = root.eccentricity;
	let lower = distance;
	let upper = 2 * distance;
	while (upper > lower) {
		for (const node of fringe(root, distance)) {
			if (spent + root.visits > workBudget) return { hops: lower, exact: false, visits: spent };
			const run = bfs(graph, node);
			spent += run.visits;
			lower = Math.max(lower, run.eccentricity);
		}
		// Any two nodes both within distance-1 of the root are ≤ 2(distance-1) apart.
		if (lower > 2 * (distance - 1)) return { hops: lower, exact: true, visits: spent };
		upper = 2 * (distance - 1);
		distance -= 1;
	}
	return { hops: lower, exact: true, visits: spent };
}
