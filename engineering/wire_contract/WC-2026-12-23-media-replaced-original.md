# WC-2026-12-23-media-replaced-original — nothing is built from, or left over from, a replaced original, and nothing is cleared that cannot be rebuilt

- **Date:** 2026-12-23 (RC deep audit, Phase C2: RDA-081, RDA-082, RDA-087).
- Code: `src/core/media/ingest/add_file.ts` (`supersededMasters`), `src/core/media/processing.ts`
  (`masterExtensions`), `src/core/media/path.ts` (`withCurrentOriginal`),
  `src/core/media/ingest/process_uploaded_file.ts` (`retireStaleAvTiers`),
  `src/core/media/tools/transcription.ts` (`extractFromOriginal`), `src/core/media/repair.ts`
  (`retireNormalizedFiles`), `tools/tool_update_cache/server/index.ts` (`regenerateOptionsFor`).

## Shape before (previous TS)

1. An upload with another extension left the previous original in the tier; doors that did not know
   the upload's extension (posterframe, transcription, thumb) resolved the default extension first.
2. A new av original left `audio`, `audio_tr` and the non-default video tiers of the previous
   recording in place. `create_transcribable_audio_file` and `automatic_transcription` could extract
   audio while an upload's transcode held the component.
3. `delete_normalized_files` moved the default version away whenever an original existed, also for
   `component_av` (never rebuilt by the pass) and for a 3d record of unknown original, reporting
   nothing. `get_component_list` offered the option for every media model.

## Shape after (TS)

1. One current original per record (image, av, svg): the superseded one goes to `deleted/`; the
   record's `original_normalized_name` decides where an older installation still holds two.
2. The upload of an av original answers one `notices` line naming the video versions removed;
   `files_info` no longer lists them. The two transcription actions answer `media.build_running` when
   the audio has to be extracted and an upload or a build holds the component; audio already there is
   served as before.
3. The files are kept, with an `errors` line, when the pass cannot rebuild the default version, and are
   put back when the rebuild leaves none. `regenerate_options` is `null` for `component_av`, and the
   media versions panel shows no checkbox for it.

## Reason

A version is a statement about the original the record holds now. The transcript of another
interview, or a web video that disappears with no report, is a silent corruption of the record.

## Gate reconciliation

`media_ingest` (*a replaced av original*), `media_action_context_native`,
`media_thumb_consistency` (*nothing is deleted unless its replacement can be built*),
`tool_update_cache`.
