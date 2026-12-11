/**
 * DIFF-C for every record the publication WALK reaches without queueing it
 * (RCY-242 class, review-diff S2/S3 2026-12-11). A reached record's content
 * lands in the OWNER's public value, so one the run's principal may not read
 * must contribute NOTHING and must not even be read.
 *
 *   1. add_parents ANCESTORS (buildAncestorChain — the builder ancestorChainOf
 *      wires): a refused ancestor is dropped before its node (term, typology)
 *      is read; the allowed control keeps it.
 *   2. iri LABEL FRAMES (iriFrameLabelReader — iriTitlesByItemId wires it): a
 *      refused frame target yields no title and is never loaded.
 *   3. THE PRODUCER CENSUS (FN_PRODUCER_FRONTIER): every component ddo fn the
 *      resolver dispatches, every ported hop fn and the component_info door is
 *      classified; the set read from the SOURCE must equal the map's keys (a
 *      new producer cannot ship unclassified), and the `ungated` carve-outs are
 *      PINNED (shrink-only: adding one is red here; closing one edits the pin).
 *
 * The iconography hop is gated end to end on the zzdif domain under a scoped
 * principal: diffusion_frontier_scope_native LAW 5.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import type { ResolvedLink } from '../../src/diffusion/resolve/record_ir.ts';
import {
	buildAncestorChain,
	FN_PRODUCER_FRONTIER,
	iriFrameLabelReader,
} from '../../src/diffusion/resolve/resolver.ts';

const RESOLVER_SOURCE = readFileSync(
	new URL('../../src/diffusion/resolve/resolver.ts', import.meta.url),
	'utf8',
);

/** The carve-outs as of 2026-12-11 — SHRINK-ONLY (see the header). */
const UNGATED_PIN = [
	'component_info',
	'get_diffusion_v5_references_html',
	'map_parent_to_norder',
	'parse_tag_to_html',
];

describe('reached targets pass the frontier (RCY-242 class)', () => {
	test('add_parents: a refused ancestor is dropped before it is read; the control keeps it', async () => {
		const self: ResolvedLink = { sectionTipo: 'zzrt1', sectionId: 7 };
		const ancestors = [
			{ section_tipo: 'zzrt1', section_id: 3 },
			{ section_tipo: 'zzrt2', section_id: 9 }, // the unreadable one
			{ section_tipo: 'zzrt1', section_id: 1 },
		];
		const run = async (refuse: string | null) => {
			const read: string[] = [];
			const chain = await buildAncestorChain(self, {
				parentsOf: async () => ancestors,
				nodeOf: async (sectionTipo, sectionId) => {
					read.push(`${sectionTipo}/${sectionId}`);
					return { sectionTipo, sectionId, term: { 'lg-eng': `t${sectionId}` } };
				},
				allowed: async (sectionTipo, sectionId) => `${sectionTipo}/${sectionId}` !== refuse,
			});
			return { chain: chain.map((node) => `${node.sectionTipo}/${node.sectionId}`), read };
		};
		const admitted = await run(null);
		expect(admitted.chain).toEqual(['zzrt1/7', 'zzrt1/3', 'zzrt2/9', 'zzrt1/1']);
		const refused = await run('zzrt2/9');
		expect(refused.chain).toEqual(['zzrt1/7', 'zzrt1/3', 'zzrt1/1']);
		expect(refused.read).not.toContain('zzrt2/9');
	});

	test('iri label frame: a refused target yields no title and is never loaded', async () => {
		const frame = { sectionTipo: 'zzrt3', sectionId: 9, frameTipo: 'dd560', labelTipos: [] };
		const loads: string[] = [];
		const loadRecord = async (sectionTipo: string, sectionId: number | string) => {
			loads.push(`${sectionTipo}/${sectionId}`);
			return null as MatrixRecord | null;
		};
		const refused = iriFrameLabelReader({ allowed: async () => false, loadRecord });
		expect(await refused(frame)).toBeNull();
		expect(loads).toEqual([]);
		// Control: an admitted frame IS loaded (the guard, not the fixture, decides).
		const admitted = iriFrameLabelReader({ allowed: async () => true, loadRecord });
		await admitted(frame);
		expect(loads).toEqual(['zzrt3/9']);
	});

	test('every value producer is classified; the ungated carve-outs are pinned', () => {
		const fnBody = RESOLVER_SOURCE.slice(
			RESOLVER_SOURCE.indexOf('export async function resolveComponentFnAtoms('),
		);
		const switchBody = fnBody.slice(0, fnBody.indexOf('\n}\n'));
		const componentFns = [...switchBody.matchAll(/\bcase '([a-z0-9_]+)':/g)].map(
			(match) => match[1] as string,
		);
		const hopSet = /const PORTED_HOP_FNS = new Set\(\[([^\]]*)\]\)/.exec(RESOLVER_SOURCE);
		expect(hopSet).not.toBeNull();
		const hopFns = [...(hopSet?.[1] ?? '').matchAll(/'([a-z0-9_]+)'/g)].map(
			(match) => match[1] as string,
		);
		// Non-degenerate: the census found the dispatch it claims to read.
		expect(componentFns.length).toBeGreaterThanOrEqual(8);
		expect(hopFns).toContain('get_diffusion_iconography');
		const producers = new Set([...componentFns, ...hopFns, 'component_info']);
		expect(Object.keys(FN_PRODUCER_FRONTIER).sort()).toEqual([...producers].sort());

		const ungated = Object.entries(FN_PRODUCER_FRONTIER)
			.filter(([, entry]) => entry.reach === 'ungated')
			.map(([fn]) => fn)
			.sort();
		expect(ungated, 'a NEW ungated producer — gate it, or argue the carve-out').toEqual(
			UNGATED_PIN,
		);
		for (const [fn, entry] of Object.entries(FN_PRODUCER_FRONTIER)) {
			expect(entry.reason.length, `${fn}: a classification needs its reason`).toBeGreaterThan(10);
		}
		expect(FN_PRODUCER_FRONTIER.get_diffusion_iconography?.reach).toBe('frontier');
	});
});
