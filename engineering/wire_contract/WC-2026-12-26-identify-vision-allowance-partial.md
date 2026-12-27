# WC-2026-12-26-identify-vision-allowance-partial — with the vision allowance used up, `get_proposals` serves the vote and says the photograph was not examined

- **Date:** 2026-12-26.
- **Decision:** owner (`PRE_RC1_SEVEN_ITEMS` item 4). Amends WC-2026-10-01-ai-spend-budget for one
  door. Code: `src/core/api/handlers/dd_identify_api.ts` (`runVisionWithinAllowance`).
- **Shape before (TS):** `dd_identify_api` `get_proposals` with both sources (`source: 'all'`) answered
  429 `ai.budget_exhausted` when the caller's daily VISION limit admitted no call. The neighbour vote
  had already run; its proposals were thrown away.
- **Shape after (TS):** 200, `ok: true`. `proposals` holds the vote's proposals, the same as without a
  model. The `vision_model` entry of `sources` is `{ requested: true, ran: false, model: null,
  image: null, skipped: [], discarded: [], declined: { reason: 'vision_budget_exhausted', detail, code,
  label_key, details: { limit, window_resets_at } } }`, and the envelope carries
  `notices: [{ code: 'identify.vision_budget_exhausted', label_key, retryable: false, details }]`.
  The code is new and notice-only.
- **Unchanged:** the refusal when no vote answered (`source: 'vision'`, or a vote that failed);
  `ai.budget_unavailable`; an `ai.budget_exhausted` of any other kind; `tool.not_authorized`;
  `identify_by_image`, which has only the picture.
- **Reach today:** none for a user. The vision source needs the `tool_identify` grant and the tool is
  withdrawn (WC-2026-10-29), so every caller is refused before the meter.
- **Reason:** the two sources are separate answers. One that cannot run does not void the other, and an
  answer that lacks a part must say so.
- **Gate reconciliation:** no fixture edit (TS-only surface). Gates:
  `test/unit/identify_proposals_api.test.ts` (*the vision budget*),
  `test/unit/ai_spend_budget_native.test.ts` (the real meter),
  `test/unit/client_identify_value_names.test.ts` (the panel says it once).
