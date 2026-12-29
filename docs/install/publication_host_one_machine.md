# Publication host on one machine, from the panel

> See also: [How it fits together](publication_host_concepts.md) · [Two machines](publication_host_two_machines.md) · [Guided install reference](publication_host_init.md) · [Troubleshooting](publication_host_troubleshooting.md)

The common case: the work system and the public website run on the same server under two
hostnames, here `dedalo.museum.org` and `www.museum.org`. You copy five commands from the work
system's panel, run them as root, answer a few questions, and open the public URLs. Every name
below comes from the [example site](publication_host_concepts.md#who-owns-and-runs-what);
the panel fills in your own.

## Before you start {#before-you-start}

The site must already answer on this server: its web server (Apache or nginx) with a virtual
host for the domain, over TLS. init installs no package. It checks what is missing before its
first question and stops there with the command, so a server that lacks one of the packages
below costs one stopped run. Install them first and the first run goes through:

| What | Debian, Ubuntu | RHEL, Rocky, Alma | Needed |
| --- | --- | --- | --- |
| polkit | `polkitd` | `polkit` | always: the agent reloads the web server through a polkit grant |
| MariaDB server | `mariadb-server` | `mariadb-server` | when the public APIs read a MariaDB on this server (the usual case); it must be running |
| access lists | `acl` | `acl` | when the work system's media directory is closed to other accounts (mode `0750`): init prints `setfacl` lines for you to run |
| PHP-FPM and its CLI | `php-fpm php-cli` | `php-fpm php-cli` | only for a site that also serves API v1 |

```bash
# publication host (= the work host), as root — Debian, Ubuntu
apt install polkitd mariadb-server acl
```

```bash
# publication host (= the work host), as root — RHEL, Rocky, Alma
dnf install polkit mariadb-server acl
systemctl enable --now mariadb
```

A minimal Debian or Ubuntu server has none of the three; RHEL ships `polkit` and `acl` and
lacks `mariadb-server`. `sudo`, `curl` and `unzip` are needed too, and a server that runs the
work system usually has them; init names any that is missing.
[RHEL, Rocky, Alma](publication_host_rhel.md#packages) lists the family's other packages
(SELinux tools, the PHP versions). When the APIs read a MariaDB on another machine, install no
`mariadb-server` here and say so to init:
[`host.mariadb`](publication_host_troubleshooting.md#init-host-mariadb) gives the flag.

## 1. Open the steps in the panel

As the Dédalo root user, open **Maintenance**, select the **Publication** node of the map and
open its **Publication hosts** panel (in the list view: the **Publication** group). Under
**New publication host**, open **Create a draft**.
Type the site's domain, keep **On this server (another vhost)**, choose the APIs (v2 only,
the default; v1 and v2 only for a website built for Dédalo v6 that still calls v1), then
**Propose** and **Save draft**. The panel fills in every name, the web server this Dédalo runs
behind, the databases it publishes to and the socket group; [New publication host](publication_host_operations.md#new-publication-host)
describes each field. Under the draft, **Install on this server** shows five
numbered steps. Each has one command and its own **Copy**, and every value in it is already filled in.

## 2. Run the steps, as root {#run-it}

Open a terminal on this server and run the five commands in order. Each one is complete, so
closing the terminal between two of them loses nothing, as long as you are root again.

| Step | What it does | What you see |
| --- | --- | --- |
| **Become root** | opens a root shell; the other steps are typed in it | a root prompt |
| **Save the configuration** | writes the draft to `/root/museum_org.draft.json`, a file only root can write | nothing |
| **Download Dédalo** | downloads to `/root` the release archive of the version this Dédalo runs, and its `.sha256` file | two progress lines |
| **Check the download** | compares the archive with its sha256, then takes `install.sh` out of it as `/root/dedalo-install.sh` | the archive's name followed by `OK` |
| **Install** | runs the installer's `--publication-host` command on that archive | the questions of the [next section](#3-answer-the-questions) |

If **Check the download** does not print `OK`, stop and repeat the download. If it prints `OK` and
then that `unzip` was not found, install the `unzip` package and repeat this step. In both cases
there is no `/root/dedalo-install.sh`, so **Install** cannot run. You can delete the archive from `/root` once the host is paired.

**Which server the download comes from.** The panel asks the code servers this Dédalo is
configured to update from
([`CODE_SERVERS`](../administration/configuration/config.md#defining-server-code-provider)), in
their order, and uses the first one that publishes the running version. When that server is not
an official Dédalo one, the step names it: continue only if it belongs to your institution. When
no server publishes the version, the panel shows no steps, and says which version it looked for
and what each server answered. It asks again after a minute. Add a server that has it (a
prerelease is published on `beta7.dedalo.dev`, which the installer does not configure), or use
[the kit](publication_host_operations.md#new-publication-host), which the panel builds itself. A
developer build is replaced on the server at every build, so its download can be newer than the
code you run; the step says so.

**Why the installer is not the one in Dédalo's folder.** Root runs nothing from the work
system's own checkout: the account that runs Dédalo can write it, and
[whoever can write the source can become root](publication_host_init.md). The publication
host's code, and the `install.sh` that installs it, come from the release archive, checked
against the sha256 published beside it. That check proves the download is complete and
unchanged, not that the server is the right one, because both come from the same server: read the
address in the step before you run it.
A draft whose name is not its instance adds `--pair-name <name>` to the last command, so the
pairing lands under the name the panel shows.

What happens then, in order:

1. `install.sh` hashes the archive before anything reads it. A different sha256 is refused
   (*the release archive has sha256 …, not …: refused (nothing was extracted)*). A
   missing `.sha256` file is refused too (*--release needs --release-sha256*). Nothing runs as
   root in either case.
2. It extracts the archive into a directory only root can write,
   `/var/lib/dedalo-install/release/<sha256>/`. The `--publication-host` command checks that it
   runs from there, and refuses any other tree before it runs anything (*--publication-host runs
   only from a release install.sh verified and staged as root: … is not a verified stage*).
   It also refuses a release OLDER than the one the agent was last installed from on this
   server, which root records in `/var/lib/dedalo-install/publication-host/.release` (*the
   staged release … is OLDER than the one root last staged …*), so a wrong or stale archive
   cannot take the agent back. To go back on purpose,
   add `--allow-downgrade` to the last command.
3. It installs the agent's production dependencies into that copy, with the arguments the kit
   build uses: the release's lock file decides every package, and no package script runs. This
   step reaches the npm registry once. Of the environment only the proxy variables
   (`https_proxy` and its family), the TLS-trust ones (`SSL_CERT_FILE`, `SSL_CERT_DIR`,
   `NODE_EXTRA_CA_CERTS`), a registry (`BUN_CONFIG_REGISTRY`, `NPM_CONFIG_REGISTRY`) and `TERM`
   are passed on; `sudo` drops them by
   default, so keep them with its `--preserve-env=https_proxy,http_proxy,no_proxy` option (or
   `env_keep` in sudoers).
4. It runs the agent's `install.sh` from that copy, with the copy itself as the source. When
   that starts, root has already recorded the release in the file named in step 2, so a run
   that fails half-way still counts: going back after it needs `--allow-downgrade`.

The agent's `install.sh` shows the source's digest and asks you to confirm it before any other
code from the source runs as root. Type `y` once the
question is on the screen: the answer is read from the terminal after the question is printed,
so whatever the paste carried after the last command (an empty line, for example) is discarded
and never answers it. init then reads
the host, prints its [report](publication_host_init.md#the-three-lists) and asks its
questions. It changes nothing before you answer `Apply these N changes? [y/N]`.

## 3. Answer the questions

On one machine with a panel draft, init knows almost everything. What it still asks: the
socket group, the vhost edit and the confirmation. It asks nothing about MariaDB: it creates
the databases and the read-only account of the public APIs itself
([below](#the-database-account-of-the-public-apis)). When the site's home already exists and belongs to the
site's account, init also asks before it gives that directory to root
([`home.root`](publication_host_troubleshooting.md#init-home-root)). A site that also serves API v1 adds v1's access code. A
work system that publishes to no database yet, with a draft that names none, adds the database
names (init proposes a new one, `web_<entity>`: Enter takes it; the panel's **Propose** already
puts that name in the draft). On RHEL an SELinux
boolean is asked too. Everything else is read from the host and said as a fact: where MariaDB
is, how v1 reaches it, which database v1 reads when only one is named, that v1 uses the same
account, and that logs in the web server's own log directory are already rotated.

What only you can provide (a missing package, a missing virtual host) is checked **before the
first question**: init stops there with the command, and asks nothing it would ask again.
Nothing has been changed: do what it says, then run the **Install** step again. A
server with no MariaDB is one of those: init says *MariaDB is not installed on this server*
with the command that installs it ([`host.mariadb`](publication_host_troubleshooting.md#init-host-mariadb)),
and asks nothing about a MariaDB that is not there.

### How a decision is asked {#how-a-decision-is-asked}

Each question shows its title, why it matters (`Why:`) and its options, numbered from 1,
each with what choosing it does on the line below it. A question about a change to one of your
files, such as the vhost's include, shows that change with it, between `Why:` and the options:
its diff and its commands, which the options call *shown above*. The option init recommends is marked
`(recommended)`. On one machine the socket group question looks like this:

```text
the group that may reach the publication agent (dedalo_pubagent)
  Why: the Dédalo work system on this server talks to the publication agent through a socket file that only one group may open. Every account in that group could give orders to the agent, so it must hold the account that runs Dédalo and nobody else. init creates that group only when it is the one named after that account; it never takes an account out of a group and never changes the web server account
  1) Create dedalo_pubagent (recommended)
       init creates the group dedalo_pubagent, then adds dedalo to it, and no other account, then restarts dedalo-ts so that the running Dédalo has the group. Dédalo does not answer for a few seconds while it restarts
  2) I'll do it by hand
       init does not do this one and shows you the commands. It goes on with everything that does not depend on it; do it, then run init again to finish
Your choice [1-2, Enter = 1]:
```

Type the number of an option, or press Enter for the recommended one (the option's own id,
the one `--decide` names, is accepted too). Any other answer is met with *'<answer>' is not
one of the choices: type a number from 1 to 2*, and the question is asked again. The item's
id is never shown at the prompt; the report's `--decide` line names it.

| The decision | How init asks it |
| --- | --- |
| an option changes a file of yours, the owner of a directory of yours, removes a secret or replaces a pairing: giving the site's home to root, the vhost's include, the removal of hand-written lines, moving a hand-placed nginx map, the media label, removing the pairing package, pairing again under a registered name | the option is marked `(asks you to type yes)`. Once you choose it, init asks `<option>: type yes to confirm, anything else to go back:`. Only `yes` takes it; anything else prints *not confirmed: nothing was chosen* and returns to the choices |
| it recommends no option: several virtual hosts serve the domain and no single TLS one stands out, or the work system's service reads an `EnvironmentFile` init never reads | the prompt has no `Enter =`, the question says why (`No option is recommended: …`), and Enter alone is answered *no option is recommended (…): type a number* |
| every option is *do it by hand* | not asked: listed under **needs your action** |
| it has exactly one option, and that option is neither *by hand* nor typed | not asked: init takes it and prints `<title>: auto: the only option — <option>` |
| any other | a number, or Enter for the recommended option |

An SELinux boolean is an ordinary numbered choice: it changes the whole host, so `--yes`
never sets one, but it asks for no typed `yes`.

### The group of the agent's socket {#the-socket-group}

On one machine the work system reaches the agent through a socket that only one group may
open, and every account in that group could give orders to the agent. The group holds the
account that runs Dédalo, alone. The panel proposes a group of its own for that account,
`<account>_pubagent` (`dedalo_pubagent` for the account `dedalo`), because the account's own
group usually also holds the web server's account. init then asks the question shown above:
**Create dedalo_pubagent** creates the group, adds `dedalo` to it and restarts Dédalo, which
gets a new group only when it starts again. No other account and no other group changes.

When the group already holds another account, init stops and names it: it never takes an
account out of a group. [How it fits together](publication_host_concepts.md#who-owns-and-runs-what)
explains the socket and its group;
[`account.engine_group`](publication_host_troubleshooting.md#init-account-engine-group) lists
every case init reports.

### The database account of the public APIs {#the-database-account-of-the-public-apis}

The public APIs read the published data from MariaDB, so the publication server needs a MariaDB
it can reach, and an account in it. That account is **not** the one the work system uses, and
it can **only read**:

- the work system writes the published data with its own account; the public APIs only ever
  read it;
- the APIs answer the open internet. If their name and password ever leaked, a read-only
  account could not change or delete what is published.

So a draft carries only the **names** of the databases, never an account or a password. The
work system's panel fills them in from its own publication targets (the `databases` block of
[the draft](publication_host_init.md#the-draft)); init states them as facts and does not ask for them. Without the
block, init asks for the names. A work system that publishes nowhere yet has no name to give:
the name is then a new one, `web_<entity>`. The panel proposes it in the draft (and says it is
new); without it in the draft, init proposes it (Enter takes it). init creates that database
empty, and the work system fills it once it publishes to a database of that name.
After it acted, init's line for the step names what it did: *created the empty database
web_museum; created the MariaDB account museum_ro@localhost — it can only read: SELECT on
web_museum*.

#### init creates the databases and the account {#init-creates-the-databases-and-the-account}

On a server that runs its own MariaDB, init does this itself. `root` reaches MariaDB through
its socket file with no password, which is how Debian, Ubuntu, RHEL, Rocky and Alma install
it, and init runs as `root`. When the API configuration files are missing, init:

1. creates each database the draft names that does not exist yet, empty
   (`CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`). The work system fills it when it
   publishes. A database that exists is left as it is;
2. creates the account `<entity>_ro` at `localhost`, where `<entity>` is the work system's
   entity name from the draft (the instance name without one), with a password that init
   generates: 40 random characters with at least one upper-case letter, one lower-case
   letter, one digit and one of `-_.+:`, so that a MariaDB with a password rule takes it;
3. gives that account `SELECT` on each named database, and nothing else on anything else;
4. connects as the account to prove it, and only then writes the API configuration files with
   that name and password.

Nothing about the account is asked. The password is sent to MariaDB and written into the
configuration files (`v2.env`, and `server_config_api.php` for v1), with the owners and modes
they always had. It is never shown, never written to the journal and never passed on a
command line. To prove the account, init connects as it once: for that moment the password is
in a file only root can read, under `/run`, removed before init goes on. If a website of
yours ever needs the password, read it in the configuration files as `root`.

The plan lists this step before you confirm, as *create the MariaDB account museum_ro,
read-only*, with the databases it will create. Two things are still typed in some installs:
the database **names** when the draft carries none, and, for v1 only, the access code
(`API_WEB_USER_CODE`) a website sends with every request to v1.

The account's name is not asked on this path: it is always `<entity>_ro`. An account of that
name you created yourself is found, and handled as described next.

#### The account already exists {#the-account-already-exists}

When MariaDB already holds an account named `<entity>_ro` and no API configuration on this
server has its password, init does not know that password and does not replace it on its own.
That holds for an account at any host part, `'museum_ro'@'%'` as much as
`'museum_ro'@'localhost'`: init never creates a second one beside it, which would take over
every connection through the socket file. Whatever it then does (a grant, a new password) it
does to the account where it is. It asks:

```text
the MariaDB account museum_ro already exists
  1) I know its password: I will type it (recommended)
  2) Give it a new password (asks you to type yes)
```

- **I know its password.** The account keeps it, and whatever already connects as
  `museum_ro` goes on working. init asks for the password, checks it against MariaDB before it
  changes anything, gives the account `SELECT` on the named databases where it lacks it, and
  writes the password into the configuration files. A password MariaDB does not accept stops
  the run with nothing changed.
- **Give it a new password.** init generates one, sets it in MariaDB and writes it into the
  configuration files. Anything else that connects as `museum_ro` with the old password stops
  working until you give it the new one, so this answer is confirmed by typing `yes`. It is
  the right answer when an earlier run of init created the account and stopped before it wrote
  the configuration: nobody knows that password.

When one API is already configured on the server and the other is not (v1 added later, for
example), init reads the account and password from the file that exists, checks that MariaDB
still accepts them, and writes them into the missing file. It asks nothing, and gives that
account what the new file needs: a named database that is missing, and `SELECT` on it. When
MariaDB no longer accepts that password, init asks the question above about that account. A
new password is then written into the new file only: init never rewrites a configuration file
that exists, so copy it into the other one yourself. init never takes a privilege away: an
account that can do more than read is reported on
[the last screen](publication_host_init.md#the-last-screen), with the statements that fix it.

#### MariaDB refuses what init sends {#mariadb-refuses-what-init-sends}

MariaDB can refuse the statements: a password rule stricter than the usual ones, a read-only
server, a full disk. init then stops with MariaDB's error number, for example
*MariaDB answered ERROR 1819 at line 3*, and writes no configuration file. Run init again. It
does not send the same statements a second time on its own; it asks:

```text
the MariaDB account museum_ro: MariaDB refused it in an earlier run
  1) I will create them by hand (recommended)
  2) Let init try again
```

**By hand** sends MariaDB nothing: init shows the statements
([below](#when-init-asks-for-the-account)), you run them with a password of your own
choosing, and init asks for the account and that password. **Try again** is right only when
you removed what made MariaDB refuse.

A MariaDB that is not running is not a refusal. When it stops between the questions and the
change (*ERROR 2002*: nothing answers through its socket file), init sends nothing and says
so: *MariaDB is not running: it did not answer through its socket file
/run/mysqld/mysqld.sock (ERROR 2002) … Start it — systemctl start mariadb — then run init
again*. The unit is the one systemd has on this server. The next run tries again by itself
and asks nothing about the account.

#### When init asks for the account {#when-init-asks-for-the-account}

init creates nothing in MariaDB when it is not its administrator on this server. The plan and
the questions then say which of these it met:

| What init says | What it means |
|---|---|
| *no MariaDB socket file was found on this server* | MariaDB is reachable somewhere init does not look, as you said with `--decide host.mariadb=elsewhere` (another machine, a container, a socket file or a port of its own), or a MariaDB unit of this server runs with its socket file somewhere else. A server with no MariaDB at all is stopped at earlier, with the command that installs it ([`host.mariadb`](publication_host_troubleshooting.md#init-host-mariadb)) |
| *this server has no MariaDB command-line client* | install the client package (`mariadb-client` on Debian and Ubuntu, `mariadb` on RHEL, Rocky and Alma) and run init again, or go on by hand |
| *MariaDB did not let root in through its socket file without a password* | `root` has a password in this MariaDB |
| *init could not confirm that root, through the socket file, may create databases and accounts and grant SELECT* | the account `root` connects as does not show `ALL PRIVILEGES`, or `SELECT`, `CREATE` and `CREATE USER`, on every database with the right to grant. After a MariaDB upgrade, `mariadb-upgrade` brings its privileges up to date |
| *the account … exists in this MariaDB at a host part init cannot write in a statement* | an account of that name exists at a host part with a netmask or another unusual form |
| *in an earlier run MariaDB answered ERROR …, and you chose to create the databases and the account by hand* | [MariaDB refused what init sent](#mariadb-refuses-what-init-sends) |
| *MariaDB did not answer through its socket file* | the service is stopped, or too slow to answer |
| *API v1 reaches MariaDB over the network, as decided* | you ran init with `--decide api_config.v1_db_transport=tcp` |

init then asks, once for both APIs:

1. where MariaDB is, **only when init cannot know it**. When it finds the local socket file
   (`/run/mysqld/mysqld.sock` on Debian and Ubuntu, `/var/lib/mysql/mysql.sock` on RHEL, Rocky and
   Alma), init says so instead of asking: *API v2 reaches MariaDB through the socket file
   /run/mysqld/mysqld.sock, found on this server (not asked)*, and v1 goes through the same
   file. It asks only when it finds no socket file, or when you run init with
   `--decide api_config.v1_db_transport=tcp` (the MariaDB that v1 reads is elsewhere): then it
   proposes the file it found, and `none` (a MariaDB on another machine) asks its host and port.
   For a MariaDB on another machine on a server that also runs one, set `DB_HOST` and `DB_PORT`
   and empty `DB_SOCKET` in API v2's configuration file after the run;
2. the name of the read-only account. init proposes `<entity>_ro` (Enter takes it); type
   another name for an account you already have. v1 uses the same account, and init says so
   instead of asking: one account serves both APIs. Only when v1 reaches another MariaDB than
   v2 is v1's account asked. With one database named, v1 reads that one (not asked);
3. its password, typed without echo, twice; and, for v1 only, the access code
   (`API_WEB_USER_CODE`) a website sends with every request to v1.

Before it asks for the password, init prints the exact statements that create the account, with
the names you just gave. Run them in another terminal as a MariaDB administrator
(in a root shell: `mariadb`). For the account `museum_ro` reading the databases `web_museum` and `web_shop`
through the socket file:

```sql
CREATE USER IF NOT EXISTS 'museum_ro'@'localhost' IDENTIFIED BY '<the password>';
GRANT SELECT ON `web\_museum`.* TO 'museum_ro'@'localhost';
GRANT SELECT ON `web\_shop`.* TO 'museum_ro'@'localhost';
```

`SELECT` is the right to read, and it is the only one given. Three details matter:

- **The host part follows how the API reaches MariaDB.** Through the socket file MariaDB sees
  the connection as coming from `localhost`. Over TCP from this same server it sees
  `127.0.0.1`, which it keeps apart from `localhost`: the account is then created at
  `'museum_ro'@'127.0.0.1'`. A MariaDB on another machine sees this server under its own
  address: the statements init prints for you then say `'%'` (any host), to be replaced by
  that address when you know it. When v1 and v2 reach MariaDB in different ways, init prints
  the statements for both host parts. This is about the statements you run by hand: an account
  init creates itself is always at `'localhost'`.
- **A database name** is letters, digits, `_`, `.`, `@` and `-`, at most 64 characters
  (MariaDB's own limit), and never one of MariaDB's own schemas (`mysql`,
  `information_schema`, `performance_schema`, `sys`, in any case): the public APIs' account
  is anonymous, and `mysql` holds every account's password hash. Init, the API
  configurations, the panel's draft and the agent's release check all read it under that one
  rule.
- **A `_` in a database name is written `\_`.** In a `GRANT … ON` a bare `_` means "any one
  character", so `web_museum` would also grant `webXmuseum`.
- **One `GRANT` per database.** The account reads the databases named and no other.

**The databases themselves must exist.** A public API cannot start without every database it
reads, and on this by-hand path neither init nor the work system creates one. When MariaDB runs
on this server, init
asks it which of the named databases are there (it does not ask you), and for each one that is
missing it prints one more statement before the ones above, to run in the same terminal:
``CREATE DATABASE IF NOT EXISTS `web_shop` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;``. The database starts
empty: the work system fills it when it publishes. When init cannot ask (MariaDB is on another
machine, or its administrator needs a password), it prints that statement for every named
database: it creates only what is missing.

On its last screen, whoever created the account, init connects as it and checks both things: that it holds `SELECT`
and nothing else on those databases, and that each database exists. You can look yourself with
`SHOW GRANTS FOR 'museum_ro'@'localhost';`.

The password and the access code are never printed,
never written to the journal and never passed on a command line. A secret is 8 to 256
visible characters: letters of any language (`ñ`, `ç`, `ü`…) and symbols such as `!#%&+-_@` are
fine. Refused: spaces, characters that show as nothing (zero-width, variation selectors, so
also emoji written with one, such as ❤️), `'`, `\` and `$` (Bun's environment-file loader
expands `$` even inside quotes, so v2 would read another value); a refused one is named, never echoed,
and its file stays under *still to do*.

**(v1 only)** How v1 reaches MariaDB is a decision of its own (`api_config.v1_db_transport`: `socket` or
`tcp`). Its default is what init found: the local MariaDB socket when one exists
(`/run/mysqld/mysqld.sock` on Debian and Ubuntu, `/var/lib/mysql/mysql.sock` on RHEL, Rocky and
Alma), else TCP to `127.0.0.1:3306`, and the item says whether anything listens on 3306. When
v1 and v2 are configured in the same run and reach MariaDB the same way, v1 uses v2's answer
and nothing is asked again. For TCP the host is `127.0.0.1`, never `localhost`:
v1's PHP database driver reads `localhost` as "use the socket", whatever the port. A database on
another machine is `tcp` with its host and port typed in. v1's `API_ENTITY` is not asked: the
work system writes its own entity name into the draft (`entity`) and init uses it. A draft
written by hand without it gets the instance name.

### Verified release or unreleased build {#verified-release-or-unreleased-build}

The Publication APIs reach the host only at **First use** (below), from the work system. A
work system installed by the code updater pushes its **verified release**: exactly the files
the update checked. A work system cloned from git has no verified release, so it pushes an
**unreleased build** of its own files as they are on disk, named
`<version>_<checksum>-unreleased`. The panel says which before you start, and the host shows
the same marked name. Neither is a question init asks; for a public website, install the work
system with the code updater.
[Keeping the Publication APIs in step](publication_host_operations.md#keeping-the-publication-apis-in-step-with-the-work-system)
has the details.

## 4. Pairing, done by init {#pairing-on-one-machine}

When the agent listens on a socket and init finds exactly one running work
system service, it runs the work system's own pairing command
([step 8](publication_host_manual.md#pair-it-with-the-work-system)) as the work system's
user, with the token on its standard input only: nothing to copy. Several work services are a
decision. A name the work system already holds for **another** agent is asked about right then,
on a terminal: a numbered choice whose *Pair … again* option replaces what is registered and
asks you to type `yes`. Without a terminal init stops there and names
`--decide pair.engine=replace`. A host you paired by hand is
recognised: when the work system already holds this same agent under this name, init reports
it as paired and changes nothing. A pairing recorded by an earlier run is shown as recorded, not
verified: check the panel, and `--decide pair.engine=replace` pairs again. `--pair-name` chooses the name (a later run keeps it
without the flag), `--no-pair` prints the commands instead.

If a pairing precondition fails (the account is not in the socket group, or does not own the
private directory), init names it and prints the pairing command with every value filled in:
[step 8](publication_host_manual.md#pair-it-with-the-work-system) of the manual install
explains it. The draft in the panel then reads *Paired as* `museum_org`.

### Media on Apache, served by the work system's own backend {#media-through-the-work-backend}

On Apache, the installer runs each work system behind its **own** web backend
(`dedalo-web@<instance>`, account `dw_<instance>`), the only account in the instance's group
besides Dédalo itself. The server's Apache account cannot read the media, by design. When the
publication site shares that media directory, init finds the backend in the installer's records
and declares it as `media.backend`, so you have nothing to answer (a declaration written by hand must
state it: [step 2](publication_host_manual.md#2-declare-the-instance)):

- the site's include sends `/dedalo/media/` to the backend, under a reserved name
  (`publication-media.dedalo.invalid`) that only the backend's publication part answers;
- the media rules the agent applies go into `/etc/apache2/dedalo/<instance>/publication/`
  (`/etc/httpd/…` on RHEL), and the agent checks and reloads that backend, not the site's Apache;
- no account joins the instance's group: no `setfacl` line is printed for the web server.

What the public site serves is still decided by the rules (published files only, in public
qualities). The installer must have installed the backend first: init refuses, and names it,
when the backend's account, group or configuration is missing.
[How it fits together](publication_host_concepts.md) explains the two sites of one machine.

## 5. First use

Under the paired draft, set the public URL and the probe files with **Edit settings**, then
press **First use**: it applies the media rules, pushes the API releases to this host and
probes the public gate, in that order
([step 10](publication_host_manual.md#10-first-use-rules-releases-public-check)). The public URL is the site's address: type it with or without `https://`
(`www.museum.org` is read as `https://www.museum.org`; `http://` is kept for a site that has no
https; any other scheme is refused by name).

## 6. How to know it worked {#how-to-know-it-worked}

init ends with `provision init: instance 'museum_org' converged` and exit 0, after the agent
answered its health check and the pairing was done. Its **last screen** then lists the public
addresses of the APIs and what each answered when init fetched it through this server's web
server, says whether the database account can only read (on every run: a run that typed no
account reads it from the APIs' configuration files on this server), and gives the pairing state and the
next step ([the last screen](publication_host_init.md#the-last-screen)). On a first install
it says that the APIs are not installed yet and that **First use** pushes them: run the same
command again after First use to see every address fetched. A later run of the same command says
`provision init: everything is already right: nothing is left to do`, and then *instance
'museum_org' is right; nothing was changed*. While something is left, the same line names it
by title: `init will do: …`, `you decide: …`, `only you can do: …`.

The panel's host row shows *Reachable* and *Pairing* green, and after **First use** the
*Media rules*, *API v2* (and *API v1*) and *Public gate* rows. Under **Public API addresses** the
same row lists every address init's last screen fetched, each one a link: the health answer, the
documentation page, the OpenAPI description, the Swagger UI and Scalar pages with each file they
load, and API v1's documentation page and its `json/tables_info` call when the host serves v1. When no panel draft is paired to
the host, the row says the paths are the defaults. The public URLs, on the site's own domain, are
those; open them in a browser too:

| URL | What answers |
| --- | --- |
| `https://museum.org/dedalo/publication/server_api/v2/health` | `{"status":"ok","databases":{"web_museum":"connected",…},…}`: v2 runs and its read-only account reads every database. `503` with `"error"` beside a database: that account or its `GRANT` is wrong |
| `https://museum.org/dedalo/publication/server_api/v2/docs` | the v2 documentation page |
| `https://museum.org/dedalo/publication/server_api/v2/docs/swagger` | Swagger UI, with its scripts and styles (`…/docs/scalar` is the Scalar view) |
| `https://museum.org/dedalo/publication/server_api/v2/openapi.yaml` | the OpenAPI specification; its `servers` entry is this public path |
| `https://museum.org/dedalo/publication/server_api/v1/json/tables_info?code=<the access code>` | **(v1 only)** the list of tables, as JSON |

Until the first push the v2 path answers `503` and the v1 path does not exist (step 9 of the
[manual install](publication_host_manual.md#9-map-the-apis-into-the-sites-virtual-host)).
When something does not answer, the [troubleshooting](publication_host_troubleshooting.md)
page has one entry per item init reports, by its id.
