# WC-2026-12-23-av-tracks-not-mixed-notice — the upload answer names the audio tracks no web version carries

- **Date:** 2026-12-23 (RC deep audit, Phase C2 session 3: RDA-772; coordinator ruling the same day).
- Code: `src/core/media/engine/ffmpeg.ts` (`audioTracksOf`, `isSoundUndecodable`), `src/core/media/ingest/process_uploaded_file.ts`
  (`noteUnmixedTracks`), labels `av_tracks_not_mixed`, `av_sound_not_decodable`.

## Shape before (previous TS)

The web, audio and speech versions of a recording carried its first audio track alone. `ingest_notices`
of `tool_upload.process_uploaded_file` (`notices` of the MCP media upload) said nothing.

## Shape after (TS)

- The versions mix every audio track the server's ffmpeg can decode, except those that declare another
  language than the first of them that declares one; a track that declares none is always mixed, in
  any position (RDA-1754). A track it cannot decode (a phone's spatial audio) stays in the
  original; the server log says so (`audio_tracks_without_decoder`), the upload does not (RDA-920).
- When a film has sound and none of it can be decoded, its video versions are built without
  sound (they failed before), no `audio` version is built, and the upload adds the label
  `av_sound_not_decodable` to the same list. A recording without picture still fails, with the
  reason `media.unsupported_operation` (owner ruling M-1, 2026-12-24).
- When some are left out, an upload of the original adds ONE line to `ingest_notices` / `notices`: the
  label `av_tracks_not_mixed` in the caller's application language, `${count}` replaced. The upload
  succeeds; no key is added. No line when every track is mixed.

## Reason

An interpreter mixed over the speaker makes both unusable; left out in silence, half an interview is
missing from the transcription and nobody is told. The same for a film that plays in silence.

## Gate reconciliation

No parity fixture. `media_conform_headers_native` (what each version carries; the
silent film and its line), `media_ingest` (the line).
