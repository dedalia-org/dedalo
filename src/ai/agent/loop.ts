/**
 * The Dédalo agent loop (spec §8; DoD: "AI tools denied exactly where humans
 * are denied").
 *
 * A manual tool-use loop over the SAME shared tool registry the MCP server
 * exposes (src/ai/mcp/registry.ts) plus the RAG semantic search — every tool
 * call executes under the caller's `Principal` through `runTool`, so the
 * agent can never read, search, or retrieve anything the human API would deny
 * that user, and every result reaches the model as the same structured
 * envelope (with its model-facing hints) the MCP surfaces emit. Failed tools
 * return `is_error` results (the model can adapt); the loop is capped at
 * MAX_ITERATIONS and returns the transcript for auditability.
 *
 * WRITE MODE (the propose→confirm→apply harness): the model gets the READ
 * tools plus ONE synthetic tool, `propose_change_plan`. NO write ever executes
 * inside the loop — a valid proposal is validated (labels stamped to tipos,
 * every gate dry-run) and ENDS the turn, returning the resolved plan + hash
 * for the human to confirm; the confirmed plan executes later through
 * applyChangePlan (src/ai/agent/change_plan.ts). An invalid proposal comes
 * back to the model as an is_error tool result so it can repair and re-propose.
 *
 * EGRESS (src/ai/agent/egress.ts): when the conversation's model is EXTERNAL,
 * every record-content tool call is gated BEFORE its handler runs and
 * semantic-search hits are filtered per record — restricted repository
 * content never enters an external model context. Local models are never
 * gated; the stdio server and mcp_proxy are unaffected (no model involved).
 * Every provider call passes the PROVIDER DOOR (egress_door.ts): each
 * transcript entry is minted with its clearance and the whole request is
 * judged before it leaves — the UI context summary and an unsealed resent
 * answer never reach an external model (RCX-027).
 *
 * MULTI-TURN is stateless: the caller resends prior user/assistant TEXT
 * (AgentHistoryEntry[]) each turn — tool traffic is never replayed (an
 * untrusted client could spoof tool results, i.e. fabricated grounding), the
 * model re-runs tools when it needs data. The loop returns the ready-to-
 * resend history for the next turn.
 *
 * The LLM side is a seam (llm_provider.ts): the offline gates drive the loop
 * with a deterministic scripted provider; production plugs in the official
 * Anthropic SDK provider (anthropic_provider.ts) or the OpenAI-compatible
 * local provider (openai_compat_provider.ts) via the model catalog.
 */

import { trimHistory } from '../../core/concepts/agent_history.ts';
import { toDedaloError, toStructuredErr } from '../../core/errors/convert.ts';
import { DedaloError } from '../../core/errors/dedalo_error.ts';
import { logError } from '../../core/errors/log.ts';
import { reportDegraded } from '../../core/errors/swallow.ts';
import { getSectionRealTipo } from '../../core/ontology/resolver.ts';
import { refusedUnderMaintenance } from '../../core/security/maintenance_gate.ts';
import type { Principal } from '../../core/security/permissions.ts';
import { isRagEnabled } from '../api/settings.ts';
import {
	AGENT_TOOL_RESULT_MAX_CHARS,
	AGENT_TURN_RESULTS_MAX_CHARS,
	agentToolCallsPerTurn,
	agentToolConcurrency,
	mapBounded,
} from '../bounds.ts';
import { defaultRagEgressEnv, egressDecision, ragEgressPolicy } from '../egress_decision.ts';
import {
	assertOpenToCaller,
	getToolSpec,
	type RegistryGates,
	registeredTools,
	runTool,
	toAgentToolDefinition,
} from '../mcp/registry.ts';
import { getEmbeddingProvider } from '../rag/embedding_provider.ts';
import type { RetrievalReport } from '../rag/gated_window.ts';
import {
	contributorEgressSections,
	type RagSearchHit,
	retrievePassages,
	semanticSearch,
} from '../rag/retrieval.ts';
import { utf8TokenCeiling } from '../usage_tokens.ts';
import { type ValidatedChangePlan, validateChangePlan } from './change_plan.ts';
import {
	type AgentEgressOptions,
	egressRefusal,
	gateAgentToolCall,
	gateAgentToolResult,
	hitIsPublic,
} from './egress.ts';
import {
	type AgentHistoryEntry,
	assistantEntry,
	historyAnswer,
	historyEntries,
	judgeTurnRequest,
	questionEntry,
	sealAnswer,
	toolResult,
	toolResultsEntry,
} from './egress_door.ts';
import type {
	AgentAssistantTurn,
	AgentImage,
	AgentLlmProvider,
	AgentToolDefinition,
	AgentToolResult,
	AgentToolUse,
	AgentTranscriptEntry,
	AgentTurnDelta,
	AgentTurnUsage,
	JudgedTurnRequest,
} from './llm_provider.ts';
import { providerAnswer } from './llm_provider.ts';
import { type AgentUiContext, buildSystemPrompt } from './system_prompt.ts';

