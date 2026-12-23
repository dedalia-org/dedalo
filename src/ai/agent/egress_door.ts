/**
 * THE PROVIDER DOOR — every byte the agent sends to a model provider passes
 * ONE judge (RCX-027, RC deep audit 2026-11-29).
 *
 * WHAT WAS WRONG. The egress gate (egress.ts) judged TOOL calls and TOOL
 * results. Two other sources rode into the provider request unjudged: the
 * client-built UI context summary (field values of the open record — a
 * forbidden section's included) and the client-resent history (answers a
 * LOCAL model gave, quoting restricted records, replayed verbatim after the
 * user switched the conversation to an EXTERNAL model). A per-source gate
 * misses the next source the same way.
 *
 * THE DOOR. Judgement moves to the provider boundary and is PROVENANCE, not a
 * census of sources:
 *  - every transcript entry (and every tool result inside one) is MINTED by a
 *    named function of this module, which stamps its CLEARANCE — 'external_ok'
 *    (may reach an external provider) or 'local_only' — as a non-enumerable,
 *    module-private symbol property. A spread copy loses it by construction;
 *  - `judgeTurnRequest` walks the WHOLE request: an entry without a clearance
 *    is an invariant violation (refused, whatever the egress); under external
 *    egress an entry that is not 'external_ok' is refused
 *    (`mcp.egress_restricted`). It returns the request FROZEN and branded;
 *  - the provider contract (`AgentLlmProvider.createTurn`) takes only a
 *    `JudgedTurnRequest` (type brand) and the real providers re-check the
 *    brand at runtime (`assertJudgedTurn`). A request nobody judged cannot be
 *    sent.
 *
 * WHAT EACH MINT DECIDES:
 *  - the question: the user's own words and images — they egress by the
 *    user's own act of choosing the model. The UI context rides on it: under
 *    external egress the SUMMARY is dropped (it is client-built text of record
 *    field values, portal labels of other sections included, and cannot be
 *    classified); the address (tipo/id/component/mode) stays;
 *  - history: a user entry is the user's words. An assistant entry is
 *    'external_ok' only when it carries a valid SEAL — an HMAC this process
 *    minted when an EXTERNAL run produced it for the same user (its inputs
 *    were all judged, so its words are). An unsealed assistant entry is
 *    replaced, for an external provider, by a fixed placeholder; the client's
 *    own history is returned unchanged;
 *  - a model turn of THIS run: cleared for the run's own egress;
 *  - tool results: produced by the loop's `executeTool`, which gates every
 *    read tool under external egress (egress.ts) — cleared for the run's
 *    egress;
 *  - record content outside the loop (identify vision: a photograph + the
 *    labels of the criteria's target records): cleared only when the record
 *    egress policy classifies every source record 'public' (RCY-083).
 *
 * Every module that calls a provider's `createTurn` mints through this
 * module and passes `judgeTurnRequest` (census: agent_egress_door.test.ts).
 *
 * The seal key is per PROCESS (random at load, never persisted): a restart
 * invalidates every seal, which costs an external conversation its earlier
 * answers (they become placeholders) — the fail-closed side.
 *
 * Gate: test/unit/agent_egress_door.test.ts.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { DedaloError } from '../../core/errors/dedalo_error.ts';
import type { AgentEgressOptions } from './egress.ts';
import type {
	AgentAssistantTurn,
	AgentImage,
	AgentToolResult,
	AgentTranscriptEntry,
	AgentTurnRequest,
	JudgedTurnRequest,
} from './llm_provider.ts';
import { type AgentUiContext, buildContextBlock } from './system_prompt.ts';

/** May this entry reach an external provider? */
type Clearance = 'external_ok' | 'local_only';

/** Module-private stamps (never exported: only this module mints). */
const CLEARANCE: unique symbol = Symbol('dedalo.agent.egress_clearance');
const JUDGED: unique symbol = Symbol('dedalo.agent.judged_turn');

/** The per-process seal key (32 random bytes; a restart invalidates seals). */
const SEAL_KEY: Readonly<Uint8Array> = crypto.getRandomValues(new Uint8Array(32));

/** The placeholder an external provider sees instead of an unsealed answer. */
export const WITHHELD_ANSWER =
	'[An earlier answer in this conversation is withheld from this external model: it was not produced under external-provider rules.]';

