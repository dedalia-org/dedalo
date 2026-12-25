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
apply` registers the file contexts of the instance's own paths, then relabels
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
| `/var/lib/dedalo_publication_host/_host/api_v2/museum_org` | `a` | `dedalo_publication_v2_t` | the v2 releases: systemd reads the release links to start v2; httpd may not read them under any boolean. The type comes from the publication host's own policy module (below) |
| `/run/dedalo_publication_v2/museum_org` | `a` | `dedalo_publication_v2_run_t` | v2's socket and the directories systemd creates for it at each start: httpd may pass through, write to the socket and connect to v2, and nothing else. The type comes from the policy module (below). RHEL 9 lists this rule as `/var/run/dedalo_publication_v2/museum_org`: its policy treats `/run` as another name for `/var/run` and takes a rule under that name only; RHEL 10 lists it as written here |
| `/home/museum.org/dedalo/rules` | `a` | `httpd_config_t` | the media rules, included by the web server |
| `/home/museum.org/host_agent` | `a` | `usr_t` | the agent's code (no secret) |
| `/home/museum.org/.bun/bin` | `a` | `usr_t` | the site's Bun directory |
| `/home/museum.org/.bun/bin/bun` | `f` | `bin_t` | systemd may start it |
| `/var/lib/dedalo_publication_host/_host/runtime/museum_org` | `a` | `usr_t` | root's own copy of the agent's code and the site's Bun, which the agent and the Publication API v2 run |
| `/var/lib/dedalo_publication_host/_host/runtime/museum_org/[0-9a-f]{64}/bun` | `f` | `bin_t` | its Bun, in each version of the copy (`current` points at the one in use): systemd may start it |
| `/var/lib/dedalo_publication_host/_host/audit_rotator/museum_org` | `a` | `usr_t` | root's own copy of the audit rotator, which the hourly audit-rotate unit runs: never the site's agent or Bun |
| `/var/lib/dedalo_publication_host/_host/audit_rotator/museum_org/[0-9a-f]{64}/bun` | `f` | `bin_t` | its Bun, in each version of the copy (`current` points at the one in use): systemd may start it |
| `/var/lib/dedalo_publication_host/_host/rules_applier/museum_org` | `a` | `usr_t` | root's own copy of the rules applier, which the root rules-apply oneshot unit runs: never the site's agent or Bun |
| `/var/lib/dedalo_publication_host/_host/rules_applier/museum_org/[0-9a-f]{64}/bun` | `f` | `bin_t` | its Bun, in each version of the copy (`current` points at the one in use): systemd may start it |
| `/var/lib/dedalo_publication_host/museum_org/v1/tmp` | `a` | `httpd_sys_rw_content_t` | v1 only: the v1 pool's temporary files |
| `/var/lib/dedalo_publication_host/museum_org/v1/log` | `a` | `httpd_log_t` | v1 only: the v1 pool's error log |
| `/srv/dedalo/media` | `a` | `httpd_sys_content_t` | copy mode on a local filesystem; shared mode only when you choose to label it at `selinux.media_access`, which init records as `media.selinux_label: true` in the declaration (remove it and the next `apply` unregisters the rule) |
| `/var/lib/dedalo_publication_host/_host/nginx_map` | `a` | `httpd_config_t` | nginx: the host-wide media map |
| `/var/lib/dedalo_publication_host/_host/map_renderer` | `a` | `usr_t` | nginx: the root map renderer's code |
| `/var/lib/dedalo_publication_host/_host/map_renderer/[0-9a-f]{64}/bun` | `f` | `bin_t` | nginx: its Bun, in each version of the copy (`current` points at the one in use) |

`-f d` is the directory alone; `a` a whole subtree. The site's web server logs need no rule of
ours: `/var/log/httpd/museum.org` and `/var/log/nginx/museum.org` are `httpd_log_t` by the
policy's own `/var/log/httpd(/.*)?` and `/var/log/nginx(/.*)?` rules. Everything else keeps a type `httpd_t`
cannot read: the v2 releases and the audit log above all. **Two files are not protected by SELinux,
only by their owner and mode.** The v2 configuration, `/etc/dedalo_publication_host/<instance>/v2.env`,
holds the v2 API's database password and has the type of everything under `/etc`, `etc_t`, which
`httpd_t` can read: keep it `root:root 0600`. The v1 configuration must be readable by `httpd_t`
(the v1 pool reads it): it is `museum_org_v1`, `0400`. Check both after restoring a backup or editing by hand. v2 has no port: it listens on its own unix
socket, `/run/dedalo_publication_v2/<instance>/live/v2.sock`, and a v2 port label an earlier
`provision apply` registered is removed. The server is only given that socket path. Its unit also says
`SocketBindDeny=any`, which has systemd refuse it any network port, but only a systemd built with
`+BPF_FRAMEWORK` does that (`systemctl --version` shows it): the one of RHEL 9 is not, and ignores the
line.

httpd reaches v2 through that socket. Two things let it, and `provision apply` sets up both:

- **The socket's group.** Each instance has its own group, `museum_org_v2sock`. Only the web
  server's account (`apache` or `nginx`) and the agent are in it. `provision apply` creates the
  group, adds the web server's account to it, then reloads the web server so its new processes
  pick up the group. No other instance's accounts are ever in it.
- **The socket's SELinux type.** `/run/dedalo_publication_v2/museum_org` and everything under it
  get the type `dedalo_publication_v2_run_t`, from the publication host's own policy module
  (below). httpd may pass through those directories, write to the socket file and connect to v2.
  It gets nothing else from this type.

If the v2 API answers 503 on an enforcing host, look for a denial with
`ausearch -m avc -c httpd -ts recent`, and check the socket's type with
`ls -Z /run/dedalo_publication_v2/museum_org/live/`.

## The SELinux policy module

**The SELinux policy module** (both layouts). No type of the distribution's policy fits the v2
tree: systemd must read it to start v2 and httpd must not, and neither the home's own
`user_home_t` nor `/srv`'s `var_t` is readable to systemd. So `provision apply` writes the
publication host's own policy module,
`/var/lib/dedalo_publication_host/_host/dedalo_publication_host.cil` (CIL source, root `0644`,
stamped on its first line like every file the provisioner writes, one for all the instances on
the host), and installs it with `semodule -X 400 -i` before it registers the rule that names its
type. It defines two file types:

| Type | Who may read it | Who may not |
| --- | --- | --- |
| `dedalo_publication_v2_t`, the rule `-f a` on the v2 tree (`/var/lib/dedalo_publication_host/_host/api_v2/museum_org`, in both layouts: releases, the `current` and `scratch` links) | systemd (`init_t`): the units' `WorkingDirectory=`; the v2 service and the agent, which run as `unconfined_service_t` | httpd, nginx and PHP-FPM (`httpd_t`): no rule gives them anything on it; they reach v2 through its socket |
| `dedalo_publication_v2_run_t`, the rule `-f a` on `/run/dedalo_publication_v2/museum_org`, which holds v2's socket | systemd creates and removes the directories at each v2 start and stop. httpd (`httpd_t`) may pass through them, write to the socket file, and connect to the v2 service (`unconfined_service_t`) through it | everything else |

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
| `httpd_can_network_relay` | no longer asked: the v2 proxy goes to a unix socket, which this boolean does not govern | connect to the web ports, `http_port_t` included |
| `httpd_can_network_connect` | no longer asked (as above) | connect to **any** port |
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
it itself, in two steps, and **nothing is done by hand**:

1. `install.sh` probes, before it hands over, whether fapolicyd lets the Bun it staged read the
   installer's code. If not, it writes one rule file of the instance's own,
   `/etc/fapolicyd/rules.d/40-dedalo-pubhost-init-<instance>.rules`, has fapolicyd read it with
   `fagenrules --load`, probes again and goes on. fapolicyd keeps running throughout: it is
   never stopped, so the host is never left unchecked. Only where the reload does not work
   (`fagenrules` missing or failing, or fapolicyd not showing within 5 seconds that it read the
   file) does `install.sh` restart fapolicyd instead, and it prints a line saying so and why.
   Every other change to the file (putting it back, removing it) is read the same way. The file lets the Bun under the stage directory run and open
   every file: the guided install is run by root and reads the host it configures. That
   directory is root's, mode `0700`, all the way up from `/`, so no other account reaches that
   Bun; `install.sh` checks it and writes nothing otherwise. No file is added to fapolicyd's
   trust database. The file is for that one run: init removes it as the run ends, however it
   ends — converged, stopped by a refusal or a failed step, Ctrl-C at any question, or the
   listing of the questions (`--questions`) — and has fapolicyd read its rules again
   (`fagenrules --load`); its last line says so. The next `sh install.sh` writes it again. A
   converged run also removes the stage. While init installs the site's Bun it rewrites the same
   file, so the Bun it unpacks (in `bun_extract/`, beside the stage, also `0700`) and the Bun at
   its final place (only to run: its version is checked there) can run before the instance's own
   rule file exists; fapolicyd reads it (`fagenrules --load`, the same fallback) before either runs. That place must be
   root's all the way up and hold only Bun, as step 2 requires too. A re-run uses
   the installed Bun, which runs by the instance's rule file (step 2), never by this one. If
   fapolicyd denies that Bun on a re-run, `install.sh` looks at the instance's rule file. When
   the file is there, fapolicyd had not loaded it: `install.sh` has fapolicyd read it (the same
   reload), checks again and goes on. When it is not there, `install.sh` stops and tells you to run it with the
   kit, because only the run that brings its own Bun can write that file.
   The kept copy's `apply` passes the same check. Its `check` changes nothing: when fapolicyd denies the
   Bun, it stops and says which of the two to run.
2. Nothing is trusted file by file. On a host where
   fapolicyd is installed (running or not), `provision apply` writes one rule file per instance,
   `/etc/fapolicyd/rules.d/40-dedalo-pubhost-<instance>.rules`, and has fapolicyd read it
   (`fagenrules --load`) before any of the instance's services starts. A run that stopped
   before that load, or whose load failed, leaves the file written and not loaded: the next run
   loads it, although the file itself needs no change.

The rule file names directories, never files, and adds nothing to fapolicyd's trust database:

```text
allow perm=execute all : dir=<the directory of the site's Bun>/
allow perm=open dir=<that directory>/ : dir=<the agent's code>/
allow perm=open dir=<that directory>/ : dir=<state root>/
allow perm=open dir=<that directory>/ : dir=/etc/dedalo_publication_host/<instance>/
allow perm=open dir=<that directory>/ : dir=/var/lib/dedalo_publication_host_init/<instance>/
allow perm=open dir=<that directory>/ : dir=/var/lib/dedalo_publication_host/_host/
allow perm=open dir=<that directory>/ : path=/etc/dedalo_publication_host/<instance>.json
allow perm=open all : dir=<state root>/publication_api/v1/releases/
allow perm=open all : dir=<state root>/publication_api/v1/shared/
allow perm=open all : path=/etc/polkit-1/rules.d/60-dedalo-publication-host-<instance>.rules
```

- The first line lets the site's Bun run. The lines that start with
  `allow perm=open dir=<that directory>/` let that Bun, and no other program, open what is
  Dédalo's on this host: the agent's code, the instance's state, the instance's
  configuration and its declaration, the guided install's own state, and what the instances of this
  host have in common (every release of the Publication API v2 is in it). They name
  *directories*, so a release you push tomorrow is already covered: a push changes nothing
  under `/etc/fapolicyd` and asks root for nothing.
- The same lines are written for root's own copies of Bun under
  `/var/lib/dedalo_publication_host/_host/`: the runtime copy (`runtime/<instance>/`), which the
  agent and the Publication API v2 run, and the audit rotator's copy.
- The site's Bun itself runs the guided install when you run it again, and `provision`. This file is all that lets it open a file fapolicyd types as a language, wherever the
  file is, so every directory of Dédalo's that it reads is named. The guided install keeps a
  PHP sample under `/var/lib/dedalo_publication_host_init/<instance>/kept/`, for instance.
- The two lines that name `publication_api/v1` are there only when the instance serves the
  Publication API v1. A v1 release is PHP, and it loads the instance's configuration from
  `shared/`. Both are read by PHP-FPM, by the syntax check and by the web server, not by Bun,
  so every program may open them. An interpreter that opens a script there runs it, which is
  how PHP is served. No line lets a program file of these directories be executed.
- The last line lets polkit read the instance's own rule (see below).
- On an nginx host with the shared media map, the map renderer's directory gets an execute
  line of its own and the same lines after it.

The directory of the site's Bun, and every directory above it, must be owned by root and closed
to group and others; `provision apply` refuses otherwise, because the first line lets every
account run any program under it. For the same reason that directory must hold Bun alone
(`bun`, and `bunx` when Bun's own installer put it there). A `bun_bin` declared in a directory
shared with other programs, such as `/usr/local/bin/bun`, is refused, and the message names
what else is there. Install Bun in a directory of its own, for instance
`/opt/dedalo/bun/<version>/`, and declare that path.

The file starts with the line `# dedalo-fapolicyd-rules: pubhost-<instance>`. A file of that name
without it is yours: `provision apply` stops and never replaces it. Owned by `root:root` or by
`root:fapolicyd` (the group fapolicyd's package gives its own files), mode `0644`, is right
either way.

!!! note "Why a rule file and not trust entries"
    Earlier versions trusted every file of every release, one line each, in
    `/etc/fapolicyd/trust.d/dedalo_<instance>`, rewritten by a root service at every push. One
    Publication API v2 release is about 40 000 files with its dependencies. That overflowed
    fapolicyd's trust database at its default size (`MDB_MAP_FULL` in `journalctl -u fapolicyd`),
    and the first push of a new host was refused (`trust_failed`). A trust entry carries a hash
    and a rule does not, but the releases are written only by the agent's own account, the same
    account that asked for them to be trusted.

**Upgrading a host that has the trust file.** Run the guided install again. `provision apply`
writes the rule file and loads it, then removes what the earlier version left:
`/etc/fapolicyd/trust.d/dedalo_<instance>`, the service `dedalo-pubhost-trust-<instance>` and its
record `fapolicyd_trust.json`, and runs `fapolicyd-cli --update` so that fapolicyd forgets the
entries. It removes the trust file only when it is the one the provisioner wrote, unedited; an
edited file stops the run and stays where it is, for you to move aside. If you raised
`db_max_size` in `/etc/fapolicyd/fapolicyd.conf` to get a push through, you can set it back.

**When fapolicyd still denies a release.** Before a release runs, the agent opens one of its
files. If fapolicyd denies it, the push is refused with `fapolicyd_denied`, and the message names
the file and the rule file. The rule file is then missing, was never loaded, or a rule of your
own that fapolicyd reads earlier (a file in `/etc/fapolicyd/rules.d/` that sorts before
`40-dedalo-`) denies first:

```bash
# publication host, as root
fapolicyd-cli --list                          # the rules, in the order fapolicyd obeys them
ausearch -m fanotify -ts recent               # what was denied, and by which rule
journalctl -u fapolicyd -n 50 --no-pager
```

Running the guided install again rewrites the file and loads it.

init's fapolicyd items:

- `host.fapolicyd` says that fapolicyd is installed and names the rule file. It never stops
  init. fapolicyd's `trust` sources and its `integrity` mode concern trusted files only, so
  init no longer asks about either.
- `host.fapolicyd_mounts` is right with `allow_filesystem_mark = 0`, fapolicyd's default.
  fapolicyd then watches mounts, not filesystems, and never sees what a service with its own
  mount namespace opens: the agent, v2 and the web server run unchecked by it (measured, RHEL
  9.8). Keep it so. With `allow_filesystem_mark = 1` fapolicyd checks the
  sandboxed web server too, and denies it every untrusted language file it serves: the work
  system's published client (`.js`) answered *403 Forbidden* (measured, RHEL 10.2). init warns
  when it finds `1` and prints the lines that set it back.
- `host.fapolicyd_work` checks the work system on the same machine (see the next section).

fapolicyd only checks programs, shared libraries and the files it types as a language (most
`.ts` and `.js` files); a file it types as plain text is never checked at all (measured, RHEL
9.8). A trust file named `dedalo`, left by the hand-run lines of an earlier
version of this guide or by an earlier `install.sh`, is no longer needed: remove it, then run
`fapolicyd-cli --update`.

The rule file names the instance's polkit rule
(`/etc/polkit-1/rules.d/60-dedalo-publication-host-<instance>.rules`) because polkitd reads its
rules as JavaScript, a language fapolicyd checks. With `allow_filesystem_mark = 1` fapolicyd also
checks the sandboxed `polkit.service`: a rules file it may not open fails to load, and every
reload the agent asks for answers *Interactive authentication required*. `provision apply`
restarts polkit after it loads the rule file, so the rule is read again. The distribution's own
rules (`/usr/share/polkit-1/rules.d/`, and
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
Uninstall fapolicyd, and the next `provision apply` removes the rule file.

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
  own Bun under `/var/lib/dedalo-install`, then has fapolicyd read it with `fagenrules --load`
  (fapolicyd keeps running) and checks that its Bun may now read the installer's code. It removes
  the file again the same way when the installer ends. Only where that does not work does it
  restart fapolicyd instead, and it prints a line saying so and why. Run as another account it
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

**And it must hold that Bun alone.** The rule names the directory whole, so a Bun in a directory
shared with other programs (`/usr/local/bin/bun`) would let every account run all of them. init
lists the directory first: when it holds anything but `bun` and `bunx`, or cannot be listed, it
prints no command for that Bun, names what else is there, and asks you to install Bun under
`/opt/dedalo/bun/<version>/` as above. The publication host's own rule and the guided install's
Bun are held to the same two rules.

A dependency install or a pairing that fails with `EPERM` while fapolicyd runs is named as
fapolicyd, with the file to write, not as a network problem. To see what fapolicyd denied:
`journalctl -u fapolicyd`; to check the compiled rules: `fagenrules --check`.

## EL 8 is not supported

**EL 8 is not supported.** It ships systemd 239 and kernel 4.18: the units need systemd 249
(`LoadCredential=` delivers the agent's token, `ProtectProc=` hides other processes), and Bun
documents kernel 5.1 or newer. `install.sh` refuses EL 8 (and any kernel below 5.1) before it
downloads Bun, and `provision apply` refuses its systemd. Upgrade the host to RHEL, Rocky or
Alma 9 or 10.
