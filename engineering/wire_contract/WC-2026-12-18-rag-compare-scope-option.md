# WC-2026-12-18-rag-compare-scope-option — `similar_to` / `similar_objects`: the neighbour scope is `compare_scope`

- **Date:** 2026-12-18 (RC Phase C, RCZ-162).

## Shape before

Both actions take the seed as `{section_tipo, section_id}` and read the neighbour scope from
the SAME `section_tipo` option. It is always present, so the scope was always the seed's own
section: the section's configured `properties.rag.context.compare_scope` was never read by
either action, while `characterize_object` and tool_identify did read it.

## Shape after

- New optional option `compare_scope`: string or string[], the sections searched.
- Absent: the seed section's configured compare scope; the seed's own section when it
  configures none.
- Absent or `null` is "not named". Anything else that is not a well-formed tipo, or a non-empty
  list of them: refused `request.invalid_options`,
  never replaced by another scope.
- `section_tipo` is only the seed's address. The response shape is unchanged.

## Reason

One option cannot carry two meanings; a configured scope that nothing reads is a setting that
lies. The scope decides where to look, never what may be seen: every hit still passes the
retrieval ACL.

## Fixture interaction (DEC-14b)

None: no parity fixture covers dd_rag_api. Gate: `test/unit/rag_compare_scope_native.test.ts`.
