# Several instances on one host

> See also: [Production install](production.md) · [Installer reference](installer_reference.md) · [The web server site](reverse_proxy.md) · [Upgrading](upgrading.md)

One engine process serves **exactly one entity and one database**. It reads its configuration once, at boot — there is no per-request switch of entity or database. So hosting several collections on one server does not mean one bigger process: it means **several independent instances**, each a complete installation, side by side behind one shared web server. The Production route is built for this: every production install is a **named instance**, and adding one is running the installer again with another name.

!!! info "When you do NOT need this"
    A single installation is already multi-user and multi-project: many users, many research projects, one ontology and one database, separated by permissions. That is not multi-instance. Reach for a second instance only when you need a **separate domain with its own database, its own media and its own login realm** — a distinct institution, a distinct collection that shares nothing.

## The named-instance model

Every name and path of a production instance derives from its instance name `<i>` (`src/core/install/host/layout.ts`), except the install folder and the service account, which the operator may choose ([The install folder and the service account](production.md#the-install-folder-and-the-service-account)). The derived names cannot collide with another instance's by construction, and an instance name that Dédalo already uses beside the instances' places is refused — `acme`, `backup`, `backups`, `bun`, `client`, `code`, `egress`, `geoip`, `instances`, `media`, `ontology`, `private`, `release`, `selinux`, `sites`: an instance named `acme` would share the Let's Encrypt challenge directory every instance uses (`/var/lib/dedalo-install/acme/`), `sites` the site builder's socket directory (`/run/dedalo-sites/`), `media` the hand-installed layout's media directory (`/srv/dedalo/media/`). The chosen ones are checked:

| Per instance | Value |
| --- | --- |
| service user and group | `ded_<i>` by default (`--service-user`, `--service-group`) |
| install folder, release tree, private directory, backups | `/home/ded_<i>/` by default (`--install-dir`), `…/dedalo/`, `…/private/`, `…/backups/` |
| web root, media, published client | `/srv/dedalo/<i>/`, `…/dedalo/media/`, `…/client/` |
| socket | `/run/dedalo-<i>/dedalo_ts.sock` |
| database and role | `dedalo_<i>`, owned by the peer role named like the service user |
| publication database (default) | `web_<i>` |
| units | `dedalo-ts@<i>` and its watchdog, restart, rollback and backup instances, with this instance's drop-ins |
| site file | `dedalo-<i>.conf`, with the nginx names `dedalo_<i>` and `dedalo_<i>_api` |
| certificate | `dedalo-<i>` (Let's Encrypt) |
| root-run scripts | `/opt/dedalo/instances/<i>/bin/` |
| installer record | `/var/lib/dedalo-install/<i>/` |

The layout follows one rule, by role rather than by path. **The instance directory** — the install folder, `/home/ded_<i>/` by default — is owned by the service user and holds its code, private directory and backups; an in-app code update renames the code tree only inside it, so its parent stays root's. **Everything a root-started unit runs** — the Bun runtime and the watchdog, rollback, backup and alert scripts — lives in root-owned directories outside every instance directory (`/opt/dedalo/bun/<pin>/`, `/opt/dedalo/instances/<i>/bin/`). A host installed by hand follows the same rule, with an install folder of its own choosing, for example one per domain such as `/home/my_domain.org/dedalo` — see [Install by hand › The layout](manual_install.md#the-layout).

### One account, one group, one folder per instance

A hosting server often has an account per domain. The installer can use one as the service user — `--service-user my_domain.org --install-dir /home/my_domain.org/dedalo` — and never creates, changes or deletes it. Each instance still needs **its own** account, group and folder: the System check refuses a service user or group another instance uses, and a folder that is, contains or lies inside another instance's folder (component-wise: `/home/a` and `/home/ab` do not overlap). It finds the other instances in the host registry, the units' drop-ins, the records of unfinished installs and any hand-installed `dedalo*.service`, and names the file in its refusal — remove a genuinely stale one, or choose another name.

With an existing account and no `--service-group`, the web server joins the account's **primary group**, and can then read whatever that group can read. The Review says so; a group of its own (`--service-group ded_<i>`) is the recommended choice, and the only one that keeps two instances apart when a hosting panel gives all its accounts one shared primary group.

Two components are **shared and trusted**, one each for the whole host:

- **The web server** terminates TLS for every instance and is the media gate for every instance. Its user joins each instance's group, so it can connect to each socket and read each media tree and published client.
- **The PostgreSQL cluster** — one server, one database and role per instance. That per-database split is the data isolation boundary: the installer revokes `CONNECT` and `TEMPORARY` on each instance's database from `PUBLIC` and grants them to its role alone, so one instance's role cannot even connect to another instance's database.

## What the instances share

A few resources are installed once per host and used by every instance. The installer keeps a registry of the instances it set up — one file each, `/var/lib/dedalo-install/instances/<i>.json` (`0644`, root) — and counts who uses each shared resource, so an `--abort` removes one only when no other instance still names it:

| Shared resource | Where |
| --- | --- |
| the template units | `/etc/systemd/system/dedalo-ts@.service` and its siblings (`deploy/systemd/*@*`) |
| Bun at a pin | `/opt/dedalo/bun/<pin>/` — shared by every instance on the same pin |
| the SELinux module | `dedalo_engine` (RHEL family) |
| the nginx media map | `/etc/nginx/conf.d/dedalo-00-media-map.conf` |
| the catch-all site (nginx) | `/etc/nginx/conf.d/dedalo-00-default.conf`: the first site of ports 80 and 443, so a name no site declares reaches no instance ([The catch-all site](reverse_proxy.md#the-catch-all-site); on Apache each site refuses any name but its own) |
| packages and repositories | never removed: shared host state |

!!! warning "Same-host instances run the same release (nginx)"
    The media map's variables are global to nginx, so exactly one instance's map is included host-wide, and an instance whose map differs — another release — is refused. Keep every instance on one nginx host at the same release.

## Adding an instance

Run the installer again, choose **Production**, and type another instance name (for example `archive`) on the first screen. `install.sh` is a copy you downloaded, never the one inside the instance folder.

```shell
sudo sh install.sh
```

Headless, the run carries every required answer, as on the [Production route](production.md#run-the-installer):

```shell
sudo --preserve-env=DEDALO_INSTALL_ROOT_PASSWORD sh install.sh -- \
  --route production --instance archive --entity archive \
  --server-name archive.example.org --letsencrypt-email it@example.org --execute
```

The System check refuses, before any change, anything that would collide with what is already on the host: the user, database or role of that name, its unit or drop-ins, its site file, its socket, the nginx `upstream` and rate-limit zone names, any of its directories, and **the address already served by another site** on the same ports. Every refusal is listed in [Troubleshooting › The System check refuses](troubleshooting.md#the-production-system-check-refuses).

Each instance has its own public address and its own certificate. The installer writes one site file per instance and never edits another instance's. On nginx, the catch-all site is written by the first instance on ports 80 and 443 and used as it is by the others (an instance that claims an IP address rewrites it with its claim: [Reaching an instance by IP address](reverse_proxy.md#reaching-an-instance-by-ip-address)); on Apache, every instance's site refuses any name but its own. Either way, a request for an address no instance declares never reaches one of them.

## The isolation model, stated plainly

Each instance is one long-lived process supervised by systemd, running as **its own user**. The security boundary between two instances is therefore ordinary filesystem ownership: instance A's `.env` is `0600` owned by `ded_a`, inside a `0700` directory, and `ded_b`'s process cannot read it. The media trees are `0750`, never world-readable; the web server reads them through each instance's group.

!!! danger "Never point two instances at one private directory"
    They would share the session store, `ts_state.json` and the socket path — a silent corruption, not a clean error. The installer gives every instance its own; on a host set up by hand, every instance needs its own instance directory (its `private/` comes with it) or a distinct `DEDALO_PRIVATE_DIR`.

## Pitfalls specific to several instances

- **`DB_POOL_MAX` is per process.** Budget the **sum** across all instances — plus each diffusion runner and RAG drain — against PostgreSQL's `max_connections`, not each instance in isolation.
- **Adopted users share the web server's group.** A host upgraded from v6 keeps the web server's group as its service users' primary group, and two such instances then have **no boundary between them**. Give every instance its own group — [Phase E](migrating_from_v6.md#82-give-the-adopted-user-its-own-group).
- **The site-builder backup covers the whole host.** Ask for it (`--backup-site-builder`) on one instance at most.

## Verify each instance

- [ ] `sudo -u <service user> curl --fail --unix-socket /run/dedalo-<i>/dedalo_ts.sock http://localhost/health` → `200` with `"db":"ok"` (the socket's directory is `0750`).
- [ ] `curl --fail https://<address>/health` → the same `200`, through the web server.
- [ ] Log in, create, save and reload a record; upload an image — the derivative and thumbnail appear.
- [ ] `curl -I -H 'Range: bytes=0-99' -H 'Cookie: <your session cookie>' https://<address>/dedalo/media/image/thumb/<file>.jpg` → `206` (nothing is in the media byte path). Without the cookie, an unpublished file answers `404`: the gate fails closed.
- [ ] `sudo -u postgres psql -Atc "SELECT has_database_privilege('<other instance's service user>', 'dedalo_<i>', 'CONNECT')"` → `f`.
- [ ] `sudo -u <this instance's service user> cat <the other's install folder>/private/.env` fails with *Permission denied* — the boundary holds.
- [ ] `systemctl reboot`; every instance, socket and site comes back on its own.

## Upgrading one instance at a time

Each instance updates its own code from its own **Maintenance** panel, so you can update them one at a time and verify each before the next. Two limits apply: on nginx, instances on one host must end up on the same release (the shared media map), and a release that changes the runtime pin needs manual work today — see [Upgrading](upgrading.md). A release that changes the unit templates or the root-run scripts needs one root command per instance after the update, which the update names — see [Re-rendering the units](#re-rendering-the-units).

## Re-rendering the units

The server unit runs the engine with a **read-only file system** (`ProtectSystem=strict`). What the engine may write is opened by the instance's server drop-in, one quoted `ReadWritePaths=` line per root derived from the install answers: the install folder, the backup directory, the web root under `/srv/dedalo/<i>` (the media and the published client), the socket directory, the PostgreSQL socket directory and the temp directories. The installer writes the same list as a small JSON file beside the drop-in, `dedalo-writable-roots.json` — with the plan's places for `MEDIA_PATH`, `DEDALO_BACKUP_DIR` and `SERVER_UNIX_SOCKET` (`planned`) — and names it in the drop-in (`DEDALO_WRITABLE_ROOTS_MANIFEST`). At every start the engine checks each path it is configured to write — `MEDIA_PATH`, `DEDALO_BACKUP_DIR`, the private directory, the media job directory (`DEDALO_MEDIA_PROCESSES_DIR`), the export and ontology directories, the published files root (`DEDALO_DIFFUSION_FILES_ROOT`), the socket directory… — against that list and **refuses to start** (exit `78`, which the unit does not restart) when one lies outside it, naming the path and the fix. A path moved in `.env` to a place the unit does not allow therefore fails at the next start, with the fix in the message, instead of at its first write.

The fix depends on the path, because the re-render below reads the install's answers, never `.env`:

- **`MEDIA_PATH`, `DEDALO_BACKUP_DIR` or `SERVER_UNIX_SOCKET`** are install answers. The web server, the backup units and the unit's roots all use the answer, so a re-render puts back the same roots and the start is refused again. Set the key in `.env` back to the value the message names. To keep media or backups on other storage, mount that storage at the planned path instead of changing the key.
- **Any other path** (the export, ontology or GeoIP directories, the session store…) is not an answer: move it back under one of the listed roots, or mount the other storage under one.
- **A manifest without the plan's places.** A manifest written by an earlier release has no `planned` entry, so the message cannot say which value to put back: it tells you to set the key back to the value the install wrote and names the re-render command. The re-render opens nothing new — it rewrites the manifest from the install's plan, so the next start (refused again while the key is still moved) names the value. A planned path that sits at its planned value and is still outside the roots happens only with a hand-edited manifest; for that case the message names the re-render command, which fixes it.

A code update runs as the service user and never touches `/etc/systemd` or `/etc/nginx`. Three situations call for a re-render, and one command does all of them, as root. It is the installer's one maintenance command, run from the release archive of the version the instance runs:

```shell
URL=https://master7.dedalo.dev/dedalo/install/code/<X.Y.Z>/<release>.zip
SHA=$(curl -fsSL --proto =https "$URL.sha256" | cut -c1-64)
sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --route production --instance <i> --refresh-units
```

`install.sh` is a copy you downloaded, never the one inside the instance folder. The archive carries one. Compare `$SHA` with the digest listed for the release on GitHub before the last line ([Get Dédalo](index.md#get-dedalo)). The bootstrap hashes the archive and refuses it when the digest differs, then stages it root-owned under `/var/lib/dedalo-install/release/<sha256>/`. The installer runs `--refresh-units` only from that staged release. It never runs a file of the instance folder: that folder belongs to the service user, and a file there that root runs could be replaced by anyone who gains the service user's rights. The command also refuses an archive of a different release than the one the instance runs, naming both.

- **The manifest does not record the plan's places.** The update's `host_units` check offers this command when the manifest has no `planned` entry, even when every template is current. A start refused on a moved `MEDIA_PATH`, `DEDALO_BACKUP_DIR` or `SERVER_UNIX_SOCKET` under such a manifest names the command too (see above).
- **The release you updated to changed the media rules.** The web server serves root-owned copies of the rules — nginx under `/etc/nginx/dedalo/<i>/`, Apache under `/etc/apache2/dedalo/<i>/` (Debian, Ubuntu) or `/etc/httpd/dedalo/<i>/` (RHEL family) — and an update rewrites only the engine's own files. When a copy is older than the rules this release generated, `host_units` offers this command, naming the copies (and the media control panel shows *nginx served rules: Outdated* for nginx). On a gated instance the command always copies the rules again, validated, and reloads the web server; a failed copy leaves the previous ones in place and the command fails, after the units it rendered.
- **The release you updated to changed a unit template.** The update's post-verification check `host_units` compares the host's templates with the release's render and, when they differ, records this command in the run's journal, in `bun run update status` (the *to do (as root)* line) and in the server log. It never runs it. On an instance installed before the writable-roots release (its drop-in names no manifest) the command is offered after every update, and its `<i>` is the instance of the `dedalo-ts@<i>` unit the server runs as, or, when that unit cannot be read, the instance the host registry `/var/lib/dedalo-install/instances/` records for the install folder. When neither tells, the check shows the command with `<i>` and says so, but offers no command: put the instance's name there. A server running under a unit the installer does not make (a hand-deployed unit) is offered no command at all.

The command reads the install's record (`/var/lib/dedalo-install/<i>/`), copies the root-run scripts from the release into `/opt/dedalo/instances/<i>/bin/` again, and renders the templates, the drop-ins and the manifest exactly as the installer's `host_units` step does: a template that is missing is written, one that an earlier release shipped (its digest in `deploy/systemd/shipped_digests.json`) is upgraded, one that no release shipped — another installer's, an edited copy — refuses the whole command with nothing written; the drop-ins and the manifest are rewritten from the plan — with a local CA, also the certificate renewal's drop-in (`dedalo-tls-renew@<i>`), so the renewal runs the generator the command just copied with the arguments this release gives it; then `systemctl daemon-reload`. The server drop-in keeps the **runtime its `ExecStart=` runs** — a pin moved by hand ([Updating the Bun runtime](bun_runtime.md)) stays moved — and the host registry's `bun_pin` is set to it afterwards. The command refuses, with nothing written, a server drop-in whose `ExecStart=` it cannot read, a pin that is neither the registry's nor the release's `.bun-version` (a runtime move whose code update is not installed yet: install it, then run the command from that release's archive), and a pin whose `/opt/dedalo/bun/<pin>/bun` is not installed. The instance is **not** restarted: run `sudo systemctl restart dedalo-ts@<i>` when you choose. On a host installed by hand the same applies to the files you wrote — [Install by hand › `host_units`](manual_install.md#manual-host_units) prints the drop-in and the manifest.

**Several instances share the templates**, and a template goes with each instance's drop-in: the server template reads only the roots the drop-in opens, so an instance whose drop-in predates this release would run with a read-only file system at its next restart if the template alone were upgraded. The installer and the command therefore upgrade a shared template **only once every other instance on the host runs this release's drop-ins**. Until then the earlier template is **kept** — every instance keeps running what it runs today — and the command (or the install's `host_units` line) lists each instance that is not there yet with what brings it there. An instance already on this release is named with its own re-render command. For an instance still on an **earlier release**, the command refuses this release's archive, and that release's archive would render its own drop-ins. The line therefore says to update it to this release first (from its own Maintenance panel) and then run its re-render command; the line also says when the two cannot be compared (a checkout without a build stamp). Work through the list; the last instance brought to this release upgrades the template, then re-render and restart the instance you started from. A template that is **missing** is held back the same way while an instance that is not ready holds a drop-in of it (the line says *NOT WRITTEN*): an older release never writes its template under another release's drop-ins.

**An instance on an older release than the host's templates.** Every template the installer writes is recorded with the release that wrote it, in `/var/lib/dedalo-install/template_provenance.json` (root's). When another instance on the host was updated and upgraded a template, the command run for an instance still on an earlier release finds a template its own release cannot have written and refuses, with nothing written: *this instance runs an older release … than the host's templates*. Update that instance to the release named (its Maintenance panel), then run the command from that release's archive. Never remove the template: the other instances run it, and a missing template the record names a later release for is refused the same way. To take the host's templates back to an earlier release on purpose (a rollback), run the same command with `--allow-downgrade`: the earlier release's templates are written and recorded, unless another instance on the host runs a later release or has no release record root can read (`/opt/dedalo/instances/<i>/bin/.release`) — that instance is named, and nothing is written. Two commands on one host never judge and write the templates at the same time: an install, an `--abort` or a re-render holds a host-wide lock (`/var/lib/dedalo-install/template-lock`) from the judgement to the record, and a second one is told which process holds it. On a host whose templates were written before the record existed, the same situation reads as a template *with other content than any release shipped up to this one*; the remedy is the same when another instance runs a later release. The update's `host_units` line keeps offering the command until that happens — that is the rule at work, not a failed re-render. An instance [installed by hand](manual_install.md) has no install record: it is judged by its files instead. Its drop-ins and manifest must equal what this release's [Install by hand › `host_units`](manual_install.md#manual-host_units) writes for it (its user, group and folders from its entry in `/var/lib/dedalo-install/instances/<i>.json`); two lines stay its own, read from its server drop-in: the runtime its `ExecStart=` runs and its `DEDALO_PROXY_BODY_LIMITS` record, so a hand-moved pin or a body cap raised as Check config asks is never a reason to block. When they do not match, the line names the files to rewrite from this release's page — keeping those two lines — then `systemctl daemon-reload`. Any other instance whose install record cannot be read — missing, truncated or of another format — blocks the upgrade too and is named: finish or abort that install first (its re-render command reads that record). It never stops the re-render of the instance you ran the command for.

## Removing an instance

`--abort` removes an instance completely as long as it has never served. An instance counts as served once its unit has run: `host_first_boot` started it, or `--abort` measures that systemd ever ran the unit or that the engine answers on its socket. An install that stopped before the unit ran, even inside that step, is removed whole, even when its engine install finished. The engine child undoes its own install only after it has proved two things. The installer must state that the instance never started. Its database must also still hold exactly the rows it had when the install sealed it.

Once the instance has served, `--abort` undoes only the host steps after the engine install. It keeps the instance, its user, its database and its code, because the database may already hold records. No command removes such an instance. To remove it by hand, work through this list as root, in this order. `<i>` is the instance name, `<user>` its service user, `<dir>` its install folder and `<pgbin>` the PostgreSQL 18 client directory (`/usr/lib/postgresql/18/bin` on Debian and Ubuntu, `/usr/pgsql-18/bin` on the RHEL family).

1. **Take a backup and keep it somewhere else, BEFORE any `--abort`:** `sudo systemctl start --wait dedalo-backup@<i>.service`. It writes into the instance's backup directory, `<dir>/backups/` unless you chose another: the database dumps under `db/`, the media under `media/`, the private directory (`.env`, which holds the salt) under `private/`. Step 7 deletes that directory, so copy it off this host first. The unit runs only while the instance's drop-ins exist, and `--abort` removes them: afterwards the bare template runs `/bin/false`, and the unit is left failed. After an abort, dump the database directly, `sudo -u postgres <pgbin>/pg_dump -Fc dedalo_<i> > dedalo_<i>.dump`, and copy `/srv/dedalo/<i>/dedalo/media/` and `<dir>/private/.env`. Copy with `sudo cp -r`, not `cp -a`, or `chown` the copy to yourself: a copy that keeps the service user as its owner becomes a file of a removed uid after step 9.
2. Stop and disable its units, then clear their failed state: `sudo systemctl disable --now dedalo-ts@<i>.service dedalo-ts-watchdog@<i>.timer dedalo-backup@<i>.timer` (with a local CA, also `dedalo-tls-renew@<i>.timer`), then `sudo systemctl reset-failed 'dedalo-*@<i>.*'`.
3. Remove its drop-ins, one directory per unit of the instance (`dedalo-ts`, `dedalo-ts-watchdog`, `dedalo-ts-rollback`, `dedalo-backup`, `dedalo-backup-alert`, and with a local CA `dedalo-tls-renew`; the server's directory also holds the writable-roots manifest `dedalo-writable-roots.json`): `sudo rm -rf /etc/systemd/system/dedalo-*@<i>.service.d`, then `sudo systemctl daemon-reload`. After an `--abort` they are already gone, and `rm -rf` says nothing.
4. Remove its site file and reload the web server. On nginx this is `/etc/nginx/conf.d/dedalo-<i>.conf` and the rule copies under `/etc/nginx/dedalo/<i>/`. After an `--abort` the site file is already gone.
5. Remove its certificate, if Let's Encrypt issued one: `sudo certbot delete --cert-name dedalo-<i>`. A local CA lives in `/opt/dedalo/instances/<i>/tls/`, removed with that tree in step 7; delete its authority from the staff computers' trust stores too.
6. Drop its database and role: `sudo -u postgres dropdb dedalo_<i>`, then `sudo -u postgres dropuser <user>`.
7. Remove its trees: `<dir>` (with the backups inside it — step 1 copied them off the host), the backup directory when you chose one outside `<dir>`, `/srv/dedalo/<i>/`, `/opt/dedalo/instances/<i>/`, and the installer's record `/var/lib/dedalo-install/<i>/`. Also remove the instance's entry in the host registry, `/var/lib/dedalo-install/instances/<i>.json`. Then its Bun runtime, `/opt/dedalo/bun/<pin>/`, shared by every instance on that pin: the pin is the directory name (`ls /opt/dedalo/bun/`), and you remove it only when no unit and no instance left still uses it, that is when both `sudo grep -rl "bun/<pin>/" /etc/systemd/system/` and `sudo grep -rl '"bun_pin": "<pin>"' /var/lib/dedalo-install/instances/` print nothing (run them after removing this instance's entry and drop-ins): `sudo rm -rf /opt/dedalo/bun/<pin>`. The units are the authority — a pin moved by hand leaves the registry naming the old one ([Updating the Bun runtime](bun_runtime.md#removing-the-old-runtime)). An `--abort` keeps it on the same rule. The installer's own copies of that Bun, `/var/lib/dedalo-install/bun/<pin>/` (the verified download) and `/var/lib/dedalo-install/bun-shared/<pin>/` (the copy its engine child runs), belong to the installer, not to an instance: keep them while you may install on this host again — a later install at that pin reuses them instead of downloading — or, on the same rule, remove them: `sudo rm -rf /var/lib/dedalo-install/bun/<pin> /var/lib/dedalo-install/bun-shared/<pin>`.
8. Remove what the host kept for it: the web server's logs of the instance, `dedalo-<i>.access.log` and `dedalo-<i>.error.log` under `/var/log/nginx/` (Apache: `/var/log/apache2/` or `/var/log/httpd/`), and the timer stamps, `/var/lib/systemd/timers/stamp-dedalo-*@<i>.timer`.
9. Remove the service user and group, but only if the install created them, and only when no file of theirs remains: `sudo find / /tmp /var/tmp -xdev -user <user> -print -quit` must print nothing first (`/tmp` is often a filesystem of its own, which `-xdev` from `/` skips; Bun leaves a `bun-node-<hash>` directory there — remove it). A removed uid is given to the next account created on the host, and that account would own whatever is left. The web server's user is a member of the group (`host_web_site` adds it: `www-data` on Debian and Ubuntu, `nginx` or `apache` on the RHEL family), so take it out first, or `userdel` keeps the group: `sudo gpasswd -d <web user> <group>`. After an `--abort` the web user is already out of the group: `gpasswd` then says it is not a member and exits 3, which is harmless; go on. Then `sudo userdel <user>` and `sudo groupdel <group>`. `groupdel` reports a group `userdel` already removed; that is harmless.

On SELinux hosts, also remove the instance's file-context rules: `sudo semanage fcontext -l -C` lists them.

`--abort` removes a service user and group only when that install created them. An **existing** account used as the service user is never removed — neither by `--abort` nor by anything else the installer does — and neither are its home and its other files.
