# WC-2026-11-27-indexation-grid-tool-mode — the indexation grid's tool cells apply the toolbars' `properties.mode` rule

- **Date:** 2026-11-27 (owner ruling TOOLS-B5 — rulings sheet 2026-11-27: "apply filter (same
  rule as toolbar)").
- **Decision:** owner ruling (restores PHP parity). DEC-12 gate:
  `test/unit/indexation_grid_av_native.test.ts` → "TOOLS-B5: grid tool cells apply the tool's
  properties.mode"; shared-predicate guard: `test/unit/component_tools_stamp.test.ts` O11-1.
- **Amends:** `engineering/TOOLS_SPEC.md` (the "NOT covered" note on the grid's tool cells);
  addendum on WC-2026-11-12-tool-configuration-override point 4.

## Surface

`src/core/section/indexation_grid.ts` `elementToolContext` — the av-format grid's
`tag_id` / `button_indexation` (tool_indexation) and `button_transcription`
(tool_transcription) cells' `action.options.tool_context`, and the button label suffix taken
from it.

## Shape before (TS, from the cutover to 2026-11-26)

The context was `getElementTools({ mode: 'indexation_list', … })` + a name match only. A tool
whose registered properties (dd1324 / dd1335) declare `properties.mode` naming another mode
still shipped its full context in the grid — the toolbars already dropped it (stamp
`stampElementToolConfigs`, T2-O11-1). Undocumented gap.

## Shape after

The cell selects the tool through the ONE stamp predicate, `toolShowsInMode`
(`src/core/tools/section_tool_context.ts`, exported; PHP `build_structure_context` :1869), in
mode `indexation_list` — one constant (`GRID_TOOL_MODE`) for both the lookup's target mode and
the filter. A tool of another mode → `tool_context: {}` and an empty tool label (`"<Open> "`),
the same `{}` PHP emitted (`component_text_area_value.php` :78/:235/:341 `array_find` over the
already-filtered `structure_context->tools`) and TS already emits when a tool does not apply.
A tool with no `properties.mode`, or mode `indexation_list`, is unchanged.

## Wire effect

None on a shipped install: no shipped `register.json` of tool_indexation / tool_transcription
declares a mode, so the av golden is unchanged. Only an install whose dd1324 record of those
tools sets `properties.mode` sees `{}`.

## Not covered (stated, not silent)

The three buttons still render with an empty `{}` tool_context (a click calls `open_tool` with
no tool), as PHP did and as TS does for a non-applying tool. Suppressing them would be a
separate ruling.
