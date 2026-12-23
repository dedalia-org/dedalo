# WC-2026-12-23-address-moves-carry-everything — the three address movers cover one list of carriers, and refuse what would lose a value

- **Date:** 2026-12-23 (RC deep audit RDA-020 / 036 / 069 / 070 / 083 / 084).
- **Relation:** AMENDS WC-025 (`changes_in_tipos`, `changes_in_locators`, `portalize_data`) and D2 of
  WC-2026-08-09-changes-in-locators-integrity (the Time Machine tail: `tipo` moves too).
- **Surface:** the stored record, and the transform report (`counts`, `sample`, `errors`) of the
  `move_tld`, `move_locator` and `move_to_portal` maintenance actions. No read path changes shape.

## What was wrong

Each mover knew its own subset of the places an address lives. None moved the media files; the
whole-record snapshots of a moved section kept their old `tipo`, so its deleted records could no longer
be listed or recovered; the addresses inside text marks, the profile grants (dd774) and the per-user
record lists (dd478) were left or moved wrong; and `move_tld` let the second of two values overwrite the
first when both ended at one key.

## Shape after

`src/core/update/transform/address_carriers.ts` is the ONE list. Each mover answers every carrier (a
step, the step that also carries it, or why it does not move): a new carrier does not compile until all
three have. New report ops:

| op | when |
|---|---|
| `rename_media_file` | one per file, `target` the old path, `detail` `→<new path>` |
| `rewrite_media_names` | one per table whose stored file names changed |
| `grant_not_carried` | a grant left at the vacated address: the profile already grants the new one |
| `refuse_collision` | `move_tld`: a record that would hold two values at one address (then the file is refused) |

New refusals (`update.refused`, HTTP 409 as every other), dry run included unless said:
`move_tld_collision`, `media_move_pending`, `media_move_busy` (execute only), `media_tree_absent`,
`media_tree_unreadable`, `media_move_no_component`, `media_move_collision`. `move_tld` also takes
`move_locator_incomplete` (a row of a renamed section left behind).

The renames are planned before anything is written, recorded as Pending tasks (dd1604, kind
`media_address_move`) in the file's transaction, and run after its COMMIT; the next boot runs what is
left. A rename that fails is a line of `errors` and stays recorded.

## Not carried, by design

The publication databases and `.publication` markers (they say what was published; see the addendum), the images embedded in
a rich text (`rich_text_images` reconcile), the diffusion and error-report ledgers.

## Gates

`transform_engine.test.ts` ("address carriers"), `transform_tipos_obligations_native.test.ts`,
`transform_locators_native.test.ts`, `portalize_plan_native.test.ts`.

## Addendum 2026-12-23 — the old public copies, and `move_to_portal`'s refusals (RDA-311/332/333/362/374/375)

- `move_tld` / `move_locator`: every moved record with a publication target owes one dd1758 `unpublish_pending`
  row per element at its OLD address, written in the file's transaction and settled after its COMMIT, as the
  delete door does. New report op `unpublish_old_address`, one per section and dry run included. The reference
  walk leaves those rows alone. A section the diffusion map no longer names owes nothing.
- `move_to_portal`: the portal link it writes carries an item `id` (without one the curator could not unlink it);
  a record whose mapped components hold no value (an item counter is no value) mints no target; an entry
  with a malformed component mapping is an `errors` line and is not run; a record whose moved values have
  frames in an unmapped slot is an `errors` line and is left as it was.
- Media: a system folder is not media; a linked folder is walked, and a file behind a link that leaves its type
  folder refuses the file by name.
- Definition files: `move_lang` also reads `tipo` / `perform: ["lang_to_nolan"]`, `move_to_table` also reads
  `section_tipo` (the names the files shipped since v6 use). The engine's own name wins when an item has both.
