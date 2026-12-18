# WC-2026-10-01-change-plan-write-door — the assistant's change-plan validator asks the write door

- **Date:** 2026-10-01 (closure Step 3, integrator request 7).
- **Decision:** closure Step 3 (WRITE-DOOR, WC-2026-09-30-write-door). Code:
  `src/ai/agent/change_plan.ts` (`validateChangePlan` → `authorizeOp`).
- **Doors:** `dd_mcp_api` `agent_chat` / `agent_chat_stream` (a write-mode proposal is
  validated before the human sees it) and `agent_apply` (the plan is re-validated before
  it runs).
- **Shape before:** the validator kept a private, weaker copy of the door: a `section_id`
  that was not a number skipped the scope check; a fractional id was floored; an op
  without `field` (`dedalo_save_component`'s `tipo`, delete, duplicate, create,
  find_or_create's match fields) was judged on the raw section level only — no component
  pair, no consultation cap; scope was asked as a read. Such a plan was shown to the human
  as valid and then failed at apply (or, where a tool's own gate was weaker, ran).
- **Shape after:** every op is authorized by THE WRITE DOOR its tool asks at apply, at
  write level 2 — a component op through `authorizeRecordAccess` (grammar, section floor
  1, the dd128-aware pair, the write scope with the non-positive-id refusal ahead of the
  admin bypass), a whole-record op through `authorizeSectionRecord`, a create (and every
  find_or_create match/set field) through `authorizeSectionTarget` (consultation-capped);
  an op on a record the plan itself creates (`{ref}`) is asked its section / pair now and
  the full door at apply. Refusals carry the door's codes (`perm.denied`,
  `perm.out_of_scope`, `request.invalid`) with the op as the `op_id` extension key. A
  write tool with no target rule is refused (`request.invalid`), never validated.
- **Reason:** the human confirms what will run; a preview weaker than the door confirms
  plans the door refuses, and a plan validator is a door.
- **Gate reconciliation:** no parity fixture covers the change-plan protocol; no
  re-harvest. Gate: `test/unit/change_plan_write_door_native.test.ts` (5 of its legs red at
  d724c8851d; each refusal has a served CONTROL twin).

## Addendum 2026-12-11 — `{ref}` is only the id of the record its step creates (RCY-237)

- **Shape before:** a `{ref: "<op id>"}` was accepted anywhere in a target and resolved at
  apply, so it could stand for a record of ANOTHER section (the door asked the referenced
  create's section, the write hit the other) or for a value that is no record id.
- **Shape after** (`change_plan.ts assertRefsAddressTheirRecord`): a `{ref}` is accepted only
  as `section_id` beside a `section_tipo` equal to the section the referenced create-op makes.
  Any other use refuses the WHOLE plan before anything is written (`request.invalid`, the op
  as `op_id`), on `agent_chat` / `agent_chat_stream` (preview) and `agent_apply`.
- **Gate:** `test/unit/agent_change_plan.test.ts` (a ref beside another section, a ref as a
  link target in another section, a bare ref, a ref under another key → refused; the
  same-section ref → the plan validates).
- **Fixture interaction (DEC-14b):** none.

## Addendum 2026-12-18 — a `{ref}` inside an array is judged too (RCZ-222)

- **Shape before:** the rule above was asked of object properties only. A ref that was an
  ELEMENT of an array (`value: [{ref}]`, `section_id: [{ref}]`) passed the preview and
  reached apply as a bare id.
- **Shape after:** a `{ref}` met anywhere but as the `section_id` property beside its own
  `section_tipo` refuses the whole plan (`request.invalid`, the op as `op_id`), array
  elements and nested lists included.
- **Gate:** `test/unit/agent_change_plan.test.ts` (four array / bare spellings refused, the
  same-section control accepted).
- **Fixture interaction (DEC-14b):** none.
