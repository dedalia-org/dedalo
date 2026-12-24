# How a publication host fits together

> See also: [Publication host agent](publication_host.md) · [One machine](publication_host_one_machine.md) · [Two machines](publication_host_two_machines.md) · [Manual install](publication_host_manual.md)

The accounts, the socket and its group, the directories and the two layouts of a
publication host, and what its agent may and may not do. The install paths link here
instead of repeating it. A *step N* named on this page is a step of the [manual install](publication_host_manual.md).

## Who owns and runs what

The whole page follows one example site. Replace these names with your own:

| Example | What it is |
| --- | --- |
| `museum.org`, `www.museum.org` | the site, and the website's hostname |
| `dedalo.museum.org` | the work system |
| `/home/museum.org` | the site's home directory on the publication host |
| `museum_org` | the instance: the agent's name for this site, also used as the paired name |
| `museum_site` | the website's own user (its files, its PHP-FPM pool, its SFTP login): Dédalo never runs as it |
| `museum_org_v1` | **(v1 only)** the Publication API v1's user: it runs v1's own PHP-FPM pool, `dedalo_museum_org_v1` |
| `museum_org_agent` | the agent's own user |
| `museum_org_api` | the Publication API v2's user and group |
| `dedalo-publication-api-v2-museum_org`, `/run/dedalo_publication_v2/museum_org/live/v2.sock` | the v2 service and its unix socket (no TCP port) |
| `museum_org_v2sock` | the group of v2's socket: the web server's account and the agent, nobody else. `provision apply` creates it |
| `dedalo`, `/opt/dedalo/master_dedalo`, `/opt/dedalo/.bun/bin/bun`, `/opt/dedalo/private` | the user that runs Dédalo, its checkout, its pinned Bun and its private directory ([the single-instance layout](manual_install.md#the-single-unit-set)) |
| `/srv/dedalo/media` | the work system's media directory |

**The machines.** The *work host* runs Dédalo. The *publication host* runs the website, the
Publication API v2 (and, when declared, v1), and the agent. On one machine, both names mean the same server:
every step still says which role the command plays.

**The accounts.** Every account has one job, and the reason for each one is a trust reason:

| Machine | Account | Runs, or owns | Why it is separate |
| --- | --- | --- | --- |
| publication host | `root` | runs `provision`; owns the declarations, `/etc/dedalo_publication_host/`, `/home/museum.org`, `host_agent/`, `.bun/` and the state root | whoever could replace one of these would control code that root runs, and the agent's polkit grant |
| publication host | `museum_org_agent` | runs the agent service; holds the token, the TLS server key and the polkit grant | it never runs code the work system pushed. It only **reads** its own code, never owns it |
| publication host | `museum_org_v1` **(v1 only)** | runs the v1 API in its own PHP-FPM pool (`v1.user`); owns the v1 configuration | it is the only account that can read the v1 configuration, which holds the site's database credentials. Never the web server's user, never the website's own pool: a flaw in the website's PHP cannot read it |
| publication host | `museum_site` | the website: owns `httpdocs/` and runs the website's own pool, as before | Dédalo changes nothing about it |
| publication host | `museum_org_api` (user and group) | runs the v2 service and the scratch copy that tests each new v2 release | pushed v2 code runs here, never as the agent. It reads neither its configuration file `v2.env` (systemd does, as root) nor the agent's token |
| publication host | `www-data` | the web server's user and group, shared by every site's pool (`apache` or `nginx` on RHEL) | because every pool shares it, a group permission on a secret would let every site read it |
| publication host | `dedalo_pubhost` (group) | every agent of the host, through its service | on nginx, the shared media map's contributions (the host-wide locks are root's alone): no account is ever added to it |
| work host | `dedalo` | runs Dédalo, owns its private directory, runs the pairing command | the work system stores the host's token and certificates as its own private files |

On one machine, the agent's service runs as `User=museum_org_agent` with `Group=` the
declaration's `engine_group`. Its runtime directory (`0750`) and its socket (`0660`) carry that
group, so every account in it can open the socket and give orders to the agent. The group must
therefore hold the account that runs Dédalo and nobody else (see `engine_group` in step 2).

The account's own group is usually not that group: the work system's installer puts the web
server's account in it. So the account gets a second group only for this, named after it:
`dedalo_pubagent` for the account `dedalo`. The panel proposes that name, and `provision init`
asks before it creates the group, adds `dedalo` to it and restarts Dédalo (a program that was
already running does not get a new group until it is started again). No other account and no
other group changes; the web server's account stays where it is.

`check` (step 4) refuses an `engine_group` that is certainly wrong: the agent's own group,
`museum_org_v1`'s or `museum_org_api`'s primary group, the v2 group itself, or a group one of
those three accounts is a member of. It cannot prove
the right one, because the declaration never names the work system's account: step 7's
request through the socket, made as `dedalo`, is that proof.

**The directories.** The agent runs as `museum_org_agent`, never as root, so it must be able
to traverse `/home/museum.org`, down to its state root. `host_agent/` and `.bun/` are only the
**sources**: root reads them, and `apply` copies them into a directory of root's outside the
home. The agent and `museum_org_api` run that copy, never the sources, so a `host_agent/` that
only root can read is fine, and a new Bun or new agent code runs only after the next `apply`.
All three service accounts must traverse every directory above the state root, the agent and
`museum_org_api` also every directory above root's copy, and the agent must read and execute
PHP **(v1 only)**. `check` (step 4) tests each of these with the groups each service actually runs with,
and refuses the plan when one is missing, naming the account, the path and the `chmod` that
fixes it, instead of letting a service fail later with *Permission denied*.

| Path | Owner and mode | Created by | Why |
| --- | --- | --- | --- |
| `/etc/dedalo_publication_host/` | `root:root 0755` | you (step 2) | the declarations and every instance's secrets live here |
| `/etc/dedalo_publication_host/museum_org.json` | `root:root 0644` | you (step 2) | root grants permissions from it |
| `/etc/dedalo_publication_host/museum_org/credentials/SERVICE_TOKEN` | `root:root 0600`, in a `0700` directory | `apply` | the bearer token; systemd hands it to the agent |
| `/etc/dedalo_publication_host/museum_org/engine.env.fragment` | `root:root 0644` | `apply` | what the work system needs to pair; it holds no token |
| `/etc/dedalo_publication_host/museum_org/engine_bundle/` | `root:root 0700` | `apply` | two machines: the work system's client certificate and key |
| `/home/museum.org` | `root:root 0755` (`0751` at least) | you (step 0) | the agent must traverse it; Ubuntu creates homes `0750` |
| `/home/museum.org/httpdocs` | `museum_site:www-data 0750` | you (step 0) | the website, as before |
| `/home/museum.org/.bun/bin/bun` | `root:root 0755` | you (step 1) | the site's own Bun: `provision` runs with it, and `apply` copies it for the agent and the v2 API |
| `/home/museum.org/host_agent/` | `root:root`, `u=rwX,go=rX` | you (step 1) | the agent's code: root runs `provision` from it, and `apply` copies it for the agent |
| `/var/lib/dedalo_publication_host/_host/runtime/museum_org/` | `root:root 0755` | `apply` | root's copy of that code and that Bun, and what the agent and the v2 API really run |
| `/home/museum.org/dedalo/` (the state root) | `root:root 0755` | `apply` | the API v1 releases, the media rules and the audit log |
| `…/dedalo/publication_api/v1/shared/` **(v1 only)** | `root:root 0711` | `apply` | `museum_org_v1` reaches its file by name but cannot list or change the directory |
| `/var/lib/dedalo_publication_host/museum_org/v1/` **(v1 only)** | `root:root 0711`; its `tmp/` and `log/` `museum_org_v1 0700` | `apply` | the v1 pool's temporary files and error log, outside the state root |
| `/etc/dedalo_publication_host/museum_org/web.apache.conf` | `root:root 0644` | `apply` | the site's Dédalo lines (media rules, v2 and, when declared, v1): the vhost includes it (step 9) |
| `/etc/php/8.3/fpm/pool.d/dedalo_museum_org_v1.conf` **(v1 only)** | `root:root 0644` | `apply` | the v1 API's own PHP-FPM pool |
| `/etc/dedalo_publication_host/museum_org/v2.env` | `root:root 0600` | you or the guided install | the settings of the v2 API, outside the home: systemd reads them for the v2 service, no other account can. The agent only sees that the file exists |
| `/var/lib/dedalo_publication_host/_host/api_v2/museum_org/` | `root:root 0755`; its `releases/`, `staging/` and `links/` the agent's | `apply` | the v2 API releases, outside the home: the v2 service is always restarted, so the site's account must not be able to replace what it runs |
| `/var/log/apache2/museum.org/` | `root:root 0755` | `apply` (home layout) | the site's web server logs, **outside the home**: the web server opens them as root. RHEL: `/var/log/httpd/museum.org/`; nginx: `/var/log/nginx/museum.org/` |
| `/etc/logrotate.d/dedalo_museum_org_web` | `root:root 0644` | `apply` (home layout) | rotates that directory: the distribution's own logrotate files reach only `/var/log/apache2/*.log`, one level |
| `/etc/logrotate.d/dedalo_museum_org_v1` **(v1 only)** | `root:root 0644` | `apply` (every site with v1) | rotates the v1 pool's own error log in `/var/lib/dedalo_publication_host/museum_org/v1/log/`, as `museum_org_v1` (the directory is that account's) |
| `/home/museum.org/logs/php/` | `museum_site 0700`, in a `root:root 0711` `logs/` | you (step 0), optional | the website's own PHP error log, if you keep it in the home: its own pool writes it. Nothing of Dédalo's logs here |
| `/run/dedalo_publication_host/museum_org/` | `museum_org_agent:dedalo_pubagent 0750`, `agent.sock` `0660` | systemd and the agent, at start | one machine: only the work system can connect |

