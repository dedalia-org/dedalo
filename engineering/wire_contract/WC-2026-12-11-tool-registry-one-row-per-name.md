# WC-2026-12-11-tool-registry-one-row-per-name — every tool-registry reader treats the LOWEST dd1324 row of a name as the tool

- **Date:** 2026-12-11 (RC delta re-audit RCX-294, readers' half; workstream C8). The writer's
  half (one row per name under an advisory lock, `readRegistryByName` first-wins by
  `section_id`) landed earlier (9104994a84, 99e636a0eb).
- **Shape before:** a legacy duplicate (two dd1324 rows naming one tool — the race the writer
  now prevents could leave one) was read row by row: `fetchActiveToolRows`
  (`src/core/tools/registry.ts`) returned EVERY active row, so the higher twin kept the tool
  offered (`getSuperuserUserTools`, `getUserTools`, `getRegisteredTools`, the element and
  section toolbars) and authorized by its own `section_id` after an admin set the tool's Active
  to off — the import writes the LOWEST row. `buildToolElementContext` took an arbitrary twin
  (`LIMIT 1`, no order); the config reader (`src/core/tools/config.ts readConfigMap`) let the
  last heap row win; the register_tools panel (`get_value`) listed the name twice.
- **Shape after:** one row per name everywhere, the lowest `section_id`: the active-row read
  excludes any row with a lower twin (`NOT EXISTS`), so a higher twin is never offered or
  authorized on its own Active flag; the element context and config map take the lowest row — in BOTH config sections: the
  dd1324 register default (dd1633) and the dd996 per-install config (dd999). A duplicate in
  either section is logged on every config read (`[tools config] <section> holds more than one
  record for '<tool>'`); the v6→v7 config move (`tool_config_move.ts toolConfigRow`) still
  REFUSES a dd996 duplicate outright.
  `register_tools` `get_value` lists the name ONCE (the lowest row's version/active) and its
  `warning` names the ignored twins: `Duplicate registry records <ids> are ignored (the lowest
  record is the tool)`, joined with `; ` after `Not found on disk` when both hold.
- **Compatibility:** an install without twins answers byte-identically. A dd996 twin whose
  HIGHER record an admin edited (an API key, an endpoint) no longer reaches the tool — before,
  the last heap row won, usually the edited one; the log line names the section so the twin can
  be merged into the lowest record and deleted. With twins, a tool an
  admin switched off disappears (as intended) and the panel row gains a warning string; the
  client already prints `warning` verbatim.
- **Gates:** `test/unit/register_tools_panel.test.ts` (RCX-294 legs: a planted inactive LOW row
  + active HIGH twin with always_active, heap order opposite to id order — panel lists it once,
  inactive, twin named; `getSuperuserUserTools` does not offer it; `buildToolElementContext`
  reads the low row; review F2/F6/F7: `getToolConfigValue` serves the LOW twin's dd1324
  default AND dd996 install config; the fixture is swept by name, ids past every existing row).
- **Fixtures:** none.