/**
 * What stands for an answer that had no text (a refusal, or a turn that spent its whole
 * token budget first). Providers reject an EMPTY assistant message, so one stored in a
 * thread made every later question of it fail (RDA-484).
 */
const NO_TEXT_ANSWER = '[This turn ended without a text answer.]';

/** The text a history keeps for an answer: itself, or the marker when it has none. */
export function historyAnswer(text: string): string {
	return text.trim() === '' ? NO_TEXT_ANSWER : text;
}

/** One prior conversation turn, resent by the (stateless) caller. TEXT only. */
export interface AgentHistoryEntry {
	role: 'user' | 'assistant';
	text: string;
	/** Assistant entries of an EXTERNAL run: this process's HMAC (hex). */
	seal?: string;
}

function stamp<T extends object>(value: T, clearance: Clearance): T {
	Object.defineProperty(value, CLEARANCE, { value: clearance, enumerable: false });
	return value;
}

function clearanceOf(value: unknown): Clearance | undefined {
	if (typeof value !== 'object' || value === null) return undefined;
	return (value as { [CLEARANCE]?: Clearance })[CLEARANCE];
}

function runClearance(egress: Pick<AgentEgressOptions, 'external'> | undefined): Clearance {
	return egress?.external === true ? 'external_ok' : 'local_only';
}

/* ───────────────────────────── history seals ───────────────────────────── */

function sealDigest(userId: number, text: string): Buffer {
	return createHmac('sha256', SEAL_KEY).update(`agent-history-v1\0${userId}\0${text}`).digest();
}

/** Seal an answer an EXTERNAL run produced for `userId`. */
export function sealAnswer(userId: number, text: string): string {
	return sealDigest(userId, text).toString('hex');
}

/** Does `seal` prove this process sealed `text` for `userId`? */
export function sealIsValid(userId: number, text: string, seal: unknown): boolean {
	if (typeof seal !== 'string' || !/^[0-9a-f]{64}$/.test(seal)) return false;
	return timingSafeEqual(Buffer.from(seal, 'hex'), sealDigest(userId, text));
}

/* ───────────────────────────────── mints ───────────────────────────────── */

/**
 * The current user turn: the context block (summary dropped under external
 * egress) + the user's own question and images.
 */
export function questionEntry(
	egress: AgentEgressOptions | undefined,
	text: string,
	images: AgentImage[] | undefined,
	uiContext: AgentUiContext | undefined,
): AgentTranscriptEntry {
	const external = egress?.external === true;
	const context =
		external && uiContext !== undefined ? { ...uiContext, summary: undefined } : uiContext;
	const entry: AgentTranscriptEntry = {
		role: 'user',
		text: `${buildContextBlock(context)}${text}`,
		...(images !== undefined ? { images } : {}),
	};
	return stamp(entry, external ? 'external_ok' : 'local_only');
}

/** The client-resent history as transcript entries (see header for the rule). */
export function historyEntries(
	egress: AgentEgressOptions | undefined,
	history: readonly AgentHistoryEntry[],
	userId: number,
): AgentTranscriptEntry[] {
	const external = egress?.external === true;
	return history.map((entry) => {
		if (entry.role === 'user') {
			return stamp({ role: 'user', text: entry.text }, runClearance(egress));
		}
		const sealed = sealIsValid(userId, entry.text, entry.seal);
		// A thread stored before the marker existed can still hold an empty answer.
		const text = external && !sealed ? WITHHELD_ANSWER : historyAnswer(entry.text);
		const turn: AgentAssistantTurn = { text, tool_uses: [], stop_reason: 'end_turn' };
		return stamp({ role: 'assistant', turn }, external ? 'external_ok' : 'local_only');
	});
}

/** A model turn THIS run produced. */
export function assistantEntry(
	egress: AgentEgressOptions | undefined,
	turn: AgentAssistantTurn,
): AgentTranscriptEntry {
	return stamp({ role: 'assistant', turn }, runClearance(egress));
}

/** One tool result the loop's executeTool produced (gated under external egress). */
export function toolResult(
	egress: AgentEgressOptions | undefined,
	result: AgentToolResult,
): AgentToolResult {
	return stamp({ ...result }, runClearance(egress));
}

/** The results of one model turn, fed back as one entry. */
export function toolResultsEntry(
	egress: AgentEgressOptions | undefined,
	results: AgentToolResult[],
): AgentTranscriptEntry {
	return stamp({ role: 'tool_results', results }, runClearance(egress));
}