## What it does, and what it never does

The agent answers a fixed list of requests. There is no "run a command", no shell, and no
request that names a file outside the agent's own directories and the copy media root.

| Request | What happens on the publication host |
| --- | --- |
| status | reports the agent and API versions, which APIs the host serves (v2, and v1 when declared), the installed releases, the applied media-rule hash, the media mount and free disk |
| media probe | checks that the media mount is present, read-only and readable |
| apply media rules | hands the include to a root service (`dedalo-pubhost-rules-<instance>`), which checks it again, installs it, runs the web server's configuration test and reloads; if the test fails, the previous include is put back and nothing is reloaded. If the web server stops at the reload although the test passed, the previous include is put back and the service restarts the web server, with every site it serves |
| install an API release | unpacks a release of Publication API v1 or v2, checks it, switches to it. **v2:** tested in a scratch copy of the v2 service first, then switched; if it is unhealthy after the switch, the previous release is put back. **v1:** every PHP file is linted (`php -l`) and the shared configuration linked, then switched; v1 has no health check. A v2-only host refuses a v1 release (`api_not_served`) without reading it |
| roll back an API release | switches back to the previous release |
| copy media: put, delete, mark, list | copy mode only: the path is relative and confined under the copy media root |

Every change is written to the agent's append-only audit log, with who asked for it and
the before and after state.

