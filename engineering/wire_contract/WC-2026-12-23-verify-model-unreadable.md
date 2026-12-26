# WC-2026-12-23-verify-model-unreadable — `verify_model` names the files it could not read

- **Date:** 2026-12-23 (Phase C2 re-audit, RDA-746).
- **Decision:** a failed read is no evidence of bad bytes; the judge is the store's own (`judgeBytes`).
- **Code:** `tools/tool_transcription/server/index.ts` (`verifyPresentFiles`),
  `src/core/model_store/model_fetch.ts` (`judgeBytes`).

## Shape before → after

| `data` of `tool_transcription::verify_model` | Before | After |
|---|---|---|
| a present file whose read fails | in `quarantined`, moved away, `state: 'damaged'` | in `unreadable`, left in place; `state` is what the store says of the model |
| `unreadable` | absent | always there, `[]` when every file was read |
| `note` | only for unpinned files | also names the unreadable ones |
| every other key | — | unchanged |

## Gates

- `test/unit/tool_transcription.test.ts` (RDA-746).
