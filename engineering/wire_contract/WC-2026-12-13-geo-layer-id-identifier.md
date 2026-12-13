# WC-2026-12-13-geo-layer-id-identifier — a geolocation layer id is an identifier; anything else is refused

- **Date:** 2026-12-13 (RC deep delta re-audit RCY-290 server half, lane C1).
- **Decision:** REMEDIATION §0 — judge at the door every writer meets (the geo_entry item gate).
- **Shape before:** a component_geolocation save stored `lib_data[].layer_id` as given — any
  JSON value. The map client files a layer under that id and shows it as the layer's name in
  Leaflet's layer control, which writes the name as markup; a stored `'<iframe …>'` was
  parsed in every viewer's map. The import conform step only asked that the id be present.
- **Shape after (TS):** the geo_entry gate (`src/core/geo/entry_gate.ts`, step 5) accepts a
  layer id that is a non-negative integer or its decimal-digit string (`"2"`, the form an
  older record may hold); any other value — markup, a word, a float, a negative number, an
  object, an absent id, a layer that is not an object — answers `request.invalid_data`
  (`component_geolocation: lib_data[<n>].layer_id: a layer id is a non-negative integer`,
  never echoing the value) and the whole save rolls back. Every writer meets it: client
  save, MCP, import (CSV/JSON), propagate, agent change-plan.
- **Reason:** a layer id is a key, not text; the client half escapes the name too
  (`escape_markup`), the server half keeps the stored value an identifier.
- **Data note:** values already stored are not rewritten; the PHP-era corpus measured on the
  dev copy holds only integers (1501 layers, ids 1–3).
- **Gate reconciliation:** `test/unit/geo_layer_id_gate_native.test.ts` (pure law, save door,
  import). No parity fixture saves a non-integer layer id → no fixture change.

## Addendum 2026-12-13 — review fold: unchanged layers trusted; history doors not covered

- A layer byte-identical to one the component already stores is TRUSTED, not re-judged
  (the gate's trust-unchanged law of step 1): a record holding a legacy odd id (null, a
  word) stays editable — its view, its other layers — instead of every save answering
  `request.invalid_data`. An edited or new layer is judged.
- "Every writer" above means every SAVE door. The history doors (TM restore, bulk revert,
  archive restore, duplicate) copy stored bytes by design and do not meet the gate: a value
  stored before this rule comes back as it was; the client's `escape_markup` covers it.
