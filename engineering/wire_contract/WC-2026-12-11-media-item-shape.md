# WC-2026-12-11-media-item-shape — a media item's addressing keys are path grammar, judged at save; the AV read fails soft per item

- **Date:** 2026-12-11 (Phase C, workstream C5: RCY-068).
- **Shape before:** a save of a media model (`component_image`, `_av`, `_pdf`, `_svg`,
  `_3d`) stored any item: a `lang` such as `lg-x_y` or a normalized name such as
  `a.j/pg` was kept verbatim. `component_av`'s read rescans the disk from every item's
  `lang` / `original_normalized_name`, outside any catch, so one such item threw
  `media.invalid_identifier` / `media.invalid_extension` and the whole read failed.
- **Shape after:** the save refuses `request.invalid_data` (`coordinates.tipo` = the
  component) when an item's `lang` is present and not `lg-` + 2–12 lower-case letters or
  digits, or a present `original_normalized_name` / `modified_normalized_name` is not ONE
  path segment ending in `.` + an extension (`[A-Za-z0-9]+`). Nothing is stored. Absent or
  null keys make no claim. On read, an AV item whose rescan throws a typed error keeps its
  STORED `files_info` (logged); the other items and components emit unchanged.
- **Reason:** a stored value outside the path grammar turned every later read of the
  record into a failure for every viewer.
- **Gate reconciliation:** no parity fixture stores such an item; no re-harvest. Gate:
  `media_item_shape_native` (pure law table, per-item fail-soft emit, save refusal).

## Addendum 2026-12-17 — the RECORD-scoped path refusal falls soft too (RCZ-124)

- **Shape before:** a record whose own `additional_path` / `image_id` sibling value is
  outside the path law (stored before the save door judged it) made the record-scoped
  path options throw a `media.*` code, and the WHOLE read of that record failed.
- **Shape after:** the media emit falls soft for that record: every item keeps its stored
  `files_info`; `posterframe_url` (av/3d) and `base_svg_url` (image) are `null`; the av
  edit `subtitles` key is omitted. Only `media.*` codes fall soft (logged); an ontology
  misconfiguration (`ontology.invalid_node`) or an untyped error still fails the read.
  Other components and records emit unchanged.
- **Reason:** as for the per-item rule above — one stored value outside the grammar must
  not turn every later read of the record into a failure for every viewer.
- **Gate reconciliation:** no parity fixture; no re-harvest. `media_item_shape_native`
  (RCZ-124 legs: av and 3d with the record-scoped refusal on the path — stored
  files_info, posterframe_url null, no throw; the refusal is asserted to have occurred).
