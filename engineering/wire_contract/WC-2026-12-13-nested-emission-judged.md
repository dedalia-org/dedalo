# WC-2026-12-13-nested-emission-judged — a nested child cell is judged at the section its value is read from

- **Date:** 2026-12-13 (RC delta re-audit lane C1: RCY-005, RCY-007, RCY-009; REMEDIATION §0.3
  "judge where you emit"). Extends WC-2026-12-05-column-gate-row-section.
- **Decision:** none new — owner decision (d) (exact PHP raise of server-derived children) is kept.
- **Why:** a nested element was admitted by a judgement made at a section other than the one its
  data is read from: a self-referencing portal declared at a foreign section had its children
  judged there (`'self'` targets resolved at the DECLARED section — RCY-007); a `resolve_data`
  chip at a section outside the portal's targets emitted the client child judged at those targets
  (RCY-009); a client `show.get_ddo_map` directive skipped stage 1 and its column extras
  overwrote the resolved `tipo` / `section_tipo` / `parent` (RCY-005).
- **Shape before:** a nested child of a CLIENT map was emitted at every locator its declared
  `section_tipo` matched (undeclared = every locator), having been judged at the parent's targets
  computed at the parent's declared section, or not at all (directive).
- **Shape after (TS):**
  - THE EMITTER JUDGES (`src/core/relations/nested_admission.ts` `admitNestedChild`, called by
    `relation_core.ts` for every portal child, frame and frame child): under an ONTOLOGY map
    nothing changes (decision (d)); under a CLIENT map a child is emitted at section T only when
    the server derives it there (`ElementNode.serverChildren`: own config + an ontology caller's
    injection, at the sections the server declares — an undeclared one at the element's own
    targets) or the principal's own grant on (T, child) is ≥ 1. Otherwise no value and no context.
  - The build-time judgement computes a parent's targets at the sections the parent is READ from
    (a direct column: the row sections; a nested one: its parent's targets) in both
    `from_rqo.ts admittedSectionsOf` and `read.ts parentConfiguredTargets`.
  - A client `get_ddo_map` directive is client input: its column extras are the presentation keys
    only (`DDO_PRESENTATION_KEYS`), and no directive — client or ontology — overwrites the
    resolved `tipo` / `section_tipo` / `parent`; a directive read is a CLIENT map
    (`rootMapOrigin`).
  - INVARIANT (dev/test only, `scopeGuardArmed`): `emitDdoData` refuses with `internal.invariant`
    a client-map nested value at a section the door never judged in that emission.
- **Compatibility:** the vendored client builds maps from server context (children at their
  parent's targets, server-derived or granted) and sends `get_ddo_map` with `path` only
  (`search_user_presets.js`) — unchanged output. Only a crafted map loses what it could not read.
- **Gate reconciliation:** no parity fixture carries a crafted map or a directive extra; no
  re-harvest. Gate: `test/unit/nested_emission_judged_native.test.ts` (matrix + invariant probe,
  mutants in its header).

## Addendum 2026-12-13 — the frame door at the ONE frame emitter; the invariant proves admission (review fold)

- **Select-family frames** (`models/select_family.ts emitStoredItemFrames`) called the frame emitter
  without the door: a client slot left undeclared under a select is judged by stage 1 at the select's
  TARGETS, so a principal holding the slot there (a wrong-section grant) read the host record's frame.
  The door now sits IN `relation_core.ts emitDataframeItem` (`frameAdmitted`): every frame (portal,
  select family, literal main) is judged at the MAIN record's section. Gate:
  `nested_emission_judged_native` "a select-family frame is judged at the MAIN record section"
  (RESTRICTED holds `[R, HDF]` only → no frame; FULL holds `[H, HDF]` → served). Mutant (door off) red.
- **The invariant** recorded every (section, tipo) the door was ASKED about, before the verdict:
  a door that asked, ignored a refusal and emitted stayed green, and an admission under one parent
  covered another. It now holds ADMITTED verdicts keyed (parent node, child, section). Legs "asked,
  refused, emitted anyway" and "an admission under ONE parent does not cover another"; mutants
  (record before the verdict / drop the parent from the key) red.
- OPEN (availability, not a leak): stage 1 still judges an undeclared slot at the select's targets,
  so a principal holding the slot only at the host is refused the frame before this door runs.

**Addendum 2026-12-14 (verify of 8b912a807e: a fixed frame under its main).** The frame door asked
`ddoIsAuthorized` at the main's section for EVERY frame — but a FIXED dataframe slot (dd560, the IRI
label frame) holds no grant of its own by design (its level is its main's, never lower:
`permissions.ts getRecordComponentPermission`, owner decision 2026-11-10), so the IRI label frame
vanished from the section read for every non-superuser. The door is now `nested_admission.ts
admitFrameAtMain`: a fixed slot under an emitted main is admitted (verdict recorded for the
invariant as any other); every other frame is judged as before. Gate `subdatum_own_level_iri_native`
cases 2/3 (section read: frame 2 / frame 1); mutant (fixed-slot exemption off) red.
Review fold (same day, class vs instance): the exemption judged the slot, not this main and this bag.
It now holds only when the main's MODEL declares the slot (`modelDeclaresFixedSlot`, the write
door's `isValidFrameMain` rule; a client map naming dd560 under a select or an open literal was
admitted) AND the bag is the main record's own (a client-named sibling `section_tipo` read another
section's frame under a grant judged at the main's). Anything else is a client child judged as
before. Legs "the frame door: dd560 admitted only under a declaring main, at its own bag";
mutants (model check off / own-bag check off) red.

## Addendum 2026-12-17 — a sibling frame bag is record-scoped (RCZ-026)

The 2026-12-14 addendum closed the client-named sibling `section_tipo` on a frame for the dd560
fixed slot only. Every other frame declared at a sibling section Z still read `Z/<row id>` with no
record scope: the frame door judged the MAIN section, the column gate the component grant at Z.
Now:

- the frame door judges a non-fixed frame at the section its bag is READ from (the ddo's declared
  section; the main's when it declares none);
- `frameBagRecord` puts the sibling record through the ONE withholding boundary
  (`currentRecordWithholding`, memoised per emission) before reading it, and the emission is a
  checked emitter (`SCOPE_CHECKED_EMITTERS` += `relation_core.frameBagRecord`).
- **Wire:** a frame whose sibling record is outside the caller's scope emits EMPTY (`entries: []`,
  total 0) — the same item as a record with no frames, so existence is not disclosed. Internal
  reads and an unrestricted global admin are unchanged.
- **Gate:** `frame_sibling_scope_native` (project-scoped persona: out-of-project Z/1 → no entry;
  in-project Z/2 and root → served). Mutants: the scope check removed → red (the armed ledger
  also refuses `relation_core.frameBagRecord`).
