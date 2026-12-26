/**
 * OpenAI-compatible chat-completions provider for the agent loop — the
 * "local model" leg of the model catalog (Ollama, vLLM, LM Studio, llama.cpp
 * server, or any OpenAI-compatible API). Unlike the RAG HttpLlmProvider
 * (single grounded-QA shot), this one speaks the full TOOL-USE turn contract
 * of AgentLlmProvider; it reuses the same transport patterns (injectable
 * fetch, abort timeout, tolerant extraction) without touching the RAG module.
 *
 * EGRESS is the caller's decision (the model catalog classifies each entry
 * external|local); this class only performs transport.
 *
 * Known server quirks tolerated (each has a test vector):
 *  - `function.arguments` arriving as an OBJECT instead of a JSON string;
 *  - the whole `tool_calls` array arriving in one final chunk;
 *  - missing tool-call `id` (synthesized — ids only need in-transcript
 *    consistency);
 *  - `finish_reason: "stop"` on turns that DID emit tool calls.
 */

import { isObjectLike } from '../../core/concepts/guards.ts';
import { DedaloError } from '../../core/errors/index.ts';
import {
	chargeStreamBytes,
	providerBodyTooLarge,
	readProviderErrorDetail,
	readProviderJson,
} from '../provider_body.ts';
import { billedTokensOf } from '../usage_tokens.ts';
import { assertJudgedTurn } from './egress_door.ts';
import type {
	AgentAssistantTurn,
	AgentImage,
	AgentLlmProvider,
	AgentToolDefinition,
	AgentToolUse,
	AgentTranscriptEntry,
	AgentTurnDelta,
	AgentTurnUsage,
	JudgedTurnRequest,
} from './llm_provider.ts';

export interface OpenAiCompatConfig {
	endpoint: string;
	model: string;
	apiKey?: string;
	maxTokens?: number;
	/** Idle timeout: aborts when no bytes arrive for this long (default 120s). */
	timeoutMs?: number;
	/** Injectable fetch (defaults to global fetch). For tests. */
	fetchImpl?: typeof fetch;
}

export class OpenAiCompatProvider implements AgentLlmProvider {
	readonly name = 'openai_compatible';
	private readonly fetchImpl: typeof fetch;

	constructor(private readonly cfg: OpenAiCompatConfig) {
		this.fetchImpl = cfg.fetchImpl ?? fetch;
	}

	async createTurn(
		request: JudgedTurnRequest,
		onDelta?: (delta: AgentTurnDelta) => void,
	): Promise<AgentAssistantTurn> {
		// The provider door (RCX-027): only what the egress judge produced leaves.
		assertJudgedTurn(request);
		const body = buildChatCompletionsRequest({
			model: this.cfg.model,
			maxTokens: this.cfg.maxTokens ?? 4096,
			system: request.system,
			tools: request.tools,
			transcript: request.transcript,
			stream: onDelta !== undefined,
		});

		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		if (this.cfg.apiKey) headers.Authorization = `Bearer ${this.cfg.apiKey}`;

		const controller = new AbortController();
		const timeoutMs = this.cfg.timeoutMs ?? 120_000;
		let idleTimer = setTimeout(() => controller.abort(), timeoutMs);
		const touch = () => {
			clearTimeout(idleTimer);
			idleTimer = setTimeout(() => controller.abort(), timeoutMs);
		};

		try {
			const response = await this.fetchImpl(this.cfg.endpoint, {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
				signal: controller.signal,
				// A redirect is a failure (not ok), never followed: record content is
				// judged for THIS address only (egress_decision, plan Q5.4).
				redirect: 'manual',
			});
			if (!response.ok) {
				const detail = await readProviderErrorDetail(response, controller.signal);
				throw new DedaloError('ai.provider_failed', {
					message: `agent_llm_http_${response.status}: ${detail.slice(0, 300)}`,
					coordinates: { status: response.status },
				});
			}
			if (onDelta !== undefined && response.body !== null) {
				return await this.consumeStream(response.body, onDelta, touch);
			}
			touch();
			// Capped (RCY-238); the idle timer stays armed through the read.
			const decoded = await readProviderJson(response, controller.signal, providerBodyTooLarge);
			return parseChatCompletion(decoded);
		} finally {
			clearTimeout(idleTimer);
		}
	}

	private async consumeStream(
		body: ReadableStream<Uint8Array>,
		onDelta: (delta: AgentTurnDelta) => void,
		touch: () => void,
	): Promise<AgentAssistantTurn> {
		const reader = body.getReader();
		const decoder = new TextDecoder();
		const turn = new StreamedTurn(onDelta);
		let buffer = '';
		let received = 0;

		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			touch();
			// The stream's bytes count against the one provider ceiling (RCY-238).
			try {
				received = chargeStreamBytes(received, value, providerBodyTooLarge);
				buffer += decoder.decode(value, { stream: true });
				// SSE records are separated by a blank line; process complete lines.
				const lines = buffer.split('\n');
				buffer = lines.pop() ?? '';
				for (const line of lines) turn.addLine(line);
			} catch (error) {
				await reader.cancel().catch(() => {});
				throw error;
			}
		}
		turn.addLine(buffer + decoder.decode()); // a last line with no newline
		return turn.finish();
	}
}

