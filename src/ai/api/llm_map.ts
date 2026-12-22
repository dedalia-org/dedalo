/**
 * AI FACADE — the ontology LLM map builder (the MCP discovery machinery), reached
 * lazily by the ontology export (core/ontology/data_io.ts): an install that never
 * exports ontologies never loads the MCP tools.
 */

export { buildLlmMap } from '../mcp/tools/llm_map.ts';
