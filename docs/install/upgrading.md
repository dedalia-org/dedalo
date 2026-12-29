# Upgrading

> See also: [Updating code](../administration/updates/updating_code.md) · [Production install](production.md) · [Docker](docker.md) · [Troubleshooting](troubleshooting.md) · [Backup](../administration/backup.md) · [Migrating a v6 install to v7](migrating_from_v6.md)

How a Dédalo installation moves to a newer release depends on how it was installed. Everything that has to happen to the database happens **inside the server at boot**, whichever way the code arrives. This page covers the code update per route, what is not automatic, boot migrations, retired configuration keys and rollback.

## Before you start

Take the [backups of every store](../administration/backup.md). All of them: the matrix database alone is not a backup, and an upgrade is precisely when you find that out. Update the ontology first when the release notes say the code depends on it ([updating ontology](../administration/updates/updating_ontology.md)).

## Per route

| Route | How the code is updated |
| --- | --- |
| **Production** | the [code update panel](../administration/updates/updating_code.md) in Maintenance, run against the instance's own tree |
| **Docker**, **Trial** | a new image: `./deploy/dedalo-image-update.sh --version <X.Y.Z>` — [Docker › Upgrading](docker.md#upgrading) |
| **Developer** | `git pull`, `bun install`, restart |
| **A host set up by hand** | the code update panel, or by hand — [below](#a-host-set-up-by-hand) |

### Production

The code update panel downloads the release, verifies its checksum, installs its dependencies and boot-tests it in quarantine, then swaps it onto `/home/ded_<i>/dedalo` and exits with code `75` so that systemd starts the new code. The previous tree is kept under `/home/ded_<i>/backups/code`, and the instance's watchdog and rollback units restore it automatically if the new tree never comes up. [How a code update works](../administration/updates/updating_code_options.md) has the phases and the rollback contract.

Two things the panel does not do, because it runs as the instance and they belong to root:

- **A release that moves the runtime pin** (`.bun-version`). The panel refuses a release whose pin differs from the running Bun, and the instance's runtime is root-owned at `/opt/dedalo/bun/<pin>/`. The installer has no command that installs a new pin on a live instance today; such a release needs manual work by the system administrator, described in its release notes. [Updating the Bun runtime](bun_runtime.md) is that work, step by step.
- **A release that changes the root-run scripts** (`deploy/*.sh`). Their copies in `/opt/dedalo/instances/<i>/bin/` are not refreshed by a code update. The installer's re-render command copies them from the release again, as root — see [Several instances › Re-rendering the units](multi_instance.md#re-rendering-the-units). The release notes say when a script changed.
- **A release that changes the unit templates** (`deploy/systemd/*`). The update does not rewrite `/etc/systemd`; its `host_units` check records the one root command that re-renders the units from the install's plan, and `bun run update status` prints it — see [Several instances › Re-rendering the units](multi_instance.md#re-rendering-the-units).

!!! warning "nginx: the request-limit zones have new names (7.0.0-rc.1)"

    `dedalo…_api` and `dedalo…_upload` are now `dedalo…_api_ip` and `dedalo…_upload_ip`. nginx cannot change what a zone counts by at a reload: under the old name it refuses the new file and **keeps the whole previous configuration, although `nginx -t` and `systemctl reload nginx` succeed**. `--refresh-units` and the image update write the new names. On a site written by hand, rename the zones where they are defined (`limit_req_zone`) and where they are used (`limit_req`), as in `deploy/nginx.conf`.

Never `bun upgrade` a production runtime: the engine is coupled to version-specific runtime behaviour — JSONB parameter inference above all — and a silent drift there corrupts data rather than slowing things down. The server echoes its runtime at boot and warns loudly when it does not match the pin:

```text
Dédalo TS server starting on Bun 1.4.5 (pinned: 1.4.5)
```

### Developer

```shell
git pull --ff-only
bun install
bun run dev
```

If `.bun-version` changed, install that Bun version first. Rebuild the test database after a schema or seed change (`bun run test:db:setup`).

### A host set up by hand

!!! warning "The nginx site no longer has a `root` line"
    The media rules now name the media directory themselves. Refresh root's copy of the rules first (step 2 below), and only then take the new `deploy/nginx.conf` or remove `root` from your own site: a site without `root` and an old copy answers `404` for every media file. The old site with the new copy works.

A host [installed by hand](manual_install.md) — a migrated installation too — can use the code update panel, as long as its service user owns the **instance directory**, the directory that holds the code ([The layout](manual_install.md#the-layout)): the update renames the code tree inside it. When it does not, the panel refuses before it downloads anything (*the service user cannot write the instance directory*).

!!! warning "A host set up by hand before 2026-10-12"
    The manual's earlier layout kept the code directly in a root-owned `/opt/dedalo` (`/opt/dedalo/master_dedalo`), which the service user cannot rename inside. Move it into an instance directory the service user owns, once, with the server stopped: `sudo systemctl stop dedalo-ts dedalo-ts-watchdog.timer`; `sudo install -d -o dedalo -g dedalo -m 0750 /opt/dedalo/app`; `sudo mv /opt/dedalo/master_dedalo /opt/dedalo/private /opt/dedalo/backups /opt/dedalo/app/`; set `DEDALO_BACKUP_DIR` or `DEDALO_PRIVATE_DIR` in `.env` to the new paths if you had set them, and delete any `DEDALO_BACKUP_PATH` line (the rendered units read the code backups from `/opt/dedalo/app/backups/code` only, so a restore point anywhere else is never rolled back); then install the root-run scripts and render the units again ([the single-unit set](manual_install.md#the-single-unit-set)) and start the server. The runtime can stay where it is, or move to `/opt/dedalo/bin/bun` with the unit.

Updating by hand is a fetch, a dependency install and a restart, as the service user (the manual's single-instance example paths):

```shell
sudo -u dedalo git -C /opt/dedalo/app/master_dedalo fetch --all --tags
sudo -u dedalo git -C /opt/dedalo/app/master_dedalo checkout <tag-or-sha>
sudo -u dedalo bash -c 'cd /opt/dedalo/app/master_dedalo && /opt/dedalo/bin/bun install --frozen-lockfile --production --ignore-scripts'
sudo systemctl restart dedalo-ts
sudo curl --fail --unix-socket /run/dedalo/dedalo_ts.sock http://localhost/health
```

`--frozen-lockfile` refuses to resolve a dependency tree different from the one that was tested: if it errors, the lockfile and `package.json` disagree — fix that upstream, never drop the flag. Three things are yours on such a host, whichever way the code arrives:

**1. The runtime pin.** Before the new code, compare `.bun-version` (`git diff HEAD..<target-ref> -- .bun-version`). If it moved, install the new runtime before the code, as root, by the ONE verified recipe — never a script fetched and run: [Updating the Bun runtime › Get the verified binary](bun_runtime.md#2-get-the-verified-binary) fetches the pinned asset, checks its sha256 against the TARGET release's `.bun-sha256` (stop on anything but `OK`) and installs it root-owned (`install -o root -m 0755`). On an installer instance follow that page to the end: it installs beside the old pin and repoints the unit. On this hand-built layout, install the verified binary into the path the unit names, `/opt/dedalo/bin/bun`, then check `/opt/dedalo/bin/bun --version`.

Because `ExecStart` names that absolute path, installing into it *is* the runtime upgrade.

**2. The root-run scripts.** A code update does not refresh the copies in the root bin directory (`/opt/dedalo/bin/`). After an update that changed `deploy/*.sh`, copy them from a root-owned copy of the release you updated to, verified against its published sha256 (`$SRC`, made as in [`host_runtime`](manual_install.md#manual-host_runtime)) — never from the instance's tree: the service user can rewrite that, and root runs these copies:

```shell
sudo install -m 0755 "$SRC"/deploy/dedalo-code-rollback.sh "$SRC"/deploy/dedalo-ts-watchdog.sh \
  "$SRC"/deploy/dedalo-backup-step.sh "$SRC"/deploy/dedalo-db-backup.sh "$SRC"/deploy/dedalo-tree-backup.sh \
  "$SRC"/deploy/dedalo-site-builder-backup.sh "$SRC"/deploy/dedalo-backup-alert.sh \
  /opt/dedalo/bin/
```

The script that copies the media rules for the web server is refreshed in the same way, at the path [The web server site](reverse_proxy.md#a-site-written-by-hand) gives it. It accepts only the rules of its own release, and the web server reads the copy, never the files the engine writes: without this step a correction of the media rules never reaches the web server. Start the new release first (the engine writes its rules when it starts), then:

```shell
sudo install -m 0755 "$SRC"/deploy/dedalo-media-rules.sh /usr/local/sbin/
sudo /usr/local/sbin/dedalo-media-rules.sh --source /srv/dedalo/media --dest /etc/nginx/dedalo/dedalo --media-dir media \
  --require-source --reload /usr/sbin/nginx nginx
# Apache: the instance's own backend reads the copy, so it is the one tested and reloaded:
#   --dest /etc/apache2/dedalo/dedalo --apache … --reload /usr/sbin/apache2 dedalo-web@dedalo.service \
#   --config /etc/apache2/dedalo/dedalo/backend.conf
#   (RHEL family: /etc/httpd in place of /etc/apache2, /usr/sbin/httpd in place of /usr/sbin/apache2)
```

If this host also has a root-owned copy of `deploy/dedalo-tls-rotate.sh`, copy that one again too.

If this host runs the [site builder](../administration/site_builder.md), refresh its root-owned copy too and run `provision apply` for each instance ([The commands](../administration/site_builder.md#the-commands)): its daemon runs the old code until that run restarts it.

**3. The unit declares supervision.** The unit in `/etc/systemd/system/` is a copy, and no update changes it. A unit installed before 2026-10-08 lacks a line the engine now requires: the code update panel replaces the code only when the process manager declares that it will restart the server.

```shell
systemctl cat dedalo-ts | grep -E 'DEDALO_SUPERVISED|SuccessExitStatus|^Restart='
```

You should see `Environment=DEDALO_SUPERVISED=true`, `SuccessExitStatus=75` and `Restart=always`. If any is missing, add it with a drop-in (`systemctl edit dedalo-ts`):

```ini
[Service]
Environment=DEDALO_SUPERVISED=true
SuccessExitStatus=75
Restart=always
```

Never put `DEDALO_SUPERVISED` in `../private/.env`: that file is read by every launch method, the unsupervised `bun run start` included, so the engine ignores the key there.

## Boot migrations

Read the boot log after every update (`journalctl -u dedalo-ts@<i> -n 50 -o cat` on a production instance).

**Schema migrations are applied at boot.** Ordered SQL files under
`install/db/migrations/` are applied one transaction per file, tracked in a
version table, and are idempotent. You never run a migrate command, and you must
never edit a migration file that has already been applied anywhere.

**The seed is never re-applied.** The restore refuses a non-empty database, and
after the first install the database is not empty. An upgrade cannot silently
reinstall over your data.

!!! note "The boot log is the deploy log"
    Watch for four lines: the runtime pin echo, the core module graph warm-up,
    the migration run, and `listening on unix socket …`. A warm-up failure is a
    **hard boot failure** by design — a visible crash loop beats a silently
    degraded server.

## Retired configuration keys

A **retired** key is not an alias: it configures nothing, and a line left under
the old name would silently fall back to the new key's default. So the engine
**renames it for you**: when `../private/.env` holds a retired key and not its
replacement, the code update (before it swaps the tree) and the boot append
`<replacement>=<the same value>` to the file. The old line stays, because the file
is append-only, and it keeps a restore to an older release working. You have nothing
to do.

| Retired key | Replacement |
| --- | --- |
| `DEDALO_PREFIX_TIPOS` | `ACTIVE_ONTOLOGY_TLDS` |
| `DEDALO_MEDIA_BASE_URL` | `DEDALO_MEDIA_EXPORT_BASE` |
| `DATA_LANG_SYNC` | `DEDALO_DATA_LANG_SYNC` |
| `APPLICATION_LANG` | `DEDALO_APPLICATION_LANG` |
| `DATA_LANG` | `DEDALO_DATA_LANG` |
| `PROJECTS_DEFAULT_LANGS` | `DEDALO_PROJECTS_DEFAULT_LANGS` |

A key retired **without** a replacement (`DEDALO_DATA_NOLAN` or `DEDALO_FILE_BIN_PATH`, for
example) never stops the start: the server ignores the line and names it in the log at each
start (`retired_key_ignored`), with what it does instead.

Two cases still **refuse the boot**, naming every key at once: a retired key set in
the *process* environment (a systemd unit's `Environment=`, a container's
`environment:`), which the engine cannot rewrite, and a `.env` the service user
cannot write. Rename the key where it is set, or make the file writable, and start
again.

!!! note "`../private/.env` is append-only"
    Add a line for a new key, change a value on its existing line, rename a
    retired key — and nothing else: never a second line for a key already there,
    never a deleted line (the [configuration reference](../administration/configuration/index.md) lists
    the legitimate edits). Every documented key is listed in `install/sample.env` of
    the code you now run, and in the [configuration reference](../administration/configuration/config.md).
    `../private/sample.env` is the copy taken at install time, so it lacks every key
    added since.

!!! warning "No `ACTIVE_ONTOLOGY_TLDS` in your `.env`? Check `utoponymy` and `nexus`"
    When the key is unset, the engine falls back to the core ontologies:
    `dd, rsc, ontology, ontologytype, hierarchy, lg`. Before the installer chose
    domain ontologies (2026-10), that fallback also carried `utoponymy` and
    `nexus`. Both are ordinary domain ontologies now. If your installation uses
    either and your `.env` has no `ACTIVE_ONTOLOGY_TLDS`, add the key with
    everything you carry, or the ontology update panel stops refreshing them:

    ```dotenv
    ACTIVE_ONTOLOGY_TLDS=["dd","rsc","ontology","ontologytype","hierarchy","lg","oh","utoponymy","nexus"]
    ```

## One-time data update — `section_id` becomes an integer

Installs migrated from v6 **before** the unification step existed store locator
addresses as strings (`"section_id": "7"`); the engine now writes and serves
integers (`"section_id": 7`) and tolerates the old form only during a
transition window. The one-time repair converts the stock:

```shell
# 1. maintenance mode ON, then a fresh backup (the repair writes no undo of its own)

# 2. dry-run — read-only; review the report before anything changes
bun scripts/migrate_section_id_locators.ts --all --user <your dd128 user id>

# 3. apply — converts, re-verifies independently, re-backfills the relation
#    index, and records the section_id_int_normalize marker in matrix_updates
bun scripts/migrate_section_id_locators.ts --all --user <your dd128 user id> --apply

# 4. a repeated dry-run must now report 0 changed rows; maintenance mode OFF
```

What to expect in the dry-run report:

- The **conversion count** is the workload; on a large install it reaches
  millions of values. Convertible means strictly numeric with no leading zero —
  nothing else is ever cast.
- **Findings** are values left alone, by class: external-service remote ids
  (zero-padded or token-shaped — those strings *are* the value), `''` and
  `"null"` junk (deletable only via the explicit
  `--purge-class=empty,null-literal` flag, after you have read the identities),
  and configuration tokens such as `"self"`. Findings are normal; an apply run
  is refused as red only if *convertible* values remain afterwards.

Three deliberate properties of the apply run:

- **It does not touch curation metadata.** No modified-by / modified-date stamp
  moves, and no Time Machine rows are written: a mechanical normalization is
  not an edit, and stamping it would overwrite the real record of who last
  curated each record. Recovery is the backup you took, not an undo trail.
- **`--user` attributes the marker row only** — `matrix_updates` permanently
  records who authorized the sweep. It never appears on any record.
- **It is idempotent.** A re-run converts nothing and changes nothing, so an
  interrupted run is simply run again.

Installs migrated with the current `close_v6_prepare_v7` package need none of
this — the same conversion runs inside the migration itself.

## One-time data update — images inserted into rich text

Since this release, an image inserted from the rich-text editor is named after the record it
is inserted into, so a visitor of a published page can see it exactly while that record is
published. Images inserted before carry their original name and stay visible to logged-in
users only. Two entries of **Maintenance → Reconcile status** bring the old data in line:

| Entry | What a dry run reports | What *Apply* does |
| --- | --- | --- |
| `rich_text_images` | every rich-text image whose file is not named after the record that embeds it, and every referenced file missing from `image/web` | copies the file to a record-named file (one per record that embeds it; the original stays) and points the text at it — a normal save, with a Time Machine entry, so the text is also cleaned as any save cleans it. A text that cannot be saved safely (a non-translatable field holding a language version, a value with no language, or a field its section no longer has) is listed as *held* and left as it is; a text whose save is refused is listed as *failed*, and the run goes on with the rest. Root only |
| `web_image_exposure` | files in `image/web` that a visitor can open although the published record their name points at does not use them — typically an old upload whose name happened to end like a record key | renames each one so it is no longer public (`photo_rsc170_45.jpg` → `photo_rsc170_45.legacy.jpg`) and repoints every text that shows it; if some text still uses the old name and cannot be repointed (for example a link to the file), both names are kept and the file is listed as failed. Root only |

1. Take a backup, and choose a moment when nobody is editing texts. A text saved while the run
   works is kept, but one that is open in a browser still has the old image paths and puts them
   back when it is saved.
2. Run `rich_text_images` without *Apply* and read the list; missing files are only reported.
   Then apply it.
3. Do the same with `web_image_exposure`. It also runs by itself, as a dry run, every time
   the server starts, so new cases show up in the panel; files less than a day old are held,
   because their text may not have been saved yet.
4. A repeated dry run of each must report 0.

From the command line: `bun scripts/reconcile.ts run rich_text_images` (add `--apply` to
apply). The new public folder takes effect once the web server reads the new media rules, from its own copy of them. On an instance made by the installer, run the [`--refresh-units` command](multi_instance.md#re-rendering-the-units); on a host set up by hand, copy the rules again as in [A host set up by hand](#a-host-set-up-by-hand), step 2. A reload alone reads the old copy again.

## One-time data update — presets with no owner

Since this release a preset belongs to its owner. This covers saved searches (`dd623`) and every
section built on them: export presets (`dd1781`), layout-map presets (`dd1244`) and layout
templates (`dd25`). Other users read a preset only when it is marked public (`dd640` = yes),
and a preset with no owner (`dd654` empty) is no longer public by that alone. Before, every
preset was readable by every user, so the presets with no owner were in fact shared. An install
that was already upgraded to v7 before this release runs this command once to keep them shared:

```shell
# 1. dry-run — read-only; lists every preset with no owner that is not public yet
bun scripts/share_ownerless_presets.ts --user <your global admin dd128 user id>

# 2. apply — marks each one public
bun scripts/share_ownerless_presets.ts --user <your global admin dd128 user id> --apply

# 3. a repeated dry-run must now list nothing
```

- **Each change is a normal save**, with a Time Machine entry attributed to `--user`. The
  modified-by / modified-date stamp does not move: marking old presets public is not an edit
  of them. `--user` must be a global admin, the only user allowed to change a preset with no
  owner.
- **A preset with no owner that says "not public" is marked public too.** Before this release
  that flag hid nothing. The dry-run lists those presets apart (`dd640 holds no:
  overridden`), so you can see them first.
- **A private print template is never shared.** The Print tool used to name a template's author
  only inside the template, with its owner (`dd654`) empty. Such a template is not listed: its
  author shares it with the **Public** control of the Print tool.
- **The editing presets (`dd655`) are never touched.** Each one is a user's working copy of a
  search, and it stays private to that user.
- **It is idempotent.** A preset that gained an owner or became public since the dry-run is
  skipped and reported as `changed`. An interrupted run is simply run again.

An install migrated from v6 after this release does not need it: the v6 → v7 upgrade marks
these presets public itself.

## Verify

```shell
sudo -u <service user> curl --fail --unix-socket /run/dedalo-<i>/dedalo_ts.sock http://localhost/health
```

Then, in the browser: log in, open a record, upload an image, run a search. A green health check proves the process and the database; it does not prove the media toolchain or the web server.

## Rollback

**A failed update** is rolled back automatically on a production instance and on a hand-built host with the shipped units: the rollback unit restores the previous tree from the code backup directory. **A successful update you want to undo** is a restore of a restore point, from the code update panel — [Updating code](../administration/updates/updating_code.md#restoring-a-previous-code-version). On a Docker or Trial stack, see [rolling back by hand](docker.md#rolling-back-by-hand). On a host set up by hand you can also check the previous ref out again, reinstall its dependencies and restart.

!!! danger "Migrations are forward-only"
    There are no down-migrations. Rolling the **code** back across a release that added a migration leaves the new schema in place. That is usually harmless (the old code ignores what it does not know about) — but if the migration *changed* something the old code reads, the only correct rollback is **restoring the database backup** you took before the update.

    This is the whole reason the backup comes first.

## What this page is *not* about

Updating the **ontology** and the **data** are in-app operations run from the Maintenance area, not deploy-time steps. They have their own documentation under [Updates](../administration/updates/index.md).