export type { AgentHistoryEntry } from './egress_door.ts';

/** Hard cap on model turns — a runaway-loop backstop, not a tuning knob. */
const MAX_ITERATIONS = 12;

/**
 * The TOKEN METER of one run (security/ai_spend.ts behind it; RCX-030). The
 * spend is reserved PER PROVIDER CALL, before the call, for the call's whole
 * possible cost: an upper bound of its INPUT (`requestTokenCeiling` — the
 * resent history, the context block, the tool results carried so far) plus the
 * most OUTPUT one turn may produce. A reservation that would pass the caller's
 * daily limit throws (`ai.budget_exhausted`) and the run stops there; each
 * reservation is settled with that turn's reported usage, or stays charged
 * whole when the provider reported none or the call failed. Required: a run
 * cannot be started without one.
 */
export interface AgentTurnMeter {
	/** The most output tokens one provider turn may produce (the model's max_tokens). */
	readonly outputTokensPerTurn: number;
	/** Reserve `tokens` before a provider call; throws when it would pass the limit. */
	reserve(tokens: number): Promise<{ settle(reported: number | null): Promise<void> }>;
	/** Charge one query embedding for an agent RAG tool call (SEC7-005/025). */
	chargeEmbed?(toolName: string): Promise<void>;
}

/**
 * Upper bound of one image's input tokens. Providers price an image by its
 * PIXELS after their own downscale (≈1.6k tokens at the Anthropic ceiling,
 * ≈1.1k for OpenAI high detail, ≈2.9k for the largest LLaVA tilings), never by
 * its bytes — so a fixed ceiling above all of them, not the base64 length.
 */
export const IMAGE_TOKEN_CEILING = 8_192;

/** Per-entry allowance for the provider's own message framing (role markers, block wrappers). */
const ENTRY_FRAMING_TOKENS = 16;

/**
 * An UPPER BOUND of a request's input tokens: its UTF-8 bytes (a byte-level
 * tokenizer never emits a token for less than one byte) with images priced at
 * IMAGE_TOKEN_CEILING instead of their base64, plus per-entry framing.
 */
export function requestTokenCeiling(request: JudgedTurnRequest): number {
	let images = 0;
	const textual = JSON.stringify(request, (key, value) => {
		if (key === 'images' && Array.isArray(value)) {
			images += value.length;
			return undefined;
		}
		return value;
	});
	const bytes = utf8TokenCeiling(textual);
	return bytes + images * IMAGE_TOKEN_CEILING + request.transcript.length * ENTRY_FRAMING_TOKENS;
}

/**
 * THE METERED CALL: reserve input ceiling + output, call, settle with the
 * turn's reported usage (none reported, or a throw: the reservation stays).
 */
async function meteredTurn(
	provider: AgentLlmProvider,
	request: JudgedTurnRequest,
	meter: AgentTurnMeter,
	onEvent: ((event: AgentTurnDelta) => void) | undefined,
): Promise<AgentAssistantTurn> {
	const reservation = await meter.reserve(requestTokenCeiling(request) + meter.outputTokensPerTurn);
	let turn: AgentAssistantTurn | undefined;
	try {
		turn = await providerAnswer(provider.createTurn(request, onEvent));
		return turn;
	} finally {
		await reservation.settle(reportedRunTokens(turn?.usage));
	}
}

/**
 * Every count field of AgentTurnUsage. `satisfies` + the exhaustiveness check
 * below make a field added to the interface and left out here a COMPILE error,
 * so no reported category can fall out of settlement or the run's totals
 * (RCY-082: cache writes did).
 */
export const AGENT_USAGE_KEYS = [
	'input_tokens',
	'output_tokens',
	'cache_creation_input_tokens',
	'cache_read_input_tokens',
	'total_tokens',
] as const satisfies readonly (keyof AgentTurnUsage)[];
type _UsageKeysExhaustive =
	Exclude<keyof AgentTurnUsage, (typeof AGENT_USAGE_KEYS)[number]> extends never ? true : never;
const _usageKeysExhaustive: _UsageKeysExhaustive = true;
void _usageKeysExhaustive;