/** A record whose content rides in a request: what the record egress policy classifies. */
export interface EgressSource {
	sectionTipo: string;
	sectionId: number;
}

/**
 * The sources the record egress policy RESTRICTS from this request's egress
 * (deduplicated, in order). Under local egress: none — local models are never
 * gated. Classification is the agent's own (`egress.policy`: the shared
 * forbidden-sections list + the agent allow-default, fail-closed).
 */
export async function restrictedSources(
	egress: AgentEgressOptions | undefined,
	sources: readonly EgressSource[],
): Promise<EgressSource[]> {
	if (egress?.external !== true) return [];
	const seen = new Set<string>();
	const restricted: EgressSource[] = [];
	for (const source of sources) {
		const key = `${source.sectionTipo}|${source.sectionId}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if ((await egress.policy(source.sectionTipo, source.sectionId)) !== 'public') {
			restricted.push(source);
		}
	}
	return restricted;
}

/**
 * A single-turn request whose content is drawn from named RECORDS
 * (identify/vision.ts: the seed record's photograph and the vocabulary labels
 * of the criteria's target records). Cleared 'external_ok' only under
 * external egress AND when the record egress policy classifies EVERY source
 * 'public'; otherwise 'local_only', which the judge refuses for an external
 * provider. RCY-083: this mint used to stamp 'external_ok' unconditionally
 * (the image-egress policy rules on the photograph, never on record text), so
 * a forbidden section's labels reached external models.
 */
export async function recordContentEntry(
	egress: AgentEgressOptions | undefined,
	text: string,
	images: AgentImage[] | undefined,
	sources: readonly EgressSource[],
): Promise<AgentTranscriptEntry> {
	const entry: AgentTranscriptEntry = {
		role: 'user',
		text,
		...(images !== undefined ? { images } : {}),
	};
	const cleared =
		egress?.external === true && (await restrictedSources(egress, sources)).length === 0;
	return stamp(entry, cleared ? 'external_ok' : 'local_only');
}

/* ───────────────────────────────── judge ───────────────────────────────── */

function refuseUnminted(where: string): never {
	throw new DedaloError('internal.invariant', {
		message: `agent provider door: ${where} was not minted by egress_door — refused`,
	});
}

/** One stamped thing: minted at all, and cleared for the request's egress. */
function judgeClearance(value: unknown, external: boolean, what: string): void {
	const clearance = clearanceOf(value);
	if (clearance === undefined) refuseUnminted(what);
	if (external && clearance !== 'external_ok') {
		throw new DedaloError('mcp.egress_restricted', {
			publicMessage: `${what} is restricted from external model providers`,
		});
	}
}

function judgeEntry(entry: AgentTranscriptEntry, index: number, external: boolean): void {
	judgeClearance(entry, external, `transcript entry ${index} (${entry.role})`);
	if (entry.role !== 'tool_results') return;
	for (const result of entry.results) {
		judgeClearance(result, external, `tool result ${result.tool_use_id}`);
	}
}

/**
 * THE JUDGE: the whole request, every entry, every tool result. Throws on an
 * unminted entry (`internal.invariant`) or, under external egress, on an
 * entry not cleared for it (`mcp.egress_restricted`). Returns a frozen,
 * branded snapshot (the loop keeps appending to its own transcript).
 */
export function judgeTurnRequest(
	egress: Pick<AgentEgressOptions, 'external'> | undefined,
	request: AgentTurnRequest,
): JudgedTurnRequest {
	const external = egress?.external === true;
	for (const [index, entry] of request.transcript.entries()) judgeEntry(entry, index, external);
	const judged = {
		system: request.system,
		tools: request.tools,
		transcript: [...request.transcript],
	};
	Object.defineProperty(judged, JUDGED, { value: true, enumerable: false });
	Object.freeze(judged.transcript);
	return Object.freeze(judged) as unknown as JudgedTurnRequest;
}

/** Runtime half of the brand: a provider refuses anything the judge did not produce. */
export function assertJudgedTurn(request: unknown): asserts request is JudgedTurnRequest {
	const judged =
		typeof request === 'object' &&
		request !== null &&
		(request as { [JUDGED]?: boolean })[JUDGED] === true;
	if (!judged) refuseUnminted('the provider request');
}
