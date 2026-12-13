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