/**
 * A turn's reported usage as ONE token count — every token the provider
 * billed: the sum of the named categories (input + output + cache writes +
 * cache reads), floored by the provider's own billed total — or null when the
 * provider reported none, which keeps the full reservation charged.
 */
export function reportedRunTokens(usage: AgentTurnUsage | undefined): number | null {
	if (usage === undefined) return null;
	const parts = AGENT_USAGE_KEYS.filter((key) => key !== 'total_tokens')
		.map((key) => usage[key])
		.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
	const total = usage.total_tokens;
	const hasTotal = typeof total === 'number' && Number.isFinite(total);
	if (parts.length === 0 && !hasTotal) return null;
	const named = parts.reduce((sum, value) => sum + value, 0);
	return hasTotal ? Math.max(total, named) : named;
}

/** The RAG tools are loop-local (they are not part of the MCP registry). */
const SEMANTIC_SEARCH_TOOL: AgentToolDefinition = {
	name: 'dedalo_semantic_search',
	description:
		'Hybrid semantic + lexical search over indexed record texts — find RECORDS by meaning ' +
		'(cross-lingual). Returns scored snippets with their (section_tipo, section_id). ' +
		'Optionally narrow to sections (section_tipo) or to one embed facet (group, e.g. ' +
		'"card" vs "fulltext"). For the exact passages behind an answer, follow up with ' +
		'dedalo_retrieve_passages.',
	input_schema: {
		type: 'object',
		properties: {
			query: { type: 'string' },
			limit: { type: 'number' },
			section_tipo: {
				description: 'Narrow to these section tipos (string or array).',
				anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
			},
			group: {
				type: 'string',
				description: 'Embed-group facet id (slug) — search only that facet.',
			},
		},
		required: ['query'],
	},
};

/** Passage-level retrieval: the grounding/citation companion to semantic search. */
const RETRIEVE_PASSAGES_TOOL: AgentToolDefinition = {
	name: 'dedalo_retrieve_passages',
	description:
		'Retrieve the exact PASSAGES (chunks) matching a query — use these to ground and CITE ' +
		'answers: each passage carries (section_tipo, section_id, chunk_index), its text and, when ' +
		'it has one, its place: tc_in/tc_out (the spoken moment) or page. ' +
		'Prefer a small limit; cite as "Label (section_tipo/section_id)".',
	input_schema: {
		type: 'object',
		properties: {
			query: { type: 'string' },
			limit: { type: 'number', description: 'Max passages (default 8, cap 20).' },
			section_tipo: {
				description: 'Narrow to these section tipos (string or array).',
				anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
			},
			group: {
				type: 'string',
				description: 'Embed-group facet id (slug) — retrieve only that facet.',
			},
		},
		required: ['query'],
	},
};

/** Group-id slug grammar (api.ts optionGroup parity); invalid ⇒ treated as absent. */
const GROUP_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Read the optional scope/group args shared by the two RAG tools. */
function readRagToolArgs(input: Record<string, unknown>): {
	scope: string[] | undefined;
	group: string | undefined;
} {
	const rawScope = input.section_tipo;
	let scope: string[] | undefined;
	if (typeof rawScope === 'string' && rawScope !== '') {
		scope = [rawScope];
	} else if (Array.isArray(rawScope)) {
		const cleaned = rawScope.filter((x): x is string => typeof x === 'string' && x !== '');
		if (cleaned.length > 0) scope = cleaned;
	}
	const rawGroup = typeof input.group === 'string' ? input.group.trim() : '';
	const group = GROUP_SLUG_RE.test(rawGroup) ? rawGroup : undefined;
	return { scope, group };
}

/** The synthetic write-mode tool: propose (never execute) a change plan. */
const PROPOSE_TOOL: AgentToolDefinition = {
	name: 'propose_change_plan',
	description:
		'Propose a change plan for human confirmation. NOTHING is written when ' +
		'you call this — a human reviews the resolved plan first. Each op is one ' +
		'write tool call; {ref: "<op_id>"} is the section_id of a record an earlier ' +
		"op created, always beside that record's own section_tipo. Call it at most " +
		'once, with the COMPLETE plan.',
	input_schema: {
		type: 'object',
		properties: {
			plan_version: { const: 1 },
			summary: { type: 'string', description: 'What the plan does, one sentence.' },
			ops: {
				type: 'array',
				items: {
					type: 'object',
					properties: {
						op_id: { type: 'string' },
						tool: {
							type: 'string',
							description:
								'A write tool: dedalo_create_record, dedalo_find_or_create, ' +
								'dedalo_set_field, dedalo_portal_link, dedalo_portal_unlink, ' +
								'dedalo_upload_media, dedalo_save_component, dedalo_delete_record, ' +
								'dedalo_duplicate_record.',
						},
						args: { type: 'object' },
						summary: { type: 'string', description: 'Human-readable one-liner for this op.' },
					},
					required: ['op_id', 'tool', 'args', 'summary'],
				},
			},
		},
		required: ['plan_version', 'summary', 'ops'],
	},
};

