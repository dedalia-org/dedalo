# WC-2026-12-07-hierarchy-import-root-section-id-1 — an imported hierarchy with an ambiguous root links section_id 1 and warns

- **Date:** 2026-12-07 (TODO-100: importing `es` from Maintenance → Install hierarchies failed with
  `es: hierarchy45: root ambiguous — es1 holds several records without a parent …`).
- **Decision:** owner ruling 2026-12-07 — "set the section_id 1, if it exists, and inform that the
  hierarchy has multiple empty parents, that this is ambiguous but the section_id 1 was set";
  scope: the hierarchy IMPORT only. Narrows WC-2026-11-22-hierarchy-root-link-rule (its "Known
  consequence") for that one caller. DEC-12 gated.
- Code: `src/core/ontology/hierarchy_state.ts` — `EnsureOptions.ambiguousRootFallback`,
  `isParentlessRecord`, `ensureRootTerm`, `EnsureResult.warnings`;
  `src/core/install/hierarchy_activate.ts` (`activateHierarchy` passes `'section_id_1'`; core
  hierarchies do not); `src/core/install/hierarchy_import.ts` (`HierarchyImportResponse.warnings`,
  `InstallHierarchiesResult.warnings`); `src/core/area_maintenance/widgets/add_hierarchy.ts`;
  `src/core/install/steps.ts` (`install_hierarchies.warnings`);
  `client/dedalo/core/area_maintenance/widgets/add_hierarchy/js/render_hierarchies_import.js`.

## Shape before (TS)

A root key (`hierarchy45`, `hierarchy59`) with no valid locator over a section holding SEVERAL
records without a parent wrote nothing and returned the error `root ambiguous`. The import
reported the tld as failed (`activation failed: …`), the widget threw
`maintenance.action_failed`, the installer refused the step. The three shipped dumps with that
shape — `es1` (3 parentless), `cu1` (2), `fr1` (4037) — could not be installed.

## Shape after (TS)

- **Import only** (`activateHierarchy` ← `installHierarchies`: the add_hierarchy widget install
  AND reset, and the terminal installer's `install_hierarchies` step): when the pick is
  `ambiguous` with SEVERAL parentless records AND record **1** of the target section exists and
  has no parent itself, that record is linked (`<tld>1/1` for `hierarchy45`, `<tld>2/1` for
  `hierarchy59`; canonical dd48 locator) and the activation SUCCEEDS with a warning:
  - `applied`: `hierarchy45: linked es1/1 as the root (import fallback)`;
  - `warnings` (new `EnsureResult` / `ActivateHierarchyResult` field):
    `hierarchy45: es1 holds several records without a parent — the root is ambiguous; es1/1 was
    linked as the root (imported thesauri keep their root term at section_id 1). Review the
    hierarchy.`
  - `HierarchyImportResponse.warnings?` (the tld's own sentences, absent when none) and
    `InstallHierarchiesResult.warnings` (`<tld>: <sentence>`, `[]` when none);
  - widget envelope: `ok:true`, `data:true`, new extension key `warnings: string[]` (absent when
    none); the client shows the status with the `warning` class and one line per warning;
  - installer: each printed as a `⚠` line of the step; the step is accepted.
- Record 1 absent, record 1 with a parent, or NO parentless record at all → unchanged: `root
  ambiguous`, nothing written. Repair (`tool_hierarchy` Activate / repair), drift-apply and the
  core-hierarchy activation never pass the option: the root link rule of WC-2026-11-22 stands
  there. Once linked, the locator is a valid stored root: a re-run keeps it, with no warning.

## Reason

Shipped thesauri are toponymies that carry the country (and the model root) at section_id 1 —
measured over all 150 vendored dumps: record 1 exists and has no parent in every one; only
es1/cu1/fr1 hold other parentless records. Refusing the import left a shipped thesaurus
uninstallable; linking 1 and naming the ambiguity leaves the operator the review.

## Gate reconciliation

No parity gate covers ensure / the import (retired into native gates). Gates:
`test/unit/hierarchy_state_native.test.ts` §6b (linked + warning + idempotent; without the
option; record 1 with a parent; record 1 absent; cycle; model root),
`test/unit/install_hierarchy_activate_native.test.ts` (an ambiguous scratch import through
`installHierarchies` succeeds with the warning; an unambiguous one has none),
`test/unit/hierarchy_import_warnings_wire.test.ts` (widget extension key, installer hook).
No fixture change.
