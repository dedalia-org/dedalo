# WC-2026-12-13-harvest-page-weight-bounds — a harvested page past its node / depth / work bound is refused; bibliography preview_html is byte-capped and both previews show at most MAX_PUBLICATIONS

- **Date:** 2026-12-13 (RC delta re-audit RCY-015, RCY-016; prior RCX-007, RCX-142; lane C10).
- **Why:** the acquisition source parsers (tool_bibliography_acquisition ojs_oai, tool_numisdata_acquisition
  aureo / biddr / jesusvico / numisbids) walked pages whose elements NEST — "for every match, search its
  subtree / read its text" — so nesting made them quadratic: 270 KB of `<record>` nested in `<record>`
  held the one Bun event loop for minutes (bibliography preview_html, which had no byte cap), 128 KB of
  nested `<i>` under a biddr `.lot-bidding` ~190 s (numisdata preview_html, inside its 20 MiB cap).
  preview_url reads remote pages of up to 20 MiB the same way. Bun ignores a Worker heap cap, so the
  bound is the page's own weight, taken before the walk.
- **Shape before:** any page the byte caps admitted was parsed and walked whatever its nesting; a
  bibliography preview returned every record the page held.
- **Shape after:**
  - Every page loads through `src/core/harvest/html_selection.ts` (`loadHtml` / `loadXml`), which
    counts nodes and depth WHILE the tree is built and re-checks them on the finished tree:
    more than `DEDALO_HARVEST_HTML_MAX_NODES` (200 000) nodes or elements nested deeper than
    `DEDALO_HARVEST_HTML_MAX_DEPTH` (128) → `request.invalid_options`, the wire carrying a public
    sentence ("The page has more than N elements…" / "…nests its elements more than N levels
    deep…"), the log-only message naming the bound and its key. Nothing partial is returned.
  - Each loaded page carries a work budget of `DEDALO_HARVEST_HTML_WORK_FACTOR` (32) × its nodes
    (node visits) and × its text characters; `find` / `text` / `html` / `clone` charge it BEFORE the
    work, and the selector engine pays per step while it MATCHES (css-select runs on a charging
    adapter: each parent / children / siblings move costs its nodes). Matching needs the charge of
    its own: css-select 7 matches a plain descendant combinator with an uncached ancestor walk, so
    `.a .b .c d` costs ~depth^steps per candidate — a 37.5 KB numisbids page (115 nested
    `.left.lot` over 5000 `<a>`) held the loop 13.8 s through `.browsetext-top .left .lot a` with
    only the searched subtree charged (review finding, folded the same day); it is now refused in
    ~15 ms. The bound is therefore on WORK, not a claim that every walk is linear: whatever the
    parser or selector, one page costs at most `factor × (nodes, characters)` before it is refused.
    Past it → `request.invalid_options`, "The page is too complex to read…". No parser reaches it
    on a real page (the fixture suites pass at the floor factor 8; a floor covers tiny pages).
  - The parsers read card / record lists OUTERMOST (a card nested in a card is not a second lot —
    so such a page now yields one lot per outermost card, not one per nesting level) and biddr finds
    its "Estimate" label among elements whose whole text is at most 256 characters.
  - bibliography preview_html: `options.html` over `MAX_PREVIEW_HTML_BYTES` (= `HARVEST_DEFAULT_MAX_BYTES`,
    20 MiB, UTF-8) → `request.invalid_options` ("The pasted page is too large to preview; save a single
    journal page.") before any parsing — the twin of numisdata's RCX-007 bound.
  - bibliography preview_html and preview_url return at most `MAX_PUBLICATIONS` (200, what one
    commit_publications batch accepts) publications; the rest are counted in
    `publications_truncated_by` (preview_html now carries the key too; preview_url adds the records
    its pages held over to the listing's own `truncatedBy`).
- **Compatibility:** a real catalogue or OAI page is a few thousand elements, under 40 deep, and
  far under every bound; the client already reads `publications_truncated_by` on both previews. No
  new error code. No fixture or parity gate is affected (pure tool actions, not harvested).
- **Gates:** `test/unit/harvest_html_bounds_native.test.ts` — L (bounds exact at/over, refusal cost
  flat past the bound), W (budget charged before the work), P0 (the findings' repro shapes cost
  linear), P (each parser serves nested markup, linear), M (five real selectors on nesting ×
  candidates pages: the review's probe size refused, growth with N linear), B (byte cap,
  MAX_PUBLICATIONS slice).
