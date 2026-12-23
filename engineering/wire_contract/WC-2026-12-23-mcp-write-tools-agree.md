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
