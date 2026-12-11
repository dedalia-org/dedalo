# WC-2026-12-11-rag-query-bound-and-ask-ceiling — RAG queries are bounded, `ask` reserves the request it sends, text→image search refuses an encoder outage

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/`
  RCY-086 S2, RCY-088 S2, RCY-408 S3; RCX-030 / RCX-031 class).
- **Decision:** delta REMEDIATION C9. DEC-12 gates: `test/unit/rag_ask.test.ts`
  (*ask spend: reserve what is sent*), `test/unit/embedding_failclosed_native.test.ts`
  (SITE `object_retrieval.ts#embedTextForImageSearch`, census row `refuses`,
  PENDING 1 → 0), `test/unit/ai_spend_budget_native.test.ts` (grounded `ask`
  census row).
- **Shape before (TS):**
  - `dd_rag_api` `semantic_search` / `retrieve` / `get_agent_context` / `ask` /
    `search_by_text_image` accepted a `query` of any size (only the 8 MiB body
    cap); `ask` sent it whole to the LLM;
  - `ask` reserved a FIXED `context budget + output cap` and fitted the context
    by `estimateTokens` (chars/4), so a long query or whitespace-free (CJK)
    context sent several times the reservation, and concurrent asks each passed
    the limit check at the under-counted figure;
  - `search_by_text_image` answered a multimodal encoder outage with
    `ok:true, data:[]`, and a zero-width vector reached pgvector as an opaque
    internal error.
- **Shape after (TS):**
  - a `query` over **4096 UTF-8 bytes** (`RAG_QUERY_MAX_BYTES`,
    `src/ai/bounds.ts`) is `400 request.invalid_options` at every door, before
    anything is charged; the retrieval layer re-asserts it for every other
    caller (the agent's RAG tools);
  - `ask`: a system prompt + query that leave less than a 64-token passage floor
    of `DEDALO_RAG_CONTEXT_TOKEN_BUDGET` is `400 request.invalid_options`; right
    before the model is called the reservation is topped up to
    `generationTokenCeiling` (UTF-8 bytes of system + composed user message +
    framing + output cap) — no room is `429 ai.budget_exhausted`, no model
    called; after the call the ledger is the reported usage (base settled, top-up
    returned);
  - `search_by_text_image`: no usable vector is `503 rag.embedding_unavailable`
    (retryable), the text leg's refusal.
- **Reason:** a daily limit is a limit only when what is reserved bounds what is
  sent; an encoder outage is not "nothing matched".
- **Gate reconciliation:** no parity gate covers `dd_rag_api` (TS-only surface).
- **Fixture interaction (DEC-14b):** none — no re-harvest.
