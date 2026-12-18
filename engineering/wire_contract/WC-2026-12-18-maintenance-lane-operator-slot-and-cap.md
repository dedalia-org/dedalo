# WC-2026-12-18-maintenance-lane-operator-slot-and-cap — root's operations have a reserved maintenance slot; a user may hold at most 2 maintenance jobs

- **Date:** 2026-12-18 (Phase C re-audit, Z8: RCZ-142, owner ruling 2026-12-18 — both remedies).
- **Code:** `src/core/media/jobs.ts` (`RESERVED_OPERATOR_SLOTS`, `JobSubmitMeta.operatorSlot`,
  the operator wait queue in `acquire`/`release`, `liveJobCount`, `JobLaneDepth.reserved`),
  `src/core/tools/background.ts` (`admitMaintenanceLane`, called by `scheduleBackground`),
  the operator doors (`update_code.ts` update + restore, `update_data_version.ts`,
  `update_ontology.ts`, `build_database_version.ts`, `backup.ts`),
  `src/config/catalog/ops.ts` (`DEDALO_JOB_LANE_MAINTENANCE_PER_USER`, default 2),
  `src/core/errors/registry.ts` (`tool.too_many_maintenance_jobs`).

CLASS: a shared FIFO lane where the superuser's operations queued behind any user's tool work. The
maintenance lane's 2 slots were shared by every tool background job and root's doors. A cataloguer
could queue twenty imports, and root's code update waited behind all of them for hours.

## Shape before → after

| Site | Before | After |
|---|---|---|
| root's update_code / restore_code / update_data_version / update_ontology / backup / release build job | FIFO on the shared 2 slots | Takes a reserved third slot that no other job can take, and waits ahead of every other waiter. This applies only when the door declares `operatorSlot` AND the owner is the superuser. A non-superuser's job from the same door shares the lane like any other. |
| a non-superuser's tool background request on the maintenance lane (CSV / MARC21 / Zotero import, propagate_component_data, update_cache, acquisition previews, …) | queued without limit | At most `DEDALO_JOB_LANE_MAINTENANCE_PER_USER` (default 2) live (queued + running) maintenance jobs per user. Past that the request is refused with `tool.too_many_maintenance_jobs` (`limit` category, 429, `public`, retryable, `details: {limit}`, label `error_tool_too_many_maintenance_jobs` in master + 17 catalogs), as an error envelope. Nothing is queued and the handler never runs. The superuser is not capped. |
| `/api/v1/counters` → `media_jobs.lanes.maintenance` | `{active, queued, max}` | `{active, queued, max, reserved: 1}`. `active` can read up to `max + reserved`, and `queued` counts both waiter queues. Every other lane is unchanged and has no `reserved` key. |

The count is per process: the job manager's registry. Engine jobs a user's saves trigger on the
lane (deferred recompute, declared-order sweep) count toward their total but are not refused
themselves. Only a tool request is refused at the cap.

## Client

No client change: a background request's refusal already reaches the tool's progress panel as an
`ApiError` with its label. The counters page renders `lanes[class]` generically.

## Gates

`test/unit/maintenance_lane_cap_tripwire.test.ts` (hermetic, DB-free):
- the reserve, driven on private managers: an 18-job backlog with the update starting at once; the
  reserve never given to a tool waiter; operator waiters served first; declaration and identity
  both required; no reserve on other lanes;
- the cap: refused before the job exists, whatever the action's own `admit` says; another user and
  the superuser not refused; a place given back when a job ends;
- every maintenance-lane action of every loaded tool module driven at the cap (floor 8);
- no tool submits to the job manager directly;
- `operatorSlot` declared only by the closed list of operator doors.

## Fixture interaction

None: no frozen fixture carries a maintenance-lane counters row or a capped tool request.

## Addendum 2026-12-18 — review fold: not retryable; the reserve leaves the tools their budget

The review-diff pass over this change (2026-12-18) found three things, now changed:

- **`tool.too_many_maintenance_jobs` is NOT retryable** (the table above said retryable). A
  background `tool_request` is mutating and ledgered, so the refusal leaves an `ambiguous`
  idempotency reservation. The browser transport resent a retryable refusal under the same key,
  and the resend was answered `idempotency.outcome_unknown` (409). The acquisition tools'
  `preview_url` (default retries) showed "may already have been applied" instead of the cap. With
  `retryable: false` the first answer is the last. The **Client** paragraph above is true again:
  the refusal reaches the tool's progress panel as an `ApiError` with its label. The user retries
  by hand once a job ends; that is a new request with a new key.
- **A running operator job no longer takes a tool's budget slot.** The tools' limit was the plain
  budget, counted against `active`, which includes the operator job. While root's update ran, a
  freed tool slot was not refilled, and tools ran on one slot instead of two. Now a job that is not
  an operator's may start while `active < budget + min(reserve, running operator jobs)`: an
  operator job fills the reserve first. `/api/v1/counters` is unchanged in shape.
- **The `operatorSlot` census counts every occurrence of the identifier**: property, shorthand,
  assignment. `src/core/media/jobs.ts` is pinned at its own two occurrences instead of excluded.
  A queued operator job that is stopped is now gated too: it leaves the operator queue, no dead
  grant takes a slot, and every slot comes back.

Gate legs added to `maintenance_lane_cap_tripwire`: the refusal's wire body is not retryable; a
queued operator job stopped; the operators end and the tools keep their budget; the census in
every spelling (planted controls).
