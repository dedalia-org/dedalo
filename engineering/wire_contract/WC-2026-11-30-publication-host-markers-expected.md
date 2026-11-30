# WC-2026-11-30-publication-host-markers-expected — "nothing published yet" is the work system's to say

- **Date:** 2026-11-30 (review of `165b1f6a95..febefad040`, finding F3, on
  WC-2026-11-30-publication-host-nothing-published of the same day).
- **Why:** since that entry a shared host whose `.publication/pub` is absent reads `media_mount`
  *OK* `nothing_published_yet`. An UNMOUNTED shared export answers exactly that: the mountpoint
  directory stays there, empty, so the root is `present`, `pub/` is ENOENT, zero markers. So does
  a wrong `media.root`. The panel said OK while every published file answered 404. The agent
  cannot tell the three apart; the work system can — the store a shared host reads is its own.
- **Shape before:**
  - agent `media.probe` / `status.media`: `mode`, `root`, `present`, `read_only`,
    `pub_readable`, `pub_markers`, `web_traversable`, `problems`;
  - panel: `{id: "media_mount", state: "ok", detail: "nothing_published_yet"}` whenever a shared
    host counted no marker.
- **Shape after:**
  - agent: two more fields, both `boolean | null` (`null` = not measured: mode `none`, root
    absent, or it could not be read): `publication_dir` — `<root>/.publication` is a directory;
    `own_filesystem` — the root is on another device (`st_dev`) than its parent directory.
    The agent judges neither and adds no `problems[]` line for them;
  - panel, shared host, no marker counted, against the work system's own store
    (`<media>/.publication`: is it there, and how many regular files `pub/` holds):
    - the work system has n > 0 markers: `blocked`, `no_markers_of_<n>:<cause>`;
    - it has none, its `.publication` is there, and the host reports `publication_dir: false`:
      `blocked`, `store_not_seen:<cause>`;
    - its own `pub/` exists and could not be listed: `unknown`, `work_store_unreadable`;
    - otherwise (it published nothing and the host sees nothing): `ok`,
      `nothing_published_yet`.
    `<cause>`: `root_not_a_mount` (`own_filesystem: false`), `mount_without_the_store`
    (`true`), `mount_unknown` (`null`).
  - the widget's `probe` action returns the two fields with the others.
- **Compatibility:** none carried. The engine requires both fields (`agent_client.ts
  isMediaProbe`), as it does `web_traversable`: a status from an agent installed before this
  change is unreadable until the agent's code is updated (init re-run from the new source).
  Engine and agent ship from one tree. No check id or state name changes; copy and `none` hosts
  are unaffected.
- **Gates:** `publication/host_agent/tests/media_probe.test.ts` (the two facts, measured and
  unmeasured), `test/unit/publication_host_probe_client.test.ts` (the shape guard),
  `test/unit/publication_host_host_status_native.test.ts` (every row of the table above),
  `test/unit/media_protection.test.ts` (`markerStoreFacts`),
  `test/unit/publication_host_widget_native.test.ts` (read once per panel; a failed read is
  `unknown`, never a blank panel).
