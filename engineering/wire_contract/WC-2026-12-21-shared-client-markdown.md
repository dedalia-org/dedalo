# WC-2026-12-21-shared-client-markdown — tool_assistant and tool_sitebuilder share core/common/js/utils/markdown.js (Q6.4)

- **Date:** 2026-12-21 (code-quality plan Q6.4).
- Code: `client/dedalo/core/common/js/utils/markdown.js` (moved from `tools/tool_assistant/js/markdown.js`); callers `tools/tool_assistant/js/chat_render.js`, `tools/tool_sitebuilder/js/sitebuilder_controller.js`.

## Change

`tools/tool_assistant/js/markdown.js` and `tools/tool_sitebuilder/js/markdown.js` were byte-identical copies (12,272 B). Both are removed and replaced by the single shared module `client/dedalo/core/common/js/utils/markdown.js`.

- `dedalo_files` manifest adds `/dedalo/core/common/js/utils/markdown.js` (`POST_HARVEST_CLIENT_ADDITIONS`).
- `dedalo_files` manifest removes `/dedalo/tools/tool_assistant/js/markdown.js` (amends `WC-013`) and `/dedalo/tools/tool_sitebuilder/js/markdown.js`.
- No API response shape, HTML output, or runtime behavior changes.

## Gates

- `dead_module_tripwire` (Q6.4): forbids byte-duplicate JS files across `client/` and `tools/**/js` (`browserSources()`), with explicit allowlist for vendored duplicates only.
- `test/parity/dedalo_files_differential.test.ts`: asserts `/dedalo/core/common/js/utils/markdown.js` serves and updates the `WC-013` `tsAssistant` file list.
- `client/dedalo/test/client/js/test_client_render_residuals.js`: covers the shared renderer (sentinel integrity, protocol refusal, escaping, empty/non-string input).

**Fixture interaction (DEC-14b):** static file-manifest move only; frozen `dedalo_files_differential.json` is untouched; no re-harvest.
