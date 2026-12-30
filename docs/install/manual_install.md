# Install by hand

> See also: [Production install](production.md) · [Installation hub](index.md) · [Installer reference](installer_reference.md) · [The web server site](reverse_proxy.md) · [Several instances on one host](multi_instance.md) · [Troubleshooting](troubleshooting.md)

This page installs a Production instance by hand, one command at a time. It is the human version of the installer's Review screen: every section is one host step of the [Production route](production.md), in the order the installer runs them, and every command is the one that step runs. Files the Review shows only by path and digest are printed here in full. A host built from this page has the same layout, the same units, the same site file and the same backups as a host the installer built, so the two can live side by side.

Use it when you want to see and type every change yourself, when you adapt a host the installer would refuse, or to finish a [migrated v6 host](#a-migrated-v6-host). For a new server the installer is still the shorter road: it measures the host first, refuses every clash before it changes anything, and can resume or undo itself. A host built by hand has none of that: you are the resume and the undo.

## Before you start

You need the same things as the installer ([Production › Before you start](production.md#before-you-start)):

- a supported system with systemd: Ubuntu 26.04 LTS, Debian 13, or RHEL, Rocky Linux or AlmaLinux 10. Only the newest release of each is supported;
- an account of your own that may run commands as root with `sudo`;
- an **instance name** (`<i>`): a lowercase letter, then lowercase letters, digits or `_`, at most 28 characters;
- the public address, with DNS pointing at this server, and ports 80 and 443 reachable;
- for your institution's certificate, its fullchain and key files.

### The layout {#the-layout}

The layout is defined by **role**, not by fixed paths. Two places matter:

- **The instance directory** (the install folder, `<dir>`) can be any path, and it is **owned by the service user**. It holds the release tree (`<dir>/dedalo`), the private directory (`<dir>/private`) and the backups (`<dir>/backups`). An in-app [code update](../administration/updates/updating_code.md) renames the release tree *inside* this directory and moves the old one to `<dir>/backups/code`, so the service user must be able to write here. Its **parent** can stay root-owned, even `0555`: nothing is ever created or renamed there.
- **What root-started units run** — the pinned Bun runtime and the backup, watchdog, rollback, alert and media-rule scripts — lives in root-owned directories outside every instance directory: `/opt/dedalo/bun/<pin>/` and `/opt/dedalo/instances/<i>/bin/`. Root never runs a file the service user can replace.

The two worked examples on this page:

| | The installer's default | An existing hosting account |
| --- | --- | --- |
| instance name `I` | `prado` | `my_domain` |
| service user `U` | `ded_prado` (created) | `my_domain` (exists; used as it is) |
| service group `G` | `ded_prado` (created with the user) | `ded_my_domain` (created; a group of its own) |
| install folder `DIR` | `/home/ded_prado` | `/home/my_domain.org/dedalo` |
| its parent | `/home` (root's) | `/home/my_domain.org` (the account's) |
| the release tree | `/home/ded_prado/dedalo` | `/home/my_domain.org/dedalo/dedalo` |
| `MEDIA_PATH` | `/home/ded_prado/media` | `/home/my_domain.org/dedalo/media` |
| socket | `/run/dedalo-prado/dedalo_ts.sock` | `/run/dedalo-my_domain/dedalo_ts.sock` |
| database and role | `dedalo_prado`, role `ded_prado` | `dedalo_my_domain`, role `my_domain` |
| units | `dedalo-ts@prado` and its siblings | `dedalo-ts@my_domain` and its siblings |

Only the install folder, the service user and group, and the media and backup directories are yours to choose. The other paths are **fixed by the shared units and the policy module**, so they follow the instance name:

- `/opt/dedalo/instances/<i>/bin/`: the site-builder backup unit names it;
- `/opt/dedalo/bun/<pin>/bun`: the SELinux module labels exactly this path;
- `/run/dedalo-<i>/`: the server unit's `RuntimeDirectory=dedalo-%i` creates it at every start.

The media root, `MEDIA_PATH`, is `$DIR/media` on this page. When the media lives on a volume of its own, mount the volume at a parent (`/data`, say) and give `MEDIA` the value `/data/media` in the [variables block](#the-variables): the directory is named `media` and does not exist yet. Then write that path wherever a file below has `@@DIR@@/media`. When it is in neither `$DIR` nor `/srv/dedalo/$I`, also add it to the writable roots of the server drop-in and its manifest, **on the line just after `/srv/dedalo/@@INSTANCE@@`** in both: the installer compares these files byte for byte.

The web server must be able to pass through **every parent** of the media directory. An existing account's home is often closed to it (`0700`): [`host_identity`](#manual-host_identity) opens it for passing only. On the RHEL family with SELinux active, a user's home stays closed whatever its mode: when `$DIR` is inside one, or is a folder you did not create, give `MEDIA` the value `/srv/dedalo/$I/media` in the [variables block](#the-variables), before any step. The same holds for an instance built from an earlier release's page, whose media is in `/srv/dedalo/<i>/dedalo/media`: nothing has to move. Its file system must have hard links (ext4, XFS, Btrfs, ZFS or NFS; exFAT, FAT and some network shares do not have them).

The account rules are the installer's: [The install folder and the service account](production.md#the-install-folder-and-the-service-account). In short, use a regular account that is not root and is in no privileged group. Use one account, one group and one folder per instance. A group of its own is recommended, because the account that serves the instance joins it: the web server's user on nginx, the instance's own backend account `dw_<i>` on Apache.

### The shell and the variables {#the-variables}

Run every step **as yourself**, in one shell of your own account. Each command that needs root carries its own `sudo`; each command the service user runs goes through `$RU`; every other command runs as you. Nothing on this page opens a root shell.

Set the umask first. `sudo` runs each command with your umask combined with its own `0022`, so with `022` each file root creates is `0644` and each directory `0755` unless a command says otherwise. Then let `sudo` ask for your password once, so that a pipe with `sudo` on both sides does not ask twice at the same time:

```shell
umask 022
sudo -v
```

Four habits follow from per-line `sudo`, and every command below keeps them:

- **The variables live in your shell.** `sudo` receives the words your shell has already expanded, never the variables themselves: a variable the command needs is set inside it (as `VAR=value` right after `sudo`, or with `/usr/bin/env` after `$RU`), or handed over by name with `--preserve-env=VAR`; a variable set before `sudo` never reaches the command.
- **A redirection is your shell's, not root's.** A file root writes is written by `tee`, run with `sudo`, its own output sent to `/dev/null`; never with `>`.
- **No `cd` into a folder you cannot enter.** The install folder is `0750` and the service user's: every command names it by its full path, and a Bun command run there names it with `--cwd`.
- **A root command names whole paths.** Each file or folder it touches is an absolute path (the instance name may be in it), or a file of the verified release copy, `$SRC/…`; and its program is named as `sudo` finds it on its own secure path (`apt-get`, not `/usr/bin/apt-get`).

Then set the variables every later command uses. The values are the default example; the hosting-account example is in the comments:

```shell
I=prado                      # the instance name                   (my_domain)
U=ded_prado                  # the service user                    (my_domain)
G=ded_prado                  # the service group                   (ded_my_domain)
DIR=/home/ded_prado          # the install folder                  (/home/my_domain.org/dedalo)
BACKUP_DIR=$DIR/backups      # the backup directory
NAME=dedalo.example.org      # the public address
EMAIL=it@example.org         # Let's Encrypt only: the expiry notices
MEDIA=$DIR/media
SOCK=/run/dedalo-$I/dedalo_ts.sock
BIN=/opt/dedalo/instances/$I/bin
E=$(printf '%s\n' "$DIR" | sed 's/[][\.^$*+?(){}|]/\\&/g')   # DIR as a regular expression (/home/my_domain\.org/dedalo)
ME=$(printf '%s\n' "$MEDIA" | sed 's/[][\.^$*+?(){}|]/\\&/g') # MEDIA as a regular expression
RU="sudo runuser -u $U -g $G --"         # a command run as the service user
```

Then the values of your system and web server. Set one block of each pair:

```shell
# Ubuntu 26.04, Debian 13
PGBIN=/usr/lib/postgresql/18/bin PGSVC=postgresql.service CERTBOT_TIMER=certbot.timer
#   nginx
WEB=nginx  WEBSVC=nginx   WEBUSER=www-data WEBLOG=/var/log/nginx   SITE=/etc/nginx/conf.d/dedalo-$I.conf
#   Apache
WEB=apache WEBSVC=apache2 WEBUSER=www-data WEBLOG=/var/log/apache2 SITE=/etc/apache2/sites-available/dedalo-$I.conf
HTTPD=/usr/sbin/apache2 MODDIR=/usr/lib/apache2/modules RULES=/etc/apache2/dedalo/$I

# RHEL, Rocky Linux, AlmaLinux 10
PGBIN=/usr/pgsql-18/bin PGSVC=postgresql-18.service CERTBOT_TIMER=certbot-renew.timer
#   nginx
WEB=nginx  WEBSVC=nginx   WEBUSER=nginx    WEBLOG=/var/log/nginx   SITE=/etc/nginx/conf.d/dedalo-$I.conf
#   Apache
WEB=apache WEBSVC=httpd   WEBUSER=apache   WEBLOG=/var/log/httpd   SITE=/etc/httpd/conf.d/dedalo-$I.conf
HTTPD=/usr/sbin/httpd MODDIR=/usr/lib64/httpd/modules RULES=/etc/httpd/dedalo/$I

# Every system: does SELinux apply here (the RHEL family, Enforcing or Permissive)?
SELINUX_MODULE=false
getenforce 2>/dev/null | grep -qiE '^(enforcing|permissive)$' && SELINUX_MODULE=true

# Every system: does this instance write nginx's host-wide media map? host_web_site sets it.
MAP_OWNER=false
```

`PIN`, the Bun version, is set in [`host_runtime`](#manual-host_runtime) from the release itself. On Apache, `BPORT`, the port of the instance's own backend, is set in [`host_web_site`](#manual-host_web_site).

**Files.** The installer writes its files from templates, and so does this page: each file below is printed with `@@NAME@@` placeholders, and the `render` function fills them in from the variables. Define it now, in this same shell: it reads the variables each time it runs, so `PIN`, set later in [`host_runtime`](#manual-host_runtime), is filled in too. The unit loop in [`host_units`](#manual-host_units) stops when `render` is not defined, rather than write empty files:

```shell
render() {
  name_re=$(printf '%s' "$NAME" | sed 's/[.]/\\\\&/g')
  sed -e "s|@@INSTANCE@@|$I|g" -e "s|@@USER@@|$U|g" -e "s|@@GROUP@@|$G|g" \
      -e "s|@@DIR@@|$DIR|g" -e "s|@@BACKUP_DIR@@|$BACKUP_DIR|g" -e "s|@@PIN@@|$PIN|g" \
      -e "s|@@PG_BIN@@|$PGBIN|g" -e "s|@@PG_SERVICE@@|$PGSVC|g" \
      -e "s|@@SERVER_NAME_RE@@|$name_re|g" \
      -e "s|@@SERVER_NAME@@|$NAME|g" -e "s|@@LOG_DIR@@|$WEBLOG|g" \
      -e "s|@@SELINUX_MODULE@@|$SELINUX_MODULE|g" -e "s|@@NGINX_MAP_OWNER@@|$MAP_OWNER|g" \
      -e "s|@@WEB_SERVICE@@|$WEBSVC|g" -e "s|@@BACKEND_PORT@@|${BPORT:-null}|g" \
      -e "s|@@HTTPD@@|$HTTPD|g" -e "s|@@MODULE_DIR@@|$MODDIR|g" -e "s|@@RULES_DIR@@|$RULES|g" "$@"
}
```

`@@SERVER_NAME_RE@@` is the address as a regular expression, its dots escaped (`dedalo\.example\.org`), for the Apache sites' name guard, which matches the `Host` header against it. The installer escapes it the same way.

`render <file>` renders a file, and `render <<'EOF' … EOF` renders the text between the markers. `render` runs as you; a file it renders reaches its root-owned place through `sudo tee`, so the bytes are the same. Keep the quotes around the first `EOF`, so the shell leaves the `$` in the files alone. The installer indents its files with tabs; this page shows them as spaces. The difference means nothing to systemd, nginx, Apache or JSON.

Every unit drop-in and site file starts with the stamp `# dedalo-install <i> manual`; the nginx media map include and the host-registry record carry none. The installer recognises the stamp: when it later installs another instance on this host, it counts this one when it checks that no two instances share a user, a group or a folder.

## `host_preflight` — check the host {#manual-host_preflight}

Installer: [Production › `host_preflight`](production.md#host_preflight-the-system-check).

The installer measures the host and refuses, before any change, everything a later step would trip on. By hand, check the same list:

```shell
( . /etc/os-release; echo "$ID $VERSION_ID" ) # ubuntu 26.04 · debian 13 · rhel|rocky|almalinux 10.x
test -d /run/systemd/system && echo systemd    # systemd is running
nginx -v                                       # nginx already installed only: 1.25.1 or newer (`http2 on;`)
getent passwd "$U"; getent group "$G"          # absent, or the account you mean to use
sudo ls -ld /srv/dedalo/$I "$DIR/private" "$MEDIA" "$BACKUP_DIR" /run/dedalo-$I 2>&1   # none may exist
ls /etc/systemd/system/ | grep "@$I\."         # no unit or drop-in of this instance
ls "$SITE" 2>&1                                # no site file for this instance
ls /var/lib/dedalo-install/instances/ 2>&1     # the other instances on this host
sudo runuser -u postgres -- $PGBIN/psql -X -A -t -h /var/run/postgresql -p 5432 -d postgres -c \
  "SELECT 'role ' || rolname FROM pg_roles WHERE rolname = '$U'
   UNION ALL SELECT 'database ' || datname FROM pg_database WHERE datname = 'dedalo_$I'"
                                               # PostgreSQL already installed only: prints nothing
```

The first line reads `/etc/os-release` in a subshell, `( … )`, on purpose: that file sets `NAME` (and `ID`, `VERSION`, …), and sourced in your shell it would overwrite the page's own `$NAME`, the public address every later step renders. `ls -ld` runs with `sudo` because an existing folder of the service user's is `0750`: your own account cannot see inside it.

On a fresh host, `nginx: command not found` and `runuser: user postgres does not exist` only mean that nginx and PostgreSQL are not installed yet. That is fine: [`host_packages`](#manual-host_packages) installs them.

Also check:

- **The role and the database are free.** No PostgreSQL role named like the service user and no database `dedalo_<i>` exist yet. The installer refuses either one before it changes anything: an existing role may carry a password, `SUPERUSER` or `CREATEDB`, and the engine would then run as it. A hosting account often has a role of its own name already. Stop and choose another service user, or remove what is left of an earlier install.
- **One web server.** Nothing but your web server listens on ports 80 and 443 (`sudo ss -ltnp 'sport = :80 or sport = :443'` names the program), and, when your web server is not installed yet, the other one is not installed either: the installer refuses a run that would install one web server beside the other, and any program other than your web server holding the ports. With both already installed, it goes ahead as long as only yours holds them.
- **The address is free.** No other site on this host serves `$NAME` on ports 80 and 443 (`sudo nginx -T`; Apache: `sudo apachectl -S` on Debian and Ubuntu, where `apachectl` is `apache2ctl`; `sudo httpd -S` on the RHEL family, whose `apachectl` does not accept `-S`).
- **One PostgreSQL major.** No cluster other than PostgreSQL 18 listens on port 5432. On Ubuntu and Debian, check with `pg_lsclusters`.
- **The folder.** The install folder is absent, or empty, or an existing folder of the service user's. It is not reached through a symbolic link, not writable by group or others, and no web site on this host serves it.
- **One of everything per instance.** No other instance uses the service user, the group or the folder. Read each `/var/lib/dedalo-install/instances/*.json` file and each `User=` line under `/etc/systemd/system/dedalo-ts@*.service.d/`.
- **The firewall** lets ports 80 and 443 in. The installer never changes the firewall; open them yourself:

    ```shell
    sudo firewall-cmd --get-default-zone; sudo firewall-cmd --list-services   # firewalld (RHEL family): http and https listed?
    sudo firewall-cmd --permanent --add-service=http --add-service=https && sudo firewall-cmd --reload
    sudo ufw status                                                           # ufw (Ubuntu): 80 and 443 allowed?
    sudo ufw allow 80,443/tcp
    ```

- **Your institution's certificate**, if you use one, names the address, is valid now, and pairs with its key (`openssl x509 -in <fullchain> -noout -subject -enddate`), and **this host trusts its chain**. The installer's last check runs this host's `curl`, which verifies the chain as a browser does. Check with `openssl verify -untrusted <fullchain> <fullchain>`. When it fails, with *unable to get local issuer certificate*, or with *self-signed certificate in certificate chain* when the file carries your authority's own certificate too, install your authority's certificate: Debian and Ubuntu, copy it (as root) to `/usr/local/share/ca-certificates/<name>.crt`, then `sudo update-ca-certificates`; RHEL family, copy it to `/etc/pki/ca-trust/source/anchors/`, then `sudo update-ca-trust`.

## `host_packages` — packages and repositories {#manual-host_packages}

Installer: [Production › `host_packages`](production.md#host_packages-packages-and-repositories).

The installer installs only the packages that are missing, and adds a repository only when a package needs it. Packages and repositories are shared host state: nothing on this page ever removes them.

**Ubuntu 26.04.** PostgreSQL 18 ships with the release, so no repository is added:

```shell
sudo DEBIAN_FRONTEND=noninteractive apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  git unzip gzip file ca-certificates curl rsync diffutils postgresql-18 postgresql-client-18 ffmpeg imagemagick poppler-utils ocrmypdf librsvg2-bin \
  tesseract-ocr-osd tesseract-ocr-spa tesseract-ocr-eng \
  nginx certbot                       # or: apache2 certbot   (certbot: Let's Encrypt only)
sudo systemctl enable --now postgresql.service nginx      # or: apache2
```

**Debian 13.** PostgreSQL 18 comes from the PostgreSQL project's repository (PGDG), which its own setup script adds:

```shell
sudo DEBIAN_FRONTEND=noninteractive apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
sudo DEBIAN_FRONTEND=noninteractive apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
  git unzip gzip file ca-certificates curl rsync diffutils postgresql-18 postgresql-client-18 ffmpeg imagemagick poppler-utils ocrmypdf librsvg2-bin \
  tesseract-ocr-osd tesseract-ocr-spa tesseract-ocr-eng \
  nginx certbot                       # or: apache2 certbot   (certbot: Let's Encrypt only)
sudo systemctl enable --now postgresql.service nginx      # or: apache2
```

**RHEL, Rocky Linux, AlmaLinux 10.** EPEL brings ImageMagick and certbot, CodeReady Builder brings EPEL's dependencies, RPM Fusion free brings FFmpeg, and PGDG brings PostgreSQL 18:

```shell
sudo dnf install -y https://dl.fedoraproject.org/pub/epel/epel-release-latest-10.noarch.rpm
sudo crb enable
sudo dnf install -y https://mirrors.rpmfusion.org/free/el/rpmfusion-free-release-10.noarch.rpm
sudo dnf install -y "https://download.postgresql.org/pub/repos/yum/reporpms/EL-10-$(uname -m)/pgdg-redhat-repo-latest.noarch.rpm"
sudo dnf install -y \
  git unzip gzip file ca-certificates curl tar rsync diffutils postgresql18-server postgresql18 postgresql18-contrib ffmpeg ImageMagick poppler-utils librsvg2-tools \
  policycoreutils-python-utils \
  nginx certbot                       # or: httpd mod_ssl mod_http2 certbot   (certbot: Let's Encrypt only)
sudo test -e /var/lib/pgsql/18/data/PG_VERSION || \
  PGSETUP_INITDB_OPTIONS='--auth-local=peer --auth-host=scram-sha-256' \
  sudo --preserve-env=PGSETUP_INITDB_OPTIONS /usr/pgsql-18/bin/postgresql-18-setup initdb
sudo systemctl enable --now postgresql-18.service nginx   # or: httpd
sudo dnf install -y ocrmypdf tesseract-osd tesseract-langpack-spa tesseract-langpack-eng   # optional: a failure only leaves PDF OCR off
```

`ocrmypdf` and its language packs are optional on the RHEL family. EPEL 10 has no build for `aarch64` (`No match for argument: ocrmypdf`), and without it OCR of PDFs stays off; uploads still extract the text a PDF already carries.

The Tesseract packs (`tesseract-ocr-*` on Debian and Ubuntu, `tesseract-langpack-*` on the RHEL family) are one per **working language**, plus the orientation model `osd`. The commands above show Spanish and English; name one pack per language in your `DEDALO_PROJECTS_DEFAULT_LANGS`. The model is the language code without `lg-` (`lg-fra` → `tesseract-ocr-fra`), with two exceptions: Valencian uses the Catalan model (`cat`), and Chinese uses Simplified Chinese (`chi_sim`, packaged as `tesseract-ocr-chi-sim` / `tesseract-langpack-chi_sim`). A language Tesseract has no model for gets no pack, and uploads in it are not offered OCR. The full mapping and the reasons are in [Production › `host_packages`](production.md#host_packages-packages-and-repositories).

With Apache on Debian and Ubuntu, enable its modules now (the package enables none of them): `sudo a2enmod ssl headers http2 rewrite proxy proxy_http && sudo systemctl restart apache2`. On the RHEL family, the `httpd`, `mod_ssl` and `mod_http2` packages load them all.

What the media tools are for, and why SVG goes through `rsvg-convert` and never ImageMagick, is in [Production › `host_packages`](production.md#host_packages-packages-and-repositories).

Two things the installer leaves to you:

- **Operating system updates.** The installer never runs `apt-get upgrade` or `dnf upgrade`. Keep the host updated the way you keep your other servers updated.
- **OCR languages added later.** A working language you add after the install needs its Tesseract pack installed by hand, as above. The upload panel offers OCR in it as soon as the pack is installed; no restart is needed.

**Verify:** `command -v ffmpeg ffprobe qt-faststart pdftotext rsvg-convert` finds every tool, and `tesseract --list-langs` lists one model per working language, plus `osd`. With nginx, `nginx -v` prints 1.25.1 or newer; an older nginx rejects the site's `http2 on;`. If `qt-faststart` is somewhere else, set `DEDALO_AV_FASTSTART_PATH` in `.env` after [`host_engine`](#manual-host_engine). `$PGBIN/psql --version` prints 18, and `systemctl is-active $PGSVC` prints `active`.

## `host_identity` — the service account and the directories {#manual-host_identity}

Installer: [Production › `host_identity`](production.md#host_identity-the-service-account-the-install-folder-and-the-directories).

**The account.** Create only what does not exist. An existing account or group is used as it is: never change it.

```shell
if [ "$G" = "$U" ]; then
  # the default: a new user with its own same-named group
  getent passwd "$U" || sudo useradd --system --user-group --home-dir "$DIR" --no-create-home \
    --shell /usr/sbin/nologin "$U"
else
  # a group of its own (the hosting-account example): the group first, then the user if it is new
  getent group "$G" || sudo groupadd --system "$G"
  getent passwd "$U" || sudo useradd --system --gid "$G" --no-user-group --home-dir "$DIR" \
    --no-create-home --shell /usr/sbin/nologin "$U"
fi
```

The account gets no login shell and no skeleton files. Its home is the install folder, which is created below, never by `--create-home`.

**The install folder.** Who creates it depends on whose directory it goes into:

```shell
# under root-owned parents (the default: /home is root's) — root creates it, for the user
sudo install -d -o "$U" -g "$G" -m 0750 "$DIR"

# under a parent the account owns (the hosting-account example: /home/my_domain.org) — the user creates it
$RU /usr/bin/install -d -m 0750 "$DIR"
```

Root never creates anything by path inside a tree another account controls: an account that runs processes could swap a path under it. An existing **empty** folder under root-owned parents can be handed over: root gives it to the service user and group, mode `0750`. An existing folder of the user's own is used as it is.

**The instance's directories.** Inside the folder and inside `/srv/dedalo/<i>`, the user creates them. The shared and root-run ones belong to root:

```shell
$RU /usr/bin/install -d -m 0700 "$DIR/private"
$RU /usr/bin/install -d -m 0750 "$DIR/backups"
$RU /usr/bin/install -d -m 0750 "$BACKUP_DIR" "$BACKUP_DIR/state"   # BACKUP_DIR inside $DIR (the default)
sudo install -d -o root -g root -m 0755 /srv/dedalo
sudo install -d -o "$U" -g "$G" -m 0750 "/srv/dedalo/$I"
$RU /usr/bin/install -d -m 0750 "$MEDIA" "/srv/dedalo/$I/client"
sudo install -d -o root -g root -m 0755 /opt/dedalo /opt/dedalo/bun /opt/dedalo/instances \
  "/opt/dedalo/instances/$I" "/opt/dedalo/instances/$I/bin"
sudo install -d -o root -g root -m 0755 /var/lib/dedalo-install /var/lib/dedalo-install/acme \
  /var/lib/dedalo-install/instances
sudo install -d -o root -g root -m 0755 "/var/lib/dedalo-install/acme/$I"   # Let's Encrypt only
```

A shared directory that already exists (`/srv/dedalo`, `/opt/dedalo`, … on a host with other instances) is used as it is and never re-moded. When the backup directory lies outside the install folder, create it and its `state` with `sudo install -d -o "$U" -g "$G" -m 0750` if every existing parent is root's, otherwise as the user (`$RU /usr/bin/install -d -m 0750`). The same holds for a `MEDIA` outside both `$DIR` and `/srv/dedalo/$I`.

**The way to the media.** Look at the parents of the media directory:

```shell
namei -l "$MEDIA"      # every parent needs x for the group $G (when it is that directory's group) or for others
```

A home such as `/home/my_domain.org` with mode `0700` or `0750` stops the web server. Let it pass through, without a right to list what is there: `$RU /usr/bin/chmod o+x /home/my_domain.org`. The account owns its home, so root is not needed. Do not change the home's group: the web server may reach the account's other sites by it.

**Verify:** `getent passwd "$U"`; `sudo stat -c '%a %U:%G %n' "$DIR" "$DIR/private" "$MEDIA"` prints `750`, `700` and `750`, owned by the service user.

## `host_runtime` — Bun, the release and the root-run scripts {#manual-host_runtime}

Installer: [Production › `host_runtime`](production.md#host_runtime-bun-the-release-and-the-root-run-scripts).

**The release.** Download the release archive ([Get Dédalo](index.md#get-dedalo)) as root, into a root-owned hand-over directory, and check it against its published sha256 before anything reads it. The directory is `0755`: it holds only the published release, and you read it as yourself (`$SRC`, `render`), as the service user does when it copies the tree out:

```shell
V=<version>                                        # the release, for example 7.1.0
REL=/var/lib/dedalo-install/release-by-hand        # one hand install at a time on a host
sudo rm -rf /var/lib/dedalo-install/release-by-hand
sudo install -d -o root -g root -m 0755 /var/lib/dedalo-install/release-by-hand
sudo curl -fsSL --proto =https --tlsv1.2 -o /var/lib/dedalo-install/release-by-hand/release.zip \
  "https://master7.dedalo.dev/dedalo/install/code/$V/$V.zip"
sudo curl -fsSL --proto =https --tlsv1.2 -o /var/lib/dedalo-install/release-by-hand/release.zip.sha256 \
  "https://master7.dedalo.dev/dedalo/install/code/$V/$V.zip.sha256"
printf '%s  %s\n' "$(cut -c1-64 "$REL/release.zip.sha256")" "$REL/release.zip" | sha256sum -c -   # …/release.zip: OK — stop otherwise
sudo unzip -q /var/lib/dedalo-install/release-by-hand/release.zip -d /var/lib/dedalo-install/release-by-hand/tree
SRC=$(dirname "$(dirname "$(ls "$REL"/tree/scripts/install.ts "$REL"/tree/*/scripts/install.ts 2>/dev/null)")")
PIN=$(cat "$SRC/.bun-version")
```

**From a checkout** instead of the archive (a version not published as an archive, for example), clone it **as yourself**, never as root, into a folder of your own under `$REL`, check out the release's tag, and let root copy it into place. Run this in place of the `curl` and `unzip` lines, before setting `$SRC`:

```shell
sudo install -d -o "$(id -un)" -g "$(id -gn)" -m 0755 /var/lib/dedalo-install/release-by-hand/checkout
git clone https://github.com/dedalia-org/dedalo.git /var/lib/dedalo-install/release-by-hand/checkout
git -C /var/lib/dedalo-install/release-by-hand/checkout checkout "v$V"
sudo cp -R /var/lib/dedalo-install/release-by-hand/checkout /var/lib/dedalo-install/release-by-hand/tree
```

Git runs as you: a clone is code from the network, and root never runs it. Root only copies the checked-out files, which then belong to root, like an unpacked archive. A checkout is **not verified** the way the archive is: release tags are not signed and no digest of a tree is published, so its only guarantee is the HTTPS clone from the project's repository and the tag you checked out. Use it only for a version that has no archive, from a repository you trust; root later installs its `deploy/` scripts and units. Nothing in the release is secret, so `$REL` stays readable to every account.

The archive step below leaves `.git` out of the release, so an instance built from a checkout reports its version as `<version>-dev`, with no build date, on `/health`, the login page and the Maintenance panel: only a published archive carries the build stamp. It runs the same code. `install_digest` on `/health` is `null` on every new install, the installer's included: it names the archive an in-app code update installed, and none has run yet. Its `data_version` carries only `state` (`ok`, `pending` while a data update is due, `ahead` when the database is newer than the code, `unreachable` when the database is still on a Dédalo v6 data version, `unknown` when it holds no version row, or a re-read after an update failed): `ahead` and `unreachable` are red, `503` with `needs_human`, and no restart changes them. A database that does not answer the version read is never classified: the server does not migrate it and keeps trying, at least once a minute, until it reads the version. Meanwhile `/health` answers `503` with `"boot_schema": "waiting"` and every other request answers `503` with the error `db.unreachable`. `/health` answers without a session, so the version numbers are shown by `bun run update status` and the Maintenance panel. The archive holds the tree either at its top level or in one top-level directory; `$SRC` is wherever `scripts/install.ts` is. Keep `$REL` until [`host_selinux`](#manual-host_selinux): the units and the policy module are copied from it, never from the instance's own tree.

A manual install is a tree, not a container image, so it is the one route that can follow a developer build: the nightly (`<next>-dev`) reaches a production or dev installation as a tree archive through the code update path, never as a docker image. A container installation runs tagged releases only (stable or beta tags), because docker images are immutable and the dev channel publishes none.

**Bun**, at the release's pin, root-owned. It comes only from a zip whose sha256 is the release's committed row in `.bun-sha256`, checked before it is unpacked:

```shell
case "$(uname -m)" in
  aarch64) ASSET=bun-linux-aarch64.zip ;;
  *) grep -qw avx2 /proc/cpuinfo && ASSET=bun-linux-x64.zip || ASSET=bun-linux-x64-baseline.zip ;;
esac
sudo install -d -o root -g root -m 0700 "/var/lib/dedalo-install/bun/$PIN"
sudo test -s "/var/lib/dedalo-install/bun/$PIN/$ASSET" || \
  sudo curl -fsSL --proto =https --tlsv1.2 -o "/var/lib/dedalo-install/bun/$PIN/$ASSET" \
    "https://github.com/oven-sh/bun/releases/download/bun-v$PIN/$ASSET"
printf '%s  %s\n' "$(grep " $ASSET\$" "$SRC/.bun-sha256" | cut -c1-64)" "/var/lib/dedalo-install/bun/$PIN/$ASSET" |
  sudo sha256sum -c -                                         # …/bun-linux-….zip: OK — stop otherwise
sudo unzip -o -q "/var/lib/dedalo-install/bun/$PIN/$ASSET" -d "/var/lib/dedalo-install/bun/$PIN/extract"
sudo install -D -m 0755 -o root -g root "/var/lib/dedalo-install/bun/$PIN/extract/${ASSET%.zip}/bun" "/opt/dedalo/bun/$PIN/bun"
sudo rm -rf "/var/lib/dedalo-install/bun/$PIN/extract"
```

On a host where another instance already runs this pin, `/opt/dedalo/bun/$PIN/bun` is already there: leave it. The installer compares it byte for byte with the verified one (`cmp -s`) and does not install it again, so a running instance's binary is never replaced.

!!! danger "Never `bun upgrade` on a production server"
    The engine is coupled to version-specific runtime behaviour, and a silent drift there is a data-corruption class. A new pin is installed next to the old one, as above, and the units are pointed at it.

**The release in place.** The service user copies the tree out of the release copy, which it may read but not change, and installs its locked dependencies:

```shell
$RU /usr/bin/install -d -m 0750 "$DIR/dedalo"
( set -o pipefail
  $RU /usr/bin/tar -C "$SRC" --exclude=./node_modules --exclude=./.git -cf - . |
    $RU /usr/bin/tar -xf - -C "$DIR/dedalo" --no-same-owner --no-overwrite-dir )   # no output, exit 0 — stop otherwise
$RU /usr/bin/diff -rq --exclude=node_modules --exclude=.git "$SRC" "$DIR/dedalo"   # prints nothing — stop otherwise
$RU /usr/bin/env BUN_INSTALL_CACHE_DIR="$DIR/dedalo/.bun-install-cache" TMPDIR="$DIR/dedalo" HOME="$DIR" \
  "/opt/dedalo/bun/$PIN/bun" install --cwd "$DIR/dedalo" --frozen-lockfile --production --ignore-scripts
$RU /usr/bin/rm -rf "$DIR/dedalo/.bun-install-cache"
```

The copy is one pipe, so `set -o pipefail` (in its own subshell, which leaves your shell as it was) makes it fail when EITHER `tar` fails: without it, a copying `tar` that cannot read a file would leave a partial tree while the line still reports success. The `diff` then proves the copy whole. The `--cwd` matters: `runuser` keeps the directory you are standing in, which the service user may not be able to enter, and Bun installs into its working directory. `--no-overwrite-dir` keeps `$DIR/dedalo` at `0750`: the archive's own `./` entry would otherwise give it the source's `0755`. `--frozen-lockfile` refuses any dependency tree other than the tested one, and `--production` leaves out the test harness and the linters. The package cache lives inside the tree and is removed straight after. `TMPDIR` keeps Bun's temporary files inside the tree too: with `/tmp` on another filesystem, Bun leaves an empty `/tmp/.<hash>-0.hm` owned by the service user, which would outlive the account if the instance is ever removed. `sudo` hands the command none of your shell's variables and `runuser` resets `HOME` to the account's own home, so every Bun command on this page sets its variables with `env`, `HOME` set to the install folder as the installer does: nothing is left in the account's home.

**The root-run scripts**, copied root-owned, byte for byte, outside the code tree. A code update moves the whole tree aside, and the rollback has to work exactly when the tree is missing:

```shell
sudo install -m 0755 -o root -g root \
  "$SRC"/deploy/dedalo-backup-step.sh "$SRC"/deploy/dedalo-db-backup.sh "$SRC"/deploy/dedalo-tree-backup.sh \
  "$SRC"/deploy/dedalo-site-builder-backup.sh "$SRC"/deploy/dedalo-backup-alert.sh "$SRC"/deploy/dedalo-ts-watchdog.sh \
  "$SRC"/deploy/dedalo-code-rollback.sh "$SRC"/deploy/dedalo-media-rules.sh "$SRC"/deploy/dedalo-tls-rotate.sh \
  "/opt/dedalo/instances/$I/bin/"
```

**Verify:** `/opt/dedalo/bun/$PIN/bun --version` prints `$PIN`; `stat -c '%U' /opt/dedalo/bun/$PIN/bun` prints `root`; `sudo stat -c %a "$DIR/dedalo"` prints `750`; `sudo ls "$DIR/dedalo/node_modules" "$BIN"`.

## `host_database` — the role and the database {#manual-host_database}

Installer: [Production › `host_database`](production.md#host_database-the-role-and-the-database).

The role is named like the service user and has **no password**: PostgreSQL's peer authentication maps the system user to the role of the same name over the local socket, so no database password exists at rest. The database `dedalo_<i>` belongs to it:

```shell
PSQL="sudo runuser -u postgres -- $PGBIN/psql -X -q -A -t -v ON_ERROR_STOP=1 -h /var/run/postgresql -p 5432"
$PSQL -d postgres -c "SELECT 1 / count(*) FROM pg_roles WHERE rolname = '$U'" >/dev/null 2>&1 || \
  printf 'CREATE ROLE "%s" LOGIN;\n' "$U" | $PSQL -d postgres
$PSQL -d postgres -c "SELECT 1 / count(*) FROM pg_database WHERE datname = 'dedalo_$I'" >/dev/null 2>&1 || \
  printf "CREATE DATABASE \"dedalo_%s\" OWNER \"%s\" ENCODING 'UTF8' LOCALE_PROVIDER builtin LOCALE 'C.UTF-8' TEMPLATE template0;\n" "$I" "$U" | $PSQL -d postgres
printf 'REVOKE CONNECT, TEMPORARY ON DATABASE "dedalo_%s" FROM PUBLIC;\nGRANT CONNECT, TEMPORARY ON DATABASE "dedalo_%s" TO "%s";\n' "$I" "$I" "$U" | $PSQL -d postgres
```

PostgreSQL lets every role connect to a new database and create temporary tables in it (the `PUBLIC` grant). The last line takes that away and gives it to the instance's role alone, so another instance's role cannot reach this database.

**Verify**, as the installer does — the service user reaches its database by peer, and the three extensions the seed needs are available:

```shell
$RU $PGBIN/psql -X -q -A -t -h /var/run/postgresql -p 5432 -d "dedalo_$I" -c 'SELECT 1'     # 1
$PSQL -d postgres -c "SELECT count(*) FROM pg_available_extensions WHERE name IN ('btree_gin', 'pg_trgm', 'unaccent')"   # 3
$PSQL -d postgres -c "SELECT has_database_privilege('public', 'dedalo_$I', 'CONNECT')"                               # f
```

The `||` guards only make a re-run of this page harmless after it stopped halfway. They never adopt a role or a database that existed before: [`host_preflight`](#manual-host_preflight) checked that neither did.

A cluster whose `pg_hba.conf` refuses local peer connections fails the first check. Allow `local all all peer` (the distributions' default), then reload PostgreSQL. `pg_hba.conf` is global configuration: change it deliberately, for every database on the host.

## `host_engine` — the engine steps, as the service user {#manual-host_engine}

Installer: [Production › `host_engine`](production.md#host_engine-the-engine-steps-as-the-instance-user).

The engine steps fill the database and write the configuration: the seed, the ontologies, the thesauri, the languages, the tools, the `root` password, and `<dir>/private/.env`. They are not reproduced by hand. You run them with the installer itself, as the service user, with `--engine-only`: only the engine steps run, with no host step and no root.

```shell
$RU /usr/bin/env HOME="$DIR" "/opt/dedalo/bun/$PIN/bun" run --cwd "$DIR/dedalo" "$DIR/dedalo/scripts/install.ts" \
  --route production --instance "$I" --engine-only \
  --db-user "$U" --pg-bin-path "$PGBIN" --media-access-mode publication \
  --media-path "$MEDIA" --backup-dir "$BACKUP_DIR" --server-name "$NAME" \
  --entity prado --entity-label 'Museo del Prado' --locale es-ES --timezone Europe/Madrid
```

- `--route production --instance "$I"` gives the Production defaults that follow the instance name: the database `dedalo_<i>` over the socket `/var/run/postgresql`, and the socket `/run/dedalo-<i>/dedalo_ts.sock`.
- `--media-path "$MEDIA"` is written as `MEDIA_PATH`: the directory made in `host_identity`.
- `--db-user "$U"` is required whenever the service user is not `ded_<i>`: the database user is the service user, and the default would be `ded_<i>`.
- `--pg-bin-path "$PGBIN"` is written as `DEDALO_PG_BIN_PATH`, so the backups dump with the PostgreSQL 18 client.
- `--backup-dir "$BACKUP_DIR"` is written as `DEDALO_BACKUP_DIR=$BACKUP_DIR/db`, the directory the backup units write. The server's own backups and its directory check then use that directory too, and the instance has one backup location.
- `--server-name "$NAME"` is written as `DEDALO_HOST=$NAME` with `DEDALO_PROTOCOL=https://`: the address by which the server names itself to others. Without them it calls itself `http://localhost`. A code or ontology server then gives the others download links that lead to `localhost`, and they refuse the update (`Release URL is not on a configured code server`); nor can the server identify itself to the map providers. When HTTPS is on another port, add `--https-port <port>`: the address then carries it (`DEDALO_HOST=$NAME:<port>`). If you write `.env` yourself (from the [migration](migrating_from_v6.md), or for an instance installed without this flag), add the two lines by hand and restart the server:

    ```dotenv
    DEDALO_HOST=dedalo.example.org
    DEDALO_PROTOCOL=https://
    ```

- `--media-access-mode publication` is the Production default, spelled out so the choice is visible. The installer writes it as `DEDALO_MEDIA_ACCESS_MODE`, with or without the flag, as the installer's own route does, so the first boot does not report an unconfigured mode. Choose `private` or `false` here if that is your choice: [Production › The media access mode](production.md#before-you-start).
- Add any other answer as a flag or with `--answers <file>`, as on the installer's headless form: `--langs`, `--app-lang`, `--data-lang`, `--ontologies`, `--hierarchies`, `--media-access-mode`, `--diffusion --mysql-*`, `--mailer --smtp-*`. Every flag is in the [installer reference](installer_reference.md#command-line-flags). `--plan` prints the plan and changes nothing.

Run this way, at a terminal and without `--execute`, the installer **asks** for the `root` password (hidden, typed twice, checked against the policy). The password never appears on a command line or in the environment. For an unattended run, add `--execute --secrets-stdin` and pipe the secrets in as one JSON object, `{"root_password":"…"}`, plus `mysql_password` or `smtp_pass` when diffusion or the mailer is on. See [Installer reference › Secrets](installer_reference.md#secrets). Avoid `DEDALO_INSTALL_ROOT_PASSWORD` here: exported in your shell, the password stays in its environment for every later command on this page (and `sudo` does not hand it to the installer anyway), and typed inline it lands in the shell history.

The run generates no secret for you to keep: the stored user passwords carry their own salt.

**Verify:**

```shell
$RU /usr/bin/env HOME="$DIR" "/opt/dedalo/bun/$PIN/bun" run --cwd "$DIR/dedalo" "$DIR/dedalo/scripts/install.ts" --status --json
# {"exists":true,"outcome":"complete","failed_step":null,"needs":[],"running":null,"restored":false}
```

If it fails, fix the cause and run the same command with `--resume`. A database it filled is undone with `--abort --confirm-database dedalo_<i>`, which resets it to empty and refuses a completed install.

## `host_units` — the systemd units {#manual-host_units}

Installer: [Production › `host_units`](production.md#host_units-the-systemd-units).

**The templates.** The units are shared by every instance on the host, and `%i` is the instance. Their only placeholder is the PostgreSQL unit. A template that already exists (another instance's) must be byte-equal to yours. If it differs, stop and look: when its sha256 is listed under that unit in `$SRC/deploy/systemd/shipped_digests.json`, it is an earlier release's copy. Replace it with yours **only when every other instance on the host already has this release's drop-ins and manifest** (the installer applies the same rule). The template goes with them: an instance whose drop-ins are older would run with a read-only file system from its next restart, and its uploads, sessions and updates would fail. Until then keep the earlier template and bring those instances over first: [Several instances share the templates](multi_instance.md#re-rendering-the-units). If the digest is not listed, it is someone else's: the installer refuses to overwrite it, and so should you.

```shell
for unit in dedalo-ts@.service dedalo-ts-restart@.service dedalo-ts-rollback@.service dedalo-ts-watchdog@.service dedalo-ts-watchdog@.timer dedalo-backup@.service dedalo-backup@.timer dedalo-backup-alert@.service dedalo-backup-site-builder@.service dedalo-backup-site-builder-alert@.service dedalo-tls-renew@.service dedalo-tls-renew@.timer dedalo-web@.service; do
  text=$(render "$SRC/deploy/systemd/$unit") && [ -n "$text" ] ||
    { echo "STOP: nothing rendered for $unit — define render first (see Before you start)"; break; }
  if [ -e "/etc/systemd/system/$unit" ]; then
    printf '%s\n' "$text" | cmp - "/etc/systemd/system/$unit" || echo "STOP: $unit differs"
  else
    printf '%s\n' "$text" | sudo tee "/etc/systemd/system/$unit" >/dev/null
  fi
done
```

Nothing is written when `render` is missing or renders nothing: an empty template would otherwise stay behind, and a second run of the loop would report it as *differs*. The templates name no user and no path of an instance. `dedalo-web@.service` is the template of an Apache instance's own web backend ([`host_web_site`](#manual-host_web_site)); on nginx it is written and never enabled. Each instance-run template runs `/bin/false` until its drop-in gives it a command, so a template without its drop-in never runs anything as root.

**The drop-ins** are this instance's own. Each one goes to `/etc/systemd/system/<unit>@<i>.<type>.d/10-dedalo-install.conf`. The server: the account, the folder, the pinned runtime, the client publish directory — and the **writable roots**. The template runs the engine under `ProtectSystem=strict`, so the whole file system is read-only to it except the paths listed here in `ReadWritePaths=` (each quoted): the install folder (with the media in it), the backup directory, `/srv/dedalo/<i>` (the published client), the socket directory, the PostgreSQL socket directory and the temp directories. A `DB_SOCKET` elsewhere than `/var/run/postgresql` needs its directory here instead.

```shell
sudo install -d -m 0755 "/etc/systemd/system/dedalo-ts@$I.service.d"
render <<'EOF' | sudo tee "/etc/systemd/system/dedalo-ts@$I.service.d/10-dedalo-install.conf" >/dev/null
# dedalo-install @@INSTANCE@@ manual
[Service]
User=@@USER@@
Group=@@GROUP@@
WorkingDirectory=@@DIR@@/dedalo
Environment="HOME=@@DIR@@"
ExecStart=
ExecStart=/opt/dedalo/bun/@@PIN@@/bun run src/server.ts
Environment="DEDALO_CLIENT_PUBLISH_DIR=/srv/dedalo/@@INSTANCE@@/client"
ReadWritePaths="@@DIR@@"
ReadWritePaths="@@BACKUP_DIR@@"
ReadWritePaths="/srv/dedalo/@@INSTANCE@@"
ReadWritePaths="/run/dedalo-@@INSTANCE@@"
ReadWritePaths="/var/run/postgresql"
ReadWritePaths="/tmp"
ReadWritePaths="/var/tmp"
Environment="DEDALO_WRITABLE_ROOTS_MANIFEST=/etc/systemd/system/dedalo-ts@@@INSTANCE@@.service.d/dedalo-writable-roots.json"
Environment="DEDALO_PROXY_BODY_LIMITS=api=9437184,upload=301989888"
EOF
```

The same roots go into a small JSON file beside the drop-in, the **writable-roots manifest** the drop-in's last line names: at every boot the engine checks each path it is configured to write (`MEDIA_PATH`, `DEDALO_BACKUP_DIR`, the private directory, the export artifacts…) against this list and refuses to start, naming the path, when one lies outside it — a path moved in `.env` to a place the unit does not allow would otherwise fail at its first write. systemd ignores the file (it reads only `.conf` there). The `refresh` line names the installer's re-render command, the `--refresh-units` verb. **That command is not for a hand install**: it renders from the record the installer keeps, which you do not have, and refuses. After an update that changed these files, write them again from this page of the new release, then `sudo systemctl daemon-reload` and restart the instance; the update's `host_units` check names the files that differ. Leave the line as it is: the engine does not read the command from this file. The `planned` map holds the three places the install fixes (the same values as in `.env`): when one of them is moved in `.env`, the refusal says to set it back, because the web server and the backup units still use the planned place. `code_backup_root` is the directory the rollback and watchdog units are pinned to (`--backup-root`): a code update refuses to put its restore point anywhere else. On a hand install, edit the drop-in and this file together, then `sudo systemctl daemon-reload`.

```shell
render <<'EOF' | sudo tee "/etc/systemd/system/dedalo-ts@$I.service.d/dedalo-writable-roots.json" >/dev/null
{
	"format": 1,
	"instance": "@@INSTANCE@@",
	"stamp": "manual",
	"read_write_paths": [
		"@@DIR@@",
		"@@BACKUP_DIR@@",
		"/srv/dedalo/@@INSTANCE@@",
		"/run/dedalo-@@INSTANCE@@",
		"/var/run/postgresql",
		"/tmp",
		"/var/tmp"
	],
	"refresh": "sudo sh install.sh --release \"$URL\" --release-sha256 \"$SHA\" -- --route production --instance @@INSTANCE@@ --refresh-units  # `install.sh` is a copy you downloaded, never the one inside the instance folder.",
	"planned": {
		"MEDIA_PATH": "@@DIR@@/media",
		"DEDALO_BACKUP_DIR": "@@BACKUP_DIR@@/db",
		"SERVER_UNIX_SOCKET": "/run/dedalo-@@INSTANCE@@/dedalo_ts.sock"
	},
	"code_backup_root": "@@DIR@@/backups/code"
}
EOF
```

Its `refresh` line is the installer's command and does not work on a hand install (see above): the units are updated from this page.

The backup set: three stores — the database, the media and the private directory — each from the root-owned bin directory, all run as the service user; the first two read the settings they need from `private/.env` themselves (`--env-file`):

```shell
sudo install -d -m 0755 "/etc/systemd/system/dedalo-backup@$I.service.d"
render <<'EOF' | sudo tee "/etc/systemd/system/dedalo-backup@$I.service.d/10-dedalo-install.conf" >/dev/null
# dedalo-install @@INSTANCE@@ manual
[Service]
User=@@USER@@
Group=@@GROUP@@
Environment="DEDALO_BACKUP_STATE_DIR=@@BACKUP_DIR@@/state"
Environment="DEDALO_BACKUP_EXPECTED_STORES=matrix_db media private"
ExecStart=
ExecStart=-/opt/dedalo/instances/@@INSTANCE@@/bin/dedalo-backup-step.sh run matrix_db /opt/dedalo/instances/@@INSTANCE@@/bin/dedalo-db-backup.sh --env-file @@DIR@@/private/.env --label timer --dir-key DEDALO_BACKUP_DIR --dir @@BACKUP_DIR@@/db --keep 14 --keep-monthly 12 --db-key DB_NAME --host-key DB_HOST --port-key DB_PORT --user-key DB_USER --password-key DB_PASSWORD --socket-key DB_SOCKET --pg-dump @@PG_BIN@@/pg_dump --pg-restore @@PG_BIN@@/pg_restore
ExecStart=-/opt/dedalo/instances/@@INSTANCE@@/bin/dedalo-backup-step.sh run media /opt/dedalo/instances/@@INSTANCE@@/bin/dedalo-tree-backup.sh --env-file @@DIR@@/private/.env --label media --source-key MEDIA_PATH --dest @@BACKUP_DIR@@/media --keep 14
ExecStart=/opt/dedalo/instances/@@INSTANCE@@/bin/dedalo-backup-step.sh run --last private /opt/dedalo/instances/@@INSTANCE@@/bin/dedalo-tree-backup.sh --label private --source @@DIR@@/private/ --dest @@BACKUP_DIR@@/private --keep 14 --exclude /backups/db --exclude /backups/rag --exclude /export_artifacts
EOF
```

To back up the site builder too (the installer's `--backup-site-builder`), add two lines right after the stamp: `[Unit]` and `Wants=dedalo-backup-site-builder@<i>.service`. That store runs as root in a unit of its own. Never add a root (`+`) line to the backup set, and never an `EnvironmentFile=`: the scripts read `private/.env` themselves (`--env-file`), by the engine's rules. systemd reads that file by other rules, and it would give what the service user writes there to every line, root lines included.

The backup alert, the code rollback and the watchdog:

```shell
sudo install -d -m 0755 "/etc/systemd/system/dedalo-backup-alert@$I.service.d"
render <<'EOF' | sudo tee "/etc/systemd/system/dedalo-backup-alert@$I.service.d/10-dedalo-install.conf" >/dev/null
# dedalo-install @@INSTANCE@@ manual
[Service]
User=@@USER@@
Group=@@GROUP@@
Environment="DEDALO_BACKUP_STATE_DIR=@@BACKUP_DIR@@/state"
ExecStart=
ExecStart=/opt/dedalo/instances/@@INSTANCE@@/bin/dedalo-backup-alert.sh --mail-conf /etc/dedalo/backup-alert.conf dedalo-backup@@@INSTANCE@@.service
EOF
sudo install -d -m 0755 "/etc/systemd/system/dedalo-ts-rollback@$I.service.d"
render <<'EOF' | sudo tee "/etc/systemd/system/dedalo-ts-rollback@$I.service.d/10-dedalo-install.conf" >/dev/null
# dedalo-install @@INSTANCE@@ manual
[Service]
User=@@USER@@
Group=@@GROUP@@
ExecCondition=
ExecCondition=/opt/dedalo/instances/@@INSTANCE@@/bin/dedalo-code-rollback.sh --check --app-dir @@DIR@@/dedalo --backup-root @@DIR@@/backups/code
ExecStart=
ExecStart=/opt/dedalo/instances/@@INSTANCE@@/bin/dedalo-code-rollback.sh --no-restart --app-dir @@DIR@@/dedalo --backup-root @@DIR@@/backups/code --service dedalo-ts@@@INSTANCE@@ --socket "/run/dedalo-@@INSTANCE@@/dedalo_ts.sock"
EOF
sudo install -d -m 0755 "/etc/systemd/system/dedalo-ts-watchdog@$I.service.d"
render <<'EOF' | sudo tee "/etc/systemd/system/dedalo-ts-watchdog@$I.service.d/10-dedalo-install.conf" >/dev/null
# dedalo-install @@INSTANCE@@ manual
[Service]
ExecStart=
ExecStart=/opt/dedalo/instances/@@INSTANCE@@/bin/dedalo-ts-watchdog.sh --socket "/run/dedalo-@@INSTANCE@@/dedalo_ts.sock" --app-dir @@DIR@@/dedalo --backup-root @@DIR@@/backups/code --service dedalo-ts@@@INSTANCE@@.service --grace 900 --restart-unit dedalo-ts-restart@@@INSTANCE@@.service --rollback-unit dedalo-ts-rollback@@@INSTANCE@@.service
EOF
```

The watchdog runs as root, so its drop-in names no user. The rollback and the watchdog name the release tree and the code-update backup root explicitly, and never read them from the `.env`.

Then reload systemd and enable the server, **without** starting it. Do not enable the watchdog or the backup timer yet:

```shell
sudo systemctl daemon-reload
sudo systemctl enable "dedalo-ts@$I.service"
```

**Verify:** `systemctl cat "dedalo-ts@$I"` shows the template and the drop-in; `systemctl is-enabled "dedalo-ts@$I"` prints `enabled`. What each unit does is in [Production › `host_units`](production.md#host_units-the-systemd-units).

## `host_selinux` — SELinux on the RHEL family {#manual-host_selinux}

Installer: [Production › `host_selinux`](production.md#host_selinux-selinux-on-the-rhel-family).

Only on the RHEL family, and only when `getenforce` prints `Enforcing` or `Permissive`. Elsewhere, skip to the last command of this section.

**The file contexts.** The web server reads the socket's directory, the published client and the media; systemd reads the install folder's own subtrees, and the web server is denied them. Paths are written as regular expressions, so the install folder is written escaped, as `$E` (set with the variables). Add only the rules `sudo semanage fcontext -l -C` does not list yet:

```shell
sudo semanage fcontext -a -t httpd_var_run_t "/run/dedalo-$I(/.*)?"
sudo semanage fcontext -a -t httpd_sys_content_t "/srv/dedalo/$I(/.*)?"
sudo semanage fcontext -a -t httpd_sys_content_t "$ME(/.*)?"     # not when MEDIA is in /srv/dedalo/$I
sudo semanage fcontext -a -t httpd_sys_content_t "/var/lib/dedalo-install/acme/$I(/.*)?"   # Let's Encrypt only
sudo semanage fcontext -a -t var_lib_t "$E"                  # only if you CREATED the folder in host_identity
sudo semanage fcontext -a -t var_lib_t "$E/dedalo(/.*)?"
sudo semanage fcontext -a -t var_lib_t "$E/private(/.*)?"
sudo semanage fcontext -a -t var_lib_t "$E/backups(/.*)?"
```

A backup directory outside the install folder gets its own `var_lib_t` rule, escaped the same way. The socket's rule uses the `/run` spelling. RHEL 10's policy maps `/var/run` onto `/run` (`/etc/selinux/targeted/contexts/files/file_contexts.subs_dist`), and `semanage` refuses a rule written on the `/var/run` side (`conflicts with equivalency rule '/var/run /run'`). systemd creates the socket's directory at every start, and the rule labels it then.

**Relabel.** Root relabels the published client; the service user relabels its own folder (it owns it, whoever created it) and what is inside:

```shell
sudo restorecon -RF "/srv/dedalo/$I"
sudo restorecon -RF "/var/lib/dedalo-install/acme/$I"              # Let's Encrypt only
$RU /usr/sbin/restorecon -F "$DIR"                                  # only if you created the folder in host_identity
$RU /usr/sbin/restorecon -RF "$DIR/dedalo"
$RU /usr/sbin/restorecon -RF "$MEDIA"
$RU /usr/sbin/restorecon -RF "$DIR/private"
$RU /usr/sbin/restorecon -RF "$DIR/backups"
```

A folder you did not create, its parent and the account's other files (`~/.ssh`) are never relabelled, which is why the media does not go inside one ([the layout](#the-layout)): the second rule already labels `/srv/dedalo/$I/media`.

**The policy module** gives the engine its own domain, `dedalo_engine_t`. The web server may connect to that domain's sockets and to no other service's. The module is shared by every instance on the host. When `semodule -l` already lists `dedalo_engine`, look at `/var/lib/dedalo-install/selinux/dedalo_engine.cil` first. If it is byte-equal to your render, it is already loaded. If its sha256 (`sha256sum`) is listed in `$SRC/deploy/selinux/shipped_digests.json`, it is an earlier release's module: replace it with yours, as the installer does (the module only ever gains rules, so every instance keeps what it had). If the file is missing or its sha256 is not listed, the module is someone else's: stop, and do not replace it. (A file in `/var/lib/dedalo-install/selinux/staged/` counts as that file when the main one is missing: a load the installer was killed after.) Otherwise, load it. The render is loaded from `staged/` and copied to `dedalo_engine.cil` only **after** the load succeeded: that file is the record of what is loaded, which `--refresh-units` reads, so it must never claim a load that failed.

```shell
sudo install -d -o root -g root -m 0700 /var/lib/dedalo-install/selinux /var/lib/dedalo-install/selinux/staged
sed 's/@@STAMP@@/dedalo-install/' "$SRC/deploy/selinux/dedalo_engine.cil.tpl" |
  sudo tee /var/lib/dedalo-install/selinux/staged/dedalo_engine.cil >/dev/null
sudo chmod 0600 /var/lib/dedalo-install/selinux/staged/dedalo_engine.cil
sudo semodule -X 400 -i /var/lib/dedalo-install/selinux/staged/dedalo_engine.cil &&
  sudo install -o root -g root -m 0600 /var/lib/dedalo-install/selinux/staged/dedalo_engine.cil /var/lib/dedalo-install/selinux/dedalo_engine.cil &&
  sudo rm /var/lib/dedalo-install/selinux/staged/dedalo_engine.cil
sudo restorecon -F "/opt/dedalo/bun/$PIN/bun"
```

No SELinux boolean is changed.

**Verify:** `sudo semodule -l | grep dedalo_engine`; `stat -c %C "/opt/dedalo/bun/$PIN/bun"` contains `dedalo_engine_exec_t`; `sudo ls -Zd "/srv/dedalo/$I" "$MEDIA" "$DIR/dedalo" "$DIR/private"`.

**On every system**, the release's hand-over directory has served its purpose. Remove it:

```shell
sudo rm -rf /var/lib/dedalo-install/release-by-hand
```

## `host_first_boot` — the first start {#manual-host_first_boot}

Installer: [Production › `host_first_boot`](production.md#host_first_boot-the-first-start).

Start the server, then wait until `/health` answers `200` on the socket **and** every database migration is recorded. The first boot runs the boot migrations, and on a large ontology that can take minutes. The installer waits up to 45 minutes, and stops at once when systemd gives the unit up.

```shell
sudo systemctl start "dedalo-ts@$I.service"
until [ "$($RU /usr/bin/curl -s -o /dev/null -w '%{http_code}' --max-time 10 --unix-socket "$SOCK" http://localhost/health)" = 200 ]; do
  systemctl is-failed --quiet "dedalo-ts@$I.service" && { echo "the server failed: sudo journalctl -u dedalo-ts@$I"; break; }
  sleep 3
done
$RU /usr/bin/env HOME="$DIR" "/opt/dedalo/bun/$PIN/bun" run --cwd "$DIR/dedalo" "$DIR/dedalo/scripts/ops/boot_status.ts" --json
# {"applied":<n>,"pending":[]} — run it again until pending is empty
```

If the loop says that the server failed, or never ends, check whether the server refused to boot. `systemctl show -p Result --value "dedalo-ts@$I"` printing `exit-code`, with `ExecMainStatus` `78`, means it is not installed for the unit's environment. Read the `[boot] REFUSED` line in `sudo journalctl -u "dedalo-ts@$I"`. A `503` whose body says `"data_version":{"state":"unreachable"}` is a database still on a Dédalo v6 data version: the v6 → v7 migration never ran on it ([Migrating from v6 › after you migrate](migrating_from_v6.md#symptom-cause-fix-after-you-migrate-v7-host-phase-d-onward)). A `503` whose body says `"boot_schema":"waiting"`, with `[boot] the installed data version could not be read` in the journal, is a server that does not reach its database: it starts serving by itself once it does. If you correct `.env` for it, restart the unit: the server reads its configuration only when it starts. After several failed starts systemd refuses new ones for up to five minutes; `sudo systemctl reset-failed "dedalo-ts@$I"` clears them, then start it again.

On the RHEL family with SELinux, the engine must run in its own domain:

```shell
/usr/bin/ps -o label= -p "$(systemctl show -p MainPID --value "dedalo-ts@$I")"   # …:dedalo_engine_t:…
```

**Verify:** `systemctl status "dedalo-ts@$I" --no-pager` shows `active (running)`; `sudo ls -l "$SOCK"` is `srw-rw----`, owned by the service user and group. The server opens the socket and sets that mode itself: only the service user and group can connect. Never widen it. Its directory guards it too: `ls -ld /run/dedalo-$I` is `drwxr-x---`, service user and service group, so only the service group (the web server's user among it) reaches the socket.

## `host_watchdog` — arm the watchdog {#manual-host_watchdog}

Installer: [Production › `host_watchdog`](production.md#host_watchdog-arm-the-watchdog).

Only now, after the first boot has finished: a watchdog armed earlier would kill the first boot in the middle of its migrations.

```shell
sudo systemctl enable --now "dedalo-ts-watchdog@$I.timer"
```

**Verify:** `systemctl is-active "dedalo-ts-watchdog@$I.timer"` prints `active`.

## `host_web_http` — the plain-HTTP site (Let's Encrypt only) {#manual-host_web_http}

Installer: [Production › `host_web_http`](production.md#host_web_http-the-plain-http-site-lets-encrypt-only).

With your institution's certificate, skip to [`host_tls`](#manual-host_tls).

On nginx, the web server's user joins the service group, through which it reaches the socket, the media and the published client. A reload is enough, because the workers start again with the new membership. On Apache the host's account joins no instance group: each instance runs its own Apache backend, under its own account, and the host's Apache only proxies to it ([`host_web_site`](#manual-host_web_site)). Apache needs an empty directory as the `DocumentRoot` of every site instead:

```shell
id -nG "$WEBUSER" | grep -qw "$G" || sudo usermod -aG "$G" "$WEBUSER"   # nginx only
sudo install -d -o root -g root -m 0755 /var/www/empty                  # Apache only: the empty DocumentRoot
```

Apache needs the modules `ssl headers http2 rewrite proxy proxy_http`. Check with `apache2ctl -M` on Debian and Ubuntu, or `httpd -M` on the RHEL family. Enable a missing one with `sudo a2enmod <module> && sudo systemctl restart apache2` on Debian and Ubuntu (a restart, as `a2enmod` advises), or with its package and `LoadModule` line under `/etc/httpd/conf.modules.d/` on the RHEL family. The installer checks them, lists the command on the Review's *To do* list, and stops at this step while one is missing; enabling modules is the system administrator's job. The installer never sets `ServerTokens`, a server-wide directive: set `ServerTokens Prod` in the global configuration yourself if you want the `Server:` header not to name the system and version.

Write the first stage of the site: the plain-HTTP server with the challenge root, and the redirect to HTTPS.

```shell
# nginx
render <<'EOF' | sudo tee "/etc/nginx/conf.d/dedalo-$I.conf" >/dev/null
# dedalo-install @@INSTANCE@@ manual
# Dédalo instance @@INSTANCE@@ — WRITTEN BY THE INSTALLER (scripts/install.ts, production
# route) or by docs/install/manual_install.md, which renders the same bytes. Every other
# site, the default site and the global configuration are untouched. An installer resume
# compares this file with its own render: change the answers and re-run the installer;
# a by-hand host edits it only where manual_install.md says.

limit_req_zone $binary_remote_addr zone=dedalo_@@INSTANCE@@_api_ip:10m rate=20r/s;
limit_req_zone $binary_remote_addr zone=dedalo_@@INSTANCE@@_upload_ip:10m rate=100r/s;
limit_req_zone $binary_remote_addr zone=dedalo_@@INSTANCE@@_tiles:10m rate=100r/s;
upstream dedalo_@@INSTANCE@@ { server unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock; }

server {
	listen 80;
	listen [::]:80;
	server_name @@SERVER_NAME@@;
	server_tokens off;
	disable_symlinks if_not_owner;
	location ^~ /.well-known/acme-challenge/ {
		root /var/lib/dedalo-install/acme/@@INSTANCE@@;
		default_type text/plain;
	}
	location / { return 301 https://$host$request_uri; }
}
EOF
```

```shell
# Apache
render <<'EOF' | sudo tee "$SITE" >/dev/null   # SITE: the Apache line of your system (Debian/Ubuntu sites-available, RHEL family conf.d)
# dedalo-install @@INSTANCE@@ manual
# Dédalo instance @@INSTANCE@@ — WRITTEN BY THE INSTALLER (scripts/install.ts, production
# route) or by docs/install/manual_install.md, which renders the same bytes. Every other
# site, the default site and the global configuration are untouched. An installer resume
# compares this file with its own render: change the answers and re-run the installer;
# a by-hand host edits it only where manual_install.md says.

<VirtualHost *:80>
	ServerName @@SERVER_NAME@@
	DocumentRoot /var/www/empty
	Alias /.well-known/acme-challenge/ /var/lib/dedalo-install/acme/@@INSTANCE@@/.well-known/acme-challenge/
	<Directory /var/lib/dedalo-install/acme/@@INSTANCE@@>
		Require all granted
	</Directory>
	RewriteEngine On
	# Only this site's own name: any other Host is refused (421), never served.
	RewriteCond %{HTTP_HOST} !^@@SERVER_NAME_RE@@(:80)?$ [NC]
	RewriteRule ^ - [R=421,L]
	RewriteCond %{REQUEST_URI} !^/\.well-known/acme-challenge/
	RewriteCond %{HTTP_HOST} ^([^:]+)
	RewriteRule ^ https://%1%{REQUEST_URI} [R=301,L]
</VirtualHost>
EOF
sudo a2ensite "dedalo-$I"                             # Debian and Ubuntu only
```

Then test, and reload. A reload applies **every** pending change of the web server's configuration, not only this site's:

```shell
sudo nginx -t && sudo systemctl reload "$WEBSVC"                     # nginx
sudo apachectl configtest && sudo systemctl reload "$WEBSVC"          # Apache
```

**Verify:** `curl -I "http://$NAME/"` answers with a redirect to `https://`.

## `host_tls` — the certificate {#manual-host_tls}

Installer: [Production › `host_tls`](production.md#host_tls-the-certificate).

**Let's Encrypt.** One certificate per instance, named `dedalo-<i>`, renewed by the distribution's timer. Its deploy hook reloads the web server:

```shell
sudo test -s "/etc/letsencrypt/live/dedalo-$I/fullchain.pem" || \
  sudo certbot certonly --webroot -w "/var/lib/dedalo-install/acme/$I" -d "$NAME" -m "$EMAIL" \
    --agree-tos --non-interactive --cert-name "dedalo-$I" --deploy-hook "systemctl reload $WEBSVC"
sudo systemctl enable --now "$CERTBOT_TIMER"
```

Add `--staging` to try the challenge against the staging authority first. Its certificate is not trusted by browsers, so issue the real one afterwards (`sudo certbot certonly … --cert-name "dedalo-$I" --force-renewal` without `--staging`). A failed request is almost always DNS or port 80: see [Troubleshooting › Let's Encrypt](troubleshooting.md#lets-encrypt-fails).

**A local certificate authority** (an intranet with no public name, a test machine without a domain). The root-owned copy of `deploy/dedalo-tls-rotate.sh` from [`host_runtime`](#manual-host_runtime) makes it — the same script the docker route and every rotation use, so do not write certificates with `openssl` by hand. Give every address staff type as a `--host`, the public address first: the authority certifies exactly those names, never one below them, so no name may lie inside another (adding one later means a new authority, and the name in the site file you write in `host_web_site`). The certificate directory is root's; the script makes the keys `0600`:

```shell
TLS=/opt/dedalo/instances/$I/tls
CACERT="--cacert $TLS/dedalo-local-ca.pem"      # only with a local CA: this host's curl does not trust it by itself
sudo install -d -o root -g root -m 0755 "/opt/dedalo/instances/$I/tls"
test -s "$TLS/fullchain.pem" -a -s "$TLS/dedalo-local-ca.pem" || \
  sudo /opt/dedalo/instances/$I/bin/dedalo-tls-rotate.sh --mode local-ca --host "$NAME" \
    --dir "/opt/dedalo/instances/$I/tls" --no-reload --quiet
# more addresses: --host "$NAME" --host dedalo.lan (names only by hand: an IP address needs the
# installer, which claims it in the host's catch-all — reverse_proxy.md, Reaching an instance by IP address)
[ "$SELINUX_MODULE" = true ] && sudo semanage fcontext -a -t cert_t "/opt/dedalo/instances/$I/tls(/.*)?" &&
  sudo restorecon -RF "/opt/dedalo/instances/$I/tls"
```

In the full site of [`host_web_site`](#manual-host_web_site), the certificate lines name `$TLS/fullchain.pem` and `$TLS/privkey.pem` instead of the Let's Encrypt paths, and every extra address joins the server name: nginx's `server_name` lists them all; Apache adds `ServerAlias <the others>` under `ServerName` and its name guard reads `!^(<name>|<other>…)(:<port>)?$`, each name with its dots escaped.

The certificate renews itself from the same authority, so the staff computers never trust anything again: the drop-in of the renewal unit, then its timer (a daily check; the script acts only in the certificate's last 30 days, then reloads the web server):

```shell
sudo install -d -m 0755 "/etc/systemd/system/dedalo-tls-renew@$I.service.d"
render <<'EOF' | sudo tee "/etc/systemd/system/dedalo-tls-renew@$I.service.d/10-dedalo-install.conf" >/dev/null
# dedalo-install @@INSTANCE@@ manual
[Service]
ExecStart=
ExecStart=/opt/dedalo/instances/@@INSTANCE@@/bin/dedalo-tls-rotate.sh --mode renew --dir /opt/dedalo/instances/@@INSTANCE@@/tls --reload systemd --unit @@WEB_SERVICE@@
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now "dedalo-tls-renew@$I.timer"
```

Then trust `$TLS/dedalo-local-ca.pem` on every staff computer, once — [Production › Done](production.md#done) says how on each system. `openssl x509 -in "$TLS/dedalo-local-ca.pem" -noout -fingerprint -sha256` prints the fingerprint to compare there.

**Your institution's files** are used where they are, never copied. Check that they name the address, are valid now (renew under 30 days) and pair with each other:

```shell
openssl x509 -in <fullchain> -noout -subject -ext subjectAltName -enddate
[ "$(openssl x509 -in <fullchain> -noout -pubkey | sha256sum)" = "$(openssl pkey -in <key> -pubout | sha256sum)" ] && echo pair
```

This host must trust the chain (the public probe verifies it with this host's `curl`): `openssl verify -untrusted <fullchain> <fullchain>` prints `OK` once your authority is in the system trust store. Until then it fails with *unable to get local issuer certificate*, or *self-signed certificate in certificate chain* when the file carries the authority's own certificate: install it as in [`host_preflight`](#manual-host_preflight).

On the RHEL family, the web server must be able to read them: keep them under `/etc/pki/tls`, or label their directory `cert_t` with `semanage fcontext` and `restorecon`, as the local CA's directory is labelled above.

**Verify:** with Let's Encrypt, `sudo certbot certificates --cert-name "dedalo-$I"` and `systemctl is-enabled "$CERTBOT_TIMER"`. With a local CA, `openssl verify -CAfile "$TLS/dedalo-local-ca.pem" -untrusted "$TLS/dedalo-issuing-ca.pem" "$TLS/fullchain.pem"` prints `OK` and `systemctl is-enabled "dedalo-tls-renew@$I.timer"` prints `enabled`. With your own files, `openssl x509 -noout -subject -enddate -in <fullchain>` names the address and a date ahead; once the site is up, `openssl s_client -connect "$NAME:443" -servername "$NAME" </dev/null | grep 'Verify return code'` prints `0 (ok)`.

## `host_web_site` — the full site {#manual-host_web_site}

Installer: [Production › `host_web_site`](production.md#host_web_site-the-full-site).

The full site serves HTTPS, the API routes to the socket, the published client and the media gate. It is written after the first boot, because the engine generates the media rules at boot. What each part of the file does, and why, is in [The web server site](reverse_proxy.md).

If you skipped [`host_web_http`](#manual-host_web_http) (your institution's certificate), add the web server's user to the service group (nginx) or create `/var/www/empty` (Apache) first, as shown there.

**The media rules.** The web server never reads the rule files in the media tree, which the service user writes. A script run as root renders its own copy of them: it accepts a file only if it is this release's rules, with only the values the engine fills in changed, and refuses anything else. The site always includes that copy. With `DEDALO_MEDIA_ACCESS_MODE=false` the copy holds only the hardening (no access gate), so the site is the same in every mode, and changing the mode later means running this command again, never editing the site. With the gate on (`private` or `publication`), add `--require-source`: the engine has booted and writes the rule file in every mode, so a missing file means the media tree is not mounted, and the script refuses instead of installing the copy without the gate. On Apache, add `--apache`, and use `/etc/apache2/dedalo` (Debian and Ubuntu) or `/etc/httpd/dedalo` (RHEL family) in place of `/etc/nginx/dedalo`:

```shell
sudo install -d -o root -g root -m 0755 /etc/nginx/dedalo
sudo /opt/dedalo/instances/$I/bin/dedalo-media-rules.sh --source "$MEDIA" --dest "/etc/nginx/dedalo/$I" --media-dir media
```

On nginx, one host-wide file includes the media map, whose variables are global to nginx. Write it only if no other instance on this host has written it already:

```shell
if ! test -e /etc/nginx/conf.d/dedalo-00-media-map.conf; then
  MAP_OWNER=true   # this instance writes the map: its host record says so
  render <<'EOF' | sudo tee /etc/nginx/conf.d/dedalo-00-media-map.conf >/dev/null
# dedalo-install media map — WRITTEN BY THE INSTALLER. The media gate's map variables
# are global to nginx: ONE instance's map (its root-owned, validated copy) is included
# here for every Dédalo instance on this host (the installer refuses an instance whose
# map differs — keep same-host instances at the same release).
include /etc/nginx/dedalo/@@INSTANCE@@/media_protection_map.conf;
EOF
fi
```

When the file exists, it names another instance's copy. Both instances must run the same release, because the map is shared.

**Apache: the instance's own web backend.** Skip this on nginx. On Apache, every instance runs its own Apache, `dedalo-web@<i>.service`, as the account `dw_<i>`, whose only group is the service group, on a loopback port of its own (`648`–`704`). The port is below 1024, so only root can listen on it: no other account on the host can take the backend's place while it restarts. The unit gives the backend that one capability, for that one port. It alone reads the instance's files: the published client, the media and the media rules. The host's Apache serves TLS and the name guard, and passes every request to it. So the host's account joins no instance group, and no instance's backend can read another instance's files. A random header, the proxy secret, shows that a request came through the host's site: the backend refuses every other request with `403`, so no other account on the host can use its port ([One Apache backend per instance](reverse_proxy.md#one-apache-backend-per-instance)).

The account. If `dw_$I` already exists, `id -nG` must print the service group alone; anything else means another account has that name: stop.

```shell
id "dw_$I" >/dev/null 2>&1 || sudo useradd --system --gid $G --no-user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "dw_$I"
id -nG "dw_$I"
```

The kernel must keep these ports for root: this must print a number above `704` (the default is `1024`). If it does not, stop: set `net.ipv4.ip_unprivileged_port_start` back to `1024` in a file under `/etc/sysctl.d/` and load it (`sysctl --system`), so that it also lasts across a reboot.

```shell
cat /proc/sys/net/ipv4/ip_unprivileged_port_start
```

The port: the lowest one of the range that nothing listens on and no other instance's host record names:

```shell
taken=$(sudo grep -rhoE '"web_backend_port": *[0-9]+' /var/lib/dedalo-install/instances 2>/dev/null | grep -oE '[0-9]+$')
for p in $(seq 648 704); do
  printf '%s\n' $taken | grep -qx "$p" && continue
  ss -ltnH "sport = :$p" | grep -q . && continue
  BPORT=$p; break
done
echo "$BPORT"
```

With SELinux (`$SELINUX_MODULE` is `true`), label the port and the backend's runtime directory. The policy module of [`host_selinux`](#manual-host_selinux) declares the port's type, and lets Apache use only ports of that type. Add only the rules `sudo semanage port -l -C` and `sudo semanage fcontext -l -C` do not list yet:

```shell
sudo semanage port -a -t dedalo_web_port_t -p tcp "$BPORT"
sudo semanage fcontext -a -t httpd_var_run_t "/run/dedalo-web-$I(/.*)?"
```

The proxy secret: one random value, in two root-owned files. The host side is readable by root only, the backend side by the service group too. The value reaches the files through a shell function, never as a command's argument, which every account on the host can read in the process list. Each file is created empty with its mode first, so it is never readable by others:

```shell
SECRET=$(openssl rand -hex 32)
secret() { while IFS= read -r line; do printf '%s\n' "${line//@@SECRET@@/$SECRET}"; done; }
sudo install -o root -g root -m 0600 /dev/null "$RULES/frontend_secret.conf"
secret <<'EOF' | sudo tee "$RULES/frontend_secret.conf" >/dev/null
# The proxy secret of this instance's backend (web/apache_backend.ts) — root only.
RequestHeader set X-Dedalo-Backend "@@SECRET@@"
EOF
sudo install -o root -g $G -m 0640 /dev/null "$RULES/backend_secret.conf"
secret <<'EOF' | sudo tee "$RULES/backend_secret.conf" >/dev/null
# The proxy secret (web/apache_backend.ts): only the host's vhost reaches this backend.
RewriteCond %{HTTP:X-Dedalo-Backend} !=@@SECRET@@
RewriteRule ^ - [F,L]
EOF
unset SECRET
```

The backend's configuration, beside the media rules:

```shell
render <<'EOF' | sudo tee "$RULES/backend.conf" >/dev/null
# dedalo-install @@INSTANCE@@ manual
# Dédalo instance @@INSTANCE@@ — ITS OWN WEB BACKEND (dedalo-web@@@INSTANCE@@,
# account dw_@@INSTANCE@@, group @@GROUP@@ only — owner ruling E4).
# WRITTEN BY THE INSTALLER (scripts/install.ts, production route; --refresh-units) or by
# docs/install/manual_install.md, which renders the same bytes. The host Apache proxies
# this instance's site here and never reads its files (web/apache_backend.ts).

ServerRoot @@RULES_DIR@@
DefaultRuntimeDir /run/dedalo-web-@@INSTANCE@@
PidFile /run/dedalo-web-@@INSTANCE@@/httpd.pid
Mutex file:/run/dedalo-web-@@INSTANCE@@ default
Listen 127.0.0.1:@@BACKEND_PORT@@
<IfModule !mpm_event_module>
	LoadModule mpm_event_module @@MODULE_DIR@@/mod_mpm_event.so
</IfModule>
<IfModule !unixd_module>
	LoadModule unixd_module @@MODULE_DIR@@/mod_unixd.so
</IfModule>
<IfModule !authz_core_module>
	LoadModule authz_core_module @@MODULE_DIR@@/mod_authz_core.so
</IfModule>
<IfModule !alias_module>
	LoadModule alias_module @@MODULE_DIR@@/mod_alias.so
</IfModule>
<IfModule !mime_module>
	LoadModule mime_module @@MODULE_DIR@@/mod_mime.so
</IfModule>
<IfModule !rewrite_module>
	LoadModule rewrite_module @@MODULE_DIR@@/mod_rewrite.so
</IfModule>
<IfModule !headers_module>
	LoadModule headers_module @@MODULE_DIR@@/mod_headers.so
</IfModule>
<IfModule !setenvif_module>
	LoadModule setenvif_module @@MODULE_DIR@@/mod_setenvif.so
</IfModule>
<IfModule !dir_module>
	LoadModule dir_module @@MODULE_DIR@@/mod_dir.so
</IfModule>
<IfModule !remoteip_module>
	LoadModule remoteip_module @@MODULE_DIR@@/mod_remoteip.so
</IfModule>
<IfModule !proxy_module>
	LoadModule proxy_module @@MODULE_DIR@@/mod_proxy.so
</IfModule>
<IfModule !proxy_http_module>
	LoadModule proxy_http_module @@MODULE_DIR@@/mod_proxy_http.so
</IfModule>
<IfModule !reqtimeout_module>
	LoadModule reqtimeout_module @@MODULE_DIR@@/mod_reqtimeout.so
</IfModule>

ServerName https://@@SERVER_NAME@@:443
UseCanonicalName Off
ServerTokens Prod
ServerSignature Off
TraceEnable Off
Timeout 300
RequestReadTimeout header=20-40,MinRate=500 body=20,MinRate=500
TypesConfig /etc/mime.types
# The journal (journalctl -u dedalo-web@<i>): no log file this account must own.
ErrorLog syslog:daemon
LogLevel warn
# The client address the host's proxy wrote (it alone reaches this port: the secret below).
RemoteIPHeader X-Forwarded-For
RemoteIPInternalProxy 127.0.0.1
<Directory />
	Options FollowSymLinks
	AllowOverride None
	Require all denied
</Directory>

# THE WORK SITE — the first vhost is the default: every Host but the one below.
<VirtualHost 127.0.0.1:@@BACKEND_PORT@@>
	DocumentRoot /var/www/empty
	RewriteEngine On
	Include @@RULES_DIR@@/backend_secret.conf
	RequestHeader unset X-Dedalo-Backend
	ProxyPreserveHost On
	ProxyTimeout 300
	ProxyPass /health unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/health
	ProxyPass /api/v1/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/api/v1/
	ProxyPass /dedalo/core/api/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/dedalo/core/api/
	ProxyPass /dedalo/lib/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/dedalo/lib/
	ProxyPass /dedalo/tools/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/dedalo/tools/
	ProxyPass /dedalo/core/tools_common/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/dedalo/core/tools_common/
	ProxyPass /dedalo/install/import/ontology/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/dedalo/install/import/ontology/
	ProxyPass /dedalo/install/code/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/dedalo/install/code/
	ProxyPass /dedalo/install/import/hierarchy/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/dedalo/install/import/hierarchy/
	ProxyPass /dedalo/install/seed_build/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/dedalo/install/seed_build/
	ProxyPass /dedalo/ai_models/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/dedalo/ai_models/
	ProxyPass /dedalo/upload_tmp/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/dedalo/upload_tmp/
	ProxyPass /dedalo/core/component_text_area/tag/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/dedalo/core/component_text_area/tag/
	ProxyPass /dedalo/export/artifact/ unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/dedalo/export/artifact/
	ProxyPassReverse /health unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost/health
	ProxyPass /dedalo/media !
	# The app page and every HTML document: the engine (its Content-Security-Policy — RCY-057).
	ProxyPassMatch "^(/dedalo/(?!media/)(?:[^/]+/)*(?:[^/]*\.x?html?)?)$" "unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock|http://localhost$1"
	ProxyPass /dedalo !
	RedirectMatch 302 "^/dedalo/?$" /dedalo/core/page/
	RedirectMatch 302 "^/dedalo/core/?$" /dedalo/core/page/
	RedirectMatch 302 "^/$" /dedalo/core/page/
	Alias /dedalo/media @@DIR@@/media
	<Directory @@DIR@@/media>
		AllowOverride None
		Options -Indexes -ExecCGI -FollowSymLinks +SymLinksIfOwnerMatch
		Require all granted
		# The media gate: root's own render of the engine's .htaccess (deploy/dedalo-media-rules.sh
		# --apache — RCX-245). The instance's own .htaccess is never read (AllowOverride None);
		# always included — with the gate off it is the OFF render (RCY-058).
		Include @@RULES_DIR@@/media_protection.conf
	</Directory>
	Alias /dedalo /srv/dedalo/@@INSTANCE@@/client/dedalo
	<Directory /srv/dedalo/@@INSTANCE@@/client/dedalo>
		Options -Indexes -FollowSymLinks +SymLinksIfOwnerMatch
		AllowOverride None
		Require all granted
		Header set Cache-Control "no-cache"
	</Directory>
</VirtualHost>

# THE PUBLICATION SITE'S MEDIA (a one-machine publication host, `shared` mode): only the
# reserved Host its vhost sets; Rule B alone, from the publication agent's pushed include —
# absent until the first push, and then nothing is served. No secret: published media only.
<VirtualHost 127.0.0.1:@@BACKEND_PORT@@>
	ServerName publication-media.dedalo.invalid
	DocumentRoot /var/www/empty
	RequestHeader unset X-Dedalo-Backend
	RedirectMatch 404 "^(?!/dedalo/media/)"
	IncludeOptional @@RULES_DIR@@/publication/dedalo_media_publication.apache.conf
</VirtualHost>
EOF
```

The unit's drop-in:

```shell
sudo install -d -m 0755 "/etc/systemd/system/dedalo-web@$I.service.d"
render <<'EOF' | sudo tee "/etc/systemd/system/dedalo-web@$I.service.d/10-dedalo-install.conf" >/dev/null
# dedalo-install @@INSTANCE@@ manual
[Service]
User=dw_@@INSTANCE@@
Group=@@GROUP@@
ExecStartPre=@@HTTPD@@ -t -f @@RULES_DIR@@/backend.conf
ExecStart=
ExecStart=@@HTTPD@@ -DFOREGROUND -f @@RULES_DIR@@/backend.conf
SocketBindDeny=any
SocketBindAllow=tcp:@@BACKEND_PORT@@
EOF
```

The two `SocketBind` lines let the backend open its own port and no other. Only a systemd built with `+BPF_FRAMEWORK` enforces them (`systemctl --version` shows it). The one of RHEL 9 and the one of Ubuntu 24.04 are not, and ignore both lines: there, the backend's configuration alone says which port it opens.

Start the backend. The unit tests its configuration itself before every start (the drop-in's `ExecStartPre`), as `dw_<i>` and after systemd has made its runtime directory `/run/dedalo-web-<i>`. Do not run `apache2 -t -f` / `httpd -t -f` on `backend.conf` as root before the first start: the configuration names that runtime directory, which exists only while the unit runs, so the test fails on the missing directory, whatever the configuration says. A failed test fails the start; `journalctl -u "dedalo-web@$I.service"` shows why.

```shell
sudo systemctl daemon-reload
sudo systemctl enable --now "dedalo-web@$I.service"
```

**Verify:** `systemctl is-active "dedalo-web@$I.service"` prints `active`; `curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:$BPORT/"` prints `403` (no proxy secret).

**The site file, nginx** (Let's Encrypt):

```shell
render <<'EOF' | sudo tee "/etc/nginx/conf.d/dedalo-$I.conf" >/dev/null
# dedalo-install @@INSTANCE@@ manual
# Dédalo instance @@INSTANCE@@ — WRITTEN BY THE INSTALLER (scripts/install.ts, production
# route) or by docs/install/manual_install.md, which renders the same bytes. Every other
# site, the default site and the global configuration are untouched. An installer resume
# compares this file with its own render: change the answers and re-run the installer;
# a by-hand host edits it only where manual_install.md says.

limit_req_zone $binary_remote_addr zone=dedalo_@@INSTANCE@@_api_ip:10m rate=20r/s;
limit_req_zone $binary_remote_addr zone=dedalo_@@INSTANCE@@_upload_ip:10m rate=100r/s;
limit_req_zone $binary_remote_addr zone=dedalo_@@INSTANCE@@_tiles:10m rate=100r/s;
upstream dedalo_@@INSTANCE@@ { server unix:/run/dedalo-@@INSTANCE@@/dedalo_ts.sock; }

server {
	listen 80;
	listen [::]:80;
	server_name @@SERVER_NAME@@;
	server_tokens off;
	disable_symlinks if_not_owner;
	location ^~ /.well-known/acme-challenge/ {
		root /var/lib/dedalo-install/acme/@@INSTANCE@@;
		default_type text/plain;
	}
	location / { return 301 https://$host$request_uri; }
}

server {
	listen 443 ssl;
	listen [::]:443 ssl;
	http2 on;
	server_name @@SERVER_NAME@@;
	server_tokens off;
	ssl_certificate     /etc/letsencrypt/live/dedalo-@@INSTANCE@@/fullchain.pem;
	ssl_certificate_key /etc/letsencrypt/live/dedalo-@@INSTANCE@@/privkey.pem;
	ssl_protocols       TLSv1.2 TLSv1.3;
	access_log @@LOG_DIR@@/dedalo-@@INSTANCE@@.access.log;
	error_log  @@LOG_DIR@@/dedalo-@@INSTANCE@@.error.log;
	disable_symlinks if_not_owner;
	# Request bodies (body_limits.ts): 9m everywhere = the engine's
	# authenticated API JSON cap (SERVER_MAX_JSON_BODY_AUTH_BYTES) + headroom; an API
	# multipart upload is moved to /__dedalo_upload/ (SERVER_MAX_BODY_BYTES + headroom).
	client_max_body_size 9m;
	set $dedalo_upload_route "${request_method}:${http_content_type}";
	if ($dedalo_upload_route ~ "^POST:multipart/form-data") {
		rewrite ^/(api/v1/|dedalo/core/api/)(.*)$ /__dedalo_upload/$1$2 last;
	}
	add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
	add_header X-Content-Type-Options "nosniff" always;
	add_header X-Frame-Options "SAMEORIGIN" always;
	add_header Referrer-Policy "strict-origin-when-cross-origin" always;
	# The media gate: root's own render of the rules the engine generates
	# (deploy/dedalo-media-rules.sh — never the instance-writable file itself). Always
	# included: with the gate off it is the OFF render (hardening, no access gate), so
	# turning the gate on is a copy refresh, never a new site (RCY-058).
	include /etc/nginx/dedalo/@@INSTANCE@@/media_protection.conf;
	open_file_cache off;
	location = /health {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
	location ~ ^/(api/v1/|dedalo/core/api/) {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		limit_req zone=dedalo_@@INSTANCE@@_api_ip burst=40 nodelay;
		proxy_read_timeout 300s;
		proxy_send_timeout 300s;
		proxy_buffering off;
		proxy_request_buffering off;
	}
	location = /dedalo/core/api/v1/map_tile {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		limit_req zone=dedalo_@@INSTANCE@@_tiles burst=400 nodelay;
		proxy_read_timeout 300s;
		proxy_send_timeout 300s;
		proxy_buffering off;
		proxy_request_buffering off;
	}
	location ^~ /__dedalo_upload/ {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		internal;
		client_max_body_size 288m;
		rewrite ^/__dedalo_upload(/.*)$ $1 break;
		limit_req zone=dedalo_@@INSTANCE@@_upload_ip burst=100 nodelay;
		proxy_read_timeout 300s;
		proxy_send_timeout 300s;
		proxy_buffering off;
		proxy_request_buffering off;
	}
	location /dedalo/lib/ {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
	location /dedalo/tools/ {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
	location /dedalo/core/tools_common/ {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
	location /dedalo/install/import/ontology/ {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
	location /dedalo/install/code/ {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
	location /dedalo/install/import/hierarchy/ {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
	location /dedalo/install/seed_build/ {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
	location /dedalo/ai_models/ {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
	location /dedalo/upload_tmp/ {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
	location = /dedalo/core/component_text_area/tag/ {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
	location ^~ /dedalo/export/artifact/ {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		proxy_buffering off;
	}
	location = /dedalo { return 302 /dedalo/core/page/; }
	location = /dedalo/ { return 302 /dedalo/core/page/; }
	location = /dedalo/core { return 302 /dedalo/core/page/; }
	location = /dedalo/core/ { return 302 /dedalo/core/page/; }
	location ~ "^/dedalo/(?!media/)(?:[^/]+/)*(?:[^/]*\.x?html?)?$" {
		proxy_pass http://dedalo_@@INSTANCE@@;
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
	location /dedalo/ {
		alias /srv/dedalo/@@INSTANCE@@/client/dedalo/;
		etag on;
		add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
		add_header X-Content-Type-Options "nosniff" always;
		add_header X-Frame-Options "SAMEORIGIN" always;
		add_header Referrer-Policy "strict-origin-when-cross-origin" always;
		add_header Cache-Control "no-cache";
		gzip on;
		gzip_types text/css application/javascript application/json image/svg+xml;
		gzip_min_length 1024;
		location ~* \.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf)$ {
			add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
			add_header X-Content-Type-Options "nosniff" always;
			add_header X-Frame-Options "SAMEORIGIN" always;
			add_header Referrer-Policy "strict-origin-when-cross-origin" always;
			add_header Cache-Control "public, max-age=3600";
		}
	}
	location = / { return 302 /dedalo/core/page/; }
	location   / { return 404; }
}
EOF
```

**The site file, Apache** (Let's Encrypt). It serves no file itself: everything goes to the instance's own backend, with the proxy secret:

```shell
render <<'EOF' | sudo tee "$SITE" >/dev/null   # SITE: the Apache line of your system (Debian/Ubuntu sites-available, RHEL family conf.d)
# dedalo-install @@INSTANCE@@ manual
# Dédalo instance @@INSTANCE@@ — WRITTEN BY THE INSTALLER (scripts/install.ts, production
# route) or by docs/install/manual_install.md, which renders the same bytes. Every other
# site, the default site and the global configuration are untouched. An installer resume
# compares this file with its own render: change the answers and re-run the installer;
# a by-hand host edits it only where manual_install.md says.

<VirtualHost *:80>
	ServerName @@SERVER_NAME@@
	DocumentRoot /var/www/empty
	Alias /.well-known/acme-challenge/ /var/lib/dedalo-install/acme/@@INSTANCE@@/.well-known/acme-challenge/
	<Directory /var/lib/dedalo-install/acme/@@INSTANCE@@>
		Require all granted
	</Directory>
	RewriteEngine On
	# Only this site's own name: any other Host is refused (421), never served.
	RewriteCond %{HTTP_HOST} !^@@SERVER_NAME_RE@@(:80)?$ [NC]
	RewriteRule ^ - [R=421,L]
	RewriteCond %{REQUEST_URI} !^/\.well-known/acme-challenge/
	RewriteCond %{HTTP_HOST} ^([^:]+)
	RewriteRule ^ https://%1%{REQUEST_URI} [R=301,L]
</VirtualHost>

<VirtualHost *:443>
	ServerName @@SERVER_NAME@@
	Protocols h2 http/1.1
	SSLEngine on
	SSLCertificateFile    /etc/letsencrypt/live/dedalo-@@INSTANCE@@/fullchain.pem
	SSLCertificateKeyFile /etc/letsencrypt/live/dedalo-@@INSTANCE@@/privkey.pem
	SSLProtocol -all +TLSv1.2 +TLSv1.3
	DocumentRoot /var/www/empty
	ErrorLog @@LOG_DIR@@/dedalo-@@INSTANCE@@.error.log
	CustomLog @@LOG_DIR@@/dedalo-@@INSTANCE@@.access.log combined
	RewriteEngine On
	# Only this site's own name: any other Host is refused (421), never served.
	RewriteCond %{HTTP_HOST} !^@@SERVER_NAME_RE@@(:443)?$ [NC]
	RewriteRule ^ - [R=421,L]
	# Request bodies (body_limits.ts): the engine's authenticated API JSON cap
	# (SERVER_MAX_JSON_BODY_AUTH_BYTES) + headroom everywhere; an API multipart
	# upload gets SERVER_MAX_BODY_BYTES + headroom. Refused on the declared length:
	# httpd does not apply LimitRequestBody to a proxied request. A length of 16+
	# digits is past every limit: refused too, never skipped as unreadable.
	RewriteCond expr "req('Content-Length') =~ /^[0-9]{16,}$/"
	RewriteRule ^ - [R=413,L]
	RewriteCond expr "req('Content-Length') =~ /^[0-9]{1,15}$/ && req('Content-Length') -gt 301989888"
	RewriteRule ^ - [R=413,L]
	RewriteCond expr "req('Content-Length') =~ /^[0-9]{1,15}$/ && req('Content-Length') -gt 9437184 && !(%{REQUEST_URI} =~ m#^/(api/v1/|dedalo/core/api/)# && req('Content-Type') =~ m#^multipart/form-data#)"
	RewriteRule ^ - [R=413,L]
	# THIS INSTANCE'S OWN BACKEND (dedalo-web@@@INSTANCE@@ — owner ruling E4): the host
	# never reads its files; the include carries the proxy secret (root only).
	Include @@RULES_DIR@@/frontend_secret.conf
	# The client's own X-Forwarded-For is dropped: the backend trusts this hop's
	# (mod_remoteip), so a forged list from a client on the loopback would be believed.
	RequestHeader unset X-Forwarded-For early
	ProxyPreserveHost On
	ProxyPass / http://127.0.0.1:@@BACKEND_PORT@@/ connectiontimeout=5 timeout=300
	ProxyPassReverse / http://127.0.0.1:@@BACKEND_PORT@@/
	Header always set Strict-Transport-Security "max-age=31536000; includeSubDomains"
	Header always set X-Content-Type-Options "nosniff"
	Header always set X-Frame-Options "SAMEORIGIN"
	Header always set Referrer-Policy "strict-origin-when-cross-origin"
</VirtualHost>
EOF
sudo a2ensite "dedalo-$I"                             # Debian and Ubuntu only, if not done in host_web_http
```

Two variations of these files:

- **Your institution's certificate.** Put its two paths on the `ssl_certificate`/`ssl_certificate_key` lines (or `SSLCertificateFile`/`SSLCertificateKeyFile` on Apache), and delete the challenge lines from the plain-HTTP server: the `location ^~ /.well-known/acme-challenge/ { … }` block on nginx; the `Alias /.well-known/…` line, its `<Directory …>` block and the one line `RewriteCond %{REQUEST_URI} !^/\.well-known/acme-challenge/` on Apache (the other two `RewriteCond` lines stay).
- **Ports other than 80 and 443.** Change the `listen` and `<VirtualHost>` ports, and add the HTTPS port to the redirect: `https://$host:8443$request_uri` on nginx, `https://%1:8443%{REQUEST_URI}` on Apache. Apache also needs a `Listen` line in its global configuration, and the chosen ports in the two name guards: `(:80)?` becomes `(:8080)?` and `(:443)?` becomes `(:8443)?`. A browser sends such a port with the name, so a guard left as printed answers every page with `421`. The plain-HTTP site of [`host_web_http`](#manual-host_web_http) takes the same changes, and the checks below name the port too: `https://$NAME:8443/…` and `--resolve "$NAME:8443:127.0.0.1"`.

**The catch-all site (nginx).** A web server answers a name no site declares with its default site, which on a host with only Dédalo sites would be an instance. On nginx, one host-wide site, written once, takes that place for ports 80 and 443 and serves nothing ([The catch-all site](reverse_proxy.md#the-catch-all-site)). Skip it when this instance uses other ports, or when the file already exists (another instance wrote it). Apache needs no such file: each of its virtual hosts above refuses any `Host` but its own with `421`.

```shell
test -e /etc/nginx/conf.d/dedalo-00-default.conf || render <<'EOF' | sudo tee /etc/nginx/conf.d/dedalo-00-default.conf >/dev/null
# dedalo-install catch-all
# Answers every name no site of this host declares, so an unknown name never reaches an
# instance. The default BY ORDER (this file sorts first), never `default_server`: a
# default_server another site declares stays the default. Shared by every Dédalo
# instance; removed with the last one. Written by the installer: never edit it.
server {
	listen 80;
	listen [::]:80;
	server_name dedalo-catch-all.invalid;
	return 444;
}
server {
	listen 443 ssl;
	listen [::]:443 ssl;
	server_name dedalo-catch-all.invalid;
	ssl_reject_handshake on;
}
EOF
```

The file is the default site **by order**, never with `default_server`: `conf.d` is read before `sites-enabled`, and the file sorts before every `dedalo-<i>.conf`. A site of yours that declares `listen … default_server` (Debian's own `default` site does, on port 80) therefore stays the default for its port, and nginx never sees two defaults.

Test and reload, as in [`host_web_http`](#manual-host_web_http). If the test fails, put the previous file back before you reload: never leave the web server with a configuration it would refuse.

**Verify:** `sudo nginx -t` (or `sudo apachectl configtest`); `curl --fail $CACERT "https://$NAME/health"` (`$CACERT` is set in [`host_tls`](#manual-host_tls) for a local CA only, and empty otherwise); `curl -sk -o /dev/null -w '%{http_code}\n' --resolve other.invalid:443:127.0.0.1 https://other.invalid/` does not print `200` (nginx refuses the handshake and prints `000`; Apache answers `421`).

## `host_public_probe` — the instance through its public address {#manual-host_public_probe}

Installer: [Production › `host_public_probe`](production.md#host_public_probe-the-instance-through-its-public-address).

Check what an outside browser gets: `/health` answers `200` over HTTPS with a verified certificate chain. With the media gate on, the marker store and an unpublished file both answer `404` to an anonymous request. `--resolve` connects to this host, so split-horizon DNS or a router without hairpin NAT cannot fail a correct install:

```shell
$RU /usr/bin/install -D -m 0640 /dev/null "$MEDIA/image/thumb/dd_install_probe_dd0_0.jpg"
for path in /health /dedalo/media/.publication/auth/ /dedalo/media/image/thumb/dd_install_probe_dd0_0.jpg; do
  /usr/bin/curl -sS -o /dev/null -w "%{http_code} $path\n" --max-time 20 $CACERT \
    --resolve "$NAME:443:127.0.0.1" "https://$NAME$path"
done
# 200 /health · 404 /dedalo/media/.publication/auth/ · 404 /dedalo/media/image/thumb/dd_install_probe_dd0_0.jpg
$RU /usr/bin/rm -f "$MEDIA/image/thumb/dd_install_probe_dd0_0.jpg"
```

Give the reload a few seconds; the installer retries for up to 90 seconds. With a local CA, `$CACERT` names its file, as set in [`host_tls`](#manual-host_tls); without it every line prints `000`. Add `--insecure` only for a staging certificate. When a check fails, see [Troubleshooting › The public probe fails](troubleshooting.md#the-public-probe-fails). Then check the same from another machine: `curl --fail "https://$NAME/health"`.

## `host_backup_verify` — the first backup, verified {#manual-host_backup_verify}

Installer: [Production › `host_backup_verify`](production.md#host_backup_verify-the-first-backup-verified).

Run the backup set once and check its **outcome**, not its exit code. Only then arm the nightly timer:

```shell
sudo systemctl start --wait "dedalo-backup@$I.service"                # exit 0, 1 or 3: read the outcome below
$RU /usr/bin/cat "$BACKUP_DIR/state/LAST_OK"                          # written by this run: "  matrix_db: exit 0", "  media: exit 0", "  private: exit 0"
$RU /usr/bin/test ! -e "$BACKUP_DIR/state/BACKUP_FAILED" && echo no-failure
systemctl show -p Environment "dedalo-backup@$I" | grep -o 'DEDALO_BACKUP_EXPECTED_STORES=matrix_db media private'
sudo systemctl enable --now "dedalo-backup@$I.timer"
```

With the site-builder store, run `sudo systemctl start --wait "dedalo-backup-site-builder@$I.service"` too, and check that `sudo cat "/var/lib/dedalo-install/backup/$I/LAST_OK"` prints `  site_builder: exit 0`.

The set covers the database, the media and the private directory. The **semantic-search (RAG) database** is not in it: if you enable RAG, back that database up yourself. What each store holds, retention and the restore drill are in [backup](../administration/backup.md). A backup that has never been restored is a hypothesis: restore-test it into a scratch database at least once a quarter.

**Verify:** `systemctl list-timers "dedalo-backup@$I.timer"`.

## Register the instance on the host {#register-the-instance}

The installer keeps one record per instance in `/var/lib/dedalo-install/instances/<i>.json`. It reads these records for two things. It refuses a new instance that would share a user, a group or a folder with another. And when it undoes another instance (`--abort`), it keeps the shared pieces that a recorded instance still uses: the unit templates, `/opt/dedalo/bun/<pin>`, the `dedalo_engine` module, the nginx media map include and the catch-all site. Without a record, an installer `--abort` of a neighbouring instance could remove the templates and the runtime this instance runs on. Write it:

```shell
render <<'EOF' | sudo tee "/var/lib/dedalo-install/instances/$I.json" >/dev/null
{
	"instance": "@@INSTANCE@@",
	"bun_pin": "@@PIN@@",
	"templates": true,
	"selinux_module": @@SELINUX_MODULE@@,
	"nginx_map_owner": @@NGINX_MAP_OWNER@@,
	"catch_all": true,
	"web_backend_port": @@BACKEND_PORT@@,
	"media": "@@DIR@@/media",
	"user": "@@USER@@",
	"group": "@@GROUP@@",
	"install_dir": "@@DIR@@",
	"backup_dir": "@@BACKUP_DIR@@"
}
EOF
```

`"selinux_module"` is rendered from `$SELINUX_MODULE` (set with the variables): `true` whenever [`host_selinux`](#manual-host_selinux) applied on this host (the RHEL family, SELinux `Enforcing` or `Permissive`), whether you loaded the policy module or found it already loaded. The flag means *this instance uses the module*, and an installer `--abort` of another instance keeps the module only while a record says so. `"nginx_map_owner"` is rendered from `$MAP_OWNER`: `true` when [`host_web_site`](#manual-host_web_site) wrote `/etc/nginx/conf.d/dedalo-00-media-map.conf` for this instance, `false` when another instance had written it, and always `false` on Apache. In a shell other than the one that wrote the map, set `MAP_OWNER=true` by hand before rendering the record. Set `"catch_all": false` on Apache, if this instance uses other ports than 80 and 443, or if you skipped the catch-all because the file is not the installer's: the flag counts the instances that use the catch-all, and an `--abort` of another instance removes it only when no record says `true`. `"web_backend_port"` is rendered from `$BPORT`: on Apache, the port of this instance's own backend, set in [`host_web_site`](#manual-host_web_site), so that no other install takes it; `null` when it is unset (nginx). In a shell other than the one that chose it, set `BPORT` by hand first. `"media"` is your `$MEDIA`: change the printed path when you set another one.

The record also lets the installer judge this instance's units when it upgrades a shared template for another instance on the host: there is no install record to re-render from, so it compares the drop-ins and the manifest of [`host_units`](#manual-host_units) with what this page writes for the user, group and folders in the record, the runtime its server drop-in's `ExecStart` names and the `DEDALO_PROXY_BODY_LIMITS` record that drop-in carries. Keep them as printed. The record's `bun_pin` is what an `--abort` of another instance counts before it removes a shared runtime: if you move this instance to another Bun pin, update `bun_pin` too. When a later release changes them, the installer keeps the earlier template and names the files to rewrite from that release's page; rewrite them, run `sudo systemctl daemon-reload`, and the next re-render of any instance upgrades the template ([Several instances › Re-rendering the units](multi_instance.md#re-rendering-the-units)).

## After the install

The instance is now the same as one the installer built, so everything after the install is on the Production page:

- open `https://<address>/dedalo/core/page/`, log in as `root`, create an admin user, then users and projects ([After the install](index.md#after-the-install));
- [tuning `.env`](production.md#tuning-env), [changing the media access mode](production.md#changing-the-media-access-mode), [adding a domain ontology](production.md#adding-a-domain-ontology-later) and the [optional subsystems](production.md#optional-subsystems);
- [verify, then harden](production.md#verify-then-harden): the whole path once, a reboot test, and the settings that must keep their production values;
- [what the installer does not do after the install](production.md#what-the-installer-does-not-do-after-the-install): refreshing the root-run scripts after a release that changes them, a new Bun pin, and removing an instance. These stay manual on every host.

## A migrated v6 host {#a-migrated-v6-host}

A v6 installation [migrated to v7](migrating_from_v6.md) can be installed with the installer, as an [existing project](migrating_from_v6.md#61-do-not-run-the-installer). To build its host by hand instead, use this page with three differences:

- **[`host_identity`](#manual-host_identity).** On an in-place upgrade, the v6 service user and its home already exist. Use that account as it is, and give it a group of its own ([Phase E › Give the adopted user its own group](migrating_from_v6.md#82-give-the-adopted-user-its-own-group)). Choose an install folder that it owns.
- **[`host_engine`](#manual-host_engine)** is not run. The migration restores the database into the empty one from [`host_database`](#manual-host_database), and its Phase C writes `.env`. Phase D verifies the result.
- **The units onwards** ([`host_units`](#manual-host_units) to [`host_backup_verify`](#manual-host_backup_verify)) come after Phase D, as [Phase E](migrating_from_v6.md#8-phase-e-run-it-as-a-service). `SERVER_UNIX_SOCKET` in `.env` must be `/run/dedalo-<i>/dedalo_ts.sock`, and `MEDIA_PATH` must be the page's `$MEDIA`: `$DIR/media`, where the carried-over media usually already is, or its own path when it is elsewhere (see [the layout](#the-layout)). Set it in Phase C. Every file and rule on this page names that path — the site, the SELinux label, the media rules and the public probe.

## Several instances by hand {#several-instances-by-hand}

Repeat the page with another instance name. Everything instance-specific follows the name: the units (`dedalo-ts@<i>`), the socket, the database, `/srv/dedalo/<i>`, the root bin directory and the site file. Each instance needs its own user, group and folder. The account name, its home and the instance name need not agree, because the drop-ins say each of them explicitly. The shared pieces — the templates, the runtime of a pin, the policy module and the nginx media map — are installed once and stay byte-equal. Same-host instances therefore run the same release. `DB_POOL_MAX` is per process: budget the sum against PostgreSQL's `max_connections`. [Several instances on one host](multi_instance.md) explains what each instance must not share.

The installer's unit names are reserved for this procedure. Never write a different file under the name of a template (`dedalo-ts@.service` and its siblings): the installer refuses to install another instance on a host where one differs.

## The single-unit set (hosts set up before 2026-10-12) {#the-single-unit-set}

Hosts set up by hand before this page used a different unit set: `deploy/dedalo-ts.service` and its siblings, one unit per installation, rendered from three placeholders. These units are still shipped and still checked, so a host that runs them keeps working, and the commands below stay valid for it. A **new** hand install uses the templates above instead: only the templates are identical to what the installer writes.

??? note "The layout, the render and the web server of the single-unit set"

    | | A single instance | Several instances, one per domain |
    | --- | --- | --- |
    | instance directory (service user's) | `/opt/dedalo/app/` | `/home/my_domain.org/dedalo/` |
    | the code | `/opt/dedalo/app/master_dedalo/` | `/home/my_domain.org/dedalo/master_dedalo/` |
    | root bin directory: runtime `bun` and root-run scripts | `/opt/dedalo/bin/` | `/usr/local/lib/dedalo/my_domain.org/bin/` |
    | service user and group | `dedalo` | one per instance, for example `my_domain` |
    | `MEDIA_PATH` | `/srv/dedalo/media/` | `/srv/dedalo/my_domain.org/media/` |
    | socket (`RuntimeDirectory=dedalo`) | `/run/dedalo/dedalo_ts.sock` | one directory per instance |

    | Placeholder | What |
    | --- | --- |
    | `DEDALO_USER` | the service user. In `dedalo-backup-alert@.service` it is also the `Group=`: change that line when the group has another name. The other units set only `User=`, so they run with the user's primary group |
    | `INSTANCE_DIR` | the instance directory (the service user's) |
    | `@ROOT_BIN_DIR@` | the root bin directory (root's, outside the instance directory) |

    Install the root-run scripts into the root bin directory, then render the units, substituting all three placeholders as whole words. Both come from `$SRC`, the root-owned release copy verified in [`host_runtime`](#manual-host_runtime) — never from the instance directory: its service user can rewrite those files, and root runs them:

    ```shell
    DEDALO_USER=dedalo INSTANCE_DIR=/opt/dedalo/app ROOT_BIN_DIR=/opt/dedalo/bin
    sudo install -m 0755 "$SRC"/deploy/dedalo-code-rollback.sh "$SRC"/deploy/dedalo-ts-watchdog.sh \
      "$SRC"/deploy/dedalo-backup-step.sh "$SRC"/deploy/dedalo-db-backup.sh "$SRC"/deploy/dedalo-tree-backup.sh \
      "$SRC"/deploy/dedalo-site-builder-backup.sh "$SRC"/deploy/dedalo-backup-alert.sh "$ROOT_BIN_DIR/"
    for unit in "$SRC"/deploy/dedalo-ts*.service "$SRC"/deploy/dedalo-ts*.timer "$SRC"/deploy/dedalo-backup*.service "$SRC"/deploy/dedalo-backup.timer; do
      sed -e "s|\<DEDALO_USER\>|$DEDALO_USER|g" -e "s|\<INSTANCE_DIR\>|$INSTANCE_DIR|g" \
          -e "s|@ROOT_BIN_DIR@|$ROOT_BIN_DIR|g" "$unit" | sudo tee "/etc/systemd/system/${unit##*/}" >/dev/null
    done
    grep -nE '\<(DEDALO_USER|INSTANCE_DIR)\>|@[A-Z_]+@' /etc/systemd/system/dedalo-ts*.service /etc/systemd/system/dedalo-backup*.service
    for f in /etc/systemd/system/dedalo-ts*.service /etc/systemd/system/dedalo-backup*.service; do
      sed -n 's/^Exec[A-Za-z]*=[-+@:!]*\([^ ][^ ]*\).*/\1/p' "$f" | while read -r x; do [ -x "$x" ] || echo "$f: $x is not executable"; done
    done
    ```

    The last two commands must print nothing. The second runs each unit's `Exec` programs through `test -x`: it also catches a unit rendered by an older copy of this loop, whose whole-word expression for the root bin directory leaves `@/opt/dedalo/bin@/bun`, which the `grep` does not match. The loop installs `deploy/dedalo-backup-alert@.service` as `/etc/systemd/system/dedalo-backup-alert@.service`: the **same name** as the installer's alert template, with a different body. A host running the single-unit set can therefore never also host instances of the installer or of this page: the installer refuses a host whose template differs, and this page's `host_units` stops on it. On the RHEL family, change `postgresql.service` to `postgresql-18.service` in the server unit's `After=` and `Wants=`. `SERVER_UNIX_SOCKET=/run/dedalo/dedalo_ts.sock` in `.env` must sit under the unit's `RuntimeDirectory`. Then `sudo systemctl daemon-reload` and `sudo systemctl enable --now dedalo-ts.service dedalo-ts-watchdog.timer dedalo-backup.timer`. The rollback and watchdog units read restore points from `INSTANCE_DIR/backups/code` (their `--backup-root`, which outranks `.env`), so a code update refuses any other backup folder: do not set `DEDALO_BACKUP_PATH` in `.env`. That folder must be on the filesystem of the code (updates and rollbacks rename the tree): do not mount other storage there. To have restore points on other storage too, copy them there. The site is the [hand-written one](reverse_proxy.md#a-site-written-by-hand). On nginx the web server's user joins the service group, and nginx is then **restarted**; on Apache the host's account joins no group — the site's own backend, `deploy/apache-backend.conf` run as an account whose only group is the service group, reads the instance's files.

    Several installations on one host give each its own unit names (for example `dedalo-ts-my_domain.service`), and rename every reference between them: the `OnFailure=`, `Wants=`, `Requisite=`, `After=` and `Also=` lines, the `--service`, `--socket` and unit arguments of the watchdog and rollback lines, and `RuntimeDirectory=` with the socket under it.
