# WC-2026-12-22-publication-api-v2-excerpt-html — an excerpt is HTML text whose only tag is `<mark>`

- **Date:** 2026-12-22 (RC re-audit, finding G3-R7-publication#4-3; adopts what SEC7-185 changed undeclared).
- Code: `publication/server_api/v2/src/utils/visible-text.ts`, `src/utils/fragments.ts`,
  `src/services/av-indexation.service.ts`.
- Fields: `fragments[].text` (`/search`), `text` (`/fragments`), `transcription` (`/av-fragments`,
  `/av-indexation-fragment`), and the same fields of the MCP tools.

## Shape before

Until SEC7-185: the raw stored slice with `<mark>` inserted, published markup included (stored XSS for a client
that renders it). Since SEC7-185: the stored slice ESCAPED, so rich text read as literal `<p>`, `&amp;amp;`,
`l&#39;home`. `/av-indexation-fragment` removed the tags and kept the entities as stored.

## Shape after

- Published tags are removed (a block or line tag leaves one space), entities decoded, then `&`, `<`, `>`
  escaped; `'` and `"` are not. The only tag is `<mark>` (none in `/av-indexation-fragment`).
- Terms match the text as it reads; `max_characters` counts those characters. No excerpt is cut inside a tag or
  an entity.
- `position`, `page` and the timecode window are still taken on the stored text.
- Unchanged: Dédalo's own marks stay in the excerpts and are absent from `/av-indexation-fragment`.

## Gates

`publication/server_api/v2/tests/fragments.test.ts` (editor HTML, offsets, both AV doors) and
`tests/sec7_s3_pubapi_hardening.test.ts` (no published or decoded markup is ever a tag).
