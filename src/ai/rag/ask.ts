/**
 * The `ask` grounded-Q&A pipeline (port of dd_rag_api::ask; reference
 * `src/ai/rag2/src/ask.ts`, Brick 5), adapted to this branch's functional
 * retrieval (ACL enforced inside retrievePassages) and RagPassageHit shape.
 *
 * Pipeline (load-bearing order — do NOT reorder):
 *   scope (optional) → retrievePassages (ACL enforced inside)
 *     → GROUNDING GATE: no passages ⇒ canned refusal + NO LlmProvider call
 *     → reranker (pass-through default)
 *     → context token-budget fit (keeps ≥1 passage even if over budget)
 *     → LIVE egress decision (recomputed from current config per record)
 *     → LlmProvider.generate → RAW answer (no escaping) + citations (the locators)
 *
 * INVARIANTS (must never regress):
 *   - grounding gate refuses with NO model call when no passages (no hallucination)
 *   - ACL enforced per-passage (inside retrievePassages) BEFORE generation
 *   - fitTokenBudget keeps ≥1 passage
 *   - egress recomputed live at generation, not from a stored class
 *   - raw answer in the result (the client escapes at render)
 *
 * LEDGERED SIMPLIFICATION vs rag2: small-to-big parent expansion is omitted — the
 * simple dense/lexical legs don't surface parent_key, so expansion would be a
 * no-op. It can be added when the retrieval legs project parent_key.
 *
 * All collaborators are INJECTED (no module-global state).
 */

import { DedaloError } from '../../core/errors/dedalo_error.ts';
import type { Principal } from '../../core/security/permissions.ts';
import { estimateTokens, truncateToTokens } from './chunker.ts';
import type { LlmCitation, LlmPassage, LlmProvider, LlmUsage } from './llm_provider.ts';
import { generationTokenCeiling, passageLocator } from './llm_provider.ts';
import type { Reranker } from './reranker.ts';
import { type ChunkPosition, type RagPassageHit, retrievePassages } from './retrieval.ts';

/**
 * The live egress decision for ONE record, recomputed at generation time from the
 * CURRENT config. 'restricted' forbids external generation; 'public' permits it.
 */
export type RecordEgressClass = (
	sectionTipo: string,
	sectionId: number,
) => Promise<'restricted' | 'public'> | ('restricted' | 'public');

/** Resolve the system prompt for the scoped sections (per-section override → default). */
export type SystemPromptResolver = (sectionTipos: string[]) => Promise<string> | string;

export interface AskDeps {
	llm: LlmProvider;
	reranker: Reranker;
	/** Live egress recompute (default: external forbidden ⇒ everything 'restricted'). */
	egress: RecordEgressClass;
	/**
	 * Live egress for a CONTRIBUTING section tipo (deep-resolved group text — a
	 * passage's chunk may carry text from OTHER sections, e.g. a mint's term).
	 * Checked beside the host record so a forbidden section's text can never be
	 * promoted into external generation through a host it was embedded into.
	 */
	contributorEgress?: (
		sectionTipo: string,
	) => Promise<'restricted' | 'public'> | ('restricted' | 'public');
	systemPrompt: SystemPromptResolver;
	contextTokenBudget?: number;
	maxOutputTokens?: number;
	/**
	 * True when `llm` egresses off-box (a third-party / networked provider). When
	 * set, a restricted-egress passage BLOCKS that provider (falls back to
	 * `localLlm`, else a restricted refusal). Local/stub providers leave this
	 * false and always generate.
	 */
	llmIsExternal?: boolean;
	/** Optional non-egressing provider used when the egress gate blocks `llm`. */
	localLlm?: LlmProvider;
	/**
	 * THE METER (RCY-086 / RCY-088): called with an UPPER BOUND of the request
	 * about to be sent (`generationTokenCeiling`: its UTF-8 bytes + the output
	 * cap) right before the model is called, and nowhere else; it throws to
	 * refuse (`ai.budget_exhausted`), and no model is called. Required, so an
	 * ask cannot be wired without reserving what it sends.
	 */
	reserveGeneration: (ceilingTokens: number) => Promise<void>;
}

export interface AskRequest {
	principal: Principal;
	query: string;
	/** Optional section scope; empty ⇒ every section the principal can read. */
	sectionTipos: string[];
	topK: number;
}

export interface AskProvenance extends ChunkPosition {
	section_tipo: string;
	section_id: number;
	component_tipo: string | null;
	lang: string | null;
	chunk_index: number | null;
	text: string | null;
	score: number | null;
}

export interface AskResult {
	answer: string;
	citations: LlmCitation[];
	provenance: AskProvenance[];
	grounded: boolean;
	used_provider: string;
	model?: string;
	usage?: LlmUsage;
	/** True when the egress gate withheld external generation (see restrictedResult). */
	restricted?: boolean;
}

