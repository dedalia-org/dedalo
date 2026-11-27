---
title: A calculated portal (a mirror of other records) can be reordered but no longer edited by hand; a mirror of a mirror stays correct after a restore.
type: changed
audience: user
date: 2026-11-27
wc: WC-2026-09-30-record-write-obligation-ledger, WC-2026-10-01-delete-locator-write-door, WC-2026-08-02-observer-cascade-bounded-flag
---
A portal whose value is **calculated** from the records that point at this one (an *external* mirror) used to accept a hand edit — an added or removed item — that then vanished silently at the next recalculation. Now:

- **Adding, removing or replacing** an item of such a portal is refused with the message *"this field is calculated from other records"*, and nothing is saved. This covers the edit form, the API, the assistant and the portal's unlink action.
- **Reordering** its items still works: the recalculation keeps the order you set.
- **Importing** a file with a column for such a portal reports that column as not imported and imports the rest of the row.
- The portal **unlink** action also refuses a field that holds no links (`request.invalid_model`) instead of reading it as one.
- A mirror that reads another mirror is now corrected in the same operation when a restore in the same transaction changes what it reads; before, it could keep a record that no longer pointed at it until the mirrors were reconciled.

To change what a calculated portal lists, change the records that point at it. See [A mirror is not edited by hand](./core/system/observers.md#a-mirror-is-not-edited-by-hand).
