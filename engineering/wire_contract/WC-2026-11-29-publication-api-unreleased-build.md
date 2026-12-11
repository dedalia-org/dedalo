# WC-2026-11-29-publication-api-unreleased-build — a work system with no verified release pushes an UNRELEASED BUILD of its own tree, marked in the id, the panel and on the host

- **Date:** 2026-11-29 (install campaign C5, S1 Ubuntu 24.04 + S2 Debian 13, finding F3/F11:
  a work system installed from a git checkout could never serve the Publication APIs — First use
  › Push API releases refused `no_verified_release`, v2 health 503, v1 404, and nothing said so
  before First use).
- **Decision:** owner ruling 2026-11-29 — with no verified release the work system BUILDS the API
  bundle from its own tree, stamps the digest of exactly what it built, and marks it "unreleased
  build" in the panel and on the host. A verified release is still used whenever there is one;
  the verified path is unchanged.
- **Shape before:** one id grammar, `<version>_<digest7>` (digest = the install stamp's archive
  sha256). No install digest → `publicationReleaseId` threw `no_verified_release`; the reconcile
  target was `{releaseId: null, refused: 'no_verified_release'}`; `push_apis` answered `data:
  false`, `Error. Nothing was pushed: this engine tree has no verified Publication API release
  (no_verified_release).`; the lockstep panel `{engine_release, refused, checked_at, rows}` showed
  `Push refused …: no_verified_release. Fix the tree and push again`.
- **Shape after:**
  - **two disjoint id grammars** (`src/core/publication_host/release_id.ts`, the one engine
    spelling): verified `^\d+(\.\d+){1,3}_[0-9a-f]{7}$` (unchanged), unreleased
    `^\d+(\.\d+){1,3}_[0-9a-f]{7}-unreleased$`. The suffix is not hex, so neither kind reads as
    the other. A kind is only ever READ FROM THE ID (`releaseKindOfId`), never trusted beside it.
  - **the digest** (`unreleased_build.ts`): `sha256("dedalo-publication-api-unreleased-build/1\n"`
    + per file, in path order, `<tree path> NUL <sha256 of its bytes> "\n")` over the census of
    `publication/server_api/**` as it stands on disk — the manifest writer's own walk and
    tolerance rule (`publication_manifest.ts censusPublicationTree`), so the file set is the one a
    release manifests (no `.env`, no `server_config_api.php`, no `node_modules`). The census IS
    the build's manifest: the packer re-hashes every file it reads against it, so a file edited
    between census and pack is `drift` (named, no bundle left). One id names the whole API tree
    (v1 + v2), as a verified id names a whole archive. v2's `node_modules` are covered through the
    censused `bun.lock` (every package a registry integrity hash), not hashed in; file modes are
    not in the digest (nor in the verified manifest).
  - **when**: only when the PROCESS has no install digest AND the tree on disk has no install
    stamp. A stamped tree under a digest-less process (an update awaiting its restart) is
    `digest_mismatch`. A process WITH a digest never takes this road: `drift`,
    `missing_manifest`, `digest_mismatch` refuse exactly as before — "unreleased" is never a
    fallback for a verified release that failed its checks.
  - **the dirty-tree rule: BUILT, not refused.** There is no git in the rule. An unreleased build
    is defined by the bytes on disk; uncommitted changes are part of the tree the work system
    runs, they change the digest, and they ship under it. Reasoning: (1) without a verified
    release there is no reference a "clean" tree could be compared against — a commit is not a
    review, and HEAD is no more trusted than the working tree by anything the host can check;
    (2) the id already tells the truth about the bytes (two different trees can never share a
    digest by construction), which is the property a refusal would be protecting; (3) a runtime
    `git` dependency would make the answer depend on a tool installs lack and on spawning it from
    the request path. What a dirty tree must not do is ship SILENTLY — hence the mark and the
    caller rule below.
  - **who may push one**: `ReconcileApisOptions.allowUnreleased` (default false). Only the
    root-only `publication_hosts.push_apis` action sets it. Every other APPLY round (the
    confirmed-boot hook, any future caller) is refused whole before any agent is dialled —
    `refused: 'unreleased_needs_root_push'`, judged by the id's grammar as well as the target's
    kind. A dry round is never refused (it reports the lag).
  - **reports**: `ApiReconcileReport.kind: 'verified' | 'unreleased' | null` (null = no host
    selected); `TargetRelease.kind`; an unreleased census refusal is `refused: 'unreleased:
    <reason>[: paths]'` (`digest_mismatch` | `not_regular_file` | `empty_api`). A tree that
    changes between the round's census and the build fails that host×API with
    `bundle_refused:drift` (nothing sent).
  - **`push_apis` sentences**: `OK. Unreleased build <id> (built from this work system's own
    tree; it has no verified release) is current on N publication host(s).` / `OK. Verified
    release <id> is current on …` (was `OK. Release <id> …`); refused: `Error. Nothing was pushed:
    this work system has no verified release, and the unreleased build of its own tree was
    refused (<reason>).`
  - **panel** (`get_value.api_lockstep`): `+ release_kind: 'verified' | 'unreleased'` — ALWAYS
    present, read from the install stamp before any round hashed anything; rows `+ engine_kind`,
    `+ host_kind` (the kind each id spells, null for none). The client says the kind in the
    release block, in the "New publication host" block (above the drafts and the Propose form),
    in the push confirm and in the First use confirm; a marked id is shown as `unreleased build
    <id>`; the refused line of an unreleased build no longer says "Fix the tree".
  - **agent** (`publication/host_agent/src/releases/store.ts`): `RELEASE_ID` is the union
    `^\d+(\.\d+){1,3}_[0-9a-f]{7}(-unreleased)?$` (`provision/fapolicyd_trust.ts
    TRUST_RELEASE_ID` equal). The marked id is the release directory name, the `current`
    target and what `/v1/status` `apis[api].current|previous` reports — unchanged shape, so the
    host reports an unreleased build only as its marked id. The install audit detail gains
    `kind`. `X-Release-Id` refusal text names both forms. Nothing else in the agent changed: the
    bundle sha256, the reserved paths, the lint, the scratch boot and the trust derivation apply
    to both kinds alike. An agent older than this entry refuses a marked id
    (`release_id_invalid`): update the agent before pushing an unreleased build.
  - **build cache**: `<backupRoot>/.pubapi_build/<id>/` for both kinds; the prune keeps the
    newest 3 release dirs whatever their kind.
