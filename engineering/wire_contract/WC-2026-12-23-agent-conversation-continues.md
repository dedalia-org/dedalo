# WC-2026-12-23-agent-conversation-continues — a returned history can be sent back, and a failed model says so (RDA-431/483/484/501)

**Adopted:** 2026-12-23 · **Area:** `dd_mcp_api` agent_chat / agent_chat_stream

## Shape before (TS)

`history` grew by two entries per turn and was refused past 64: the conversation stopped for good. An
answer with no text was returned as an empty assistant entry, which the provider then rejected on every
later turn. `agent_chat` answered a model outage `internal.unexpected`. An OpenAI-compatible stream that
broke off, or carried an error frame, was a finished answer.

## Shape after (TS)

- `history` is trimmed, oldest first and opening on a user entry, to 56 entries / 245,760 characters:
  the door's limits (64 / 262,144, unchanged) minus room for entries the client adds
  (`src/core/concepts/agent_history.ts`).
- An answer with no text is kept in `history` as `[This turn ended without a text answer.]`. `answer`
  stays `''` and `stop` names the reason.
- A model or transport failure is `ai.provider_failed` in both actions, typed where the provider is called.
- An OpenAI-compatible stream is complete only with a `finish_reason` or `[DONE]`; otherwise, or with an
  `error` frame, the turn fails as `ai.provider_failed`.

## Gates

`agent_multi_turn` RDA-483/484, `agent_openai_compat_provider` RDA-501, `agent_stream_protocol` RDA-431.

**Fixture interaction (DEC-14b):** none.
