# WC-2026-12-06-widget-data-containment — get_widget_data: the info component must be a node OF the host section

- **Date:** 2026-12-06 (RC deep audit — lane W2: RCX-004).
- Code: `src/core/api/handlers/dd_component_info.ts` `widgetDataGrant`;
  `src/core/components/component_info/widgets/dd/user_activity.ts`.

## Shape before

A rule grant (tools register dd1324, public-list sections) answers read for ANY tipo under
its section, and nothing checked containment: hosting dd128's `user_activity` (dd1537) on
dd1324 with `section_id` = a victim's user id served that user's whole activity history to
any logged-in user.

## Shape after

After the door's grammar + grant, `tipoInSectionContainment(tipo, section_tipo)` (virtual-
aware): a component that is not a node of the host's (real) section → 403 `perm.denied`, for
every principal (an unknown tipo too — it answered `widget.empty` before). Second layer:
`user_activity` refuses any host but the users section.

## Gates

`test/unit/scope_records_native.test.ts` (both layers alone, root included),
`test/unit/component_info_widget_data_native.test.ts` (unknown tipo → perm.denied — changed
deliberately), `test/unit/get_widget_data_native.test.ts` (widget-less fixture moved to a
real rsc2 component, rsc21). Mutants red per layer.