/**
 * One streamed turn, line by line. It is COMPLETE only when the server said so (a
 * finish_reason, or `[DONE]`): an error frame, or a body that just ends, is a failed
 * turn, never a finished answer (RDA-501).
 */
class StreamedTurn {
	private readonly toolCalls = new ToolCallAccumulator();
	private text = '';
	private finishReason: string | null = null;
	private completed = false;
	private usage: AgentTurnUsage | undefined;

	constructor(private readonly onDelta: (delta: AgentTurnDelta) => void) {}

	addLine(rawLine: string): void {
		const line = rawLine.trim();
		if (!line.startsWith('data:')) return;
		const data = line.slice(5).trim();
		if (data === '[DONE]') this.completed = true;
		const chunk = parseFrame(data);
		if (chunk === null) return;
		if (chunk.error !== undefined && chunk.error !== null) throw streamedFailure(chunk.error);
		const choice = firstChoice(chunk);
		if (choice !== null) this.addChoice(choice);
		this.usage = extractUsage(chunk) ?? this.usage;
	}

	private addChoice(choice: Record<string, unknown>): void {
		if (isObjectLike(choice.delta)) this.addDelta(choice.delta);
		if (typeof choice.finish_reason !== 'string') return;
		this.finishReason = choice.finish_reason;
		this.completed = true;
	}

	private addDelta(delta: Record<string, unknown>): void {
		if (typeof delta.content === 'string' && delta.content !== '') {
			this.text += delta.content;
			this.onDelta({ type: 'text_delta', text: delta.content });
		}
		if (Array.isArray(delta.tool_calls)) {
			this.toolCalls.addFragments(delta.tool_calls, (name) =>
				this.onDelta({ type: 'tool_input_start', name }),
			);
		}
	}

	finish(): AgentAssistantTurn {
		if (!this.completed) throw badAgentResponse();
		const toolUses = this.toolCalls.finish();
		return {
			text: this.text,
			tool_uses: toolUses,
			stop_reason: mapFinishReason(this.finishReason, toolUses.length > 0),
			...(this.usage !== undefined ? { usage: this.usage } : {}),
		};
	}
}

/** One SSE frame's JSON object; null for `[DONE]`, garbage or a partial frame of a lax server. */
function parseFrame(data: string): Record<string, unknown> | null {
	if (data === '' || data === '[DONE]') return null;
	try {
		const parsed: unknown = JSON.parse(data);
		return isObjectLike(parsed) ? parsed : null;
	} catch {
		// swallow:probe a frame that is not JSON is skipped; a stream that never completes throws
		return null;
	}
}

/** A failure the server reported INSIDE its stream; its words stay log-only. */
function streamedFailure(error: unknown): DedaloError {
	return new DedaloError('ai.provider_failed', {
		message: `agent_llm_stream_error: ${JSON.stringify(error).slice(0, 300)}`,
	});
}

/** Pure request builder — exported for the offline wire-shape gate. */
export function buildChatCompletionsRequest(params: {
	model: string;
	maxTokens: number;
	system: string;
	tools: AgentToolDefinition[];
	transcript: AgentTranscriptEntry[];
	stream: boolean;
}): Record<string, unknown> {
	const messages: Record<string, unknown>[] = [{ role: 'system', content: params.system }];
	for (const entry of params.transcript) {
		if (entry.role === 'user') {
			messages.push({ role: 'user', content: toUserContent(entry.text, entry.images) });
		} else if (entry.role === 'assistant') {
			const message: Record<string, unknown> = { role: 'assistant' };
			message.content = entry.turn.text === '' ? null : entry.turn.text;
			if (entry.turn.tool_uses.length > 0) {
				message.tool_calls = entry.turn.tool_uses.map((use) => ({
					id: use.id,
					type: 'function',
					function: { name: use.name, arguments: JSON.stringify(use.input) },
				}));
			}
			messages.push(message);
		} else {
			for (const result of entry.results) {
				messages.push({
					role: 'tool',
					tool_call_id: result.tool_use_id,
					content: result.content,
				});
			}
		}
	}
	const body: Record<string, unknown> = {
		model: params.model,
		max_tokens: params.maxTokens,
		messages,
	};
	if (params.tools.length > 0) {
		body.tools = params.tools.map((tool) => ({
			type: 'function',
			function: {
				name: tool.name,
				description: tool.description,
				parameters: tool.input_schema,
			},
		}));
	}
	if (params.stream) {
		body.stream = true;
		// Ask for usage on the final chunk where supported; harmless elsewhere.
		body.stream_options = { include_usage: true };
	}
	return body;
}

function badAgentResponse(): DedaloError {
	// The provider answered something that is not a chat completion. Registry
	// English on the wire; the token stays the LOG/`Error.message` grammar.
	return new DedaloError('ai.provider_failed', { message: 'agent_llm_bad_response' });
}

