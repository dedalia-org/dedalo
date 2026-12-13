# WC-2026-12-11-publication-api-v2-mcp-compact-text — Publication API v2: MCP tool results are compact JSON, charged as sent

- **Date:** 2026-12-11 (RC deep audit RCY-276, Phase C lane C6-V2).
- **Decision:** `publication/server_api/v2/src/mcp/tools.ts` `textContent` serialises a tool result with
  `JSON.stringify(data)` (was `JSON.stringify(data, null, 2)`), and charges the framing the block adds
  beyond the data's content weight — punctuation, the escapes of the SDK's second JSON encoding — to the
  request's result budget before the block is built (`security/request-budget.ts`
  `chargeSerialisedFraming`). The content estimate weighs a number/boolean by its text form (as the size
  probe already did) instead of a fixed 8.
- **Shape before → after** (every MCP tool's `text` block; REST unchanged):
  - **text**: pretty-printed, indented, one line per array element → compact, one line. The JSON value
    is identical; `JSON.parse(text)` gives the same object.
  - **size bound**: a result the budget charged at its read size was emitted up to ~4x larger (a
    100k-element relation array: 4.0 MB charged, 16 MB sent) → charged at the size it is sent; one
    that fits as read but not as sent answers `Error: This request would return more than one response
    may carry …` (the `413` size error, as every door).
- **Reason:** the documented per-request bound (~32 MB) held for REST only; the MCP door multiplied it.
- **Compatibility:** a client that parses the text (every MCP client) is unaffected; one that matched
  the indentation is not supported.
- **Gate:** `publication/server_api/v2/tests/mcp-weight.test.ts` (charged/serialised ≥ 0.95, compact
  text, fits-as-read-not-as-sent → size error). No parity gate covers v2; no fixture re-harvest.
