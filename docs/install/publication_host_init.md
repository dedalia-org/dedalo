# Guided install reference (`provision init`)

> See also: [One machine](publication_host_one_machine.md) · [Two machines](publication_host_two_machines.md) · [How it fits together](publication_host_concepts.md) · [Manual install](publication_host_manual.md) · [Troubleshooting](publication_host_troubleshooting.md)

`provision init` does the [manual install](publication_host_manual.md#before-you-start) for you, on Debian 12 and 13, Ubuntu
24.04 and 26.04, and RHEL, Rocky and Alma 9 and 10. On RHEL, Rocky or Alma 8 (or any kernel older than
Bun needs), `install.sh` refuses before it downloads Bun. On any other system (Ubuntu 22.04,
CentOS Stream, Oracle Linux) init stops at `host.os` and the manual install applies. It
looks at the host, compares it with what the instance needs, shows you **everything** it would
change, and changes it only after you confirm. Every change it makes is a step of the manual install, which stays the reference.

It never installs a package (it prints the `apt` or `dnf` command), and it never edits a file
of yours, sets an SELinux boolean or changes the password of a MariaDB account that already
exists without your answer. On a server that runs its own MariaDB it creates the databases the
draft names and the read-only account of the public APIs
([how](publication_host_one_machine.md#init-creates-the-databases-and-the-account)).

!!! warning "Whoever can write the source can become root"
    init runs, as root, the agent code you give it: the **source**. On one machine that is
    the work system's checkout; on two machines, the kit built on the work host (or the entries
    you copied from it). Anyone who can write the source before you run init chooses the code
    root runs. init shows the source's digest (and, when the source is a git checkout, its git commit and
    the number of uncommitted changes), or the kit's sha256, and asks you to confirm it; give it only a source you trust.

## The source {#the-source}

The source is a directory with exactly these entries: `.bun-version`, `.bun-sha256`,
`publication/host_agent/` (with its production `node_modules/` from
[step 1](publication_host_manual.md#1-prepare-the-code), without `.test-tmp/`), `publication/server_api/v2/.env.example`
and `publication/server_api/v1/config_api/sample.server_config_api.php` (used only for v1, and
optional for a site that serves v2 only).

On one machine the source is the work system's checkout
([run it](publication_host_one_machine.md#run-it)); on two machines it is the
[kit](publication_host_two_machines.md#the-kit).

## Re-runs and the `install.sh` options

A later run (to repair drift, or after an upgrade of the source) needs neither: it runs the
Bun and the agent code the first run installed, through **root's own copy of `install.sh`**,
which the first run keeps under `/var/lib/dedalo_publication_host_init/museum_org/kept/`:

```bash
# publication host, as root — a re-run
sh /var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org
```

Run that copy, never the `install.sh` inside the agent's code directory: the agent's code may
live in the site's home, and a script there would be judging the very files it lives among.
Before it starts Bun, the copy checks every file and directory of the installed agent code:
each must belong to root and be writable by root alone, and no link may point outside it. One
that does not stops the run with its path and the command that fixes it (`chown -R root:root
…` or `chmod -R go-w …`); nothing has run yet.

A host installed before this copy existed has no `kept/install.sh` yet: run `install.sh` once
more with `--source` (or `--kit`), and init keeps it from then on. Until then, the line init
prints after *then re-run:* says exactly that; it never names the `install.sh` inside the
agent's code directory.

The same copy runs `provision apply` alone, with the same check of the agent code before Bun
starts:

```bash
# publication host, as root — provision apply for this instance
sh /var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org apply
```

This is the `apply` command init prints, for example under a refused *provision apply*.
`apply` takes nothing after it. `uninstall` in its place takes the instance off this server:
see [Uninstalling a publication host](publication_host_operations.md#uninstall).

| `install.sh` option | What it does |
| --- | --- |
| `--source <dir>` | the source (first run, or to install new code) |
| `--kit <file>` | the kit built on the work host ([above](publication_host_two_machines.md#the-kit)), instead of `--source` and `--draft` |
| `--kit-sha256 <sha256>` | the sha256 `hostagent:pack` printed: a kit with another one is refused before it is opened (without it, install.sh asks on a terminal) |
| `--draft <file>` | the draft declaration (below); required on the first run (unless the kit carries it) |
| `--offline <bun zip> [<SHASUMS256.txt>]` | use a Bun archive you downloaded, instead of downloading it (a host without internet access) |
| `--mirror <https base url>` | download Bun from a mirror (https only); the archive is still checked against the source's hash table |
| `--source-digest <sha256>` | without a terminal: the source digest you accept (otherwise init asks) |
| `-- <init flags>` | the flags below, passed to `provision init` |

### A run that did not finish keeps your answers {#a-run-that-did-not-finish-keeps-your-answers}

When a run stops after you confirmed its changes (a step failed, MariaDB refused a statement,
the web server did not come back after a reload), the next run does not ask again what you
already answered. It keeps, for the next run only:

- each decision you answered with an option that makes init act, those you confirmed by typing
  `yes` included (the edit of your vhost, giving the site's home to root, resetting an account's
  password);
- each value you typed for the API configuration that is not a secret: the database names, an
  account's name, a socket file, a host or a port;
- your *yes* to *Apply these N changes?*, for the changes it covered.

Each is kept with a fingerprint of exactly what you answered: the change's commands, its diff,
its options and what each does. The next run uses an answer only when its question is exactly
the same, and says so in one line each:

```text
kept from the run of 2026-11-30T10:12:03.000Z: add the instance's include to /etc/apache2/sites-enabled/example.org.conf: Add the two lines
kept from the run of 2026-11-30T10:12:03.000Z: Apply these 3 changes? yes — you confirmed each of these changes then, and none of them changed since
```

A question whose change is not the same any more (you edited the vhost between the runs, the
draft names another directory) is asked again, and the old answer is dropped. *Apply these N
changes?* is asked again as soon as one change is new or different. `--questions` reads the kept
answers the same way, so it still lists exactly what the run will ask.

What is never kept: a password or v1's access code (asked again every time), an answer *I'll do
it by hand*, and anything given with `--decide` (your command line carries it). Without a
terminal (`--yes`) no kept answer is used: `--yes` still never answers a decision.

The answers live in `/var/lib/dedalo_publication_host_init/museum_org/answers_pending.json`
(root, `0600`). They are forgotten when the instance converges, and when you run
`sh install.sh museum_org -- --abort` to be asked everything again. `--abort` needs nothing
else — no `--source`, `--kit` or `--draft`, even after a first run that failed — and says which
runs' answers it removed. Answers kept for another
instance or another domain are not used, and init says so.

`install.sh` is the only way to start init. Before any of the agent's code runs it:

- refuses to run as anything but root, on anything but Linux, on a musl system, or without
  `curl`, `unzip`, `sha256sum`, `runuser` and `setsid` (and `tar` and `gzip` with `--kit`; it
  prints the `apt install` or `dnf install` line). On an SELinux host it also refuses a root shell that is not
  `unconfined_t` (`id -Z` shows it);
- copies the source into a root-only directory,
  `/var/lib/dedalo_publication_host_init/museum_org/stage/`, refusing any special file and any
  symbolic link that leaves the tree, and shows its digest for you to confirm;
- downloads the Bun archive for the CPU over https only, each download within a deadline (a
  server that stops answering ends the run with a line naming `--mirror` and `--offline`, never
  a hang), and checks it against the hash table committed in the source (`.bun-sha256`, [below](#the-bun-hash-table)). Bun's own
  `SHASUMS256.txt` is a cross-check that must agree. `bun --version` runs only after the hash
  matched;
- starts Bun from that root-only copy, with an empty environment and none of the files a
  Bun process would otherwise read from its directory.

## What it looks at

init reads the host before it proposes anything, and writes nothing while it looks:

- **the system**: the OS release and kernel, a hosting panel, SELinux and its tools,
  `fapolicyd`, the mounts (`noexec`, network filesystems), systemd, polkit (installed and
  startable: the system bus starts it on the first request, so an idle host shows it stopped),
  `chattr`, the CPU (for the Bun archive), and how accounts are resolved (`/etc/nsswitch.conf`);
- **the web server**: Apache or nginx, its unit and version, its modules, the virtual hosts
  that serve the draft's domain ([below](#the-sites-virtual-host)), and on nginx whether
  `conf.d` is included inside `http{}`.
  With both installed and the draft naming neither, init asks which one serves the site
  (`host.web`), proposing the one that runs, and reads the server you choose (a stopped Apache
  can stay listed beside a running nginx: Ubuntu 24.04 keeps a disabled `apache2` loaded);
- **PHP-FPM** (v1 only): every install, its version and CLI, and the pool the vhost's handler
  names. For a v2-only draft init looks for no PHP at all: it runs no PHP binary and reads no
  PHP configuration;
- **the accounts and ports**: the accounts and groups the instance needs, the listening ports,
  and the work system's service (`dedalo-ts` or `dedalo-ts@<site>`) and
  its group. When no such service runs (the work system is started by hand, from a development
  checkout or by another supervisor), init uses the draft's `work` block instead: the checkout,
  the account and the Bun the work system's own panel wrote into it;
- **what is already there**: an earlier declaration, the agent code and its digest, the pinned
  Bun, other instances sharing the same code, the state root, the API configuration files (their
  owner and mode, never their content) and what `provision check` would report.

Nothing it reads leaves the run: the vhost and pool files are reduced to the few facts it needs,
and no password, token or configuration value is kept.

## The site's virtual host {#the-sites-virtual-host}

init adds the [two include lines](publication_host_manual.md#9-map-the-apis-into-the-sites-virtual-host) only to a
virtual host whose `ServerName` (nginx: `server_name`) is exactly the draft's domain. A host
that matches only by `ServerAlias` or a wildcard is named, never edited. init never creates a
virtual host.

- **IPv4 and IPv6.** A block that listens on several addresses (`<VirtualHost *:443
  [::]:443>`, or nginx `listen 443 ssl;` plus `listen [::]:443 ssl;`) is one virtual host. Two
  separate blocks of the same site on the same port, one for IPv4 (or `*`) and one for IPv6,
  both with TLS or both without, are also one site: each block gets the include. Neither case is
  a decision. The report lists every address of every block, for example
  `/etc/apache2/sites-available/museum.org.conf:12 port 443 on *, [::] (TLS)`.
- **Two blocks in one file** are one change, shown as one diff. **Two blocks in two files** are
  one change per file, each with its own backup, configuration test and reload. If the second
  file fails its test, that file is restored and the run stops: the first file keeps the include
  it was tested with, and the next run proposes the rest.
- **Redirect-only blocks are left alone.** A block that sends every request to another address,
  such as the `:80` block certbot writes to move visitors to `https://`, never receives the
  include. init recognizes `Redirect`, `RedirectPermanent`, `RedirectTemp` and `RedirectMatch`
  with a pattern that matches everything, `RewriteRule` with such a pattern and the `[R]` flag
  (nginx: `return 301 https://…`, or `rewrite` with such a pattern to a full URL) — at the top
  of the block, or only inside `<IfModule>`. The `RewriteCond` lines must hold for every
  request the block serves: certbot's `%{SERVER_NAME}` lines naming the `ServerName` and every
  alias, an `%{HTTPS}` test that holds on this block's port, and the ACME
  `.well-known` exception all qualify. A block that redirects only some requests (only
  `www.`, for example) still serves the site, and stays a candidate. A form init does not
  know also keeps the block a candidate.
- **Only redirects claim the domain.** When every block with that `ServerName` only redirects,
  init stops before it changes anything: `declaration.vhost` says *only redirects claim it: the
  vhost they send to (the TLS one) is missing*. Create the TLS virtual host (certbot does), then
  run init again.
- **Two blocks really compete.** Two blocks of one port that both answer on IPv4 (or both on
  IPv6), or one with TLS and one without, are two servings of the name, and which one the web
  server uses is not init's to guess. `declaration.vhost` lists them (*port 443 has 2 different
  vhosts claiming ServerName museum.org*) and init stops: keep one, test, reload, run init
  again.
- **The site on several ports**, for example a plain `:80` that still serves pages and the TLS
  `:443`, is a decision that proposes the TLS one.

## The draft

The draft is the [declaration](publication_host_manual.md#2-declare-the-instance) with the fields init can discover
left out, plus fields of its own: `layout`, `apis` and the ones the work system's panel writes
(`work`, `databases`, `entity`). It must say what discovery cannot
know: the instance, the media (mode and root) and, for a website, the site's domain. This
draft installs a **v2-only** instance, the recommended shape for a new site:

```json
{
  "instance": "museum_org",
  "layout": "home",
  "site": { "domain": "museum.org" },
  "media": { "mode": "shared", "root": "/srv/dedalo/media" }
}
```

**Which APIs.** `apis` is `"v2_only"` or `"v1_and_v2"`. Without it, the draft's own `v1` block
decides, exactly as in a declaration: no `v1` block is a v2-only instance (the draft above),
and a `v1` block, even an empty `{}`, installs v1 too. For a v6-era website that still calls
the Publication API v1:

```json
{
  "instance": "museum_org",
  "layout": "home",
  "apis": "v1_and_v2",
  "site": { "domain": "museum.org" },
  "media": { "mode": "shared", "root": "/srv/dedalo/media" }
}
```

**Which databases.** `databases` names the MariaDB databases the public APIs read: `v2` the
list API v2 serves, `v1` the one database API v1 reads by default. The work system's panel
writes it from the databases it publishes to; you keep the ones this website serves.

```json
{
  "instance": "museum_org",
  "layout": "home",
  "apis": "v1_and_v2",
  "site": { "domain": "museum.org" },
  "media": { "mode": "shared", "root": "/srv/dedalo/media" },
  "databases": { "v2": ["web_museum", "web_shop"], "v1": "web_museum" }
}
```

Names only: an account, a password or any other key in the block is refused, naming it. See
[the database account of the public APIs](publication_host_one_machine.md#the-database-account-of-the-public-apis).

`"apis": "v2_only"` beside a v1 key (`v1`, `php_bin`, `site.fpm`, `site.api_paths.v1`,
`databases.v1`) is refused, naming the key. The report's `declaration.apis` item says which APIs the instance
serves. A v2-only run shows no PHP item at all (no PHP-FPM install, PHP CLI, v1 account, v1
database transport or v1 configuration), and does not require `proxy_fcgi`.

Write it as root, `0600` or `0644`, in a directory only root can write (`/root/`). init fills
every other field from the host or from its defaults, and lists each one with where its value
came from, before it writes anything: the web server and its unit, the PHP-FPM install
(`site.fpm`, v1 only) or, on a v2-only site, the host's family (`site.os_family`), the vhost, the group that may reach the agent (`engine_group`: a group of its own for the account that runs Dédalo, unless that account is already alone in its group), the
systemd profile, the paths of the layout, and the accounts it proposes —
`museum_org_agent`, `museum_org_v1` (v1 only) and `museum_org_v2`, with the v2 service
`dedalo-publication-api-v2-museum_org` on its own unix socket, `/run/dedalo_publication_v2/museum_org/live/v2.sock` (no TCP port). Give a field in the
draft to choose it yourself. (The manual install's example calls the v2 account `museum_org_api`:
any name the declaration gives works, as long as the steps use the same one.)

init writes the final declaration to `/etc/dedalo_publication_host/museum_org.json`. On a
re-run that file is the draft; a `--draft` that differs from it is shown as a diff to accept.
The declaration cannot hold the blocks that exist only in a draft (`work`, `databases`), so
init keeps them in its journal (root only): a re-run without `--draft` still pairs with the
work system and still knows the databases. A later `--draft` without a block forgets it.

## The report and its lists {#the-three-lists}

Before it changes anything, init prints the whole report:

1. **Already right**: nothing to do.
2. **Will change**: each change with its exact command, and a diff for every file (secrets
   removed from it). Then one question: `Apply these N changes? [y/N]`.
3. **Needs your decision**: each decision by its title, with why it matters and its numbered
   options, then the one line that answers it without a terminal: `to answer it without being
   asked: --decide <item-id>=<option>`. An item that touches every site on the host (an
   SELinux boolean, fapolicyd), or a file of yours (the vhost, a hand-written nginx map), is
   always a decision. A decision already answered, by `--decide` or by an answer kept from an
   earlier run, is not asked: it is not counted here. It is shown under *answered already — not
   asked*, with its diff and `your answer: <option> — <what it does>`.
4. **Needs your action** (only when there is one, on a terminal): what init cannot do, with the
   facts and the commands to do it by hand. These are not asked.

Below the report one line says what is left, in words: `init will do: …`, `you decide: …`
and `only you can do: …`, each naming up to five items by their titles. When nothing is
left it says `everything is already right: nothing is left to do`.
[How a decision is asked](publication_host_one_machine.md#how-a-decision-is-asked) shows a
question as the terminal prints it, and which questions ask for a typed `yes`.

When a blocking item needs your action, init stops before it changes anything: *these need
your action before anything is done: <titles> — do them (their commands are above, under "needs
your action"), then run init again:*, followed by `then re-run:` and the command. A run that ends with items left to do by hand lists them again under *needs your
action*, followed by `then re-run:` and the command to run init again: `sh
/var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org` (root's own copy) once init has kept it
from the version you are installing, or, before that, the same `install.sh` command with its `--source` or `--kit`: without a kept
copy init prints `sh install.sh museum_org --source <dir> (or --kit <file>), once`.
Choosing *I'll do it by hand* yourself (or `--decide <item>=manual`) keeps the older rule:
the other changes run, and only those that depend on that item wait.

Without a terminal no decision is taken for you, not even the single-option ones: an item that
can only be done by hand stays under *needs your decision*, with the hint `--decide
<item>=manual`, and `--yes` ends with exit 3 and the line *init cannot do this for you
(<titles>): do it by hand (the commands above), then: <command>*. Each item has its entry,
by id, in [troubleshooting](publication_host_troubleshooting.md#init-items).

## Exit codes and flags

| Exit code | Meaning |
| --- | --- |
| 0 | done: everything is right, the agent answers its health check, and it is paired or the pairing commands were printed. Optional items may remain under *still to do* |
| 1 | a dry run (or no terminal without `--yes`) found something to change; nothing it compared was changed (see `--dry-run` below for the one file it withdraws) |
| 2 | the command line is wrong |
| 3 | refused: a decision is still open, a blocking item needs your action, you declined, a check failed, a secret was needed without a terminal, or another run holds the instance |
| 4 | a change failed: what was rolled back, and how, is printed. A web server change its configuration test refused is put back, and the test's own error lines are printed under it; when the test fails with the previous file too, init says the configuration was already broken elsewhere. What the run had already changed stays (a re-run keeps it and goes on); the commands that would take it back (the accounts, groups and databases it created, newest first, the Apache modules it enabled, and the owners and booleans it changed, also those of the step that failed) are printed apart, under *to undo what this run changed*, and are only for abandoning the install, never steps to finish it. When the run got as far as installing the agent and its declaration, the list starts with [`uninstall`](publication_host_operations.md#uninstall), which takes away the services, the files `provision apply` wrote, the lines in the virtual host and the accounts: run it first, because an account that still runs a process cannot be removed |
| 5 | `provision check` only: init or `provision apply` is changing the instance; nothing was checked |
| 130 | you pressed Ctrl-C at a question. init stops there: no later question is asked or answered for you, nothing is changed after that point, and the journal records where it stopped. Run the same command again to go on (Ctrl-D only leaves the one question unanswered). At the one question asked after the install converged, whether to remove the kit, the install stays done and the kit stays in place. On a host with fapolicyd, init still removes the rule file of the install's own Bun on the way out |

| `provision init` flag | Meaning |
| --- | --- |
| `--draft <file>` | the draft (`install.sh` passes its root-only copy) |
| `--source <dir>` | the staged source (`install.sh` passes it) |
| `--source-digest-confirmed <sha256>` | the digest you confirmed (`install.sh` passes it) |
| `--bun-archive <zip>` | the verified Bun archive (`install.sh` passes it) |
| `--bun-sums <file>` | Bun's `SHASUMS256.txt`, a cross-check (`install.sh` passes it) |
| `--kit-file <file>` | the kit you gave `install.sh --kit` (`install.sh` passes it): once the install converged, init offers to remove it |
| `--kit-digest-confirmed <sha256>` | the kit's sha256 `install.sh` verified (`install.sh` passes it): only a file that still has it is removed |
| `--yes` | apply every *will change* item without asking. It never answers a decision, never edits a file of yours, never sets an SELinux boolean and never types a secret |
| `--decide <item-id>=<option>` | answer one decision, for example `--decide declaration.layout=system`. Repeat it for each. Through `install.sh`, an option the decision does not offer is refused by init, so only after the source and Bun are staged and, where fapolicyd runs, its rule file is read (no restart): the run then ends with exit 2, says which options there are and the command to run again, removes the stage and leaves fapolicyd's rules as they were |
| `--resume` | continue a run that stopped halfway (the journal shows it); without it such a run is refused |
| `--dry-run` | look and compare only: no journal, and nothing it compares is changed. One thing it does on its way out, on a host with fapolicyd: when the guided install's own rule file (`/etc/fapolicyd/rules.d/40-dedalo-pubhost-init-<instance>.rules`) is there, it takes the instance lock for that alone (creating `/var/lib/dedalo_publication_host_init/<instance>/init.lock` and its directories on a first run), removes the file and reloads fapolicyd's rules. Through `install.sh` that file was written for this same run, so the host ends as it was before `install.sh`, but for the lock file. When another run holds the instance the file is left to it. On a terminal the report is the one the real run would print, *needs your action* included |
| `--questions` | list every question this host would be asked, in order, each with why it is asked and what each answer does; write nothing. It takes neither `--yes` nor `--resume` |
| `--pair-name <name>` | the work system's name for this host (default: the instance) |
| `--no-pair` | print the pairing commands instead of pairing |
| `--abort` | forget the answers a run that did not finish kept ([below](#a-run-that-did-not-finish-keeps-your-answers)): the next run asks every question again. It changes nothing else, needs no `--source`, `--kit` or `--draft`, and takes none of `--yes`, `--resume`, `--decide`, `--dry-run`, `--questions` |

Pass them after `--`: `sh …/install.sh museum_org -- --dry-run`. `--declaration` is refused:
init writes the declaration, you give it the draft.

`--questions` shows the whole conversation before you start it:

```text
provision init: the 5 questions this host would be asked, in order (nothing was changed, nothing was typed):
  1. the group that may reach the publication agent (dedalo_pubagent)  (a numbered choice)
       Why: …
       1) … (recommended)
            …
       to answer it without being asked: --decide account.engine_group=<act | manual>
       what this means and how to fix it: https://dedalo.dev/docs/v7/install/publication_host_troubleshooting/#init-account-engine-group
  …
provision init: 5 in all: numbered choices 2 (of them confirmed by typing yes: 1), typed values 1, secrets 1, yes-or-no 1
```

The list is made by running init's own questions with nobody answering: a choice takes what
Enter takes, a secret is not asked for. Another answer than Enter's can bring another question
(*TCP* for v1 brings back the question of where v2 reaches MariaDB). What init finds on the
host is said, never asked: the local MariaDB socket file is one such fact. A question about a
change to one of your files shows that change with it, before its answers, as the run does.

Through `install.sh`, `--questions` changes nothing on the server: the source and the Bun it
stages for the listing go in a directory of their own and are removed when the listing ends
(an earlier run's stage is left as it was), and so is the directory of the instance when the
listing made it. Where fapolicyd runs and has to be told about that Bun, the listing writes a
rule file for it and, when it ends, puts that file back as it was. Both times fapolicyd is told
to read its rules with `fagenrules --load`, without a restart: the same fapolicyd process keeps
running. The listing checks that fapolicyd really read them: the staged Bun may run once the
file is written, and may not once it is put back (that check leaves one denial in the audit
log). fapolicyd is restarted only where this does not work (`fagenrules` missing or failing, or
the check still failing a few seconds later), and then for the putting back too. Each step says
which way it went.
It still asks you to confirm the source's digest (or the kit's sha256) first, as every run does:
the listing runs that code as root. The question says so, and that the listing changes nothing.

Something only you can do (a missing package such as `polkitd`, a missing virtual host) stops
the run **before its first question**: init checks those first, so no answer is asked for and
then asked again by the next run. `--questions` names such a stop first, with its command, and
then lists what the run asks once you have done it:

```text
provision init: before its first question the run stops until you have done this by hand (init cannot do it):
  - polkit
      $ apt install polkitd
provision init: once that is done, the run asks what is listed below (what you do by hand may add or remove a question: list them again then)
```

A question only an answer from elsewhere brings is listed after the others, under *asked only
if*, and not counted: on one machine, when the work system already holds the pairing name for
another agent, init asks whether to pair again under that name (confirmed by typing `yes`).

## Where a stop is explained {#where-a-stop-is-explained}

Under every decision, under every item that needs your action and as the last line of every
refusal, init prints the address of its entry on the
[troubleshooting](publication_host_troubleshooting.md) page:

```text
      to answer it without being asked: --decide web.vhost.5e816c0f=<act | manual>
      what this means and how to fix it: https://dedalo.dev/docs/v7/install/publication_host_troubleshooting/#init-web-vhost
…
provision init: instance 'museum_org' is locked by provision init (pid 4242); wait or check that process
provision init: what this means and how to fix it: https://dedalo.dev/docs/v7/install/publication_host_troubleshooting/#init-refused-locked
```

## The last screen {#the-last-screen}

A run that converged ends by proving the result from outside. init fetches every public
address of the site's APIs **through the web server of this host**, as a visitor's browser
would: the site's own name, answered by this machine (the address the virtual host listens on,
`127.0.0.1` for a wildcard one), port and TLS as the virtual host has them. Nothing leaves the
machine, a redirect is reported (its target without the query, where a sign-in page puts its
token) and never followed, and each request has a few seconds of its own: one address that does
not answer in time says nothing about the next. Only a web server that refuses the connection
ends the fetching at the first address. Each part of the screen (the addresses, each account,
the pairing and the next step) is printed on its own: when one cannot be built, one line says
why and the others follow.

```text
provision init: instance 'museum_org' converged
The public addresses of museum.org, fetched through the web server of this host as a visitor's browser would (the site's name answered by 127.0.0.1, port 443; nothing left this machine):
  [ok]      https://museum.org/dedalo/publication/server_api/v2/health  (API v2, its health answer: HTTP 200)
  [ok]      https://museum.org/dedalo/publication/server_api/v2/docs  (API v2, the documentation page: HTTP 200)
  [ok]      https://museum.org/dedalo/publication/server_api/v2/openapi.yaml  (API v2, the OpenAPI description: HTTP 200)
  [ok]      https://museum.org/dedalo/publication/server_api/v2/docs/swagger  (API v2, the Swagger UI page: HTTP 200)
  [NOT OK]  https://museum.org/dedalo/publication/server_api/v2/docs/swagger/swagger-ui-bundle.js  (Swagger UI, its script: HTTP 404)
            what is wrong: the page answers but this file it loads does not, so the page opens blank
            what to do: the API v2 release on this server lacks its documentation files: push API v2 again from the work system (Maintenance, Publication hosts, Push API releases)
  …
  1 of 10 fetched addresses do not answer as they should: each says above what to do.
the MariaDB account web_ro can only read (SELECT): as it should be
Pairing: this host is paired with the work system as 'museum_org'.
Next step: fix what is marked NOT OK above (each line says what to do), then run init again to see it fetched: sh /var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org
```

The last line is the next true step, read from the host at that moment. While no API release
was pushed it names the panel's **First use**. When one API has a release and another has
not, it names **Push API releases** and the API that is missing. When every API is installed
and every address answers, it says `Next step: none on this host`: First use is done. It
never says so while the screen still asks something of you above: rights the database account
should not have, a database that is not there, an account that could not be checked, a
certificate that browsers do not trust, or a restart of Dédalo. It then names those first.

What is fetched: API v2's health answer, its documentation page, the OpenAPI description, the
Swagger UI and Scalar pages **and every style sheet and script those two pages load**, and,
when the host serves it, API v1's documentation page and one of its data calls,
`…/server_api/v1/json/tables_info`. That call is fetched without the access code (an address
never carries a secret): it answers the JSON `"Error. Empty user code"`, which proves the web
server routes v1's calls; a `404` there means the v1 routing rules of the include are missing.
They are the addresses the panel's
documentation buttons open. An answer is right when its status is 200 **and** its content is
of the right kind: a website that answers every unknown address with its own page gives 200
for a script too, and the page then opens blank.

**A first install.** The work system has pushed no API release yet, so there is nothing to
fetch. init says exactly that, lists the addresses and names what pushes them:

```text
  API v2 is not installed on this host yet: the work system has pushed no release of it. That is how a first install ends, and nothing is wrong.
  First use, in the work system's panel, pushes it. These addresses answer after that (run init again then to see them fetched):
      https://museum.org/dedalo/publication/server_api/v2/health  (API v2, its health answer)
      …
```

Run init again after **First use** (the same command: nothing is changed, the screen is
printed again) to see every address fetched. The panel's host row lists the same addresses,
under **Public API addresses**, with the same origin: init passes the one it judged from the
virtual host (`https://museum.org:8443` for a block on port 8443, `http://museum.org` for one
without TLS) to the pairing as `--public-url`, and every pairing command it prints carries it
too. A host that is already paired keeps the public URL it has; change it in the panel.

**The certificate.** When the web server presents a certificate that is not trusted for the
site, init says so once, then fetches the addresses without that check so their answers still
stand.

**The read-only account.** After it wrote the API configuration, init connects to MariaDB
**as the account in it** (the one init created, or the one you typed) and asks what that
account may do (`SHOW GRANTS`). Only `SELECT`,
and only on the databases the APIs read: one line says so. Anything more is a `WARNING` that
names each privilege and prints the exact `REVOKE` statement; the install is not undone. Reading
too much is a warning too: `SELECT` on every database (`*.*`), on a database the APIs do not
read, or on a name pattern (an unescaped `_` or `%` in the `GRANT` matches other databases:
write `web\_museum`, not `web_museum`). When that wide grant is also the one the APIs read
through, the screen prints the narrow `GRANT` first and the `REVOKE` after it: run them in that
order and the APIs never lose their read. `ALL PRIVILEGES` on a database the APIs read holds
`SELECT` too, and MariaDB keeps both in one entry, so its `REVOKE ALL PRIVILEGES` is printed
with the `GRANT SELECT` after it **on the same line**: run the whole line, or the APIs stop
reading. Init then asks, still as that account, which
databases it sees (`SHOW DATABASES`). A named database that is not there is said as that, with
its `CREATE DATABASE` statement, and never as a grant to take away; a database the account has
no `SELECT` on gets the `GRANT` too. When the account does not exist yet, MariaDB
does not answer, or the server has no `mariadb` client, a note says the check did not run and
how to look by hand: the account may be created later. The password reaches the `mariadb`
client in a file only root can read, removed before init goes on, also when the run is stopped
(Ctrl-C, `systemctl stop`, `kill`): never on a command line, never in the journal. A run that
could not remove it (killed with `kill -9`, a power cut) leaves it under
`/run/dedalo_mariadb_grants.*`; the next run removes it first and says so. The check runs on every run: a later run that writes
no API configuration reads the account and its password from the APIs' configuration files on
this server (as root) and checks it the same way. A configuration file init cannot read is named
on the screen, never left out.

The screen only reads. It never changes the exit code: the install converged, and the screen
says what to do next.

Without a terminal, init behaves as `--dry-run` unless `--yes` is given; with `--yes` the
changes run, and every decision and secret it could not ask for stays open, so the run ends
with exit 3 naming them. Answer them with `--decide`, or run init on a terminal.

## nginx: one media map for the host

On nginx the media rules need an `http{}` map. nginx accepts two maps of the same variable
without a word and uses only the one it loads last, so the publication instances of a host share
ONE map, which the work system fills. When
`conf.d` is included inside `http{}` (Debian and RHEL both do), init declares
`"nginx_map": "conf_d"`: `apply` writes the host-wide include
`/etc/nginx/conf.d/dedalo_media_map.conf` and the root service `dedalo-pubhost-map`, and from then
on the work system's **Apply media rules** pushes the map into it, for every instance on the host.
On such a host the map must not be placed by hand. A map you placed earlier is found and offered
as a decision (`web.nginx_manual_map.<id>`): init moves it into the host map in one configuration
test and reload, with a backup, so the media rules never lose their variables. It does so only on a
host that has no host map yet. When another instance's rules already fill it, init asks you to
remove the hand map yourself: moving it in would replace their rules with the hand map alone. When another file
includes that map's file by name, the file stays and only its map blocks are removed: nginx
refuses its whole configuration when a file named that way is missing.

The media map of a Dédalo work system installed on the same server is not a map placed by hand:
the work system's installer wrote it, includes it by name and rewrites it whenever its rules are
refreshed. init never moves or edits it. It names it on the line *the host-wide nginx media map*
and says how it stands beside the host map: the only map loaded (before the first rules push), the
same map (the usual case: the work system that pushes the rules is the one on this server), or a
different one, with the file nginx loads last, which is the one in effect. When `conf.d` is
not inside `http{}`, init prints the one `include` line to add to `nginx.conf` (it never edits that
file) and writes `"nginx_map": "none"`. After adding the line, set `"nginx_map": "conf_d"` under
`web` in `/etc/dedalo_publication_host/museum_org.json` and re-run: a re-run keeps what the
declaration says. Apache needs no map.

The root service renders the map from every instance's part, tests it with `nginx -t` and
reloads nginx. If nginx stops on that reload although the test passed (on SELinux, a denial
the test cannot see), the service puts back the map nginx had loaded, tests it again and
restarts nginx; the panel then reports the push as failed and keeps showing the map that is
really loaded. The panel's **Host media map** check is red until this instance's map is the
one nginx serves.

## What init keeps, and what a hand-run `provision` sees

- `/var/lib/dedalo_publication_host_init/museum_org/` (root, `0700`): the journal of every
  change (`journal.jsonl`, no secret in it), the backups of every file of yours it edited
  (`backup/`), root copies of `install.sh` and of the source's templates (`kept/`: the
  `install.sh` there is the one every re-run runs). The Bun and the agent code a re-run uses are
  the declaration's `bun_bin` and `agent_dir`, read again on every run, so a new `bun_bin` there is
  the Bun the next run starts. The staged copy is removed after a successful run.
  While a run has not converged, `answers_pending.json` holds the answers you gave it
  ([above](#a-run-that-did-not-finish-keeps-your-answers)): never a secret.
- **A run that stopped halfway** (a power cut, `kill`) is continued with `--resume`. init
  re-reads the host whatever the journal says, so a repeated run never repeats a change that
  is already made.
- **Locks.** init holds the instance for the whole run. A `provision apply` started by hand
  meanwhile waits 5 seconds, then is refused naming the holder; a `provision check` waits 5
  seconds, then ends with exit 5 (nothing checked: a monitor should read it as *unknown*, not
  as drift). Several `check`s run together. Every configuration test and reload of the web
  server or PHP-FPM, by init, by `provision apply` or by any instance's agent, takes one
  host-wide lock, so two instances never reload the same server at once.

## What init never does

- install packages, start `setenforce`, install any SELinux policy module other than the
  publication host's own one (`dedalo_publication_host`:
  [below](publication_host_rhel.md)), or change `nginx.conf` or `/etc/httpd/conf.modules.d/`
  (it prints the line to add);
- edit an existing PHP-FPM pool (the v1 API gets [its own](publication_host_manual.md#9-map-the-apis-into-the-sites-virtual-host)),
  change a user's home (`usermod -d`), move a log destination, or create a vhost or a TLS
  certificate (the vhost must exist; init adds two lines to it, after you confirm the diff);
- modify an existing account (it creates the missing ones after you confirm, never changes one
  that exists), or join anybody to a group;
- run on Ubuntu 22.04 (its polkit 0.105 ignores the agent's rules file), on RHEL, Rocky or Alma 8
  ([below](publication_host_rhel.md)), on CentOS Stream or Oracle Linux (not supported: follow the
  manual install), or with SELinux enforcing on Debian or Ubuntu;
- pair two machines (it prints the commands, see [Pairing](publication_host_two_machines.md#pairing-with-the-sealed-package)).

## The Bun hash table {#the-bun-hash-table}

`.bun-sha256`, at the root of the work system's checkout, names the pinned Bun version, the
fingerprint of Bun's release key, and one sha256 per archive:

```text
# bun-v<pin>
# signed-by: <the release key's fingerprint>
<sha256>  bun-linux-aarch64.zip
<sha256>  bun-linux-x64-baseline.zip
<sha256>  bun-linux-x64.zip
```

Whoever bumps the pin generates it with `scripts/ci/bun_pin_hashes.ts`, which takes the hashes
only from Bun's **signed** `SHASUMS256.txt.asc`, after verifying the signature against the
release key's pinned fingerprint. The signed file is committed beside it, and CI verifies the
signature again on every run. A mirror or a man in the middle therefore cannot substitute an
archive. What remains trusted: the signed list does not name its Bun version, so the version is
bound by the download address and by `bun --version`, which init checks after the hash.
