# Updating Dédalo

> See also: [Update code](updating_code.md) · [Update ontology](updating_ontology.md) · [Update data](updating_data.md) · [How a code update works](updating_code_options.md)

Dédalo is a free, open-source project and community where the ability to innovate often is key. All code is developed under free and open-source rules.

An installation is updated by **one ordered procedure, the update run**. Code, ontology, database schema, data and the derived surfaces (tools, search stores, media rules) are not separate processes that you run in the right order by hand: they are **phases** of one journaled run, and the run executes them in the order each release declares. This page describes the run. The other pages describe the panels that start it and what each phase does:

1. [Update code](updating_code.md) — the **Update code** panel starts a full run: the code swap and every phase of the release after it.
2. [Update ontology](updating_ontology.md) — the **Update ontology** panel starts an *ontology-only* run: one ontology phase, no code swap, no restart.
3. [Update data](updating_data.md) — the data phase of a run, and the **Update data** panel for an installation whose database is behind its code (for example after a manual `git pull`, which is not a run).

An installation that runs in **Docker** updates by replacing its image, which is not a run: the script checks the version, takes a backup, swaps the image and waits for health, and the engine applies the boot migrations when it starts. Once the new version is healthy, the script runs [the ancillary phase](#the-ancillary-phase) in it, once ([Docker › Upgrading](../../install/docker.md#upgrading)).

An installation that SERVES updates to others has its own panels for that side: **Serve Ontology** (an ontology master) and **Serve Code** (a code server).

## The update run

### What a release declares

Every release is an entry in `install/update/catalog.json`, shipped with the code. The entry says whether the release keeps the data model (`compat`) and which phases it runs (`steps`). A code server publishes these entries with its release list, so an installation plans a run from the code server's answer, not from its own (older) catalog.

A release that declares no steps runs the default order:

`code` → `ontology` → `schema` → `ancillary`

A `data` phase runs only for a release that declares one, at the place in `steps` where the release puts it. A release may also declare an `ontology` step with a minimum version (`min`) before its `code` step: the run executes such a precondition **before** the code swap. An `ontology` step without `min` runs after the code swap; a release declares at most one of each. Every other step (`schema`, `data`, `ancillary`) comes after `code`; a catalog that declares one before it is refused.

Every code swap runs a `schema` and an `ancillary` phase after it, also when no release of the run declares one: an update between two builds of the same version (a prerelease to its stable release, for example) runs `code`, then `schema`, then `ancillary`.

A run walks every catalog release between the installed version and the target, with **one** code swap (the target's): first every ontology precondition, then the code, then each release's remaining phases in release order. The code door accepts only the next version (see [Updating code](updating_code.md)), so a run normally covers one release.

### The ancillary phase

The `ancillary` phase reconciles every derived surface an update may have made stale, in this order:

- `tools` — the tool registry, re-imported from each tool's `register.json`; the active/inactive choice an administrator made for each tool is kept;
- `observer_mirrors` — the mirrored values that observer components keep, only when an `ontology` or `data` phase of this run finished;
- `search_stores` — the search stores: missing structures created, and a populated store re-derived when the release changed how it is derived;
- `media_rules` — the engine's own copies of the generated web-server rule files for media access, rewritten when their configuration changed. On a production host the web server includes a copy that belongs to root, and the update cannot write it: when it differs, the `host_units` check below gives the root command.

The first reconciler that fails stops the list and fails the phase.

### What the run holds while it runs

- **The superuser.** The run's preflight refuses any other user.
- **Maintenance mode.** The run switches it on before its backup and holds it until the run ends. When the run ends on its own terms it puts maintenance mode back as you had it; when a human has to act, it leaves it on (the table below).
- **A database backup, or a waiver.** The run needs the newest database dump to be fresh (inside `DEDALO_BACKUP_TIME_RANGE`) and proven restorable. The run gives that dump its own name, `update_runs/<run id>/<dump name>` below the backup folder (a hard link where the filesystem allows one, else a copy), and records that path in the journal: it is the dump a database restore would use, and the nightly backup's retention, which deletes old dumps of its own series, never deletes it. It is reclaimed when the next update run takes its backup. The panels offer **Update without a recent database backup**; the waiver is recorded in the journal with your user.
- **The update lock.** No second run, and no destructive maintenance action (below), can start while a run is in flight.

The journal is `<private>/update/runs/<run_id>.json`, outside the code tree and the database. Every phase is written to it before and after it runs.

### States

A run moves through the states of its own phases, in order. The terminal states end the run; a new run can start only when the newest run is in one of them.

| State | Ends the run | Maintenance mode |
| --- | --- | --- |
| `PLANNED` | no | as you had it |
| `PREFLIGHT_OK` | no | on |
| `BACKED_UP` | no | on |
| `CODE_SWAPPED` | no | on |
| `ONTOLOGY_APPLIED` | no | on |
| `SCHEMA_APPLIED` | no | on |
| `DATA_APPLIED` | no | on |
| `ANCILLARY_APPLIED` | no | on |
| `VERIFIED` | no | on |
| `CONFIRMED` | yes | restored |
| `REFUSED` | yes | unchanged |
| `FAILED_PRE_SWAP` | yes | restored |
| `ROLLED_BACK_CODE` | yes | on |
| `NEEDS_DB_RESTORE` | yes | on |
| `MANUAL` | yes | left as it is |
| `ABANDONED` | yes | left as it is |

*Restored* means maintenance mode is put back as you had it before the run (it stays on if it was on); *unchanged* means the run never switched it; after `ROLLED_BACK_CODE` it stays on for the release that failed, and the first start of the release that stays puts it back as you had it. A run is `CONFIRMED` only after `VERIFIED`, and `VERIFIED` is reached on evidence, not on "the server answered". The run's post-verification checks:

- `booted_is_target` — a run that swapped the code is verified only by the tree it installed (its release, and its build digest when the run recorded one); a run with no code phase is verified on the tree it started on;
- `schema_clean` — no boot migration pending, and every applied migration matches its recorded hash;
- `data_version` — the database is on the target release's data version;
- `data_model` — that data version is on the target's data model;
- `host_units` — on a production systemd instance, whether the files root wrote for this instance are this release's: the unit templates, the instance's own drop-in and its writable-folders file, and the web server's copy of the media rules. This check never fails the run: the update runs as the service user and does not write `/etc/systemd`. When one of them is an earlier release's (the check says which), the run records the one command that re-renders them all from the install's plan, to run as root — `sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --route production --instance <i> --refresh-units`, with `URL` and `SHA` the release archive of the version the instance runs and its digest (`install.sh` is a copy you downloaded, never the one inside the instance folder.), then `systemctl restart dedalo-ts@<i>` — in its journal, in `bun run update status` (the *to do (as root)* line) and in the server log. Do not leave it for later when it names the media rules: until the command runs, the web server keeps deciding who can open a media file with the old ones. On an instance that was [installed by hand](../../install/manual_install.md), root has no plan to render from, so no command is recorded: the check lists the files that differ, and you write them again from that page of the new release. On an instance whose systemd units were set up by hand (it does not run as an installer unit `dedalo-ts@<i>`), no command is recorded: the check says, in the journal, in `bun run update status` and in the server log, that the units are hand-managed and that the instance's own drop-in must open `ReadWritePaths=` for its writable folders before it runs under this release's `dedalo-ts@.service`. When the server cannot tell which unit it runs as (started outside a `.service`), the check prints the command with `<i>` for you to fill in, and records no *to do* line. See [Re-rendering the units](../../install/multi_instance.md#re-rendering-the-units).

### When a phase fails

What happens depends on where the run stands and on what the release declared:

| Failure | Run ends in |
| --- | --- |
| before the code swap | `FAILED_PRE_SWAP` |
| after the swap, only phases of `compatible` releases ran on the database | `ROLLED_BACK_CODE` |
| after the swap, only code-only releases (no `compat`) ran on the database | `ROLLED_BACK_CODE` |
| after the swap, on a same-version run (a prerelease to its next prerelease or its stable, a nightly reinstall) | `ROLLED_BACK_CODE` |
| after the swap, a database phase of an `incompatible` release ran | `NEEDS_DB_RESTORE` |

The database phases are `ontology`, `schema` and `data`. A phase counts as soon as it has started: a failed migration file rolls back, but the files before it in the same phase are committed. After `7.0.0`, a code-only release (one that declares no `compat`) cannot change the data model: its default `ontology` and `schema` phases run, but every release after `7.0.0` that adds a migration or a data step must declare `compat`, and an `incompatible` migration needs an `incompatible` release. `7.0.0`, the start of the v7 line, is the exception: its builds carry the line's first migrations, `incompatible` ones included, with no `compat`. A same-version run moves to another build of the release you already run (`7.0.0-beta.7` to `7.0.0-beta.8`, or to `7.0.0`). It walks no release, and by an owner ruling it is not counted as a crossing, whatever the catalog says of the release. That is a ruling, not a property the update checks: the builds of one release are not held to one data model (`7.0.0-beta.8` added an `incompatible` migration that `7.0.0-beta.7` does not have), so a same-version run that fails after the swap can put back a build that does not fit the database. Keep the run's backup until the new build has run for a while, above all on a prerelease. A release this code does not know is never assumed compatible.

- **Automatic rollback stays within one data model.** On `ROLLED_BACK_CODE` the previous code still fits the database. The run keeps maintenance mode on for the failed tree; the previous tree puts it back as you had it, once, when it boots. A previous tree of `7.0.0-beta.10` or earlier cannot: maintenance mode stays on after its rollback, and you switch it off as root in **Maintenance → Check config → Deactivate maintenance mode**. The run persists `ROLLED_BACK_CODE` before marking the new tree red in `/health`, and the supervisor's watchdog and rollback script put the previous tree back. The order is written in the run's journal, not kept in memory: every restart of the new tree (a crash under `Restart=always`, a reboot) boots it red again, runs no migration and never confirms the update, until the previous tree is back. The order stands until the previous tree is back, a later run actually swaps the code again, or you withdraw it: a later run that never swapped the code (refused, failed before the swap, an ontology-only run) and a journal that cannot be read leave it in place. While the order stands, the ordered-out tree starts no new update run, requests no image update and runs no destructive maintenance operation — no data update, `move_*` transform, hierarchy reset or dd_ontology recovery, at the button or when a queued job starts (`rollback_ordered`, also on the panel's update-run line); only the code restore, the remedy, stays open; the previous tree, once back, is not blocked by it. To keep the new tree on purpose instead, withdraw the order with `bun run update abort <note>` and restart the server: that start puts maintenance mode back too.
- **Across a data model, a human restores.** On `NEEDS_DB_RESTORE` the previous code no longer fits the database, so nothing rolls back on its own: the rollback sentinel is marked so that no supervisor acts, and maintenance mode stays on. The journal names the run's backup, the instant after which writes are lost, and the steps: restore the database from that dump, restore the code restore point of the previous release, close the run (`bun run update abort <note>`), and only then leave maintenance mode. Until the run is closed, no new update run starts, and a restart of the server does not confirm the update either: the rollback sentinel stays `needs_restore`, `/health` keeps reporting the run, and the publication hosts get no new API. The code restore of step two is the exception: it leaves a pending sentinel for the restored code, and the next start of that code confirms it even while the run is still open, so the watchdog does not roll your restore back. If you repair the database forward on the new code instead of restoring it, close the run the same way: the next start then confirms the update. A run that took no backup (a waiver) says so; choosing an older dump is your decision, with a larger loss.

- **Stopping the job.** A stop asked from the panel (or the job's own deadline) is honoured up to the last point where nothing has changed: before the run's first phase, before a source's ontology import starts, and before a code swap or a code restore moves the tree. After that the step finishes.
- **Maintenance mode stays on.** While a run is in flight, and while another operation that rewrites the database holds the update lock, the switch in **Check config** refuses to turn maintenance mode off, and says which run needs it. It also refuses while an image update of a Docker installation is requested or running; a request the host has not taken yet can be cancelled. The run also checks it before each phase and turns it on again if the state file was changed by hand.
- **An image update on the host.** While an image update is requested or running, no update run starts (`image_update_outstanding`): the host would replace the container under the run. Cancel the request, or let the host finish. If the host updater is switched off, run `./deploy/dedalo-image-updater.sh run` once on the host: it closes a request nobody finished.

!!! note "Check the ontology sources before a code update"
    The default steps include an `ontology` phase, which fails when a configured source fails. With no ontology source configured at all (no `ONTOLOGY_SERVERS` entry, and the installation is not an ontology master), a release's default `ontology` step is skipped and the skip is recorded in the journal. A declared `ontology` step, and *Update ontology*, still fail without a source.

### Resume on start

A run whose process goes away — the planned restart of the code swap, a crash, a power cut — is resumed from its journal when the server starts again:

- The phase that was running is run again: every phase other than the code swap is safe to repeat.
- The code swap's outcome is read from the tree that booted. If the run's target is running, the run continues. If the previous tree is running (the swap did not land, or the supervisor already put it back), the run ends in `FAILED_PRE_SWAP`.
- If the swap had landed and a later phase was under way when the supervisor put the previous tree back (the new tree kept crashing, or the watchdog timed out), the previous tree does not continue the run: it never runs the target release's phases, never verifies and never confirms. The run ends there, as for any failure after the swap: `ROLLED_BACK_CODE` (maintenance mode back as you had it: the previous tree is already in place), or `NEEDS_DB_RESTORE` when a database phase of an `incompatible` release had started (maintenance mode stays on, the journal names the backup).
- A run that stopped before its backup (`PLANNED`, `PREFLIGHT_OK`) changed nothing; it ends (`REFUSED`, `FAILED_PRE_SWAP`) and you start again.
- An unreadable journal blocks every new run until a human looks at it. It is not resumed itself, but a **readable** run in flight beside it still is: restarting the server does not make it stand still. To stop that run, end it with `bun run update abort`.
- If another process still holds the update lock when the server starts (a session the database has not yet noticed is dead), the server keeps trying every 30 seconds for two hours before it leaves the run to the next start.
- If a running server loses the update lock (its database connection was cut), the phase in progress is not counted as done. The same server takes the lock back and runs that phase again. If it cannot take it back within about a minute, the panel reports the update as failed and says why; the run stays in flight with maintenance mode on, and the next start of the server resumes it. A run interrupted in its `code` phase always waits for the next start.
- A post-verification check that could not **read** the installation (the server was stopping, the database connection dropped) is not a failed check. The run stays in flight with maintenance mode on and is verified again: by the same server when it can, otherwise at the next start. Only a check that read a wrong value ends the run as a failure after the swap.
- A `data` phase that is resumed after its change was already committed finds the database at the release's data version and does not run the change again.

A run whose code phase has started owns the new tree's start: the new code starts in maintenance mode with its schema pending, and each release's `schema` phase applies that release's migrations (and any earlier ones still pending), never a later release's. A run whose releases declare no `schema` phase after the code swap — a developer build, or a prerelease to its release — ends with one `schema` phase and one `ancillary` phase for the target, so a migration and an ancillary step that such a build adds are applied.

### The command line

From a terminal in the code tree:

| Command | What it does |
| --- | --- |
| `bun run update status` | The run in flight, or the newest run, and its phases. Reads the journals only, so it works while the server is down. |
| `bun run update check` | Whether the code can be rolled back automatically (the same answer the rollback script gets). |
| `bun run update plan <release>` | A dry run: the phases a run to that release would execute, planned from the first configured code server's release list. No lock, no write. |
| `bun run update abort [note]` | End the run in flight by your decision: `ABANDONED` before the code swap, `MANUAL` after it. Refused while the code phase is running (the swap may have landed — let the next start settle it), and while any process holds the update lock (a server driving the run): stop the server first. It takes that lock through the database, so it refuses when the database cannot be reached. With no run in flight, it closes a `NEEDS_DB_RESTORE` run once you have restored the database. Maintenance mode is left as it is. |

Starting and resuming a run belong to the server: the code phase restarts the server, and the phases after it run in the server's own start. `bun run update apply` and `bun run update resume` refuse and point to the maintenance panel.

### Which maintenance actions need the superuser, maintenance mode and a backup

Every maintenance action declares a precondition class, and the maintenance dispatcher enforces it before the action runs. A *destructive* action needs the superuser, maintenance mode, a fresh proven database backup (or `waive_backup: true` in the request, logged with the user), no update run in flight, and the update lock while it runs. An *update run* action starts a run, whose own preflight, backup and lock apply these same rules, or files the request a Docker host's image updater runs.

| Action | Class |
| --- | --- |
| `move_locator.move_locator` | destructive, unless it is a dry run |
| `move_tld.move_tld` | destructive, unless it is a dry run |
| `move_to_table.move_to_table` | destructive, unless it is a dry run |
| `move_to_portal.move_to_portal` | destructive, unless it is a dry run |
| `move_lang.move_lang` | destructive, unless it is a dry run |
| `update_data_version.update_data_version` | destructive |
| `add_hierarchy.reset_hierarchies` | destructive |
| `update_code.restore_code` | destructive |
| `build_database_version.restore_dd_ontology_recovery_from_file` | destructive |
| `update_code.update_code` | update run: starts a code update run |
| `update_ontology.update_ontology` | update run: starts an ontology-only run |
| `update_code.request_image_update` | update run: files the request the host image updater runs (superuser and maintenance mode; the host takes its own backup) |
| `update_code.cancel_image_update_request` | update run: withdraws that request (superuser) |

A `move_*` action is a dry run unless its request says `dry_run: false`; a dry run is an ordinary administrator action. Building a release on a code server (`serve_code.build_version_from_git_master`) needs the superuser only. Every other maintenance action needs a maintenance administrator, unless the [per-operation table](../../core/areas/area_maintenance.md#who-may-run-each-operation) says the superuser.

## How do I know when new versions are released?

The latest Dédalo version is [here](https://github.com/dedalia-org/dedalo/releases). It contains all the latest fixes and improvements.

In the list you can view the changelog for the highlights of each release.

## Server services and dependencies

Dédalo has service dependencies such as PostgreSQL, the Bun runtime and FFmpeg. By default, recent Dédalo versions are compatible with the current stable version of each dependency and its previous version. The Bun runtime itself is pinned per install (`.bun-version`); upgrading it is a deliberate, separately-tested change, not something a code update does for you. On an installer instance the move is [Updating the Bun runtime](../../install/bun_runtime.md).

It is highly recommended to keep server services on the latest stable versions. You can check the version compatibility in our [readme file](https://github.com/dedalia-org/dedalo/blob/master/Readme.md#4-dependencies).

## How code, ontology and data depend on each other

- **The ontology** defines components, sections and their configuration. It carries the data version of the master that exported it, and an installation refuses an ontology exported for another data model (see [Updating ontology](updating_ontology.md)). An ontology change that a release's code needs ships with that release, as its ontology phase.
- **The code** runs on the data model of its release. A code update is refused while the database is not on the data version the running code declares: run the pending data update first.
- **The data** follows the code: a release that changes data declares a `data` step, and the run executes it after the code swap.

The ontology update and the code update are therefore not ordered by you: the run orders them. You can still update the ontology between code updates, with the Update ontology panel.
