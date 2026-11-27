# WC-2026-11-27-tm-history-author-visible — whoever may read a history sees who made each change

- **Date:** 2026-11-27 (owner ruling TODO-081 — rulings sheet 2026-11-27: "show the author to
  anyone who can read the history").
- **Decision:** owner ruling. DEC-12 gate: `test/unit/tm_history_author_native.test.ts`;
  re-pinned: `test/unit/tm_inspector_access_native.test.ts` (inspector record block).
- **Amends:** the W4 2026-11-03 convergence comment in `tm_inspector_access_native` (dd132
  withheld from a profile holding 0 on Users), which had no entry because it matched PHP.

## Shape before (PHP, and TS until 2026-11-26)

The Time Machine **Who** column `dd578` (component_portal → `dd128`, ontology relations
`dd128` + `dd132`) declares no `source.request_config`, so its config is built implicitly
(PHP `build_request_config_v5`). STEP 5 `filter_authorized_related`
(`trait.request_config_v5.php:123-127` → `:574-586`; TS
`relations/request_config/implicit.ts filterAuthorizedRelated`) keeps only the children the
reader holds ≥ 1 on against the TARGET section: `getPermissions(principal, 'dd128', 'dd132')`.
A non-admin profile holding 0 on Users lost `dd132` at build time: `show.ddo_map` empty, no
`dd132` context, no username datum — the client rendered date + value only. The superuser got
the username.

## Shape after (TS)

Inside a Time Machine read scope, the `dd578` children the ontology DECLARES (`dd132` in 7.0)
are admitted at level **1** to any reader of that history: the `dd132` context
(`parent: 'dd578'`, `permissions: 1`) and one username datum per row, exactly the shape the
superuser already received. ONE rule in one place —
`section/list_definitions/time_machine_list.ts timeMachineAuthorGrant` — injected as the
level read (`FrontierScope.componentGrant`) of the same child-set predicate
(`frontierAllowedComponents`) by `filterAuthorizedRelated` for owner `dd578` ONLY (the
implicit builder passes its owner tipo; no other caller passes one).

The bound — the rule answers 1 only when ALL hold, else the plain profile level (it never
narrows):

1. owner `dd578`, target `dd128` (`config.usersSectionTipo`);
2. the child is one `dd578`'s ontology `relations` name (a forged child never rides it);
3. a Time Machine read scope is open and names a caller section other than `dd15` (the bare
   browse and a `dd15`-self scope stay as before — admin-only upstream anyway);
4. the reader may read that section's history: `canAccessTimeMachineList` (§7.4 grant on the
   section's `time_machine_list`, or global admin) — the same grant Gate A already required to
   serve the rows at all.

Surfaces (every TM read whose scope Gate A admitted): inspector `inspector_component` and
`inspector_record` blocks, the tool's component / record / snapshot (deleted-record) lists.

Unchanged: any other `dd128` component; a `dd128` portal of the CALLER section replayed in
the same history (its owner is not `dd578` → profile filter, its pointed user stays unnamed);
every non-TM read; the diffusion export frontier (it never passes an owner); a reader without
the §7.4 grant (still `perm.denied`, read and count).

Exposure, stated: the author locator is a stored label with no record scope, so root (`-1`)
and authors outside the reader's projects are named — as the Activity "who" chip and PHP's
stored labels already are (root_user_hidden layer 1 governs LISTS of Users, not labels).

Out of scope (not covered by the ruling, left unchanged): the Activity section `dd542` Who
column and the inspector record-info created/modified-by — open owner question.

## Reason

Owner ruling: a history without its authors is not a history. The reader already holds the
grant that serves every row; withholding the one column that says who changed what defeated
the inspector block for every non-admin cataloguer.

## Gate reconciliation

- `test/unit/tm_history_author_native.test.ts` (situation `zztha`, personas R = §7.4 grant +
  0 on Users, N = no grant, author A outside R's projects, root): C1–C4 the author served at
  level 1 on every surface (red before); C5 N refused; C6 the replayed caller portal keeps its
  filter; C7 a forged `dd578` child (`dd133`/`dd134`) not served; C8 a live read unchanged;
  C9 the predicate's arms (outside scope / bare browse / dd15 / ungranted section / no owner /
  another owner / another target → profile answer); C10 level ≤ 1.
- `test/unit/tm_inspector_access_native.test.ts`: the record-block leg flipped from
  `not.toContain('"tipo":"dd132"')` to `toContain` + root's username.
- Parity: the frozen TM fixtures (`tm_read`, `tm_component_history`, `tm_bare_list`) are an
  ADMIN harvest and their differentials are retired to native twins
  (`engineering/ORACLE_HARVEST.md`); the admin shape is unchanged. **Re-harvest: none; fixture
  edit: none.**
