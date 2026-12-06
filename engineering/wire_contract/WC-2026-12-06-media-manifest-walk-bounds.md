# WC-2026-12-06-media-manifest-walk-bounds — a copy host's media manifest is read within bounds

- **Date:** 2026-12-06 (RC deep audit RCX-077; lane W11).
- **Why:** `collectMediaManifest` (`src/core/publication_host/agent_client.ts`) followed the
  agent's `next` cursor until it was null or repeated, holding every entry in the WORK server's
  heap. A damaged or compromised publication agent minting fresh cursors (16 MiB pages) never
  ended it — against PUBLICATION_HOST_SPEC §2.6 (a compromised publication host must not
  compromise the work host). The panel probe collected the WHOLE manifest to test one path.
- **Shape after:**
  - `walkMediaManifest(fetchPage, onPage, host, bounds)` is the one paging loop; past any bound
    → `publication_host.failed` (`unreadable_body`, message names the bound), nothing further
    fetched. Bounds: `maxEntries` (entries + irregular paths) = new operator key
    `DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_ENTRIES` (2 000 000, ≥ 10 000); `maxChars` (path +
    sha256 + irregular path chars) = `DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_CHARS` (512 Mi,
    ≥ 16 Mi); `maxPages` = ⌈maxEntries / MEDIA_MANIFEST_PAGE_LIMIT⌉ + 1 (an honest agent's
    non-last page lists exactly the limit; catches empty pages with fresh cursors).
  - `collectMediaManifest` collects through it (same result shape).
  - `hostMediaManifestHolds(name, path)` pages only until the path is found; the probe's
    `manifestHolds` uses it.
- **Compatibility:** an install with more media files than the default ceiling must raise the
  key; otherwise unchanged.
- **Open (RCX-077 residue, owned by W11 — not closed by this entry):** the media COPY PLAN
  (`media_copy.ts validatedManifest`) still holds the whole manifest in memory — bounded now by
  `DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_ENTRIES` / `_MAX_CHARS`, but up to those bounds, not a
  page. The structural fix is a STREAMING plan: diff the agent's manifest against the local tree
  page by page (both sides walked in one sort order), issuing copies as the diff yields them,
  so memory is one page whatever the tree size. A redesign of the plan, not a bound; it stays
  open until that lands with its own entry. The probe's `hostMediaManifestHolds` call site
  (`probe.ts manifestHolds`) has no unit gate of its own (covered only through the walk legs).
- **Gates:** `test/unit/publication_host_media_manifest_native.test.ts` (empty pages + fresh
  cursors refused at maxPages+1 fetches; full pages refused past maxEntries; irregular counted as
  entries; long paths and long irregular refused past maxChars; exactly-at-bounds read whole;
  probe walk stops at the holding page; operator bounds from the catalog). Mutants red: each bound
  dropped, irregular not counted (entries, chars), no early stop.