const DEFAULT_CONTEXT_TOKEN_BUDGET = 12000;
const DEFAULT_MAX_OUTPUT_TOKENS = 1024;

export const NO_CONTEXT_ANSWER = '';
export const NO_CONTEXT_MSG = 'no_grounded_context';

/** GROUNDING-GATE refusal: empty answer, ungrounded, NO provider used (no model call). */
export function refusalResult(): AskResult {
	return {
		answer: NO_CONTEXT_ANSWER,
		citations: [],
		provenance: [],
		grounded: false,
		used_provider: '',
	};
}

export const RESTRICTED_MSG = 'external_generation_restricted';

/**
 * EGRESS-GATE refusal: at least one grounding passage is a restricted-egress
 * record and no local (non-egressing) provider is wired, so NO external model
 * call is made — restricted content never leaves the box. The provenance is
 * still returned (the caller can show which sources were withheld); there is no
 * generated answer and `restricted` flags the reason.
 */
export function restrictedResult(passages: RagPassageHit[]): AskResult {
	return {
		answer: NO_CONTEXT_ANSWER,
		citations: [],
		provenance: shapeProvenance(passages),
		grounded: false,
		used_provider: '',
		restricted: true,
	};
}

/**
 * Token-budget fit: keep best-first passages until system + query + passages fit
 * the budget, ALWAYS keeping at least the top passage (so the answer stays grounded).
 */
export function fitTokenBudget(
	passages: RagPassageHit[],
	system: string,
	query: string,
	budget: number,
): RagPassageHit[] {
	const [top, ...rest] = passages;
	if (top === undefined) return [];
	let used = estimateTokens(system) + estimateTokens(query);
	// The top passage is always kept — CUT to what is left of the budget (at
	// least a sliver), never sent whole over it (RCX-031: a chunk stored before
	// the chunker was bounded can be any size); a cut top is the whole answer.
	if (used + snippetTokens(top) > budget) return [cutToRoom(top, budget - used)];
	const kept: RagPassageHit[] = [top];
	used += snippetTokens(top);
	for (const passage of rest) {
		const tokens = snippetTokens(passage);
		if (used + tokens > budget) break;
		kept.push(passage);
		used += tokens;
	}
	return kept;
}

/** The least passage room (tokens) an ask keeps: the top passage's cut floor. */
const MIN_PASSAGE_ROOM = 64;

/**
 * Refuse a query that, beside the system prompt, leaves less than a passage's
 * floor of the context budget: `fitTokenBudget` never cuts the query, so it
 * would otherwise be sent whole over the budget (RCY-086).
 */
export function assertQueryFitsBudget(system: string, query: string, budget: number): void {
	const used = estimateTokens(system) + estimateTokens(query);
	if (used + MIN_PASSAGE_ROOM <= budget) return;
	throw new DedaloError('request.invalid_options', {
		publicMessage: `The query is too long for this installation's answer context (${budget} tokens): ask a shorter question.`,
	});
}

function snippetTokens(passage: RagPassageHit): number {
	return estimateTokens(passage.snippet ?? '');
}

/** The passage with its snippet cut to `room` tokens (never under a 64-token sliver). */
function cutToRoom(passage: RagPassageHit, room: number): RagPassageHit {
	return {
		...passage,
		snippet: truncateToTokens(passage.snippet ?? '', Math.max(room, MIN_PASSAGE_ROOM)),
	};
}

function toLlmPassages(passages: RagPassageHit[]): LlmPassage[] {
	return passages.map((p) => ({
		sectionTipo: p.section_tipo,
		sectionId: p.section_id,
		componentTipo: p.component_tipo,
		lang: p.lang,
		chunkIndex: p.chunk_index,
		sourceText: p.snippet ?? '',
	}));
}

function shapeProvenance(passages: RagPassageHit[]): AskProvenance[] {
	return passages.map((p) => ({
		section_tipo: p.section_tipo,
		section_id: p.section_id,
		component_tipo: p.component_tipo,
		lang: p.lang,
		chunk_index: p.chunk_index,
		text: p.snippet,
		score: p.score,
		...passagePosition(p),
	}));
}

/** Only the position keys of a passage, for an answer that names where a text stands. */
function passagePosition({ tc_in, tc_out, page }: ChunkPosition): ChunkPosition {
	return {
		...(tc_in === undefined ? {} : { tc_in }),
		...(tc_out === undefined ? {} : { tc_out }),
		...(page === undefined ? {} : { page }),
	};
}

/**
 * Flatten passages into the `[source_i]\n…` context block the HTTP provider expects. The
 * header names the moment or page (`[source_0 tc=00:01:02-00:01:30 page=4]`), so the
 * model can cite it: the chunk text itself carries no mark.
 */
