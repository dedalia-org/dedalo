# WC-2026-12-07-publication-api-v2-av-fragments-canonical-schema — Publication API v2: AV endpoints read the published oral-history shape

- **Date:** 2026-12-07 (TODO-108, reported from live installs: `web_maternidades_robadas`,
  `web_madres_e_hijas` — both AV endpoints `400`).
- **Decision:** `publication/server_api/v2` reads the shape Dédalo's oral-history diffusion writes
  (the one API v1 reads: `v1/config_api/sample.server_config_api.php`, `class.web_data.php`
  `build_fragment` / `get_posterframe_from_video`, `class.subtitles.php` `get_subtitles_url`), not
  an invented one: the AUDIOVISUAL row (`AV_MEDIA_TABLE`, default `audiovisual`) carries the
  transcription (`AV_TRANSCRIPTION_COLUMN` `rsc36`), the video path (`AV_VIDEO_COLUMN`, default now
  `video`, was `rsc35`) and the subtitles URL (new `AV_SUBTITLES_COLUMN` `subtitles`), one row per
  lang; the interview (`AV_TABLE`) reaches its tapes and informants through JSON relation columns
  (new `AV_INTERVIEW_MEDIA_COLUMN` `audiovisual`, `AV_INTERVIEW_SPEAKER_COLUMN` `informant`);
  `AV_THESAURUS_TABLES` has no default — unset, every table carrying `term_id`, `term`,
  `indexation` is a thesaurus (names are per install). Code: `src/services/av-indexation.service.ts`,
  `src/services/search.service.ts` (`avFragments`, `avSourcesOf`, `buildMediaInfo`),
  `src/utils/timecode.ts` (`mediaUrl`, `posterframeUrl`, `subtitlesWindowUrl`), `src/errors.ts`
  (`AvNotConfiguredError`), `src/config.ts`.
- **Shape before → after:**
  - `GET /{db}/av-indexation-fragment`: `section_id` named the interview → names the AUDIOVISUAL
    record (`rsc167`). New optional `lang`. Without a window (`tc_out` > `tc_in`) and with a
    `tag_id`: whole transcription → the text between that tag's index-in/index-out marks; `tc_in`
    = last `[TC_…_TC]` at/before the index-in (0 when none), `tc_out` = first at/after the
    index-out (0 when none); a tag absent from the text → `404`. The resolved window is echoed in
    `locator` and `media`. Speakers: equal-id join → the interview whose relation holds the tape,
    its informants in relation order (`[]` when the interview/informant table or a relation column
    is unpublished). Terms: fixed `ts_*` tables → configured or discovered tables.
  - `GET /{db}/tables/{table}/records/{id}/av-fragments`: equal-id media join → `table` = the
    audiovisual table searches that record; `table` = the interview searches every related tape,
    each fragment carrying its own tape's media (`max_occurrences` caps each term across all
    tapes, not per tape); another table with a transcription column, its own
    record (its own `video`/`subtitles` columns if any).
  - `media` (both, REST + MCP + `/batch`): `video_url` = stored video + `?vbegin=floor&vend=ceil`
    — a stored absolute path or URL is no longer prefixed with `MEDIA_BASE_URL`
    (`/dedalo/media//dedalo/media/…` before), only a bare file name is; `image_url`: an `image`
    column (none published) → the posterframe derived from the video path (the quality folder
    after `av/` → `posterframe`, a bucket subfolder kept, extension → `.jpg`; `''` when the
    video has no `av/<quality>/` folder); NEW `subtitles_url` (string, `''` when absent) = stored
    subtitles URL + v1's `tc_in`/`tc_out` (each only when non-zero).
  - A database without `AV_MEDIA_TABLE` or its transcription column: `400 validation-error`
    blaming a column → `501` `https://dedalo.dev/api/problems/av-not-configured` (title
    `AV Not Configured`, members `media_table`, `transcription_column`).
- **Divergence from v1 kept:** the tag window is the enclosing TC marks (v1 interpolated with
  `OptimizeTC`); exact per-tag timing stays TODO-112.
- **Compatibility:** none carried — the old shape answered `400` on every real publication. An
  operator `.env` carrying the previous `AV_VIDEO_COLUMN=rsc35` /
  `AV_THESAURUS_TABLES=ts_themes,…` lines (the old `.env.example`) must drop them.
- **Gate:** `test/unit/publication_api_v2_av_fragments_native.test.ts` (real driver, suite
  MariaDB, split schema interview 62 → tapes 84/85, discovered non-default thesaurus table, tag
  cut, window cut, URLs, speakers, terms, `501`); `publication/server_api/v2/tests/integration.test.ts`
  + `tests/timecode.test.ts` (DB-less); `test/unit/publication_api_v2_result_bounds_native.test.ts`
  leg A re-pinned to the split shape (3 probed reads for the indexation, 2 for an interview's
  fragments). No parity gate covers v2; no fixture re-harvest.
