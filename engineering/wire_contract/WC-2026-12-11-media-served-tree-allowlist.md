# WC-2026-12-11-media-served-tree-allowlist — only the media type folders are a media URL; `deleted/` never is; the gate wins over any server regex

- **Date:** 2026-12-11 (Phase C, workstream C5: RCX-096, RCX-245, RCX-251, RCX-254, RCY-219).
- **Decision:** owner ruling RCX-245 (2026-12-10: the web server serves root's copy, addons a
  closed grammar); the rest are fail-closed fixes under the media-protection definition
  (`engineering/MEDIA_PROTECTION.md` §7, §9).
- **Shape before:** every path under `/dedalo/<media dir>/` was gated only by rule A/B, so a
  logged-in user (rule A) read `upload/` (other users' un-ingested staging files), the
  generated rule files and anything else under the root, and a published record's
  `deleted/` (soft-deleted versions keep grammar-valid names) was served by rule B. On
  nginx the gate was a plain-prefix location: any server-level regex location
  (`location ~* \.(jpg|mp4)$`) won, serving masters and unpublished files. Rule B did not
  cross a section's `initial_media_path` segment, so those published files 404ed
  anonymously. `MEDIA_HTACCESS_ADDONS` lines were appended verbatim.
- **Shape after:** in every mode, on Apache and nginx, work and publication-host profiles:
  a path outside the media type folders (`mediaTypeFolderNames()`: `image av pdf svg 3d` by
  default) answers **404**, and so does any path with a `deleted` segment (any case, any
  depth). nginx serves ONE outer `location ^~ /dedalo/<media dir>/` with hardening and rule
  B nested (rule A its default). Rule B crosses non-master, non-hidden, non-`deleted`
  segments between the type folder and the quality and between the quality and the file
  (`ruleBPathPattern`). Addons pass a closed grammar or none is emitted
  (`validateHtaccessAddons`). The generated files are written in every mode (mode unset or
  `false` writes the `off` render), atomically. `TEMPLATE_VERSION` 5.
- **Reason:** the media root holds more than media; an allowlist keeps whatever is beside the
  type folders unreachable by default, and the soft-delete store is not a publication.
- **Engine payload additions (additive):** `addonRefusal()` (string | null — NOT a
  `getRulesStatus()` key: that stays a map of rule files, read entry-wise by the update);
  `markerStoreFacts().markers_capped` (boolean; `markers` counts at most
  `MARKER_COUNT_CAP` = 1000 entries, RCY-257). Not yet forwarded by `media_control`.
- **Gate reconciliation:** no parity fixture serves media files; no re-harvest. Outcome gates:
  `test/unit/media_protection_served_drill.test.ts` (real nginx with a hostile regex
  location + real Apache under `AllowOverride None` with a planted `.htaccess`),
  `media_protection_tripwire.test.ts` `GATE_CASES` (4 surfaces), `media_protection.test.ts`
  (addon grammar, marker cap), `served_rule_copies_native.test.ts` (Apache copy verdict).

## Addendum 2026-12-11 — template 6 (RCX-095)

- **Shape before:** without `mod_headers`, the Apache rules granted the image envelope
  (`image/…/svg/…/x.svg`) with no CSP; `writeSvgEnvelope` refused a payload only by the
  `ENVELOPE_REFUSALS` spelling table.
- **Shape after:** without `mod_headers` every SVG/XML is denied, the envelope included
  (`TEMPLATE_VERSION` 6). `writeSvgEnvelope` also refuses by structure
  (`svgEnvelopeRefusal`: XML parse, namespace-resolved element allowlist, XHTML elements,
  DOCTYPE/ENTITY, `on…` attributes, entity-decoded script URLs) — same code
  (`media.upload_rejected`), more payloads refused (`<x:script xmlns:x=…svg>`,
  `&#106;avascript:`).
- **Gates:** `media_protection_tripwire` (the no-`mod_headers` branch grants nothing),
  `media_lifecycle_native` RCX-095 leg (7 table-invisible payloads refused, SVG-Edit-shaped
  drawing + template written).

## Addendum (same day — review of C5, TEMPLATE_VERSION 7)

- **Shape after (narrowed):** the gap BEFORE the public quality crosses no
  quality-position name of that type folder either (`qualityPositionNames`: every
  configured quality, the masters, the thumb, `posterframe`, and the public list's own
  names under that folder). `image/6MB/1.5MB/<stem>.jpg` (a bucket named `1.5MB` under the
  private `6MB` tier) answers 404 anonymously; a file under a PUBLIC tier's own bucket
  (`image/thumb/1.5MB/…` when the thumb is public) is that tier's and is served.
- **Gates:** `media_protection_tripwire` (rows on all four surfaces), the served drill
  (`image/6MB/1.5MB/…` → 404 on a real nginx and Apache);
  `engineering/derivation_versions.json` re-recorded at version 7.

## Addendum 2026-12-16 — the envelope parse is linear (RCZ-010)

- **Shape before:** `svgEnvelopeRefusal` copied the whole inherited xmlns map at every
  element (O(declarations × elements)): a ~3 MiB save of `xmlns:pN` × 32k plus `<g/>` × 640k
  held the event loop ~90 s. No depth or declaration bound.
- **Shape after:** one value stack per prefix (O(own declarations) per element, O(1)
  lookup); the parse stops at the first refusal. Two new refusals, same code
  (`media.upload_rejected`): elements nested deeper than `MAX_ENVELOPE_DEPTH` (64), and an
  element declaring more than `MAX_ENVELOPE_XMLNS_PER_ELEMENT` (64) namespaces. The depth
  bound also bounds htmlparser2's own open-element stack (unshift / indexOf per tag).
  Drawings svgcanvas writes are unaffected.
- **Gates:** `media_linear_scan_native` RCZ-010 legs (declarations × elements, sibling
  rebinding at the cap, mismatched closes at the depth cap, nesting; lexical scope kept).
  Mutant: the retired `new Map(parent)` scope → ×15.9, red.

## Addendum 2026-12-16 — the addon grammar reads Apache's words (RCZ-044, RCZ-064)

- **Shape before:** both judges of `MEDIA_HTACCESS_ADDONS` (the engine's
  `validateHtaccessAddons` and root's `addon_refusal` in `deploy/dedalo-media-rules.sh`)
  split a line on double quotes only and judged each physical line alone. Apache reads
  otherwise: a final `\` joins the next line (a comment too) into the directive's
  arguments; `'…'` is one word; a quote inside a bare word stays in it; mod_rewrite reads
  `\ ` as an escaped blank. So `Header set Vary 'expr=%{file:/path}'`,
  `RewriteCond %{REQUEST_URI} '-f'` and a `\`-continued line pulling a comment in passed
  both judges and reached root's copy.
- **Shape after:** refused by both, the same way: a line (comments included) ending in
  `\`; a single quote; a quote inside a word, unterminated, or not followed by a blank; a
  `\` before a blank or a quote. A `Header` value is literal or echoes `%{DEDALO_<NAME>}e`
  (the documented CORS shape); `expr=` in any case and every other `%` are refused (the
  RCY-103 pubhost law, with that one carve-out). Every set accepted before that carries
  none of these spellings is accepted unchanged.
- **Gate reconciliation:** no parity fixture. `media_rules_copy_native` (4b): the lockstep
  corpus gains the spellings above (both judges, each rule mutant-red on each side), and an
  APACHE DIFFERENTIAL — every line the engine accepts (corpus + each line with a blank,
  tab, quote, backslash, `%`, `#`, `=` or `expr=` spliced at every position) is read by a
  port of Apache's readers (`test/helpers/apache_readers.ts`) as exactly the directive and
  words the engine judged.

## Addendum 2026-12-16 — Rule B's quality-position names are every one the engine writes (RCZ-149)

- **Shape before:** `qualityPositionNames` (the names Rule B's gap may not cross before a
  public quality) listed the tiers, masters, thumb and `posterframe`, but not the image SVG
  envelope folder `svg` nor the av transcription tier `audio_tr`; a bucket named like a
  public tier under either (`image/svg/1.5MB/<id>.svg`, `av/audio_tr/404/<id>.wav`) was
  served for a published record.
- **Shape after:** both are refused names in the generated rules (work and host profiles,
  Apache and nginx), from the writers' own constants (`SVG_ENVELOPE_SEGMENT`,
  `AUDIO_TR_QUALITY`, concepts/media.ts). Root's copy needs no change: the names list is
  judged by grammar since TEMPLATE_VERSION 7.
- **Gate reconciliation:** `media_protection_tripwire` GATE_CASES (+3 rows),
  `media_protection_served_drill` (both under a real nginx and Apache: 404; each name's
  mutant red).

## Addendum 2026-12-17 — root's copy reads the config-derived names as grammar holes (RCZ-043)

- **Shape before:** the engine writes the served type-folder alternation from
  DEDALO_*_FOLDER and Rule B's refused list from the master-quality keys, but root's copy
  script held both as FIXED release text, so an install that renamed a type folder (or, in
  publication mode, a master quality) had every rules copy refused — installer stage 2 and
  every refresh — and kept serving its previous copies.
- **Shape after:** two new holes, `@TYPEFOLDERS@` (literal `|`-joined names, no hidden
  one) and `@MASTERS@` (case-classed literal names, `deleted` required), read from the
  copy and judged by grammar; an absent file renders the release defaults (templates
  `default_typefolders`, `default_masters`). The engine's output is unchanged
  (`typeFolderAlternation` / `ruleBRefusedAlternation` exported for the template generator).
- **Gate reconciliation:** `media_rules_copy_native` (2c) — the REAL generator in a
  subprocess under DEDALO_IMAGE_FOLDER=/img_2, DEDALO_AV_FOLDER=/vid and renamed image
  master/retouched qualities: Apache and nginx, private and publication, copied
  byte-equal; a regex, a hidden folder or a list without `deleted` refused (each check's
  mutant red).

## Addendum 2026-12-17 — the config-named quality-position folders join the list; a census holds it (RCZ-149 review)

- **Shape before:** `qualityPositionNames` held `svg` and `audio_tr` but not the av subtitles
  folder (`DEDALO_SUBTITLES_FOLDER`) nor the rich-text image folder (`DEDALO_IMAGE_WEB_FOLDER`),
  both provisioned at the quality position. They were refused only while the public list also
  named them (the default); a `DEDALO_MEDIA_PUBLIC_QUALITIES` override without them let Rule B
  cross them before a public tier.
- **Shape after:** both are refused names, read from the same config the writers use, appended
  after the model constants — the DEFAULT render is byte-identical (they were already in the
  refused set, in this order). With an override that omits them they stay refused.
- **Gate reconciliation:** `media_protection_tripwire` RCZ-149 census — every directory
  `mediaTreeEntries` provisions at `<type folder>/<name>` must be in `qualityPositionNames`
  (named exemptions only); floor > 15 entries; planted-directory positive control. Mutant (web
  folder dropped) red. Rendered goldens unchanged.

## Addendum 2026-12-17 — TEMPLATE_VERSION 8 (the RCZ-149 bump that was missing)

- **Shape before:** the two RCZ-149 addenda above changed the rendered rules: the media_rules
  derivation hash went 32eeab → be6c1c. `TEMPLATE_VERSION` stayed at 7, so an install whose rule
  inputs were unchanged never regenerated its rule files.
- **Shape after:** `TEMPLATE_VERSION` is 8, and `engineering/derivation_versions.json` is
  re-recorded at `{8, be6c1c…}`. The next rule sync on every install rewrites the .htaccess and
  nginx files.
- **Gate reconciliation:** `release_manifest_completeness_tripwire` (bank == tree) is green.

## Addendum 2026-12-24 — the `media_control` marker counts are bounded (RDA-1233)

- **Shape before:** `media_control.get_value` listed the whole `pub/` twice per read:
  `markers.pub_count`, `markers.auth_count` and `engine.pub_markers` were exact.
- **Shape after:** each counts at most `MARKER_COUNT_CAP` (1000) regular files, with a new boolean
  beside it: `markers.pub_count_capped`, `markers.auth_count_capped`, `engine.pub_markers_capped`
  (true: that many or more). A folder that is missing or cannot be listed is still `null` in
  `markers`. `getMediaIndexStatus()` carries the same two `…_capped` fields.
- **Reason:** `pub/` holds one file per published record; a listing of it stopped every request.
- **Gates:** `media_control_mode_native.test.ts`, `media_index_store.test.ts`.
