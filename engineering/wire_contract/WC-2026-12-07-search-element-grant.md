# WC-2026-12-07-search-element-grant — a search-panel field offered on the real section is admitted on its family grant

- **Date:** 2026-12-07.
- **Why:** the search panel of a thesaurus (or any `use_real_sections` caller) groups the
  readable virtual sections under their REAL section and offers a field when ANY readable
  member grants it, stamping the real tipo as `section_tipo`
  (WC-2026-11-13-use-real-sections-highest-grant). The client then builds that field in mode
  `search` on the real section (`section_id` a synthetic `search_<n>`). Gate A asked the strict
  record-component check on the real section, where a profile granting only a virtual's
  component holds 0: a non-admin dropped a field the panel offered and got `perm.denied`.
  Offer and gate disagreed; saved presets carry the same real-section path. The same held for
  the section-info (dd196) fields the list offers a non-root global admin.
- **Shape before:** the recordless search-mode build of a field granted only through a virtual
  section — or of a section-info field for a non-root global admin — answered `perm.denied`
  (Gate A), or the empty shell (the component get_data self-gate) for a caller past Gate A.
- **Shape after:** ONE rule, `src/core/security/search_element_grant.ts`:
  - `familyElementLevel(principal, members, tipo, isInfoElement)` = the highest
    `getPermissions` over `members`, floored at 1 for a section-info element seen by a global
    admin. The element list (`resolve/section_elements_context.ts familyElementGrant`) asks it
    over its requested readable members; the gate asks it over `searchGrantMembers` = the
    section itself plus every VIRTUAL section of it (`ontology/virtual_sections.ts`
    `getVirtualSectionsOf`, the reverse of `getSectionRealTipo`, ontology-cached) the principal
    can read (section grant >= 1) — a superset of the list's members, and the gate's info floor
    holds whenever the family is readable, so list grant <= gate grant.
  - `directReadSourceLevel` = the strict `sourceComponentLevel` first, raised to
    `searchElementGrant` ONLY for a RECORDLESS SEARCH FIELD BUILD: action `get_data` or
    `resolve_data` (the panel's field build; every other read action stays strict),
    `mode === 'search'`, a section_id that is absent or synthetic (classified,
    `classifyWireSectionId`), not a fixed dataframe slot. Gate A (`dd_core_api.ts
    gateReadSource`) and the component get_data self-gate (`section/read_facade.ts`) both call
    it, so they decide alike.
  - CONTENT: the family grant admits the BUILD, never the section's records nor any record its
    config DERIVES from that section. A build admitted on it only (strict level < 1,
    `familyAdmittedTargets`) resolves its config on the section it names: `'self'` is that
    section, `section_model` (the component_relation_model default and the explicit source) is
    ITS model twin, `field_value` reads ITS records — none of which the granting virtual
    exposes. So the read door serves an ALLOWLIST: the union of the field's search-mode target
    sections (`getElementTargetSectionTipos`) resolved on each GRANTING member (a family member
    holding level >= 1 on the field; for the global-admin section-info floor, each readable
    member). resolve_data keeps only the injected chips addressed within it before the
    expansion (`confineLocators`); get_data keeps only the option-datalist entries addressed
    within it (`confineDatalist`). An owner-derived target source added later fails closed.
    Consequence: a field whose real-section targets differ from every granting member's serves
    an empty datalist on the real section (the build never enumerated the members' targets) —
    the same field on the virtual serves its own.
  - THE PICK: choosing a value in that relation field saves on the field's synthetic id
    (`link_record` → `dd_core_api.save` → `resolveNonRecordSave`), which persists nothing and
    only resolves + echoes the chips. It is judged like the build it belongs to
    (`searchPickAdmission`): the strict `getPermissions` on (section, component) admits it
    unconfined; otherwise a pick in mode `search` on a synthetic id (the build's own
    `isRecordlessSearchSource`, action `resolve_data`) is admitted on `searchElementGrant` and
    every merged chip (the carried `entries` plus the picked delta) outside
    `familyAdmittedTargets` is dropped before the echo — exactly what resolve_data serves the
    same build. Anything else, or a family admission with no allowlist, stays `perm.denied`.
    Before: the field was built but every pick on the real section answered `perm.denied`.
  - The scope ledger: a component get_data with NO `section_id` (the empty shell) and a
    resolve_data with no injected chip (a fresh search field, or every chip withheld) declare
    themselves recordless. Both answered 500 `internal.invariant` for a non-admin before (a
    success that neither consulted the record-scope predicate nor declared itself recordless);
    they answer 200.
- **Unchanged:** every RECORD read (any numeric id, positive or not, an external remote id, a
  refused id) keeps the strict per-record check, in every mode; a non-search mode keeps it
  even recordless; a field no READABLE family member grants stays `perm.denied`; the
  section-info floor needs a global admin and a readable family. The search filter re-keys
  per row (`search/conform.ts`).
- **Wire:** a search-mode pick on that field answers 200 with the confined echo instead of
  `perm.denied`. That build now answers 200 with the component's search-mode context/data instead
  of `perm.denied`, minus every chip / datalist entry outside the granting members' targets; the two
  recordless shells answer 200 instead of 500. No code, key or envelope change.
- **Gates:** `search_element_grant_native` (zz scratch: real section + readable virtual +
  unreadable virtual, a `'self'` portal and select, a SECRET value on the real record and a
  value on the virtual's; a non-admin and a non-root global admin, each granted only on the
  virtual): the list offers the field on the real tipo; for both principals every offered
  component (dd196 fields included for the admin) is admitted at >= its list level for
  `get_data` and `resolve_data`; the recordless search build on the real section is admitted
  through `dispatchRqo` and is not the empty shell; edit/list/search reads with a record id
  stay `perm.denied`; a recordless edit/list build and a `get_value` search read stay denied;
  a field granted only by the unreadable virtual stays denied; `section_id` null / undefined /
  `''` answers 200; the admin's dd199 build is admitted, the scoped user's refused;
  resolve_data with a real-record chip and the `'self'` select datalist never carry the
  SECRET, while the same builds on the virtual carry its value (the expansion is live); a
  chipless resolve_data answers 200 on both sections. Owner-derived targets (tlds `zzsgm` +
  `zzsgv`: a component_relation_model on a real section whose readable virtual lives in another
  tld, so the two `section_model` twins differ): get_data on the real section serves an empty
  datalist and never the real twin's SECRET, resolve_data withholds a chip to the real twin,
  get_data on the virtual lists its own twin (control). Pick: a `save` on the real section's
  synthetic id echoes a pick addressed to the granting virtual (was `perm.denied`); a pick, or
  a carried chip, addressed to the real section is absent from the echo and the SECRET never
  served; the virtual build echoes its own pick (control); an edit/list pick on the real
  section stays `perm.denied`. `security_audit_2026_07_23_tripwire`
  AUTHZ-06 pins the facade's `directReadSourceLevel(…, 'read.get_data')` and that it asks
  `sourceComponentLevel` first. Mutants red (16): Gate A reverted, the get_data self-gate
  reverted, chips not confined, datalist not withheld, the real section's own derived targets
  allowed, the earlier deny-the-named-section-only rule (both twin legs), action allowlist dropped, info floor
  dropped, info floor without the admin check, either recordless declaration dropped, the
  gate family without virtuals, unreadable virtuals counted, mode check dropped; pick (2):
  family admission disabled, pick confinement dropped. (The pick's own mode check is doubled
  by `familyAdmittedTargets`' — dropping one alone stays green by design: fail closed.)
