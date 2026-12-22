# WC-2026-11-28-units-refresh-verb — every operator re-render command is the installer's `--refresh-units` verb; root never runs a file of the instance folder

- **Date:** 2026-11-28 (RC delta audit RCD-04).
- **Decision:** owner ruling 2026-11-28, OPTION 1 — the installer's contract "installs, does not
  maintain" is AMENDED by one maintenance verb. F2/Q4 law: root never runs a file the service user
  can replace; the instance folder (tree, `.env`, install stamp) is the service user's.
- **Shape before:** every engine-emitted re-render offer was
  `sudo <bun> run <tree>/scripts/ops/host_units_refresh.ts --instance <i>` — root executing a script
  of the instance's own (service-user-writable) tree. Emitters: the writable-roots manifest's
  `refresh` (written by the render, echoed verbatim by the boot refusal and by the update run's
  `host_units` offer/detail), the `legacy` offer, the runtime step's re-stage line, the sibling
  remedy (`no_command` when the sibling's tree lacked the script). The closing To-do's salt read was
  `sudo grep ^DEDALO_SALT_STRING= <private>/.env`.
- **Shape after:**
  - **the verb** (one spelling, `src/config/units_refresh_command.ts`):
    `sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --route production --instance <i> --refresh-units`,
    with the recipe `UNITS_REFRESH_RECIPE` (URL = the release archive of the version the instance
    runs, from the official code server; SHA from its published `.sha256`, compared with the GitHub
    release listing; `install.sh` a downloaded copy, never one inside the instance folder).
    `"$URL"` / `"$SHA"` are shell variables, never pre-filled: the engine's own inputs are
    service-user-writable, so it must not choose root's archive.
  - **the run** (`host/production/refresh_units_verb.ts`): only from a stage install.sh verified and
    extracted as root — `realpath` = the path, under `/var/lib/dedalo-install/release/<64 hex>/tree`,
    every stage dir a real directory owned by root (uid 0), not group/other-writable; the stage's
    `build_info.txt` must be the instance tree's release (both named on refusal). Then it renders
    the units from the STAGE (templates judged by the stage's ledger, the sibling law unchanged),
    re-stages every `ROOT_RUN_SCRIPTS` copy into `/opt/dedalo/instances/<i>/bin/` from the stage, one
    `daemon-reload`, and stops. Every refusal precedes every write and every systemctl.
  - **the flag** (`install_plan.ts`): `--refresh-units` takes exactly `--route production --instance
    <i>` and nothing else; not root → exit 77; refused → exit 1 with the recipe.
  - **the manifest's `refresh`** (`dedalo-writable-roots.json`, `format` stays 1) now holds the verb
    and is INFORMATIONAL: the boot refusal (`writable_roots.ts`) and the update run's `host_units`
    (`differs` / `manifest_predates_plan` / `legacy` / `manifest_unreadable` — `offer` and detail)
    DERIVE the command from the manifest's `instance` (an unreadable manifest or a non-instance name
    → the literal `<i>`), never echo `refresh` — a pre-RCD-04 manifest names the in-tree script.
    Details end with the recipe clause.
  - **the sibling verdict** (`units.ts siblingTreeVerdict`): `no_command` is gone; a sibling is
    judged by its `build_info.txt` sha alone (`same_release` / `other_release` / `unknown`, a missing
    tree `unknown`).
  - **removed:** `scripts/ops/host_units_refresh.ts`.
  - **the salt read** (closing To-do, ✖ block, hint lines): `sudo -u <service user> grep
    ^DEDALO_SALT_STRING= <private>/.env`.
- **Supersedes:** the `offer`/`refresh` spellings of WC-2026-10-30-update-run (§ host_units and the
  2026-11-14 addendum's `no_command`) and the `<refresh>` echo of WC-2026-11-28-writable-roots-remedy;
  their classes, states and sentences otherwise stand.
- **Gate reconciliation:** TS-only; no parity gate or fixture touched (no re-harvest). New gates:
  `operator_sudo_commands_tripwire` (every emitted `sudo` command measured from the real emitters
  resolves nowhere inside an instance folder as root; every re-render offer IS the verb; census of
  `sudo` emitters) and `refresh_units_verb_native` (each stage refusal before any write, the run,
  the flag, the CLI wiring). Updated: `install_state_boot`, `update_run_state_machine_native`,
  `update_cli_native`, `install_host_steps_native`, `install_host_render_tripwire`,
  `install_production_docs_native` (D3 salt command).
- **Addendum (2026-11-28, adversarial review of db7048102a):**
  - **the run lock:** the verb takes the instance's installer run lock (`install.lock` in
    `/var/lib/dedalo-install/<i>/`, holder `mode: 'refresh_units'` — `LockMode` widens `RunMode`
    for the lock only) after the stage check, before the record read; another live run → refused
    `install.state_conflict` "another install is running (pid …) — nothing was written; run
    --refresh-units again when it ends". Released in a `finally`.
  - **`unknown` release:** a stage or instance tree whose build stamp is absent or a checkout
    placeholder is refused like another release (`no build stamp` named) — now gated.
  - **the stage modes:** install.sh `stage_release` makes `<cache>/release` 0700 and strips
    group/other write from the extracted tree (`chmod -R go-w`): the stage the verb judges is the
    one install.sh guarantees under any umask (before: a 0002 umask left `release/` and the
    archive's directories 0775 → every run refused).
  - **a manifest instance that is no instance name** → `host_units` state `manifest_unreadable`
    (`reason: its instance '<x>' is not an instance name`, said, no offer) — before: an offer
    carrying the `<i>` placeholder (a shell input redirection when pasted).
  - **the root process's closure:** the verb no longer imports `src/core/install/writable_roots.ts`
    (which loads `src/config/config.ts`): `pathUnderRoot` from the installer's own
    `host/systemd/render.ts`; `install_host_privilege_tripwire` runs the real `--refresh-units`
    entry under its module dump.
  - **operator docs + deploy headers:** every root `install`/`cp` of `deploy/*` (the hand layout in
    `docs/install/upgrading.md`, `manual_install.md`'s single-unit set, `engineering/PRODUCTION.md`,
    the deploy/*.sh / *.service usage headers) copies from `$SRC`, the root-owned release copy
    verified as in manual_install `host_runtime` — never from the instance's tree (before: `cd
    <instance dir>/master_dedalo` then `sudo install deploy/…`, the same escalation class). The
    salt read in installer_reference and `.bun-version` in bun_runtime run as the service user.
  - **the gate** (`operator_sudo_commands_tripwire`) judges RELATIVE operands against the `cd`
    before them (`\` continuations joined; none said → an offence), the hand layout's spellings,
    `engineering/TRIPWIRES.md`, every deploy/ file and install.sh; named docs exemptions with reasons.
- **Addendum 2 (2026-11-28, second review of e35b3cd497):** the verb's lock says what it reclaims
  (a stale or unreadable lock: `note`/`⚠` lines, as the installer prints them); its release on a
  refusal while held is gated. Gates only otherwise: the root closure of `--refresh-units` is
  walked (no forbidden module, no computed import); the docs/deploy judge is an allowlist with
  derived instance folders and exact-command exemptions.
- **Addendum 3 (2026-11-28, third review of 32c90b3d79):** gates only — the CLI's own lock
  notes are measured on stdout/stderr through `realDeps`; the stage-then-lock order by a lock spy;
  the docs/deploy judge covers every account-writable place (the render's writable roots, the
  manual's layout tables — an account-owned parent included) and trusts `$SRC` / `ROOT_BIN_DIR`
  only through their judged bindings. Two root commands newly seen are exempted by exact text with
  reasons (the v6 migration's `chown -R` of the media root; the account-removal `find` inspection).
- **Addendum 4 (2026-11-28, fourth review of 764e352b3b):** gates only — a safe root's binding is
  judged structurally: the value is the one shell word the shell binds, and every path operand in
  it goes through the same operand judge (`SRC=/home/x # from $REL` and `SRC=/opt/a; ls "$REL"` red);
  the manual's layout rows fail closed (a renamed label throws, never a narrower judged set).
- **Addendum 5 (2026-11-28, fifth review of 77b2663a8b):** gates only — the structural binding
  judge is replaced by an EXACT ALLOWLIST of binding spellings (the manual's forms, blank-folded,
  stale entry red; any other spelling of `SRC`/`REL`/`ROOT_BIN_DIR`/REL's `I` red, sound or not); a
  safe-rooted sudo operand refuses `..` and any further expansion; bare `cd` / `popd` move the
  judged directory off the safe root.
- **Addendum 6 (2026-11-28, sixth review of e17c8812a6):** the docs gate keeps two rules and no
  shell model. Rule A: a root operand is absolute or literally `$SRC/…` / `$ROOT_BIN_DIR/…`, and a
  relative one is red whatever `cd` precedes it. Rule B: every occurrence of the word
  `SRC` / `REL` / `ROOT_BIN_DIR` is a plain read or part of an exact listed binding. The pages name
  `"$SRC"/deploy/…` instead of `cd "$SRC"`. The manual's hand-over directory is fixed
  (`/var/lib/dedalo-install/release-by-hand`, emptied first: one hand install at a time).
  **BREAKING for the manual path:** the single-unit templates (`deploy/*.service`) spell the root
  bin directory `@ROOT_BIN_DIR@`. A hand render needs the new
  `-e "s|@ROOT_BIN_DIR@|$ROOT_BIN_DIR|g"`, and an unrendered `@…@` is red. Installed hosts are
  unaffected: their units carry the substituted path, and only the templates changed. The
  installer's templates (`deploy/systemd/`) are untouched.
- **Addendum 7 (2026-11-28, seventh review of ab12110a4d):** gates + one manual line. Rules A and
  B read ONE corpus (`test/helpers/operator_text_corpus.ts`: docs/, deploy/, PRODUCTION.md,
  TRIPWIRES.md; binary files dropped once by a shared `isText`): a text outside it — install.sh,
  an emitted line that is not a byte-identical corpus copy — trusts no safe root. The E2 render
  parses and runs the manual's own sed expressions. The manual's unit block gains a post-render
  check: each unit's `Exec` programs through `test -x`, which also catches a unit rendered by the
  pre-addendum-6 whole-word expression (`@/opt/dedalo/bin@/bun`, missed by the `grep`).
- **Addendum 8 (2026-11-28, seventh review #2):** rule A judges EVERY operand of a root command,
  a bare word included; only an exact per-program grammar (`PROGRAM_GRAMMARS`) makes a word a
  name, and a program that resolves its file in the working directory must name it (`make -C`,
  `bun --cwd`). The pages name root's files absolutely: the site builder's provisioner runs from a
  root-owned copy (`/opt/dedalo/provision/site_builder`, copied from the verified `$SRC`, deps
  installed as root) through `bun run --cwd`; the Publication API v2 standalone mode from a
  root-owned `/opt/dedalo/publication_api_v2`; the H.264 module builds in a root-owned
  `/usr/local/src/…` through `make -C`; cosign downloads into a root-owned dir; a CA certificate and
  the media-rules source are named by absolute paths; prose `sudo` is backticked.
- **Addendum 9 (2026-11-28, owner decision on the bootstrap spelling, "keep as-is, exempt"):**
  `sudo sh install.sh …` stays RELATIVE, as approved; rule A exempts each spelling EXACT
  (`BOOTSTRAP_SPELLINGS`, and the verb refusal's `BOOTSTRAP_REFUSAL`): a new or altered spelling is
  red, a listed one no text holds is red. Every text holding one (the pages, install.sh, the verb
  refusal) also states the rule: "`install.sh` is a copy you downloaded, never the one inside the
  instance folder." — the refusal text gains that sentence. **OWNER-ACCEPTED RISK:** a relative
  `install.sh` resolves in the operator's working directory; an operator who runs it from inside
  an instance tree runs, as root, a file the service user can write. No gate can prevent that
  from a page; the prose rule carries it.
- **Addendum 10 (2026-11-28, eighth review of 475e6afc01):** RULE C — root never runs an inline
  script (a shell's `-c`/`-s`/stdin, an interpreter's inline code or piped stdin, `eval`, sudo's
  `-s`/`-i` with a command): red whatever the script says, so the unquoted cutter can hide
  nothing. The Bun runtime upgrade on a hand-built host downloads the installer into a root-owned
  folder and runs that file (before: `curl … | sudo … bash -s`). The engine's own bootstrap lines
  (the boot refusals, the not-root refusals of the installer, the TUI and the verb, the verb's flag
  rule, the answers-file next steps) now end with the bootstrap rule sentence
  (`BOOTSTRAP_RULE`, one constant), and the gate judges those runtime strings exactly. The manual's
  executable check is judged against what its install line places. The v6 group fix in
  troubleshooting names no installer default: it hands this host's own folders over, as the
  migration's Phase E shows.
- **Addendum 11 (2026-11-28, ninth review of bc336d5063):** ONE DOOR for the installer's
  spelling — `src/config/units_refresh_command.ts` holds the only literal `sh install.sh`;
  `bootstrapCommand` / `bootstrapMention` (production: always with `BOOTSTRAP_RULE`),
  `installerCommand`, `routeInstallerCommand` build every line. The failed-run hint's resume/abort
  lines (`hostCommand`, was `hostCommandPrefix`), the TUI's entry command (`entryCommand`, was
  `ENTRY_COMMAND`), the kept-answers command and the catalog's prose route through it, so a
  production resume/abort/kept line now carries the rule (`… --resume  # <rule>`). Gate: a Babel
  census of every string literal and template part under src/, scripts/, tools/ and the client
  (plus install.sh's own lines) — the spelling outside the door is red, except the
  publication-agent kit's own install.sh (exact per file); outcome legs drive a failed production
  run and the kept-answers command through the exact-spelling judgement. RULE C is now an
  ALLOWLIST: a closed set of sudo options (`-u`, `--preserve-env=`), a program table (exact
  names or paths, each with its grammar, stale-checked), refused options (`find -exec…`),
  interpreters without short options, and a root shell that runs only a `$SRC/…` script with no
  option and no stdin (a downloaded script under /usr/local/src is red); `sudo` is found after
  `|`, `;`, `&` too. Upgrading's Bun step is now a link to the one verified recipe
  (`bun_runtime.md`, sha256-checked binary), no second recipe. **OPEN, owner-visible:** the hand
  install and the runtime update run in one `sudo -i` root shell, whose lines this gate cannot
  see; the fix chosen is per-line `sudo` (a line the gate cannot see then runs as the operator,
  never root — fail closed by construction) plus a census of those pages' `$DIR`/`$BIN`
  bindings. Until that rewrite lands the two pages carry a page-scoped, named, stale-checked
  `ROOT_SHELL_PAGES` exemption; any other `sudo -i` is red.
- **Addendum 12 (2026-11-28, tenth review of 01621ed9d4):** THE VERB IS A BOOTSTRAP LINE.
  `unitsRefreshCommand` now returns it with the rule as its trailing shell comment
  (`… --refresh-units  # <rule>`), so every printing carries it: the manifest's `refresh`, the
  update run's offer, a sibling blocker's `refresh`. The sibling remedies, the deferred-template
  note and the root-scripts note use `unitsRefreshClause`, the verb plus the recipe that ends with
  the rule. `unitsRefreshClauseOf` turns an offered line into a clause without repeating the rule.
  The gate reds the verb without the rule in a page or an emitted text. A manifest written before
  this addendum differs by those bytes, so the sibling law calls it stale until it is re-rendered.
  The emitter set is DERIVED from the door: its exported root names (the declarations that reach
  a `sudo ` literal), their direct callers under the emitter roots (aliases followed), and one hop
  through a caller's exported wrapper functions. The census is exact per file and name, and each
  file must be registered by a leg that judged what it printed. The literal census folds `+`
  chains, template expressions, same-file `const` strings and `[…].join()` before matching, and
  walks the label catalogs too: the master catalog, every language catalog and every tool's
  `register.json`, with `publication_hosts_kit_next` (the kit's own installer) exempt per key.
  Rule C: stdin to an interpreter or a shell is red whatever its operands, and so are a `-`,
  `/dev/stdin`, `/dev/fd/0` or `/proc/self/fd/0` operand. A doc placeholder (`<instance>`) is
  no redirection, and in a markdown table row a bare `|` is a cell border, not a pipe.
  `bun_runtime.md` is rewritten to per-line `sudo` with absolute, root-owned paths. Its checksum
  table moved from `mktemp` into the root-owned pin folder, and `PIN` is typed and checked
  against the archive, never read from it unverified. The page left `ROOT_SHELL_PAGES`.
  **OPEN residual, owner-visible:** `manual_install.md` still runs in one `sudo -i` root shell,
  and 48 links from other pages hand work into it. They are listed EXACT as
  `ROOT_SHELL_DELEGATIONS`, so a new delegation into a root-shell page is red. The page's
  per-line rewrite (a separate task) empties the list.
- **Addendum 13 (2026-11-28, eleventh review of 839df6ff91):** THE DOOR'S CALLERS ARE CENSUSED
  PER CALL SITE, not per file. A site is `file › top-level declaration › name#k`. Its value is
  followed upward: through calls, templates, `+` chains, arrays and conditionals. A template whose
  own text has 12 letters or more becomes its FINGERPRINT (its text parts exact and in order, any
  text where an expression sits). A site returned by a named function or bound to a name hands its
  value to that name. Wrappers (function declarations, `const` arrow and function expressions) and
  bindings (function-scoped, or module-level and followed into importers when exported) are
  followed to a fixpoint. A page-local name shadows an import of the same name. A member access
  (`x.name`, `x['name']`) and a destructured rename count as reads. A namespace or default import,
  a dynamic `import()` / `require` of the door, a re-export of it, an `export *` from it or from a
  wrapper's file, and a re-export of a tracked name are refused outright. Every fingerprint must
  be found in a text the judging legs judged. A site with no fingerprint of its own (an object
  field, a remedy argument, an indent-only line) is listed EXACT in `DOOR_SITES` with the needle a
  judged text must hold and a reason. A wrapper or binding that no site reads is red. The census
  is exact (`DOOR_SITES`). Leg (i) RUNS the judging legs itself, each extracted into a helper that
  judges and returns its texts, so it depends on no test order; `JUDGED_FILES` and
  `DOOR_CALLERS` are gone. The outcome leg now drives the SERVED branch too: a first start that
  fails after systemd ran the unit. Its partial undo
  `sudo sh install.sh --route production --instance demo --abort` joins `BOOTSTRAP_OUTCOME`, and
  the served hint's salt line (a `sudo -u` read) is judged but carries no rule. The fixpoint found
  callers the one-hop census missed: `scripts/install_main.ts` (the kept-answers lines through
  `sameAsCommand`), the review screen's `command` (`install_session.ts`) and row
  (`screen_model.ts`), all judged through the strings they print. A runtime spy recording each
  call's file:line was ruled out: JSC drops a frame from `Error().stack` at a proper tail call,
  and most door callers end in `return door(…)`. No engine text changed.
- **Addendum 14 (2026-11-29, verify at d2f9cd2efa):** the package-free launcher `scripts/install.ts`
  no longer imports the door: its static graph is itself plus `node:` imports only, so a fresh host
  without node_modules gets the exit-3 "run `bun install`" refusal, not a module-not-found crash.
  Its refusal names the installer by its file ("the `install.sh` you downloaded"), never a spelled
  command. The `--refresh-units` CLI's failed `systemctl` call is a typed `install.step_failed`
  refusal (`hostRefuse`), not a bare `Error`.
- **Addendum 15 (2026-11-30, RCX-246):** ROOT'S RELEASE RECORD IS THE FLOOR. Every stage of the
  root-run scripts (`scriptWrites`: the install's runtime step and the verb) writes, last,
  `/opt/dedalo/instances/<i>/bin/.release` (root:root 0644, JSON
  `{schema: 'dedalo.install.release_provenance/1', release, build_sha}`,
  `host/production/release_provenance.ts`). Both refuse, before any write, a stage whose identity
  orders before the recorded one (`compareReleaseIdentities`) or a file that is no such record;
  the verb accepts a new flag `--allow-downgrade` (parsed with `--refresh-units` only, any other
  use is a parser error) that skips the floor. No file = no floor (pre-rule instances; the run
  writes the first). The tree's build stamp stays the same-release check and the message hint.
  The verb report's `scripts` list gains the record's path, last. Gate: `refresh_units_verb_native`
  (RCX-246 describe: install writes it root-owned, verb refuses later/garbled record with nothing
  written, `--allow-downgrade` and the CLI deps carry the opt-out, equal/earlier/absent record
  runs and advances it, the runtime step refuses; mutants — check skipped, runtime call removed,
  order flipped — red).
- **Addendum 16 (2026-11-30, W8b #10 / RCX-246):** TWO BUILDS OF ONE RELEASE ARE ORDERED.
  `bin/.release` gains `build_date` (the stage's build_info.txt commit date, `%cI`), beside
  `build_sha` (schema stays `/1`: an added field; a record without it reads as date-unknown).
  The floor now also refuses, before any write, a stage of the SAME identity whose build commit
  differs from the recorded one unless its commit date is STRICTLY later — equal dates or a
  record without a date are undecidable (a sha has no order) and refused, naming both commits;
  `--allow-downgrade` skips it as before. An unstamped side (sha null) is judged by the identity
  alone. Gate: `test/unit/release_provenance_native.test.ts` (older build refused, later and
  same pass, undecidable refused, unstamped by identity; mutant — the build branch removed — red).
- **Not changed:** the update run still never writes `/etc/systemd` (it offers, root runs); the
  `/health` wire view; a pre-RCD-04 manifest keeps its old `refresh` bytes until the verb re-renders it
  (harmless — nothing reads it).
