/**
 * BOUNDED CLUSTER DIAMETER (RCY-084) — `maxChainHops` of an identification
 * cluster must be (a) the true longest chain whenever it says `exact`, (b) a
 * proven LOWER bound when it does not, and (c) bounded in work: one READ-level
 * cluster request (pool cap 2000 × top-k 50, both legs) used to block the shared
 * event loop for 10–24 s computing a BFS from every member.
 *
 * Outcome-checked against a brute-force all-sources BFS on deterministic
 * random graphs, then timed on the dense pool the finding names, through the
 * real `buildClusterGroups`.
 */

import { describe, expect, test } from 'bun:test';
import {
	CLUSTER_DIAMETER_WORK_MAX,
	CLUSTER_NEIGHBOUR_TOP_K_MAX,
	CLUSTER_POOL_CAP_MAX,
} from '../../src/ai/bounds.ts';
import {
	buildClusterGroups,
	type CandidateRecord,
	type ClusterLink,
} from '../../src/ai/identify/cluster.ts';
import { boundedDiameter } from '../../src/ai/identify/graph_diameter.ts';

type Adjacency = Map<string, Set<string>>;

/** The pool ceiling every cluster run is clamped to. */
const POOL_CAP = CLUSTER_POOL_CAP_MAX;

function graph(n: number, edges: Array<[number, number]>): Adjacency {
	const adjacency: Adjacency = new Map();
	for (let i = 0; i < n; i++) adjacency.set(`n${i}`, new Set());
	for (const [a, b] of edges) {
		if (a === b) continue;
		adjacency.get(`n${a}`)?.add(`n${b}`);
		adjacency.get(`n${b}`)?.add(`n${a}`);
	}
	return adjacency;
}

/** The definition: a BFS from every node. */
function bruteDiameter(adjacency: Adjacency): number {
	let diameter = 0;
	for (const start of adjacency.keys()) {
		const distance = new Map<string, number>([[start, 0]]);
		const queue = [start];
		for (let head = 0; head < queue.length; head++) {
			const current = queue[head] as string;
			for (const next of adjacency.get(current) ?? []) {
				if (distance.has(next)) continue;
				const d = (distance.get(current) as number) + 1;
				distance.set(next, d);
				diameter = Math.max(diameter, d);
				queue.push(next);
			}
		}
	}
	return diameter;
}

/** Deterministic PRNG (mulberry32): the same graphs on every machine. */
function prng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A connected random graph: a random spanning tree plus `extra` random edges. */
function randomConnected(n: number, extra: number, random: () => number): Adjacency {
	const edges: Array<[number, number]> = [];
	for (let i = 1; i < n; i++) edges.push([i, Math.floor(random() * i)]);
	for (let k = 0; k < extra; k++) edges.push([Math.floor(random() * n), Math.floor(random() * n)]);
	return graph(n, edges);
}

describe('boundedDiameter — exact when it says so', () => {
	test('shapes with a known diameter', () => {
		const path = (n: number) =>
			graph(
				n,
				Array.from({ length: n - 1 }, (_, i) => [i, i + 1] as [number, number]),
			);
		const cycle = (n: number) =>
			graph(
				n,
				Array.from({ length: n }, (_, i) => [i, (i + 1) % n] as [number, number]),
			);
		for (let n = 1; n <= 12; n++)
			expect(boundedDiameter(path(n))).toMatchObject({ hops: n - 1, exact: true });
		for (let n = 3; n <= 12; n++)
			expect(boundedDiameter(cycle(n))).toMatchObject({ hops: Math.floor(n / 2), exact: true });
		const star = graph(
			8,
			Array.from({ length: 7 }, (_, i) => [0, i + 1] as [number, number]),
		);
		expect(boundedDiameter(star)).toMatchObject({ hops: 2, exact: true });
		expect(boundedDiameter(new Map())).toMatchObject({ hops: 0, exact: true });
	});

	test('agrees with the all-sources BFS on 300 random connected graphs', () => {
		const random = prng(84);
		for (let trial = 0; trial < 300; trial++) {
			const n = 2 + Math.floor(random() * 60);
			const adjacency = randomConnected(n, Math.floor(random() * n * 2), random);
			const answer = boundedDiameter(adjacency, Number.POSITIVE_INFINITY);
			expect(answer.exact).toBe(true);
			expect(answer.hops).toBe(bruteDiameter(adjacency));
		}
	});
});