/**
 * The READ tool surface offered to the model (writes only ever travel the
 * propose→confirm→apply path) plus the RAG semantic search.
 */
export const AGENT_TOOLS: AgentToolDefinition[] = [
	...registeredTools().map(toAgentToolDefinition),
	SEMANTIC_SEARCH_TOOL,
	RETRIEVE_PASSAGES_TOOL,
];

/** Argument keys worth surfacing in a human-readable tool summary. */
const SUMMARY_KEYS = [
	'section_tipo',
	'section_id',
	'component_tipo',
	'tipo',
	'query',
	'name',
	'label',
	'path',
	'filter',
	'limit',
] as const;

/**
 * A short human-readable summary of a tool call for UI activity chips
 * ("dedalo_search_records: section_tipo=oh1 query=Pujol"). Pure; capped.
 */
export function summarizeToolArgs(input: Record<string, unknown>): string {
	const parts: string[] = [];
	for (const key of SUMMARY_KEYS) {
		const value = input[key];
		if (value === undefined || value === null) continue;
		const rendered = typeof value === 'object' ? JSON.stringify(value) : String(value);
		parts.push(`${key}=${rendered}`);
	}
	const summary = parts.join(' ');
	return summary.length > 140 ? `${summary.slice(0, 139)}…` : summary;
}

/**
 * The result of a tool whose own code threw: the ONE converter's structured
 * error (a code and the registry's fixed sentence the model can adapt to) —
 * never the exception's text, which is the server's (a driver message, a path,
 * a host) while a tool result enters the model's context (an EXTERNAL
 * provider's, when one is configured) and the stored transcript. The words go
 * to the log (T2 S09-b; ERRORS_SPEC §2).
 */
function failedToolResult(toolUseId: string, name: string, error: unknown): AgentToolResult {
	logError(toDedaloError(error), { subsystem: `agent/${name}` });
	return {
		tool_use_id: toolUseId,
		content: JSON.stringify(toStructuredErr(error)),
		is_error: true,
	};
}

/**
 * Pre-query gate for agent RAG tools (SEC7-005, SEC7-025, SEC7-027):
 *  - disables RAG tools cleanly when DEDALO_RAG_ENABLED is false;
 *  - prevents off-premises embedding endpoints from receiving local-LLM tool
 *    queries synthesized from forbidden/restricted records (or external-LLM
 *    queries targeting forbidden/virtual-backed sections);
 *  - gates forbidden or default-deny unscoped searches BEFORE querying the
 *    store or embedder (no existence oracle).
 */
async function gateAgentRagTool(
	name: string,
	scope: string[] | undefined,
	egress?: AgentEgressOptions,
): Promise<AgentToolResult | { ok: true }> {
	if (!isRagEnabled()) {
		return {
			tool_use_id: '',
			content: JSON.stringify(toStructuredErr(new DedaloError('rag.disabled'))),
			is_error: true,
		};
	}
	if (egress?.external === true) {
		if (scope !== undefined && scope.length > 0) {
			for (const sectionTipo of scope) {
				if ((await egress.policy(sectionTipo, 0)) === 'restricted') {
					return {
						tool_use_id: '',
						content: JSON.stringify(
							egressRefusal(
								`${name}: section ${sectionTipo} is restricted from external model providers`,
							),
						),
						is_error: true,
					};
				}
			}
		} else if ((await egress.policy('__unscoped_default__', 0)) === 'restricted') {
			return {
				tool_use_id: '',
				content: JSON.stringify(
					egressRefusal(
						`${name}: unscoped semantic search is restricted under external egress default-deny`,
					),
				),
				is_error: true,
			};
		}
	}
	const embedProvider = getEmbeddingProvider();
	if (embedProvider.egress.offPremises) {
		const ragPolicy = ragEgressPolicy(defaultRagEgressEnv());
		if (egress?.external !== true) {
			if (!ragPolicy.allowExternalDefault || ragPolicy.forbiddenSections.size > 0) {
				return {
					tool_use_id: '',
					content: JSON.stringify(
						egressRefusal(
							`${name}: embedding endpoint is off-premises and repository content egress is restricted`,
						),
					),
					is_error: true,
				};
			}
		} else {
			const expanded = new Set<string>(scope ?? []);
			for (const sec of [...expanded]) {
				const real = await tryResolveRealSection(sec);
				if (real !== null && real !== '' && real !== sec) expanded.add(real);
			}
			const verdict = egressDecision({
				egress: embedProvider.egress,
				content: { kind: 'records', sections: expanded },
				policy: ragPolicy,
			});
			if (!verdict.allowed) {
				return {
					tool_use_id: '',
					content: JSON.stringify(egressRefusal(`${name}: ${verdict.reason}`)),
					is_error: true,
				};
			}
		}
	}
	return { ok: true };
}

