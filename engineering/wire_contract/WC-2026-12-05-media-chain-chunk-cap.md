# WC-2026-12-05-media-chain-chunk-cap — an upload with more than 1 000 000 top-level container chunks is refused

- **Date:** 2026-12-05 (RC deep audit RCX-009, lane W3).
- **Why:** the upload content verifier walked a RIFF (wav/webp/avi) or ISO-BMFF
  (mp4/mov/m4v/heic/avif) file chunk by chunk, one `readSync` per 8–16-byte header and with no
  count limit: a 64 MiB degenerate chain of empty chunks held the one event loop ~4 s per upload.
- **Shape before:** any number of top-level chunks/boxes was accepted.
- **Shape after:** headers are read out of 64 KiB windows and the top-level chunks/boxes are
  counted; past `MAX_TOP_LEVEL_CHUNKS` (1 000 000, `src/core/media/engine/verify_content.ts`) the
  file is refused with the EXISTING code `media.upload_rejected`, public message
  `File content verification failed: more than 1000000 top-level RIFF chunks — no real container
  carries that many (a degenerate chain) — rejected` (`ISO-BMFF boxes` for that family). A refused
  chunked transfer is quarantined like every other verifier rejection. No new code, no label,
  envelope unchanged.
- **Compatibility:** a real RIFF file has one top-level chunk (OpenDML AVI: dozens); a fragmented
  MP4 has two boxes per fragment, so the cap is ~139 hours of 1-second fragments. A file at the
  cap verifies in ~30 ms. RCX-010 (`envelopeRasterHref`), RCX-011 (svg script-URL pattern) and
  RCX-102 (rich-text `<img src>` scan) change no answer (seeded differentials vs the retired
  regexes).
- **Gates:** `test/unit/media_linear_scan_native.test.ts` — RCX-009: over the cap refused, at the
  cap accepted, at-cap walk under 200 ms (windowed reads), 16 vs 64 MiB bounded; RCX-010/011/102:
  N/4N timing on hostile inputs + differentials. Mutants red: each retired regex restored, cap
  removed, windowing removed.
