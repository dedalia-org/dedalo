# WC-2026-12-23-mcp-whole-question-answered — nothing of a call is dropped (RDA-671/780/833/846/847)

**Adopted:** 2026-12-23 · **Area:** the MCP tools and the assistant's change plan

## Shape before (TS)

A tool dropped every argument its schema did not declare: `{and, or}` in one node searched by `and` alone,
`operator` for `op` became `contains`, an unknown `raw_sqo` key vanished. A label that matched a field the
caller may not read was refused as ambiguous by search, naming that field. A plan with a link its tool
refuses was confirmed, then stopped halfway. `dedalo_portal_unlink` removed the first of several links to
one record, and never found a child.

## Shape after (TS)

- An undeclared argument, at any depth, is `request.invalid` naming it, on every tool and transport; the
  published input schemas say `additionalProperties: false`. A filter node is one of `and`, `or`, or a rule.
- `raw_sqo` takes `filter`, `order`, `limit`, `offset`, `full_count` (count: `filter`), and `section_tipo`
  only when it is the searched section. Any other key is refused, a server-only one included.
- Search, count and find_or_create judge a label among the fields the caller may read, as the write tools
  do: one label is one field, and no refusal names a withheld one.
- A plan's values are judged before confirmation by the write tool's own rules: a link's allowed section and
  reachable record (`relation.insert_refused`, `perm.out_of_scope`), a date or number its field takes. A
  `{ref}` target is judged by its section.
- `dedalo_portal_unlink`: `target.item_id` (optional) names one link; without it, several links to the target
  are `request.invalid` with `candidates[]` (`item_id`, `type`, `tag_id`, `id_key`, `lang`). The answer gains
  `remaining`. It unlinks a child of a children field. A field whose links are computed (an index, an
  external field) is `request.invalid`. A fractional id is refused. `idempotentHint` is `false`.

## Gates

`mcp_discovery` RDA-671/780, `agent_change_plan` RDA-833, `mcp_write_scope_children_native` RDA-846,
`mcp_fields_write` RDA-847.

**Fixture interaction (DEC-14b):** none.