/** Pre-limit external-egress filter for RAG candidates (SEC7-027). */
function buildExternalEgressFilter(egress: AgentEgressOptions | undefined) {
	if (egress?.external !== true) return undefined;
	return (candidate: {
		sectionTipo: string;
		sectionId: number;
		componentTipo: string;
		chunkMeta: Record<string, unknown> | null;
	}) =>
		hitIsPublic(egress, {
			section_tipo: candidate.sectionTipo,
			section_id: candidate.sectionId,
			component_tipo: candidate.componentTipo,
			contributors: contributorEgressSections(candidate.chunkMeta),
		});
}

function clampRagLimit(raw: unknown, fallback: number, max: number): number {
	const requested = Number(raw ?? fallback);
	return Number.isFinite(requested) ? Math.min(Math.max(requested, 1), max) : fallback;
}

/** A RAG tool's payload: the bare list for a local model, unless there is more to say. */
function ragPayload(
	named: Record<string, unknown>,
	list: unknown[],
	report: RetrievalReport,
	egress: AgentEgressOptions | undefined,
): unknown {
	if (report.partial) return { ...named, partial: true };
	return egress?.external === true ? named : list;
}

async function executeSemanticSearch(
	principal: Principal,
	input: Record<string, unknown>,
	toolUseId: string,
	egress?: AgentEgressOptions,
	meter?: AgentTurnMeter,
): Promise<AgentToolResult> {
	const name = 'dedalo_semantic_search';
	try {
		const query = String((input as { query: unknown }).query ?? '');
		// Clamp like the registry search tools do (dd_rag_api MAX_TOP_K parity):
		// an injected `limit` would otherwise drive hybridCandidates' over-fetch
		// (limit*4) unbounded.
		const limit = clampRagLimit((input as { limit?: unknown }).limit, 10, 50);
		const { scope, group } = readRagToolArgs(input);
		const gate = await gateAgentRagTool(name, scope, egress);
		if (!('ok' in gate)) return { ...gate, tool_use_id: toolUseId };
		await meter?.chargeEmbed?.(name);
		const extraFilter = buildExternalEgressFilter(egress);
		const report: RetrievalReport = { partial: false };
		const hits = await semanticSearch(principal, query, limit, scope, group, extraFilter, report);
		const payload = ragPayload({ hits }, hits, report, egress);
		return { tool_use_id: toolUseId, content: JSON.stringify(payload), is_error: false };
	} catch (error) {
		return failedToolResult(toolUseId, name, error);
	}
}

async function executeRetrievePassages(
	principal: Principal,
	input: Record<string, unknown>,
	toolUseId: string,
	egress?: AgentEgressOptions,
	meter?: AgentTurnMeter,
): Promise<AgentToolResult> {
	const name = 'dedalo_retrieve_passages';
	try {
		const query = String((input as { query: unknown }).query ?? '');
		// Small default/cap: passages are chunk-sized (~450 tokens) and every
		// tool result is re-carried through up to MAX_ITERATIONS resends.
		const limit = clampRagLimit((input as { limit?: unknown }).limit, 8, 20);
		const { scope, group } = readRagToolArgs(input);
		const gate = await gateAgentRagTool(name, scope, egress);
		if (!('ok' in gate)) return { ...gate, tool_use_id: toolUseId };
		await meter?.chargeEmbed?.(name);
		const extraFilter = buildExternalEgressFilter(egress);
		// Over-fetch, then one language per document: a limit-N list would otherwise fill
		// with translations of one passage.
		const report: RetrievalReport = { partial: false };
		const raw = await retrievePassages(
			principal,
			query,
			Math.min(limit * 3, 50),
			scope,
			group,
			extraFilter,
			report,
		);
		const passages = oneLanguagePerDocument(raw).slice(0, limit);
		const payload = ragPayload({ passages }, passages, report, egress);
		return { tool_use_id: toolUseId, content: JSON.stringify(payload), is_error: false };
	} catch (error) {
		return failedToolResult(toolUseId, name, error);
	}
}

