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

## Addendum 2026-12-23 — two link fields declared one (owner decision: qdp506 + qdp507 → tch507)

- `move_tld`: an entry's `perform` may say `merge_links`. Two values at one address are then no collision, when
  EVERY entry that ends there declares it and both values are lists of links; without it, or for a literal, a
  parent link (dd47) or two sections, `move_tld_collision` as before. The target's own list has no entry and
  needs no declaration.
- Law (`merge_links.ts`): the target's own list, then the entries' in file order; a link already there is not
  added; an arriving item id in use gets a new one past every id and both counters, with its frames (`id_key`)
  and `meta`; `relation_search` is the union. Whole-record snapshots alike.
- Per-field history rows keep their value; each loses the OTHER field's frames, which a shared slot had recorded
  in it: after the rename nothing told them apart and a restore would have paired them with the wrong items. The
  other field's own rows record them.
- New report op `merge_links`: one per table and target, dry run included.
- New refusal `move_tld_perform` (`update.refused`): a `perform` that is no list, or a word other than
  `replace_tipo`, `update_dataframe`, `merge_links`, or `merge_links` on a section entry. The word used to be ignored.

## Addendum 2026-12-23 — a shared slot is split, and the top record's address moves (RDA-598, RDA-610)

- `move_to_portal`: a mapped dataframe slot used to move whole, with the frames of a main the entry does not
  move, which the target record does not hold. Now only the frames of the mains that move (and frames that name
  no main) go; the rest stay under the source key with the slot's item counter. A slot none of whose mains move
  is not moved. The slot's own (legacy) history rows hold every main's frames, so they stay with a split slot and with one that is not moved (RDA-925);
  the moved field's history carries its frames as before.
- `move_locator`: a stored indexation locator names a third address, `section_top_tipo` / `section_top_id`. It
  used to stay on the vacated section; it is rebased like the other two pairs, live and in Time Machine.
  The pairs are declared once (`concepts/section_id.ts` `LOCATOR_ADDRESS_PAIRS`).
