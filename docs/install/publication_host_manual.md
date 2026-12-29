# Manual install reference

> See also: [How it fits together](publication_host_concepts.md) · [Guided install reference](publication_host_init.md) · [RHEL, Rocky and Alma](publication_host_rhel.md) · [Troubleshooting](publication_host_troubleshooting.md)

Every step of a publication host's install, by hand: steps 0 to 10, for an operator who
does not use `provision init`, or who must do one of its steps by hand. init does the same
steps after you confirm them, and names the step here when one of its items needs your
hands.

## Before you start

**Or use the panel.** As the Dédalo root user, **Maintenance › Publication › Publication hosts › New
publication host** makes the draft, builds the kit and, on two machines, pairs the host from
its sealed package: see [New publication host](publication_host_operations.md#new-publication-host). The command-line paths
below stay, every step of them.

This is the manual install: every step by hand. The [guided install](publication_host_init.md) does the
same steps for you after you confirm them; when one of its items needs your hands, it names
the step here.

!!! note "Before you start"
    - A Debian 12 or 13, or Ubuntu 24.04 or 26.04, publication host with `apache2` (or `nginx`),
      `sudo`, `curl` and `unzip` — and, for v1 only, `php8.3-fpm` **and** `php8.3-cli` of the
      same version. On
      RHEL, Rocky or Alma 9 and 10 the packages and the SELinux steps are in
      [RHEL, Rocky and Alma](publication_host_rhel.md).
    - `polkitd` (the `polkitd` package), version 0.106 or newer: the agent's right to reload
      the web server and restart the v2 service is a JavaScript rules file in
      `/etc/polkit-1/rules.d/`. Ubuntu 22.04 ships 0.105, which does not read such files, and
      minimal images may have no polkit at all. Without it, provisioning succeeds and the
      panel's actions fail later (see [In the panel](publication_host_troubleshooting.md#in-the-panel)). `pkaction --version`
      prints the version.
    - A filesystem for the state root that supports the append-only attribute (ext4, xfs):
      `apply` runs `chattr +a` (the `e2fsprogs` package) on the agent's audit log.
    - `logrotate`: `apply` writes, in the home layout, the rotation of the site's web log
      directory and, for v1 only, of the v1 pool's error log to `/etc/logrotate.d/`.
    - A read-only MariaDB user for each site's Publication APIs.
    - For step 10, nothing more. A work system installed through the code updater pushes
      its verified release; a work system cloned from git pushes an *unreleased build* of its
      own files, and the panel says which before you start (see
      [Keeping the Publication APIs in step](publication_host_operations.md#keeping-the-publication-apis-in-step-with-the-work-system)).

| Step | Machine | As | What it changes |
| --- | --- | --- | --- |
| 0. Prepare the site's home directory | publication host | `root` | `/home/museum.org`, the site user, the log directories |
| 1. Prepare the code and the site's Bun | work host, then publication host | `dedalo`, then `root` | `publication/host_agent/node_modules/`; `/home/museum.org/host_agent/`, `/home/museum.org/.bun/` |
| 2. Declare the instance | publication host | `root` | `/etc/dedalo_publication_host/museum_org.json` |
| 3. Create the accounts | publication host | `root` | `museum_org_agent`, `museum_org_v1` (v1 only), `museum_org_api`, the `dedalo_pubhost` group |
| 4. Provision | publication host | `root` | the state root, the units, the polkit rule, the token, the certificates, the v1 pool (v1 only) and the site's web include |
| 5. Create the API configuration files | publication host | `root` | `v2.env`, `server_config_api.php` (v1 only) |
| 6. Carry the engine bundle (two machines only) | publication host, then work host | `root` | a private copy of the bundle on the work host |
| 7. Check the agent answers | work host (and publication host for the fingerprint) | `dedalo` (`root`) | nothing |
| 8. Pair it with the work system | work host | `dedalo` | the work system's registry and private directory |
| 9. Map the APIs into the site's virtual host | publication host | `root` | two lines in the site's virtual host |
| 10. First use | the work system's Maintenance panel | the Dédalo root user | media rules, API releases, the public check |

**A work system installed by the installer.** The commands name the
[single-instance layout](manual_install.md#the-single-unit-set). On a work system installed by the
installer ([production layout](production.md#overview)), replace, everywhere on this page,
`/opt/dedalo/master_dedalo` with that instance's release tree `/home/ded_<i>/dedalo`, the
user `dedalo` with `ded_<i>`, `/opt/dedalo/private` with `/home/ded_<i>/private`, and
`/opt/dedalo/.bun/bin/bun` with `/opt/dedalo/bun/<pin>/bun`.

Steps 0 to 7 follow below; step 8 is [Pair it with the work system](#pair-it-with-the-work-system),
and steps 9 and 10 are under [Finish the install](#finish-the-install). On one machine, the
work host and the publication host are the same server. If a step refuses, its group in
[Troubleshooting](publication_host_troubleshooting.md) names the cause.

### 0. Prepare the site's home directory {#lay-out-each-site-in-its-home-directory}

**On:** the publication host · **As:** `root`

**Changes:** the owner of `/home/museum.org`, the site user's home, `httpdocs/`, where the
virtual host writes its logs.

Everything that belongs to one site lives in its home directory, and two sites never share
one. The state root (`/home/museum.org/dedalo`, created in step 4) and every directory above
it must belong to root, so the site user's home moves one level down, to `httpdocs/`.

```bash
# publication host, as root
chown root:root /home/museum.org
chmod 0755 /home/museum.org
```

Ubuntu creates home directories `0750`. The agent runs as `museum_org_agent` and must
traverse this one to reach its code and its Bun: `0751` is the minimum, `0755` also lets the
SFTP chroot and the PHP-FPM pool work as usual. The v2 and v1 accounts must traverse it too,
to reach the state root. If it stays `0750`, step 4's `check` refuses the plan with one line
per account, for example:

```text
'/home/museum.org' cannot be traversed by museum_org_agent (the agent) — chmod o+x /home/museum.org
```

The `chmod` it prints is the narrowest fix; the `chmod 0755` above covers it. It also widens
the home: a home that was `0700` or `0750` becomes listable by every local account, and every
file in it that is itself world-readable becomes readable by them (the [guided
install](publication_host_concepts.md#the-sites-home-or-the-system-directories) says the same, naming the files).

If the site user already exists, give it its document root as its home. `usermod` refuses
to change the home of a user that has running processes (*user museum_site is currently used
by process N*), and the site's pool workers and SFTP sessions run as that user. Stop them
first; the pool starts again with the reload after the pool file below:

```bash
# publication host, as root
systemctl stop php8.3-fpm        # or only the site's pool, if it runs in its own service
pkill -u museum_site             # ends the user's SFTP sessions
usermod -d /home/museum.org/httpdocs museum_site
systemctl start php8.3-fpm
```

If it does not exist yet, create it in the web server's group, with that home and nothing
else:

```bash
# publication host, as root
useradd --system --no-create-home --shell /usr/sbin/nologin -g www-data -d /home/museum.org/httpdocs museum_site
```

Never pass `-m` to `useradd` or `usermod` for the site user: it would create or move the
home and give it to the user. Create `httpdocs/` if the site does not have one yet:

```bash
# publication host, as root
install -d -o museum_site -g www-data -m 0750 /home/museum.org/httpdocs
```

The site user still owns `httpdocs/` and can change the website as before. It can read
`dedalo/`, `.bun/` and `host_agent/` but not change them. `host_agent/` and `.bun/` are only
the **sources**: `provision apply` copies the agent's code and Bun into a directory of root's
outside the home, `/var/lib/dedalo_publication_host/_host/runtime/museum_org/`, and the agent
and API v2 run that copy. If a hosting panel or script later gives `/home/museum.org` back to
the site user, what runs is not affected, but the next `provision apply`, `check` or re-run of
`install.sh` refuses and names the directory: give it back to root.

**Logs.** The web server's logs stay **outside the home**, in the distribution's log directory,
one directory per site. Root opens them, and a log under `/home` breaks the server on a host
whose web server unit is sandboxed: Ubuntu 26.04's `apache2.service` runs with
`ProtectHome=read-only`, so an `ErrorLog` under `/home/museum.org` passes `apache2ctl -t` and the
unit then fails to start. Without that sandbox the server still runs, but root opens the files in a
directory the site account controls (it could replace a log with a link to a system file), so
`provision init` recommends the move and lets you leave the logs where they are; with the sandbox it stops until the
logs are moved. Point the virtual host at the site's directory (step 9 shows it):

| Web server | The site's log directory |
| --- | --- |
| Apache, Debian and Ubuntu | `/var/log/apache2/museum.org/` |
| Apache (`httpd`), RHEL, Rocky and Alma | `/var/log/httpd/museum.org/` |
| nginx, every family | `/var/log/nginx/museum.org/` |

`provision apply` (step 4) creates it, `root:root 0755`, and writes
`/etc/logrotate.d/dedalo_museum_org_web`, which rotates its `*.log` files daily, unless the
declaration says `"web_logs": "elsewhere"` in its `site` block (the virtual host's logs are
already rotated by another rotation: nothing is created). The
distribution's own `logrotate` files only reach the files directly in `/var/log/apache2/` (or
`httpd/`, `nginx/`), never a directory below. Only names ending in `.log`, directly in the
site's directory, are rotated: Apache's own `error_log` and `access_log` names are not, so
`provision init` suggests `error.log` and `access.log` instead. On SELinux the directory is `httpd_log_t` by the
policy's own rules. The v2 API and the agent log to the systemd journal (`journalctl -u <unit>`);
the agent's audit trail is in `dedalo/audit/`; the v1 API's PHP errors go to
`/var/lib/dedalo_publication_host/museum_org/v1/log/error.log`, rotated daily by
`/etc/logrotate.d/dedalo_museum_org_v1` (14 kept). That rotation runs as `museum_org_v1`
(`su museum_org_v1 root`): the directory is that account's, and root never renames files in a
directory another account can change. PHP opens its error log again for each message, so no
reload follows.

The website's own PHP pool keeps its error log where you had it. If that is in the home, give it a
directory the pool owns, never one the web server writes: a user who can replace a file root opens
with a link could make root write into any file on the system.

```bash
# publication host, as root (only if the website's PHP error log stays in the home)
install -d -o root -g root -m 0711 /home/museum.org/logs
install -d -o museum_site -m 0700 /home/museum.org/logs/php
```

`logs/` is `0711`: the pool writes its error log as `museum_site`, so that user must be able to
pass through `logs/` to reach `logs/php/`, but it cannot list `logs/` or change anything in it.
With `0750`, PHP cannot open the pool's error log and the site's PHP errors go to the main
PHP-FPM log instead.

If the site user must read the web server's logs, give that one user read access
(`setfacl -m u:museum_site:rX /var/log/apache2/museum.org` and
`setfacl -d -m u:museum_site:r /var/log/apache2/museum.org`), never the shared `www-data` group,
which every site's pool runs in.

**The website's pool is not touched.** The v1 API does not run in it: it runs in a PHP-FPM pool
of its own, `dedalo_museum_org_v1`, as its own user, which `apply` writes in step 4. Keep the
website's pool exactly as it is.

#### SFTP chroot

If the site user uploads the website over SFTP, `/home/museum.org` is its chroot. `sshd`
already requires a chroot to be owned by root, so the same layout serves both:

```
# /etc/ssh/sshd_config
Match User museum_site
    ChrootDirectory /home/museum.org
    AuthorizedKeysFile /etc/ssh/authorized_keys/%u
    ForceCommand internal-sftp -d /httpdocs
    AllowTcpForwarding no
    X11Forwarding no
```

The user lands in `httpdocs/` and sees `dedalo/` read-only. It cannot read the v1
configuration: that belongs to `museum_org_v1`.

**SFTP keys.** `sshd` looks for the user's keys in its home, and the home is now `httpdocs/`,
the public document root. The keys in `/home/museum.org/.ssh/` are no longer used, and a
`.ssh/` inside `httpdocs/` would be served by the website. The `AuthorizedKeysFile` line above
keeps them outside both. Move the existing keys there, then reload `sshd`:

```bash
# publication host, as root
install -d -o root -g root -m 0755 /etc/ssh/authorized_keys
install -o root -g root -m 0644 /home/museum.org/.ssh/authorized_keys /etc/ssh/authorized_keys/museum_site
sshd -t && systemctl reload ssh
```

**Success:** `stat -c '%U:%G %a %n' /home/museum.org /home/museum.org/httpdocs`
prints `root:root 755 /home/museum.org`, `museum_site:www-data 750 /home/museum.org/httpdocs`
(`755` on an existing site is fine too: the website is public anyway).

### 1. Prepare the code and the site's Bun {#1-prepare-the-code}

**On:** the work host, then the publication host · **As:** `dedalo`, then `root`

**Changes:** `publication/host_agent/node_modules/` in the work system's checkout;
`/home/museum.org/host_agent/` and `/home/museum.org/.bun/` on the publication host.

The publication host never downloads the agent's packages. They are installed once, in the
work system's checkout.

**On the work host, as `dedalo`.** The command deletes `publication/host_agent/node_modules/`
first: a production install over a development one (`bun run hostagent:install:dev`, the
agent's test suite) does **not** remove the development packages, and `check` refuses them. It
keeps Bun's download cache in a temporary directory outside the tree, because `dedalo` has no
home of its own: otherwise Bun writes it to `node_modules/.cache/`, whose absolute symbolic
links `install.sh` refuses.

```bash
# work host, as root (the command runs as dedalo)
sudo -u dedalo sh -c 'cd /opt/dedalo/master_dedalo/publication/host_agent && rm -rf node_modules && c=$(mktemp -d /opt/dedalo/.bun-install-cache.XXXXXX 2>/dev/null || mktemp -d) || exit 1; BUN_INSTALL_CACHE_DIR="$c" /opt/dedalo/.bun/bin/bun install --frozen-lockfile --production --linker hoisted --ignore-scripts; s=$?; rm -rf "$c"; exit $s'
```

On a work system installed by the installer ([production layout](production.md#overview)), use that
instance's user, `/home/ded_<i>/dedalo` and `/opt/dedalo/bun/<pin>/bun`.

This is `bun install --frozen-lockfile --production` in `publication/host_agent/`, the
same locked install as the [work system's own](manual_install.md#manual-host_runtime):

- it installs exactly the versions in the committed `publication/host_agent/bun.lock` and
  never rewrites it. If `package.json` and the lock disagree, it stops with *lockfile had
  changes, but lockfile is frozen*: fix the checkout, never install without the lock;
- it installs the runtime dependencies only. The development tools (TypeScript and the
  type definitions) never reach the publication host.

**On the publication host, as `root`.** Copy the `publication/host_agent/` directory,
including `node_modules/` and leaving out `.test-tmp/`, into the site's home directory. On one
machine:

```bash
# publication host, as root
rsync -a --delete --exclude .test-tmp /opt/dedalo/master_dedalo/publication/host_agent/ /home/museum.org/host_agent/
chown -R root:root /home/museum.org/host_agent
chmod -R u=rwX,go=rX /home/museum.org/host_agent
```

On two machines, carry the tree over a channel you trust (for example the same `rsync`
over SSH from the work host, to the same destination path), then run the `chown` and
`chmod` above on the publication host. `chown` gives the copy to root; `chmod` removes
every group and other write bit **and** adds the read the agent needs: the service runs as
`museum_org_agent` and only reads this tree.

Not even `museum_org_agent` owns it. The agent holds the polkit grant and the
token, and root runs `provision` from this copy, so code the agent could rewrite would run as
root at the next `apply`. Step 4's `check` therefore requires:

- the directory, its entry point (`src/index.ts`) and **every parent directory** above them
  owned by root and not writable by group or others;
- the real path in the declaration, **not a symbolic link**: a link can be repointed after
  the check;
- no `.test-tmp/` (*a test scratch tree*, left where the agent's suite ran) and no
  development dependency in `node_modules/`.

`check` also walks the whole tree, without following symbolic links, and refuses it when any
entry belongs to another account than root or is writable by group or others: `apply` copies
the agent's code from it. The agent never reads this directory: it runs root's own copy,
which `apply` makes under `/var/lib/dedalo_publication_host/_host/runtime/museum_org/` (owned
by root, directories `0755`, files `0644`) from `package.json`, `src/` and the production
packages in `node_modules/`, and refreshes whenever the code changes, restarting the agent.
A tree only root can read is therefore fine. The walk stops at 20000 entries, and a directory
it cannot list stops it too. Either way `check` refuses rather than skip the rest:
*agent_dir … could not be walked whole (…) — root copies the code it runs from this tree, so
every entry must be judged*. `agent_dir` must hold the agent's code only.

#### The site's Bun {#one-bun-per-site}

Each instance runs its own copy of Bun, at exactly the version the work system pins (the
`.bun-version` file at the root of its checkout). On the work system the installer keeps one
root-owned copy per pin, shared by the instances on it (see
[Several instances on one host](multi_instance.md#what-the-instances-share)). This
one binary runs three services: the agent (as `museum_org_agent`), and the v2 API and its
scratch copy (as `museum_org_api`). No `bun install` ever runs on this host.

Install it as root, into the site's home directory. Download the release archive and Bun's
checksum list, check the archive against the list, and only then install it. Never pipe a
download into a root shell: nothing would check what runs.

```bash
# publication host, as root (needs curl and unzip)
# One machine: read the pin from the work system's checkout. Two machines: run
# `cat /opt/dedalo/master_dedalo/.bun-version` on the work host and set V to what it prints.
V=$(cat /opt/dedalo/master_dedalo/.bun-version)
A=bun-linux-x64     # see the list below for other CPUs
D=$(mktemp -d) && cd "$D"
curl -fsSLO "https://github.com/oven-sh/bun/releases/download/bun-v$V/$A.zip"
curl -fsSLO "https://github.com/oven-sh/bun/releases/download/bun-v$V/SHASUMS256.txt"
sha256sum -c --ignore-missing SHASUMS256.txt     # must print "<A>.zip: OK"
unzip -q "$A.zip"
install -d -o root -g root -m 0755 /home/museum.org/.bun /home/museum.org/.bun/bin
install -o root -g root -m 0755 "$A/bun" /home/museum.org/.bun/bin/bun
cd / && rm -rf "$D"
stat -c '%U:%G %a %n' /home/museum.org/.bun /home/museum.org/.bun/bin /home/museum.org/.bun/bin/bun
/home/museum.org/.bun/bin/bun --version
```

Pick `A` for the CPU:

- `bun-linux-x64`: an x86-64 CPU with AVX2;
- `bun-linux-x64-baseline`: an x86-64 CPU without AVX2, as on older hardware and some virtual
  machines (`grep -c avx2 /proc/cpuinfo` prints `0`). The other build stops at once with
  *Illegal instruction*;
- `bun-linux-aarch64`: an ARM 64-bit CPU.

`sha256sum -c` must answer `OK` for the archive; stop on anything else. Bun also publishes a
signed `SHASUMS256.txt.asc` with each release. It is a **clearsigned** file: the checksums are
inside it, and `gpg --verify SHASUMS256.txt.asc` checks only that text (a second file named
after it is ignored). If your policy requires a signature and not only a checksum, verify it
against Bun's release key, obtained through a channel you trust, and take the archive's line
from the verified file, not from a separately downloaded `SHASUMS256.txt`. The work system's
checkout already carries the result: `.bun-sha256`, generated from that signed file and
re-verified by CI ([the Bun hash table](publication_host_init.md#the-bun-hash-table)); its line for the archive must
equal what `sha256sum` prints.

A publication host without internet access: download and check the archive the same way
on a machine that has it, copy the `.zip` **and** `SHASUMS256.txt` to the publication host,
run `sha256sum -c --ignore-missing SHASUMS256.txt` there again, then unzip and `install` as
above. Never copy an unpacked `.bun/` tree: nothing on the host could then check it.

The work system's own installer form
(`curl … | BUN_INSTALL=/home/museum.org/.bun bash`) also produces a working copy when run as
root with `umask 022` into a root-owned home, but nothing checks the bytes it runs. The
checksum form above is the documented one.

Unlike on the work system, this copy belongs to **root**, not to the site's user: it runs
the agent, which holds the polkit grant, so whoever could replace it would inherit
it. `check` refuses a Bun binary, or a directory above it, that anyone but root owns or can
write. Neither the agent nor `museum_org_api` runs this file: `apply` copies it into root's
runtime copy (`/var/lib/dedalo_publication_host/_host/runtime/museum_org/current/bun`, `0755`), and
both services run that copy, so a home handed back to the site user cannot change what they
run. `php_bin` is still run in place by the agent (to check v1 releases): `check` refuses one
the agent cannot read and execute, or a directory above it the agent cannot traverse, naming
the fix, for example *php_bin '/usr/bin/php8.3' is not readable and executable by
museum_org_agent (the agent) — chmod o+rx /usr/bin/php8.3*.

The panel's Bun version row compares the version the binary reports with the pin. It shows
version drift, not integrity: the checksum step above is what checks the bytes. To upgrade
later, see [Upgrading a site's Bun](publication_host_operations.md#upgrading-a-sites-bun).

**Success:** `stat` shows `root:root` and no group or other write bit on all three, and
`--version` prints the pinned version.

### 2. Declare the instance

**On:** the publication host · **As:** `root`

**Changes:** `/etc/dedalo_publication_host/museum_org.json`.

The declaration is one JSON file, `/etc/dedalo_publication_host/<instance>.json`. Write it
first: it names the accounts that step 3 creates. Create its directory:

```bash
# publication host, as root
install -d -o root -g root -m 0755 /etc/dedalo_publication_host
```

A complete declaration for **one machine** (the work system and the website `museum.org` on
the same server). It installs **both APIs**, so that the steps below can show every file
the v1 API adds; for a new site, use the v2-only declaration that follows it:

```json
{
  "instance": "museum_org",
  "listen": { "kind": "unix" },
  "agent_user": "museum_org_agent",
  "engine_group": "dedalo_pubagent",
  "agent_dir": "/home/museum.org/host_agent",
  "web": { "server": "apache", "unit": "apache2" },
  "site": { "domain": "museum.org", "fpm": { "flavor": "debian", "version": "8.3" } },
  "v1": { "user": "museum_org_v1" },
  "state_root": "/home/museum.org/dedalo",
  "media": { "mode": "shared", "root": "/srv/dedalo/media" },
  "php_bin": "/usr/bin/php8.3",
  "bun_bin": "/home/museum.org/.bun/bin/bun",
  "v2": {
    "unit": "dedalo-publication-api-v2-museum_org",
    "user": "museum_org_api",
    "group": "museum_org_api",
    "health_url": "http://localhost/health"
  }
}
```

On Apache, when the **installer** installed the work system on this same machine, the declaration
above is not complete: the site's web server cannot read that system's media, which its own web
backend serves. Its `media` block must also name that backend. For a work instance `museum`, whose
media is in `/srv/dedalo/museum/dedalo/media` (a new install has it in `/home/ded_museum/media`: use the
`MEDIA_PATH` of the work system), on Debian or Ubuntu:

```json
  "media": {
    "mode": "shared",
    "root": "/srv/dedalo/museum/dedalo/media",
    "backend": {
      "unit": "dedalo-web@museum",
      "user": "dw_museum",
      "group": "ded_museum",
      "port": 648,
      "config": "/etc/apache2/dedalo/museum/backend.conf",
      "httpd": "/usr/sbin/apache2",
      "path": "/dedalo/media"
    }
  },
```

The installer's record `/var/lib/dedalo-install/instances/museum.json` holds three of the values:
`media` (the root), `group`, and `web_backend_port` (the port). On RHEL, `config` begins with
`/etc/httpd/dedalo/` and `httpd` is `/usr/sbin/httpd`. `provision init` writes this block for you;
[what it does](publication_host_one_machine.md#media-through-the-work-backend).

**A v2-only declaration** (the recommended shape for a new site) leaves out the three v1 keys,
`v1`, `php_bin` and `site.fpm`, and names the host's family instead, `site.os_family`
(`debian` for Debian and Ubuntu, `el` for RHEL, Rocky and Alma: it places the site's web logs):

```json
{
  "instance": "museum_org",
  "listen": { "kind": "unix" },
  "agent_user": "museum_org_agent",
  "engine_group": "dedalo_pubagent",
  "agent_dir": "/home/museum.org/host_agent",
  "web": { "server": "apache", "unit": "apache2" },
  "site": { "domain": "museum.org", "os_family": "debian" },
  "state_root": "/home/museum.org/dedalo",
  "media": { "mode": "shared", "root": "/srv/dedalo/media" },
  "bun_bin": "/home/museum.org/.bun/bin/bun",
  "v2": {
    "unit": "dedalo-publication-api-v2-museum_org",
    "user": "museum_org_api",
    "group": "museum_org_api",
    "health_url": "http://localhost/health"
  }
}
```

Without a `v1` block, every v1-only key is refused by name: `php_bin`, `site.fpm`,
`site.api_paths.v1`, `paths.fpm_pool_dir` and `paths.v1_var_base`. With it, `php_bin` is
required, and `site.fpm` too when there is a `site`.

**Dropping v1 from an existing instance.** Remove the three v1 keys from its declaration and run
`provision check museum_org`, then `provision apply museum_org` (or init again). `apply` keeps a
record of what it provisioned that a later declaration may stop needing,
`/etc/dedalo_publication_host/museum_org/provisioned.json`, and removes what the new declaration
no longer has: the v1 PHP-FPM pool (through the FPM configtest — a pool that was the FPM
install's only one is put back, and `apply` stops — then an FPM reload), the v1 log rotation,
the v1 API tree under the state root (its releases and its configuration, with the database
credentials) and the v1 pool's own directory. `check` shows each one first as `would: remove …`.
It removes only files that still carry its own stamp for this instance, and only trees exactly
as it left them: a hand-edited, unstamped or foreign file, or a tree with another owner or mode,
stops the run and is named, so you can move it aside. The SELinux rules for v1 are deleted with
the rest. The v1 account stays (`apply` never removes an account): delete it yourself once
nothing runs as it.

**Changing the PHP version of v1.** Install the new PHP-FPM, change `php_bin` and
`site.fpm.version`, and run `provision apply museum_org`. The new pool starts on its own socket,
the web server moves to it, and only then is the old pool retired the same way. Both PHP-FPM
services can stay running.

Write it as root, then make sure root alone can change it:

```bash
# publication host, as root
chown root:root /etc/dedalo_publication_host/museum_org.json
chmod 0644 /etc/dedalo_publication_host/museum_org.json
```

Root grants permissions from this file (step 4 explains the rule). Keep it in
`/etc/dedalo_publication_host/`: the check against the other instances reads only that
directory, and the instance's secrets live there. `render` can review a draft anywhere
(step 4).

On **two machines**, the listener is the private address the agent binds, and there is no
`engine_group`:

```json
  "listen": { "kind": "tls", "host": "10.20.0.2", "port": 8471 },
```

| Field | What to put |
| --- | --- |
| `instance` | a name for this publication host: lowercase letters, digits and `_`, starting with a letter, 2 to 32 characters. The file is named after it. Name it after the site's domain, with each `.` and `-` replaced by `_`: `museum.org` becomes `museum_org`, its declaration `/etc/dedalo_publication_host/museum_org.json` and its agent service `dedalo-publication-host-museum_org` (a hyphenated `my-hosts.org` becomes `my_hosts_org`). Shorten a longer domain, and prefix one that starts with a digit |
| `listen` | `{"kind": "unix"}` on one machine (the socket path is derived). On two machines `{"kind": "tls", "host": …, "port": …}`: the host is the **private IPv4 address** the agent binds, written as a literal such as `10.20.0.2`, or a unique local IPv6 address (`fc00::/7`; in practice one starting with `fd`) such as `fd00:20::2`: no hostname, no wildcard (`0.0.0.0`). Write an IPv6 address bare (no brackets) in its short canonical form (`fd00:20::2`, not `FD00:20:0::2`): another spelling is refused with the canonical one. A link-local address (`fe80::…`) is refused: it needs a zone id (`%eth0`), which the certificate, an https address and the work system's registry cannot carry. An IPv4-mapped one (`::ffff:10.20.0.2`) is refused too: write the IPv4. The address also becomes the server certificate's name, so the work system connects to that address. For IPv4 the provisioner does not check that the address is private (for IPv6 it does): choosing a private interface and firewalling it is yours |
| `agent_user` | a new account for the agent alone (step 3 creates it), named after the site |
| `engine_group` | one machine only: the group that may open the agent's socket. The agent's service runs with it (`Group=`), and every account in it can give orders to the agent, so it must hold the account that runs Dédalo **alone**: never `www-data` or any PHP-FPM pool's group. Use a group of its own, named after the account: `dedalo_pubagent` for `dedalo`. The panel proposes it and `provision init` creates it after asking. By hand: `groupadd --system dedalo_pubagent`, `usermod -aG dedalo_pubagent dedalo`, then restart Dédalo (`systemctl restart dedalo-ts`), because a running program does not get a new group. The account's own group (`id -gn dedalo`) is right only when nobody else is in it, and the work system's installer puts the web server's account there. Check with `getent group <group>`: it must list `dedalo` and nobody else (or nobody, when it is `dedalo`'s own group), and its third field is the group id; then `awk -F: '$4 == <group id> {print $1}' /etc/passwd` must print nothing, or `dedalo` alone. init never takes an account out of a group: when the group holds another account, it stops and names it. `check` refuses a group that is certainly wrong: the primary group of `agent_user`, of `v1.user` or of `v2.user`, or `v2.group` itself, with `engine_group '<group>' is the agent's own group — it must be a group that holds the account that runs Dédalo and nobody else (provision init creates <that account>_pubagent)` (or *the v1 user's group*, *the v2 group*, *the v2 user's group*). It also refuses a group that has one of those three accounts as a member, and prints the `gpasswd -d` line that takes it out (then restart what runs as that account: a running program keeps its groups). It cannot tell whether `dedalo` is in the group, or whether any other account is: get it right here, and step 7 proves it |
| `agent_dir` | where you copied the agent's code in step 1: `/home/museum.org/host_agent`. Beside the state root, never inside it: the two may not contain each other |
| `web` | the web server (`apache` or `nginx`) and its systemd unit (`apache2` on Debian and Ubuntu, `httpd` on RHEL, `nginx`). You do not declare the configuration-test command: the provisioner picks it on the host, `/usr/sbin/apache2ctl` on Debian and Ubuntu (where `apachectl` is only a link to it), `/usr/sbin/apachectl` on RHEL, `/usr/sbin/nginx` for nginx. nginx only: `"nginx_map": "conf_d"` when `/etc/nginx/conf.d/*.conf` is included inside `http{}` (the Debian and RHEL default) — `apply` then provisions the host-wide media map include and the panel pushes the map into it (step 9); leave it out to keep placing the map by hand. Optional: `log_dirs`, the directories of the log files the site's virtual host names, which the configuration test opens (init fills it on nginx) |
| `site` | the website this instance serves: its `domain`; **(v1 only)** the PHP-FPM install its v1 API runs in, `fpm` — `flavor` `debian` (`/etc/php/<version>/fpm`), `el` (RHEL AppStream) or `remi` (Remi's `php<NN>`), and its `version` (8.1 or newer); on a v2-only site instead `os_family`, `debian` or `el` (with `fpm` it is optional and must agree with the flavour). With it, `apply` writes the site's web include (step 9) and, for v1, the v1 API's own pool. Optional: `home` (default `/home/<domain>`), `web_logs` (only value `"elsewhere"`: the virtual host's log files are already rotated by another rotation, such as the web server package's own, so `apply` creates neither the site's log directory nor its rotation file; without it both are created; init reads the virtual host and writes it for you) and `api_paths` (default `/dedalo/publication/server_api/v1` and `…/v2`; `v1` only with the v1 block) |
| `v1.user` | **(v1 only)** a new account for the v1 API alone (step 3 creates it), named after the site: `museum_org_v1`. It runs the v1 API's own PHP-FPM pool and alone can read its configuration ([why](publication_host_concepts.md#who-owns-and-runs-what)). Never the web server's user or a catch-all account: `www-data`, `apache`, `nginx`, `www` and `nobody` are refused |
| `state_root` | a new directory for the agent: the API releases, the media rules, the audit log. It and **every directory above it** must be owned by root and writable by no one else: `/home/museum.org/dedalo` ([why](publication_host_concepts.md#who-owns-and-runs-what)) |
| `media` | the `mode`: `shared` (the publication host reads the work system's media), `copy` (the agent keeps its own copy of the published files) or `none`; unless `none`, the media `root`. One machine: `shared`, with the work system's media directory (`/srv/dedalo/media` in the production layout), or, stronger, a read-only bind mount of only the public quality folders and `.publication/pub`. Two machines, `shared`: a read-only mount of the work system's media (see [media protection](../core/system/media_protection.md#a-separate-publication-server-with-shared-media-storage)). Shared only: `selinux_label: true` lets `provision apply` label that directory for httpd on an SELinux host (init writes it when you choose to label it at `selinux.media_access`). Optional: `url_dir` (default `media`) and `image_folder` (default `image`), the two folder names in the work system's media addresses, `/dedalo/<url_dir>/<image_folder>/…`: its `DEDALO_MEDIA_DIR` and its image folder. Each is one folder name of letters, digits, `.`, `_` and `-`. Set them when the work system uses other names: on nginx with `conf_d`, the host accepts this instance's media map only for the folders declared here ([media folders](publication_host_operations.md#media-folders-on-nginx)). Shared only, on Apache: `backend`, required when the installer installed the work system on this same machine, as shown above; without it published images are refused. It names that instance's web backend: its `unit`, `user`, `group`, `port`, `config`, `httpd` and the media `path` in the addresses, `/dedalo/<last folder of the media root>` |
| `php_bin` | **(v1 only)** the PHP command-line binary of the same version as `site.fpm` (`apt install php8.3-cli`), which checks v1 releases. Never `php-fpm8.3`, never a link (see below) |
| `bun_bin` | the site's own Bun from step 1, `/home/museum.org/.bun/bin/bun`, never a link |
| `v2` | the v2 API's systemd unit name (`unit`), its own new user and group (`user`, `group`: step 3 creates them), and its health URL (`health_url`): `http://localhost/health`, exactly that. The API listens on its own unix socket, never on a port: a port here, in the URL or as a key, is refused. It answers `/health` whatever URL prefix it is published under. Name the unit after the site, so that a second site's never collides |
| `releases_retained` | optional, an integer from 2 to 20, default 3: how many releases each API keeps |
| `audit_retention_months` | optional, an integer from 12 to 1200. Leave it out to keep every sealed segment of the audit trail, which is the default. Set it only to have the rotation delete segments sealed that many months ago ([the audit trail](publication_host_operations.md#the-audit-trail)) |
| `paths` | test-only directory overrides; leave it out |

The agent, v1 and v2 accounts must be three different accounts (two on a v2-only instance),
none of them `root`.
Unknown keys are refused. Structural mistakes (a wrong type, a bad name, a missing field)
are all listed at once; cross-field ones (the three distinct users, the health URL's port,
overlapping directories, `engine_group` against `listen`, the v2 unit name) one at a time.
The rules are in the agent's source: `src/provision/schema.ts` (the shape) and `derive()` in
`src/provision/layout.ts` (the cross-field rules). The JSON files in
`publication/host_agent/deploy/examples/` are the agent's test fixtures, not templates: they
use one shared code directory, generic account and unit names, and `php_bin` `/usr/bin/php`
(the `update-alternatives` link, which `check` refuses). Start from the declaration above.

**The two runtimes** (one, Bun, on a v2-only instance). `check` refuses a runtime path that is a symbolic link, because a link
can be repointed after the check. When it refuses one, it prints the real path to declare.
The PHP command-line package must be installed (`php8.3-cli`, of the same version as
`php8.3-fpm`). You can then find the real path yourself:

```bash
# publication host
realpath /usr/bin/php     # on Ubuntu, for example /usr/bin/php8.3
```

Declare the version-named file (`/usr/bin/php8.3`) on purpose: it is the version that checks
your v1 releases, so it should be the version your web server runs the v1 API with. A later
`update-alternatives` switch then cannot change it silently.

**Success:** from `/home/museum.org/host_agent`,
`/home/museum.org/.bun/bin/bun run provision render museum_org` prints the generated files
with no refusal.

### 3. Create the accounts

**On:** the publication host · **As:** `root`

**Changes:** the users `museum_org_agent`, `museum_org_v1` (v1 only) and `museum_org_api`, the group
`museum_org_api`, once per host the group `dedalo_pubhost`, and on one machine the group
`dedalo_pubagent` with the account `dedalo` in it (Dédalo is restarted).

`provision apply` never creates accounts (the [guided install](publication_host_init.md) does, after you
confirm). Its one exception is the v2 socket group, `museum_org_v2sock` (below), which is not an
account. Create the ones your declaration names. Name every per-instance account after the
site, so that a second site never collides:

```bash
# publication host, as root
# once per host: every agent's service gets this group (the host-wide locks); it has no member
getent group dedalo_pubhost || groupadd --system dedalo_pubhost

# agent_user: its own group (museum_org_agent) is not engine_group
useradd --system --no-create-home --shell /usr/sbin/nologin --user-group museum_org_agent

# one machine only — engine_group: a group for the account that runs Dédalo, alone (step 2).
# Dédalo is restarted because a program that is already running does not get a new group
groupadd --system dedalo_pubagent
usermod -aG dedalo_pubagent dedalo
systemctl restart dedalo-ts

# v1.user (v1 only): its own group; it runs only the v1 API's pool
useradd --system --no-create-home --shell /usr/sbin/nologin --user-group museum_org_v1

# v2.group, then v2.user in it
groupadd --system museum_org_api
useradd --system --no-create-home --shell /usr/sbin/nologin -g museum_org_api museum_org_api
```

On RHEL, Rocky and Alma the nologin shell is `/sbin/nologin`.

`dedalo_pubhost` is never anybody's group: the agent's service gets it through its unit
(`SupplementaryGroups=`), so no existing account changes. Without it, `apply` refuses and prints
the `groupadd` line above.

Do not create the group `museum_org_v2sock`: `provision apply` does. It is the group of v2's
socket, and only the web server's account (`www-data`, or `apache` or `nginx` on RHEL) and the
agent are in it. `apply` creates the group, adds the web server's account to it, and reloads
the web server. It is the account of the web server that serves the site, because the v2 proxy is
in the site's configuration; a separate media server's account is never added. `apply` only ever
touches this site's group, and a re-run that finds it right changes nothing. The agent's service
gets the group through its unit, like `dedalo_pubhost`.
Without a `site` block in the declaration, `apply` cannot know which web server proxies v2:
`check` then prints the `usermod -aG museum_org_v2sock <account>` line for you to run.

- **`engine_group`** (one machine) is the group that may reach the agent (step 2 says how to
  create it and how to check that `dedalo` is alone in it). Never use the agent's group or a group
  the web server or a pool shares, and never add any other user to it. If `check` says it does not exist,
  create it (step 2). If it says that it *is the agent's own group* (or another of this
  instance's accounts' group), the declaration names the wrong group.

If any account is missing, step 4's `check` stops and names each one with its field and the
exact command, in the order to run them.

**Success:** step 4's `check` no longer names a missing user or group.

### 4. Provision

**On:** the publication host · **As:** `root`

**Changes:** the state root, the agent's settings, the two services, root's rules service, the polkit
rule, the token, the certificates (two machines), the engine fragment; with `site`, the v1
API's own PHP-FPM pool and its directory under `/var/lib/dedalo_publication_host/` (v1 only), the
site's web include and, in the home layout, the site's log directory
(`/var/log/apache2/museum.org/`, step 0) with its `/etc/logrotate.d/dedalo_museum_org_web`, and (v1 only) the v1 log's
`/etc/logrotate.d/dedalo_museum_org_v1`; on nginx with `"nginx_map": "conf_d"`, the host-wide media map include;
on an SELinux host, the file contexts
([RHEL, Rocky and Alma](publication_host_rhel.md)).

Root runs `provision check` and `provision apply` through its own copy of `install.sh`, never
straight from the site's copy of the code. Keep that copy once, with the `install.sh` of the
code you checked in step 1, then run `check` and `apply` through it, now and every time after:

```bash
# publication host, as root — once: keeps root's copy of install.sh
sh /home/museum.org/host_agent/deploy/install.sh museum_org --keep
# what would change; writes nothing
sh /var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org check
# every provision apply: directories, units, the polkit rule, certificates, the token (not the media rules: the panel applies those)
sh /var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org apply
```

`--keep` reads `agent_dir` and `bun_bin` from the declaration (step 2), each on a line of its
own, and must be run from that `agent_dir`. Before it writes anything, it checks that both
belong to root, with every directory above them and every file below `agent_dir`, and that no
other account can change them. It then writes
`/var/lib/dedalo_publication_host_init/museum_org/kept/install.sh`, root's alone, and runs no
Bun. Every later run of that copy reads `agent_dir` and `bun_bin` from the declaration again: after
a Bun upgrade, change `bun_bin` in the declaration and the next `check` or `apply` uses the new Bun
(where fapolicyd runs, a Bun in a new directory needs
[one step more](publication_host_operations.md#upgrading-a-sites-bun)).
From then on, re-runs, `check` and `apply` go through that copy, which repeats the same check
before Bun runs any of the agent's code. Run `--keep` again after you copy new agent code
([upgrading the agent's code](publication_host_operations.md#upgrading-the-agents-code)): when
the code's `install.sh` differs from the kept one, it replaces the kept one and prints both
sha256 sums; when they are the same, it says so and changes nothing. The copy is written to
disk before it replaces the old one, so a power cut leaves the old copy or the new one. A copy
that does not end with its last line (an empty or cut-off file) refuses to run, and `--keep`
never keeps one. `apply` takes nothing after it, and
`check` only `--exit-code` (exit code 1 when something is to do). `bun run provision check` and `bun run provision apply`, run from the code
directory with the site's Bun, are for development: they run that code without the check.

On a fresh host, `check` lists one `would: …` line per change and ends with *N action(s)
would change instance … — run 'apply' to make them*. That is its normal answer, not a
failure, and it exits 0. Each `would:` line is a preview of what `apply` does: do none of
them by hand. Run `apply`, then `check` again.

| Exit code | Meaning |
| --- | --- |
| 0 | `check`: the report is printed (with or without changes to make); `apply`: finished; `render`: printed |
| 1 | `check --exit-code` only: the host does not match the declaration yet, for scripts that need to tell; nothing was written |
| 2 | the command line is wrong; the usage is printed |
| 3 | refused: the declaration, the host or the caller (not root). The reasons are printed after *plan refused for instance …* or *declaration … refused:*, or on one *provision: …* line |
| 4 | the work failed: `apply` stops at the named action and runs no later one. Any verb prints *provision: FAILED: …* on an unexpected error |

**What `check` proves about access.** `check` (and `apply`, which plans first) judges each path a
service runs from with that service's own user and groups, the way systemd starts it: the
agent with `Group=` `engine_group` on one machine (its own primary group on two) plus its
supplementary groups, v2 with `v2.group`, v1 with its user's groups as `id -G` lists them.
The agent and v2 must traverse every directory above root's copy of the agent's code and Bun
(`/var/lib/dedalo_publication_host/_host/runtime/museum_org/`); they never read `agent_dir` or
`bun_bin`, which only root does. The agent must also read and execute `php_bin` **(v1 only)**, and
all three must traverse every directory above the state root (step 0). Each refusal names the account, the
path and the narrowest `chmod`, applied to the permission class the kernel checks for that
account (owner, group or other). Only the mode bits count: an ACL that would grant access is
not read, so `check` may refuse a path that would work, never accept one that would not. If
the groups of an account cannot be read, `check` refuses with *the groups of user … could not
be read (id -G …)*.

**What `apply` starts.** It enables and starts the agent's service,
`dedalo-publication-host-museum_org`. It enables the v2 service,
`dedalo-publication-api-v2-museum_org`, but leaves it stopped until the first v2 release
arrives (step 10). A later `apply` restarts the agent when its settings, its unit, the
certificate authority or its server certificate change, and v2 when its unit changes; a
panel action in progress is cut off. `apply` removes the `sudo` rule an
earlier version installed. It reloads the web server or PHP-FPM only after a passing
configuration test of a file it wrote itself (the web include, the v1 pool, the nginx map include). A failing test puts
the previous file back and reloads nothing; a server that dies on the reload gets its previous
file back and is restarted. The reload of PHP-FPM restarts the workers of every pool of that
PHP version. Without `site` and `nginx_map`, `apply` never reloads the web server.

**A running `provision init`** holds the instance: `apply` waits 5 seconds, then is refused
naming it, and `check` ends with exit 5 (busy, nothing checked).

**Success:** `check` ends with *matches its declaration*, and
`systemctl status dedalo-publication-host-museum_org` shows `active (running)`.

**If the agent does not start**, read its own last lines:

```bash
# publication host, as root
journalctl -u dedalo-publication-host-museum_org --since -2min -o cat
```

A line starting `[preflight]`, `[boot]` or `Invalid configuration` names the cause. systemd
gives up after 5 starts in 300 seconds (*Start request repeated too quickly*). After the fix:

```bash
# publication host, as root
systemctl reset-failed dedalo-publication-host-museum_org && systemctl restart dedalo-publication-host-museum_org
```

The v2 service needs no such reset: a start is accepted again at most 40 seconds after a crash
loop began.

**Only a declaration that root alone can change is acted on.** Root grants permissions
from the declaration (the polkit rule, the units, the accounts they name), so
whoever could edit or replace it could make the next `apply` grant root-reachable
permissions to an account of their choice. Before reading the declaration, `check` and
`apply` refuse it unless:

- it is a **regular file**, not a symbolic link (a link can be repointed after the check);
- it is **owned by root** and **not writable by group or others** (`0644` or `0600`);
- **every directory above it**, up to and including `/`, is a real directory owned by root
  and not writable by group or others.

A draft such as `--declaration /home/alice/museum_org.json` is refused because `/home/alice`
belongs to alice: a declaration and every directory above it must be root's. Keep it in
`/etc/dedalo_publication_host/` (step 2).

`bun run provision render museum_org` prints every generated configuration file: the agent's
settings, the units, the polkit rule and the engine fragment. It does not print
directories, the token or the certificates. It needs no root and writes nothing; without
root, the fragment shows a pending fingerprint. A declaration at another path is passed with
`--declaration <file>`, from anywhere. Every generated file carries a hash of its own
content: if someone edits one by hand, the next `check` refuses and names it instead of
overwriting it.

### 5. Create the API configuration files

**On:** the publication host · **As:** `root`, after step 4 (the directories exist only after
`apply`)

**Changes:** `/etc/dedalo_publication_host/museum_org/v2.env` and, for v1 only,
`/home/museum.org/dedalo/publication_api/v1/shared/server_config_api.php`.

`provision apply` does not write the configuration of the Publication APIs (the
[guided install](publication_host_init.md) does, asking for the secrets on its terminal), and the agent
cannot: the directories they are in belong to root. Until each file exists, installing a
release of that API is refused with `shared_config_missing`. Create the file of each API you
install. On two machines, copy the sample files from the work system's checkout first.

**v2.** The environment the v2 service reads, owned by root and readable by root
alone (systemd reads it and gives the service its values):

```bash
# publication host, as root
install -o root -g root -m 0600 \
  /opt/dedalo/master_dedalo/publication/server_api/v2/.env.example \
  /etc/dedalo_publication_host/museum_org/v2.env
```

Edit `/etc/dedalo_publication_host/museum_org/v2.env`: the `DB_*` keys name the site's read-only MariaDB
user; the other keys are in the
[environment reference](../diffusion/publication_api/v2/deployment.md#environment-reference).
`HOST`, `PORT` and `NODE_ENV` are set by the service after the file is read, so their values
here are ignored. On a site, so is `BASE_PATH`: the service sets it to `site.api_paths.v2`, the
path the web include passes on to v2. The agent only checks that the file exists, and a release may not ship its
own `.env`.

**v1 (v1 only).** `shared/` is `root:root 0711`: `museum_org_v1` reaches its file by name but cannot list
or change the directory. The file holds the site's database credentials, and the pools share
the web server's group, so it belongs to `museum_org_v1` and is readable by it alone:

```bash
# publication host, as root
install -o museum_org_v1 -g root -m 0400 \
  /opt/dedalo/master_dedalo/publication/server_api/v1/config_api/sample.server_config_api.php \
  /home/museum.org/dedalo/publication_api/v1/shared/server_config_api.php
```

Then edit it as root with the site's read-only MariaDB credentials, and change its `API_ROOT`
line. The sample derives it from its own location, which is right only inside a release; this
copy lives in `shared/` and is linked into every release, so it must name the release of the
script that runs (the guided install writes this line for you):

```php
define('API_ROOT', dirname(get_included_files()[0], 2));
```

With the sample's line every request fails, and still answers `200`: the API's files are looked
for in `publication_api/v1/common/`, and the error log says *Class "manager" not found*.

An editor that saves by
replacing the file gives it back to root: the `stat` below shows it, and the fix is the same
`chown museum_org_v1` and `chmod 0400`. Installing a v1 release is refused with
`shared_config_exposed` while the file is readable by its group or by others, or still owned
by root. The agent never reads the file: it only checks it and links it into each release.

The v1 API also needs a `server_config_headers.php`. Every v1 release the work system sends
ships one, so leave it out of `shared/`. A headers file in `shared/` is accepted only with a
release that ships none: while it is there, the agent refuses every release that ships one
(`bundle_refused`, `reserved_path`), which is every release from the work system. With
neither, the install is refused with `shared_config_missing`.

**Success:**

```bash
# publication host, as root
stat -c '%U:%G %a %n' /etc/dedalo_publication_host/museum_org/v2.env \
  /home/museum.org/dedalo/publication_api/v1/shared/server_config_api.php
# root:root 600 …/v2.env
# museum_org_v1:root 400 …/server_config_api.php
```

### 6. Carry the engine bundle to the work system (two machines only)

**On:** the publication host, then the work host · **As:** `root`

**Changes:** a private copy of the bundle on the work host.

On one machine there is no bundle: the agent listens on a local socket and no
certificate is issued. Skip to step 7.

On two machines, `apply` writes the work system's half of the pairing as one root-only file,
`/etc/dedalo_publication_host/museum_org/engine_bundle/engine_bundle.pem`. It holds three
parts, in this order: the client certificate, its private key, and the certificate
authority. Carry it, with `/etc/dedalo_publication_host/museum_org/engine.env.fragment`, to
the work host over a channel you trust, into a directory that belongs to `dedalo`, outside
the checkout:

```bash
# work host, as root
install -d -o dedalo -g dedalo -m 0700 /opt/dedalo/pairing
# … carry engine_bundle.pem and engine.env.fragment into /opt/dedalo/pairing/, then:
chown dedalo /opt/dedalo/pairing/engine_bundle.pem /opt/dedalo/pairing/engine.env.fragment
chmod 600 /opt/dedalo/pairing/engine_bundle.pem
```

Delete every other copy. A copy you carried as root or as another administrator is owned by
that account and `dedalo` cannot read it: fix its owner, never loosen its mode.

The bearer token is **not** in the bundle or in any generated file. It stays in a
root-only credential file on the publication host (step 8).

If a later `apply` prints *THE ENGINE BUNDLE CHANGED*, carry the new one the same way and
run `replace` (step 8): the work system presents the old certificate until then. After a
rotation of the certificate authority the old bundle stops working at once.

**Success:** `stat -c '%U %a %n' /opt/dedalo/pairing/engine_bundle.pem` prints
`dedalo 600 …`.

### 7. Check the agent answers

**On:** the work host, and the publication host for the fingerprint · **As:** `dedalo`, and
`root`

**Changes:** nothing.

**One machine.** Ask the socket as the work system's user. That is the only test that proves
the group access: root always succeeds, and `check` never knows the work system's account,
so it can refuse a wrong `engine_group` but never prove that `dedalo` is in the right one.

```bash
# work host (the same server), as root (the request runs as dedalo)
sudo -u dedalo curl --unix-socket /run/dedalo_publication_host/museum_org/agent.sock \
  http://localhost/publication/host_agent/health
```

The answer is `{"status":"ok","service":"dedalo-publication-host-agent","instance_fingerprint":"<64 hex characters>"}`.
The socket path is also the fragment's `DEDALO_PUBLICATION_HOST_SOCKET`.

**Two machines.** Split the bundle once and ask for the health answer. Use the listener's
address exactly as declared in step 2 (here the example's IPv4 `10.20.0.2`, port `8471`): the
certificate names that address, not a hostname.

```bash
# work host, as dedalo (sudo -u dedalo bash), in /opt/dedalo/pairing
umask 077
sed -n '1,/-----END PRIVATE KEY-----/p' engine_bundle.pem > client.pem   # certificate + key
sed '1,/-----END PRIVATE KEY-----/d'    engine_bundle.pem > ca.pem       # the authority
curl --cacert ca.pem --cert client.pem \
  https://10.20.0.2:8471/publication/host_agent/health
```

With an IPv6 listener the address goes in brackets, and `curl` needs `-g` (`--globoff`) so it
does not read the brackets as a pattern:

```bash
curl -g --cacert ca.pem --cert client.pem \
  'https://[fd00:20::2]:8471/publication/host_agent/health'
```

The same request without `--cert client.pem` must fail at the TLS handshake.

**The fingerprint.** Compute it on the publication host. The credential file is root-only;
its path is also on the `LoadCredential=SERVICE_TOKEN:` line that `render` prints for the
agent's unit.

```bash
# publication host, as root
printf 'dedalo-publication-host:%s\n%s' museum_org "$(cat /etc/dedalo_publication_host/museum_org/credentials/SERVICE_TOKEN)" | sha256sum
```

**Success:** the `instance_fingerprint` of the health answer equals that value, and so does
`DEDALO_PUBLICATION_HOST_FINGERPRINT` in
`/etc/dedalo_publication_host/museum_org/engine.env.fragment`. Next: step 8.

## Pair it with the work system

**Step 8** · **On:** the work host · **As:** `root`, or an administrator with `sudo`; the
command itself runs as `dedalo` through `sudo -u dedalo`

**Changes:** the work system's publication-host registry, and the host's token and bundle
in its private directory.

Pairing records the host in the work system once, from files the provisioner wrote. You run
the pairing command as the user that runs Dédalo, the owner of its private directory. The
command refuses any other user, root included, because the work system could not read
credentials stored by root. The panel deliberately has no form that takes an agent address:
an address typed into a web page would be a way to make the work system send its credentials
somewhere else. On two machines the panel can pair from the sealed package instead
([New publication host](publication_host_operations.md#new-publication-host)): the address comes from inside the package, it
must be the one the draft made in the panel declares, and the agent proves it before anything is
stored.

The host's name in the work system is yours to choose: lowercase letters, digits and `_`,
starting with a letter, 2 to 32 characters. It is the work system's label for the host,
independent of the instance (the fingerprint carries the instance); reusing the instance
name, `museum_org`, is simplest. Names starting with `pairing_` are reserved.

**How to run it.** Run every command below from an administrator's shell, not from a shell
as `dedalo` (that user has no login and no `sudo` rights). Each one:

- starts with `cd /opt/dedalo/master_dedalo`, the work system's checkout: `sudo` keeps the
  directory, and `bun run` finds the `dedalo:pair-publication-host` script there;
- runs as `dedalo` through `sudo -u dedalo`;
- names the work system's pinned Bun in full, `/opt/dedalo/.bun/bin/bun`. `sudo` resets
  `PATH`, so a bare `bun` answers *command not found*.

As an administrator other than root, run `sudo -v` first: the one-machine commands call
`sudo` twice in one pipeline, and two password prompts at once garble each other. When the
command refuses because of its user, its message prints the same form, with the Bun that ran
it. On a work system with several instances, use that instance's user, checkout and Bun
([as above](publication_host_manual.md#before-you-start)).

**One machine.** Nothing is copied: the command reads the fragment where `apply` wrote it
(it holds no token, so its `0644` mode is accepted), and the token comes from the credential
file through standard input. Never pass `--bundle` for a socket pairing.

```bash
# work host (the same server), as root or an administrator; the command runs as dedalo
cd /opt/dedalo/master_dedalo
sudo cat /etc/dedalo_publication_host/museum_org/credentials/SERVICE_TOKEN | sudo -u dedalo /opt/dedalo/.bun/bin/bun run dedalo:pair-publication-host add museum_org --fragment /etc/dedalo_publication_host/museum_org/engine.env.fragment --token-stdin
```

**Two machines.** The fragment and the bundle are in `/opt/dedalo/pairing/` from step 6,
owned by `dedalo` (`chown <engine user> <file>`, then `chmod 600 <file>`). A copy carried
as root or as another administrator is owned by that account, and the Dédalo user cannot
read it: fix its owner, never loosen its mode.

1.  **Give the command the token.** The fragment names the bearer token but never holds it.
    On the publication host, read it from
    `/etc/dedalo_publication_host/museum_org/credentials/SERVICE_TOKEN` (root only). Then
    do one of these:

    - save it alone in `/opt/dedalo/pairing/token`, owned by `dedalo`, mode `0600`, and pass
      `--token-file /opt/dedalo/pairing/token`;
    - pipe it in with `--token-stdin`;
    - put it in place of `PASTE_THE_SERVICE_TOKEN_VALUE_HERE` on the
      `DEDALO_PUBLICATION_HOST_TOKEN` line of your copy of the fragment, which must then be
      `0600`.

    The token is never accepted as a command-line argument. If the fragment carries one
    token and you pass a different one, the command refuses.

2.  **Pair:**

    ```bash
    # work host, as root or an administrator; the command runs as dedalo
    cd /opt/dedalo/master_dedalo
    sudo -u dedalo /opt/dedalo/.bun/bin/bun run dedalo:pair-publication-host add museum_org --fragment /opt/dedalo/pairing/engine.env.fragment --bundle /opt/dedalo/pairing/engine_bundle.pem --token-file /opt/dedalo/pairing/token
    ```

    The fragment's `DEDALO_PUBLICATION_HOST_TLS_BUNDLE` line keeps its placeholder:
    `--bundle` supplies the path.

3.  **Delete every copy you carried**, including `client.pem` and `ca.pem` from step 7. The
    work system keeps its own.

**What the command checks.** First, without connecting: that a token is given (in the
fragment, or with `--token-file` or `--token-stdin`), that the fingerprint is not still
pending, and that it matches the instance and the token, so a mis-pasted token is named
here. It also refuses an agent already registered under another name (*this agent is
already registered as …*): one agent, one name. It then connects to the agent and checks
that the agent publishes that same fingerprint, without sending the token. That connection
check needs the token and the bundle on disk, so the command stores a temporary 0600 copy of
them in the work system's private directory (`publication_hosts/pairing_<hex>/`) and removes
it whatever the outcome. If the command is killed, the copy stays until a later run removes
it, after an hour. Only when everything matches does the command record the host and store
the token and the bundle under the host's name, readable by the work system alone. On any
mismatch the command names it and keeps nothing. `--dry-run` runs every check, including the
live connection, and keeps nothing: the temporary copy is removed, and no leftover from an
earlier run is cleaned up either.

Exit codes: 0 done · 2 the command line is wrong · 3 refused (input, owner, pairing,
registry state) · 4 failed (the agent unreachable, the registry locked).

The fragment is the pairing command's input. Never append it to the work system's `.env`.

If the work system uses an outbound proxy (`HTTPS_PROXY`), list each publication host's
address in `NO_PROXY` for the Dédalo service. Otherwise the connection to the agent goes
through the proxy. It stays encrypted, but it is no longer private.

After the publication host has a new token or new certificates (see
[Maintaining a publication host](publication_host_operations.md#maintaining-a-publication-host)), pair it again under the
same name with `replace` and the same options as `add`. `replace` keeps the host's public URL,
quality folders and probe files:

```bash
# work host, as root or an administrator; the command runs as dedalo (one machine shown)
cd /opt/dedalo/master_dedalo
sudo cat /etc/dedalo_publication_host/museum_org/credentials/SERVICE_TOKEN | sudo -u dedalo /opt/dedalo/.bun/bin/bun run dedalo:pair-publication-host replace museum_org --fragment /etc/dedalo_publication_host/museum_org/engine.env.fragment --token-stdin
```

To forget a host, use **Remove host** in the panel, or:

```bash
# work host, as root or an administrator; the command runs as dedalo
cd /opt/dedalo/master_dedalo
sudo -u dedalo /opt/dedalo/.bun/bin/bun run dedalo:pair-publication-host remove museum_org
```

The token, the private key and the certificates are never shown in the panel, never
written to the activity log, and never sent to the browser.

**Success:** the command ends without an error, and the host appears in **Maintenance ›
Publication hosts** with *Reachable* and *Pairing* green.

## Finish the install

Two steps remain once the host is paired: the site's virtual host, then the first use from
the panel.

### 9. Map the APIs into the site's virtual host

**On:** the publication host · **As:** `root`

**Changes:** two lines in the site's virtual host.

The document root stays the website. Everything Dédalo adds to the site is in one file that
step 4's `apply` wrote, `/etc/dedalo_publication_host/museum_org/web.apache.conf`: the agent's
media rules, the v2 API and, when declared, the v1 API. The virtual host only includes it.
Enable the modules it needs (the media rules refuse to serve without `rewrite` and `headers`;
`alias` carries the media rules' and the v1 API's `Alias` and the redirect of the v2 address
without its final slash; `proxy_fcgi` is the v1 handler's, so a v2-only site does not need it):

```bash
# publication host, as root
a2enmod ssl alias proxy proxy_http proxy_fcgi headers rewrite
```

On RHEL, Rocky and Alma, `httpd -M` must list `ssl_module`, `alias_module`, `proxy_module`,
`proxy_http_module`, `proxy_fcgi_module`, `headers_module` and `rewrite_module`: `dnf install
mod_ssl` for the first, and for the others the `LoadModule` line in
`/etc/httpd/conf.modules.d/` that is commented out.

Add the two lines right after the `<VirtualHost …>` line of the site's TLS virtual host:

```apache
<VirtualHost *:443>
    # dedalo-provision: museum_org vhost_reference — managed by `provision init`; delete both lines to detach
    IncludeOptional /etc/dedalo_publication_host/museum_org/web.apache.conf
    ServerName  www.museum.org
    ServerAlias museum.org
    DocumentRoot /home/museum.org/httpdocs
    ErrorLog  /var/log/apache2/museum.org/error.log
    CustomLog /var/log/apache2/museum.org/access.log combined
    # … the TLS directives (SSLEngine, the certificates) …
</VirtualHost>
```

The logs go to the site's directory outside the home (step 0; RHEL `/var/log/httpd/museum.org/`,
nginx `/var/log/nginx/museum.org/`), never under `/home/museum.org`.

It is `IncludeOptional`, so removing the instance never breaks the web server. The
[guided install](publication_host_init.md) adds the same two lines, after showing you the diff, and
`provision check` proves the web server really loads the file (`apache2ctl -t -D DUMP_INCLUDES`).
A virtual host written from an earlier version of this page holds the media `IncludeOptional`,
the v1 `Alias` and `<Directory>` and the v2 `<Location>` by hand: delete those lines when you add
the two above, because the include carries them (the guided install proposes that removal as a
decision).

**What the include holds** (generated; never edit it, change the declaration and `apply`):

```apache
# GENERATED by publication/host_agent/src/provision/render/web_include.ts — do NOT edit.
# Derived from /etc/dedalo_publication_host/museum_org.json; referenced once from the site's vhost (provision init).

# The agent's media rules: before any other /dedalo alias. Absent until the first push.
IncludeOptional /home/museum.org/dedalo/rules/dedalo_media_publication.apache.conf

# Publication API v1, in its OWN PHP-FPM pool (never the site's).
Alias /dedalo/publication/server_api/v1 /home/museum.org/dedalo/publication_api/v1/links/current
<Directory /home/museum.org/dedalo/publication_api/v1>
    Options SymLinksIfOwnerMatch
    AllowOverride None
    Require all granted
    # mod_php (Debian, EL prefork) never runs a v1 file as the web user.
    <IfModule php_module>
        php_admin_flag engine off
    </IfModule>
    <IfModule php7_module>
        php_admin_flag engine off
    </IfModule>
    # Inside <If>: <If> merges after the server-wide FilesMatch section of EL's php.conf, so ours wins here.
    <FilesMatch "\.ph(?:ar|p|tml)$">
        <If "-f %{REQUEST_FILENAME}">
            SetHandler "proxy:unix:/run/php/dedalo-museum_org-v1-php8.3.sock|fcgi://localhost"
        </If>
    </FilesMatch>
</Directory>
# The release's json/.htaccess, here (AllowOverride None: no .htaccess is read): <v1>/json/<call> → json/index.php?dedalo_get=<call>.
<Directory /home/museum.org/dedalo/publication_api/v1/links/current/json>
    RewriteEngine On
    RewriteBase /dedalo/publication/server_api/v1/json/
    RewriteCond %{REQUEST_FILENAME} !-d
    RewriteCond %{REQUEST_FILENAME} !-f
    RewriteRule ^(\w+)/?$ index.php?dedalo_get=$1 [QSA,L]
</Directory>
# The release's config_api/.htaccess, here: the configuration is never served.
<Directory /home/museum.org/dedalo/publication_api/v1/links/current/config_api>
    Require all denied
</Directory>

# Publication API v2, on its unix socket /run/dedalo_publication_v2/museum_org/live/v2.sock. The path passes unchanged: v2 runs with BASE_PATH=/dedalo/publication/server_api/v2.
# /dedalo/publication/server_api/v2 without its slash is sent to /dedalo/publication/server_api/v2/ (the Location below matches only below it; the query is kept).
RedirectMatch 301 ^/dedalo/publication/server_api/v2$ /dedalo/publication/server_api/v2/
<Location /dedalo/publication/server_api/v2/>
    ProxyPass        unix:/run/dedalo_publication_v2/museum_org/live/v2.sock|http://localhost/dedalo/publication/server_api/v2/
    ProxyPassReverse http://localhost/dedalo/publication/server_api/v2/
    Header always set X-Content-Type-Options "nosniff"
    Header always set X-Frame-Options "DENY"
    Header always set Referrer-Policy "no-referrer"
</Location>
```

**On a v2-only site the include holds** the media rules and the v2 proxy only: no v1 `Alias`,
no PHP handler:

```apache
# GENERATED by publication/host_agent/src/provision/render/web_include.ts — do NOT edit.
# Derived from /etc/dedalo_publication_host/museum_org.json; referenced once from the site's vhost (provision init).

# The agent's media rules: before any other /dedalo alias. Absent until the first push.
IncludeOptional /home/museum.org/dedalo/rules/dedalo_media_publication.apache.conf

# Publication API v2, on its unix socket /run/dedalo_publication_v2/museum_org/live/v2.sock. The path passes unchanged: v2 runs with BASE_PATH=/dedalo/publication/server_api/v2.
# /dedalo/publication/server_api/v2 without its slash is sent to /dedalo/publication/server_api/v2/ (the Location below matches only below it; the query is kept).
RedirectMatch 301 ^/dedalo/publication/server_api/v2$ /dedalo/publication/server_api/v2/
<Location /dedalo/publication/server_api/v2/>
    ProxyPass        unix:/run/dedalo_publication_v2/museum_org/live/v2.sock|http://localhost/dedalo/publication/server_api/v2/
    ProxyPassReverse http://localhost/dedalo/publication/server_api/v2/
    Header always set X-Content-Type-Options "nosniff"
    Header always set X-Frame-Options "DENY"
    Header always set Referrer-Policy "no-referrer"
</Location>
```

**The v1 pool** that `apply` wrote, `/etc/php/8.3/fpm/pool.d/dedalo_museum_org_v1.conf`, runs the
v1 API alone, as `museum_org_v1`, with its temporary files and error log under
`/var/lib/dedalo_publication_host/museum_org/v1/` (on RHEL the pool file and the socket follow
the FPM install, see [RHEL, Rocky and Alma](publication_host_rhel.md)):

```ini
; GENERATED by publication/host_agent/src/provision/render/fpm_pool.ts — do NOT edit.
; Derived from /etc/dedalo_publication_host/museum_org.json. The v1 API of instance museum_org, never the site's pool.
[dedalo_museum_org_v1]
user = museum_org_v1
; group: the user's primary group (FPM's default when unset).
listen = /run/php/dedalo-museum_org-v1-php8.3.sock
listen.owner = www-data
listen.group = www-data
listen.mode = 0660
pm = ondemand
pm.max_children = 5
chdir = /home/museum.org/dedalo/publication_api/v1
security.limit_extensions = .php .phar .phtml
php_admin_value[open_basedir] = /home/museum.org/dedalo/publication_api/v1/:/var/lib/dedalo_publication_host/museum_org/v1/tmp/
php_admin_value[upload_tmp_dir] = /var/lib/dedalo_publication_host/museum_org/v1/tmp
php_admin_value[session.save_path] = /var/lib/dedalo_publication_host/museum_org/v1/tmp
php_admin_value[sys_temp_dir] = /var/lib/dedalo_publication_host/museum_org/v1/tmp
php_admin_flag[log_errors] = on
php_admin_value[error_log] = /var/lib/dedalo_publication_host/museum_org/v1/log/error.log
```

- **The media rules.** The agent writes them when the panel applies them; the include names
  them, so the site reads them as soon as they exist.
- **v1 (v1 only).** The `<Directory>` names the `v1` directory, not `current`: `current` is a link that
  moves to each new release. `site.api_paths.v1` changes the URL path, if your website already
  calls another one. The handler sits inside an `<If>` and covers `.php`, `.phar` and `.phtml`,
  so no PHP file of the v1 tree reaches another handler (on RHEL, `conf.d/php.conf`'s
  server-wide `<FilesMatch>` handler loses to it, because `<If>` merges last); with `mod_php` loaded, the module is switched off
  there, so v1 never runs as the web server's user.
- **v2.** The proxy passes the request on with its path unchanged, and the v2 service runs
  with `BASE_PATH` set to the same `site.api_paths.v2`, so the links of the v2 documentation
  pages (`…/v2/docs`, Swagger, Scalar, the spec) point where the site serves them. The
  [Publication API v2 deployment](../diffusion/publication_api/v2/deployment.md) page covers
  the rest of the proxy (the MCP endpoint, headers, timeouts).
- **nginx.** The include is `/etc/dedalo_publication_host/museum_org/web.nginx.conf`, and the
  two lines go at the top of the site's `server {` block:
  `include /etc/dedalo_publication_host/museum_org/web.nginx.con[f];` (a glob that matches
  nothing is accepted where a missing file is not, so a removed instance never breaks nginx).
  The media rules also need an `http{}` map, defined once per host. With
  `"nginx_map": "conf_d"` in the declaration, `apply` wrote its include,
  `/etc/nginx/conf.d/dedalo_media_map.conf`, and the panel's **Apply media rules** pushes the map
  into it: on such a host never place the map by hand. Without it, place the map by hand as the
  [media protection](../core/system/media_protection.md#a-separate-publication-server-with-shared-media-storage)
  page shows (`scripts/media_publication_host_rules.ts --server nginx-map`, its step 4).

```bash
# publication host, as root
apache2ctl configtest && systemctl reload apache2     # RHEL: apachectl configtest && systemctl reload httpd
```

**Success:** `configtest` prints *Syntax OK*, and `provision check museum_org` reports no
missing reference. The APIs answer only after step 10's first push: until then the v2 proxy
answers 503 and (v1 only) `v1/links/current` does not exist.

### 10. First use: rules, releases, public check

**On:** the work system, **Maintenance › Publication › Publication hosts** · **As:** the Dédalo root user

**Changes:** the media rules and the API releases on the publication host, and the host's
settings in the work system.

The panel says, above the drafts and above the release table, which kind of release this
work system pushes: the *verified release* the code updater installed, or an *unreleased
build* of its own files when it runs from a git checkout
([what that means](publication_host_operations.md#keeping-the-publication-apis-in-step-with-the-work-system)). In the
host's row, in this order:

1. **Apply media rules.** Success: the *Media rules* row is green, with the expected and the
   reported hash equal. On a host whose media mode is `none` there are no rules to apply: the
   button is disabled, and **First use** shows the step as *Not applicable* and goes on.
2. **Push API releases.** Success: the *API v1* and *API v2* rows show the release (on a
   v2-only host the *API v1* row says *Not served*, which is not a fault), and
   `systemctl status dedalo-publication-api-v2-museum_org` shows the v2 service running.
3. **Edit settings.** Set the public URL, `https://www.museum.org`, and the two probe files
   (see [Checking the gate from the public side](publication_host_operations.md#checking-the-gate-from-the-public-side)).
   The field proposes `https://`, and a name typed without a scheme gets it; a full address
   pasted after it is used as pasted, and `https://www.museum.org/` is saved as
   `https://www.museum.org`. A host with no public URL yet that a panel draft is paired to starts with
   `https://<site domain>` of that draft. An `http://`
   address is accepted (for a site served only over http on an intranet), and the save says so
   in a notice. A refused save shows the reason under the panel's headline.
4. **Probe public gate.** Success: the *Public gate* row passes.

After a pairing done from the panel, the draft's **First use** button runs these steps in
order (Apply media rules, Push API releases for this host, Probe public gate) and shows each
outcome: [New publication host](publication_host_operations.md#new-publication-host). Set the public URL and the probe files
first, or the public check says **unknown**.

[The Publication hosts panel](publication_host_operations.md#the-publication-hosts-panel) describes every row and action.

## Several instances on one server

One server can host several publication hosts, for example one per website, each paired
with the work system under its own name. Each instance is a declaration of its own,
`/etc/dedalo_publication_host/<instance>.json`, and a home directory of its own (step 0),
provisioned on its own (`sh /var/lib/dedalo_publication_host_init/<instance>/kept/install.sh <instance> apply`,
after its own `--keep`, step 4). Name every per-instance
account after its site.

The provisioner names these after the instance, so two instances never share them:

| Separate per instance | Where |
| --- | --- |
| the declaration | `/etc/dedalo_publication_host/<instance>.json` |
| the token, the TLS files, the agent's settings | `/etc/dedalo_publication_host/<instance>/` |
| the agent's service | `dedalo-publication-host-<instance>` |
| the local socket (one machine) | `/run/dedalo_publication_host/<instance>/` |
| the polkit rule | one file, named after the instance |
| root's rules service | `dedalo-pubhost-rules-<instance>` |
| the fapolicyd rule file (fapolicyd hosts) | `/etc/fapolicyd/rules.d/40-dedalo-pubhost-<instance>.rules` |
| the v1 API's PHP-FPM pool, its socket and its `/var/lib/dedalo_publication_host/<instance>/v1/` | `dedalo_<instance>_v1`, `dedalo-<instance>-v1.sock` |
| the site's web include | `/etc/dedalo_publication_host/<instance>/web.<server>.conf` |
| the site's log rotation (home layout) | `/etc/logrotate.d/dedalo_<instance>_web`, for `/var/log/<server>/<domain>/` |
| the v1 pool's log rotation | `/etc/logrotate.d/dedalo_<instance>_v1`, for `/var/lib/dedalo_publication_host/<instance>/v1/log/` |

You choose the rest, and each instance needs its own:

| Field | Why it cannot be shared |
| --- | --- |
| `agent_user`, `v1.user`, `v2.user` | permissions are granted by user, and the v1 user is the only one that can read its site's v1 configuration ([who owns what](publication_host_concepts.md#who-owns-and-runs-what)). Two instances sharing a user could each change the other's media rules and API releases, so a flaw in one would reach the other |
| `v2.group` | it reads the v2 API configuration, which holds that API's settings |
| `v2.unit` | two v2 services cannot have one name. (v2 has no port: each instance's v2 listens on its own unix socket, `/run/dedalo_publication_v2/<instance>/live/v2.sock`, named after the instance, so two instances never share one.) The v2 unit name must not be another instance's web-server or agent unit name either: the instance's v2 unit file would replace that unit. To change it on a working host, retire the old service first: `apply` refuses the new name while the old unit file is there, and prints the commands |
| `listen` port (two machines) | two agents cannot listen on one address and port |
| `state_root`, and a `copy` media root | each instance writes only its own directories |
| `site.domain` | one site, one instance |

These can be shared: the web server and its group (every site's pool may run under it), the
PHP path, the group that may reach the agent (`engine_group`, as long as it is not another
instance's v2 group), and a `shared` media root (it is mounted read-only).

**The agent's code.** Recommended: one copy per site, in its home directory (step 1), so that
each site upgrades on its own. Allowed: one shared copy outside every state root; every
instance then upgrades together. The Bun path could be shared too, but give each site
[its own](#one-bun-per-site) for the same reason.

!!! note "One web server, one v1 pool per instance"
    The web server is shared, but the v1 API of each instance runs in its own PHP-FPM pool,
    `dedalo_<instance>_v1`, under its own `v1.user`, never in a website's pool and never as the
    web server's user. That user alone can read the site's v1 configuration. `check` therefore
    refuses two instances with the same `v1.user`, `site.domain`, pool socket or pool file.
    With `mod_php` loaded, the include switches it off in the v1 directory, so no site's v1
    API ever runs as the web server's user.

!!! note "Host-wide pieces"
    Some things exist once per server, whatever the number of instances: the `dedalo_pubhost`
    group, `/var/lib/dedalo_publication_host/_host/` (the locks and, on nginx, the shared media
    map, its contributions and its root renderer), and on nginx
    `/etc/nginx/conf.d/dedalo_media_map.conf`. When any instance's paths lie under `/home`,
    every agent's service sees `/home` read-only instead of not at all, so the configuration
    test it runs tests the configuration the web server really loads.

`check` and `apply` read every other declaration in `/etc/dedalo_publication_host/` and refuse
any field above that two instances share, naming the other instance and its file. A
declaration there that cannot be read is also refused, because isolation that cannot be
checked is not assumed: fix it, or move it out of that directory. The other declarations
follow the same ownership rule as this one ([step 4](#4-provision)), and so do
`/etc/dedalo_publication_host/` and every directory above it, even when this instance's
declaration lives elsewhere: whoever could edit another declaration could hide a clash or
invent one, and whoever could write to the directory could remove a declaration and hide
a clash.
