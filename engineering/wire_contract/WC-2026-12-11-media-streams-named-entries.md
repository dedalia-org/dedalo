# WC-2026-12-11-media-streams-named-entries — `get_media_streams` answers only the stream fields the engine names

- **Date:** 2026-12-11 (Phase C, workstream C5, RCY-019).
- **Decision:** owner ruling E2 (delta re-audit `REMEDIATION.md` §1): child-process output is
  bounded by bytes at the spawn door.
- **Shape before (PHP):** `dd_component_av_api get_media_streams` returned ffprobe's whole
  `-show_streams` object per stream — every field ffprobe knows (`codec_long_name`, `profile`,
  `bit_rate`, `nb_frames`, `time_base`, `tags` with every container tag, …). The tag dump's
  size is chosen by the uploaded file: a control-character `handler_name` is written back as
  `\u0001` escapes, six bytes per byte, and one ~300 MB upload produced a 1.9 G-char answer.
- **Shape after (TS):** `{ streams: [...] }` where each stream carries only
  `PROBE_STREAM_ENTRIES` (`src/core/media/engine/ffmpeg.ts`): `codec_type`, `codec_name`,
  `width`, `height`, `avg_frame_rate`, `r_frame_rate`, `display_aspect_ratio`, `duration`,
  `channels`, `sample_rate`, `disposition.attached_pic` (absent fields stay absent, as
  ffprobe omits a field a stream does not have). Every probe the engine runs asks ffprobe for
  these named entries; a stdout past `DEDALO_MEDIA_CHILD_OUTPUT_MAX_BYTES` (default 4 MiB)
  kills the probe and answers `media.too_large`.
- **Reason:** the client reads one field, `r_frame_rate` of the first stream
  (`component_av/js/view_player_edit_av.js` frame-step buttons); it is kept. Nothing else in
  the client or the engine reads the dropped fields, and keeping them would keep the tag dump
  whose size the uploader controls.
- **Gate reconciliation:** no parity gate replays `get_media_streams` (no fixture in
  `test/parity/fixtures/oracle_harvest/` carries it); no re-harvest. The outcome is gated by
  `test/unit/media_child_output_cap_native.test.ts` leg D (a 200 KiB control-character tag
  never reaches the answer; `r_frame_rate` is present).

## Addendum 2026-12-23 — `side_data_list[].rotation` (RDA-371)

- **Shape before:** the rotation flag of a video was not among the named entries.
- **Shape after:** a stream that carries a display matrix has `side_data_list: [{ rotation }]`
  (degrees); the others do not have the field.
- **Reason:** the shape a phone video is shown in is not its stored width and height.
- **Gate reconciliation:** `media_engine`; no fixture carries this answer.

## Note 2026-12-24 — a track's language is read, not answered (RDA-1081)

The engine also asks ffprobe for `tags.language` (it chooses the audio of a version,
WC-2026-12-23-av-tracks-not-mixed-notice). `getAvMediaStreams` drops `tags` before answering:
the list above stays closed. Gate: `tool_posterframe` (the exact key set).
