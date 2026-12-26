# WC-2026-12-23-pubhost-map-envelope-declared — `rules.map` refuses a media folder the host's declaration does not name

- **Date:** 2026-12-23 (owner decision 2026-12-23, item 17; SEC7-202).
- Code: `publication/host_agent/src/rules/host_map.ts` (`envelopeRefusal`, `parseIdentities`), `rules/map.ts`
  (`ENVELOPE_CONFLICTS`), `provision/plan.ts` (`bindingRefusals`, `declaredIdentities`), `provision/layout.ts`
  (`media.url_dir`, `media.image_folder`), `src/core/publication_host/{wire,drafts,rules,kit_build}.ts`.
- Related: `WC-2026-10-03-publication-hosts-widget.md` (the `map_*` reasons), engineering/PUBLICATION_HOST_SPEC.md §9.7.

## Shape before

- `POST /v1/rules/map`: any well-formed envelope was accepted on an instance's first push and bound to it; another
  one later: 409 `map_envelope_rebind`, until `provision apply` cleared the binding.
- `identities.json` (root's, host-local): `{<instance>: <uid>}`.

## Shape after

- New agent reason: 409 `map_envelope_undeclared` (`rejected`, engine-authored sentence): the map names folders the
  instance's declaration does not. `status.rules.map.refused` and the check `nginx_map` `detail` may carry it. An
  engine that does not know the reason answers its `unspecified` sentence.
- `map_envelope_rebind` stays, only while the host has recorded no declaration for the instance (or one that
  contradicts the binding); its sentence changed. Codes and statuses are unchanged.
- Instance declaration and draft: two optional keys, `media.url_dir` (default `media`) and `media.image_folder`
  (default `image`): one name of `[A-Za-z0-9._-]`, 1-64, never `.` or `..`. The panel's draft files carry them
  only when they are not the default.
- `identities.json`: `{<instance>: {uid, envelope}}`; the uid alone is still read and declares nothing.

## Existing hosts

Until an instance's next `provision apply` its bound folder goes on being served; a new or changed one is refused. That
`apply` stops before any write, naming the key, when the binding differs from the declaration.

## Gates

`publication/host_agent/tests/{rules_host_map,rules_map,provision_plan,provision_apply,provision_schema,init_draft,provision_host_map_renderer}.test.ts`,
`test/unit/publication_host_wire_native.test.ts`, `test/unit/publication_host_final_urls_native.test.ts`.
