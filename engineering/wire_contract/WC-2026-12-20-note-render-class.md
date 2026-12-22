# WC-2026-12-20-note-render-class — a tags_info note names the render class of each field it carries

- **Date:** 2026-12-20 (inherited-audit P3-1).
- Code: `src/core/components/component_text_area/tags_info.ts` (`resolveNote`, `noteRenderClass`); client `tools/tool_tr_print/js/render_tool_tr_print.js` (`get_note`).

## Shape before → after

| `tags_info` note element | Before | After |
|---|---|---|
| a field per non-bool ddo of the note section (`title`, `body`, …) | carried, with no word on what it IS | unchanged |
| `render_class` | absent | `{ <ddo id>: <render class> }` — the class `getRenderClass(model)` gives the ddo's component: the descriptor's `render` facet, one of `'text' \| 'html' \| 'url' \| 'number'` (`'html'` only for a rich-text model), and `'text'` for a tipo whose model is unknown or no registered component. A client escapes every class but `'html'` |
| a ddo whose id is `data` or `render_class` | overwrote the note's own key | skipped (reserved) |

The print renderer rendered the note BODY as markup unconditionally: a note section whose `body` ddo pointed at a plain-text component put that text into the page as HTML. It now renders each field with the class the server names, and an absent or unknown class ESCAPES (`render_value`'s default).

## Gates

`test/unit/tags_info.test.ts` (the map — `html`, `text`, `number` —, the reserved id, the fallback for a tipo with no model and for a model that is no component); the exact note shape in `tags_info_read_door_native` / `text_area_tags_info_action_native`; browser `test_tool_tr_print` (plain body, no map, unknown class → text; rich body → markup as before).

**Fixture interaction (DEC-14b):** additive key on a TS-native action; no frozen fixture carries a note element; no re-harvest.