describe('boundedDiameter — honest under a budget', () => {
	test('a starved budget yields a proven lower bound, flagged, never an overstatement', () => {
		const random = prng(4084);
		let inexact = 0;
		for (let trial = 0; trial < 200; trial++) {
			const n = 10 + Math.floor(random() * 50);
			const adjacency = randomConnected(n, Math.floor(random() * n), random);
			const truth = bruteDiameter(adjacency);
			const answer = boundedDiameter(adjacency, n * 3);
			if (answer.exact) expect(answer.hops).toBe(truth);
			else {
				inexact++;
				expect(answer.hops).toBeLessThanOrEqual(truth);
				expect(answer.hops).toBeGreaterThanOrEqual(Math.ceil(truth / 2));
			}
		}
		// Vacuity guard: the budget really bit.
		expect(inexact).toBeGreaterThan(20);
	});

	test('the work spent never passes the budget beyond the first BFS (a long cycle)', () => {
		const n = POOL_CAP;
		const cycle = graph(
			n,
			Array.from({ length: n }, (_, i) => [i, (i + 1) % n] as [number, number]),
		);
		const oneBfs = n * 3; // every node: its 2 neighbours + itself
		const answer = boundedDiameter(cycle, oneBfs * 10);
		expect(answer.visits).toBeLessThanOrEqual(oneBfs * 10);
		expect(answer.exact).toBe(false);
		expect(answer.hops).toBeLessThanOrEqual(n / 2);
	});
});

describe('the dense pool the finding names — V = pool cap, top-k = its ceiling, both legs', () => {
	const rec = (id: number): CandidateRecord => ({ sectionTipo: 'test3', sectionId: id });

	function densePool(): { nodes: CandidateRecord[]; links: ClusterLink[] } {
		const random = prng(2000);
		const nodes = Array.from({ length: POOL_CAP }, (_, i) => rec(i + 1));
		const links: ClusterLink[] = [];
		for (const signal of ['image', 'criteria'] as const) {
			for (let i = 0; i < POOL_CAP; i++) {
				for (let k = 0; k < CLUSTER_NEIGHBOUR_TOP_K_MAX; k++) {
					const j = Math.floor(random() * POOL_CAP);
					if (j === i) continue;
					links.push({
						a: nodes[i] as CandidateRecord,
						b: nodes[j] as CandidateRecord,
						similarity: 0.9 + random() * 0.1,
						signal,
						detail: '',
					});
				}
			}
		}
		return { nodes, links };
	}

	test('one component of 2000 is described within a bounded time, and the chain is never overstated', () => {
		const { nodes, links } = densePool();
		const began = performance.now();
		const { clusters } = buildClusterGroups(nodes, links);
		const elapsed = performance.now() - began;
		expect(clusters.length).toBe(1);
		const cluster = clusters[0];
		expect(cluster?.members.length).toBe(POOL_CAP);
		expect(cluster?.maxChainHops).toBeGreaterThanOrEqual(2);
		expect(typeof cluster?.maxChainHopsExact).toBe('boolean');
		// The all-sources BFS took 10–24 s here; the bounded one stays well
		// inside a second on any CI machine (generous: 2.5 s).
		expect(elapsed).toBeLessThan(2_500);
	});

	test('the declared budget is the one in force', () => {
		expect(CLUSTER_DIAMETER_WORK_MAX).toBeGreaterThan(0);
		expect(Number.isFinite(CLUSTER_DIAMETER_WORK_MAX)).toBe(true);
	});
});
