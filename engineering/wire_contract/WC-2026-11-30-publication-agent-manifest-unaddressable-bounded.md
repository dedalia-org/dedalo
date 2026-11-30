# WC-2026-11-30-publication-agent-manifest-unaddressable-bounded — the agent's `media.manifest` counts unaddressable names and samples them, never lists them whole

- **Date:** 2026-11-30 (W8b review of `cd55f4e7d2^..34e5ab8488`, items #3/#9/#11, on RCX-205
  commit `284b3f283c`).
- **Why:** RCX-205 moved a copy-root leaf outside the shared path grammar (C0/DEL byte,
  backslash, over 1024 bytes) out of `entries` into a new `unaddressable` string list. That list
  had no bound: such leaves never count toward `limit`, so one page named every one the walk met
  before limit + 1 addressable leaves. A root holding hundreds of thousands of them (a
  Windows-sourced sync) grew one page past the engine's 16 MB response cap — the wedge RCX-205 and
  RCX-210 set out to remove — and the agent buffered the whole list. And the engine never reads
  the key, so the names reached nobody.
- **Shape before:** agent `GET /v1/media/manifest` page:
  `{entries, irregular, markers, unaddressable: string[], next}` — every unaddressable path on the
  page's range, unbounded.
- **Shape after:** `unaddressable: {count: number, sample: string[]}` — `count` is the exact
  number of unaddressable leaves on the page's range (each counted on exactly one page: one met
  after the page's last leaf belongs to the next page, unless the walk ended); `sample` is the
  first `UNADDRESSABLE_SAMPLE_MAX` (100) of them in path order, so the field is bounded
  (≤ 100 paths) whatever the root holds. Every page with `count > 0` also writes one journal line
  `[media.manifest] unaddressable {"count":…,"sample":[…]}` (JSON-escaped: a name's C0 bytes
  cannot forge a line), so the operator is told even though the engine does not read the key.
  `entries`, `irregular`, `markers`, `next`, the cursor and `limit` are unchanged.
- **Compatibility:** the engine's `parseMediaManifestPage` drops every key it does not know, so
  an engine of any version reads the new page exactly as the old one. Consuming the key
  (host status / reconcile notice) is the engine half, owned by W7, and must read this shape.
- **Gates:** `publication/host_agent/tests/media_copy.test.ts` — "W8b #9/#11: more unaddressable
  names than the sample cap…" (2·100+7 backslash names: one page carries the exact count, the
  first 100 sorted names and one journal line; every page at limits 1 and 2 stays within the
  byte bound and the per-page counts add up to the total). Mutants red: sample uncapped, count
  tied to the sample, journal line dropped, the past-last tally merged on every page (double
  count). `tests/routes_media.test.ts` pins the empty shape.
