# WC-2026-12-07-image-id-translatable-refused — a translatable component_image declaring image_id is refused

- **Date:** 2026-12-07 (RC deep audit, W11 open #3; owner ruling 2026-12-07: "refuse this setting").
- **Why:** `properties.image_id` names a record's image files by ONE sibling value, with no language
  suffix. On a TRANSLATABLE component_image every language therefore shared one `<stem>`: an
  upload in a second language replaced the first language's master and cross-wired the
  derivatives and the SVG envelope. PHP behaved the same (it read the stem in NOLAN). The shipped
  7.0 ontology has no such node (`rsc29` declares `image_id` and is not translatable); a local or
  custom ontology could.
- **Shape before:** the setting was honoured; every language resolved the same stem.
- **Shape after:** the setting is a configuration error. One predicate
  (`src/core/media/image_id_siblings.ts` `assertImageIdNotTranslatable`, sentence from
  `imageIdTranslatableProblem`) runs first in every door that resolves an image's file stem —
  `resolveMediaPathOptions` (section- and record-scoped: upload context, regenerate / repair /
  media tools, the stem rules' file lock, identify, RAG, export), `completeMediaPathOptions` (the ingest), `resolveFileIdOverride` (the stem resolver,
  the indexation grid), and the emit's `base_svg_url` (before its fail-soft catch, so it is never
  the "no envelope" null). It throws `ontology.invalid_node` (existing code, operator disclosure)
  naming the component and its `image_id`; nothing is written to disk or the database. A save of
  the named sibling on such a record is refused too (the stem rules resolve the stem's files).
  The record media passes (delete, restore, duplicate: `file_ops.ts` `walkSectionMedia`) are
  per-component and fail-soft by design: they refuse THAT component — none of its files is
  moved or copied — and report the refusal in the pass's `errors` (the duplicate's per-component
  `error`); the record delete itself completes (its media pass runs after COMMIT and logs).
  No file is renamed; there is no per-language stem.
- **Wire:** requests that touch such a component's media now answer `ontology.invalid_node`
  (503, operator) instead of succeeding; the edit read of a record holding one fails the same way.
  No new code, no key added or removed. The maintenance area's `check_config` widget lists each
  such component in its `errors` (one sentence per node).
- **Gates:** `media_image_id_translatable_native` (zz scratch section: upload refused with the
  image tree, record data and TM untouched; sibling save, path options, stem resolver, options
  completion, tool context and emit refused; the delete / restore / duplicate passes touch no
  file and report the refusal, the record delete completes; check_config names that node only,
  and the SHIPPED ontology — every non-scratch image_id image the suite DB installs, floor 1 —
  has none; non-translatable rsc29-shaped control resolves and uploads). Mutants red: predicate a
  no-op (incl. the media passes); each door's call dropped (options, completion, resolver, emit);
  the check_config line dropped; the translatable test dropped (the shipped image flagged).
