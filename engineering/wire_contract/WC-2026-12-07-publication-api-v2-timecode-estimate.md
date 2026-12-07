# WC-2026-12-07-publication-api-v2-timecode-estimate — Publication API v2: AV fragment windows from the real timecode marks, estimated between them

- **Date:** 2026-12-07 (TODO-105).
- **Defect:** v2 parsed an invented span grammar `[tc-IN-OUT]` that no producer writes. Published
  transcriptions carry point marks `[TC_HH:MM:SS.mmm_TC]`, so on real data every av-fragment came back
  `tc_in = tc_out = 0` (`?vbegin=0&vend=0`) and every `/av-indexation-fragment` returned the whole
  transcription with the raw marks in it. (TODO-105's "keyframe" wording was wrong: v2 never cuts
  media; the window is a URL a player honours.)
- **Decision:** ONE timeline module, `publication/server_api/v2/src/utils/timecode.ts`, owns the
  position → second estimate and the clip URL (`mediaWindowUrl`) for both AV paths.
  - **Estimate:** linear interpolation over SPOKEN characters between the two marks around a position
    (marks, HTML tags excluded; an entity = 1 char; code points, not UTF-16 units). Exact at a mark.
    Before the first / after the last mark: the record's own average rate (first → last mark)
    extrapolates (never below 0); with no rate (a single mark) a position after it cannot be
    placed. A stretch whose marks do not advance: the earlier mark. A position falling INSIDE a
    mark or HTML tag (excerpt bounds are markup-blind) is moved to that markup's start. A mark's
    `-data:…:data` payload ends at the first `:data]` (it may hold `]`), as in the engine grammar.
  - **Cost:** one markup pass per request records spoken counts at every markup boundary and
    every 4096 plain units; a lookup is a binary search + ≤4096 units counted.
  - **Deliberate divergence from v1 `OptimizeTC`** (kept verbatim for the back office in
    `src/core/resolve/optimize_tc.ts`): no 55-character snap to a neighbouring mark, mark/HTML text is
    not counted as speech, marks are taken where they sit (never re-found by value), no fixed ±100-char
    margin.
- **Shape before → after:**
  - `/tables/{t}/records/{id}/av-fragments` (REST + MCP `get_av_fragment`): `media.tc_in` / `tc_out` =
    estimate at the EXCERPT's first / last character (was: the enclosing `[tc-…]` span of the hit,
    i.e. 0/0 on real data), `floor(in)` / `ceil(out)` whole seconds (v1's URL shape). `tc_out` `0`
    alone when the end cannot be placed after the start, or at all (after a record's only mark) ("play on" — the Dédalo player omits
    `vend`). Both `0` when the text has no mark (unchanged meaning).
  - `/av-indexation-fragment`: the locator's `tc_in`/`tc_out` stay authoritative and are echoed
    unchanged; `transcription` = every mark-to-mark stretch overlapping the window (text before the
    first mark = from second 0; the last stretch runs on), all Dédalo marks + HTML stripped.
  - `video_url` format unchanged: `MEDIA_BASE_URL/<video>?vbegin=<tc_in>&vend=<tc_out>`.
- **Not in scope:** deriving an indexation tag's own times from `[index-…]` marks (TODO-112);
  the AV schema mapping (TODO-108); `[page-n-N]` lookup grammar.
- **Compatibility:** none carried — the old grammar never matched real data.
- **Gate:** `publication/server_api/v2/tests/timecode.test.ts` (grammar, spoken count, `]` payload, position inside markup, interpolation,
  no snap, unplaceable end, 10 MB cost, extrapolation both sides, non-advancing stretch, window rounding, excerpt → window,
  URL); `tests/integration.test.ts` fixtures moved to `[TC_…_TC]` + an end-to-end av-fragments window. No parity gate covers v2; no
  fixture re-harvest.