/**
 * The passages of each document (a record's embed group) in ONE language: its best-ranked
 * one. The indexer stores a document per (group, LANG) and cuts each on its own, so chunk N
 * of a translation is not chunk N of another — an index as identity dropped real passages
 * and kept their translations (RDA-848). The storage tipo names the group: `rag:card` and
 * `rag:fulltext` of one record are different texts (RDA-521).
 */
function oneLanguagePerDocument(ranked: readonly RagSearchHit[]): RagSearchHit[] {
	const chosen = new Map<string, string>();
	return ranked.filter((passage) => {
		const document = `${passage.section_tipo}|${passage.section_id}|${passage.component_tipo}`;
		const lang = chosen.get(document) ?? passage.lang;
		chosen.set(document, lang);
		return passage.lang === lang;
	});
}

/** Resolve a virtual section's real backing section; returns null when ontology is unavailable. */
async function tryResolveRealSection(sectionTipo: string): Promise<string | null> {
	try {
		return await getSectionRealTipo(sectionTipo);
	} catch (error) {
		reportDegraded('agent', 'egress.resolve_real_section', error);
		return null;
	}
}

/** Execute one READ tool call under the principal. Errors become is_error results. */
async function executeTool(
	principal: Principal,
	name: string,
	input: Record<string, unknown>,
	toolUseId: string,
	egress?: AgentEgressOptions,
	meter?: AgentTurnMeter,
): Promise<AgentToolResult> {
	if (name === 'dedalo_semantic_search') {
		return executeSemanticSearch(principal, input, toolUseId, egress, meter);
	}
	if (name === 'dedalo_retrieve_passages') {
		return executeRetrievePassages(principal, input, toolUseId, egress, meter);
	}

	const spec = getToolSpec(name);
	// The loop executes only read tools; an unknown OR write-tool name is
	// refused the same way (the model can adapt, nothing executes).
	if (spec === undefined || spec.write) {
		return { tool_use_id: toolUseId, content: `Unknown tool: ${name}`, is_error: true };
	}
	if (egress !== undefined) {
		// External-egress gate BEFORE the handler runs (fail-closed).
		const refusal = await gateAgentToolCall(egress, name, input);
		if (refusal !== null) {
			return { tool_use_id: toolUseId, content: JSON.stringify(refusal), is_error: true };
		}
	}
	const envelope = await runTool(spec, principal, input);
	if (egress !== undefined && envelope.ok) {
		// ...and again on the RESULT: a public record can resolve labels of
		// records in a restricted section through its portals (egress.ts).
		const refusal = await gateAgentToolResult(egress, name, envelope);
		if (refusal !== null) {
			return { tool_use_id: toolUseId, content: JSON.stringify(refusal), is_error: true };
		}
	}
	return {
		tool_use_id: toolUseId,
		content: JSON.stringify(envelope),
		is_error: !envelope.ok,
	};
}

/** The user question: plain text, or text with attached images (vision). */
export type AgentQuestion = string | { text: string; images?: AgentImage[] };

/** Loop progress events, forwarded to the streaming surface. */
export type AgentLoopEvent =
	| AgentTurnDelta
	| { type: 'tool_use'; id: string; name: string; summary: string }
	| { type: 'tool_result'; id: string; name: string; ok: boolean; code?: string }
	| { type: 'iteration'; n: number; max: number };

export interface AgentRunOptions {
	/** 'read' (default) or 'write' — write adds propose_change_plan. */
	mode?: 'read' | 'write';
	/** Write-section allowlist forwarded into plan validation. */
	writableSections?: Set<string>;
	/** Prior conversation turns (client-resent; the server holds no state). */
	history?: AgentHistoryEntry[];
	/** What the user is currently viewing (prepended to THIS turn only). */
	uiContext?: AgentUiContext;
	/** The conversation's egress posture (external models gate record content). */
	egress?: AgentEgressOptions;
	/** Progress sink for the streaming surface. */
	onEvent?: (event: AgentLoopEvent) => void;
	/** Prebuilt system prompt; defaults to buildSystemPrompt(mode, egress). */
	systemPrompt?: string;
	/** The per-turn spend meter (RCX-030) — required: no unmetered run. */
	meter: AgentTurnMeter;
}

