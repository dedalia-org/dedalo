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

## Addendum 2026-12-06 — review fold 53720755a3 #1/#2

No wire change.

- **The probe's door is gated through the wire** (`publication_host_agent_client_native`):
  `hostMediaManifestHolds` (the call `probe.ts` `manifestHolds` makes) against the mock agent
  answering by its `cursor` query (new: a scripted reply may be computed per request). A path on
  page 2 of an endless agent is held after exactly two page requests. A path absent from a finite
  manifest is not held, and every page is read once. An endless agent that never lists the path is
  `publication_host.failed`, and nothing is fetched past the page bound. The door gains a defaulted
  `bounds` parameter (the operator's), the seam that reaches a bound in a few pages. Mutants red:
  whole-manifest `.some()`, page callback returning false, callback dropping its return.
- **The operator's bounds are gated by outcome**, replacing a leg that restated the `maxPages`
  formula. An honest agent serving full pages up to exactly `maxEntries`, plus one trailing empty
  page with `next: null`, is walked to its end. One more empty page with a fresh cursor is refused.
  Mutants red: `maxPages` without the trailing page, and one page too loose.

## Addendum 2026-12-06 — review fold bba2aec7c2 S3 (+ addendum S3 #2)

No wire change (gates only).

- **The probe itself is gated through the paged door**: `agentCopyHolding` (the production
  `copyHolding`) against the mock agent with status `media.mode: 'copy'` and the endless paging
  agent holding the path on page 2 → `'held'` after exactly 2 manifest requests. Mutant red:
  probe.ts `manifestHolds` reading the whole manifest (`hostMediaManifest(name)…some()`).
- **Operator-bounds leg pinned**: `mediaManifestBounds(ceilings = config.ops)` takes its ceilings
  as a parameter; the outcome leg passes its own (3007 entries, i.e. 3 × 1000 + 7, so the last
  page is partial; maxPages 5) and walks with those bounds explicitly. It no longer depends on the
  host's `../private/.env`. The default still equals `config.ops` (the wiring is asserted).
  Mutants red: no trailing page, one page too loose.

## Addendum 2026-12-06 — review fold 82941672dc S2

No wire change.

- **The DEFAULT bounds are gated by outcome.** Both production callers pass no bounds
  (`probe.ts` → `hostMediaManifestHolds(name, path)`; `media_copy.ts` → `hostMediaManifest` →
  `collectMediaManifest`). Pinning the operator leg had left these defaults ungated.
- **The flood** (`test/helpers/publication_host_manifest_flood.ts`) reaches the operator's real
  ceiling in about 9 pages. `irregular` paths count as entries and are shape-checked only, so each
  page carries one-character irregular paths, an eighth of `maxEntries`. The expected request
  count and reason come from the engine's own walk run with `mediaManifestBounds()` passed
  explicitly. The flood ends two pages later, so an unbounded default returns instead of hanging.
- **Legs**, each called with NO bounds: `walkMediaManifest` and `collectMediaManifest` in memory;
  `hostMediaManifestHolds('museum_pub', 'absent')` and `hostMediaManifest('museum_pub')` over the
  mTLS mock agent. Each gives `publication_host.failed` naming the reason, at exactly the expected
  request.
- **Mutants red ×4:** each of the three `bounds = mediaManifestBounds()` defaults set to
  unbounded, and `collectMediaManifest` no longer forwarding its bounds.

## Addendum 2026-12-06 — review fold 64a71bb8f0 (S3 #1–#4)

- **Shape after:** `collectMediaManifest` appends a page element by element, never
  `push(...page.entries)` / `push(...page.irregular)`. A spread is one call argument per
  element, and Bun refuses about 1M: a page inside an operator's raised bounds threw a
  RangeError instead of being collected (or refused with `publication_host.failed`). Leg
  (`publication_host_media_manifest_native`): one 1.2M-path page — asserted past the spread
  limit in the leg itself — is collected whole under explicit bounds that admit it. Mutant red:
  the spread restored.
- **The flood plan cannot be vacuous** (#1/#3): only a `DedaloError` `publication_host.failed`
  with a non-empty bounds reason at a request past the first makes a plan; anything else throws
  "vacuous plan" (an empty reason made every `toContain(reason)` pass).
- **The flood's page size is a constant cap** (#2/#4): `min(ceil(maxEntries / 8), 200_000)`,
  not ambient-sized up to 3M; `failsAt` grows instead.
