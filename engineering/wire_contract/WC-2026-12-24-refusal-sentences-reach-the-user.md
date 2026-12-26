# WC-2026-12-24-refusal-sentences-reach-the-user — a refusal that has a sentence for the user sends it

- **Date:** 2026-12-24 (RC deep re-audit RDA-1180; the rule of WC-2026-12-20-import-refusals-public).
- **Shape before:** `error.message` was the registry's generic text for codes of `operator` disclosure, also where the
  engine had written a sentence for the reader: a bulk revert that did not start, a lot image that could not be
  downloaded, the MCP service account out of use, the legacy password check already running.
- **Shape after (TS):**
  - `tool.action_failed`, `rate.limited`, `request.invalid_model`, `engine.uncovered_scope` and
    `request.inline_file_too_large` are `public`: same code, status and label; `message` is the sentence when the
    refusal has one.
  - The MCP server whose account was deleted, deactivated or made a global admin (write mode) answers
    `mcp.service_account_refused` (new, 403), not `perm.denied`; the sentence names `DEDALO_MCP_USER_ID`.
  - A NUL character in a RAG request, and an MCP field value the save door would refuse, answer `request.invalid`
    (400, public), not `request.invalid_data`.
- **Unchanged:** `perm.denied` and `request.invalid_data` stay generic on the wire. The item sentences of
  `request.invalid_data` are printed by the import reports.
- **Gate reconciliation:** TS-only, no fixture. Gates: `error_taxonomy_tripwire` C5 (a sentence on a code that does not
  send it), `account_revocation_native`, `bulk_operation_atomicity_native`,
  `tool_numisdata_acquisition_commit_native`, `agent_change_plan`, `rag_ask`.
