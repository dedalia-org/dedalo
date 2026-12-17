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

## Addendum 2026-12-13 (2) — never by echoing a client-chosen mode (review fold)

The every-level rule above kept a ddo whose mode EQUALLED its parent's — but the element's mode is
`source.mode`, client input: a `list_thesaurus` section read kept `list_thesaurus` columns (a
datalist per row, up to the client page ceiling), and under an `edit` portal an undeclared child
kept `edit` (a portal's children default to `list` — explicit.ts `ownerDefaultDdoMode`). The rule
is now (from_rqo.ts `ModeJudge`): a client ddo keeps a non-`list` mode only when

- a config of its DECLARING CHAIN states it EXPLICITLY — its parent's own config, or any ancestor's
  up to the element (a deep ddo_map declares a grandchild under the map that holds it); a mode
  equal to the default that config fills in is not a declaration; or
- it is a DIRECT column of a SECTION EDIT read in `edit` (one row); or
- it is a `component_dataframe` in its main's judged mode (the dataframe contract; one frame per
  main item).

Everything else is `list`. Two doors the class also reached:

- **Time Machine** (`read.ts stageOneSectionMap`): the dd15 literal keeps its shape (dd15 floor)
  but every ddo is `list` — a nested caller child sent `edit` shipped a datalist per target per row.
- **The edit clamp** (`read.ts`, one record for a section edit read) asks the ONTOLOGY model of the
  caller, never `source.model`: a section edit read naming another model kept a multi-row edit read.

| Client ddo mode | Before (addendum 1) | After |
|---|---|---|
| equal to a non-list element / parent mode, not declared | kept | `list` |
| an invented mode under an `edit` portal | the portal's `edit` | `list` |
| declared by an ancestor's deep map (not the parent's) | `list` | kept |
| dataframe in its main's mode | kept (equal) | kept |
| TM caller child in `edit` | kept (verbatim) | `list` |
| section edit read with `source.model` ≠ section, limit > 1 | many rows | one row |

Gates: `client_mode_flip_native` "never by echoing" (list_thesaurus element; edit parent:
undeclared child, invented mode, declared child + the edit column itself), "declared by ANY config
of the chain" (TX declared under P by S's own section_list), "edit clamp reads the ONTOLOGY model";
`nested_ddo_map_injection_native` TM caller child `edit` → `list`; `read_record_address_native`
RCY-146 fixture's portal now DECLARES its `edit` child. Mutants red: keep-if-equal-to-parent (2),
coerce-to-parent (3), immediate-parent-only (1), edit column off (2), clamp on `source.model` (1),
TM verbatim (1), dataframe rule off (`nested_ddo_data` (l)). Equivalent on this fixture: counting
filled defaults as declarations (it matters only for a portal targeting its own section).

## Addendum 2026-12-17 — the edit clamp judges the sanitized page (RCZ-069)

The one-row clamp of a section EDIT read tested the RAW client limit (`> 1`), while
`sanitizeClientSqo` maps `0`, a negative and a non-numeric limit to the `CLIENT_MAX_LIMIT`
ceiling: `limit: 0` kept a 1000-row edit read, every edit column's option datalist per row. The
clamp now reads the sanitized page: a section EDIT read serves one row unless the client sends
exactly 1 (the same row). The "edit read is one row" premise above and in `from_rqo.ts` holds.

- **Wire:** `limit` 0 / negative / non-numeric on a section edit read → one row (was 1000).
- **Gate:** `client_mode_flip_native` (limit 0, -1, 'x', '0' → one row). Mutant: the raw-value
  test → red.
