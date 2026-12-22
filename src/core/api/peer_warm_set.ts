/**
 * THE BOOT WARM PLAN (plan Q2.6): which modules the boot warm-up evaluates, the
 * core tree plus the peer facades a request can reach.
 *
 * Core reaches a peer only lazily, through `<peer>/api/` (CONVENTIONS §2
 * rationale 2; peer_boot_closure_tripwire). Lazy is not the same as late. The
 * boot warm-up (server.ts warmCoreModuleGraph, rationale 4) evaluates the module
 * graph SERIALLY before any listener exists, so no first burst of concurrent
 * requests can TDZ-poison the process. A facade that a request can reach must
 * therefore be warmed too. Which facades those are depends on the switches:
 *
 *   - `ai/api/rag.ts` when DEDALO_RAG_ENABLED is on. With RAG off, dd_rag_api
 *     refuses before any import (rag.disabled; see
 *     core/api/handlers/dd_rag_api.ts) and the write process registers no hook.
 *   - `ai/api/agent.ts` when DEDALO_AGENT_HTTP_ENABLED is on. With it off,
 *     dd_mcp_api refuses before any import.
 *   - `ai/api/identify.ts` ALWAYS. dd_identify_api's get_proposals has no
 *     switch of its own (its vision source works with RAG off) and loads the
 *     facade on its first call, so leaving it out would move that first
 *     evaluation under live traffic. Before Q2 the identify layer sat in the
 *     boot's static closure, so warming it costs what boot cost then. Its
 *     closure holds the vector store module; plan Q2.4 (a lazy RAG pool) makes
 *     evaluating it open and construct nothing.
 *   - `external/api/index.ts` ALWAYS. Core consults it on request paths whatever
 *     DEDALO_EXTERNAL_ENABLED says: a non-numeric section_id, the frontier scope,
 *     a component_external value, relation resolution. Before Q2 it sat in the
 *     boot's static closure, so warming it costs exactly what boot cost then.
 *
 * The AI capability flags are not here: `ai/api/capabilities.ts` is a peer leaf
 * that core imports statically, so the core pass already evaluates it.
 *
 * DIFFUSION is not planned here. It has no single enable switch (its targets
 * are configured per element), and the facades core reaches load on first use,
 * as they did before this plan existed. tool_export's export engine is the one
 * diffusion closure the boot evaluates, through the tool loader
 * (peer_boot_closure_tripwire BOOT_ACCEPTED_FACADES).
 *
 * Decided from configuration only (the AI settings leaf): no DB, no network, no
 * peer module.
 */

import { isAgentHttpEnabled, isRagEnabled } from '../../ai/api/settings.ts';

/** The switches the plan reads (injected by the unit test). */
export interface PeerSwitches {
	/** DEDALO_RAG_ENABLED: retrieval and the RAG write hooks. */
	rag: boolean;
	/** DEDALO_AGENT_HTTP_ENABLED: the assistant and the MCP bridge. */
	agent: boolean;
}

/** The live switches of this process. */
export function peerSwitches(): PeerSwitches {
	return { rag: isRagEnabled(), agent: isAgentHttpEnabled() };
}

/** The peer facades to warm, as paths relative to `src/`. */
export function peerWarmSet(switches: PeerSwitches = peerSwitches()): string[] {
	const set = ['external/api/index.ts', 'ai/api/identify.ts'];
	if (switches.rag) set.push('ai/api/rag.ts');
	if (switches.agent) set.push('ai/api/agent.ts');
	return set;
}

/**
 * THE warm-up list the boot consumes verbatim: the core modules, sorted, as
 * paths relative to `src/core/`, then the planned facades (`../<peer>/api/…`).
 * server.ts imports exactly this list in order, so a gate on this function is
 * a gate on the boot (peer_boot_closure_tripwire pins the consumer).
 */
export function bootWarmPlan(
	coreFiles: readonly string[],
	switches: PeerSwitches = peerSwitches(),
): string[] {
	return [...[...coreFiles].sort(), ...peerWarmSet(switches).map((facade) => `../${facade}`)];
}
