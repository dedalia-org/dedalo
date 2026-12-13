# WC-2026-11-25-publication-host-one-machine-install — the panel's draft row carries the one-machine install block; save_draft and pair_package sentences follow the topology and name First use

- **Date:** 2026-11-25, with the publication-host install-ease work
  (`engineering/PUBLICATION_HOST_SPEC.md` §9.14 *One machine first*, *First use*).
- **Decision:** DEC-12 (gated by `test/unit/publication_host_setup_native.test.ts` — the block,
  its quoting, the dependency step only when missing, `--pair-name`, the one-machine default of
  `propose_draft` — `test/unit/publication_host_widget_native.test.ts` and
  `client/dedalo/test/client/js/test_publication_host_setup.js` — the install block and its Copy,
  First use, the select's default). Amends WC-2026-10-09-publication-host-panel-setup.

## Shape before (PHP)

Nothing: the frozen PHP engine had no publication host. Before this entry (TS):

- `get_value` (root only) `drafts[]` rows were `{name, created_at, draft, state, paired_as,
  kit}`; a one-machine draft was installed from the kit or from a source the operator assembled.
- `save_draft` answered one sentence for both topologies (build the kit, install, pair).
- `pair_package`'s success sentence ended at deleting the package.

## Shape after (TS)

- **`get_value` (root only), `drafts[]` row:** NEW key `install: {source: string, draft_file:
  string, agent_deps: boolean, command: string} | null` (`drafts.ts` `oneMachineInstall`).
  Non-null only for an AWAITING draft listening on `unix` when the install source (this engine's
  project root) could be read. `command` is the block to run as root on this server: the draft
  written to `draft_file` (`/root/<instance>.draft.json`, root-only, through a quoted heredoc);
  when `agent_deps` is false, the agent's production dependencies installed in `source` as the
  engine account with the pinned Bun; then `install.sh <instance> --source <source> --draft
  <draft_file>`, plus `-- --pair-name <name>` when the registry name is not the instance. A
  non-root payload still has no `drafts` key at all.
- **`save_draft` RESPONSE `msg`** (`savedDraftSentence`) depends on the draft's listener: `unix`
  → *OK. Draft '<n>' saved. Run the install block shown under it on this server, as root: the
  host pairs itself during the install (no kit, no package).*; `tls` → *OK. Draft '<n>' saved.
  Build its kit, install the publication host from it, then pair the host with the sealed
  package.* `data` unchanged.
- **`pair_package` RESPONSE `msg`** gains the trailing sentence `FIRST_USE_NEXT` (*Next: First
  use under the draft (media rules, API releases, public check).*). `data` unchanged.
- **`propose_draft`:** a missing or unknown `machines` is one machine (unchanged behaviour, now
  gated); the form's question reads *Where the public website runs*, one machine first.
- **First use** is client-only (`render_new_host.js` `run_first_use`): the existing
  `apply_rules {name}`, `push_apis {hosts: [name]}` and `probe_public {name}`, unchanged in
  request and response. No new action, no new error code.
- **UI labels** (not API wire): new `publication_hosts_install_here`, `_install_here_note`,
  `_kit_fold`, `_first_use`, `_push_apis`; re-worded `publication_hosts_draft_machines`,
  `_draft_machines_one`, `_draft_machines_two` (master + 17 catalogs).

## Reason

One machine is the common case for a small institution, and it needs no kit and no package:
init pairs the host itself. Making the operator assemble a source and a root-only draft by hand
was the hardest step of the path; the panel knows every path and can print the exact block.
After pairing, the operator still had to find three actions in the host row in the right order;
First use chains them, as three bounded requests so none outruns the server's idle timeout.

## Gate reconciliation

No parity gate covers the publication-host channel (TS-only); no fixture changes, no re-harvest.

## Addendum 2026-12-11: install.sh runs as a pinned root-only copy (RCY-117, drafts.ts half)

- The draft row's `install` gains `install_sh_sha256: string | null`. It is the sha256 of the
  tree's `install.sh` that the panel read when it rendered the row
  (`publication_host_setup.ts installScriptPin`, which the C8-F half landed in e7e92fe2c1).
- The `command` no longer runs `sh <tree>/publication/host_agent/deploy/install.sh …`. Its step 3
  is now `(umask 077 && rm -f /root/<instance>.install.sh && cat < <tree install.sh> >
  /root/<instance>.install.sh)`, then ONE last line. That line pipes the pin into `sha256sum -c
  --status`; on a mismatch it removes the copy, prints the refusal and exits 3 in a subshell, so
  nothing runs and the operator's shell stays open. Otherwise it runs `exec sh
  /root/<instance>.install.sh <instance> --source <tree> --draft <file>[ -- --pair-name <name>]`.
  The copy is kept, because install.sh's rerun text names its own `$0`.
- With no pin (install.sh missing, unreadable or not a regular file) the row still has an
  `install` object, but `install_sh_sha256` is null and `command` holds comment lines only. They
  say why and give nothing to run.
- Reason: root ran a file the engine account can write, before install.sh's own staging and
  digest question. Gates: `test/unit/publication_host_setup_native.test.ts` (the exact last line;
  RUN legs: the copy runs as `$0` and is kept 0600; a script rewritten after the pin exits 3 and
  nothing ran; no pin means comments only, including a control character in the tree path) and
  `test/unit/publication_host_widget_native.test.ts` (the row carries the pin and the copy's
  run line). The client renders `command` as before; the new key is informative.

## Addendum 2026-12-12: the root stage is the release archive, checked against its PUBLISHED sha256 (RCX-078)

Supersedes the 2026-12-11 addendum (an interim: the sha256 there was the panel's own reading of
the engine's tree, so the engine vouched for itself). Owner ruling 2026-12-10: the one-machine
block reuses the RCD-04 root-owned stage-and-verify door; root never runs bytes from the engine
tree.

- The draft row's `install` is now exactly `{draft_file: string, release: string, command:
  string} | null`. REMOVED: `source` (root no longer runs or stages the engine's tree),
  `agent_deps` (the dependencies are installed into the verified stage, never in the tree) and
  `install_sh_sha256` (the interim pin). NEW: `release`, this work system's release identity
  (`update/build_stamp.ts RELEASE_IDENTITY.version`): which archive the operator downloads. It is
  a name, never a URL or a sha256.
- `command`: step 1 unchanged (the draft, root-only, quoted heredoc). Step 2 is comment lines
  (the release named, the recipe `UNITS_REFRESH_RECIPE` for `URL` and `SHA`) and ONE last line,
  the installer's new verb (`units_refresh_command.ts publicationHostCommand`):
  `sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --publication-host <instance>
  --draft /root/<instance>.draft.json[ --pair-name <name>]  # <BOOTSTRAP_RULE>`. No line the shell
  runs names the engine's tree or any sha256 the engine computed. The `-- --pair-name` of the old
  install.sh line is now the verb's own `--pair-name`.
- Installer CLI (not engine wire, recorded here because the panel emits it): `--publication-host
  <instance>`, `--draft <file>`, `--pair-name <name>` (install_plan.ts; the verb takes no other
  flag, `--draft`/`--pair-name` refused without it). install.sh refuses an EMPTY `--release` or
  `--release-sha256` (an unset `$URL`/`$SHA`) instead of reading it as "no release". The verb's
  refusal from a non-stage tree is `install.state_conflict` (the RCD-04 stage judge, under its
  own flag); exit 1 refused, 77 not root, else the agent installer's own status.
- Gates: `test/unit/publication_host_verb_native.test.ts` (stage judge, typed refusal, deps into
  the stage with install.sh's cache and the allow-listed env, staged install.sh argv, flags
  alone), `test/unit/publication_host_setup_native.test.ts` (exact wire keys, the only run line
  is the verb, RUN of the whole block with a stand-in `sudo`: URL/SHA verbatim, unset → empty),
  `test/unit/publication_host_widget_native.test.ts`, `test/unit/install_bootstrap_sh.test.ts`
  (empty `--release`/`--release-sha256` legs), `test/unit/operator_sudo_commands_tripwire.test.ts`
  (d5 + door census), `test/unit/install_host_privilege_tripwire.test.ts` (run + closure legs).
  The client renders `command` as before.
- 2026-12-13 (review round 2 #6, RCX-246's class): the verb also takes `--allow-downgrade`
  (install_plan.ts; `ALLOW_DOWNGRADE_ALONE_SENTENCE` now names both root verbs). Without it the
  verb refuses (`install.state_conflict`, before anything runs) a stage older than root's record
  `/var/lib/dedalo-install/publication-host/.release` (release_provenance.ts format and judge,
  ONE per host; `publication-host`, a name no instance can spell), and writes that record once
  the floor passed and the dependencies installed, BEFORE the agent installer (a failed run
  still raises it). The panel's block is
  unchanged (it never adds the flag). Gate: `publication_host_verb_native` "root's release record".
- 2026-12-13 (release identity separation): `release` REMOVED again — the draft row's `install`
  is now exactly `{draft_file: string, command: string} | null`, and step 2's first comment no
  longer names a release ("…of the version this work system runs,"). The publication-hosts widget
  is a DATA-version consumer and reached `RELEASE_IDENTITY` through `loadDefaultSetupDeps`
  (`installSource`); the block's release, `URL` and `SHA` are the operator's, from the release's
  publication (`UNITS_REFRESH_RECIPE`) — the engine fills in nothing of them. The client never
  read `install.release`. Gates: `release_identity_separation_tripwire` (data consumers),
  `publication_host_setup_native` / `publication_host_widget_native` (exact wire keys).
