# WC-2026-11-30-publication-host-nothing-published — a host nothing was published to yet is not blocked

- **Date:** 2026-11-30 (install campaign C7, HEAD 165b1f6a95, all four runs: a fresh one-machine
  host showed `MEDIA MOUNT BLOCKED pub_unreadable` and "run init again", while init reported
  `account.media_access` right. The agent's probe: `.publication/pub cannot be listed (ENOENT)`).
- **Why:** `.publication/pub` has one writer, which makes it with the first marker: this work
  system's diffusion in `shared` mode (`media_index.ts`), the agent in `copy` mode. Before the
  first publication it does not exist. That is a state, not a fault.
- **Shape before:**
  - agent `media.probe` / `status.media`, shared mode, `pub/` absent: `pub_readable: false`,
    `pub_markers: null`, a `problems[]` line `… cannot be listed (ENOENT) …` (copy mode already
    answered `true` / `0`);
  - panel row check `{id: "media_mount", state: "ok", detail: "<count>"}` for a shared host,
    `"0"` included.
- **Shape after:**
  - agent, every mode, `pub/` absent below a root that is a directory: `pub_readable: true`,
    `pub_markers: 0`, no problem line. Any other errno is unchanged (`false`, `null`, the line);
  - panel: `{id: "media_mount", state: "ok", detail: "nothing_published_yet"}` when a shared
    host lists its store and counts no marker; `detail: "<count>"` from the first marker on;
    `blocked` / `pub_unreadable` only for a store the agent cannot list.
- **Compatibility:** an agent installed before this change still answers `pub_readable: false`
  for an absent `pub/`, and its row stays `blocked` until the agent's code is updated (init
  re-run from the new source). No check id, state name or registry field changes.
- **Gates:** `publication/host_agent/tests/media_probe.test.ts` (ENOENT in both modes; EACCES,
  ENOTDIR, EIO stay problems), `test/unit/publication_host_host_status_native.test.ts` (the
  row).
