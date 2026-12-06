# WC-2026-12-06-diffusion-skip-publication-boolean — tool_diffusion sends `skip_publication_state_check` as a strict boolean, armed for one run

- **Date:** 2026-12-06 (RC deep audit RCX-039; lane W12).
- Code: `tools/tool_diffusion/js/tool_diffusion.js` (`take_skip_publication_state_check`),
  `tools/tool_diffusion/js/render_tool_diffusion.js`. Server unchanged:
  `src/diffusion/jobs/runner_options.ts` honours it only for a global admin and only `=== true`.

## Shape before

`options.skip_publication_state_check` was the number `1` / `0` when the box was ticked in the
session (ignored by the server's `=== true`), defaulted to `1` from the build, and on any later
open was restored from `localStorage['diffusion_skip_publication_state']` as boolean `true`
(honoured). A box ticked once in a browser armed every later run there: records marked "not
published" went to the public site on runs nobody armed.

## Shape after

The rqo carries `skip_publication_state_check: true` only for the run the user armed by ticking
the box in this open of the tool; every other run carries `false`. Unchecked on every open,
never stored (the legacy `localStorage` key is removed on sight), disarmed as the run is sent.
The box renders only for a global admin (`page_globals.is_global_admin`), the only principal the
server honours it for. Docs: `docs/diffusion/diffusion_data_flow.md` (§ Check the publication
state — it bypasses the `component_publication` gate; it is not an "unchanged records" skip).

Gate: `client/dedalo/test/client/js/test_tool_diffusion.js` ('one-run strict boolean (RCX-039)').
