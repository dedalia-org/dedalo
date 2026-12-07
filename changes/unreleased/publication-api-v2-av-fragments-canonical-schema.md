---
title: Publication API v2 audiovisual fragments work on real oral-history publications, with posterframe and subtitles URLs.
type: fixed
audience: developer
date: 2026-12-07
wc: WC-2026-12-07-publication-api-v2-av-fragments-canonical-schema
---
`av-indexation-fragment` and `av-fragments` answered `400` on every published oral-history database: they read the transcription from the interview and joined media by equal `section_id`, a shape diffusion never writes. They now read what diffusion publishes: the locator names the **audiovisual** record (its own `rsc36` transcription, `video` path and `subtitles` URL); the interview, its informants and its tapes are found through their relation columns; thesaurus tables are found by their columns when `AV_THESAURUS_TABLES` is unset. Without a timecode window, `av-indexation-fragment` cuts the `tag_id` passage between its index marks and takes its window from the timecode marks around it. `av-fragments` on an interview searches every tape it relates to. Media responses gain `subtitles_url`; `image_url` is the posterframe derived from the video; a stored media path is no longer prefixed with `MEDIA_BASE_URL` twice. A database without the AV shape answers `501 av-not-configured`. New keys `AV_SUBTITLES_COLUMN`, `AV_INTERVIEW_MEDIA_COLUMN`, `AV_INTERVIEW_SPEAKER_COLUMN`; `AV_VIDEO_COLUMN` defaults to `video`. See [Audiovisual fragments](./diffusion/publication_api/v2/search_and_fragments.md#audiovisual-fragments).