## How the work system reaches it

```mermaid
flowchart LR
    W[Work system<br/>engine] -->|mTLS, private port<br/>firewalled to the work host| A[Agent]
    A --> R[Web-server include]
    A --> P[Publication API<br/>releases]
    A -.->|"reads (shared) or writes (copy)"| M[(Published media)]
    X[Internet] -->|443| WEB[Website + APIs]
    X -. no route .-> A
```

- **Direction is one way.** The work system connects to the publication host. The
  publication host never connects back, and holds no address or password of the work
  system. Make the firewall say the same thing.
- **Two machines: mutual TLS.** The provisioner creates a private certificate authority
  on the publication host. It issues the agent's server certificate and **one** client
  certificate for the work system, and the agent accepts only certificates its own
  authority issued (see [Revoking a leaked engine bundle](publication_host_operations.md#revoking-a-leaked-engine-bundle)).
  If its certificate, key or client-certificate authority file is missing, unreadable or
  not a PEM file of the right type, or the key is accessible to others, the agent refuses
  to start rather than serve unverified. Put the port on a private interface, firewalled
  to the work host's address. A WireGuard tunnel underneath is recommended as an extra
  layer. Neither init nor `provision` opens a port: on RHEL, Rocky and Alma, firewalld
  blocks the agent's port until you allow it, and pairing then answers *unreachable*.
  Allow the work host's address only: [the firewall rule](publication_host_two_machines.md#the-firewall).
- **One machine: a local socket.** The agent listens on a unix socket that only the
  group of the account that runs Dédalo can open (`engine_group`, step 2). Nothing listens on the network.
- **Never plain, unencrypted TCP.** The agent has exactly two ways to listen, the two above.
- **And a shared secret.** Every request except the health check carries a bearer token
  of at least 32 characters. The health check publishes a **pairing fingerprint**
  computed from the instance name and the token, so both sides can prove they mean the
  same host. A wrong instance name and a wrong token look exactly alike from outside.

## Its only privilege

The agent never gets a root shell. It runs as its own user and writes only under its own
directories. It has no `sudo` rule and its service cannot gain privileges. The provisioner
grants it exactly one thing:

| Grant | Allows | Why |
| --- | --- | --- |
| a polkit rule | starting `dedalo-pubhost-rules-<instance>`, the root service that applies media rules; restarting and stopping the Publication API v2 unit (it stops it only when the first release it installs fails its health check), starting and stopping a scratch copy of the v2 unit in one of the instance's four slots, each with its own socket; on nginx with the shared media map (step 9), starting `dedalo-pubhost-map`, the root service that renders that map | applying rules, testing and switching v2 releases need them |

The rules service runs a copy of the code that only root can change, kept under
`/var/lib/dedalo_publication_host/_host/rules_applier/`. It tests the web server's configuration
(`apache2ctl -t`, `apachectl -t` or `nginx -t`: the test must read TLS keys only root can read) and
reloads the web server; the agent can start it, and nothing more.

On one machine on Apache, when the media are served by the work system's own backend
([Media on Apache](publication_host_one_machine.md#media-through-the-work-backend)), the rules
service tests that backend's configuration instead
(`apache2 -t -f /etc/apache2/dedalo/<instance>/backend.conf`, `httpd` on RHEL), as the backend's
own account, and reloads `dedalo-web@<instance>`. The site's Apache stays provision's alone.

The grant does not let the work system reach root through the agent:

- The media rules are checked against a closed list of web server directives, by the agent and again
  by the root service, before the configuration test reads them. They cannot load a module, include
  another file, start a piped log or name a path outside the media directory.
- A new API v2 release is tested in that scratch copy of the v2 unit, as the v2 user. It
  never runs as the agent's user, which holds the grant, the TLS key and the token.

!!! warning "The work system is trusted completely"
    Installing an API release runs code the work system sent. If the work system is
    compromised, the publication host is too. The reverse is not true: a compromised
    publication host gives no access to the work system. The agent checks the **shape** of
    what it receives (a checksum, a strict archive format, files that stay inside their
    directory, the closed list of media-rule directives), not whether the work system
    *meant* it. Protect the work system
    accordingly, and keep the publication host's port closed to everything else.

## The site's home, or the system directories

By default (`"layout": "home"`) everything Dédalo installs for the site lives in its home
directory, as in the [manual install](publication_host_manual.md#lay-out-each-site-in-its-home-directory):

| | `home` (the default) | `system` (the alternative) |
| --- | --- | --- |
| state root | `/home/museum.org/dedalo` | `/srv/dedalo_publication_host/museum_org` |
| agent code | `/home/museum.org/host_agent` | `/opt/dedalo_publication_host/host_agent` |
| the site's Bun | `/home/museum.org/.bun/bin/bun` | `/opt/dedalo_publication_host/bun/bin/bun` |
| the site's web server logs | `/var/log/apache2/museum.org` (RHEL `/var/log/httpd/…`, nginx `/var/log/nginx/…`): never in the home | where your virtual host puts them |
| the v2 API's SELinux type (RHEL, Rocky, Alma) | `dedalo_publication_v2_t`, from the publication host's own policy module ([below](publication_host_rhel.md)) | the same |

If the site's home is not `/home/<domain>` (for example `/home/www/vhosts/museum.org`), init
finds it by itself: when the draft names no home, it takes the directory that holds the
`DocumentRoot` of the site's virtual host (`/home/www/vhosts/museum.org/httpdocs` gives
`/home/www/vhosts/museum.org`), and says so under *the site home* in its report. It does so on
the first install only, and only when that directory is clearly the site's own: inside `/home`,
`/srv` or `/var/www`, not a directory that holds many sites (`/var/www/html`, `/var/www/vhosts`,
`/srv/www`), and with no other site's `DocumentRoot` inside it. A `DocumentRoot` in a system
directory (`/usr/share/nginx/html`, `/usr/local/apache2/htdocs`) says nothing of a home. A
virtual host that serves the same directory under another name is the same site, not another. In
every other case `/home/<domain>` is used and nothing is asked. Once the site is installed, its
home never changes by itself: a later run keeps the home of the existing declaration, wherever
the virtual host serves from. To install somewhere else, set `site.home` in the
declaration, or fill **Site home** in the panel's draft form. It applies to the `home` layout
only; with `system` it is refused. On a first install, init stops when another site is served from
the home you set, and names that site and its file.

Root runs the Bun and the agent code from beneath the home, so the home must belong to root.
A home that does not exist yet is created root's. A home that exists and belongs to another
account is given to root only when you say so: init asks, and the answer **Give … to root** is
confirmed by typing `yes` (`--yes` never does it; `--decide home.root=act` does). It runs:

```bash
chown root:root /home/museum.org && chmod 0755 /home/museum.org
```

What that changes, and init says it again when it proposes it:

- the site's user keeps every file and directory it owns, but can no longer create new entries
  directly in the home, **dotfiles included** (`.bash_history`, `.cache`, `.ssh`): existing ones
  stay writable. `sshd` accepts a root-owned home, so logins still work;
- **the mode widens** when the home was tighter (`useradd` creates homes `0700` on Debian 13,
  RHEL, Rocky and Alma and `0750` on Ubuntu 24.04 and 26.04; on Debian 12 `adduser` creates them
  `0700`, while its `useradd` gives `0755`): with `0755`, every local account, other sites' PHP-FPM users
  included, can list the home and read any file in it that is itself world-readable. init
  names the previous mode and the world-readable files it found;
- an existing `.bun/` or `host_agent/` that root does not own is never taken over: the decision
  is to use `.dedalo_bun/` and `dedalo_host_agent/` beside it, or to fix it by hand.

The home cannot be given to root when it is a symbolic link, when `/home` (or a directory
above it) is not root's or is writable by others, when it is on a network filesystem (`nfs`,
`nfs4`, `cifs`, `smb3`, `autofs`, `fuse.*`) or mounted `noexec`, or when the web server's or
PHP-FPM's service hides `/home` (`ProtectHome=`, `InaccessiblePaths=`, `TemporaryFileSystem=`).
init then offers only `system`, naming the reason. On a host run by a hosting panel (Plesk,
cPanel, ISPConfig, Virtualmin, HestiaCP and the like) init stops: the panel owns the vhosts and
the pools, so follow the manual install with the panel's own tools.
