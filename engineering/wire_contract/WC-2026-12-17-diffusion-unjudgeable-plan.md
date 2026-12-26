# WC-2026-12-17-diffusion-unjudgeable-plan — a plan that does not compile judges nothing: the settle keeps the row pending, the public_tier reconcile reports the target `unjudgeable`

- **Date:** 2026-12-17 (Phase C re-audit, Z6: RCZ-178 — the RCY-093 class reopened by a failed
  plan read).
- **Decision:** none new. RCY-093 made the element's compiled table-level override (`is_publishable`
  on the table / owl:Class node) decide BEFORE the per-record flag; an unreadable override is now
  read as an unreadable verdict, as a failed matrix read already was.
- **Shape before → after:**
  - dd1758 settle (`settlePendingRow` → `probeOverride`): an element whose plan throws
    (PlanCompileError, a transient DB error during compile) → the per-record flag alone decided,
    and a flag-No record the plan publishes read as `gone`: its rows, markers and files were
    deleted. → `unknown`: nothing removed, an ATTEMPT stamped, the row stays pending for the retry.
  - `public_tier` reconcile (`dd_diffusion_api` reconcile → `detail`): the same flag fallback listed
    every flag-No record of such a section as a ghost, and `apply` removed it. → the detail gains
    `unjudgeable: string[]` — `<store> <target> <section>: element <tipo> does not compile` — and
    that target's ghosts and missing side are not compared. The apply's under-fence re-check of a
    ghost whose element does not compile throws `diffusion.plan_compile_failed`, so the group is
    reported in `apply.failed` and nothing is removed.
  - Unchanged: another element's compiled `true` for the same store target still publishes the
    record there (not a ghost); an element that compiles and declares nothing lets the flag decide.
- **Reason:** any compile error anywhere in an element (an unknown process type in another
  section's field, an RCX-056 collision) unpublished the records a working table override kept
  public.
- **Amended 2026-12-23 (RDA-402):** an unreadable plan hides the verdict of an EXISTING record only.
  A record that does not exist owes its unpublish under any plan, so the settle, the scan and the
  apply still withdraw it: WC-2026-12-23-diffusion-withdrawal-doors.
- **Gate reconciliation:** `test/unit/diffusion_unpublish_identity_native.test.ts` RCZ-178 legs
  (lookup, settle, scan + apply re-check). No parity fixture covers the reconcile detail or the
  settle; no re-harvest.
