# RHEL, Rocky and Alma (9 and 10) {#rhel-rocky-and-alma}

> See also: [Guided install reference](publication_host_init.md) · [Manual install](publication_host_manual.md) · [Troubleshooting](publication_host_troubleshooting.md)

The guided install and the manual install on RHEL, Rocky and Alma 9 and 10: the family's
names, its PHP-FPM, its SELinux policy and fapolicyd.

## Packages

**Packages** (init prints the `dnf` line for what is missing, never runs it): `httpd` and
`mod_ssl` (or `nginx`), `php-fpm` and `php-cli` of one version (v1 only), `polkit`, `sudo`, `curl`,
`unzip`, and with SELinux `policycoreutils-python-utils` (`semanage`) and
`policycoreutils libselinux-utils` (`restorecon`, `getsebool`). Apache is `httpd`: its user is
`apache`, its unit `httpd`, its configuration test `/usr/sbin/apachectl -t`, and its modules
are loaded by `/etc/httpd/conf.modules.d/*.conf`. init checks the modules the instance needs
with `httpd -M` and names the file whose `LoadModule` line is commented out (or `dnf install
mod_ssl`); it never edits those files. nginx's user is `nginx`.

## PHP-FPM (v1 only)

**PHP-FPM (v1 only).** The v1 API runs in its own pool; a v2-only instance needs no PHP. EL's AppStream ships one PHP version per host.
EL 9 defaults to 8.0, below the v1 floor of 8.1, and offers newer ones as module streams:
`dnf module reset php && dnf module enable php:8.2 && dnf install php-fpm php-cli`. EL 10 has no
module streams: its `php-fpm` is 8.3 (`dnf install php-fpm php-cli`), and a newer AppStream PHP
is an alternative package of the same flavour, where the release ships one (RHEL 10.2:
`dnf install php8.4-fpm php8.4-cli`; `dnf list 'php*-fpm'` shows which). It installs the same
files, so it replaces an installed 8.3 (`dnf install --allowerasing …`) and every pool in
`/etc/php-fpm.d` then runs the new version. Remi's `php<NN>` collections install side by side
on both. The pool's files, by flavour:

| | AppStream (`el`, 8.2) | Remi (`remi`, 8.3) |
| --- | --- | --- |
| pool file | `/etc/php-fpm.d/dedalo_museum_org_v1.conf` | `/etc/opt/remi/php83/php-fpm.d/dedalo_museum_org_v1.conf` |
| service | `php-fpm` | `php83-php-fpm` |
| socket | `/run/php-fpm/dedalo-museum_org-v1.sock` | `/var/opt/remi/php83/run/php-fpm/dedalo-museum_org-v1.sock` |

