# WC-2026-11-28-media-stem-in-use-holder-section — `media.stem_in_use` names the holder's section

- **Date:** 2026-11-28 (RC delta audit RCD-37 residual; closes the follow-up WC-2026-11-12-image-id-media-file-stem left to the errors/labels owner).
- **Decision:** DEC-12 (gated: `test/unit/media_stem_in_use_wire_native.test.ts`).
- Code: `src/core/errors/registry.ts` (`media.stem_in_use`), `src/core/labels/master.json` + every
  `src/core/labels/catalog/lg-*.json` (`error_media_stem_in_use`).
- **Shape before (TS):** `details_keys: ['section_id']` — the converter dropped the
  `details.section_tipo` both throw sites in `src/core/media/stem_rules.ts` already set, so the wire
  carried `details:{section_id:5}` only. The client renders the label over `message`, and the label
  read "already used by record ${section_id} of this section" — false for a holder of ANOTHER section
  sharing the media address (a virtual and its real section, two sections sharing a folder).
- **Shape after (TS):**

  ```
  {ok:false, error:{code:'media.stem_in_use', status:409, label_key:'error_media_stem_in_use',
    message:"The file name 'inv001' is already used by record rsc170/5, whose media files share this folder: choose another one",
    details:{section_tipo:'rsc170', section_id:5}}}
  ```

  Label (master): "This file name is already used by record ${section_tipo}/${section_id}: choose
  another one" — true for both the same-section and the cross-section holder; all 17 lang catalogs
  re-translated with the same placeholders. Registry fallback `message` drops "of the section"
  (both throw sites set a `publicMessage`, so it is not the served text).
- **Reason:** the client renders the label, so a holder of another section was reported as a
  record "of this section" (wrong target to go and fix); `details.section_tipo` lets a consumer
  address the holder without parsing `message`.
- **Gate reconciliation:** TS-native only; no frozen fixture replays a stem refusal.
