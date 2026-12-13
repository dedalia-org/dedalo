# WC-2026-12-11-publication-agent-media-markers-paged — the engine reads a copy host's `pub/` markers through `media.markers`, paged; every manifest page is asked `markers=0`

- **Date:** 2026-12-11 (RCY-355: the engine side of RCX-210, which had landed on the agent only —
  9597553fdb added `GET /v1/media/markers` and `markers=0`, and said the engine adoption was still
  to do).
- **Decision:** none new — completes RCX-210 as `PUBLICATION_HOST_SPEC` §6 already described it.
- **Shape before:** the engine called `GET /v1/media/manifest?limit=<n>[&cursor=<c>]` only. The
  agent's FIRST page carried every `pub/` marker; `hostMediaMarkers` asked a first page of
  `limit=1` and read its `markers`; every page was read under one 16 MiB response cap sized for
  "a first page that also carries every marker". `/v1/media/markers` was not in the engine's
  route table (`AGENT_PATHS`) and `markers` was not a key its query grammar admitted. Past
  ~0.8–1M published records the first page outgrew 16 MiB: every copy round, deletion
  verification and stray-marker withdrawal of that host failed, on every attempt.
- **Shape after:**
  - **route table** (`transport.ts`): `AGENT_PATHS` + `/v1/media/markers`; query grammar
    `/v1/media/manifest` + `markers: ^0$`; `/v1/media/markers` `{cursor: ^[a-z0-9]+_[0-9]+$ (a
    marker key), limit: ^[1-9][0-9]{0,3}$}`.
  - **manifest** (`agent_client.ts`): EVERY page is asked `markers=0`; a page's `markers` key is
    ignored (`parseMediaManifestPage(body, hostName)` — no `first` flag; the typed page is
    `{entries, irregular, next}`). `collectMediaManifest` returns the FILES `{entries,
    irregular}`. The 16 MiB cap stays, re-derived from one page's worst case (1000 entries +
    irregular paths, JSON-escaped, + the unaddressable sample ≈ 7 MB), never markers.
  - **markers** (`agent_client.ts`): `GET /v1/media/markers?limit=5000[&cursor=<last key>]` →
    `{markers: string[], next: <key> | null}` (`parseMediaMarkersPage`; a 4 MiB cap a page).
    `collectMediaMarkers` walks it under the operator's ceilings
    (`mediaMarkersBounds`: `DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_ENTRIES` as the marker count,
    `…_MAX_CHARS` as key characters, ⌈count / 5000⌉ + 1 pages) and refuses a cursor that does not
    ADVANCE (repeated or earlier — keys are sorted), `publication_host.failed` naming
    `media.markers`. `hostMediaMarkers(name)` = that walk; `hostMediaManifest(name)` = the markers
    walk, then the files walk — same `MediaManifest {entries, irregular, markers}` to its callers
    (media_copy.ts unchanged).
  - **agent**: unchanged (its route and `markers=0` already exist). An agent OLDER than RCX-210
    (no `/v1/media/markers`) answers 404 there: update the agent with the engine (lockstep, as
    every kit).
- **Reason:** a response per page bounded whatever the published-record count; the walk bounded by
  the operator's ceilings like the manifest walk, so a compromised publication host can neither
  loop a reconcile nor fill the work server's memory.
- **Gate reconciliation:** TS-only, no parity gate or fixture. New:
  `test/unit/publication_host_media_markers_native.test.ts` (a scripted agent holding ~1.2M
  markers, > 16 MiB as one list, converges through the real door — `hostMediaMarkers` and
  `hostMediaManifest` return every key, every manifest page asked `markers=0`, and the scripted
  agent answers a manifest WITHOUT `markers=0` with every marker, so dropping it is red on the
  cap; repeated / earlier cursor refused; pages / count ceilings; grammar). Updated:
  `publication_host_media_manifest_native` (page shape, files-only collect),
  `test/helpers/publication_host_manifest_flood.ts`, `test/helpers/media_copy_mock_agent.ts`
  (serves `media.markers` and honours `markers=0`, as the agent does).
