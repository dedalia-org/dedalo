# WC-2026-12-11-identify-vision-record-egress — identify vision honours the record egress policy for an external model

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/` RCY-083, S2;
  incomplete fix of RCX-027).
- **Decision:** delta REMEDIATION C9. DEC-12 gates: `test/unit/identify_vision.test.ts`
  (*record egress (RCY-083)*), `test/unit/agent_egress_door.test.ts` (*record content
  outside the loop*, incl. the export census of the door's mints).
- **Shape before (TS):** `dd_identify_api` `get_proposals` with the vision source
  checked only `DEDALO_RAG_IMAGE_EGRESS_POLICY` (the photograph), then minted the
  prompt — up to 200 vocabulary labels per criterion, each the label of a record of
  the criterion's target section — through `preJudgedUserEntry`, which stamped it
  `external_ok` unconditionally. Records of `DEDALO_RAG_EXTERNAL_PROVIDER_FORBIDDEN_SECTIONS`
  sections, and every record on an install that never set
  `DEDALO_AGENT_ALLOW_EXTERNAL_PROVIDER_DEFAULT`, reached the external model.
- **Shape after (TS):** for an EXTERNAL model (catalog egress `external`):
  - a seed whose section the record egress policy restricts → the vision source
    `declined: { reason: 'egress_forbidden', detail }` (the existing reason; the
    detail names both keys), before the photograph is read;
  - a criterion whose vocabulary names a restricted record → `skipped` with the NEW
    reason `vocabulary_egress_restricted`; its labels are not sent (no criterion
    left → the existing `no_vocabulary` decline);
  - the request is minted by `recordContentEntry` (egress_door) with every source
    record and judged — `preJudgedUserEntry` is removed.
  A LOCAL model is unchanged.
- **Reason:** the forbidden-sections list says its content must never reach a model
  hosted outside the server and outranks the permissive setting; the image policy
  answers a different question.
- **Gate reconciliation:** no parity gate covers identify vision (TS-only surface).
- **Fixture interaction (DEC-14b):** none — no re-harvest.
