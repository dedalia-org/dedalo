# WC-2026-12-24-site-builder-session-streams-per-user — at most 4 open agent-session streams per user

- **Date:** 2026-12-24 (RC deep re-audit RDA-1702).
- **Code:** `tools/tool_sitebuilder/server/session_stream_slots.ts` (`sessionStreamSlots`),
  `tools/tool_sitebuilder/server/index.ts` (`sessionStream`), `tools/tool_sitebuilder/server/wire.ts`
  (`relaySessionFrames`), `src/core/errors/registry.ts` (`site_builder.too_many_streams`).

CLASS: a long stream whose count only the client bounded (WC-2026-12-23-job-streams-per-user). The
session stream of `tool_sitebuilder` was the member left out; it now counts with the same module and
the same number, as a family of its own.

| Site | Before | After |
|---|---|---|
| `tool_sitebuilder` `session_stream` | any number of open streams per user, each with a daemon connection and a replay of the session's log | at most 4. The next is refused `site_builder.too_many_streams` (`limit`, 429, `public`, retryable, `details: {limit: 4}`) as an error envelope, before the daemon is asked. The agent's turn is not affected. |

- **Client:** none; `builder_stream.js` already shows a refusal that comes before the stream.
- **Gates:** `test/unit/tool_sitebuilder.test.ts` (the cap, and each way a stream ends),
  `test/unit/job_stream.test.ts` (every event stream of the engine and its tools is admitted or exempt by name).
- **Fixture interaction:** none.
