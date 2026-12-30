# Backup and restore

> See also: [Best practices](#best-practices) · [Management and maintenance](index.md)

Dédalo manages two databases. The main one is the work system, which holds the full dataset with the ontology and all the data. The second is the publishing system, a copy that holds only the public data. To create a backup, you must back up both systems.

The work-system (PostgreSQL) backup below is TS-native: `src/core/area_maintenance/backup.ts`
spawns the server's own `pg_dump` (version-matched against the running
PostgreSQL server, probing versioned Homebrew installs) into `../private/backups/db`,
behind the "Make Backup" maintenance panel (`make_backup` widget in
`src/core/area_maintenance/widgets/make_backup.ts`). The publishing-system
(MariaDB/MySQL) backup is **out of scope by design**: MariaDB is the diffusion
engine's responsibility, not the work server's, so the panel's MySQL file list
is always empty. Use the manual `mysqldump` steps below for the publishing
system.

!!! warning "The complete backup set"
    The work-system database alone is **not** a backup. The complete set is: the
    matrix database, the vector database (if you enabled semantic search), the
    **media originals**, `../private/` (the secrets and the state), and every
    site-builder instance on the host (if you run the
    [site builder](../using/tools/using_sitebuilder.md)). The nightly backup units
    cover all five — see [The nightly backup](#the-nightly-backup).

!!! note "Recreating a publication database with work data"
    Publishing system is a copy and is possible recreate it doing a publication in work system. But some times will be necessary a copy because the work system is not ready to publish his data.

## Best practices

Before you begin using Dédalo in production, you should set up a backup host, schedule
automated backups, and develop a recovery plan as part of an overall backup strategy.

### Requirements and recommendations

The most important data to backup is the work system. It has the full data and media files to be preserved.
The publishing system should also be backed up, but as this part is a copy of the working system data that may be public, a backup is not mandatory, but highly recommended.

Your backup plan has to be focused on:

- backup databases
- backup media files
- backup configuration files

#### A secondary host for backup

We recommend that the backup host and your Dédalo instance be geographically distant from each other. This ensures that backups are available for recovery in the face of major disaster or network outage at the primary site.

Storage space for the backup host: ~5x the size of the uncompressed Dédalo installation. Example: If you expect that your media files will require a 1TB, your backup host will need 5TB.

Backing up media files requires the most space, so calculate the size of your media files when configuring the backup space. We recommend keeping about 3 full copies of your media files and creating an incremental script for daily changes.

Use a RAID system for your backup; we recommend RAID 5 or RAID 6. RAID 5 is designed to survive 1 failed hard drive at a time, RAID 6 to survive 2. If your backup is large storage with many hard drives, RAID 6 may be necessary.

#### What to back up and how often

priority | What? | How often? | Backup retention |  How to backup?
---| --- | --- | --- | ---
mandatory | Work system database containing all of Dédalo data - postgreSQL | daily backup (full) | Keep last 30 days. Keep last 12 months, keep every year copy | see how to make a [full work system database backup](#backup-the-work-system)
mandatory | Media files | daily (incremental) | keep daily, keep weekly, keep monthly| create a rsync or similar [scrip to create an incremental backup](#creating-an-incremental-script-for-media-files)
high | Publishing system database containing public data - MariaDB/MySQL  | monthly backup(full) | Keep for 30 days | see how to make a [full publishing system database backup](#backup-the-publishing-system)
medium | All config Dédalo files | daily backup | Keep for 30 days | [Create an archive of Dédalo config](#backup-a-dedalo-config-files) files and copy to backup server
low | Dédalo codebase | monthly backup | Keep for 1 month | create an archive of Dédalo site files and copy to backup server, it is not mandatory because Dédalo code is possible to install again
medium | log files (reverse proxy access logs, the Dédalo server's own process output, PostgreSQL logs, MariaDB/MySQL logs, etc.) | daily backup | Keep for 6-24 months | Copy any new log files to the backup server. Log files are listed in the Logging section.

## The nightly backup

Every installation that runs under systemd has a nightly backup job; the
compose stacks have their `backup` service ([Docker › Backups](../install/docker.md#backups-from-a-container)).

**An instance installed by the installer** runs, as the instance user,
`dedalo-backup@<i>.service` with its `dedalo-backup@<i>.timer`, writing to the
instance's backup directory (`/home/ded_<i>/backups` by default). With
`--backup-site-builder`, the site-builder store runs as root in its own unit,
`dedalo-backup-site-builder@<i>.service`, with no access to the instance's
`.env`. The install's last step (`host_backup_verify`) ran the set once and
checked that **every** expected store succeeded before it enabled the timer.
Check it at any time:

```shell
systemctl list-timers 'dedalo-backup@*'
cat /home/ded_<i>/backups/state/LAST_OK          # the stores of the last good run
journalctl -u dedalo-backup@<i> -n 50
```

**The backup reads `../private/.env` by the same rules as the engine.** Quotes, `#`, `$`
and backslashes mean the same to both, so the password that logs the engine in is the one
the backup uses. A line the engine refuses (a comment after a value, a quote that is not
closed) stops the backup too, and the journal names the line and the key, never the value.
Only the keys the backup needs are read: the file is never run, and its other lines never
reach `pg_dump` or `rsync`.

Two things stop the database and media backups although Dédalo itself runs: a NUL byte
anywhere in the file, and a value the backup needs that is not UTF-8 text (a password saved
in Latin-1, for example). The scripts cannot be sure to read what Dédalo reads, so they
refuse instead of guessing. Save the file as UTF-8.

Units written by an earlier release read the file through systemd, which drops a backslash
outside quotes. Until you [re-render them](../install/multi_instance.md#re-rendering-the-units),
keep a value with a backslash in single quotes: `DB_PASSWORD='ab\cd'`.

**With `DB_SSLMODE=verify-ca` or `verify-full`**, the nightly `pg_dump` checks the certificate
of the PostgreSQL server too, and it does not read the authorities the engine knows. Put the
authority's certificate in `~/.postgresql/root.crt` of the service user, or name the file in
`../private/.env` with `PGSSLROOTCERT=<file>`. For a public authority and `verify-full`, use
`PGSSLROOTCERT=system` (PostgreSQL 16 programs or newer). Without it the backup fails.

**A host set up by hand** runs the SAME units: the shared templates
`dedalo-backup@.service` and `dedalo-backup@.timer`, each with the instance's own
drop-in `/etc/systemd/system/dedalo-backup@<i>.service.d/10-dedalo-install.conf`
([A host set up by hand › `host_units`](../install/manual_install.md#manual-host_units)).
So the commands above apply unchanged, with `<i>` the instance name and the paths of
its own install folder and backup directory. The optional site-builder store is
`dedalo-backup-site-builder@<i>.service` there too: it runs as root in a unit of its
own, reads no `EnvironmentFile`, runs its scripts from the root-owned
`/opt/dedalo/instances/<i>/bin/`, and writes to `/var/backups/dedalo-site-builder/<i>`.
A failed run fires `dedalo-backup-alert@<i>.service` (the set, as the service user) or
`dedalo-backup-site-builder-alert@<i>.service` (the site-builder store).

Each unit declares the stores it promises (`DEDALO_BACKUP_EXPECTED_STORES`), and
a run that leaves one of them without a status fails, so a truncated store list
cannot report success.

The site-builder store's alarm runs as root and writes its `BACKUP_FAILED` beside
that store's own verdict, and only a successful site-builder run removes it: the
set's own success never does. This holds for the single-unit reference set of
`deploy/` too ([The single-unit set](../install/manual_install.md#the-single-unit-set)):
there the store is `dedalo-backup-site-builder.service` and its alarm
`dedalo-backup-site-builder-alert.service`, writing to
`/var/lib/dedalo/backup-site-builder/`. Install that alarm unit with the others.

**Mail on failure.** Every backup alarm, the site-builder ones included, can also
mail the failure through the host's `sendmail`. One root-owned file sets it for
all of them:

```shell
sudo install -d -m 0755 /etc/dedalo
echo 'DEDALO_BACKUP_MAILTO=collections@museum.example' | sudo tee /etc/dedalo/backup-alert.conf
sudo chmod 0644 /etc/dedalo/backup-alert.conf
```

The alarm reads this one line and does not run the file. It ignores the file,
with a line in the journal, when the file is not owned by root or when its group
or anyone else can write to it. If you set the address before with
`systemctl edit dedalo-backup-alert@.service` (`Environment=DEDALO_BACKUP_MAILTO=…`),
that setting still applies to that alarm and takes precedence over the file there.
It never reached the site-builder alarms, so write the file as well.

**How long the database dumps are kept.** Each run writes a full dump, so the
job prunes them after the new one is verified: it keeps the 14 newest nightly
dumps and the newest dump of each of the last 12 months (`--keep 14
--keep-monthly 12` in the unit; in the compose stacks `DEDALO_BACKUP_KEEP` and
12). It removes only its own nightly series, the files named
`<stamp>.<database>.postgresql_timer.custom.backup`. Dumps made from the maintenance
panel or before a code update, and files under any other name, are never pruned,
so remove those yourself when you no longer need them (the Docker image updater
keeps its own 5 newest pre-update dumps). A file you copy into the directory
**under the series' own name is part of the series and is pruned** like a nightly
dump: give a dump you want to keep another label or another name.

"Newest" is read from the date in the file name. A dump whose date is later than
the clock at the time of the run (written while the host's clock was wrong) is
not counted and not removed: the run names it in a warning in the journal. Check
the clock, then move or rename those files. A dump the job was killed while
writing (`.part`) is checked by a later run: a complete one is kept, a damaged one
is set aside as `.orphaned`. The run after that reads it again: it removes it only if the file is still damaged, gives a complete one back its normal name, and leaves one it cannot read for a later run.

**After an update, re-render the units once.** The installer's units run root-owned
copies of the backup scripts, in the instance's `bin` directory. An in-app code
update does not replace those copies, and it does not rewrite the unit's drop-in,
where `--keep` is set. A systemd install updated in-app from a release before
7.0.0-beta.10 therefore keeps every dump and prunes nothing, and **no alarm reports
it**: the old script has no `--keep` check. Run the installer's `--refresh-units`
as root once after updating; it copies the scripts and rewrites the drop-ins
([Re-rendering the units](../install/multi_instance.md#re-rendering-the-units)).
On a host set up by hand, install the scripts and render the units again. Only
the current script with an old command line (a compose file or a hand-rendered
unit without `--keep`) keeps the dump and then exits with status 3, which raises
the alarm. The media and `private` copies keep 14 dated generations.
When the backup directory lies inside the folder being copied
(`<install folder>/private/backups`, for example), its backups (`db`, `rag`, `media`,
`private`, `state`) are left out of the copy, so no generation holds earlier ones. Any
other folder in it is copied.

## Backup the work system

Work system use PostgreSQL database, doing a backup of this database you will create the full copy of your data.

You can perform a backup in different ways:

### Automatic backup

The database is dumped every night by the timer of your host or by the `backup`
service of your container stack: see [The nightly backup](#the-nightly-backup). To
change the hour, change that timer or that service. The server itself schedules
nothing: neither a login nor a save starts a backup.

Two keys of `../private/.env` belong to backups:

- `DEDALO_BACKUP_DIR` is the directory of every database dump: the nightly ones, those
  of the *Make backup* button and those made before an update. Keep it on another disk
  than the database. On an instance with systemd units, do not change the key to do
  that: mount the other storage at the directory the installation chose, or the server
  refuses to start ([Re-rendering the units](../install/multi_instance.md#re-rendering-the-units)).
- [`DEDALO_BACKUP_TIME_RANGE`](configuration/config.md#defining-backup-time-range) is
  the age, in hours, at which a code update judges the newest dump too old and asks
  for a new one. It makes no backup.

### Manual backup

But in some times you will need do a backup manually to fix a specific point. It can be useful to update major version or change the server.

To create a full copy of Dédalo work system manually, follow this:

1. Log in as **root** (the superuser). Starting a dump is a superuser-only
   action: a global administrator sees the panel and its list of existing
   backup files, but the "Make backup" button answers
   `perm.superuser_required`. A dump runs in the shared maintenance lane and
   holds it for minutes. Leaving it open to every administrator let
   repeated presses starve the other maintenance actions.
2. Enter into Maintenance panel:

    > System administration -> Maintenance

3. Locate the "Make Backup" panel
4. Press the "Make backup" button.
5. Wait to be finished.

The panel will indicate the directory of the copy, it will be storage into bk directory in the server and it will be named with the date, name of the database, as:

> 2023-09-09_205044.my_dedalo_db.postgresql_1_forced_dbv6-0-0.backup

The file lands in `../private/backups/db` (`getBackupDir()` in
`src/core/area_maintenance/backup.ts`), and the name carries a `.custom.`
infix before the extension (custom `pg_dump -F c` format, e.g.
`2026-07-04_205044.my_dedalo_db.postgresql_-1_forced_dbv7-0-0.custom.backup`)
— otherwise the naming follows `<date>.<db>.postgresql_<user>[_forced]_dbv<version>`.
The user-id segment is always `-1` (superuser), since only the superuser may
start a dump.

The database segment is what makes a dump count. Before a destructive maintenance
action or a code update, the engine looks for a fresh dump it can fully read, and
it considers only files named `<date>.<this database>.<anything>.backup`. A dump of
another database in a shared backup directory, or a file you copied in under
another name, is not this database's restore point. Name a hand-made dump the same
way (for example `2026-08-29_033000.my_dedalo_db.postgresql_manual.custom.backup`)
if it should count.

### Making a manual backup in the server shell

If you want create a backup using the server shell, you can easily backup full Dédalo data using the following command.

```shell
pg_dump -h /tmp -p 5432 -U "dedalo_database_user" -F c -b dedalo_database_name  > "../dedalo_backup_database.backup"
```

You can see `pg_dump` official documentation [here](https://www.postgresql.org/docs/current/app-pgdump.html).

## Restore a backup for the work system

A restore is a procedure the engine owns. Do not run `pg_restore` by hand
against a live database: `pg_restore` continues past errors by default, so a
run whose copy of one table failed leaves that table's OLD rows beside restored
neighbours, and nothing you can see distinguishes it from a successful restore.
The engine's restore door does the whole procedure in the right order, refuses
at the first thing that is wrong, and leaves your database exactly as it was
whenever it refuses.

To restore a backup on a **new** server, where Dédalo is not installed yet, give the
file to the installer: [An existing project](../install/installer_reference.md#an-existing-project).
The procedure below is for a server that already runs Dédalo.

You need shell access to the server with administration privileges, and the
database user Dédalo connects with needs the `CREATEDB` privilege (the door
builds the restored database beside the current one and swaps them by name):

```sql
ALTER ROLE dedalo_database_user CREATEDB;
```

The commands below name an instance `<i>` installed by the installer. A host set up
by hand uses the same units (`dedalo-ts@<i>`, `dedalo-ts-watchdog@<i>`) and runtime
(`/opt/dedalo/bun/<pin>/bun`); only its install folder may differ: run the door from
`<install folder>/dedalo` as its service user ([The layout](../install/manual_install.md#the-layout)).
A Docker stack has none of these units: use
[Restoring a database dump in a container](../install/docker.md#restoring-a-database-dump-in-a-container).

1. Stop the engine, and the watchdog timer that would restart it:

    ```shell
    systemctl stop dedalo-ts@<i>.service dedalo-ts-watchdog@<i>.timer
    ```

    The door refuses while anything is still connected to the database — it
    tells you which connection, by process id.

2. Run the door with the backup file:

    ```shell
    cd /home/ded_<i>/dedalo
    sudo -u ded_<i> /opt/dedalo/bun/<pin>/bun scripts/restore.ts /home/ded_<i>/backups/db/2026-08-29_033000.dedalo_<i>.custom.backup
    ```

    What it does, in order: it reads the WHOLE file to prove it is a complete
    dump (a file cut short by a failed backup passes every cheaper check);
    checks that nothing is connected; restores into a new, empty database in
    one transaction that either lands completely or not at all; renames your
    current database to `<name>_pre_restore_<stamp>` and the restored one to
    `<name>`; runs the reconcile checks a restore needs (the media counters are
    repaired, the rest are reported); writes a report to
    `<backups>/restores/<stamp>.json`; and switches maintenance mode on so an
    engine started early lets only superusers in.

    Exit status `0` means restored with nothing left to decide; `2` means
    restored, and the report lists checks HELD for your decision (the
    `reconcile` panel in the maintenance area, or `bun scripts/reconcile.ts`);
    `3` means **RESTORED, but the report is incomplete**: the swap happened, so
    your database name now holds the restored dump and the previous data is
    kept as `<name>_pre_restore_<stamp>` (never dropped on this path, even with
    `--drop-previous`), then the reconcile checks or the report file failed —
    the message starts `recovery.restored_report_incomplete`, names both
    databases and the cause; read it before starting the engine. `4` means
    **the swap failed half-way**: the restored database could not take your
    database's name, and your previous database could not be renamed back
    either, so NO database holds `<name>` now. Both are kept, the previous one
    as `<name>_pre_restore_<stamp>` and the complete restore as
    `<name>_restoring_<stamp>`; the message starts `recovery.swap_incomplete`
    and names both. Rename one of them to `<name>` by hand
    (`ALTER DATABASE … RENAME TO …` from the `postgres` database) before
    starting the engine. `1` means it refused or failed BEFORE the swap
    (`recovery.restore_failed` and the other refusals), and your database is
    untouched; when the swap itself failed but your database was renamed back,
    the complete restore is left in `<name>_restoring_<stamp>` for you to drop
    or keep. `--drop-previous` drops the previous copy only after the report
    is written. A failure after the connection check (`1`, `3` or `4`, for
    example a role without `CREATEDB`) has already switched maintenance mode
    on, and the
    message says so: switch it off from the maintenance area if you will not
    run the door again.

3. With the engine still stopped, restore the media files from a backup
   generation older than the problem ([with this command](#backup-of-media-files)).
   If you restored any, raise the record counters above the media files again, so
   that no new record takes the files of a lost one. Without `--apply` the command
   only lists what it would change:

    ```shell
    cd /home/ded_<i>/dedalo
    sudo -u ded_<i> /opt/dedalo/bun/<pin>/bun scripts/reconcile.ts run counters_media --apply
    ```

4. Start the engine **and its watchdog timer** again. Stopping a timer leaves it
   off until the next boot, and without it a failed code update is never rolled
   back:

    ```shell
    systemctl start dedalo-ts@<i>.service dedalo-ts-watchdog@<i>.timer
    ```

    Maintenance mode is still on, so only superusers can enter. Log in as `root`
    and rebuild the media derivatives with the *update cache* tool. It is a tool
    of the running engine: it cannot run while the engine is stopped. Then switch
    maintenance mode off from the maintenance area, once you have read the report.

5. When the restored system is accepted, drop the previous copy — it is a full
   second database on the same disk:

    ```sql
    DROP DATABASE my_dedalo_db_pre_restore_20260829_033000;
    ```

    (or pass `--drop-previous` to the door to skip keeping it).

To restore into a database with a different name — for a rehearsal, or a fresh
server — pass `--database other_name`; when that database does not exist yet
the door simply creates it, and nothing is renamed. This is a REHEARSAL, and
the door treats it as one: it verifies, restores and swaps, but it does not
run the reconcile checks and does not switch maintenance mode on — both belong
to the database in your `.env`, the one the running engine serves, so a
rehearsal is safe while the engine is up. Its verdict is the record count in
`other_name`, which you read yourself; drop that database when you are done.
Rehearse a restore quarterly this way: a backup that has never been restored
is a hypothesis.

## Backup of media files

Media files are the most large data to be backup, usually it will be a large list of image, audiovisual, pdf, and other documents. If your Dédalo project has large audiovisual files, or thousands or millions image files, you will expect a server with large storage (TBs instead GBs) and your backup storage need to be set to retain almost 3 copies of the media files.

The [nightly backup](#the-nightly-backup) (or the `backup` service of the
compose stacks) already copies the media originals as
dated generations: each night's copy is a directory named by its timestamp in
which unchanged files are hard links into the previous night's, so fourteen
generations cost little more disk than one, and a file deleted by mistake is
still in every generation older than the mistake. The number kept is the
`--keep` value of the job. To restore, copy the generation you want back over
the media directory — never the newest one if the newest one already contains
the mistake:

```shell
rsync -a --keep-dirlinks --exclude /.publication "<backup directory>/media/<generation>/" "<media directory>/"
```

**Leave `.publication` out.** That directory of the media tree says which
records' files anyone may open now. The nightly copy does not include it, but a
generation made by 7.0.0-beta.10 or earlier does, and putting it back would open
again the media of records unpublished or deleted since that night. If it was
lost with the media, or was restored by mistake, run **Rebuild media index** in
Maintenance ([Media protection](configuration/media_protection.md#the-media_control-widget)):
it writes the markers again from the publication databases. Until then published
media stays closed to visitors.

**Temporary uploads are not in the copy.** The nightly copy leaves out one more directory,
the one where uploads are assembled and wait for their import
([`DEDALO_UPLOAD_TMP_SUBDIR`](configuration/config.md#defining-the-upload-staging-directory),
`upload/service_upload/tmp` by default). Any other directory is copied, whatever its name.
After a restore Dédalo makes the directory again, and a file that was uploaded but never
imported must be uploaded again. If the value is one Dédalo refuses (empty, outside the
media directory, or inside a media type directory), or it is or holds another directory
Dédalo uses (`import`, `upload`, `html_files`, `export/files`), the backup copies
everything and says so in the journal. Every run names the directory it left out. Generations made before this rule keep what they hold until `--keep`
removes them.

A media type directory (`image`, `av`…) that is a symbolic link to another
volume is copied as what it holds. `--keep-dirlinks` keeps such a link in the
media directory you restore into; without it, the link is replaced by a
directory on the system disk. Links deeper in the tree are copied as links, and
Dédalo does not use the files behind them. On a production installation, mount the
volume at the type directory instead of linking it: the service cannot write
behind such a link ([`MEDIA_PATH`](configuration/config.md#defining-media-base-path)),
and it does not start with one. Elsewhere, the link must belong to the account
that runs Dédalo. The web server follows a link only when it and its target have
the same owner, and a link that root makes belongs to root: every file of that type
then answers 403, while Dédalo itself reads them. Make the link again as the account
that runs Dédalo:

```shell
sudo -u <service user> ln -sfn "<the volume's image directory>" "<media directory>/image"
```

The media backup fails, and raises the backup alarm, when the media directory is
empty, or one of its media type directories is missing or holds no file, while an
earlier generation holds files of it, or when a linked directory leads nowhere: the volume is not mounted.
Nothing is copied and the earlier generations stay. Mount the volume and run the
backup again. If you did empty the directory on purpose, move the generations
that still hold it out of the backup directory.

If you write your own script instead, keep the same rule: never a single
mirror that deletes on the destination what was deleted at the source (`rsync
--delete` into one directory is ONE copy, and it follows the mistake). Use
dated `rsync --link-dest` generations, or filesystem snapshots.

### Creating an incremental script for media files

You can use rsync with a cron or other backup solution to create a incremental script.

```shell
rsync -avzui --human-readable --copy-dirlinks --exclude=/media/.publication --exclude=/media/upload/service_upload/tmp --progress --log-file="../my_backup_scrip_log$(date +%Y%m%d%H%M%S).log" -e "ssh -p 33333" "../dedalo/media" my_user@my_backup_sever.dedalo.dev:/backup/my_host/daily
```

`--copy-dirlinks` copies what a linked media directory holds. Without it the
backup keeps only the link. `--exclude=/media/.publication` leaves out the files
that say what is public now: restoring old ones opens unpublished media again.
The second `--exclude` leaves out the temporary uploads.

!!! note "ssh access to backup host"
    If you want to run the script automatically, maybe you will need to create a ssh keys access to backup system to log it directly without password. You can set it following this [instructions](https://help.ubuntu.com/community/SSH/OpenSSH/Keys) or [this](https://www.digitalocean.com/community/tutorials/how-to-set-up-ssh-keys-on-rocky-linux-8).

And you can create a con job to execute it as:

```cron
00 01 * * * ../dd_backup_rsync/my_backup_daily.sh
```

You can read about rsync [here](https://rsync.samba.org)

You can add more scripts to create a weekly or monthly backups in the same way.

## Backup the publishing system

The publishing system uses the MariaDB/MySQL database. By backing up this database, you will create a copy of the data that was published, a copy of the public data.

The maintenance panel makes no backup of the publishing database: MariaDB is the
diffusion engine's database, not the work server's. Back it up from the server
shell:

### Making a manual backup in the server shell

 The simplest way to make a full copy of the MariaDB/MySQL database is to run the mysqldump command with this set of parameters:

```shell
mysqldump -u publishing_bd_user_name -p -v my_publishing_database > mysql_dump_my_publishing_database.sql
```

!!! note "Using MariaDB"
    If you are using a MariaBD > 11.0, you will need to use `mariadb-dump` instead `mysqldump`

Optional: if you want to compress the backup:

```shell
tar zcf mysql_dump_my_publishing_database-$(date +%Y-%m-%d-%H.%M.%S).sql.tar.gz mysql_dump_my_publishing_database.sql
```

## Restore a backup of publishing system

You can use Adminer or other database tools to import the file that you previously created, or restore the DB backup by running the following command. The name after the options is the database to restore into, not the name of the file:

```shell
mysql -u publishing_bd_user_name -p -v my_publishing_database < mysql_dump_my_publishing_database.sql
```

The database must exist: the file creates the tables, not the database. If it was lost, create it first with an account that may do so: `CREATE DATABASE my_publishing_database;`, and give the publishing user its access again.

!!! note "Using MariaDB"
    If you are using MariaDB > 11.0, use `mariadb` instead of `mysql`

## Backup of site-builder instances

If you run the [site builder](../using/tools/using_sitebuilder.md), each of its
instances on the host is part of the backup set: its declaration and secrets,
its workspaces and each site's webspace. The store runs as root in its own unit
(`dedalo-backup-site-builder@<i>.service` on an installer instance, asked for
with `--backup-site-builder`; `deploy/dedalo-backup-site-builder.service` on a
host set up by hand), never beside an instance's `.env`; on a host with no
site-builder instance it copies nothing. The destination holds root-owned
secrets, so treat it like the `../private/` copy. A host running several Dédalo
instances backs the site-builder instances up from **one** instance only, since
the store covers the whole host (see [several instances](../install/multi_instance.md)).

## Backup a Dédalo config files

Config files store your environment, database configuration access, API access and other important information. Backup the config files ensure you that this information will be preserved in case of server failure, and it that could be necessary to restore a backup because the password encryption system need a keys stored into the config files.

The most important situations will happen in  case you lose the configuration files could be:

- you can loose the access to the database user, and will need use a pw reset in postgreSQL or MariaDB
- you will need to rebuild all Dédalo passwords
  
Both situations are reversible but are not simple processes.

Configuration files do not change every day and usually only change when new features are required or some changes are set into the work system, so it's not mandatory to create a daily backup, but it's high recommendable create a script to automate the backup process. We recommended a monthly backup of the config files.

Dédalo keeps its per-install configuration and secrets outside the code tree
entirely, in `../private/` (a sibling of the install tree — see the
`check_config` widget's `computeCheckConfig`, in
`src/core/area_maintenance/widgets/check_config.ts`, which reports these exact
sources): `.env` (credentials/config), `ts_state.json` (maintenance mode,
notification and menu overrides) and the sessions database.
Back these up together, e.g. `tar cvfz dedalo_configuration.tar.gz ../private`.
