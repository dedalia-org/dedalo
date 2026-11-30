# WC-2026-11-30-tag-locator-read-door — a text-area locator tag redirects only for a reader of its record

- **Date:** 2026-11-30 (RC deep audit `audits/2026-11-29_rc_deep/` RCX-133).
- **Decision:** W4 remediation. Gate: `test/unit/tag_endpoint_read_door_native.test.ts`;
  door classified in `security/read_door.ts` (`READ_DOOR_EXTRA_DOORS`).
- **Shape before (TS):** `GET …/component_text_area/tag/?id=<JSON locator>` 302'd
  any live session to the named record's media path — built from that record's
  image_id / additional_path values — with no section, component or record
  grant.
- **Shape after (TS):** the locator branch runs `authorizeRecordAccess` in READ
  mode (section floor 1, the pair, the record scope) before the path is built;
  a refusal is the same `404` as an unresolved locator (no `Location`). Badge
  tags (`tc`, `index`, …) are unchanged: they read nothing from the database.
- **Reason:** the Location header is component content of the record.
- **Gate reconciliation:** no parity fixture; TS-native.
- **Fixture interaction (DEC-14b):** none — no re-harvest.
