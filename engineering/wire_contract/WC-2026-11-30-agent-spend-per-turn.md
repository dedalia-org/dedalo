# WC-2026-11-30-agent-spend-per-turn — an agent run reserves each provider call's input + output before the call

- **Date:** 2026-11-30 (RC deep audit `audits/2026-11-29_rc_deep/` RCX-030, S2).
- **Decision:** RC deep audit REMEDIATION W10 (the spend ledger reserves
  input + output before the call). DEC-12 gates:
  `test/unit/agent_turn_meter.test.ts` (the loop's meter),
  `test/unit/ai_spend_budget_native.test.ts` §D RCX-030 legs (the ledger under
  concurrency).
- **Shape before (TS):** `agent_chat` / `agent_chat_stream` reserved, before the
  run, `runs: 1` + `tokens: max_tokens × 12` (output only) and settled the whole
  run's reported usage afterwards without a limit check; the resent history
  (≤ 256 KiB per turn) and the tool results were charged only after the run, so
  one run passed the daily token limit and N runs in flight multiplied it. A run
  that threw settled nothing beyond its output reservation.
- **Shape after (TS):**
  - **before the run** (unchanged place: before the SSE stream opens, a JSON 429):
    `runs: 1` is charged and the day must have room for one turn's output
    (`max_tokens`), which is given back at once;
  - **before EVERY provider call**: `tokens` = an upper bound of the call's input
    (`requestTokenCeiling`: UTF-8 bytes of the request, each image at
    `IMAGE_TOKEN_CEILING` = 8192, 16 per entry for framing) + `max_tokens`. A
    reservation that would pass the limit refuses with `ai.budget_exhausted`:
    `agent_chat` answers 429; `agent_chat_stream` sends it as the terminal
    `event: error` frame (the stream is already open from turn 2 on; turn 1 too
    when the history alone exceeds the room);
  - **after the call**: settled with that turn's reported usage; no usage, or a
    failed call, keeps the reservation charged.
- **Reason:** the daily limit is a limit only if the cost is reserved before it is
  incurred; the input of an agent turn is known (to an upper bound) before the call.
- **Gate reconciliation:** no parity gate covers the agent (TS-only surface).
- **Fixture interaction (DEC-14b):** none — no re-harvest.
