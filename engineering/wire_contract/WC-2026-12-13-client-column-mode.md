# WC-2026-12-13-client-column-mode — a client may not invent a section column's mode

- **Date:** 2026-12-13 (RC deep audit delta — lane C1: RCY-032, the C1 half).
- Code: `src/core/relations/request_config/from_rqo.ts` (`withDeclaredModes`, `sectionDeclaredModes`).

CLASS: a client-controlled ddo key that multiplies what each emitted item carries while the
emission budget counts items. `mode` is not a presentation key (the D1 allowlist,
`client_config.ts DDO_PRESENTATION_KEYS`), yet stage 1 kept a client ddo's mode verbatim: a
section LIST read with a column flipped to `edit` made every row ship the select family's whole
option datalist (and a related column its references page). Site: stage 1's SECTION element
columns (direct children). Deeper ddos keep their mode (a portal's own config declares its
children's) — their weight is the C3 half (the emission budget charging what an item carries).

## Shape before → after

| Client column mode (section element) | Before | After |
|---|---|---|
| the element's mode, or `list` | kept | kept |
| a mode the section's OWN config (for the element's mode) declares for that tipo — a curator's `mode: 'edit'` section_list column | kept | kept |
| any other (`edit` in a list read, an invented name) | kept → full datalist per row | the element's mode |

The section's own config is built only when some column asks for another mode. A coerced ddo is a
copy (a target-independent outcome is shared across targets).

## Gates

`test/unit/client_mode_flip_native.test.ts` (zzcmf): edit read ships the datalist (control); list
read with an undeclared column flipped to `edit` → list cells, no datalist; a section_list-declared
`edit` column keeps it; an invented mode → the element's. Mutants red: rule off (2), always coerce
(declared leg), no early keep (2).

## Addendum 2026-12-13 — every emitted level (owner ruling)

Owner ruling: the mode is judged at EVERY emitted level, not only the section's direct columns.
Each client ddo is judged against its PARENT — the element (section or component read) for a
direct column, the parent ddo AS JUDGED for a portal's child. It keeps its mode when it is the
parent's mode, `list`, or a mode the parent's OWN config (for the parent's judged mode) declares
for that tipo — a portal's `request_config` ddo_map `mode: 'edit'` child; otherwise it takes the
parent's mode. A ddo whose parent is not in the map (or a parent cycle) is judged against the
element. Component-element reads (a portal read directly) now follow the same rule.

| Client ddo mode | Before (first entry) | After |
|---|---|---|
| a portal child: its parent's mode, `list`, or declared by the parent's own config | kept | kept |
| a portal child: any other | kept | the parent's judged mode |

Gates: `client_mode_flip_native` "every level" describe — [P → TL 'edit'], P declares nothing →
list cells, no datalist; [P → TE 'edit'], P's config declares it → kept, datalist ships.
`request_config_from_rqo` consolidation leg: an undeclared grandchild `edit` under a `list` parent
→ `list`. Mutants red: judge direct columns only (nested flip), always judge against the element
(nested declared).
