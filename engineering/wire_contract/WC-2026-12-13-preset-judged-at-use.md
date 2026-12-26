# WC-2026-12-13-preset-judged-at-use — a dd1244 layout preset is judged against the user applying it

- **Date:** 2026-12-13 (RC deep delta re-audit, C1; owner ruling "Yes, judge at use").
- **Shape before (PHP and TS):** an active dd1244 preset's dd625 payload replaced a section's
  request_config as stored (`presets.ts resolvePresetRequestConfig` → `build.ts
  withSectionPreset`). Its names were never judged: it is admin-authored, but a PUBLIC preset
  applies to every user, and a personal one to its owner whatever their grants are today.
- **Shape after (TS):** `src/core/relations/request_config/preset_judge.ts judgePresetAtUse`
  judges every name in the payload against the user APPLYING it, the way a client-sent request
  config is judged. Who wrote it decides nothing.
  - **Columns:** a ddo (show / search / choose ddo_map) is narrowed to the sections it names
    where the user may read its component (since 2026-12-23, addendum below), dropped when none
    is left, and every ddo whose parent chain reaches it is dropped
    with it.
  - **Sections:** an `sqo.section_tipo` name (plain, or a `{source:'section'}` value) the user
    may not read is dropped (section grant ≥ 1). Other source entries name no section and stay.
    If names were given and none is left, the preset does not apply.
  - **Filter names:** any other sqo name (`fixed_filter`, `filter_by_list`, a filter or order
    path: every `{section_tipo, component_tipo}`) the user may not read means the preset does
    not apply. A filter is never applied with a name removed: that would widen the result.
  - **Not applied:** the section's ontology map applies, as for a user with no preset.
  - **No principal:** an internal build is not judged (the posture of every grant door).
- **Wire effect:** a section read by a user lacking a grant the preset names gets a narrower
  column / target set, or the ontology layout. Users holding every grant see no change.
- **Gate:** `test/unit/preset_judged_at_use_native.test.ts`, ACL fixture reader vs root:
  - columns, including a readable descendant of a refused column and a grandchild listed before
    its parent;
  - sections: plain names and source values narrowed, none left means not applied;
  - fixed_filter / filter_by_list names;
  - end to end: a planted public active dd1244 record resolved in each scope.

  Mutants red: judge unwired, ddo always readable, no descendants, one-level walk, filter names
  unjudged, plain / source section names unjudged, empty applied.

## Addendum 2026-12-13 (review fold, class vs instance)

- The judge now also reads the names a preset carries under other keys:
  - a `component_data` fixed_filter's `q` and its `ddo_map[].tipo` (each at its own section);
  - a `hierarchy_terms` fixed_filter's term sections.

  An unreadable one means the preset is not applied. These keys are inert today: a section-owned
  build passes no owner record id. They were open as soon as a build gains one.
- The `hide` slot is judged like show, search and choose (explicit.ts parses all four).
- New gate legs: order path; fixed_filter sources (`q`, `ddo_map`, `hierarchy_terms`, with the
  root control); `hide` with a descendant; a multi-section ddo (every section). Mutants red: no
  `hide`, no fixed_filter pairs, no `ddo_map`, no `hierarchy_terms`.

## Addendum 2026-12-23 (RDA-211/212)

- A ddo's `section_tipo` is resolved as the engine reads it before it is judged: a source array, and `self` = the
  item's own (already judged) targets. Such a ddo was refused to everybody, root included.
- The judge works per ENTRY of the map: a component placed under two parents stays under the one the user may read,
  in either order. A child whose every parent is refused is left out.
- A ddo that names several sections is NARROWED to those where the user may read its component, and dropped only when
  none is left (owner decision 2026-12-23; it was dropped when one was refused). A narrowed ddo carries the readable
  names as a plain list, so `self` or a source array is not resolved again to the refused ones. A ddo readable at all
  of them stays as declared.
- Unchanged: a filter needs every name readable, else the preset is not applied.
- Gate: `preset_judged_at_use_native` (one leg each, red on the previous source).
