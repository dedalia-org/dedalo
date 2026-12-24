# WC-2026-12-23-mcp-write-tools-agree — what is confirmed is what runs (RDA-401/462/485/486)

**Adopted:** 2026-12-23 · **Area:** the MCP write tools and the assistant's change plan

## Shape before (TS)

`dedalo_portal_unlink` resolved a field label before asking for any grant, so its errors listed the
fields of a section the caller cannot read. On a virtual section, search, count and find_or_create did not
know the labels `dedalo_describe_section` lists. A change plan whose arguments its tool refuses was shown
for confirmation and stopped halfway. `dedalo_set_field` `replace` overwrote the first value of a language
and kept the others.

## Shape after (TS)

- Every tool taking `field` answers a caller without the section read grant `perm.denied`, whatever the
  label matches. The change plan answers the same code (it was `perm.out_of_scope`), with `op_id`.
- One field table per section for every tool: the fields its edit form shows (`editScopeComponents`). A
  virtual section lists its real section's fields minus its excluded ones, also when it declares a component
  of its own; that component, on no form, is not listed. Models an agent may not use (password, security, info,
  inverse) no longer resolve by label in a search filter; their tipo still does.
- `propose_change_plan` / `agent_apply` judge each op's `args` by its tool's own input schema: a wrong
  type, or a key the tool does not declare, is `request.invalid` naming the op, before anyone confirms. A
  numeric string as `section_id` is refused there, as the tool refuses it. The labels in `match` and `set`
  are stamped to tipos, as `field` was. Every refusal of an op carries `op_id`.
- `replace` on a literal field replaces every value of the requested language in one save (one Time
  Machine row). Other languages are untouched.

## Gates

`mcp_fields_write` RDA-401/486, `mcp_write_scope_children_native` RDA-462, `agent_change_plan` RDA-485,
`change_plan_write_door_native`.

**Fixture interaction (DEC-14b):** none.

## Addendum 2026-12-24 — a found record is not a created one; a saved item is judged (RDA-1452, RDA-1697)

**Before.** The `agent_apply` report listed a record `dedalo_find_or_create` only FOUND under `created`.
A plan's `dedalo_save_component` was judged for an off-target `insert` only: an off-target `update`, a bare
value (`'a name'`), or a `remove` without `item_id` was confirmed, then refused at apply after earlier ops
had been committed.

**After.** The report gains `found` (`{op_id: section_id}`, always present): the records that were already
there; `created` holds only new ones. A `{ref}` works with both. The plan validator judges the item an
`insert` or `update` sends by the save door's shape rule (`request.invalid_data`), a link's section
(`relation.insert_refused`) and a `remove`'s item (`record.remove_without_id`; on a children field, the
record its value names, `request.invalid_data`), with `op_id`, before anyone
confirms. Gate: `agent_change_plan` RDA-1452 / RDA-833.

## Addendum 2026-12-24 — a write stores what its field reads (RDA-1696, 1715, 1774, 1679)

**Before.** `dedalo_set_field` stored a JSON document AS the item (the field read empty) and a list as
`{"0": …}`. `dedalo_portal_link` wrote a link into a literal field or into a computed one (an index, an
external field), where nothing reads it. A plan with such an op, or with an upload to a field that is no
media component of the section, was confirmed and stopped halfway.

**After.** The value of a JSON field is its whole document, stored under `value`; an object that already is
such an item (`value`, with at most `id` and `lang`) is taken as it is. A list on any other field, a link in
a field that stores none, and any value sent to a computed field are `request.invalid`, from
`dedalo_save_component` too (its `remove` and `clear` still empty one). A children field still takes links. `propose_change_plan` / `agent_apply` refuse the same ops before anyone confirms, and an upload
as the tool does: `request.invalid_model`, or `request.invalid_tipo` for another section's field, with
`op_id`. Gates: `mcp_fields_write` RDA-1774/1696/1715, `agent_change_plan` RDA-833.