export interface AgentRunResult {
	/** The model's final text answer. */
	answer: string;
	/** Full transcript (question, turns, tool results) for auditing. */
	transcript: AgentTranscriptEntry[];
	/** Why the loop ended. */
	stop: 'end_turn' | 'max_iterations' | 'refusal' | 'max_tokens' | 'change_plan';
	/** The validated plan awaiting human confirmation (write mode only). */
	change_plan?: ValidatedChangePlan;
	/** Accumulated provider usage across the run's turns (when reported). */
	usage: AgentTurnUsage;
	/** Ready-to-resend text history for the caller's NEXT turn. */
	history: AgentHistoryEntry[];
}

function accumulateUsage(usage: AgentTurnUsage, turnUsage?: AgentTurnUsage): void {
	if (turnUsage === undefined) return;
	for (const key of AGENT_USAGE_KEYS) {
		const value = turnUsage[key];
		if (typeof value === 'number') usage[key] = (usage[key] ?? 0) + value;
	}
}

/**
 * Build ready-to-resend history: trimmed to what the door accepts back (trimHistory), the
 * answer never empty (`historyAnswer`); external runs seal it (egress_door.ts).
 */
function buildAgentHistory(
	prior: readonly AgentHistoryEntry[],
	questionText: string,
	answer: string,
	userId: number,
	egress: AgentEgressOptions | undefined,
): AgentHistoryEntry[] {
	const text = historyAnswer(answer);
	return trimHistory([
		...prior,
		{ role: 'user', text: questionText },
		egress?.external === true
			? { role: 'assistant', text, seal: sealAnswer(userId, text) }
			: { role: 'assistant', text },
	]);
}

function makeRefusedResult(
	egress: AgentEgressOptions | undefined,
	toolUseId: string,
	error: unknown,
): AgentToolResult {
	return toolResult(egress, {
		tool_use_id: toolUseId,
		content: JSON.stringify(toStructuredErr(error)),
		is_error: true,
	});
}

async function runSingleToolUse(
	principal: Principal,
	options: AgentRunOptions,
	use: { id: string; name: string; input: Record<string, unknown> },
): Promise<AgentToolResult> {
	const egress = options.egress;
	options.onEvent?.({
		type: 'tool_use',
		id: use.id,
		name: use.name,
		summary: summarizeToolArgs(use.input),
	});
	const result = refusedUnderMaintenance(principal.userId)
		? makeRefusedResult(egress, use.id, new DedaloError('auth.maintenance'))
		: toolResult(
				egress,
				await executeTool(principal, use.name, use.input, use.id, egress, options.meter),
			);
	options.onEvent?.({
		type: 'tool_result',
		id: use.id,
		name: use.name,
		ok: !result.is_error,
		...(result.is_error ? { code: extractErrorCode(result.content) } : {}),
	});
	return result;
}

/**
 * Run the agent loop: question → model turn → execute requested tools under
 * the principal → feed results back → repeat until the model stops (or, in
 * write mode, proposes a valid change plan — which ends the turn UNEXECUTED).
 */
