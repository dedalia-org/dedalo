# WC-2026-12-13-rule-grant-containment — a rule grant admits only the granting section's own elements

- **Date:** 2026-12-13 (RC deep audit delta, Phase C lane C2 — RCY-011 / RCX-003 / RCX-004 /
  RCX-228; owner ruling E1, 2026-12-11).
- **Decision:** E1 (delta_reaudit REMEDIATION §0 rulings).
- Code: `src/core/security/permissions.ts` `containedRule` (rules `dd1324`, `dd655`, `rsc832`,
  public-list fallback); `src/core/security/search_element_grant.ts` `grantedLevel` (the search
  family counts a PROFILE grant only); `src/core/api/handlers/dd_core_api.ts` `readMenu` (menu
  model check).

## Shape before

Every RULE grant answered for ANY tipo paired with its section: `getPermissions(anyUser,
'dd655', T)` = 2, `('dd1324', T)` = 1, `(<public-list section>, T)` = 1 for every T in the
ontology. A door judging a client-sent (section, tipo) PAIR — the search-family grant
(`search_element_grant.ts`), datalists, `get_element_context` — served T's data at that level:
the values of records in sections the caller holds 0 on. The search family also counted a
virtual member readable only by RULE (dd1324 over dd73) as a granting member, so the real
section's components became searchable. `read` with `source.model: 'menu'` built the context of
ANY client-named tipo at the menu's fixed level 2.

## Shape after

- A rule grant holds for the section itself, its own nodes (`tipoBelongsToSection`, ancestry,
  virtual-aware) and the section-info components (`dd196` children, unless the section
  suppresses the group). Any other tipo: level 0, basis `rule` — never a fall-through to the
  matrix. A door that judged a foreign pair answers `perm.denied` (403).
- `searchGrantMembers` / `familyElementLevel` / `grantingMembers` / the `readable` check count a
  grant whose basis is `profile` (or `superuser`) only.
- `read` with `source.model: 'menu'` refuses a tipo whose model is not `menu` with
  `request.invalid_source` (400); the structure context is built on the menu tipo itself, never
  the client's `source.section_tipo`.
- **Named exemption:** `dd15` (Time Machine) — its floor is a per-TIPO judgement
  (`timeMachineReadFloor`), not a grant on a section. The gate derives it and keeps it listed.

## Keys a client can no longer send

A rule section paired with a foreign component (`section_tipo: 'dd655', tipo: <any>`), and a
non-menu tipo under `model: 'menu'`. The vendored client sends neither.

## Gates

`test/unit/rule_grant_matrix_native.test.ts` — the rule-granted sections are DERIVED by outcome
(every section a zero-grant persona holds by rule), each × {itself, own component, section-info,
another rule section's component, a non-rule component} → expected level, for a non-admin and a
non-root global admin; the family leg (dd1324 → dd73) and the dispatch refusal; the menu leg.
Mutants red: containment dropped; `grantedLevel` ignoring the basis; menu check dropped.
Amended: `test/parity/permissions_differential.test.ts` "hard-coded bypasses" (rule on the
section itself; foreign `x1` → 0), `test/unit/search_path_acl_native.test.ts` FORGED SOURCE
(the audit repro is 0 at the raw level now). No fixture change; no re-harvest.

## Addendum 2026-12-13 — aliases and the inverse-relations wildcard (C2 review)

Two rule shapes the section-keyed derivation could not see are contained too:

- **An alias is contained on BOTH sides**, whichever path judged the rule. dd1324 and dd655
  answer before the alias hop (on the alias), the public-list rule and rsc832 after it (on the
  target). `containedRule` now also contains the alias's TARGET, and `aliasTargetGrant` contains
  the ALIAS when the target answered by rule. Before: an alias inside dd655 targeting a foreign
  component held 2 there; an alias outside a public-list section targeting one of its
  components held 1. Both are 0 now.
- **The dd1596 inverse-relations grant is contained** (`containedRule`) and holds only on a
  SECTION: a section-info element requires a `section`-model parent (a component tipo, or a log
  section that suppresses section info, answered 1 before; now 0). `'all'` keeps its AUTHZ-05
  shape (no element is named `all`).

Gate: `rule_grant_matrix_native` "C2 review" legs (scratch `zzrga` alias nodes under dd655 and
test3, torn down after). Mutants red: the alias hop uncontained; the alias target uncontained;
the wildcard uncontained; section-info admitted on a non-section parent. **Not contained (an
owner question):** the dd15 floor answers 1 for ANY tipo to a global admin. A dd15 read outside
`sqo.mode 'tm'` opens no TM scope and still replays the subject's columns
(`tm_column_config_owner_native`), so scoping the floor breaks admin TM views. The search family
already refuses a rule basis (`grantedLevel`).

## Addendum 2026-12-14 — the TM floor on dd15's own elements (regression of the search-family basis rule)

Refusing every `rule` basis in the search family also refused the Time Machine floor, which answers
`rule` for everyone, root included (judged before the superuser short-circuit). `get_section_elements_context`
on dd15 then offered root the section entry alone. Before, it offered ten entries: General, Id, section_id,
section_tipo, Where, When, Who, Process and Value.

Shape after: `grantedLevel` counts that one rule, the TM floor, when the pair is dd15 itself or one of
dd15's own elements (`tipoBelongsToSection`). Its authority is the caller's own: global-admin status, or the
§7.4 profile pair on the scoped section. It is not a bound written on another section, so it extends nothing.
The per-tipo breadth (`(dd15, X)` = 1 for any X) stays refused here, because a foreign X is not dd15's
element. Every other rule basis is still refused (RCY-011).

Gate: `activity_search_fields` now lists all ten dd15 entries in `required`, plus a leg where
`searchElementGrant(root, dd15, dd578)` = 1 and `dd128` / `dd132` = 0. Mutants red: TM rule refused (the
columns leg and the foreign leg); own-element containment dropped (the foreign leg).
Review fold: a non-admin leg (profile identity, no TM scope) asserts 0 on `(dd15, dd578)` and on dd15 itself,
with its own profile grant counted as the floor. Mutant: counted level forced to 1 → red.
Same day: `column_gate_row_section_native`'s FULL leg on a `dd1324`-declared foreign column now expects no
read (WC-2026-12-05-column-gate-row-section addendum).
