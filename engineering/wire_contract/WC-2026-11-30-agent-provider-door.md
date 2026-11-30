# WC-2026-11-30-agent-provider-door — every agent provider request is judged whole; history answers carry a seal

- **Date:** 2026-11-30 (RC deep audit `audits/2026-11-29_rc_deep/` RCX-027, S2).
- **Decision:** RC deep audit REMEDIATION W10 (the egress gate judges the WHOLE
  outgoing payload at the provider boundary). DEC-12 gate:
  `test/unit/agent_egress_door.test.ts`.
- **Shape before (TS):** `dd_mcp_api` `agent_chat` / `agent_chat_stream`
  forwarded `options.context.summary` (≤ 2000 client-built chars of the open
  record's field values) and `options.history` (resent `{role, text}`) into the
  provider request verbatim, whatever the model's egress; only tool calls and
  tool results were judged (`egress.ts`). The returned `history` was
  `{role, text}[]`.
  (PHP: no agent.)
- **Shape after (TS):**
  - **response** — `history` (agent_chat `data.history`, the stream's `final`
    frame) is `{role, text, seal?}[]`: an assistant entry produced by an
    EXTERNAL-egress run carries `seal`, 64 lowercase hex (HMAC-SHA256 under a
    per-process key, bound to the user id and the text). Local-run answers and
    user entries carry none;
  - **request** — `options.history[i].seal` is accepted on assistant entries
    (64 chars; anything else is dropped, never refused). The client resends the
    returned history verbatim (tool_assistant already does);
  - **provider request** — under external egress the context block keeps the
    address (`section_tipo`, `section_id`, `component_tipo`, `mode`) and drops
    `summary`; an assistant history entry whose seal does not verify (absent,
    forged, another user's, minted before a restart) is replaced by the fixed
    `WITHHELD_ANSWER` sentence. Local egress is unchanged.
- **Reason:** restricted repository content reached external providers through
  the two request sources the per-tool gate did not see; provenance judged at the
  one door closes the class (a request with an unminted entry is refused).
- **Gate reconciliation:** no parity gate covers the agent (TS-only surface).
- **Fixture interaction (DEC-14b):** none — no re-harvest.