export async function runAgent(
	principal: Principal,
	question: AgentQuestion,
	provider: AgentLlmProvider,
	options: AgentRunOptions,
): Promise<AgentRunResult> {
	const writeMode = options.mode === 'write';
	const gates: RegistryGates = {
		allowWrite: writeMode,
		writableSections: options.writableSections,
	};
	const questionText = typeof question === 'string' ? question : question.text;
	const images = typeof question === 'string' ? undefined : question.images;

	// EVERY entry is minted by the provider door (egress_door.ts): the judge
	// refuses anything else at the boundary. The volatile context block rides
	// on THIS turn's text only — never the system prompt (cache prefix), never
	// the resendable history; under external egress its summary is dropped.
	// Prior turns (text-only) map onto plain transcript entries; an unsealed
	// assistant answer reaches an external model only as a placeholder.
	const egress = options.egress;
	const transcript: AgentTranscriptEntry[] = [
		...historyEntries(egress, options.history ?? [], principal.userId),
		questionEntry(egress, questionText, images, options.uiContext),
	];

	const tools = writeMode ? [...AGENT_TOOLS, PROPOSE_TOOL] : AGENT_TOOLS;
	const system =
		options.systemPrompt ??
		buildSystemPrompt({
			mode: writeMode ? 'write' : 'read',
			egress: options.egress?.external === true ? 'external' : 'local',
		});

	const usage: AgentTurnUsage = {};
	const historyOut = (answer: string) =>
		buildAgentHistory(options.history ?? [], questionText, answer, principal.userId, egress);
	const refusedResult = (toolUseId: string, error: unknown) =>
		makeRefusedResult(egress, toolUseId, error);
	const runOne = (use: { id: string; name: string; input: Record<string, unknown> }) =>
		runSingleToolUse(principal, options, use);

	for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
		options.onEvent?.({ type: 'iteration', n: iteration + 1, max: MAX_ITERATIONS });
		const request = judgeTurnRequest(egress, { system, tools, transcript });
		const turn = await meteredTurn(provider, request, options.meter, options.onEvent);
		accumulateUsage(usage, turn.usage);
		transcript.push(assistantEntry(egress, turn));

		if (turn.stop_reason !== 'tool_use' || turn.tool_uses.length === 0) {
			return {
				answer: turn.text,
				transcript,
				stop: turn.stop_reason === 'tool_use' ? 'end_turn' : turn.stop_reason,
				usage,
				history: historyOut(turn.text),
			};
		}

		// A proposal ends the turn WITHOUT executing anything — validate it and
		// hand the resolved plan up for human confirmation. An invalid proposal
		// flows back as an is_error result so the model can repair it.
		const proposal = writeMode
			? turn.tool_uses.find((use) => use.name === 'propose_change_plan')
			: undefined;
		if (proposal !== undefined) {
			try {
				assertOpenToCaller(principal);
				const validated = await validateChangePlan(principal, proposal.input, gates);
				const answer = turn.text !== '' ? turn.text : validated.summary;
				return {
					answer,
					transcript,
					stop: 'change_plan',
					change_plan: validated,
					usage,
					history: historyOut(answer),
				};
			} catch (error) {
				// Every tool_use of the turn needs a result (Messages-API contract):
				// the failed proposal becomes is_error; sibling READ calls execute.
				const results = await runTurnTools(
					turn.tool_uses,
					(use) =>
						use.id === proposal.id ? Promise.resolve(refusedResult(use.id, error)) : runOne(use),
					refusedResult,
				);
				transcript.push(toolResultsEntry(egress, results));
				continue;
			}
		}

		// Execute ALL requested tools (parallel-safe: every handler is read-only
		// and principal-scoped) and feed the results back as one entry.
		const results = await runTurnTools(turn.tool_uses, runOne, refusedResult);
		transcript.push(toolResultsEntry(egress, results));
	}

	const cappedAnswer = 'Stopped: the agent reached its iteration cap before finishing.';
	return {
		answer: cappedAnswer,
		transcript,
		stop: 'max_iterations',
		usage,
		history: historyOut(cappedAnswer),
	};
}

/**
 * Execute ONE turn's tool calls within the AI bounds (RCX-028; src/ai/bounds.ts):
 *  - at most `agentToolCallsPerTurn()` run; every call past the cap gets an
 *    is_error result (every tool_use needs one — Messages-API contract) and
 *    nothing executes for it;
 *  - at most `agentToolConcurrency()` run at once (never Promise.all over a
 *    model-sized list: each RAG call fans out to an embed + store + ACL queries);
 *  - a result over AGENT_TOOL_RESULT_MAX_CHARS, or past the turn's
 *    AGENT_TURN_RESULTS_MAX_CHARS in call order, is replaced by an is_error
 *    result asking the model to narrow the call.
 */
async function runTurnTools(
	uses: readonly AgentToolUse[],
	run: (use: AgentToolUse) => Promise<AgentToolResult>,
	refused: (toolUseId: string, error: unknown) => AgentToolResult,
): Promise<AgentToolResult[]> {
	const cap = agentToolCallsPerTurn();
	const executed = await mapBounded(uses.slice(0, cap), agentToolConcurrency(), run);
	let budget = AGENT_TURN_RESULTS_MAX_CHARS;
	const bounded = executed.map((result) => {
		const size = result.content.length;
		if (size > AGENT_TOOL_RESULT_MAX_CHARS || size > budget) {
			return refused(
				result.tool_use_id,
				new DedaloError('request.invalid', {
					publicMessage: `tool result too large (${size} chars; at most ${Math.min(AGENT_TOOL_RESULT_MAX_CHARS, budget)} left in this step) — narrow the call (a smaller limit, fewer fields)`,
				}),
			);
		}
		budget -= size;
		return result;
	});
	const overflow = uses.slice(cap).map((use) =>
		refused(
			use.id,
			new DedaloError('request.invalid', {
				publicMessage: `too many tool calls in one step (at most ${cap}) — this call was not run; ask for fewer at a time`,
			}),
		),
	);
	return [...bounded, ...overflow];
}

/** Pull the envelope error code out of an is_error tool result (best effort). */
function extractErrorCode(content: string): string | undefined {
	try {
		const decoded = JSON.parse(content) as { error?: { code?: unknown } };
		return typeof decoded.error?.code === 'string' ? decoded.error.code : undefined;
	} catch {
		return undefined;
	}
}
