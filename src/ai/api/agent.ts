/**
 * AI FACADE — the assistant agent and the in-process MCP bridge, for core's
 * `dd_mcp_api` action class (core/api/handlers/dd_mcp_api.ts). Reached only
 * LAZILY, after the agent door (DEDALO_AGENT_HTTP_ENABLED + the tool grant) has
 * admitted the request: an install with the assistant off never evaluates the
 * agent loop, the model catalog, the providers or the MCP tool registry
 * (CONVENTIONS §2 rationale 2; gate: peer_boot_closure_tripwire). The types ride
 * the same door (erased at runtime, they still name only the facade).
 */

export { applyChangePlan } from '../agent/change_plan.ts';
export { buildAgentEgressPolicy } from '../agent/egress.ts';
export type { AgentImage } from '../agent/llm_provider.ts';
export {
	type AgentHistoryEntry,
	type AgentLoopEvent,
	type AgentRunOptions,
	type AgentRunResult,
	type AgentTurnMeter,
	runAgent,
} from '../agent/loop.ts';
export {
	type CatalogModel,
	ModelCatalogError,
	modelTurnMaxTokens,
	publicModelList,
	resolveProvider,
} from '../agent/model_catalog.ts';
export { type AgentUiContext, buildSystemPrompt } from '../agent/system_prompt.ts';
export { asToolResult, ok as structuredOk } from '../mcp/envelope.ts';
export {
	getToolSpec,
	type RegistryGates,
	registeredTools,
	runTool,
	toAgentToolDefinition,
} from '../mcp/registry.ts';
