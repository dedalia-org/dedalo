# WC-2026-12-20-save-order-scoped-slots — save_order judges the list against the caller's view; hidden siblings keep their slots

- **Date:** 2026-12-20 (inherited audit 2026-12-19, P3-5; coordinator ruling B with A as the
  fallback).
- **Decision:** DEC-12 (gated: `test/unit/ts_save_order_section_binding_native.test.ts` legs
  G–J; E / F unchanged).
- **Amends:** WC-2026-11-07-save-order-complete-list (its expected set was the UNSCOPED
  children).
- **Shape before (TS):** the completeness check compared the client list with
  `getChildren` — every child of the parent — while the client builds the list from its
  children page, which the record scope filters (`getChildrenData` → `scopeRecords`). An
  editor with a sibling outside their projects could never send it: `409 resource.conflict`
  "list out of date" on every reorder of that parent, forever.
- **Shape after (TS):** under the parent's node lock, in the write's transaction:
  1. the expected set is the parent's children THE CALLER MAY SEE (`scopeRecordHits`, the
     record scope its children page is built from); the list must equal it exactly — same
     members, same count, no duplicates — else `409 resource.conflict` with the same public
     message, nothing written;
  2. no hidden sibling (a global admin, or every child in scope): renumbered `1..n` exactly
     as before — no change on this path;
  3. hidden siblings: the visible children's CURRENT order values (read under the rows'
     write locks, `parent.ts readChildOrderSlots`) are sorted and reassigned in the list's
     order (`sortChildren(…, orders)`): the visible children trade the slots they held; a
     hidden sibling is never written and keeps its value and its relative position;
  4. hidden siblings AND a visible slot that is null or duplicated: no slot set to trade
     within, and `1..n` would renumber through the hidden records — refused
     `perm.out_of_scope` (403). The wire carries the code's registered body (operator
     disclosure: message "The record is out of the user scope", label
     `error_perm_out_of_scope` "The record is outside your project scope") — it says no more
     than the scope already lets the caller infer; the explanation (hidden siblings, null /
     duplicated slots, ask an administrator) and the coordinates `reason:
     hidden_siblings_unordered`, `parent_section_tipo`, `parent_section_id` are log-only.
     Nothing written.
- **Client:** none (the refusal renders through the error panel; the client already restores
  the local order when the request fails, WC-2026-11-07).
- **Reason:** the server must judge the list the caller could send; reordering what one may
  see never moves what one may not.
- **Gate reconciliation:** TS-only. No parity gate replays `save_order`; no fixture change.

**Addendum 2026-12-23 (RDA-167/178):** the slot a new or moved child takes, and the slot `save_order` reads on a
branch ordered before v7, are `WC-2026-12-23-sibling-order-slots`.