function buildContext(passages: RagPassageHit[]): string {
	return passages.map((p, i) => `\n[source_${i}${positionTag(p)}]\n${p.snippet ?? ''}\n`).join('');
}

function positionTag({ tc_in, tc_out, page }: ChunkPosition): string {
	const tc = tc_in === undefined ? '' : ` tc=${tc_in}${tc_out === undefined ? '' : `-${tc_out}`}`;
	return `${tc}${page === undefined ? '' : ` page=${page}`}`;
}

async function hasRestrictedContributor(
	passage: RagPassageHit,
	contributorEgress: NonNullable<AskDeps['contributorEgress']>,
): Promise<boolean> {
	const contributors = passage.contributors ?? [];
	// SEC7-123: fail closed on rag: group chunks carrying an empty contributor list.
	if (contributors.length === 0) {
		return passage.component_tipo.startsWith('rag:');
	}
	for (const contributor of contributors) {
		if (contributor === passage.section_tipo) continue; // host already checked
		if ((await contributorEgress(contributor)) === 'restricted') {
			return true;
		}
	}
	return false;
}

async function hasRestrictedPassage(fitted: RagPassageHit[], deps: AskDeps): Promise<boolean> {
	for (const passage of fitted) {
		if ((await deps.egress(passage.section_tipo, passage.section_id)) === 'restricted') {
			return true;
		}
		if (
			deps.contributorEgress !== undefined &&
			(await hasRestrictedContributor(passage, deps.contributorEgress))
		) {
			return true;
		}
	}
	return false;
}

/**
 * Run the full ask pipeline. A throw is reserved for the LLM transport (the caller
 * maps it to a `generation_failed` envelope); the grounding refusal and every gate
 * before the model are NORMAL returns.
 */
export async function runAsk(req: AskRequest, deps: AskDeps): Promise<AskResult> {
	const budget = deps.contextTokenBudget ?? DEFAULT_CONTEXT_TOKEN_BUDGET;
	const scope = req.sectionTipos.length > 0 ? req.sectionTipos : undefined;

	// 1. retrieve passages (ACL enforced inside retrievePassages).
	const passages = await retrievePassages(req.principal, req.query, req.topK, scope);

	// 2. GROUNDING GATE — no context ⇒ canned refusal, NO model call.
	if (passages.length === 0) return refusalResult();

	// 3. reranker (pass-through default; reorder only, never drops).
	const reranked = await deps.reranker.rerank(req.query, passages);

	// 4. context token-budget fit (keeps ≥1 passage, cut to the room left). A
	//    system prompt + query that leave no room for a passage are refused
	//    rather than sent over the budget (RCY-086).
	const system = await deps.systemPrompt(req.sectionTipos);
	assertQueryFitsBudget(system, req.query, budget);
	const fitted = fitTokenBudget(reranked, system, req.query, budget);

	// 5. LIVE egress decision — recomputed per record from CURRENT config. Any
	//    restricted record forbids EXTERNAL generation (a forbidden section, or
	//    external generation globally disabled ⇒ 'restricted'). A group chunk's
	//    CONTRIBUTORS (sections whose deep-resolved text was embedded into it)
	//    are checked with the same live policy.
	const hasRestricted = await hasRestrictedPassage(fitted, deps);

	// 6. provider selection — ENFORCE the egress gate. Restricted content must
	//    never reach an off-box provider: when `llm` egresses externally and any
	//    fitted passage is restricted, fall back to an injected local provider,
	//    else FAIL CLOSED with a restricted refusal (no model call, no egress).
	//    Non-external providers (local/stub) always generate.
	let provider = deps.llm;
	if (hasRestricted && deps.llmIsExternal === true) {
		if (deps.localLlm === undefined) {
			return restrictedResult(fitted);
		}
		provider = deps.localLlm;
	}

	// 7. RESERVE what is about to be sent — its upper bound, not an estimate
	//    (RCY-086 / RCY-088: a fixed reservation was passed by a long query, and
	//    chars/4 under-counts whitespace-free CJK text several times).
	const generation = {
		system,
		prompt: req.query,
		context: buildContext(fitted),
		passages: toLlmPassages(fitted),
		maxTokens: deps.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
	};
	await deps.reserveGeneration(generationTokenCeiling(generation));

	// 8. generate — RAW answer (no escaping; client escapes at render).
	const generated = await provider.generate(generation);

	const citations: LlmCitation[] =
		generated.citations.length > 0
			? generated.citations
			: fitted.map((p) => ({
					locator: passageLocator({ sectionTipo: p.section_tipo, sectionId: p.section_id }),
					sectionTipo: p.section_tipo,
					sectionId: p.section_id,
				}));

	return {
		answer: generated.answer,
		citations,
		provenance: shapeProvenance(fitted),
		grounded: true,
		used_provider: generated.usedProvider,
		model: generated.model,
		...(generated.usage ? { usage: generated.usage } : {}),
	};
}
