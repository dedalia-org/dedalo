# Publication host troubleshooting

> See also: [Guided install reference](publication_host_init.md) · [Manual install](publication_host_manual.md) · [Running a publication host](publication_host_operations.md)

What a refusal or a red row means, and its fix. The first part has one entry for every item
`provision init` can report, by its id; the rest is grouped by where the message appears.
The commands use the example names; `provision` runs as in
[step 4](publication_host_manual.md#4-provision). A *step N* named on this page is a step of the [manual install](publication_host_manual.md).

## init items, by id {#init-items}

init prints an item by its title. Its id appears in the report's lists 1 and 2 as
`[<id>]`, in the `--decide` line under a decision (`to answer it without being asked:
--decide <id>=<option>`), in the outcome lines and in the journal. Each id has one entry
below, at the anchor `#init-<id>` with every `.` and `_` written `-` (`host.os` is
`#init-host-os`). An id that ends in `<sha8>` names one file: its entry covers every file.

Most items are only ever *already right* or *will change* on a healthy host; the entry says
what stops them when they cannot.

### The host {#init-items-host}

#### `host.os` {#init-host-os}

*operating system*. init supports Debian 12 and 13, Ubuntu 24.04 and 26.04, and RHEL, Rocky
and Alma 9 and 10. On any other system it stops here, before it changes anything, and names
the manual guide. **Fix:** a supported release, or the [manual install](publication_host_manual.md).
On Ubuntu 22.04 the reason is its polkit 0.105, which ignores the agent's rules file.

#### `host.panel` {#init-host-panel}

*hosting panel*. A hosting panel (Plesk, cPanel, ISPConfig, Virtualmin, HestiaCP and the
like) manages this host and rewrites the web server's files itself, so init stops. **Fix:**
follow the [manual install](publication_host_manual.md) with the panel's own tools.

#### `host.systemd` {#init-host-systemd}

*systemd*. The units need systemd 249 or newer (`LoadCredential=`, `ProtectProc=`, `SocketBindAllow=`). **Fix:**
upgrade the host; EL 8 is [not supported](publication_host_rhel.md#el-8-is-not-supported).

#### `host.polkit` {#init-host-polkit}

*polkit*. The agent starts the root service that applies the media rules through one polkit grant:
polkit must be installed, 0.106 or newer, and startable. **Fix:** `apt install polkitd` / `dnf install
polkit`; for a masked unit `systemctl unmask polkit.service`; when the system bus cannot start
it, reinstall the package (the
[guided install table](publication_host_init.md) has the row).

#### `host.mariadb` {#init-host-mariadb}

*MariaDB is not installed on this server* (or *is not running*). The public APIs read the
published data from MariaDB, and init configures them against one this server reaches; it
installs no database server. It looked for MariaDB's socket file, for something listening on
port 3306, and asked systemd for the unit of a MariaDB or MySQL server under each name it goes
by (`mariadb.service`, `mysql.service`, `mysqld.service`, or an instance such as
`mariadb@museum.service`). **Fix:** `apt install mariadb-server` / `dnf install mariadb-server`
(a server that is installed but stopped: init names its unit and prints the
`systemctl enable --now` line for it), then run init again: it creates the databases and the
read-only account itself.

The same stop comes on a later run, when MariaDB has stopped since. The APIs' configuration
files on this server read from this machine's MariaDB, so the instance is not right while it is
down: API v2's health check answers 503. init then stops before anything, with the
`systemctl enable --now` line, and never says *everything is already right*.

When MariaDB is reachable somewhere init does not look, run init with
`--decide host.mariadb=elsewhere`. That covers a MariaDB on another machine, one in a
container (it has no unit of those names), and one on a socket file or a port of its own. init
then asks where it is, its socket file or its host and port, and the account you create there.
The answer is remembered from the run you give it to, also when that run stops later for
another reason: the next run needs no flag. To take it back, run init once with
`--decide host.mariadb=manual`.

#### `host.web` {#init-host-web}

*web server*. init found no `apache2`, `httpd` or `nginx` unit (it never installs one), or
both are installed and the draft names neither: then it asks which one serves the site,
proposing the one that runs. **Fix:** install the web server with the command init prints,
or choose.

#### `host.php_mode` {#init-host-php-mode}

*how PHP runs in the web server* (v1 only). A fact, always *already right*: which PHP
handler and module the web server loads. Nothing to fix; it explains how the
[v1 include](publication_host_manual.md#9-map-the-apis-into-the-sites-virtual-host) keeps v1
in its own pool.

#### `host.fpm_install` {#init-host-fpm-install}

*PHP-FPM* (v1 only). No PHP-FPM of a supported version (8.1 or newer) is installed, or the
one the draft declares is missing. **Fix:** the install command init prints; on RHEL, Rocky
and Alma see [PHP-FPM](publication_host_rhel.md#php-fpm-v1-only).

#### `host.web_version` {#init-host-web-version}

*web server version*. The web server's version could not be read, or is older than the lines
init adds need. **Fix:** upgrade the distribution's web server package.

#### `host.kernel` {#init-host-kernel}

*kernel*. The running kernel is older than Bun's documented floor (5.1), usually a
hand-booted old kernel. **Fix:** boot the distribution's own kernel.

#### `host.noexec` {#init-host-noexec}

*noexec mounts*. A directory root runs code from is on a filesystem mounted `noexec`. Under
the home it excludes the home layout; under `/opt` it stops init. **Fix:** remount without
`noexec`, or choose the `system` layout ([hardened hosts](publication_host_rhel.md#hardened-hosts-noexec-and-fapolicyd)).

#### `host.fapolicyd` {#init-host-fapolicyd}

*fapolicyd*. Never a stop: fapolicyd is installed, and `provision apply` writes the instance's
rule file, `/etc/fapolicyd/rules.d/40-dedalo-pubhost-<instance>.rules`, and has fapolicyd read
it. There is nothing to run by hand
([fapolicyd](publication_host_rhel.md#hardened-hosts-noexec-and-fapolicyd)).

#### `host.fapolicyd_mounts` {#init-host-fapolicyd-mounts}

*fapolicyd and the services*. Right with `allow_filesystem_mark = 0`, fapolicyd's default: the
sandboxed services run unchecked by it. A decision when it is `1`: fapolicyd then also checks the
sandboxed web server, which is denied the untrusted `.js` it serves (*403 Forbidden*), and
polkit's own rules stop loading. **Fix:** set it back to `0` with the commands init prints
([RHEL page](publication_host_rhel.md#hardened-hosts-noexec-and-fapolicyd)).

#### `host.fapolicyd_work` {#init-host-fapolicyd-work}

*fapolicyd and the work system*. A decision: the work system runs on this machine, fapolicyd is
installed, and no Dédalo rule file lets the work system's Bun run and open its checkout, so the
pairing fails with `EPERM` (*Operation not permitted*). **Fix:** run the commands init prints, as
root: they write `/etc/fapolicyd/rules.d/40-dedalo-work-<account>.rules` (directories only, no
trust entry) and load it with `fagenrules --load`. When init prints no command and says *no rule
is printed for the Bun at …*, that Bun's directory is not root's alone, or it holds other
programs (a Bun at `/usr/local/bin/bun`: the rule would let every account run everything in
`/usr/local/bin`), or it could not be listed: install Bun under
`/opt/dedalo/bun/<version>/`, point the work system's service at it, and run init again
([the work system under fapolicyd](publication_host_rhel.md#the-work-system-under-fapolicyd)).

#### `host.unit_sandbox` {#init-host-unit-sandbox}

The web server's unit (and PHP-FPM's, for v1) runs in a systemd sandbox that hides a
declared path (`ProtectHome=`, `InaccessiblePaths=`, `TemporaryFileSystem=`). **Fix:** read
the unit with `systemctl cat <unit>` and its drop-ins, let it see the paths
(`systemctl edit <unit>`), or choose the `system` layout.

#### `host.remi_label` {#init-host-remi-label}

*Remi's PHP-FPM socket directory label* (v1, SELinux). The directory of the Remi pool sockets
is not `httpd_var_run_t`: the package's label is broken, and init does not override it.
**Fix:** `restorecon -Rv /var/opt/remi/php<NN>/run`, else `dnf reinstall php<NN>-php-fpm`.

#### `host.fpm_config_test` {#init-host-fpm-config-test}

*PHP-FPM's configuration test fails* (v1). `php-fpm -tt` refuses the configuration, so init
cannot read the pools and PHP-FPM itself could not restart. The item quotes PHP-FPM's error
lines. A pool whose working directory (`chdir`) is missing is named, with the command that
creates it; when it is this instance's own v1 pool, left by an earlier run, create its
directories and `provision apply` sets their owner and mode. **Fix:** what the lines name,
then run init again.

#### `host.fpm_cli` {#init-host-fpm-cli}

*PHP CLI* (v1). The chosen PHP-FPM version has no command-line PHP, which checks v1
releases. **Fix:** install it with the command init prints (`php8.3-cli`, for example).

#### `host.cpu` {#init-host-cpu}

*CPU and C library*. A musl system, or a CPU with no Bun build (x86_64 and aarch64 only).
**Fix:** a glibc host on one of those CPUs.

#### `host.tools` {#init-host-tools}

*tools*. `unzip` is missing and this run needs it to unpack Bun. **Fix:** `apt install unzip`
/ `dnf install unzip`.

#### `host.chattr` {#init-host-chattr}

*chattr*. `chattr` (the `e2fsprogs` package) is missing, and `apply` makes the audit trail
append-only with it. **Fix:** `apt install e2fsprogs` / `dnf install e2fsprogs`.

#### `host.nss` {#init-host-nss}

*account databases (NSS)*. A fact: the accounts come from local files, or from a directory
service. With a directory service every account is looked up by name before it is created,
and the socket group is checked by hand
([`account.engine_group`](#init-account-engine-group)).

#### `host.selinux` {#init-host-selinux}

*SELinux*. SELinux is managed only on RHEL, Rocky and Alma with the `targeted` policy.
SELinux enforcing or permissive on Debian or Ubuntu, or another policy, stops init. **Fix:**
the manual install, or the `targeted` policy.

#### `host.selinux_tools` {#init-host-selinux-tools}

*SELinux tools*. `semanage`, `restorecon` or `getsebool` is missing. **Fix:** `dnf install
policycoreutils-python-utils` and `dnf install policycoreutils libselinux-utils`.

#### `host.root_context` {#init-host-root-context}

*root's SELinux context*. The root shell runs in a confined domain (`id -Z` shows `sysadm_t`
or `staff_t`). **Fix:** log in as root in `unconfined_t`, then run `install.sh` again.

### The declaration {#init-items-declaration}

#### `declaration.fields` {#init-declaration-fields}

*the declaration fields init fills*. Every field init filled, with where its value came from
([the draft](publication_host_init.md#the-draft)). It stops when a setting cannot be worked
out or a combination is refused, naming the field. **Fix:** edit the draft, then run
`install.sh` again.

#### `declaration.apis` {#init-declaration-apis}

*the Publication APIs this instance serves*. A fact: v2 only, or v1 and v2, from the draft's
`apis` or its `v1` block. To change it, change the draft.

#### `declaration.layout` {#init-declaration-layout}

*layout*. Where this install keeps its state, Bun and the agent's code: the site's home or
the system directories ([the two layouts](publication_host_concepts.md#the-sites-home-or-the-system-directories)).
A decision when the home cannot be given to root: init then offers only `system`, naming the
reason. **Fix:** accept `system`, or fix the reason and run init again.

#### `declaration.fpm` {#init-declaration-fpm}

*the PHP-FPM install v1's own pool runs in* (v1). Several PHP-FPM installs exist: choose the
one whose version runs the v1 API.

#### `declaration.vhost` {#init-declaration-vhost}

*vhost*. Exactly one existing virtual host must serve the domain; init never creates one and
never guesses ([the site's virtual host](publication_host_init.md#the-sites-virtual-host)).
It stops with *only redirects claim it: the vhost they send to (the TLS one) is missing* (create
the TLS one, certbot does) or *port 443 has 2 different vhosts claiming ServerName …* (keep
one), and asks when the site is served on several ports, proposing the TLS one. With several
virtual hosts and no single TLS one it recommends none.

#### `declaration.work_unit` {#init-declaration-work-unit}

*the Dédalo work engine this instance pairs with*. Several Dédalo services run here: choose
the one to pair with; its account and group follow. When none runs and the draft names no
socket group, the item is titled *the group that may reach the publication agent* and stops:
take the draft from the panel (it carries the `work` block and `engine_group`), or create a
group with the account that runs Dédalo alone in it (the commands shown) and name it in the
draft as `engine_group`.

#### `declaration.home` {#init-declaration-home}

*the site home*. With the home layout the site's home becomes this install's own; a home
other virtual hosts also serve from cannot be, and a malformed `site.home` is named. **Fix:**
give the site a home of its own, set `site.home` (or **Site home** in the panel), or choose
`system`.

#### `declaration.v1_user` {#init-declaration-v1-user}

*the account v1 runs as* (v1). The draft names a web or catch-all account (`www-data`,
`apache`, `nginx`, `www`, `nobody`, or the web server's own), or the proposed name is too long
for an account. **Fix:** accept the proposed account of its own, or name `v1.user` in the
draft.

#### `declaration.state_root` {#init-declaration-state-root}

*the state root*. The state root exists and is not an agent state tree, or another account
owns it (even empty: the state root is root's): it is never taken over. In the home layout init
proposes another name; otherwise do it by hand: move that directory aside, or declare another
`state_root`.

#### `declaration.layout_dirs` {#init-declaration-layout-dirs}

*the home layout directories*. `.bun/` or `host_agent/` exists in the home, owned by another
account: never taken over. **Fix:** accept `.dedalo_bun/` and `dedalo_host_agent/` beside
them, or give them to root by hand.

#### `declaration.shared_code` {#init-declaration-shared-code}

*code shared with other instances*. Another install on this server runs the same agent code or
Bun. Each install's services run root's own copy of that code and Bun, so after the update the
other install keeps running its copy of the old code until its `provision apply` runs; a
restart alone does not change it. The question comes again in the next run when a run put a new Bun in
place and stopped before its restart. Let init update them too (it runs each one's `provision
apply`, which copies the new code for it and restarts its agent), or do it yourself (the
default).

#### `declaration.write` {#init-declaration-write}

The declaration, `/etc/dedalo_publication_host/museum_org.json`: written or updated (*will
change*), or, when a re-run's draft differs from it, a decision shown as a diff. Keeping the
file holds back every step that depends on it. **Fix:** accept the diff, or correct the draft.

### The accounts and the home {#init-items-accounts}

#### `account.pubhost_group` {#init-account-pubhost-group}

*create the host-wide group dedalo_pubhost*. Every agent's service gets this system group,
with no member. It stops when a group of that name exists and is not a system group: init
never modifies an existing group. **Fix:** find out what that group is (`getent group
dedalo_pubhost`) and rename or remove it yourself.

#### `account.v2_group` {#init-account-v2-group}

*create the group museum_org_api*: the v2 account's own group
([accounts](publication_host_concepts.md#who-owns-and-runs-what)).

#### `account.agent_user` {#init-account-agent-user}

The agent's account (`museum_org_agent`): created when missing, after you confirm, never
changed when it exists.

#### `account.v2_user` {#init-account-v2-user}

The v2 account: created in the v2 group when missing, never changed when it exists.

#### `account.v1_user` {#init-account-v1-user}

The v1 account (v1 only): created when missing, never changed when it exists.

#### `account.engine_group` {#init-account-engine-group}

*the group that may reach the publication agent (dedalo_pubagent)* (one machine). It must
hold the account that runs Dédalo and nobody else
([the socket group](publication_host_one_machine.md#the-socket-group)). When it can, init asks
to create the group, add that account and restart Dédalo (or only one of those). It stops,
changing nothing, when:

- an account of this install is in the group;
- the draft names an account of this install (the agent's, API v1's or API v2's) as the
  account that runs Dédalo: name the account that really runs it in the draft's `work` block;
- the account that runs Dédalo does not exist on this server: init checks before it creates
  the group, so no empty group is left behind;
- the accounts come from a directory service, so init cannot read the group's members:
  check it with the commands shown;
- the draft names a group that does not exist, and init knows no account to create it for:
  name the account in the draft's `work` block (the panel writes it), or create the group
  yourself;
- the group also holds other accounts: init never takes one out. Put
  `<account>_pubagent` in the draft as `engine_group` (init creates it), or take the other
  accounts out yourself (`gpasswd -d <account> <group>`);
- the work system's service sets `Group=` to another group, so a restart would not give the
  running Dédalo this one: remove that `Group=` line, or use `<account>_pubagent`.

When no service runs Dédalo, init cannot restart it and says what to do. A process keeps the
groups it was started with, and so does the shell it is started from: stop Dédalo, **log out
and in again** (an open shell, or a `tmux` or `screen` session, keeps the groups it had), check
that `id` names the group, then start Dédalo. Until then the panel shows the host as
*unreachable* ([the panel says why](#panel-reachable-group)).

#### `account.media_access` {#init-account-media-access}

*let the agent read the media directory /srv/dedalo/museum/dedalo/media* (shared media; under
**needs your action**, never asked). The agent runs as its own account, which is neither the
owner of the work system's media directory nor in its group. When a directory above the media
directory keeps others out (a home of mode `0750`), the agent cannot even see that the media
directory exists: the panel shows **Media mount** as *BLOCKED* with `absent`, and **Probe
media** answers *the media root … cannot be inspected (EACCES)*. The public APIs are not
affected, and init goes on with the install.

init names the first directory the agent cannot pass, its owner and its mode, and prints the
lines that grant exactly what is missing, for the agent's account alone. They change no owner
and no mode. On a server without `setfacl` (Debian 13, a minimal Ubuntu) the first line init
prints installs it, `apt install acl` or `dnf install acl`:

```bash
setfacl -m u:museum_org_agent:x /srv/dedalo/museum
setfacl -m u:museum_org_agent:rx /srv/dedalo/museum/dedalo/media/.publication/pub
```

Run them, then run init again or press **Probe media** in the panel. init asks the system as
the agent's account, so it sees the grant and lists the item as already right: the system's
own answer counts, access lists included, never the mode bits alone. On a first install the
agent's account does not exist yet, so init prints no `setfacl` line for it before it creates
the account: it says the account does not exist yet, and prints the lines at the end of the
run that creates it. The other way,
adding the agent's account to the directory's group (`usermod -aG <group> <agent account>`,
then restart the agent's service), also works, but the agent then reads everything that
group reads, and writes where the group may: a shared media directory must stay read-only to
the agent, so prefer the lines above.

A directory name with a space, a quote or a `$` is printed quoted, as one word: paste the line
as it is. When the media directory, or one above it, has such a name (a space or an accented
letter, often behind a symbolic link), init cannot ask the system as the agent's account there.
It then says *check that the agent can read the media directory …*: it names that directory,
says that it could not judge it or the ones below, and prints the same lines. Run them, or
answer *Leave it as it is* when an access list already grants it; **Probe media** in the panel
tells which.

#### `account.media_web_access` {#init-account-media-web-access}

*let the web server reach the media directory /srv/dedalo/museum/dedalo/media* (shared media;
under **needs your action**, never asked). The website serves the media files straight from
the work system's media directory, and the generated media rules look in it for the mark of
each published record. The web server runs as its own account (`www-data`, `apache` or
`nginx`), which must pass every directory from `/` down to the media directory. Under a home
of mode `0750` it cannot, and every media file then answers 404, published or not. The public
APIs are not affected, and init goes on with the install.

init names the first directory that account cannot pass, its owner and its mode, and prints
the line that grants passage, and only passage, to that account. It changes no owner and no
mode, and gives no right to list a directory or to write. Where `setfacl` is missing, the
first line installs it:

```bash
setfacl -m u:www-data:x /srv/dedalo/museum
```

Run it, then run init again: init asks the system as the web server's account, so it sees the
grant and lists the item as already right. An account that is already in the directory's
group (the production installer of the work system adds the web server's account to the group
of the account that runs Dédalo) passes through the group's permission bits, and nothing is
printed. The media files themselves must be readable by that account too. init does not
check each file: the panel's public gate probe proves it once a record is published.

#### `home.root` {#init-home-root}

*give /home/museum.org to root*. In the home layout root runs Bun and the agent from inside
the site's home, so the home itself has to be root's. A home that does not exist yet is
created, and a home that is already root's only gets its mode (*will change*). A home that
**exists and belongs to another account**, the site's own for instance, is never changed
inside *Apply these N changes?*: init asks, lists what the change does (the files inside keep
their owners; the site's account can no longer create a new entry directly in the home), and
changes the owner only when you choose **Give … to root** and type `yes`. Without a terminal
it needs `--decide home.root=act`. **Other ways:** choose *I'll do it by hand* and run the
`chown`/`chmod` line init prints, then run init again; or leave the home to its account for
good and install under the system directories, with `"layout": "system"` in the draft
([the two layouts](publication_host_concepts.md#the-sites-home-or-the-system-directories)).

### SELinux {#init-items-selinux}

#### `selinux.home_traverse` {#init-selinux-home-traverse}

*let httpd traverse /home/museum.org*: the one-directory rule that lets httpd pass the home,
never read its contents ([SELinux](publication_host_rhel.md#selinux)).

#### `selinux.db_connect` {#init-selinux-db-connect}

*let v1 reach MariaDB over TCP* (v1): the boolean `httpd_can_network_connect_db`, asked only
when v1 reaches MariaDB over TCP.

#### `selinux.media_access` {#init-selinux-media-access}

The web server reads the media only when they are labelled for it. A directory that already has
a label the web server reads, such as `httpd_sys_rw_content_t` or `public_content_t` (a tree shared
with Samba, NFS or FTP), is listed as already right and stays as it is. For a label init does not
know, it says so, prints the `sesearch` command that answers it, and recommends to leave the label
alone. On a local filesystem the
answer labels the media root (it asks you to type `yes`, and init records
`media.selinux_label: true`); on a network mount the recommended answer is the mount option,
the alternative a boolean for every mount of that kind
([the booleans](publication_host_rhel.md#the-booleans)).

#### `selinux.v2_policy` {#init-selinux-v2-policy}

The publication host's own policy module, which lets systemd read the v2 tree and httpd not
([the policy module](publication_host_rhel.md#the-selinux-policy-module)). It stops when a
module of the same name that init did not install is there. **Fix:** inspect it with
`semodule -X <priority> -E dedalo_publication_host` and remove it yourself if it is not
needed.

### The API configuration {#init-items-api-config}

#### `api_config.v1_db_transport` {#init-api-config-v1-db-transport}

*how v1 reaches MariaDB* (v1). When init finds a MariaDB socket file on the server it is not
asked: v1 goes through that file, and the item is listed under *already right*. It is asked
(`socket` or `tcp`) only when no socket file was found. For a MariaDB on another machine on a
server that also runs one, run init with `--decide api_config.v1_db_transport=tcp`
([the database account](publication_host_one_machine.md#the-database-account-of-the-public-apis)).

#### `api_config.database_account` {#init-api-config-database-account}

*create the MariaDB account …, read-only* or *the MariaDB account … already exists*. On a
server whose MariaDB lets `root` in through its socket file, init creates the databases the
draft names and the read-only account of the public APIs itself, before it writes the API
configuration files
([what it does](publication_host_one_machine.md#init-creates-the-databases-and-the-account)).
It is a question only when the account already exists
([keep its password or give it a new one](publication_host_one_machine.md#the-account-already-exists)).
Answer it without a terminal with `--decide api_config.database_account=keep` (its password is
still typed on a terminal) or `--decide api_config.database_account=reset`; after MariaDB
refused init's statements, with `=by_hand` or `=retry`.

| What init says | Cause | Fix |
|---|---|---|
| <a id="init-database-account-by-hand"></a>*init does not create the databases and the account itself here: …* | init is not this MariaDB's administrator, or MariaDB is reached over the network. The sentence names which ([the six cases](publication_host_one_machine.md#when-init-asks-for-the-account)) | nothing is wrong: init asks for the account and its password and prints the statements that create it. Run them in another terminal as a MariaDB administrator, then answer |
| *MariaDB does not let … in with the password you typed; nothing was changed* | the password typed for an account that already exists is not its password | run init again and type it once more, or choose **Give it a new password** |
| <a id="init-database-account-refused"></a>*init could not create the databases and the account … in MariaDB: MariaDB answered ERROR …* | MariaDB refused a statement. Only its error number and line are shown: the statement itself may hold the password. `ERROR 1819` is a password rule (a plugin such as `simple_password_check` or `cracklib_password_check`) that the generated password does not meet; `ERROR 1290` or `1836` a read-only server | no API configuration was written. Run init again: it asks whether to go on **by hand** (recommended: you create the account with a password of your own, and init asks for it) or to **try again** once the cause is gone ([what it asks](publication_host_one_machine.md#mariadb-refuses-what-init-sends)). Without a terminal: `--decide api_config.database_account=by_hand` |
| *the password of …: the API configuration files cannot carry it* | the password typed for an account that already exists holds a `'`, a `\` or a `$`, or is shorter than 8 characters: the configuration files cannot store it safely | nothing was changed. Run init again and choose **Give it a new password**, or change the account's password yourself to one without those signs |
| *api config: DB_NAMES: names a database twice* | the same database name was typed twice in the list | nothing was changed. Run init again and type each name once |
| *MariaDB took the statements but does not let … in with the password init gave it* | another program created the same account while init ran, with another password | run init again: it finds the account and asks whether to keep its password |

#### `api_config.v2_env` {#init-api-config-v2-env}

The v2 configuration file, `v2.env`, with the read-only database account. Written after
init created the account, or after it asked for the account and its password; an existing
file is never overwritten. It stays under *still to do* when a value must be typed and there
is no terminal, or when a typed secret is refused.

#### `api_config.v1_config` {#init-api-config-v1-config}

The v1 configuration file, `server_config_api.php` (v1 only), the same way as `v2.env`, with
v1's access code.

### Bun, the code and `provision apply` {#init-items-provision}

#### `bun.install` {#init-bun-install}

*install Bun <pin> at /home/museum.org/.bun/bin/bun*, from the verified archive. It stops when
the installed Bun is another version and no verified archive was given (re-run `install.sh`
with `--source`), when the archive names no known Bun asset, or when a directory above
`bun_bin` is not root's (declare a `bun_bin` under a root-owned chain). In the home layout only
the home itself is excepted, because init gives it to root first: a directory below it that
another account owns, `.dedalo_bun/` included, stops the install. init runs as root and never
runs a Bun that is not root's alone, not even to ask its version: the file and every directory
above it must be root-owned, not writable by group or others, and no symbolic link. **Fix:**
remove that directory or give it to root (`chown -R root:root`), or declare a `bun_bin` under
`/opt/dedalo/bun/<version>/`.

#### `code.install` {#init-code-install}

*install the agent code at /home/museum.org/host_agent*. It stops when the source is not ready:
production dependencies missing, development dependencies present, or a `.test-tmp/`. **Fix:**
the dependency install init prints ([run it](publication_host_one_machine.md#run-it)), then
`install.sh` with `--source` again.

It also stops when the code directory, or one of the names it is built and swapped under
(`<agent_dir>.dedalo-init.new`, `<agent_dir>.dedalo-init.prev`), exists and another account
owns it — in the home layout, the site account could have made it before init. Root removes and
renames those trees, and runs the agent from the first: it never does so for a tree whose owner
could change it under its feet. **Fix:** remove the directory init names as its owner (or move it
out of the home), then run init again. Root's own removals hold the same rule: a tree with an
entry another account owns, or a directory it can write, is refused whole and nothing in it is
removed. One exception: a single file of root's in a root-owned sticky directory (the host map's
`contrib/`, which the publication group writes by design) is removed — there no other account can
rename it. That is how `init --resume` undoes an interrupted hand-map seed.

#### `provision.apply` {#init-provision-apply}

*provision apply*, after the steps above. It stops (*provision apply is refused*) when the plan
refuses: an SELinux rule of yours on one of its paths, a file edited by hand or not written by
the provisioner, or another refusal of `provision check`, each named. **Fix:** move the file
aside or fix what is named ([provision and agent start](#provision-and-agent-start)). The
command it prints is root's kept installer, `sh
/var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org apply`: run that,
never `bun run provision apply` from the agent's code directory.

#### `provision.restart` {#init-provision-restart}

*restart …*: the units whose files changed restart after `apply`. When you chose to update the
other installs sharing the code, their `provision apply` runs first, each with its own
declaration; one that does not finish stops the run like a failed restart. When a restart fails, the
previous agent code comes back, and `provision apply` runs again for this instance and for
every instance sharing that code, so each runs a copy of the code that is there again. Each
prints *provision apply <instance> after the restore*; one that did not finish says to run it
again.

### The web server {#init-items-web}

#### `web.modules` {#init-web-modules}

*enable …*: the Apache modules the include needs (`a2enmod`). On RHEL, Rocky and Alma it
stops, naming the `LoadModule` line commented out in `/etc/httpd/conf.modules.d/`, or
`dnf install mod_ssl`: init never edits those files. When a later step stops the run, the modules
stay enabled and a new run goes on from there. The list of what to undo then holds the
`a2dismod` line that disables them.

#### `web.nginx_map` {#init-web-nginx-map}

*the host-wide nginx media map*. `conf.d` is not included inside `http{}`: add the one
`include` line init prints to `nginx.conf` (it never edits that file), then set
`"nginx_map": "conf_d"` and re-run
([nginx: one media map](publication_host_init.md#nginx-one-media-map-for-the-host)).

#### `web.logs` {#init-web-logs}

*move the vhost logs to /var/log/apache2/museum.org*. Optional, and asked only for a log
**nothing rotates**: one under the home, or under a name no rotation matches. init reads the
web server package's own rotation (`/etc/logrotate.d/apache2`, `httpd` or `nginx`): a log it
covers, such as `/var/log/apache2/museum.org_error.log`, is listed as already right and stays
where it is. On Debian and Ubuntu a virtual host usually writes that path as
`${APACHE_LOG_DIR}/museum.org_error.log`: init reads the variable from `/etc/apache2/envvars`
(or from a `Define`). A variable it cannot resolve is listed as *where this leads is not
known*, and the question is asked because init cannot tell whether that file is rotated. With a sandboxed web server unit (`ProtectHome=`) a log under the home blocks,
because the server could not start. **Fix:** point the logs at `.log` files in the site's log
directory ([logs](publication_host_manual.md#lay-out-each-site-in-its-home-directory)), or
choose *Leave the logs where they are*: init remembers that answer and does not ask again
while the same files are in the same place (`--decide web.logs=manual` asks it to decide
again). The site's log directory and its rotation file are created only when a log of the
site is there or is offered the move. When every log file the virtual host names is already
rotated elsewhere, or it names none of its own, init writes `"web_logs": "elsewhere"` in the
declaration's `site` block and `apply` creates neither; a rotation file an earlier install
left is removed by the next `apply`, and its empty directory is left where it is.

#### `web.manual_lines.<sha8>` {#init-web-manual-lines}

*remove the hand-written Dédalo lines from <file>*: lines of an earlier manual install that
the include now carries. Removing them asks you to type `yes`; init keeps a backup, tests and
reloads. It only reports (never edits) a file that is not root's or is writable by others.

When the same file also needs the include (`web.vhost.<sha8>`), there is no separate item:
the vhost edit removes those lines too, in one backup, one test and one reload.

#### `web.nginx_manual_map.<sha8>` {#init-web-nginx-manual-map}

*move the media map from <file> into the host map*: a map you placed by hand, moved in one
configuration test and reload, with a backup (typed `yes`). nginx would load it and the host map
together and use only the later one, so one of the two would be ignored without any error. A file
that holds only the map is removed; one that another file includes by name stays, without its map
blocks. It stops when the file does not parse as the generated map: remove the three map blocks
by hand, then re-run.

It also stops, as *the hand-placed media map in <file>*, when the host map is already there
(`/var/lib/dedalo_publication_host/_host/nginx_map/dedalo_media_map.nginx.conf`, or its
`contrib/_seed.json`): another instance on this server already has its rules in it. Moving the
hand map in would replace the host map with the hand map alone and drop every other instance's
rules, so init never does it. Remove the three map blocks from that file by hand, reload nginx,
then re-run. The host map already defines the same variables.

The map of a Dédalo work system on the same server (written by its installer, loaded by
`/etc/nginx/conf.d/dedalo-00-media-map.conf`) never appears here: init leaves it as it is and
names it on the line *the host-wide nginx media map*.

#### `web.vhost.<sha8>` {#init-web-vhost}

*add the instance's include to <file>*: the two lines of
[step 9](publication_host_manual.md#9-map-the-apis-into-the-sites-virtual-host), shown as a
diff (typed `yes`). It only reports a file that is not root's or is writable by others: add
the two lines yourself.

### The agent and the pairing {#init-items-pair}

#### `verify.agent` {#init-verify-agent}

*the agent answers its health check*: the agent's service is active, and its `/health`
answers this instance's fingerprint. When it fails, read
`journalctl -u dedalo-publication-host-museum_org` ([step 4](publication_host_manual.md#4-provision)).

#### `pair.engine` {#init-pair-engine}

One machine: init pairs the agent with the work system as the account that runs Dédalo. It
stops (*pairing through … cannot run yet*) when a precondition fails, naming it, with the
pairing command filled in. When the work system's service reads an `EnvironmentFile` init
never reads, it asks and recommends neither answer. A name the work system already holds for
another agent is asked about on a terminal (*the work system already has a publication host
named …*: a numbered choice; replacing asks for a typed `yes`); without a terminal the run
stops until you answer `--decide pair.engine=replace`. A pairing an earlier run recorded is
listed as *recorded, not verified by this run*: the work system can remove a host without telling
it, so if the panel no longer lists the host, answer `--decide pair.engine=replace` to pair it
again. When the service token is no longer the one that pairing used, or `--pair-name` gives
another name, init pairs again, and asks as above when the work system already holds the name.
The same agent registered under another name
prints the `remove` and `add` commands. See
[pairing, done by init](publication_host_one_machine.md#pairing-on-one-machine).

#### `pair.package` {#init-pair-package}

Two machines: *write the sealed pairing package*, its passphrase shown once
([the sealed package](publication_host_two_machines.md#pairing-with-the-sealed-package)). A
lost passphrase: `--decide pair.package=again`. Once the work system is paired the package is
stale, and init offers to remove it (typed `yes`; `--decide pair.package=remove`).

Init tells whether a work system has used the package from the agent's audit trail
(`audit/audit.jsonl` under the state root), read from its end: init stops at the newest
work-system command made after the package was written. The trail only grows, so init reads at
most the newest 8 MiB. If those hold no work-system command made after the package was written
and are not the whole trail, init says the pairing is not known from what it reads (an older
date in them proves nothing: the host clock can step back),
and the last screen reads *Pairing: not known*. The same holds when the trail was
[rotated](publication_host_operations.md#the-audit-trail) after the package was written and its
live part holds no work-system command: init does not read the sealed segments. If the file
exists but cannot be read at all, init names it: look at the file as root (`ls -l <path>`), then
run init again.

#### `pair.instructions` {#init-pair-instructions}

*pair the agent with the work system (by hand)*: init cannot pair here, and prints the
commands of [steps 6 and 8](publication_host_manual.md#pair-it-with-the-work-system).

#### `init.keep_ref` {#init-init-keep-ref}

*keep the templates for re-runs*: root copies of `install.sh` (the one every re-run runs),
`.bun-version`, `.bun-sha256` and the API samples, so a re-run needs no source
([what init keeps](publication_host_init.md#what-init-keeps-and-what-a-hand-run-provision-sees)).

### When init refuses to go on {#init-items-refused}

A refusal ends with the address of one of these entries. The id is never printed as a word:
it is only the end of that address.

#### `refused.start` {#init-refused-start}

*start init through deploy/install.sh*: init was started by hand, as another account than
root, with an environment, a working directory or Bun flags `install.sh` never uses, or (on
SELinux) from a confined root shell. Start it through `install.sh`
([the source](publication_host_init.md#the-source)); on SELinux, from root's default
`unconfined_t` shell.

#### `refused.trust` {#init-refused-trust}

A file or directory root is about to read (the draft, the declaration, init's own state
directory or one of their parent directories) could be changed by an account other than root.
The line names the path and what is wrong with it. `chown root:root` it and remove the group
and other write bits (`chmod go-w`), then run init again.

#### `refused.locked` {#init-refused-locked}

*instance … is locked by …*: another init, or a `provision apply`, of the same instance is
running. Wait for it. The lock disappears with its process: there is nothing to clean up.

#### `refused.journal` {#init-refused-journal}

*the journal in … is not one init wrote*: `journal.jsonl` in the instance's state directory
under `/var/lib/dedalo_publication_host_init/` holds a line init does not write. Nothing was
changed. Move the file aside (it is the record of earlier runs: keep it) and run init again.

#### `refused.source` {#init-refused-source}

The staged source is not the one you confirmed: its digest changed between `install.sh`'s
question and init, or the source holds something root will not run (a link out of the tree,
development packages). Run `install.sh` again from the source or the kit
([the source](publication_host_init.md#the-source)).

#### `refused.draft` {#init-refused-draft}

The draft cannot be read, is not JSON, holds a key or a value a draft does not take (each is
named by its path, never by its value), or declares another instance than the one on the
command line. On a first run without `--draft`: there is no declaration yet, so the draft is
needed. Fix the file ([the draft](publication_host_init.md#the-draft)), or run the panel's
**Save the configuration** step again.

#### `refused.declaration` {#init-refused-declaration}

The declaration already on the host, `/etc/dedalo_publication_host/<instance>.json`, cannot
be read or is not a declaration: each problem is named by its field. Correct it by hand
([declare the instance](publication_host_manual.md#2-declare-the-instance)), or run init with
`--draft` so it writes the file again.

#### `refused.unfinished` {#init-refused-unfinished}

*an earlier run did not finish*: the journal shows a change that began and did not end (a
power cut, a `kill`). Run init again with `-- --resume`. When resume itself stops (*matches
neither the shown nor the written bytes*), the named file was changed in between. Compare it
with the backup the line names, then close the stopped run in one of two ways:

- put the file right by hand, run init again with `-- --resume` on a terminal and answer yes to
  *Is it right as it stands?*. init tests it with the web server, reloads, and keeps your file; or
- put the backup back with the `cat` command the line prints, run init again with
  `-- --resume`, and make your change after it.

#### `refused.answer` {#init-refused-answer}

A `--decide` names an option its item does not have, or an item that is not a decision on
this host. The line lists the options. The `--decide` line under each decision in the report
has the exact spelling.

#### `refused.skipped` {#init-refused-skipped}

*skipping leaves required items undone*: an answer left out an item that others need. Choose
another option for the decision the line names, or do that item by hand first.

#### `refused.decision` {#init-refused-decision}

*these need your decision before anything is done*: nothing was changed. Answer each with the
`--decide` line printed under it, or run init on a terminal. Each named item has its own entry
above.

#### `refused.action` {#init-refused-action}

*these need your action before anything is done*: nothing was changed. Something only you can
do comes first (an unsupported system, a missing virtual host, a MariaDB that is not installed
or not running): do what its commands say, then run the command init prints after `then re-run:`.
Each named item has its own entry above.

The run stops before it asks anything and lists only those actions, then *once these are done,
init asks about: …*, naming every question the next run asks, in order: its decisions, the
confirmation (*Apply these N changes?*) and each value it asks you to type. An answer kept from
an earlier run is not named, as the next run does not ask it. Those questions come in the run
that follows, with no `--decide` needed. The command after `then re-run:` is your own
`install.sh` command, quoted as you typed it, with the directory you ran it from (`cd /root &&
sh install.sh museum_org --kit …`). Copy it whole. Once the agent code is installed, it is
root's own copy, `sh /var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org`, which needs no kit.

#### `refused.declined` {#init-refused-declined}

*declined by the operator; nothing was done*: you answered no at *Apply these N changes?*.
Run init again when you want them applied; `-- --dry-run` shows them without asking.

#### `refused.layout` {#init-refused-layout}

*there is something to do but no layout derives from the draft*: the draft does not complete
to a declaration (a required field is missing or two fields contradict each other). The
report's first list names the fields init filled and the ones it could not
([`declaration.fields`](#init-declaration-fields)).

#### `refused.open` {#init-refused-open}

*REFUSED — still open: …*: the changes that could run did run, and the named decisions or
secrets are still unanswered (`--yes` answers none; a secret needs a terminal). Answer each
with its `--decide` line, or run init on a terminal: what is done is not done again.

#### `refused.waiting` {#init-refused-waiting}

*REFUSED — not done: …; they wait for …*: you chose to do an item by hand, and the named
items can only run after it. Do it (its commands are printed above the line), then run init
again.

## Guided install

| Symptom | Cause | Fix |
| --- | --- | --- |
| `install.sh` says to run it as root, or names a missing command | not root, or a tool it needs is not installed | run it with `sudo`; install what the printed `apt install` / `dnf install` line names |
| `install.sh` says *run install.sh from an unconfined root shell* | SELinux: the root shell runs in a confined domain (`id -Z` shows `sysadm_t` or `staff_t`) | log in as root in `unconfined_t` (the default for root on RHEL), then run it again |
| `install.sh` says the stage is on a `noexec` filesystem, or that fapolicyd denies Bun | `/var/lib` is mounted `noexec`, or fapolicyd does not trust the downloaded Bun | `findmnt -T /var/lib/dedalo_publication_host_init` shows the mount; trust the binary with `fapolicyd-cli` ([RHEL](publication_host_rhel.md)) or remount |
| a release install or rollback is refused with `fapolicyd_denied` | fapolicyd denied the agent a file of the release: the instance's rule file is missing or not loaded, or a rule of your own that fapolicyd reads before it denies the file | the message names the file and the rule file. As root: `fapolicyd-cli --list`, `ausearch -m fanotify -ts recent`, `journalctl -u fapolicyd`; then run the guided install again, which rewrites the rule file and loads it. The previous release still serves ([fapolicyd](publication_host_rhel.md#hardened-hosts-noexec-and-fapolicyd)) |
| a release install or rollback is refused with `trust_failed`, and `journalctl -u fapolicyd` shows `MDB_MAP_FULL` or *Cannot update trust database* | the publication host still runs a version that trusted every file of a release: one release fills fapolicyd's trust database at its default size | run the guided install again on the publication host: it writes a rule file by directory and removes the trust file. You do not need to raise `db_max_size` ([fapolicyd](publication_host_rhel.md#hardened-hosts-noexec-and-fapolicyd)) |
| `provision apply` fails with `fapolicyd: fagenrules --load exited …` | fapolicyd refused to compile or load its rules; the message carries its own first line | `fagenrules --check` and `journalctl -u fapolicyd` name the rule file and line. A file of your own in `/etc/fapolicyd/rules.d/` with a mistake stops every file from loading; fix it, then run the guided install again: it asks fapolicyd to load the rules again, although the instance's rule file is already written |
| init refuses with *start init through deploy/install.sh* | it was started by hand, with an environment, a working directory or flags `install.sh` never uses | start it through `install.sh`, never with `bun …/cli.ts init` |
| init refuses: an unfinished run | the journal shows a change that began and did not end (a power cut, `kill`) | run it again with `-- --resume` |
| init refuses: *these need your decision before anything is done* | `--yes` never answers a decision | answer each with `-- --decide <item-id>=<option>` (the line under each one names it), or run it on a terminal |
| init stops: *these need your action before anything is done* | a blocking item can only be done by hand (an unsupported system, a missing vhost…); nothing was changed | do what each item's commands say, then run the command init prints after `then re-run:` (your own `install.sh` command, quoted) |
| init says *no option is recommended (…): type a number* | the decision recommends none of its options (several virtual hosts and no single TLS one, or a work system service whose `EnvironmentFile` init never reads), so Enter alone takes nothing | read why under `No option is recommended:`, then type the number of the option you want ([how a decision is asked](publication_host_one_machine.md#how-a-decision-is-asked)) |
| init asks *type yes to confirm, anything else to go back* | the option you chose edits a file of yours, removes a secret or replaces a pairing | type `yes` to take it; anything else prints *not confirmed: nothing was chosen* and shows the choices again |
| `declaration.vhost`: *only redirects claim it* | every virtual host named after the domain only redirects (the `:80` block certbot writes); the TLS one is missing | create the TLS virtual host (certbot does), then run init again ([the site's virtual host](publication_host_init.md#the-sites-virtual-host)) |
| `declaration.vhost`: *port 443 has 2 different vhosts claiming ServerName …* | two blocks on one port answer the same address family, or one has TLS and one does not | keep one serving block for each address family, test, reload, run init again |
| init says the instance *is locked by …* | another `init` or `provision apply` of the same instance is running | wait for it; the lock disappears with its process, there is nothing to clean up |
| `provision check` ends with exit 5 | init or `apply` is changing the instance | check again later: nothing was checked, this is not drift |
| `install.sh` says *EL 8.x … is not supported* (RHEL, Rocky or Alma 8) | EL 8's systemd 239 and kernel 4.18 are older than the units and Bun need; nothing was downloaded | upgrade the host to EL 9 or 10 |
| `install.sh` says *kernel … is below Bun's floor* | the running kernel is older than Bun supports | boot a kernel 5.1 or newer (every supported release ships one) |
| `install.sh` says *another install.sh (or its init) is running for this instance* | a second `install.sh` was started while the first is still at its prompt or inside init | wait for the first one to finish; the lock disappears with its process |
| `host.polkit` says polkit *is masked*, or that *the system bus cannot start it* | polkit is D-Bus-activated (an idle host runs no `polkitd`, and that is fine); here nothing can start it: the unit is masked, or the package's activation file `/usr/share/dbus-1/system-services/org.freedesktop.PolicyKit1.service` is missing or names another unit | `systemctl unmask polkit.service`; or reinstall the package (`apt reinstall polkitd` / `dnf reinstall polkit`), then run init again |
| `host.chattr` stops init | `chattr` (the `e2fsprogs` package) is missing, which minimal images leave out; `apply` makes the audit trail append-only with it | `apt install e2fsprogs` / `dnf install e2fsprogs` |
| `web.logs` asks to move the logs, or blocks naming `ProtectHome=` | the virtual host logs under the home, outside the site's log directory, or under a name that is not rotated (`error_log`); with a sandboxed web server unit (Ubuntu 26.04's `apache2.service`) it cannot even start with a log under the home | point `ErrorLog`/`CustomLog` (nginx: `error_log`/`access_log`) at `.log` files in `/var/log/apache2/museum.org/` (RHEL `/var/log/httpd/…`, nginx `/var/log/nginx/…`), test, reload, run init again; or choose *Leave the logs where they are* (not offered with the sandbox) |
| `apply` refuses: *the web server's log directory … does not exist*, or *… is logrotate installed?* | the web server package (its `/var/log/<server>/`) or `logrotate` (its `/etc/logrotate.d/`) is not installed | install it, then run init (or `apply`) again |
| `host.os` stops init on Ubuntu 22.04 | its polkit 0.105 does not read the agent's JavaScript rules file | upgrade to Ubuntu 24.04 or 26.04, or Debian 12/13, or follow the manual install on a supported host |
| init stops with *'<file>' changed since shown; re-run* | the file changed between the report and the change (by you, or by an earlier change of the same run to the same vhost file) | nothing was written to it; run init again, which reads the file afresh |
| a typed secret is refused, and its file stays under *still to do* | it is shorter than 8 or longer than 256 characters, or holds a space, `'`, `\` or `$` | choose another value and run init again; the refused value is never printed |
| `host.kernel` stops init | the running kernel is older than Bun's documented floor (5.1), usually a hand-booted old kernel | boot the distribution's own kernel |
| `declaration.layout` offers only `system` | the home cannot be given to root (init names why: a link, a network or `noexec` filesystem, a service hiding `/home`) | accept `system`, or fix the reason and run init again |
| a change ends *rolled back*: the configuration test failed | the web server or PHP-FPM refused the new file | the previous file is back and nothing was reloaded; the printed test output names the line |
| a change ends *rolled back* after the reload | the server passed its test but stopped on the reload (on SELinux often a denial the test cannot see) | the previous file is back and the server restarted; read `ausearch -m AVC,USER_AVC -ts recent` and `journalctl -u <the server's unit>` |

## Home directory and code

| Symptom | Cause | Fix |
| --- | --- | --- |
| `provision check` says *'/home/museum.org' cannot be traversed by museum_org_agent (the agent)* (or by `museum_org_api` (v2), or `museum_org_v1` (v1)) | the home directory is still Ubuntu's `0750`, or another directory above the state root (or above root's runtime copy, `/var/lib/dedalo_publication_host/_host/runtime/`) lacks the execute bit for that account | run the `chmod` the line prints (for the home directory, `chmod 0755 /home/museum.org`, step 0), then `check` again |
| `provision check` says *root's agent runtime copy cannot be built from agent_dir …* | `agent_dir` lacks `package.json`, `src/` or a production package `package.json` names, or holds a symbolic link where the copy needs a file or directory | install and copy the agent's code again (step 1), then `check` again |
| `provision check` says *root's agent runtime link '…/runtime/museum_org/current' is …* or *names '…', which is not a root-owned directory …* | the `current` link in root's runtime copy was changed by hand: it is not a link, not root's, or does not point at a version directory beside it. `apply` never replaces it on a guess | `rm -rf /var/lib/dedalo_publication_host/_host/runtime/museum_org` as root, then `apply` (it rebuilds the copy and restarts the agent) |
| `install.sh` says *… does not end with its last line (# dedalo-publication-host install.sh: end of file): a copy cut short, refused before anything ran* | that copy of `install.sh` is incomplete (cut off, for example by a power cut or a short transfer); nothing was run | for root's kept copy, run `sh /home/museum.org/host_agent/deploy/install.sh museum_org --keep` (manual install) or `install.sh` with `--source` again (guided); otherwise copy `install.sh` again |
| `install.sh` (a re-run) says *… is not root-owned (re-run trust)*, *… is group- or other-writable (re-run trust)* or *… is a symlink that is absolute, dangling or leaves … (re-run trust)* | root's copy of `install.sh` checked the installed agent code before starting Bun, and an entry in it could be changed by another account than root; nothing was run | run the `chown -R root:root …` or `chmod -R go-w …` it prints (or remove the link), then run it again |
| `provision check` says *agent_dir … could not be walked whole* | `agent_dir` holds more than 20000 entries, or a directory in it that cannot be listed: it is not the agent's code alone | copy the agent's code alone again (step 1), into its own directory |
| `provision check` says *php_bin … is not readable and executable by …* | the binary's mode does not let the agent read and execute it | run the `chmod` the line prints |
| the agent's service fails with *Changing to the requested working directory failed: Permission denied* (`status=200/CHDIR`), or `status=203/EXEC` | something changed a mode after `check` passed, an ACL denies what the mode bits allow (`check` reads only the mode bits), or root's runtime copy is missing (`apply` never ran since the upgrade) | run `provision check museum_org`: it names the path and the fix, then `provision apply museum_org`, which makes the copy and restarts the service. Then `systemctl reset-failed` if the service gave up (step 4) |
| `provision check` refuses `agent_dir` or `agent entry`, or a directory above them, as not root-owned or writable | the code was copied as a normal user, or a parent directory is group- or world-writable | `chown -R root:root /home/museum.org/host_agent` and `chmod -R u=rwX,go=rX` it, and `chmod go-w` every parent it names (step 1) |
| `provision check` refuses `bun_bin`, or a directory above it, as not root-owned or writable | Bun was installed by the site's user, or into a home directory that user owns | install the site's Bun as root (step 1, [the site's Bun](publication_host_manual.md#one-bun-per-site)), and give the home directory to root (step 0) |
| `provision check` refuses `agent_dir`, `php_bin` or `bun_bin` as a symlink | the declaration names a link | declare the path the refusal prints in brackets (the same as `realpath <path>`) |
| `provision check` refuses "a test scratch tree" `.test-tmp` | the copy came from a checkout where the agent suite ran | delete `.test-tmp/` from the copy on the publication host |
| `provision check` refuses "agent_dir holds development dependencies" | the copy came from a checkout prepared with `hostagent:install:dev`, or where the agent suite ran | on the work host, run step 1's install command (it deletes `publication/host_agent/node_modules/` first), and copy that tree again |

## Declaration and runtimes

| Symptom | Cause | Fix |
| --- | --- | --- |
| `provision check` or `apply` stops with "plan refused" naming the declaration: owned by uid N, group- or world-writable, or a symlink | the declaration is not a root-owned regular file | `chown root:root` and `chmod go-w` it, replace a link with the file itself, and keep it in `/etc/dedalo_publication_host/` (step 2) |
| `provision check` names a directory "above the declaration" or "above the config base" | a directory above the declaration, or above `/etc/dedalo_publication_host/`, is not owned by root, is writable by others, or is a symbolic link | `chown root:root` and `chmod go-w` the directory it names (`0755`); keep declarations under real, root-owned directories |
| `provision check` says a field is "also used by instance …" | another declaration in `/etc/dedalo_publication_host/` uses the same user, group, unit, port or directory | give this instance its own (see [Several instances on one server](publication_host_manual.md#several-instances-on-one-server)) |
| `provision check` says "cannot check isolation against …" | another declaration in `/etc/dedalo_publication_host/` is not valid JSON, is not a valid declaration, is a symbolic link, or is not owned by root or writable by others | fix that file (replace a link with the file itself, `chown root:root` and `chmod go-w` it), or move it out of the directory |
| `provision check` says another file "declares instance … too" | two declarations name the same instance, for example a copy kept as `museum_org.old.json` | remove one, or move the copy out of `/etc/dedalo_publication_host/` |
| `provision check` refuses `listen.host` | the host is a hostname, a wildcard, not a canonical IPv4 address, or an IPv6 address that is not unique local (`fc00::/7`), carries brackets or a zone id, or is not written in its canonical form | declare the private IPv4 or unique local IPv6 address literal the agent binds, as the refusal spells it (step 2) |
| `provision check` refuses `php_bin` as not an executable file | the PHP command-line package is not installed | `apt install php8.3-cli` and declare `/usr/bin/php8.3` (step 2) |
| `check` accepts the declaration, but the first v1 install fails (`php_lint_failed`) on every file | `php_bin` names the FastCGI server, `/usr/sbin/php-fpm8.3`: it is a real root-owned program, so `check` accepts it, but it cannot check PHP files | declare the command-line PHP, `/usr/bin/php8.3`, run `provision apply museum_org`, and push again |
| `provision check` says none of the `web.configtest_bin` candidates is a real file | the web server is not installed, or installed outside the standard `/usr/sbin` paths | install the distribution's `apache2` / `httpd` / `nginx` package, then `check` again |

## Accounts

| Symptom | Cause | Fix |
| --- | --- | --- |
| `provision check` stops, naming a user or group | `provision apply` never creates accounts (`provision init` does, after you confirm) | run the command it prints for each, in the order printed (step 3), then `check` again. For `engine_group`, see step 2: `provision init` creates the account's own `<account>_pubagent`; any other group you create yourself, with that account alone in it |
| `provision apply` refuses: the group `dedalo_pubhost` is missing | the host-wide group every agent's service runs with does not exist yet | `groupadd --system dedalo_pubhost` (step 3), then `apply` again |
| `provision check` says *engine_group … is the agent's own group* (or *the v1 user's group*, *the v2 group*, *the v2 user's group*) | the declaration names one of this instance's own groups, not the work system's | declare a group that holds the account that runs Dédalo and nobody else (step 2: `dedalo_pubagent`) |
| `provision check` says *the groups of user … could not be read* | `id -G` did not answer for that account: the user database (for example a directory service) is unreachable | make `id -G <user>` answer on the host, then `check` again |

## Provision and agent start

On this page, `provision check museum_org` and `provision apply museum_org` mean root's kept
copy of `install.sh`: `sh /var/lib/dedalo_publication_host_init/museum_org/kept/install.sh
museum_org check` (or `apply`), never `bun run provision` from the agent's code directory.

| Symptom | Cause | Fix |
| --- | --- | --- |
| `systemctl status` says *Start request repeated too quickly* | the service failed 5 times in a short time: 300 seconds for the agent, 40 for the v2 API | read `journalctl -u dedalo-publication-host-museum_org --since -2min -o cat` (or the v2 unit) and fix the cause it names. For the agent, then `systemctl reset-failed` and `systemctl restart` the unit. The v2 API needs no reset: 40 seconds after the first failure a restart is accepted again, also the one the agent makes when you push or roll back a release |
| `provision apply` says API v2 *has two different environment files* | the host was moved from the old place of `v2.env`, and another `v2.env` was already in the new one | compare both as root, keep the right content in `/etc/dedalo_publication_host/museum_org/v2.env`, remove the old file, and apply again ([the move](publication_host_operations.md#a-host-of-v700-beta10-or-earlier)) |
| the agent's journal says the audit trail can be opened for writing without `O_APPEND` | the audit log lost its append-only attribute: a restored or copied state root, or a filesystem without it | `lsattr /home/museum.org/dedalo/audit/audit.jsonl` must show `a`; run `provision apply museum_org` again on ext4 or xfs |
| the agent's journal says `STATE_ROOT` "belongs to another instance" | `state_root` names another instance's tree | give this instance its own state root (step 2) |
| the agent's journal says its socket or address "is already accepting connections" | another agent already serves this instance or that address | stop the other agent; two instances never share a `listen` port |
| the agent does not start, naming the client certificate authority, the certificate or the key | the file is missing, unreadable, not a PEM file of the right type, or the key is accessible to others | run `provision apply museum_org` again; never disable client verification |
| `provision check` says a file "exists and was not written by this provisioner (no stamp) — move it aside", or "is stamped for …" | a file is already at a path the provisioner owns: for example `v2.unit` names an existing service, or an older polkit file sits there | choose another name in the declaration, or move the file aside |
| `provision check` refuses a file "edited by hand" | a generated file no longer matches its own hash | move it aside or restore it; change the declaration instead and run `apply` again |
| `provision check` says a retired file or tree "is not removed" | the declaration dropped something (the v1 pool, its log rotation, a v1 tree) and what is on disk is no longer what `apply` left: edited, unstamped, another instance's, or another owner or mode | inspect it; move it aside (or remove it yourself) and run `apply` again |

## API configuration

| Symptom | Cause | Fix |
| --- | --- | --- |
| (v1 only) a v1 install is refused: `bundle_refused` (`reserved_path`), naming `config_api/server_config_headers.php` | a `server_config_headers.php` sits in `v1/shared/`, and the release ships its own | remove it from `/home/museum.org/dedalo/publication_api/v1/shared/` (step 5), then push again |
| **Push API releases** is refused: `bundle_refused:secret`, naming files under `publication/server_api` (or `node_modules/…`) | a file there is named like a credential (an `.env` copy such as `.env.bak` or `.env.development`, a `server_config_api.php` copy such as `server_config_api.php.orig`, a `*.pem`/`*.key`/`*.pfx`/`*.keystore`/`*.jceks`/`*.ppk`/`*.kdbx` file, in any letter case such as `SITE.KEY`, or a credential file or a copy of one, in any case: `.npmrc`, `.netrc`/`_netrc`, `.git-credentials`, `.pypirc`, `.pgpass`/`pgpass.conf`, `.my.cnf`, `.htpasswd`, `secring.gpg`) or holds a private key (encrypted, a PGP secret key, one stored JSON-escaped as in a service-account `.json` file, or a `.der` file that is not a certificate or a public key). Public certificates and public keys ship, a `.der` one included. The work system never sends one to a publication host — most often on a work system cloned from git, which builds the APIs from its files as they are on disk | move every named file out of `publication/server_api` on the work system, then push again |
| an API install is refused: `shared_config_missing` | the API's configuration file in `shared/` does not exist yet (for v1, also the headers file when the release ships none) | create it as root (step 5), then install again |
| (v1 only) a v1 install is refused: `shared_config_exposed` | the v1 configuration file is readable by its group or by others, is owned by root (created as root and never given to the v1 user), or is not a regular file | `chown museum_org_v1` it and `chmod 0400` it (step 5), then install again |

## Health and fingerprint

| Symptom | Cause | Fix |
| --- | --- | --- |
| `curl` fails at the TLS handshake | the client certificate is missing, from another host's authority, or the server name does not match the certificate | use the bundle this host issued, split as in step 7, and the exact address declared in the instance (an IPv6 one in brackets, with `curl -g`) |
| the fingerprints differ | wrong instance name or wrong token; the two are indistinguishable by design | check both against the declaration and the credential file (step 7) |
| every request answers 401 | the bearer token the work system holds does not match | compute the work side's fingerprint: `sudo -u dedalo sh -c 'printf "dedalo-publication-host:%s\n%s" museum_org "$(cat /opt/dedalo/private/publication_hosts/museum_org/token)" | sha256sum'`. It must equal the health answer's; otherwise run `replace` (step 8) |

## Pairing

| Symptom | Cause | Fix |
| --- | --- | --- |
| the pairing command prints `bun: command not found` (exit 127) | `sudo` reset `PATH`, so a bare `bun` is not found | name the work system's pinned Bun in full, as in [step 8](publication_host_manual.md#pair-it-with-the-work-system) |
| the pairing command says to run it as the owner of the private directory | it was run as root or as another user, or the private directory is owned by root | run it as `dedalo`, who must own the private directory (step 8) |
| the pairing command refuses a placeholder | no token was given: the fragment line still holds the placeholder and no `--token-file` / `--token-stdin` was passed | give the token as in step 8 |
| the pairing command says the fingerprint "is still pending" | the fragment was rendered before the token existed | run `provision apply museum_org` and use the new fragment |
| the pairing command says "this agent is already registered as …" | the same agent is paired under another name | `remove` that name, or `replace` it instead |
| the pairing command says a file is readable by group or others | the token file, the fragment holding the token, or the bundle copy is not `0600` | `chown dedalo` it, then `chmod 600` it, and run the command again |
| the pairing command says the token file, the engine bundle or the fragment could not be read (`EACCES`) | the copy is owned by root or another account, so `dedalo` cannot read it | `chown dedalo` the copy and keep it `chmod 600`; never loosen the mode |
| the pairing command names a fingerprint mismatch | the token or instance you gave is not this host's | read the fragment and the token again from the publication host |
| the pairing command says "unreachable", on one machine | the command does not say why. The agent may be stopped (then there is no socket). A missing socket and an unsafe one both read as unreachable, and so does a wrong `engine_group`. `check` refuses one of this instance's own groups, but cannot tell whether `dedalo` is in the declared one | first `systemctl is-active dedalo-publication-host-museum_org` (step 4 if it is not `active`). Then, as `dedalo` (root can always open it, so only this proves anything), `sudo -u dedalo stat -c '%U:%G %a %n' /run/dedalo_publication_host/museum_org /run/dedalo_publication_host/museum_org/agent.sock` (expect `museum_org_agent:dedalo_pubagent 750` and a socket `660`), run step 7's `curl`, and compare the fragment's `DEDALO_PUBLICATION_HOST_SOCKET` |
| the pairing command says "unreachable", on two machines | the agent is down, the firewall blocks the port, the address changed, or a proxy is in the way | run step 7's `curl` from the work host; check the agent's service, the firewall and `NO_PROXY` |

## In the panel

| The panel says | Cause | Fix |
| --- | --- | --- |
| the registry is invalid | the `publication_hosts.json` file in the work system's private directory is unreadable or was edited by hand, or it is not a regular file of mode `0600` owned by the Dédalo user (for example, a backup restored as root or with default permissions) | restore it from a backup, then, in `/opt/dedalo/private/`, `chown <engine user> publication_hosts.json` (here `dedalo`) and `chmod 600 publication_hosts.json`; or remove it and pair each host again. The panel never treats a broken file as "no hosts" |
| Credentials is blocked with `bad_mode` or `bad_owner` | the host's secrets are not private to the Dédalo user: the `publication_hosts/` directory and the host's directory under it must be real directories of mode `0700`, and `token` and `engine_bundle.pem` regular files of mode `0600`, all owned by the Dédalo user, with no symlinks. The pairing command refuses such a directory too (it never repairs it silently) | `chown -R <engine user> /opt/dedalo/private/publication_hosts` (here `dedalo`), then `chmod 700` the directories and `chmod 600` the files; or `replace` the host once the directories are fixed |
| Bun version is red | the publication host's Bun differs from the version the work system pins. The engine and the agent rely on the same Bun behaviour, so only the exact version is supported (the work system itself warns at start on any drift from its own pin) | [upgrade that site's Bun](publication_host_operations.md#upgrading-a-sites-bun) to the pinned version, then reload the panel |
| Bun version is red with `malformed` | the agent reported something that is not a Bun version | check that `bun_bin` in the declaration is a real Bun binary, then `apply` again |
| pairing mismatch | the publication host was re-provisioned (new token), or another host answers at that address | `replace` the host with its current fragment and token (step 8) |
| rejected credentials | the agent refused the token | `replace` the host (step 8) |
| unreachable, or did not answer in time | the agent is down, the firewall blocks the port, the address changed, or a proxy is in the way | check the agent's service, the firewall and `NO_PROXY`; nothing was applied |
| <a id="panel-reachable-group"></a>**Reachable** is *BLOCKED* on one machine, and its detail says *this running Dédalo is not in the group … that may open the agent's socket* | init added the account that runs Dédalo to the group of the agent's socket, but the Dédalo that is running was started before that. A process keeps the groups it was started with; so does a shell, or a `tmux` or `screen` session, opened earlier, and everything started from it | restart Dédalo from its service (`systemctl restart dedalo-ts@<instance>`), or, when you start it by hand, stop it, log out and in again, check that `id` names the group, and start it. Without logging in again: `sg <group> -c` followed by your start command in quotes |
| **Media mount** is *BLOCKED* with `absent` or `pub_unreadable` | the agent's account cannot reach the media directory (`absent`: it is missing, or a directory above it keeps the agent out, for example a home of mode `0750`), or cannot list its publication markers (`pub_unreadable`: the directory `.publication/pub` is there and the agent may not read it). A host nothing was published to yet has no such directory and is not blocked: its row reads *OK* `nothing_published_yet` | on the publication host, run init again: [`account.media_access`](#init-account-media-access) names the directory and prints the `setfacl` lines that grant it. For a network mount that is missing, mount it |
| **Media mount** is *BLOCKED* with `no_markers_of_<n>:…` or `store_not_seen:…` | shared media: the work system has published `<n>` records (`1000_or_more` when there are more: it stops counting at 1000; or already has its `.publication` directory) and the publication host sees none of it under its media directory, so every published file answers 404. After the colon: `root_not_a_mount` means nothing is mounted at the media directory, and the agent reads the empty directory the export is mounted on (on one machine, `media.root` is not the work system's media directory); `mount_without_the_store` means something is mounted there and it is not this work system's media; `mount_unknown` means the agent could not tell | on the publication host: `findmnt -T <media directory>` shows what is mounted there. Mount the work system's export (`mount -a`, after checking its `/etc/fstab` line), or correct `media.root` in the draft and run init again. *OK* `nothing_published_yet` is shown only when the work system has published nothing and the host sees nothing |
| **Media mount** is *UNKNOWN* with `work_store_unreadable` | the work system could not list its own `.publication/pub` directory, so it cannot say whether anything is published | on the work system, check the owner and mode of `<media>/.publication/pub`: the account that runs Dédalo writes it |
| unreachable, on one machine, with the reason `socket_perms` | the work system refuses the agent's socket before connecting: its directory is writable by group or others, the socket or a directory above it is owned by an account other than root, the Dédalo user or the directory's owner, or it sits under a shared sticky directory such as `/tmp` | keep the socket where the provisioner puts it: the agent's runtime directory under `/run`. Never move it to `/tmp` or loosen a directory's mode |
| Media rules green, but the site still serves unpublished files | the virtual host does not include the rules file | add the `IncludeOptional` line (step 9) and reload the web server |
| **Apply media rules** fails with `reload_failed_rules_restored` or `reload_failed_web_server_down` | the web server of the publication host went down when it loaded the new rules, and the host put the rules that stood before back. With `reload_failed_rules_restored` it runs again; with `reload_failed_web_server_down` it does **not** run and the public site is offline | on the publication host, read why it stopped (`journalctl -u nginx`, or `apache2` or `httpd`), correct it and, when it is down, start it (`systemctl start nginx`). Then apply the rules again |
| **Apply media rules** or **Push API releases** fails with *Interactive authentication required* or *Access denied* | the web server reload or the v2 restart was not authorised: `polkitd` is missing or older than 0.106, so it ignores the agent's rules file (`/etc/polkit-1/rules.d/60-dedalo-publication-host-museum_org.rules`) | install `polkitd` (Ubuntu 24.04 or Debian 12 and newer; see [Before you start](publication_host_manual.md#before-you-start)), check `systemctl is-active polkit`, then try again |
| busy | another change is running on that host, or, on the work system, the pairing command or another panel action is editing the host list | try again when it finishes |
| refused | the host refused the request, for example a failed configuration test | the message names the reason; the previous state is still active |
| applying media rules fails | the web server's configuration test rejected the new include | the previous include is still active and nothing was reloaded; read the error and re-render the rules |
| the media map is *not managed* (`map_unmanaged`) | the nginx host's declaration has no `"nginx_map": "conf_d"`: the map is placed by hand there | expected on such a host; the rules are applied without the map step. To let the panel push it, re-run `provision init` (or set the field and `apply`) |
| the media map is refused: *a newer contribution* (`map_contribution_newer`) | this instance runs a newer Dédalo than the host's shared map renderer. Only this instance is refused: its previous map entry keeps being served, and the other instances on the host are not affected | run `provision apply` of this instance on the host: it upgrades the shared renderer |
| the media map is refused: *rebind* (`map_envelope_rebind`) | the host has the media folder it first accepted for this instance, the work system now sends another, and the declaration of the instance was not applied yet | run `provision apply` of this instance on the host. If it stops and names `media.url_dir` or `media.image_folder`, follow [media folders on nginx](publication_host_operations.md#media-folders-on-nginx), then apply the rules again |
| the media map is refused: *undeclared folders* (`map_envelope_undeclared`) | the work system serves its media under other folders than the instance's declaration names (without the keys: `media` and `image`). The map in force was not changed | set `media.url_dir` (the work system's `DEDALO_MEDIA_DIR`) and `media.image_folder` in the declaration, run `provision apply` of this instance, then apply the rules again: [media folders on nginx](publication_host_operations.md#media-folders-on-nginx) |
| `provision apply` stops with `media.url_dir: this host's media map is bound …` (or `media.image_folder`) | the host's media map already serves another folder for this instance than its declaration names. Nothing was written | add the key and value the message prints, and apply again. Only if the work system really moved: [media folders on nginx](publication_host_operations.md#media-folders-on-nginx) |
| the media map is refused: *renderer missing* (`map_renderer_missing`) | the host's map service is not installed | run `provision apply` of this instance on the host |
| **Host media map** is red with `none` or `drift` | nothing of this work system's map is loaded on that nginx host (`none`: never pushed, or the last push was rolled back), or another version of it is (`drift`) | **Apply media rules** pushes it. If it stays red, read `journalctl -u dedalo-pubhost-map` on the host |
| **Host media map** is red with `agent_outdated` | that host's agent predates the host-wide map | update the agent's code on the host and `provision apply` |
| **New publication host**: the drafts file is invalid | `publication_host_drafts.json` in the work system's private directory is unreadable, edited by hand, or not a regular file of mode `0600` owned by the Dédalo user | restore it, or `chmod 600` and `chown` it to the Dédalo user, or delete it (drafts are proposals: a paired host does not depend on its draft) |
| **Build kit** refused: *missing manifest* or *drift* | the work system runs from a release installed by an updater older than the kit check, or the agent's files were edited after the update | update the engine (the next update records the agent's files), or build the kit on a checkout with `bun run hostagent:pack`; never edit the installed tree |
| the kit is shown as *unreleased build*, and `install.sh` prints `UNRELEASED BUILD` | the work system runs from a git checkout, so the kit is built from its own files instead of a verified release | expected on a development system; for a public website, install the work system with the code updater |
| **Build kit** refused: *the agent's dependencies could not be installed* | the work host cannot reach the package registry (a proxy, a firewall), or the release's lockfile does not match | the same cause as a failed API push; see [API releases and push](#api-releases-and-push) |
| **Pair** refused: *the passphrase is wrong, or the package was altered* | a mistyped passphrase, or a package damaged in transit (the two cannot be told apart) | type it again; a lost passphrase cannot be recovered: run `provision init` on the publication host with `--decide pair.package=again` |
| **Pair** refused: *the package is not this draft's* or *its address is not the draft's* | the package was written for another instance, or the agent listens on another address or port than the draft declares | upload the package of this draft's instance, or remove the draft and create it with the address the agent really listens on; nothing was dialled |
| the media map push fails and nginx was restarted | nginx stopped on the reload of the new map although its test passed; the service put the loaded map back and restarted nginx | read `journalctl -u dedalo-pubhost-map` and, on SELinux, `ausearch -m AVC,USER_AVC -ts recent` on the host |

## API releases and push

| Symptom | Cause | Fix |
| --- | --- | --- |
| <a id="scratch-database-unreachable"></a>a v2 push fails with `scratch_database_unreachable` (the panel: *could not read a MariaDB database it is configured for*) | a database named for API v2 (`DB_NAMES` in its `v2.env`) does not exist yet on the publication host, or the public APIs' read-only account has no `SELECT` on it. The agent's journal names the database | nothing was switched. On the publication host, as a MariaDB administrator: ``CREATE DATABASE IF NOT EXISTS `web_museum` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`` and, if the account lacks it, ``GRANT SELECT ON `web\_museum`.* TO 'museum_ro'@'localhost';``. Then press **Push API releases** again. The database starts empty; the work system fills it when it publishes |
| a v2 install fails with `scratch_health_failed` | the new release did not answer healthy in its scratch copy | nothing was switched: the release that was current still serves. Read `journalctl -u 'dedalo-publication-api-v2-museum_org-scratch@*'` (often `v2.env`) and the agent's own journal, which gives the last answer of the health check; fix it, push again |
| <a id="scratch-outside-band"></a>the agent's journal says *v2 scratch unit(s) that are no scratch slot of this instance are still listed*; the audit line of an install or rollback carries `scratch_left` | a scratch copy an agent from before the socket ruling started on a port (often one that failed and stays listed). The agent may stop its own four scratch slots only (`…-scratch@0` to `@3`, each on its own socket), so it leaves this one alone; the install goes on | as root, run `provision apply` for the instance: it stops every listed scratch copy of this v2 that is no slot and clears its failed state. By hand: `systemctl stop dedalo-publication-api-v2-museum_org-scratch@41234.service && systemctl reset-failed dedalo-publication-api-v2-museum_org-scratch@41234.service`, with the unit the journal names |
| a v2 install fails with `scratch_stop_failed` | one of the instance's own four scratch copies (`…-scratch@0` to `@3`, each on its own socket) could not be stopped (systemd or polkit refused, or the job hung). The install stops before it removes anything, so no release runs unseen | read the agent's journal for the unit and `systemctl status` of it; check that the polkit rule file is the one `provision apply` installed (`provision check`), then push again |
| a v2 install fails its health check (`health_failed`), with a previous release | the new release did not answer healthy after the switch | the previous release is `current` again and serving; the audit log names both releases |
| a v2 install fails its health check (`health_failed`), on the first release (*there was no previous release*) | the first release did not answer healthy after the switch, and there was nothing to go back to | `current` was removed and v2 is not serving. Read `journalctl -u dedalo-publication-api-v2-museum_org` (often `v2.env`), fix it, and push again |
| a v2 install fails with `rollback_unhealthy` | the new release failed its health check, and the previous one, put back, failed too: v2 may be down | read `journalctl -u dedalo-publication-api-v2-museum_org` and fix the service (often `v2.env`) |
| an API push is refused, naming a file | a Publication API file changed on disk after the update was verified | reinstall the release with the code updater; never edit the API files in place |
| a v1 install or rollback is refused: `api_not_served` | the host is v2-only: its declaration has no `v1` block, so it has no PHP and no v1 tree | expected; the work system skips v1 for such a host. To serve v1 there, add the `v1` block (with `php_bin` and `site.fpm`) and run `provision apply` (or `provision init` with `"apis": "v1_and_v2"`) |
| an API push fails: *the publication host refused the release name it was sent* | the work system pushed an *unreleased build* and the agent on the publication host is older than that feature | update the agent on the publication host (run the guided install again from the work system's files), then push again |
| the panel shows *unreleased build* | the work system runs from a git checkout, so it pushes a build of its own files instead of a verified release | expected on a development system; for a public website, install the work system with the code updater |
| one API is up to date, the other is red | each API installs independently | read the error in the panel, fix it, push again |

## Copy mode

| Symptom | Cause | Fix |
| --- | --- | --- |
| a pending deletion turns red: the agent could not be reached | the publication server's agent was down or unreachable when the record was unpublished | the marker may still be there, so the files may **STILL BE PUBLIC**; bring the host back and run **Reconcile media copy** in the panel. Until then, if consent was withdrawn, take the host or its media offline |
| a pending deletion turns red: the deletion was not confirmed | the marker was removed but the host's file list still lists the files | the files already answer "not found" (the marker is gone); bring the host back and the next check completes the deletion |
| every copy round fails with *the publication marker store … is not the one this server has been publishing from* | the media volume of the work server is not mounted, and a publication made meanwhile created a new, almost empty marker store on the bare mount point; the copy stops so that it does not withdraw every published record's media from the host | mount the volume again: the next round passes. If you replaced the media store on purpose (a new disk, a fresh media directory), run **Rebuild media index** in Maintenance → Media control: once it finishes without errors, the copy trusts the rebuilt store |
| the copy host shows the round as **failed**, *linked quality* | a public quality folder, or a folder or file below one, is a symbolic link (media moved to another volume). Copy mode never follows a link, so the files under it are not copied; the copies the host already holds are kept | mount the other volume in place of the link (a bind mount is not a link), then let the next round copy |

## Public check

| Symptom | Cause | Fix |
| --- | --- | --- |
| the public check says **unknown**, naming a path | one of the two chosen files changed publication state, or is not in a public quality | choose two new files in the panel |
| the public check says **unknown**: *the copy host does not hold the unpublished probe file* | the publication server is in **copy** mode: it only ever receives published files, so the unpublished one is not there and its "not found" proves nothing about the rules | expected on a copy host: the check can prove the rules there only while the server still holds an unpublished file waiting for deletion. It never reports a pass it cannot prove |
| the public check passes, with *http redirects to https — set the public URL to https://…* | the public URL is `http://` and the site moves visitors to `https://` | set the public URL to the `https://` address in **Edit settings** |
| the public check fails: *… redirected to <address>, not followed* | the site redirects the file to another host, from https to http, or more than once (a CDN, a canonical-host redirect) | set the public URL to the address that serves the files without a redirect |
| the public check says **unknown**: *not a public host* | the public address resolves to an internal address from the work system, or does not resolve | use the address visitors use, resolvable from outside; the check never accepts an internal one |
| the public check fails: the unpublished file is publicly served | the gate is not active on the public site: rules not applied, the rules file not included by the virtual host (step 9), the media folder under a document root, or another virtual host serving it | apply the rules from the panel, check the virtual host, and run the check again |