- **Not changed:** the kit (`build_kit`) still refuses `no_verified_release` on a checkout and
  names `bun run hostagent:pack`.
- **Reason:** the publication host executes this code, so the id it holds must say what the
  bytes are. A checkout has no verified release to name; refusing left the APIs unserved with no
  route out on a supported OS, and inventing a verified-looking id would have lied. The marked
  id is the honest third option.
- **Gate reconciliation:** TS-only; no parity gate or fixture touched (no re-harvest). New:
  `test/unit/publication_host_unreleased_build_native.test.ts` (digest re-derived in the test
  from the files the agent's own reader extracts; grammars disjoint and equal to the agent's;
  tamper at pack time, in the cache, a link in the tree; verified path unchanged; the caller
  rule; panel + sentences; this checkout through the production deps). Agent:
  `tests/release_install.test.ts` (marked id installed, reported, audited; tampered body
  refused; look-alike marks refused), `tests/release_store.test.ts`. Updated:
  `publication_host_api_reconcile`, `publication_host_push_apis_widget`,
  `publication_host_api_bundles_native` (digest-less process over a stamped tree =
  `digest_mismatch`), `publication_host_host_status_native`, `publication_host_widget_native`;
  client `test_publication_api_lockstep.js`, `test_publication_host_setup.js`;
  `scripts/publication_host_engine_drill.ts` (the live-checkout row now reads the panel's
  `release_kind`).

## Addendum 2026-11-29 — the kit follows the same decision; a host on a marked id is a WARN

Owner decision (same day): the panel's kit is built from a checkout too, as an unreleased build,
marked the same way; and the per-host API check of a marked id is a warning, never ok. This
supersedes the "Not changed: the kit" clause above.

- **kit source** (`kit_build.ts`): a process with no install digest over a tree with no install
  stamp builds the kit from the census of exactly what the kit ships — `publication/host_agent/**`
  minus the kit's test material (`KIT_AGENT_EXCLUDES`), the Bun pin files, and the
  `SOURCE_MANIFEST` single files this draft carries (the v1 sample only for a draft that serves
  v1). Digest: the same formula as the API build under its own domain
  (`dedalo-publication-host-kit-unreleased-build/1`), so a kit id is never an API id of the same
  bytes; id `<version>_<digest7>-unreleased`. The census is the build's manifest: every file is
  re-hashed against it when read (`drift`, named, no kit left). The kit's `node_modules` are
  covered through the censused `bun.lock`, as for v2. A stamped tree under a digest-less process
  is `digest_mismatch` (was `no_verified_release`). A process WITH a digest is unchanged.
  The id depends on the draft's API set, because the file set does.
- **the caller rule**: `buildPanelKit(name, draft, seams, { allowUnreleased })`, default false →
  `KitBuildError('unreleased_not_allowed')`, nothing created. Only the root-only `build_kit`
  action sets it. Dirty tree: built, as for the API bundles, for the same reasons.
