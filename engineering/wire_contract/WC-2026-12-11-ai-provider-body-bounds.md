# WC-2026-12-11-ai-provider-body-bounds — every AI provider answer is read within a deadline and a byte ceiling; two new failure messages

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/` RCY-238, S3).
- **Decision:** delta REMEDIATION C9. DEC-12 gate: `test/unit/ai_provider_body.test.ts`
  (per provider: a body that stalls after the headers ends at the deadline; a body past
  `AI_PROVIDER_RESPONSE_MAX_BYTES` is refused at the ceiling; a census that every outbound
  file under `src/ai` is one of those providers and no file outside `provider_body.ts`
  parses a response body).
- **Shape before (TS):** the RAG ask provider cleared its timer when the headers arrived and
  read `response.json()` unbounded; the embedding and agent providers read their bodies with
  no byte cap; the Anthropic SDK's own timer covered the headers only. A provider that
  stalled mid-body held the request (and its AI budget reservation) open indefinitely.
- **Shape after (TS):**
  - every provider body is read through `readProviderJson` (`readBytesCapped`) with its
    deadline armed through the body; streamed agent bodies are charged chunk by chunk; the
    Anthropic SDK reads through `boundedTransport` (idle deadline + the same ceiling);
  - `dd_rag_api ask` fails with `rag.generation_failed` and the message `llm_timeout`
    (deadline) or `llm_response_too_large` (ceiling); an agent turn fails with
    `ai.provider_failed` (`reason`: `idle_timeout` / `body_cap`); an embedding provider
    answers no vector (its documented fail-closed shape, then `rag.embedding_unavailable`).
- **Reason:** a deadline that ends at the headers is not a deadline; an unbounded body from
  an operator-configured endpoint is memory the engine never agreed to hold.
- **Gate reconciliation:** TS-only surfaces; no parity fixture.
- **Fixture interaction (DEC-14b):** none — no re-harvest.
