/**
 * dd_rag_api — core's static action table for the RAG retrieval API; the
 * handler BODIES live in the AI peer (src/ai/rag/api.ts) and are reached only
 * LAZILY, through the AI facade (src/ai/api/rag.ts).
 *
 * WHY A TABLE HERE AND THE BODIES THERE (plan Q2.3, owner decision 4 step 1).
 * The class+action allowlist (spec §7.1) is core's: dispatch must know every
 * action name without evaluating the peer, so the names are written here. The
 * bodies need the vector store, its pool and pgvector — the AI peer's — and
 * core reaches a peer only through `<peer>/api/`, only lazily (CONVENTIONS §2
 * rationale 2), so an install with RAG off never evaluates any of it. Gate:
 * peer_boot_closure_tripwire (the boot static closure holds no AI internal).
 *
 * THE KILL-SWITCH IS ANSWERED HERE, before any import (`isRagEnabled`, the AI
 * settings leaf): every action declines with `rag.disabled` — except
 * `embed_groups`, the capability probe the client fires unasked on every list
 * render, which ANSWERS `{groups: []}` so an install that never implemented RAG
 * shows its users nothing at all. The peer's handlers keep the same check as
 * their own backstop for a direct caller. `peer_boot_closure_tripwire` proves both
 * halves: with RAG off no action calls the peer loader, and the two answers are
 * the same envelope, action by action.
 *
 * End state (owner decision 4): these become ToolServerModules of `tool_rag`;
 * this table is the no-wire-change first step.
 */

import { isRagEnabled } from '../../../ai/api/settings.ts';
import { DedaloError, ok } from '../../errors/index.ts';
import type { ActionHandler } from '../handler_context.ts';

/** Every dd_rag_api action, in the peer's table order. Equality with the peer is gated. */
export const RAG_API_ACTIONS = [
	'semantic_search',
	'embed_groups',
	'retrieve',
	'get_agent_context',
	'similar_to',
	'ask',
	'similar_objects',
	'search_by_text_image',
	'characterize_object',
] as const;

/** The capability probe: answered empty, not refused, when RAG is off. */
const PROBE_ACTION = 'embed_groups';

/** Loads the peer's handler table. Injected by the gate, to prove when it is called. */
export type RagPeerLoader = () => Promise<Record<string, ActionHandler>>;

/** The peer's handler table, through the AI facade. Called only with RAG on. */
const loadRagPeer: RagPeerLoader = async () => {
	// lazy:boundary core reaches the RAG handlers only through the AI facade, and only with RAG on
	const { ragApiActions } = await import('../../../ai/api/rag.ts');
	return ragApiActions as Record<string, ActionHandler>;
};

/** One action: the kill-switch answer without the peer, else the peer's handler. */
function shellFor(action: string, peerActions: RagPeerLoader): ActionHandler {
	return async (rqo, context) => {
		if (!isRagEnabled()) {
			if (action === PROBE_ACTION) {
				return {
					status: 200,
					body: ok({ groups: [] }, { requestId: context.requestId, extend: { msg: 'ok' } }),
				};
			}
			throw new DedaloError('rag.disabled');
		}
		const handler = (await peerActions())[action];
		if (handler === undefined) {
			// The tables drifted apart (peer_boot_closure_tripwire pins them equal).
			throw new DedaloError('request.unknown_action', { details: { action } });
		}
		return handler(rqo, context);
	};
}

/**
 * The action table over a peer loader. Exported for the gate, which injects a
 * counting loader and proves that, with RAG off, no action ever calls it.
 */
export function buildRagApiActions(load: RagPeerLoader): Record<string, ActionHandler> {
	return Object.fromEntries(RAG_API_ACTIONS.map((action) => [action, shellFor(action, load)]));
}

/** The dd_rag_api action table (registered in dispatch.ts). */
export const ragApiActions: Record<string, ActionHandler> = buildRagApiActions(loadRagPeer);