- **the mark in the kit**: a top-level file `UNRELEASED_BUILD` (`kit.ts KIT_UNRELEASED_NAME`;
  one line, the kit's id), so the kit's `MANIFEST` carries `<sha256>  UNRELEASED_BUILD`. The
  kit format line and `verify_kit` are unchanged (the mark is one more listed file: unlisted or
  altered, the kit is refused like any other). `install.sh` gains `KIT_UNRELEASED_NAME` and
  `kit_unreleased_notice`, called right after `verify_kit`: `kit <file>: UNRELEASED BUILD <id>
  (built by a work system with no verified release, from its own files)`, the id through a
  closed character set. A verified kit carries no such file.
- **panel**: a draft row's `kit` gains `kind: 'verified' | 'unreleased'`; the client shows
  `Kit release: unreleased build <id>`; `build_kit` answers `OK. Kit <file> built for UNRELEASED
  BUILD <id> (this work system's own tree; it has no verified release): sha256 …`. New refusal
  sentence `unreleased_not_allowed`; `no_verified_release` now means the tree can name no build
  at all.
- **cache**: `cachedPanelKit` censuses the kit source (about a hundred small files) to name
  "this" build — a kit of an earlier state of the tree is not offered for download;
  `removePanelKit` removes the draft's kit of EVERY cached unreleased build, hashing nothing.
- **host check** (`host_status.ts apiCheck`): a host whose current id is marked reads
  `api_v1|api_v2` **`warn`**, detail `unreleased build <id>` (was `ok`, detail the bare id). A
  verified id is unchanged.
- **Gate reconciliation:** TS-only, no parity gate or fixture. New:
  `test/unit/publication_host_unreleased_kit_native.test.ts` (digest re-derived from the source
  the kit carries, v2-only and v1; the mark and its MANIFEST line; the caller rule; drift during
  the build; cache and removal; a verified kit carries no mark). Agent:
  `tests/init_install_kit.test.ts` (the mark held to the MANIFEST; the notice; its character
  set). Updated: `publication_host_host_status_native` (warn), `publication_host_setup_native`
  (digest-less process over a stamped tree = `digest_mismatch`), client
  `test_publication_host_setup.js`.

## Addendum 2026-11-30 — the zero-dependency respelling of the grammar is gone

`provision/fapolicyd_trust.ts TRUST_RELEASE_ID` no longer exists (the fapolicyd trust set was
retired: `WC-2026-11-30-publication-host-fapolicyd-rules`). The agent's grammar has ONE spelling,
`releases/store.ts RELEASE_ID`; `test/unit/publication_host_unreleased_build_native.test.ts`
reads it from that file's source and holds it equal to the engine's union. "The trust derivation"
in the entry above no longer applies to either kind: nothing is trusted per release.

## Addendum 2026-12-11 — no secret ever ships: one policy for the bundles and the kit (RCY-256)

The "Shape after" line above — the census's file set is "the one a release manifests (no `.env`,
no `server_config_api.php`, no `node_modules`)" — is true of the TOLERANCE RULE only, and that rule
matches EXACT basenames (`publication_manifest.ts PUBLICATION_TREE_TOLERATED`, bound to the ignore
files). A verified release never meets anything else (its tree is a git archive); an unreleased
build ships the tree as it stands, so `v2/.env.bak`, `.env.development`, a
`server_config_api.php.orig` beside the live v1 config or a key left in the tree were censused,
packed and installed on the publication host. The kit door refused such files; the bundle door did
not.

- **one policy** (`src/core/publication_host/secret_policy.ts`), applied to every byte the engine
  ships to a publication host: the kit (`kitProblems`, both builders) and the Publication API
  bundles, on BOTH roads (verified and unreleased). By NAME (the last path segment): the kit's
  credential names (`isSecretPath`: `.env.*`, `*.pem|key|p12|pfx|jks`, `id_rsa*`…, `credentials`,
  `SERVICE_TOKEN`), plus any env file (`.env…`) but `.env.example`, plus any name starting
  `server_config_api` (every copy of the v1 operator config; the tracked
  `sample.server_config_api.php` does not). By CONTENT: a PEM private key with a body.
- **bundles**: names are judged over the manifest's files before anything is packed (after the
  agent-reserved check: `.env.local` stays `reserved_path`), then over v2's installed
  `node_modules`; content as the packer reads each file (tree file or dependency).
  New refusal reason **`secret`** (`ApiBundleReason`): `Publication API bundle refused (secret):
  <every file named> — a file named like a credential or holding a private key is never shipped
  to a publication host (secret_policy.ts): move it out of the tree`; a content refusal names its
  one file and says `holds a PEM private key`. No bundle is left. On the panel/report it surfaces
  as `bundle_refused:secret` (api_reconcile's existing `bundle_refused:<reason>` grammar).
- **kit**: the same names; the kit now also refuses `.env~`/`.envrc`-style names and
  `server_config_api*` copies (it carried neither before; nothing tracked is affected).
- **cache**: the bundle sidecar is `version: 2`; a bundle packed before the policy (version 1) is
  never served from the cache — it is rebuilt, under the policy.
- **Gate reconciliation:** TS-only, no parity gate or fixture. New:
  `test/unit/publication_host_shipped_secret_native.test.ts` (unreleased census with `v2/.env.bak`,
  v1 config copies, a PEM under an innocent name, deps by name and content — each refused
  `secret`, named, no bundle; the verified road; a version-1 cache entry never served; the kit's
  same names; a clean tree still ships `.env.example` and the sample, never `.env`).
