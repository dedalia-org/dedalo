/**
 * TRIPWIRE: every READ tool the agent loop can execute is EGRESS-CLASSIFIED —
 * either gated by the addressed section (record content), exempt WITH A
 * REASON (ontology structure only), or a LOOP-LOCAL tool whose hits are judged one by one. This is MECHANICAL — it iterates
 * **AGENT_TOOLS** (the loop's ACTUAL tool surface: registry read tools PLUS
 * every loop-local tool), so a NEW tool of either kind that nobody classified
 * fails here, not by silently shipping record content to an external model
 * provider ("Memory projects" privacy requirement). (2026-07-22: previously
 * only dedalo_semantic_search was hard-coded — a second loop-local tool could
 * have shipped unclassified; sec review 4c.)
 *
 * Method (mirrors mcp_write_scope_tripwire): for each gated tool, a
 * restrict-all policy must refuse the call BEFORE any handler runs; the
 * exemption map requires a reason string, so a future content tool cannot
 * quietly join it. The loop-local RAG tools judge each hit with hitIsPublic
 * before the limit: its rule is asserted here, INCLUDING the contributors (a `rag:`
 * group chunk's snippet carries deep-resolved text from OTHER sections); that the loop
 * applies it is agent_loop.test.ts, 'what leaves for a provider is judged before the search'.
 */
// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rules): the hits are FABRICATED (no DB): the host section and its component are the phase-2 `test` clones, and the forbidden contributor is a second `test` section — the filter still sees two distinct tipos with opposite policies.

import { describe, expect, test } from 'bun:test';
import {
	EGRESS_GATED_READ_TOOLS,
	EGRESS_STRUCTURE_EXEMPT,
	gateAgentToolCall,
	hitIsPublic,
} from '../../src/ai/agent/egress.ts';
import { AGENT_TOOLS } from '../../src/ai/agent/loop.ts';
import { TOOL_REGISTRY } from '../../src/ai/mcp/registry.ts';

const RESTRICT_ALL = { external: true, policy: async () => 'restricted' as const };

/**
 * Loop-local tools (in AGENT_TOOLS but not the registry) whose egress cover is
 * the per-hit filter handed to the search. Adding a loop-local tool
 * means classifying it HERE (its search must take the loop's egress filter)
 * or in the egress sets — never nowhere.
 */
const LOOP_LOCAL_HIT_FILTERED = new Set(['dedalo_semantic_search', 'dedalo_retrieve_passages']);

describe('agent egress tripwire (mechanical classification of every read tool)', () => {
	test('every AGENT_TOOLS entry is classified in EXACTLY one bucket', () => {
		const registryNames = new Set(TOOL_REGISTRY.map((spec) => spec.name));
		const loopToolNames = AGENT_TOOLS.map((tool) => tool.name);
		expect(loopToolNames.length).toBeGreaterThanOrEqual(6);
		for (const name of loopToolNames) {
			const gated = EGRESS_GATED_READ_TOOLS.has(name);
			const exempt = name in EGRESS_STRUCTURE_EXEMPT;
			const hitFiltered = LOOP_LOCAL_HIT_FILTERED.has(name);
			const buckets = [gated, exempt, hitFiltered].filter(Boolean).length;
			if (buckets === 0) {
				throw new Error(
					`Unclassified agent tool "${name}": add it to EGRESS_GATED_READ_TOOLS, EGRESS_STRUCTURE_EXEMPT (with a reason), or LOOP_LOCAL_HIT_FILTERED (in this tripwire, with buildExternalEgressFilter wired in loop.ts)`,
				);
			}
			if (buckets > 1) {
				throw new Error(`Agent tool "${name}" is in ${buckets} egress buckets — pick one`);
			}
			// a hit-filtered tool must be genuinely loop-local (not a registry tool
			// dodging the pre-execution gate)
			if (hitFiltered && registryNames.has(name)) {
				throw new Error(`"${name}" is a REGISTRY tool — it must use the pre-execution gate`);
			}
		}
	});

	test('no stale classifications: every classified name exists in the registry', () => {
		const known = new Set(TOOL_REGISTRY.map((spec) => spec.name));
		for (const name of EGRESS_GATED_READ_TOOLS) {
			expect(known.has(name)).toBe(true);
		}
		for (const name of Object.keys(EGRESS_STRUCTURE_EXEMPT)) {
			expect(known.has(name)).toBe(true);
		}
	});

	test('every exemption carries a non-empty reason', () => {
		for (const [name, reason] of Object.entries(EGRESS_STRUCTURE_EXEMPT)) {
			expect(typeof reason).toBe('string');
			expect(reason.length).toBeGreaterThan(10);
			expect(name.startsWith('dedalo_')).toBe(true);
		}
	});

	test('every GATED tool is refused under a restrict-all policy (handler never runs)', async () => {
		for (const name of EGRESS_GATED_READ_TOOLS) {
			const refusal = await gateAgentToolCall(RESTRICT_ALL, name, {
				section_tipo: 'any1',
				section_id: 1,
			});
			expect(refusal).not.toBeNull();
			expect(refusal?.error.code).toBe('mcp.egress_restricted');
		}
	});

	/** The ids of the hits that may leave. */
	async function publicIds(
		policy: (sectionTipo: string) => Promise<'public' | 'restricted'>,
		hits: Parameters<typeof hitIsPublic>[1][],
	): Promise<number[]> {
		const ids: number[] = [];
		for (const hit of hits) {
			if (await hitIsPublic({ external: true, policy }, hit)) ids.push(hit.section_id);
		}
		return ids;
	}

	test('a hit of a restricted record never leaves', async () => {
		const hits = [
			{ section_tipo: 'test6813', section_id: 1 },
			{ section_tipo: 'test6099', section_id: 2 },
		];
		expect(await publicIds(async () => 'restricted', hits)).toEqual([]);
		const second = async (tipo: string) => (tipo === 'test6099' ? 'restricted' : 'public');
		expect(await publicIds(second, hits)).toEqual([1]);
	});

	test('CONTRIBUTOR rule: a public host leaking a forbidden contributor is dropped', async () => {
		const policy = async (tipo: string) => (tipo === 'test6813' ? 'public' : 'restricted');
		const hits = [
			// group chunk whose deep-resolved text came from the forbidden test6099
			{
				section_tipo: 'test6813',
				section_id: 1,
				component_tipo: 'rag:card',
				contributors: ['test6099'],
			},
			// group chunk fed only by its own section — passes
			{
				section_tipo: 'test6813',
				section_id: 2,
				component_tipo: 'rag:card',
				contributors: ['test6813'],
			},
		];
		expect(await publicIds(policy, hits)).toEqual([2]);
	});

	test('FAIL-CLOSED: a rag: group chunk with NO contributor metadata is dropped', async () => {
		const hits = [
			{ section_tipo: 'test6813', section_id: 1, component_tipo: 'rag:card', contributors: [] },
			// non-group chunk (image path / pre-group) with no contributors passes on host alone
			{ section_tipo: 'test6813', section_id: 2, component_tipo: 'test6835' },
		];
		expect(await publicIds(async () => 'public', hits)).toEqual([2]);
	});
});