/** Parse a NON-streaming chat-completions response into an agent turn. */
export function parseChatCompletion(decoded: unknown): AgentAssistantTurn {
	if (!isObjectLike(decoded)) throw badAgentResponse();
	const choice = firstChoice(decoded);
	if (choice === null) throw badAgentResponse();
	const message = isObjectLike(choice.message) ? choice.message : {};
	const text = typeof message.content === 'string' ? message.content : '';
	const acc = new ToolCallAccumulator();
	if (Array.isArray(message.tool_calls)) {
		acc.addFragments(message.tool_calls, () => {});
	}
	const toolUses = acc.finish();
	const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
	const usage = extractUsage(decoded);
	return {
		text,
		tool_uses: toolUses,
		stop_reason: mapFinishReason(finishReason, toolUses.length > 0),
		...(usage !== undefined ? { usage } : {}),
	};
}

function mapFinishReason(
	finishReason: string | null,
	hasToolCalls: boolean,
): AgentAssistantTurn['stop_reason'] {
	// Cut by the output limit, maybe in the middle of a tool call's arguments: never a
	// finished call, whatever arrived (RDA-1770; the Anthropic provider answers the same).
	if (finishReason === 'length') return 'max_tokens';
	if (hasToolCalls) return 'tool_use'; // some servers say "stop" despite tool calls
	if (finishReason === 'tool_calls') return 'tool_use';
	return 'end_turn';
}

/** Chat-completions vision content (data URLs for base64 images). */
function toUserContent(text: string, images?: AgentImage[]): unknown {
	if (images === undefined || images.length === 0) return text;
	const parts: Record<string, unknown>[] = images.map((image) => ({
		type: 'image_url',
		image_url: {
			url: 'url' in image ? image.url : `data:${image.media_type};base64,${image.data_base64}`,
		},
	}));
	parts.push({ type: 'text', text });
	return parts;
}

/**
 * Accumulates tool-call fragments across streaming chunks (or swallows a
 * complete array in one go). Keyed by the OpenAI `index` field; missing ids
 * are synthesized at finish().
 */
class ToolCallAccumulator {
	private readonly byIndex = new Map<number, { id?: string; name: string; args: string }>();
	private readonly announced = new Set<number>();

	addFragments(fragments: unknown[], onStart: (name: string) => void): void {
		for (let i = 0; i < fragments.length; i++) {
			const fragment = fragments[i];
			if (!isObjectLike(fragment)) continue;
			const index = typeof fragment.index === 'number' ? fragment.index : i;
			let slot = this.byIndex.get(index);
			if (slot === undefined) {
				slot = { name: '', args: '' };
				this.byIndex.set(index, slot);
			}
			if (typeof fragment.id === 'string' && fragment.id !== '') slot.id = fragment.id;
			const fn = isObjectLike(fragment.function) ? fragment.function : undefined;
			if (fn !== undefined) {
				if (typeof fn.name === 'string' && fn.name !== '') {
					slot.name += fn.name;
					if (!this.announced.has(index)) {
						this.announced.add(index);
						onStart(slot.name);
					}
				}
				// Quirk: `arguments` may be a ready-made object instead of a string.
				if (typeof fn.arguments === 'string') slot.args += fn.arguments;
				else if (isObjectLike(fn.arguments)) slot.args = JSON.stringify(fn.arguments);
			}
		}
	}

	finish(): AgentToolUse[] {
		const uses: AgentToolUse[] = [];
		const indexes = [...this.byIndex.keys()].sort((a, b) => a - b);
		for (const index of indexes) {
			const slot = this.byIndex.get(index);
			if (slot === undefined || slot.name === '') continue;
			let input: Record<string, unknown>;
			try {
				const parsed: unknown = slot.args === '' ? {} : JSON.parse(slot.args);
				input = isObjectLike(parsed) ? parsed : { raw: slot.args };
			} catch {
				input = { raw: slot.args };
			}
			uses.push({ id: slot.id ?? `call_${index}`, name: slot.name, input });
		}
		return uses;
	}
}

function firstChoice(decoded: Record<string, unknown>): Record<string, unknown> | null {
	const choices = decoded.choices;
	if (Array.isArray(choices) && choices.length > 0 && isObjectLike(choices[0])) {
		return choices[0];
	}
	return null;
}

function extractUsage(decoded: Record<string, unknown>): AgentTurnUsage | undefined {
	const usage = decoded.usage;
	if (!isObjectLike(usage)) return undefined;
	const out: AgentTurnUsage = {};
	const inTok = usage.prompt_tokens ?? usage.input_tokens;
	const outTok = usage.completion_tokens ?? usage.output_tokens;
	if (typeof inTok === 'number') out.input_tokens = inTok;
	if (typeof outTok === 'number') out.output_tokens = outTok;
	// The BILLED figure from the whole object (RCY-082): a category neither
	// name above carries (an Anthropic-shaped endpoint's cache writes) still settles.
	const billed = billedTokensOf(usage);
	if (billed !== null) out.total_tokens = billed;
	return Object.keys(out).length > 0 ? out : undefined;
}
