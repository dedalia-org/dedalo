# WC-2026-12-23-tool-stream-session-bound — a tool's stream ends when its session does

- **Date:** 2026-12-23 (Phase C2 re-audit, RDA-692).
- **Decision:** the law of SEC7-070 and WC-2026-12-22-job-events-reconnect-frame, applied to the streams
  tools answer with.
- **Code:** `src/core/api/session_bound_stream.ts` (`sessionBoundStream`),
  `src/core/api/handlers/dd_tools_api.ts` (the one door).

`dd_tools_api::tool_request` checked the session once, when the stream opened. A site builder turn or an
export then went on to a user who had logged out, been closed out or lost the account.

## Shape before → after

| The stream | Before | After |
|---|---|---|
| the session dies, `text/event-stream` | went on to its end | one frame, `event: error`, data = the error body (`auth.not_logged`, or `auth.maintenance`), then the close |
| the session dies, any other content type (NDJSON export) | went on to its end | the body is errored: the client's read rejects, and a file cut there is never taken as complete |
| the session lives | — | unchanged, byte for byte |

The session is asked again before each chunk and at least every 15 seconds on a silent stream. The source
is cancelled when the stream is ended this way. An `event: error` ends the following only: it says
nothing about the work, which goes on at its owner.

## Not covered

`dd_mcp_api::agent_chat_stream` and the diffusion follow streams are not tool streams and do not pass
this door; the census in the gate names them.

## Gates

`test/unit/tool_stream_session_native.test.ts`; `test_tool_sitebuilder.js` (no `on_done` after an
`event: error`).
