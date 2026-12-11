# WC-2026-12-11-ai-usage-billed-total — AI spend settles the provider's whole billed usage; the agent `usage` carries cache writes and a total

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/` RCY-082, S2;
  incomplete fix of RCX-030).
- **Decision:** delta REMEDIATION C9. DEC-12 gate: `test/unit/ai_usage_tokens.test.ts`
  (the real Anthropic / OpenAI-compatible / RAG-ask adapters, offline, then the
  agent loop's settlement and the ask door's settlement figure).
- **Shape before (TS):** each provider adapter copied a NAMED subset of the
  provider's usage (`input_tokens`, `output_tokens`, `cache_read_input_tokens`)
  and the settlement summed it. Anthropic reports the tokens written to the
  prompt cache separately (`cache_creation_input_tokens`; `input_tokens` is only
  what follows the last cache breakpoint, and the provider sets two), so the
  agent ledger refunded nearly every input token of a turn after reserving it.
  The `usage` object of `agent_chat` / `agent_chat_stream`'s result carried the
  three named keys only.
- **Shape after (TS):**
  - every adapter derives ONE billed figure from the provider's WHOLE usage
    object (`billedTokensOf`, `src/ai/usage_tokens.ts`): the sum of every
    top-level `*_tokens` count, floored by a reported `total_tokens`. Agent
    settlement (`reportedRunTokens`) and RAG ask settlement (`askUsageTokens`)
    charge it;
  - the agent run's `usage` object (dd_mcp_api `agent_chat` body,
    `agent_chat_stream` final frame) gains `cache_creation_input_tokens` and
    `total_tokens` (the billed figure, summed over the run's turns) when the
    provider reported them. Existing keys are unchanged.
- **Reason:** the daily token limit is a limit only when settlement charges what
  the provider billed; a named subset drops the next category the same way.
- **Gate reconciliation:** no parity gate covers the agent (TS-only surface); the
  client reads `usage` for display only.
- **Fixture interaction (DEC-14b):** none — no re-harvest.

## Addendum 2026-12-11 — the `ask` answer's `usage` carries the billed total

- **Shape after:** `dd_rag_api ask`'s answer object (`data.usage`, when the generation
  provider reported usage) gains `totalTokens` — the same billed figure (`billedTokensOf`)
  the ask settlement charges. Existing keys are unchanged.
- **Gate:** `test/unit/ai_usage_tokens.test.ts` (HttpLlmProvider usage → the billed total).