EL's `/etc/httpd/conf.d/php.conf` sends every `.php` file to its own `www` pool, server-wide,
from a `<FilesMatch>` section, and Apache merges `<FilesMatch>` after `<Directory>`: a handler set
directly in the v1 `<Directory>` would lose to it. The v1 handler therefore sits inside an
`<If>` ([step 9](publication_host_manual.md#9-map-the-apis-into-the-sites-virtual-host)), and `<If>` sections are merged
last of all: it wins in the v1 directory. EL 9 and 10 AppStream ship no `mod_php`; with Remi's
`php<NN>-php` module under the prefork worker (no FPM handler at all), the same lines switch the
module off in the v1 directory.

## SELinux

**SELinux.** On a host where SELinux is enforcing or permissive (`getenforce`), `provision
apply` registers the file contexts of the instance's own paths and the v2 port, then relabels
them (`restorecon`), before any service starts. A permissive host is labelled too, so a later
switch to enforcing breaks nothing. On a host where SELinux is disabled but its policy is
installed, the rules are registered and nothing is relabelled. What gets which type
(`httpd_t`, the domain httpd, nginx and PHP-FPM all run in, reads only what is labelled for it):

| Path | `-f` | Type | Why |
| --- | --- | --- | --- |
| `/home/museum.org` | `d` | `home_root_t` | httpd may pass through the home: this one directory, never its contents (home layout) |
| `/home/museum.org/dedalo` | `d` | `usr_t` | passed through only |
| `/home/museum.org/dedalo/publication_api` | `d` | `usr_t` | passed through only |
| `/home/museum.org/dedalo/publication_api/v1` | `a` | `httpd_sys_content_t` | v1 only: httpd serves it, the v1 pool reads it |
| `/home/museum.org/dedalo/publication_api/v2` | `a` | `dedalo_publication_v2_t` | systemd must read `v2.env` and the release links to start v2, which it may not under the home's own `user_home_t`; httpd may not read it under any boolean. The type comes from the publication host's own policy module (below) |
| `/home/museum.org/dedalo/rules` | `a` | `httpd_config_t` | the media rules, included by the web server |
| `/home/museum.org/host_agent` | `a` | `usr_t` | the agent's code (no secret) |
| `/home/museum.org/.bun/bin` | `a` | `usr_t` | the site's Bun directory |
| `/home/museum.org/.bun/bin/bun` | `f` | `bin_t` | systemd may start it |
| `/var/lib/dedalo_publication_host/museum_org/v1/tmp` | `a` | `httpd_sys_rw_content_t` | v1 only: the v1 pool's temporary files |
| `/var/lib/dedalo_publication_host/museum_org/v1/log` | `a` | `httpd_log_t` | v1 only: the v1 pool's error log |
| `/srv/dedalo/media` | `a` | `httpd_sys_content_t` | copy mode on a local filesystem; shared mode only when you choose to label it at `selinux.media_access`, which init records as `media.selinux_label: true` in the declaration (remove it and the next `apply` unregisters the rule) |
| `/var/lib/dedalo_publication_host/_host/nginx_map` | `a` | `httpd_config_t` | nginx: the host-wide media map |
| `/var/lib/dedalo_publication_host/_host/map_renderer` | `a` | `usr_t` | nginx: the root map renderer's code |
| `/var/lib/dedalo_publication_host/_host/map_renderer/bun` | `f` | `bin_t` | nginx: its Bun |

`-f d` is the directory alone; `a` a whole subtree. The site's web server logs need no rule of
ours: `/var/log/httpd/museum.org` and `/var/log/nginx/museum.org` are `httpd_log_t` by the
policy's own `/var/log/httpd(/.*)?` and `/var/log/nginx(/.*)?` rules. Everything else keeps a type `httpd_t`
cannot read: the v2 configuration (`v2.env`), the v2 releases and the audit log above all. The
v1 configuration is readable by `httpd_t` (the v1 pool must read it) and is protected by its
owner and mode instead (`museum_org_v1`, `0400`). The v2 port gets `http_port_t`, so httpd may
proxy to it; a port the policy already gives another type (3306, 8080) is refused, and init
proposes another.

## The SELinux policy module

**The SELinux policy module** (both layouts). No type of the distribution's policy fits the v2
tree: systemd must read it to start v2 and httpd must not, and neither the home's own
`user_home_t` nor `/srv`'s `var_t` is readable to systemd. So `provision apply` writes the
publication host's own policy module,
`/var/lib/dedalo_publication_host/_host/dedalo_publication_host.cil` (CIL source, root `0644`,
stamped on its first line like every file the provisioner writes, one for all the instances on
the host), and installs it with `semodule -X 400 -i` before it registers the rule that names its
type. It defines one file type and grants one thing:

| Type | Who may read it | Who may not |
| --- | --- | --- |
| `dedalo_publication_v2_t`, the rule `-f a` on the v2 tree (`/home/museum.org/dedalo/publication_api/v2`, or `/srv/dedalo_publication_host/museum_org/publication_api/v2` in the system layout: releases, `shared/v2.env`, the `current` and `scratch` links) | systemd (`init_t`): the units' `EnvironmentFile=` and `WorkingDirectory=`; the v2 service and the agent, which run as `unconfined_service_t` | httpd, nginx and PHP-FPM (`httpd_t`): no rule gives them anything on it; they reach v2 over its port |

init lists it as `selinux.v2_policy`, a *will change* item. A site installed in its home before
this module existed has its v2 tree typed `data_home_t`: the next `provision apply` (or init)
installs the module and re-types that rule of its own in place, then relabels the tree, with no
step of yours; an operator rule on the same path is never touched (it is refused, as any rule of
yours on one of the provisioner's paths). `provision apply` replaces an older
version of it in place and removes it (`semodule -X 400 -r`, after unregistering the last rule
that names its type) when no instance on the host needs it any more. A module of the same name
that it did not install (another priority or language, disabled, or not its stamped source) is
refused, never replaced or removed: inspect it with `semodule -X <priority> -E
dedalo_publication_host`. No compiler is needed: EL 9 and 10 install CIL as it is.

## The booleans

The **booleans** widen httpd for every site on the host, so init only ever asks, never sets one
with `--yes`, and offers the narrowest first. It records the previous value and prints the
command that restores it if the run fails later:

| Boolean | When init asks | What it lets httpd do |
| --- | --- | --- |
| `httpd_can_network_relay` | the v2 proxy (the default answer) | connect to the web ports, `http_port_t` included |
| `httpd_can_network_connect` | the v2 proxy (second answer) | connect to **any** port |
| `httpd_can_network_connect_db` | (v1 only) v1 reaches MariaDB over TCP, not its socket | connect to database ports |
| `httpd_enable_homedirs` | the home cannot carry the one-directory rule above (second answer) | search every home directory on the host and read `httpd_user_content_t` in all of them |
| `httpd_use_nfs`, `httpd_use_cifs`, `httpd_use_fusefs` | the media are on a network mount (second answer) | read every mount of that kind on the host |

`httpd_graceful_shutdown` is read, never changed. For network media the default answer is the
mount option instead: init prints the mount's `/etc/fstab` line with
`context="system_u:object_r:httpd_sys_content_t:s0"` added, which labels that one mount only.

To see what init registered, and why a request is denied:

```bash
# publication host, as root
semanage fcontext -l -C            # the local file-context rules
semanage port -l -C                # the local port labels
semodule --list-modules=full | grep dedalo_publication_host   # the policy module
restorecon -n -v -R /home/museum.org/dedalo   # prints nothing when the labels are right
ausearch -m AVC,USER_AVC -ts recent
```

## Hardened hosts: noexec and fapolicyd

**Hardened hosts.** A filesystem mounted `noexec` under the home (CIS and STIG profiles often
mount `/home` and `/var` so) excludes the home layout; under `/opt` it stops init, naming the
mount. With `fapolicyd` active (its default rules, measured on RHEL 9.8), an untrusted Bun may
not read the TypeScript it runs — fapolicyd types most `.ts` and `.js` files as a language — and
an unprivileged account may not run it at all, whatever its label. The guided install handles
it in two steps:

1. `install.sh` stops before it hands over if fapolicyd denies the one Bun it runs (the staged
   one on a first install, the installed one on a re-run): root must read the installer's code
   before any of the publication host's services exists. It prints the line that trusts that
   Bun, in the instance's own file `/etc/fapolicyd/trust.d/dedalo_init_<instance>`; run it, then
   `install.sh` again. Once init converged, the staged Bun is gone and the installed one is in
   the instance's trust file (step 2): remove `dedalo_init_<instance>` and run
   `fapolicyd-cli --update` (`install.sh` prints that line too).
2. From there the trust is **automatic**. On a host where fapolicyd is installed (running or
   not), `provision apply` writes one trust file per instance,
   `/etc/fapolicyd/trust.d/dedalo_<instance>`, and asks fapolicyd to load it before any of the
   instance's services starts. It also installs the root service
   `dedalo-pubhost-trust-<instance>`, which rewrites that file; the agent may start it and nothing
   else, with no argument. It does so after every release install (before the new release is
   tested) and before every rollback.

The trust file lists, one `path size sha256` line each, every regular file of:

- the site's Bun (`bun_bin`) and the agent's code (`agent_dir`);
- the map renderer's Bun on an nginx host with the shared media map;
- the current and the previous release of each Publication API the instance serves, under its
  state root.

Nothing else can get in: the list is worked out from the instance's declaration, not from
anything the agent sends. Links are never followed and never trusted, and what cannot be checked
is never trusted:

- if the Bun or the agent's code cannot be checked (a link in its place, a file that cannot be
  read, a path with a space), or the file on disk is not one the provisioner wrote, nothing is
  updated and the previous file stays;
- a release that cannot be checked (a hard-linked file, a path with a space, a `current` link
  that names no release) is left out and named. The agent then refuses to run it
  (`trust_failed`), and `provision check` reports it as drift.

The service records each run in `/etc/dedalo_publication_host/<instance>/fapolicyd_trust.json`,
and the agent's status reports it.

init's fapolicyd items only check that this can work:

- `host.fapolicyd` stops init when fapolicyd's `trust` setting lacks the `file` source (it would
  never read `trust.d`), or when `/etc/fapolicyd/fapolicyd.conf` cannot be read.
- `host.fapolicyd_integrity` warns when `integrity` is `none` (fapolicyd's default) or `size`. A
  trusted file that is changed later and keeps its path (or its size) would still run. With
  `integrity = sha256`, fapolicyd hashes a trusted file when it is opened and refuses it after any
  change.
- `host.fapolicyd_mounts` is right with `allow_filesystem_mark = 0`, fapolicyd's default.
  fapolicyd then watches mounts, not filesystems, and never sees what a service with its own
  mount namespace opens: the agent, v2, the trust service and the web server run unchecked by it
  (measured, RHEL 9.8). Keep it so. With `allow_filesystem_mark = 1` fapolicyd checks the
  sandboxed web server too, and denies it every untrusted language file it serves: the work
  system's published client (`.js`) answered *403 Forbidden* (measured, RHEL 10.2). init warns
  when it finds `1` and prints the lines that set it back.
- `host.fapolicyd_work` checks the work system on the same machine (see the next section).

The integrity warning prints the commands; it changes fapolicyd for every program on the host,
so the choice is yours:

```bash
# publication host, as root (recommended)
grep -qE '^[[:space:]]*integrity[[:space:]]*=' /etc/fapolicyd/fapolicyd.conf && sed -i -E 's/^[[:space:]]*integrity[[:space:]]*=.*/integrity = sha256/' /etc/fapolicyd/fapolicyd.conf || echo 'integrity = sha256' >> /etc/fapolicyd/fapolicyd.conf
systemctl try-restart fapolicyd
```

fapolicyd only checks programs and the files it types as a language (most `.ts` and `.js`
files); a file it types as plain text is never checked at all, trusted or not (measured, RHEL
9.8). The v1 API (PHP-FPM, a trusted program) answers under fapolicyd without anything of its own
(measured, RHEL 9.8). A trust file named `dedalo`, left by the hand-run lines of an earlier
version of this guide or by an earlier `install.sh`, is no longer needed: remove it, then run
`fapolicyd-cli --update`.

The instance's trust file also lists its polkit rule (`/etc/polkit-1/rules.d/60-dedalo-publication-host-<instance>.rules`),
by the bytes `apply` writes. polkitd reads its rules as JavaScript, a language fapolicyd checks,
and with `allow_filesystem_mark = 1` fapolicyd also checks the sandboxed `polkit.service`: an
untrusted rules file then fails to load, and every reload the agent asks for answers
*Interactive authentication required*. The distribution's own rules (`/usr/share/polkit-1/rules.d/`, and
`/etc/polkit-1/rules.d/49-polkit-pkla-compat.rules`) are not in fapolicyd's rpm trust, so with
that setting they stop loading too, at polkit's next reload, for every program on the host
(measured, RHEL 10.2: `journalctl -u polkit` shows *Error loading script* for each). That is a
host-wide consequence of the setting, not of Dédalo, and one more reason to keep
`allow_filesystem_mark = 0`. If your host needs `1` for its own reasons, trust the rules it
relies on:

```bash
# publication host, as root
fapolicyd-cli --file add /usr/share/polkit-1/rules.d/ --trust-file polkit_rules
fapolicyd-cli --file add /etc/polkit-1/rules.d/49-polkit-pkla-compat.rules --trust-file polkit_rules
fapolicyd-cli --update && systemctl restart polkit
journalctl -u polkit -n 20 --no-pager    # no "Error loading script" line
```
Uninstall fapolicyd, and the next `provision apply` removes the service and the trust file.

### The work system under fapolicyd

The work system's Bun is an interpreter: it reads its own code, every dependency and its package
cache, all of them files fapolicyd types as a language, and its service account is unprivileged.
With fapolicyd's default rules every one of them is denied (*Operation not permitted*, `EPERM`):
measured on RHEL 10.2, the work system's install failed at its first `bun install`, the panel's
dependency step failed copying its first package, and init's pairing failed reading
`scripts/publication_host_pair.ts`. Trusting the files one by one does not work: the work tree
alone is some 35 000 files, which overflowed fapolicyd's trust database (`MDB_MAP_FULL`), and
every update would need it again.

Dédalo writes a **rule file** instead, one per purpose, under `/etc/fapolicyd/rules.d/`. It names
directories, never files, and adds nothing to the trust database:

- `allow perm=execute all : dir=<runtime directory>/` lets any account run the Bun under that
  root-owned directory;
- `allow perm=open dir=<runtime directory>/ : dir=<tree>/` lets that Bun open the Dédalo tree.

Nothing else gains anything; every other program stays under the host's own rules. The files are
named `40-dedalo-<name>.rules`. fapolicyd obeys the first rule that matches, so the name decides:
these files are read after `40-bad-elf.rules` and before every rule that denies, including
`41-shared-obj.rules`, which denies every program an untrusted shared library. A package with a
native library (the installer's own screen has one) needs that: measured on RHEL 10.2, a rule
file read after `41-shared-obj.rules` left `bun install` failing on that one package. The
library is opened only by the Bun under the root-owned directory, and only inside the named
trees.
Each starts with the line `# dedalo-fapolicyd-rules: <name>`; a file of that name without it is
yours, and Dédalo never replaces it.

- The installer's bootstrap (`install.sh`, run as root) writes `40-dedalo-installer.rules` for its
  own Bun under `/var/lib/dedalo-install`, then restarts fapolicyd. Run as another account it
  stops and asks to be run as root: that account's Bun is under its own cache, and no rule is
  ever written for a directory an unprivileged account can write (see below).
- The work system's production install writes `40-dedalo-instance-<instance>.rules`: the Bun
  under `/opt/dedalo/bun` may open the install folder and `/srv/dedalo/<instance>`. `--abort`
  removes it.
- On a one-machine host, init's `host.fapolicyd_work` checks that one of these files lets the
  work system's Bun run and open its checkout. When none does, it prints the commands that write
  `40-dedalo-work-<account>.rules`; run them as root before the pairing. There is one file per
  account: it holds the Bun directory and the checkout of every work system that account runs.

**The Bun directory must be root's alone.** The first rule lets *every* account run *any* program
found under the runtime directory. An account that can write there, or rename a directory above
it, could run whatever it likes past fapolicyd. So a rule is written or printed only when the
directory and every directory above it, up to `/`, is owned by root, not writable by group or
others, and not a symbolic link. Otherwise:

- init prints no command for that Bun (one under `~/.bun/bin`, say). It names the directory that
  is not root's and asks you to install Bun under `/opt/dedalo/bun/<version>/` (root-owned,
  `0755`: the layout the Dédalo installer uses), point the work system's service at it, and run
  init again;
- the production install stops at its runtime step and names the directory; `chown root` and
  `chmod go-w` it, then resume;
- the bootstrap stops, as root, when its cache is not root's alone.

A dependency install or a pairing that fails with `EPERM` while fapolicyd runs is named as
fapolicyd, with the file to write, not as a network problem. To see what fapolicyd denied:
`journalctl -u fapolicyd`; to check the compiled rules: `fagenrules --check`.

## EL 8 is not supported

**EL 8 is not supported.** It ships systemd 239 and kernel 4.18: the units need systemd 247
(`LoadCredential=` delivers the agent's token, `ProtectProc=` hides other processes), and Bun
documents kernel 5.1 or newer. `install.sh` refuses EL 8 (and any kernel below 5.1) before it
downloads Bun, and `provision apply` refuses its systemd. Upgrade the host to RHEL, Rocky or
Alma 9 or 10.
