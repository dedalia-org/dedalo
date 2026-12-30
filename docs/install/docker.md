# Docker

> See also: [Installation hub](index.md) · [Installer reference](installer_reference.md) · [Production install](production.md) · [Trial](quickstart.md) · [The web server site](reverse_proxy.md) · [Troubleshooting](troubleshooting.md)

The Docker route installs Dédalo as a compose stack on one host: the engine, PostgreSQL and nginx in containers, the data in Docker volumes. It is the same architecture the [Production route](production.md) builds natively — the engine on a unix socket, PostgreSQL behind it, a web server in front with TLS and **the engine-enforced media gate**. The installer builds the whole stack for you; this page explains how to run it, what each step does, and how to operate the stack afterwards.

!!! info "Docker or Trial"
    The [Trial route](quickstart.md) runs the *simple* stack: plain HTTP and no media protection, for an evaluation. This page is the *full* stack, for a collection that is going to be used.

## What you need

A checklist; each item is explained below.

| Need | Check |
| --- | --- |
| Docker Engine + Compose v2 plugin ≥ 2.24.4 | `docker compose version` |
| your user in the `docker` group | `docker info` works without `sudo` |
| `git` | `git --version` |
| `curl` | `curl --version` |
| `unzip` | `unzip -v` |
| `sha256sum` (coreutils) | `sha256sum --version` |
| `cosign` (official image only) | `cosign version` |
| about 8 GiB free for Docker | `df -h /var/lib/docker` |
| ports 80 and 443 free | `sudo ss -tlnp \| grep -E ':(80\|443)\b'` prints nothing |
| a fully qualified address | e.g. `dedalo.museum.example` |
| a certificate plan | Let's Encrypt, local CA, or your institution's files |

The installer checks the Docker items on its *System check* screen and tells you how to fix what is missing. It never installs Docker or changes group membership: do that first.

### 1. Docker Engine and Compose

You need **Docker Engine** and the **Compose v2 plugin, 2.24.4 or newer** (the `docker compose` command). The legacy standalone `docker-compose` v1 cannot read the stack's profiles and health-gated dependencies, and an older plugin cannot read the installer's override.

**Ubuntu:**

```shell
sudo apt install docker.io docker-compose-v2 docker-buildx
```

**Debian, RHEL, AlmaLinux, Rocky:** install from Docker's own repository, following [docs.docker.com/engine/install](https://docs.docker.com/engine/install/) for your distribution. On the RHEL family that procedure first removes the `podman` and `runc` packages the system ships — expected, see the note below; `buildah` stays installed, and the stack never uses it.

**macOS:** install Docker Desktop.

Then check the version:

```shell
docker compose version
```

!!! warning "Podman is not supported"
    Neither Podman nor its `podman-docker` compatibility package works: the stack relies on Docker's compose plugin, its volume ownership and its restart policies. Use Docker Engine.

### 2. Run Docker as your own user

Run the installer as yourself, never with `sudo`: `sudo` would start it as root, and everything it writes in the checkout would end up owned by root. For Docker to answer you without `sudo`, add your user to the `docker` group (not needed on macOS with Docker Desktop):

```shell
sudo usermod -aG docker "$USER"
```

The new group applies to new logins only. Log out and in again, or open it in the current shell:

```shell
newgrp docker
```

Check that Docker answers without `sudo`:

```shell
docker info
```

Membership of `docker` is root-equivalent — exactly what running docker through `sudo` already was.

### 3. Host tools

**`git`**, to get the checkout ([Get Dédalo](index.md#get-dedalo)) and, with a local build, to update it later.

**`curl`**, **`unzip`** and **`sha256sum`** (from `coreutils`), for the downloads and checks the installer and the update scripts make. Minimal systems may not have them:

```shell
sudo apt install git curl unzip coreutils    # Debian, Ubuntu
sudo dnf install git curl unzip coreutils    # RHEL, AlmaLinux, Rocky
```

No `sudo` on Debian? See [Get Dédalo](index.md#get-dedalo): a Debian installed with a root password has none until you add it.

**`cosign`**, to verify the signature of an official image. Without it, choose a local build on the *Image* screen. Install it from the release binary of [sigstore/cosign](https://github.com/sigstore/cosign/releases), checked against that release's `cosign_checksums.txt` (`v3.1.4` is only an example: use the latest release). The same commands serve Debian, Ubuntu and the RHEL family, on `amd64` (use `arm64` for ARM hosts):

```shell
VERSION=v3.1.4
sudo install -d -o root -g root -m 0755 /usr/local/src/cosign
sudo curl -sSLo /usr/local/src/cosign/cosign-linux-amd64 "https://github.com/sigstore/cosign/releases/download/${VERSION}/cosign-linux-amd64"
sudo curl -sSLo /usr/local/src/cosign/cosign_checksums.txt "https://github.com/sigstore/cosign/releases/download/${VERSION}/cosign_checksums.txt"
(cd /usr/local/src/cosign && grep ' cosign-linux-amd64$' cosign_checksums.txt | sha256sum -c -)
sudo install -m 0755 /usr/local/src/cosign/cosign-linux-amd64 /usr/local/bin/cosign
```

The other installation methods are listed in the [Sigstore installation guide](https://docs.sigstore.dev/cosign/system_config/installation/).

### 4. Disk and ports

**About 8 GiB free** under Docker's root directory: the engine image is about 2.5 GB, PostgreSQL about 0.7 GB, and a local build parks about 3 GB of build cache. Below that the database restore fails part-way, so the installer refuses first.

```shell
df -h /var/lib/docker
```

**Ports 80 and 443 free** on the host, or other ports chosen on the *Containers* screen. A host web server already listening there is the most common failure. This must print nothing:

```shell
sudo ss -tlnp | grep -E ':(80|443)\b'
```

### 5. The address and the certificate

**The address** is a fully qualified name (`dedalo.museum.example`), never `localhost` or an IP address — the installer refuses both. It names the site and the certificate, so it is the address everyone opens.

**The certificate**, one of:

| Choice | What it needs |
| --- | --- |
| Let's Encrypt | the name resolving publicly to this host, and port 80 reachable from the internet |
| a local certificate authority | the name resolving on the staff computers (internal DNS, or a hosts entry on each one) |
| your institution's certificate | its fullchain and key files, **issued by a CA this host trusts** |

The install's last step checks the site with this host's `curl`, against the system trust store. So a certificate from an internal CA needs that CA installed **on the host** first.

Debian and Ubuntu:

```shell
sudo cp /path/to/<ca>.crt /usr/local/share/ca-certificates/<name>.crt
sudo update-ca-certificates
```

RHEL family:

```shell
sudo cp /path/to/<ca>.crt /etc/pki/ca-trust/source/anchors/
sudo update-ca-trust
```

The certificate is asked after the *System check*, so that screen cannot see it: the **Review** lists a chain the host does not trust under *TO DO*, naming its issuer, before you type `yes` — and the run refuses it before anything is written.

!!! warning "Published ports bypass the host firewall"
    Docker writes its own packet-filter rules (nftables or iptables) for every published port, ahead of the host firewall's: a port the stack publishes is reachable from the network even when `firewalld` or `ufw` does not allow it. To restrict who reaches the stack, either publish on one address only — in `docker-compose.yml`, `"127.0.0.1:${DEDALO_HTTPS_PORT:-443}:443"` instead of `"${DEDALO_HTTPS_PORT:-443}:443"` (behind a proxy on the same host, for instance) — or filter in Docker's `DOCKER-USER` chain, which it consults before its own rules ([Docker and the firewall](https://docs.docker.com/engine/network/packet-filtering-firewalls/)).

!!! note "SELinux does not confine the containers"
    With Docker Engine's default configuration (no `"selinux-enabled": true` in `/etc/docker/daemon.json`) every container runs as the unconfined `spc_t` type on the RHEL family: `ps -eZ | grep spc_t` lists them, and SELinux denies them nothing. The production route's `dedalo_engine` policy module is a production-route piece and is not installed for the stack. What isolates the stack is Docker itself — its namespaces, its volumes, and a daemon only the `docker` group reaches.

## Run the installer

From the checkout of Dédalo ([Get Dédalo](index.md#get-dedalo)), as yourself:

```shell
sh install.sh
```

Choose **Docker** on the first screen (`--plain` asks the same questions one per line). Give no other flag: any answer flag, `--route` included, makes the run headless, and a headless run takes every answer from its flags or an answers file ([Command-line flags](installer_reference.md#command-line-flags)). The screens ask, in order:

| Screen | What it asks |
| --- | --- |
| **Install type** | the route |
| **System check** | nothing: it shows Docker, Compose and the free disk. A failed row must be fixed first |
| **Image** | where the image comes from: an **official** Dédalo registry (verified with `cosign`), a registry of your **own**, or a local **build** from this checkout's last commit. The official image is the one of the installer's **own release** — `7.0.1`, or `7.0.0-beta.7` for a prerelease; a development build has none: its Official and **Build** images are refused, and **Custom** is preselected. **Image version** is the image tag: leave it empty for the installer's own release — the only one accepted. See [where the image comes from](#choose-where-the-image-comes-from) |
| **TLS & address** | the public address, and the certificate: **Let's Encrypt** (with its email), a **local certificate authority** (with the other addresses staff type), or your institution's **files** |
| **Containers** | the published HTTP and HTTPS ports (`80` and `443`) |
| **Identity** | the institution's short code and full name, the install fingerprint (**Information** and **Info key** — keep the defaults), the locale and the time zone |
| **Ontologies** | the update servers (the official Dédalo servers, or none for an air-gapped install), an optional local ontology package, and the domain ontologies (Oral history, `oh`, built in) |
| **Thesauri**, **Languages** | the declared thesauri (created empty: only `lg` and the country toponymies carry terms), the languages |
| **Publication**, **Mail** | optional MariaDB publication target and SMTP relay — tested inside the container during the install |
| **Administrator** | the `root` password |
| **Review plan** | everything that will happen, and every command |

The database name and user (`dedalo`), the media root and the socket are fixed by the stack. The database password is **generated** during the install and never shown. The screens do not ask the media access mode: the stack takes its default (`publication`). A headless run can set it with `--media-access-mode`; later, set `DEDALO_MEDIA_ACCESS_MODE` in `.dedalo.env` and recreate the `dedalo` service (a stack installed by an earlier release first runs an image update, which renders its nginx site again: [the site follows the image](#3-the-engine-writes-the-media-rules-nginx-reads-them)).

At the Review, nothing has changed yet. It lists the answers, the steps and **every command each step will run**. Type `yes` to install, or `write <path>` to save the answers as an answers file (no secret in it) for `sh install.sh --answers <file>` later. A run from an answers file is headless and asks nothing, so it takes the `root` password from the environment (`DEDALO_INSTALL_ROOT_PASSWORD`) or from standard input (`--secrets-stdin`, one JSON object) — see [Secrets](installer_reference.md#secrets).

### An existing project {#an-existing-project}

To move a project that already has a v7 database into the stack, choose **Existing project** on the first screen, or give `--project existing`, and name its **backup file** ([An existing project](installer_reference.md#an-existing-project)). The installer copies the backup into the stack's private volume for the restore and removes that copy afterwards; it needs room for the copy and for the restored database.

The media lives in the volume `dedalo_media`. Copy it in **before** you run the installer, as the account of the containers (uid and gid `1000`):

```shell
docker run --rm -v dedalo_media:/media -v /path/to/the/media:/from:ro alpine \
  sh -c 'cp -a /from/. /media/ && chown -R 1000:1000 /media && chmod -R u+rwX,g+rX /media'
```

`/path/to/the/media` is the folder that holds `image/`, `av/`, `pdf/`, `svg/` and `3d/`. The command changes only the copy. Without the media the installer stops before it restores anything and prints this command; run it, then `--resume`. If the project has no media, give `--project-no-media`.

`--abort` keeps the volume `dedalo_media`, and `dedalo_pgdata` too unless the database in it is empty. A new install is refused while `dedalo_pgdata` is there. To install again, keep the backup file, delete that volume alone (`docker volume rm dedalo_pgdata`) and restore the backup again. Never use `down -v` for this: it deletes the media too.

## What the installer writes

Everything stays in the checkout and in Docker:

| Path | What it is |
| --- | --- |
| `.dedalo.env` | the stack's environment (`0600`): the database credentials with the generated password, the TLS decision (`DEDALO_NGINX_CONF`, `SESSION_COOKIE_SECURE`, `DEDALO_CERT_MOUNT`), the published ports (`DEDALO_HTTP_PORT`, `DEDALO_HTTPS_PORT`), the media access mode when you gave one, and [where the image comes from](#the-dedaloenv-keys). Never committed, never inside the image |
| `compose.override.yaml` | what the stack file cannot say through a variable: with Let's Encrypt, the renewal service and its volumes; otherwise an empty override |
| `deploy/nginx.docker.generated.conf` | the full stack's site: the same routes, headers and media gate as a production site, with **both media includes on** |
| `deploy/certs/` | the certificate material (`0700`): the local CA, and in `deploy/certs/served/` the key and certificate nginx serves — the only directory of it nginx mounts (`/etc/dedalo/certs` in the container; key `0600`). Let's Encrypt keeps its certificate in the `dedalo_letsencrypt` volume |
| `.dedalo-install/` | the installer's record of this install, for `--resume` and `--abort` |
| volumes `dedalo_*` | the data: `dedalo_pgdata` (the database), `dedalo_media`, `dedalo_private` (`.env`, sessions, state), `dedalo_backups`, `dedalo_client` (derived: republished at every start), `dedalo_nginx_rules` (derived: nginx's own checked copies of the media rules), `dedalo_socket`; with Let's Encrypt, `dedalo_letsencrypt` |

The engine's own configuration is not in `.dedalo.env`: it is `/private/.env`, inside the `private` volume, written by the engine steps.

## The steps

| Step | What it does | Verify by hand |
| --- | --- | --- |
| `stack_preflight` | refuses, before anything is pulled or written: Docker or Compose v2 missing, a daemon this user cannot reach, under 8 GiB free, a Dédalo instance already here (the `dedalo_private` volume), stack files of an earlier install (`.dedalo.env`, `compose.override.yaml`), an image version that is not the installer's, an official image without `cosign`, an official image the registry does not publish for this release, or any official image for a development build (see [which official image the installer asks for](#which-official-image-the-installer-asks-for)), an institution certificate that does not check out, or backup scripts the containers could not run | the refusal names each problem |
| `stack_image` | pulls the image and verifies its `cosign` signature and its version label — or builds it here with `--image-source build` through [the local builder](#a-local-build), printing each build step as it starts (a first build takes about 2 to 6 minutes on 2 CPUs, longer on a slow network or disk). The verified digest is pinned: a re-pull between the check and the run is refused | `docker image ls <image>` |
| `stack_tls` | Let's Encrypt (certbot in its own container, `--standalone` on port 80, before nginx exists), a local CA (`deploy/dedalo-tls-rotate.sh --mode local-ca`), or your files copied into `deploy/certs` | `ls deploy/certs`, or `docker volume ls \| grep letsencrypt` |
| `stack_files` | writes `.dedalo.env`, `compose.override.yaml` and the generated nginx site | the three files exist; `.dedalo.env` is `0600` |
| `stack_database` | starts PostgreSQL and waits for `pg_isready` | `ddc ps postgres` is *healthy* |
| `stack_engine` | runs the engine steps inside a throw-away container (`run --rm -T dedalo bun run scripts/install.ts --request-stdin --execute --events-jsonl`): the seed, the ontologies, the thesauri, the tools, the `root` password. Answers and secrets go on its standard input, never as `-e` (an environment value shows in `docker inspect`) | `ddc run --rm -T dedalo bun run scripts/install.ts --status --json` prints `"outcome":"complete"`; from the checkout, `sh install.sh --route docker --status --json` reports the same record |
| `stack_up` | starts the engine first, waits for its `/health` (by then it has written the media rule files nginx includes), then the rest of the stack — nginx always in a new container, because a container whose start failed (a port held by another program) comes back *Up* with no port published — and waits for nginx to stay up: running, not restarting, every port it declares published, `nginx -t` passing. If it does not, the step fails with nginx's own `[emerg]` line, or names the port it could not publish | `ddc ps`: `postgres` and `dedalo` *healthy*, `nginx` *Up* with `0.0.0.0:80->80/tcp` and `0.0.0.0:443->443/tcp` |
| `stack_health` | `/health` on the engine's socket, then through nginx over HTTPS with a verified chain, and the media gate: the marker store and an unpublished probe file both answer `404` to an anonymous request. A failed probe says why (`the certificate chain is not trusted by this host`, `nothing answers on that port`). A `--resume` that started the stack again (after an `--abort`, or a stopped stack) runs every probe again, the media gate included; one that re-did nothing probes `/health` again, read-only | [Verify](#verify) |

`ddc` in this table is the compose command with the stack's three files — see [Day-to-day operation](#day-to-day-operation).

If a step fails, the installer stops and prints how to go on:

```shell
sh install.sh --route docker --resume                              # fix the cause, then continue
sh install.sh --route docker --abort --confirm-database dedalo     # undo this install
```

`--abort` stops the stack and removes only what this install created: the files it wrote, the certificates it made, and the volumes it created (the database volume only with `--confirm-database`). The images are kept, and the abort names those it finds on the machine (of the stack's PostgreSQL and nginx images and the Dédalo image: an install stopped early may never have pulled nginx) with the `docker image rm` command that reclaims the space — on a completed install without the PostgreSQL image, whose container keeps running with the data until you remove the instance. A **completed** install is a live instance: `--abort` then undoes only the steps after `stack_engine` — it removes the `dedalo`, `nginx` and `backup` containers (and `certbot`) that exist, while PostgreSQL keeps running with the data — and `--resume` starts them again. After an [image update](#upgrading) it starts the version the update pinned in `.dedalo.env`, not the one you installed: it checks that image's version label and, for an official image, its signature again, so it needs the network. `ddc up -d` starts the same stack without the installer. Never put an older `DEDALO_VERSION` back to make a resume pass: the database may already be the newer release's. An install stopped inside `stack_up` before the `dedalo` container ever started has not served, and `--abort` removes it whole, database included. Removing a completed install is a job by hand: [Removing the stack](#removing-the-stack). See [Resume and abort](installer_reference.md#resuming-an-install-resume).

A `--resume` runs in line mode, not on the full screen, and asks again on the terminal for the secrets the remaining steps need.

When the install completes, open `https://<address>/dedalo/` (add `:<port>` for a non-standard HTTPS port) and log in as **`root`**. With a local certificate authority, the browser warns until you install `deploy/certs/dedalo-local-ca.pem` on that computer — how, on each system: [Production › Done](production.md#done). Then continue with [after the install](index.md#after-the-install).

The installer generates no secret for you to keep: `.dedalo.env` and the `private` volume hold the passwords it set, and the stored user passwords carry their own salt. A `DEDALO_SALT_STRING` line in an older `.env` is not read by v7.

## The stack

| Service | Image | Role |
| --- | --- | --- |
| `postgres` | `postgres:18.x` | the system of record |
| `dedalo` | `${DEDALO_IMAGE}:${DEDALO_VERSION}` — a published image, or one built here from `Dockerfile` | the engine; publishes its client into the `client` volume at every start |
| `backup` | the same image as `dedalo` | the scheduled backups ([backups](#backups-from-a-container)) |
| `nginx` | `nginx:1.x-alpine` | TCP, TLS, client statics (from the `client` volume), **the media gate** |
| `mariadb` | `mariadb:11.x` — profile `diffusion` | the publication target |
| `pgvector` | `pgvector/pgvector:0.x-pg18` — profile `rag` | the vector store |
| `certbot` | `certbot/certbot:v5.x` — on with Let's Encrypt | renews the certificate |

`postgres` and `pgvector` may use up to 1 GB of shared memory (`shm_size` in the stack file). Docker's default is 64 MB, and a search over a large thesaurus that needs more stops with `could not resize shared memory segment … No space left on device`. It is a ceiling, not memory set aside. A stack installed before this setting takes it when its containers are next recreated: `postgres` at the next [image update](#upgrading), `pgvector` with `ddc up -d`.

Every image that is not Dédalo's own is **pinned** in the stack file as `name:<version>@sha256:<digest>`: the readable version plus the exact bytes. Two installs of the same release run the same PostgreSQL, nginx and certbot, and a tag that moves upstream changes nothing on your machine. The pins move with Dédalo releases: update the checkout, and the next [image update](#upgrading) reconciles every service whose running image is not the stack file's pin (pulling the pin and recreating that one service), so an install never runs a release's engine beside another release's PostgreSQL or nginx; `ddc up -d` after a checkout update does the same by hand. The installer reads the images from the stack file, so it pulls, checks and names exactly these.

**A `compose.override.yaml` written for Let's Encrypt by an earlier installer** is brought up to date by the next [image update](#upgrading), when nobody edited it: the updater compares the file, byte for byte, with what the installers wrote, replaces it with this checkout's text, and brings the `certbot` and `nginx` services to it. The host updater does the same on its next pass. A file you edited is left alone, and the update says so. Compare it with the current text yourself:

```shell
bash -c '. deploy/dedalo-image-lib.sh; dedalo_install_override_text'
```

An edited override from before the pins still declares its own `certbot` service with the unpinned `certbot/certbot` image. Merged over the updated stack file, that service stays switched off: the certificate renewal would not start again, and the certificate would expire about 90 days later. The image updater refuses to drive such a stack and prints the repair. Do it before the next `ddc up -d`: in `compose.override.yaml`, replace every line from `  certbot:` down to (not including) the top-level `volumes:` line with

```yaml
  certbot:
    profiles: !reset []
```

then run `ddc up -d` and check that `ddc ps certbot` shows the service *Up*.

The two optional services are behind compose profiles, so they do **not** start unless you ask for them. Each one needs its password in `.dedalo.env` before its first start (without it the service refuses to start and names the key), and the engine needs the matching connection keys in `/private/.env`.

**MariaDB, the publication target.** Add to `.dedalo.env`:

```dotenv
DEDALO_DIFFUSION_DB_PASSWORD=<a password you choose>
```

and to `/private/.env` (inside the `private` volume), with the same password:

```dotenv
DEDALO_DIFFUSION_DB_HOST=mariadb
DEDALO_DIFFUSION_DB_USER=dedalo_pub
DEDALO_DIFFUSION_DB_PASSWORD=<the same password>
```

The service creates the database `web_dedalo`; another name or user goes into `.dedalo.env` first (`DEDALO_DIFFUSION_DB_NAME`, `DEDALO_DIFFUSION_DB_USER`). Then:

```shell
ddc --profile diffusion up -d
ddc restart dedalo
```

**pgvector, the [semantic index](../administration/ai/rag_cookbook.md).** Add to `.dedalo.env`:

```dotenv
DEDALO_RAG_DB_PASSWORD_CONN=<a password you choose>
```

and to `/private/.env`, with the same password:

```dotenv
DEDALO_RAG_DB_HOSTNAME_CONN=pgvector
DEDALO_RAG_DB_NAME=dedalo7_rag
DEDALO_RAG_DB_USERNAME_CONN=dedalo_rag
DEDALO_RAG_DB_PASSWORD_CONN=<the same password>
```

Then:

```shell
ddc --profile rag up -d
ddc restart dedalo
```

The service creates the empty database, and the engine creates its tables the first time it indexes a record. A service whose data already exists keeps the password it was created with: changing the line in `.dedalo.env` later does not change it.

**A new PostgreSQL, pgvector or MariaDB major is not a pin bump.** The major version of these three images is the format of the data on disk: a `postgres:19` container refuses a volume written by `postgres:18`, and MariaDB likewise. Dédalo's dependency updater therefore never proposes such a major (only minors and digest refreshes), and the [image updater](#upgrading) refuses to recreate one of these services when the stack file's major differs from the one running. Moving to a new major is a migration you run on purpose, with the engine stopped: dump the database with the old server (the stack's `backup` service writes a verified dump), stop the stack, move the old data volume aside, start the new major on an empty volume and restore the dump into it (`pg_upgrade` between two running servers is the alternative on a host that has both binaries) — then update the checkout to the release whose stack file pins the new major, and `ddc up -d`. The engine's own restore door does the restore half, run in the container: [Restoring a database dump in a container](#restoring-a-database-dump-in-a-container).

The image is **not** a thin Bun image. It also carries a `psql` client that is not older than the PostgreSQL server (an older client refuses to connect to a newer server) and the media toolchain (`ffmpeg`, ImageMagick, poppler, `ocrmypdf`). Both are why the image is large and a local build is slow — and why an image without them would install, then fail at the first upload.

The engine publishes the client of the image it runs into the `client` volume, and nginx serves it from there, never from your checkout. The browser client and the engine speak an exact protocol, so a client from another version breaks pages in ways that look like engine bugs; with the client in the image, they always change together.

### Two places: your host and the containers

Every path on this page lives in one of two places, and confusing them is the most common way to get lost.

| Where | Paths | How you reach them |
| --- | --- | --- |
| **The host** — your checkout | `docker-compose.yml`, `.dedalo.env`, `compose.override.yaml`, `deploy/nginx.docker.generated.conf`, `deploy/certs/` | an ordinary editor, from the checkout directory |
| **Inside the containers** — Docker volumes | `/srv/dedalo/media`, `/private`, `/backups`, `/run/dedalo`, `/srv/dedalo/client` | `ddc exec <service> …` only |

- `/srv/dedalo/` **does not exist on the host**, and it should not. Look inside a volume through a container: `ddc exec nginx ls -l /srv/dedalo/media/`. Never edit the raw volume data under `/var/lib/docker/volumes/`.
- **Every `nginx` command goes through the container**: `ddc exec nginx nginx -t`. A plain `nginx -t` tests the *host's* nginx, if it has one. `open() "/run/nginx.pid" failed (13: Permission denied)` is the tell.
- Not sure where the checkout is? `docker compose ls` prints the path of every running stack's compose file.

## Why the stack is built this way

Four container-specific problems shape the compose file. Read them before you change it: they are where container deployments of Dédalo go wrong.

### 1. The private directory has no parent to live in

Dédalo keeps every secret in a private directory that is a sibling of the code. Inside an image there is no writable parent directory above the code. **Solved by `DEDALO_PRIVATE_DIR=/private`** on a named volume: both the configuration reader and the installer honour that variable, so the whole tree moves together — `.env`, the session store, `ts_state.json`.

!!! danger "No volume, no secrets"
    Without a volume at `/private`, the `.env` the installer writes dies with the container, and the next start refuses (`not installed`, exit `78`) in front of a database that is no longer empty — an install you cannot repeat.

### 2. The socket is invisible across containers

Production serving is socket-only, and a socket in the container's private `/tmp` is invisible to the nginx container. **Solved by relocating the socket to a shared volume** (`SERVER_UNIX_SOCKET=/run/dedalo/dedalo_ts.sock`, the `socket` volume mounted in both). Connecting to a unix socket needs **write** permission on it, and the nginx container runs as another user, so the engine sets the socket to `0660` itself right after it starts listening, and the nginx container is a member of the engine account's group (gid `1000`). The socket volume is shared with nginx and nothing else, and no other account can connect: the engine believes the client address the proxy sends over this socket, so a socket anyone could open would let them choose their own address.

!!! tip "Never publish the TCP listener"
    `SERVER_TCP_PORT` adds a TCP listener, but on the container's own loopback (`127.0.0.1`, the `SERVER_TCP_HOST` default): no other container reaches it. Only with `SERVER_TCP_HOST=0.0.0.0` as well does the engine answer on `dedalo:3600` inside the network. If you ever set both, **never add a `ports:` mapping for it**: a published TCP port bypasses nginx — and with it TLS and the entire media gate.

### 3. The engine writes the media rules; nginx reads them

Media access control is enforced by the **web server**, using rule files the **engine generates** into `MEDIA_PATH`. So both containers mount the same media volume: the engine read-write (it writes the rules and the marker store), nginx read-only. nginx never reads the engine's files as configuration: when it starts, `deploy/dedalo-media-rules.sh` (mounted into the nginx container) checks that they are exactly this release's rules and makes its own copies in the `nginx_rules` volume, and the generated site includes those copies — `/etc/nginx/dedalo/docker/media_protection_map.conf` at `http{}` scope and `/etc/nginx/dedalo/docker/media_protection.conf` in the server. While nginx runs, the script looks at the files every few seconds: a changed media access mode and a renewed certificate are taken, tested and loaded without a command. The script knows the rules of one release, and a running container keeps the script it started with, so an image update that brings another script recreates `nginx` once the new engine is healthy. `ddc logs nginx` says when. If the engine's files are missing or are not this release's, nginx keeps the rules it is serving; at a start it serves the media to logged-in users only until they can be copied. It never serves media without a gate. The site includes the copies in **every** mode: with the media access mode off they still hold the hardening alone (no scripts, active documents or working files served, uploaded SVG as a download) without the access gate.

!!! note "The site follows the image"
    `deploy/nginx.docker.generated.conf` is written by the installer's `stack_files` step, and every [image update](#upgrading) renders it again (step 8) with the **new image's** own renderer and the answers the installer recorded in `.dedalo-install/`, so the site always matches the engine it fronts. A stack installed by an earlier release gets this release's site from its first image update once the checkout is updated (the update script is a host-side file). Keep `.dedalo-install/`: without it the update cannot render the site and stops before anything changes. **Do not edit it**: an edited file is kept as it is and stops following the image. Its second line is the sha256 of the lines below, which is how the update recognises an edit; a file without the installer's first line (`# dedalo-install docker …`) is kept too. The update says so and names the command that renders this release's site. A site written by a release before this one has no such second line: the update replaces it and keeps the old one as `….generated.conf.replaced`, so compare the two if you had edited it.

!!! warning "nginx reads media through the engine's group"
    The engine runs as `bun` (uid/gid `1000`) under `umask 0027`, so every media file is `640` inside `750` directories. nginx's workers run as `nginx`, so the stack puts that user into a gid-`1000` group inside the nginx container before nginx starts — the `addgroup` calls at the head of the service's `command:`. Keep them if you replace the command. `group_add: ["1000"]` does **not** do this (it reaches only the master process), and never "fix" a `403` with `chmod o+r`: it makes media world-readable.

### 4. Installing: once, from the terminal

The engine steps run in a throw-away container before the stack starts, so no install surface is ever served (there is none: a server that is not installed refuses to start, exit `78`). Docker's `restart: unless-stopped` has no per-exit-code exception, so a `dedalo` container started by hand before the install restarts about once a minute, printing that refusal each time.

## Choose where the image comes from

Dédalo publishes the engine image — built once per release, signed, and identical byte for byte wherever it is published — to its own registry and to public mirrors. The Image screen (or `--image-source`) chooses where this installation takes it from, and the choice is recorded in `.dedalo.env`: every later update comes from the same place.

| Choice | What happens | Good for |
| --- | --- | --- |
| **`official`** | the stack pulls the published image from one of Dédalo's registries; its signature is verified with `cosign` | almost every installation — no build on your server |
| **`custom`** (`--image-repository`) | the stack pulls from a registry of your own, trusted as pulled | an institution that keeps every image it runs in its own registry |
| **`build`** | the image is built here, from this checkout's last commit (committed files only, so it reports the release it was built from and the commit date, like the production route) | an air-gapped host, a modified image, a version no registry publishes |

Whatever the source, the image's version must be the installer's own release: the engine steps run inside the image with this installer's request format.

<a id="official-images-are-stable-releases-only"></a>

### Which official image the installer asks for

The installer knows which release it is from the git tag of the checkout or release archive it runs from, and shows it in its header: `7.0.0` for a stable release, `7.0.0-beta.7 (prerelease)` for a prerelease, `7.0.0-dev (development build)` for a commit that carries no release tag. That name decides the image:

| The installer is | Image tag | Official |
| --- | --- | --- |
| a stable release (`7.0.0`) | `7.0.0` | the Review asks the registry for `:7.0.0` |
| a prerelease (`7.0.0-beta.7`) | `7.0.0-beta.7` | the Review asks the registry for `:7.0.0-beta.7` — never for `:7.0.0`, which is the stable release's image |
| a development build (`7.0.0-dev`) | `7.0.0-dev` | refused straight away, no registry is asked: no published image holds this commit, and a local build of a development checkout is not an image install. **Custom** is preselected |

A local build is tagged and labelled with the same tag, `.dedalo.env` pins it as `DEDALO_VERSION`, and the engine's `/health` reports the release itself (`7.0.0-beta.7`, or `7.0.0-dev` for a development build).

The Review asks the registry before you type `yes` (`docker manifest inspect`, then `docker buildx imagetools inspect`, as you — nothing is pulled). When the official image of this release is not published — a prerelease whose image is not out yet, for example — the Review says so and does not offer to install: your answers are kept — go back to the Image screen, choose **Build** (`--image-source build`; a first build takes about 2 to 6 minutes on 2 CPUs, longer on a slow network or disk) or a registry of your own that holds an image of this release (`--image-source custom`), and review again. While it asks, the screen shows `checking the official image <image>…`; it asks once each time the Review is built, and each question waits at most 15 seconds — a registry that does not answer by then counts as not reachable, never as "not published". When the registry cannot be reached (no network, a proxy, a firewall that drops the connection), the Review says it could not be checked, in plain words — `the registry did not answer within 15 s` or `could not reach ghcr.io` — and lets you install: `stack_image` then reports what the pull found. Docker's own error message is written to the run's log, `<checkout>/.dedalo-install/install.log`, not shown on the Review.

### Dédalo's registries

The list is kept in the repository (`engineering/image_registries.json`) and this table is generated from it. The **primary** registry is the one Dédalo runs itself; the **mirrors** carry the same images on public infrastructure. *Not yet available* means Dédalo does not publish there yet: no address is given, and neither the installer nor the update tools offer it.

<!-- BEGIN GENERATED — engineering/image_registries.json · regenerate: bun run registries:gen -->
| Registry | Repository | Role | Status |
|---|---|---|---|
| Dédalo registry (gitdedalo) | — | primary | not yet available — The OCI registry on the gitdedalo host has not been stood up yet (it needs TLS, authenticated push and anonymous pull); until then this entry names no address. |
| GitHub Container Registry | `ghcr.io/dedalia-org/dedalo` | mirror | available |
| Docker Hub | `docker.io/dedalia/dedalo` | mirror | available |
<!-- END GENERATED -->

The **Official** choice pulls only from **GitHub Container Registry** (`ghcr.io/dedalia-org/dedalo`), the one the Review names; the installer offers no registry choice. The Docker Hub mirror is reached only through the **`custom`** choice (`--image-source custom --image-repository docker.io/dedalia/dedalo`). A custom image is trusted as pulled: the installer checks its version label, not its signature, so use it only when you choose that trust on purpose.

Images are published per **release**. The tags follow the code server's release names:

| Tag | What it is |
| --- | --- |
| `X.Y.Z` (for example `7.0.1`) | a release. Immutable: once published, a release tag always names the same image |
| `X.Y.Z-alpha.N`, `X.Y.Z-beta.N`, `X.Y.Z-rc.N` (for example `7.0.1-beta.2`) | a prerelease: a test version published before its release, signed and immutable like a release. It is published only under its own name — never as `7.0.1`, which is the release's image |

There is no `latest` tag, and no `7` or `7.0` tag that moves to the newest image, on purpose: an installation always names the version it runs.

### Checking the signature

Every published image is signed by Dédalo's release workflow with [Sigstore](https://www.sigstore.dev/) keyless signing: there is no key to distribute, and the signature records which workflow, in which repository, built the image. The installer and the image updater run this check; you can run it yourself:

```shell
cosign verify \
  --certificate-identity-regexp '^https://github\.com/dedalia-org/dedalo/\.github/workflows/image-release\.yml@refs/(tags/v[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta|rc)\.[0-9]+)?|heads/master)$' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  <repository>:<version>
```

The update script also checks that the signed image says it **is** the version you asked for (its `org.opencontainers.image.version` label): a signature alone only proves Dédalo built the image, not which release it is.

Each registry in the table carries its **own** signature of the image, made by the same workflow: the signature is stored in the registry beside the image, so it does not travel when an image is copied elsewhere. The check above works against any Dédalo registry; to check a copy you made, verify its digest against a Dédalo registry instead (see the next section).

### A registry of your own

Copy the published image into your registry **keeping its digest** — a copy that re-packs the image is no longer the image Dédalo signed. Verify it at Dédalo's registry first, then copy exactly that digest:

```shell
# 1. check the signature at a Dédalo registry (prints the signed digest)
cosign verify \
  --certificate-identity-regexp '^https://github\.com/dedalia-org/dedalo/\.github/workflows/image-release\.yml@refs/(tags/v[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta|rc)\.[0-9]+)?|heads/master)$' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  <repository>:7.0.1

# 2. copy that digest into your registry, unchanged
docker buildx imagetools create --tag registry.example.org/heritage/dedalo:7.0.1 \
  <repository>@sha256:<digest>
```

The copy carries the image, not Dédalo's signature: the signature stays at Dédalo's registries. To prove later that your copy is the signed image, compare its digest (`docker buildx imagetools inspect registry.example.org/heritage/dedalo:7.0.1`) with the one `cosign verify` reports at a Dédalo registry. Do not use `cosign copy`: it is deprecated and does not carry the signatures current `cosign` makes.

Then install with `--image-source custom --image-repository registry.example.org/heritage/dedalo`. The installer and the updater check a custom image's version label, not a signature. Mirror each new release before you update to it.

### A local build

Building here needs this checkout and the network to fetch the base image, the system packages and the JavaScript dependencies. The first build is slow and parks several gigabytes of build cache (`docker builder prune -af` reclaims it once the build is done). Updates rebuild from the release's git tag, so the checkout must keep its git remote.

The image is readable by its own user whatever the access rights of the checkout, even when it was cloned under `umask 077`. Three backup scripts are the exception: the `backup` service runs them from the checkout itself, so they must be open to others (`chmod a+rx`). The installer checks them and names the command.

The installer and every later update build the same way, through one builder: `deploy/dedalo-image-build.sh` archives the checkout's last commit (`git archive`) into `.dedalo-install/image-context`, builds that directory, and removes it afterwards. So the image carries **committed files only** — an uncommitted edit, an untracked file, `.dedalo.env` or a certificate never reach it — and it reports the release of that commit — its git tag (`7.0.1`, `7.0.0-beta.7`), or `X.Y.Z.dev` for a commit without one — and the commit date. Its labels are its own: `org.opencontainers.image.version` is the tag and `org.opencontainers.image.revision` the commit; `source`, `url`, `description` and `licenses` name Dédalo (its repository, its site, `AGPL-3.0-only`) — never the labels of the Bun base image it starts from. Its `/health` shows `install_digest: null`: that field names the release archive a tree update installed, and a local build has none. To build by hand, use the same command:

```shell
./deploy/dedalo-image-build.sh "$PWD" localhost/dedalo:7.0.1
```

`docker compose … -f deploy/compose.build.yml build` still works for development, but it builds the working tree as it is, and that image reports `.dev`.

### The `.dedalo.env` keys

The image half of `.dedalo.env` is the contract the image updater reads:

| Key | Value | Example |
| --- | --- | --- |
| `DEDALO_COMPOSE_FILE` | the stack file in this directory | `docker-compose.yml` (`docker-compose.simple.yml` on the trial route) |
| `DEDALO_IMAGE` | the repository, **without** a tag | a repository from the table above, yours, or `localhost/dedalo` for a local build |
| `DEDALO_VERSION` | the version this installation runs — the image tag | `7.0.1` or `7.0.0-beta.7` (a prerelease) |
| `DEDALO_IMAGE_MODE` | `pull` (a registry) or `build` (a local build) | `pull` |
| `DEDALO_IMAGE_VERIFY` | `cosign` (check Dédalo's signature on every pull) or `none` | `cosign` |
| `DEDALO_PROXY_BODY_LIMITS` | optional: the request-body limits of the stack's nginx, when the defaults are not enough (`api=<bytes>,upload=<bytes>`, each a whole number of MiB); [how to raise them](#configuration) | `api=18874368,upload=301989888` |

`DEDALO_VERSION` is a **pin**: the stack runs exactly that version until the [image updater](#upgrading) moves it. The one time you edit it by hand is [a rollback after a green update](#rolling-back-by-hand).

## Configuration

Process environment wins over `/private/.env`, so the compose file is the place for **operations** keys (pool sizes, timeouts, the access log), and the installer owns the rest inside the volume. The full key catalogue is the [configuration reference](../administration/configuration/index.md).

!!! note "Both compose stacks declare `DEDALO_SUPERVISED: \"true\"`"
    `restart: unless-stopped` is what brings the engine back after a planned exit, so the `dedalo` service's `environment:` declares it. Keep it if you write your own stack, and never put it in `/private/.env`: the engine reads this key from the process environment only. On an image install the [code update panel](../administration/updates/updating_code.md) does not swap the code in place — a new release arrives as a new image, as described in [upgrading](#upgrading).

The `dedalo` service also declares where its image came from (`DEDALO_CONTAINER_IMAGE`, `DEDALO_CONTAINER_IMAGE_MODE`, mirrored from `.dedalo.env`) and where it publishes its client (`DEDALO_CLIENT_PUBLISH_DIR`). Keep all three: the panel reads the first two, and without the third nginx serves an empty `client` volume.

The stack's nginx files limit request bodies to the engine's default caps plus headroom: 9 MiB on every request, 288 MiB on an API upload chunk. The `dedalo` service records those limits as `DEDALO_PROXY_BODY_LIMITS`, and the Maintenance **Check config** card compares them with the engine's live caps. If you raise `SERVER_MAX_JSON_BODY_AUTH_BYTES` or `SERVER_MAX_BODY_BYTES` in `/private/.env`, the card names the nginx limit the new cap needs. Set both limits in `DEDALO_PROXY_BODY_LIMITS` in `.dedalo.env`, then:

- **the full stack** (it serves `deploy/nginx.docker.generated.conf`): run `./deploy/dedalo-image-update.sh --site`. It renders the site again with those limits, tests it, and recreates `dedalo` and `nginx`. No version changes, and every later image update keeps the limits. Never write them into the generated file.
- **a stack that serves its own nginx file** (the trial's `deploy/nginx.simple.conf`, or yours): set the same limits in that file, then recreate the stack.

To read what the installer wrote:

```shell
ddc exec dedalo cat /private/.env
```

## TLS

The certificate nginx serves is the one `stack_tls` provided:

- **Let's Encrypt:** issued into the `dedalo_letsencrypt` volume; the `certbot` service in `compose.override.yaml` renews it through the running nginx, which loads the renewed certificate within seconds.
- **A local certificate authority or your institution's files:** published by `deploy/dedalo-tls-rotate.sh` into `deploy/certs/served/`, the one directory nginx mounts (at `/etc/dedalo/certs`). The local CA's own files stay in `deploy/certs/`, which no container mounts.

!!! note "How the key and the certificate are replaced together"
    `deploy/certs/served/` holds each pair as one generation directory (`gen-<UTC stamp>-<pid>-<n>/`) and a **relative** link, `current`, to the one being served; `privkey.pem` and `fullchain.pem` there are links through `current`, and `deploy/certs/privkey.pem` / `fullchain.pem` are links to them. A rotation writes the new pair into a new generation, then switches `current` in **one rename** — the key and the certificate change together, never one without the other — and checks through the served names that the new pair matches before it reloads nginx. If that check fails it switches back. It keeps the generation before (`previous`) and deletes older ones only after a successful switch. Put a certificate in with the script (`--mode existing`), never by copying files over the served names.

    A stack installed before 2026-12-20 has the key and certificate as plain files in `deploy/certs/`, which the new nginx mount does not reach. Every run of the script turns them into a generation first, with the same bytes and without changing what is served; `--mode migrate` does only that. The [image updater](#upgrading) runs it itself before anything else, and so does a re-run of the installer. The old stack file reads the converted directory the same way. A pair whose key is not the certificate's cannot be converted: the script names the modes that replace it. **If the checkout reaches this release any other way, convert it yourself, once the release's files are there and before the next `ddc up -d`.** The scripts of 7.0.0-beta.10 and earlier have no `migrate` mode, so converting first is not possible with them. That is: after `git pull` or `git checkout v<version>`; and after an update in `build` mode started by an image updater from before this change, which checks the release out itself and ends green with the pair still unconverted. Then recreate the two containers whose mounts changed:

    ```bash
    bash deploy/dedalo-tls-rotate.sh --mode migrate --dir deploy/certs
    ddc up -d --force-recreate nginx backup
    ```

    One run at a time changes a certificate directory: a run that finds another one working refuses and changes nothing.

TLS is not optional on this route: `SESSION_COOKIE_SECURE` is `true`, so over plain HTTP the browser discards the session cookie and nobody can log in.

!!! note "The local CA: one step on each staff computer"
    A local certificate authority is trusted only where you install it, so until you do, browsers warn about the site. Install `deploy/certs/dedalo-local-ca.pem` on each computer that uses Dédalo. The authority can certify exactly the names it was issued for (the server name, any extra `--host` addresses, `localhost`) — not even a name below one of them, so no name may lie inside another (`museo.lan` with `dedalo.museo.lan` is refused): the key that stays on the server, `deploy/certs/dedalo-issuing-ca.key`, signs under that restriction, and the key of the authority itself is deleted the moment it has signed. Keep `deploy/certs/` private all the same — never committed, never inside an image. If the key may have escaped, rotate it.

    It is made for browsers: [another Dédalo server can reach this one](troubleshooting.md#local-ca-server-to-server) only when the site has names and no IP address, and when that server trusts the authority.

    An authority issued before 2026-10-16 is not restricted: its key, `deploy/certs/dedalo-local-ca.key`, can mint a certificate for any hostname. It keeps working; your next rotation replaces it with a restricted one.

### Renewing the local-CA certificate

The site certificate lives 397 days; the authority lives ten years. Renewing re-issues the site certificate from the SAME authority, so nothing changes on the staff computers. On this route nothing renews it for you: put a reminder in your calendar, or run the renewal from a weekly cron job. It does nothing until the certificate is inside its last 30 days, so it must run more often than that: a monthly job can miss the whole window, and one failed run then leaves an expired certificate.

```shell
deploy/dedalo-tls-rotate.sh --mode renew --compose-file docker-compose.yml
```

Run it from the checkout directory. It reloads nginx inside the stack, so `docker` must be on the job's `PATH` — cron's default `PATH` often lacks it (on macOS it is in `/usr/local/bin` or `/opt/homebrew/bin`), for example:

```cron
0 3 * * 1 cd /srv/dedalo && PATH=/usr/local/bin:/usr/bin:/bin deploy/dedalo-tls-rotate.sh --mode renew --compose-file docker-compose.yml --quiet
```

If the new certificate is in place but nginx could not be reloaded, the run exits with status 3 (cron mails the error to the crontab's owner when mail is set up). Every later run tries the reload again and exits 3 until it works, so a failed reload is never forgotten.

It re-issues for the names recorded in `deploy/certs/dedalo-local-ca.names` (`--force` renews now; `--host` names a subset). A name outside the authority's list is refused and the working certificate stays in place. Adding a name needs more than a new authority (rotation, below): the installer's nginx site names the addresses it was installed with (`server_name`), so a rotation alone gives the new name a certificate but no site — and an installed stack cannot change its addresses yet. Choose every address staff will type before you install. An authority issued before 2026-10-16 has no names file — pass `--host <name>` for each address.

### Rotating TLS material

The same script that issued the local CA rotates it, so the first issue and every rotation cannot drift:

```shell
# a new local authority and a new site certificate (repeat --host for each
# address staff type: a LAN name, an IPv4 address)
deploy/dedalo-tls-rotate.sh --mode local-ca --host dedalo.example.org \
  --host 192.168.1.20 --compose-file docker-compose.yml

# a replacement certificate from your institution
deploy/dedalo-tls-rotate.sh --mode existing \
  --cert /path/fullchain.pem --key /path/privkey.pem \
  --compose-file docker-compose.yml
```

A certificate from your institution is not renewed by `--mode renew`: a cron job that still runs it does nothing and says until when the certificate is valid. Install the next one with `--mode existing` before that date.

Pass `--compose-file docker-compose.yml` (the script defaults to the simple stack) so it can reload nginx for you; it tells you when it could not, and `ddc exec nginx nginx -s reload` finishes the job.

- **It archives first.** A copy of the authority's files and of the pair being served goes to `deploy/certs/rotated-<UTC stamp>/` (mode `700`, never overwritten) before anything new is written. The pair being served is never touched until the switch (above), and the authority that signed it stays until then too. A rotation cut short (a full disk, a power cut) is settled by the next run: it says whether the old certificate and authority stayed, or the new ones are in place and the **new CA must be installed on every computer**.
- **Each authority carries its issue stamp** in its subject (`CN=Dedalo local CA <stamp>`), so you can tell which entry to delete from a trust store.
- **Install the new CA on every computer, then delete the old entry.** Until the old one is gone, a certificate signed with the old key is still trusted there.

!!! warning "An image built before 2026-08-28 may contain your CA private key"
    Until then the image copied the whole build context, which could include `deploy/certs/`. Any image built on such a host may carry `dedalo-local-ca.key`. Treat it as compromised: rotate as above, install the new CA everywhere and delete the old entry, rotate `POSTGRES_PASSWORD`, then rebuild and re-distribute the image from a current checkout. A clean image has no `deploy/` at all:

    ```shell
    docker run --rm --user 0 <image> ls /opt/dedalo/master_dedalo/deploy
    # expected: "No such file or directory"
    ```

    The full procedure, including the database-password step, is §13 of `engineering/PRODUCTION.md` in the repo.

## Day-to-day operation

Every compose command carries the stack file, the installer's override and the environment file. Compose does not load `compose.override.yaml` beside `docker-compose.yml` on its own, and without `--env-file .dedalo.env` it resolves the built-in defaults instead of your install's — no TLS, no image pin. Define a shell function once, and every command on this page uses it:

```shell
ddc() { docker compose -f docker-compose.yml -f compose.override.yaml --env-file .dedalo.env "$@"; }
```

The function exists only in the shell that defined it: add the line to your `~/.bashrc` to keep it. (It is `ddc`, not `dc`, because `dc` is a calculator many systems install.)

```shell
ddc ps                        # every service, and its health
ddc logs -f dedalo            # follow the engine
ddc logs nginx                # the site's requests and errors
ddc restart dedalo            # after an ops env change that needs no recreate
ddc exec dedalo bash          # a shell in the engine container
ddc stop                      # stop, keep the data
ddc down                      # remove the containers, KEEP the volumes
ddc down -v                   # remove the volumes too — DESTROYS the instance
```

A change in `docker-compose.yml` needs `ddc up -d` (recreate), not `restart` — `restart` reuses the existing container and its old environment.

**The engine's healthcheck also acts.** It is `scripts/ops/container_watchdog.sh`: it probes `/health` over the socket, reports *unhealthy* to `ddc ps`, and after **three consecutive red probes 30 seconds apart** sends `SIGTERM` to the engine so it drains and `restart: unless-stopped` recycles the container. Docker Engine itself never restarts an unhealthy container. It escalates only after the engine running now has answered green at least once: a restart (`ddc restart`, a reboot, its own recycle) starts it unarmed again. It never escalates while the engine is still booting (its boot marker names a live process, for at most an hour), nor when `/health` says the boot needs a human (a failed migration, a data version ahead of the code): restarting would not change those, so the container stays *unhealthy* and the log says why.

## Backups from a container

The stack's `backup` service copies the database, the media and the private volume every day into the `dedalo_backups` volume, the first time an hour after it starts. Look at its result:

```shell
ddc ps backup                                   # healthy, or unhealthy
ddc exec backup sh -c 'ls -l /backups; cat /backups/BACKUP_FAILED 2>/dev/null'
```

`BACKUP_FAILED` exists only when the last run failed, and says why; `LAST_OK` holds the time of the last complete run. The service runs three scripts of your checkout, `deploy/dedalo-backup-step.sh`, `deploy/dedalo-db-backup.sh` and `deploy/dedalo-tree-backup.sh`, as the container's own account (uid 1000). A checkout cloned with a restrictive umask (027 or 077) closes them to that account, so nothing would be copied: the installer refuses such a checkout, and on a running stack the service is *unhealthy* and names the script. Open them and start the service again:

```shell
chmod a+rx deploy/dedalo-backup-step.sh deploy/dedalo-db-backup.sh deploy/dedalo-tree-backup.sh
ddc up -d --force-recreate backup
```

That volume is on the same disk as the data. The commands below take copies you can move to another machine: the stores do not change; only the way you reach them does (the [backup](../administration/backup.md) page lists them). Volume names carry the compose project prefix `dedalo_` — confirm with `docker volume ls`.

```shell
# 1. The matrix database.
ddc exec -T postgres sh -c 'pg_dump -F c -b -U "$POSTGRES_USER" "$POSTGRES_DB"' > backup_$(date +%F).custom

# 2. The RAG vector database (profile `rag`), if enabled — same shape.

# 3. The media ORIGINALS. The `original` quality is the source of truth every
#    derivative is rebuilt from; derivatives need no backup.
docker run --rm -v dedalo_media:/media -v "$PWD:/out" alpine \
  tar czf /out/media_$(date +%F).tgz -C /media .

# 4. The private volume — .env secrets, session store, ts_state.json. Small, and
#    without it a restored database is an instance you cannot start.
docker run --rm -v dedalo_private:/private -v "$PWD:/out" alpine \
  tar czf /out/private_$(date +%F).tgz -C /private .
```

!!! warning "A backup that has never been restored is a hypothesis"
    Restore-test into a scratch stack at least quarterly.

### Restoring a database dump in a container

Both stacks keep their database dumps in the `backups` volume, at `/backups/db`. That covers the nightly ones, the panel's, and the one the image updater takes before an update. The `dedalo` service mounts that volume and reads its dumps from there (`DEDALO_BACKUP_DIR: /backups/db`), so the engine's restore door can reach every one of them. Run it in a throw-away container of the same service, with the engine stopped:

```shell
ddc exec dedalo ls -l /backups/db/          # pick the dump (newest last)
ddc stop dedalo
ddc run --rm -T dedalo bun scripts/restore.ts /backups/db/<file>.custom.backup
ddc start dedalo
```

The door restores into a new database and swaps it in only when the whole restore succeeded. The previous database stays beside it as `<db>_pre_restore_<stamp>`. [Restore a backup](../administration/backup.md#restore-a-backup-for-the-work-system) explains what the door does; its `systemctl` commands are for a native host.

## Upgrading

A container installation updates by replacing its **image** — the code lives inside it, so there is no tree to swap. One script does the whole update, from the checkout:

```shell
./deploy/dedalo-image-update.sh --version 7.0.2
```

To find out first whether that update would be accepted, add `--check`:

```shell
./deploy/dedalo-image-update.sh --version 7.0.2 --check
```

`--check` is a dry run, and it is read-only. It runs the version checks, the engine's check and the image check, and nothing else:

- it takes **no lock**, makes **no backup** and creates **no rollback tag**; it reads the stack's service pins and says which services a real run would also reconcile (`check: would also reconcile postgres: … -> …`), and refuses a data-format major as a real run would;
- it changes **no file** (`.dedalo.env` included), **re-pins nothing**, starts, stops, recreates and writes **no container** (its one contact with the running engine is the read-only `check-target` question) and pulls **no layer**: the image is checked by its manifest, and with `DEDALO_IMAGE_VERIFY=cosign` its signature and version label are read from the registry;
- when the update would be accepted, it prints `check: would update <from> -> <to>` and exits `0`; when it would be refused, it prints the same refusal a real run gives and exits non-zero, and writes no outcome file;
- in `build` mode it only checks that the release ref resolves in this checkout: it fetches nothing and does not move the checkout.

The version is a release the code server lists — the [code update panel](../administration/updates/updating_code.md) shows them, with their release notes and this exact command — or a prerelease of one (`X.Y.Z-alpha.N`, `X.Y.Z-beta.N`, `X.Y.Z-rc.N`). Docker has no nightly images: a `X.Y.Z-dev` version is refused. What the script does, each step refusing before the next one changes anything:

1. **Reads `.dedalo.env`** to know where the image comes from. If the file does not say, it prints the exact lines to add and stops (see [an installation from before the image pin](#an-installation-from-before-the-image-pin)).
2. **Checks the version**: it must move forward from the pinned `DEDALO_VERSION`, and the running engine must agree it is the next step on the upgrade path — and that its database is at the data version its code declares: a pending data update, a database newer than the code, or a version the engine could not read refuses here too (*data_version_pending*, *data_version_ahead*, *data_version_unreachable*, *data_version_unknown*), as the panel's request does. Run **Update data** first, or find out why the engine cannot read it. Versions are ordered as releases are: a prerelease comes before its release, so `7.0.0-beta.6` < `7.0.0-beta.7` < `7.0.0-rc.1` < `7.0.0` < `7.0.1`. A step back to an older `X.Y.Z` is always refused. The running engine checks the step from the version it calls itself: a later prerelease or the release of the same `X.Y.Z` is accepted, an earlier one refused, and another `X.Y.Z` must be the next one. An engine older than 7.0.0-beta.7 does not know prerelease versions: it is asked about the data version instead (`7.0.0-dev` for `7.0.1-beta.2`), and accepts the same `X.Y.Z` or the next one and refuses a skipped one. A step back within the same `X.Y.Z` crosses no database migration, and `--skip-version-check` waives it (see [a stack installed from a beta before 7.0.0-beta.7](#a-stack-installed-from-a-beta-before-700-beta7)).
3. **Moves a certificate pair kept as plain files** in `deploy/certs/` (a stack installed before 2026-12-20) into `deploy/certs/served/`, which nginx mounts, with the same bytes (`deploy/dedalo-tls-rotate.sh --mode migrate`). A pair it refuses (the key is not the certificate's) stops the update here, with nothing changed (*cert_migration_failed*); `--check` refuses it too. It then **reads the stack file's service pins** — every `postgres`, `nginx`, `certbot`, `mariadb` and `pgvector` image pinned `name:version@sha256:…` — and compares each running service with its pin. A service that is not running (an optional profile) is left alone. For `postgres`, `mariadb` and `pgvector` the **major** of the pin must be the major running: a different one is refused here (*service_major_mismatch*), before anything changes, because a new major is [a migration, not an image update](#the-stack). A running container whose tag spells no major at all is refused the same way. In build mode the pins read are **the release's**: checking the release out replaces the stack file, so the script reads the release commit's stack file when the checkout already has it, and reads it again right after the checkout, before building — a refusal there puts the previous checkout (and its stack file) back.
4. **Takes a database backup** through the stack's `backup` service and checks it is readable (`/backups/db/<time>.<database>.postgresql_pre-image-update.custom.backup`). There is no update without it; `--no-backup` waives it, and is never the default.
5. **Keeps the running image** under a `rollback-<time>` tag.
6. **Gets the new image**: `pull` mode pulls `<DEDALO_IMAGE>:<version>` and, with `DEDALO_IMAGE_VERIFY=cosign`, refuses it unless the signature checks out; `build` mode checks out the release tag `v<version>` in this checkout (`v7.0.0-beta.7` for a prerelease) and builds it from a clean snapshot of that commit — the same build as the installer's, so the image holds committed files only and reports the release version, never `.dev`. The commit must **be** that release: a tag that is not annotated, or that names another version than the code declares, is refused before anything is built. To reach a prerelease's commit under another name, `--ref <git ref>` names what to check out; without it the build takes the prerelease's own tag. Local changes to tracked files are refused first (the checkout itself moves to the release); untracked files may stay, they never reach the image. A tree without git cannot be rebuilt: the script refuses and says so. Before the checkout moves, the script writes where it was — your branch, or the commit when it was detached — to `.dedalo-image-update.checkout`. From then on every outcome except a healthy update puts your branch back: a refusal, a failed build, a failed step 7 or 8, and an interrupted run.
7. **Reconciles the service pins** found in step 3, after the dump and before the engine moves: for each service whose running image differs from the pin, `docker pull <pin>` and a recreation of **that service only** (`up -d --no-build --no-deps <service>`). A PostgreSQL minor or digest refresh therefore recreates the database container here, with the dump of step 4 behind it: a few seconds in which the old engine loses its connections and reconnects. A pull or recreation that fails ends the run as *failed / service_pin_failed*: nothing is re-pinned and the engine is untouched. In `build` mode the checkout, and with it the stack file, goes back to your branch; a service already recreated keeps the pin it was recreated at until `ddc up -d` reconciles it with your stack file again.
8. **Renders the nginx site again** (when the stack serves `deploy/nginx.docker.generated.conf`): the **new image** renders it from the install record in `.dedalo-install/`, in a one-off container with no network — never your checkout's code, which in `pull` mode is the release you installed. An identical site is left untouched. A different one replaces the file in one step (a copy of the previous one kept beside it as `….pre-update` until the outcome; a run killed before the re-pin leaves it there, and `--recover` — which the host updater runs on its next pass — puts it back, recreates `nginx` on it, and only then drops the copy, so a recreate that fails is retried) and must pass `nginx -t` in a one-off nginx container. The site and the media rules' copies need the stack file and `deploy/dedalo-media-rules.sh` of the same release: when this checkout's are older, the run ends as *failed / site_render_failed* before anything is replaced and says how to update the checkout. The copy script is checked whatever site the full stack serves, the reference one or your own included: an older script would refuse the new engine's media rules, and published media would be hidden from visitors after the next start of `nginx`. If the image cannot render it (the record is gone or damaged, or lacks an answer this release's site needs — no value is made up) or the test fails, the run ends as *failed / site_render_failed* with the previous site in place and nothing re-pinned. A file that does not start with the installer's stamp, or was edited since it was rendered, is kept, and the run prints the command to use.
9. **Re-pins `DEDALO_VERSION`** in `.dedalo.env` — the only line it changes.
10. **Recreates `dedalo` and `backup`** — the other services were touched only by step 7 — and waits for the engine's healthcheck, up to 15 minutes (`--health-timeout`), since boot migrations on a large database take time. Once it is healthy, a new site from step 8 is served: `nginx` is recreated with it and must stay up. `nginx` is also recreated when the release brought another `deploy/dedalo-media-rules.sh`, whatever site it serves.
11. **Healthy**: only the newest rollback tag is kept, and the script goes on to step 12. **Not healthy** (or `nginx` could not be recreated with the new site, or did not stay up): it puts the previous image back under its old version, re-pins it, puts the previous site back, brings it up and says *rolled back* — or, if even that is not healthy, *rollback failed* with the path of the backup it took. In `pull` mode your checkout stays on the new release, so the script also puts the previous release's `deploy/dedalo-media-rules.sh` back and recreates `nginx` on it; it says so, and before the next update you run `git checkout -- deploy/dedalo-media-rules.sh`. If it cannot find that file, it says that published media will be hidden from visitors and what to do.
12. **Brings what the release derives up to date**, once, inside the healthy new container: the tools registry (new tools appear, the labels are this release's, and each tool keeps the active or inactive state you gave it), the search stores and the media rules. It is [the ancillary phase](../administration/updates/index.md#the-ancillary-phase) that ends an update run. The engine then restarts, a short interruption, because it keeps the tools registry in memory. On a large database, a release that changes how a search store is built takes a while here: let it finish. If this step fails, the new version **stays** (nothing is rolled back): the update ends as *green / ancillary_failed*, the update panel says so, and the script names the command that runs the step again:

    ```bash
    ./deploy/dedalo-image-update.sh --ancillary
    ```

    Running it again is harmless. A run by hand prints its result; it does not change the last update the panel shows. A release older than this step has no program for it: the script says so, and you register the tools in **Maintenance › Register tools**.

It exits `0` only when the new version is up, healthy and nothing is owed; `3` when the new version is healthy but step 12 did not finish; and another non-zero code otherwise.

- **Boot migrations run automatically** when the engine starts. A rollback across a release that added a migration may need the database backup the script took.
- **The first update that uses this step** is the one run by a script that has it. In `pull` mode the script is your checkout's: update the checkout first, or run `./deploy/dedalo-image-update.sh --ancillary` once afterwards, from the updated checkout. Run it also after you went back to an older version by hand.
- **The seed is never re-applied.** The restore refuses a non-empty database.
- **The client follows the image.** Reload open pages after an update.
- **Host-side files come from your checkout, not from the image**: `deploy/`, the compose files. When a release's notes say they changed, update the checkout as well — the update then reconciles the stack file's service pins (step 7). The rollback of a failed update moves the **engine** only: a service recreated in step 7 stays at the checkout's pin.
- **One update at a time**: a second run while one is in progress refuses, and the [host updater](#the-host-updater-optional) leaves a run you started by hand alone. The lock is the directory `.dedalo-image-update.lock` in the checkout. A lock whose run is dead (killed, a power cut) is taken over by the next run, by exactly one run when several start together. Where the host has `flock` (Linux), a lock left empty by a power cut is also taken over once it is a minute old. Without `flock` (macOS), an empty lock is refused, and you remove it by hand once you are sure no update is running.
- **An interrupted build goes back to your branch.** Stopping the script before it re-pinned `DEDALO_VERSION` (Ctrl-C during the backup or the build, `kill`, the host updater's two-hour limit) ends the run as *failed / interrupted*: nothing was re-pinned, and in `build` mode the checkout goes back to your branch. If the script could not do that (`kill -9`, a power cut), `.dedalo-image-update.checkout` stays, and the next run, or `--recover`, puts your branch back before anything else.
- **An interrupted update rolls back.** Stopping the script (Ctrl-C, `kill`, a closed terminal) after it re-pinned `DEDALO_VERSION` and before the health check answered puts the previous version back, as a failed health check would, and reports *interrupted*. If the script could not run that rollback (killed with `kill -9`, a power cut), it leaves a `.dedalo-image-update.pin` file in the checkout, and every later run refuses until you run `./deploy/dedalo-image-update.sh --recover`. That rolls back to the version the file names. If `DEDALO_VERSION` was changed by hand since then, `--recover` refuses and keeps the file: check the pin, then delete the file yourself. The host updater runs `--recover` on its own. An update stopped **after** the health check answered is not rolled back: `--recover` finishes it, step 12 included.

### Rolling back by hand

The script rolls back on its own only while the update is running. If a problem shows up later, go back by hand — the script refuses to move to an older version, so this is the one time you edit `DEDALO_VERSION` yourself:

1. **Make sure the old image is on this host.** `docker image ls <DEDALO_IMAGE>` lists it. If its version tag is gone, the last update kept it as `rollback-<time>`: `docker tag <DEDALO_IMAGE>:rollback-<time> <DEDALO_IMAGE>:<previous version>`. In `pull` mode you can also pull the previous version again.
2. **Re-pin it**: set `DEDALO_VERSION=<previous version>` in `.dedalo.env`.
3. **Return the checkout to the previous release**, in both modes: `git checkout -- deploy/dedalo-media-rules.sh`, then `git checkout v<previous version>` (or your branch, if it is at that release). The stack file, the nginx site and the script that copies the media rules must be those of the engine: a script of the newer release refuses the older engine's rules, and from the next start of `nginx` on, published media would be hidden from visitors.
4. **Restore the database only if the newer release migrated it** in a way the older one cannot read (its release notes say so), before the older engine starts on it: `ddc stop dedalo`, then restore the dump the update took (it is in `/backups/db`) with the engine's restore door, as in [Restoring a database dump in a container](#restoring-a-database-dump-in-a-container). Everything recorded since that update is lost with it.
5. **Recreate the engine** and the backup service: `ddc up -d --no-build dedalo backup`.
6. **Put the previous nginx site back** (the full stack, once the engine is healthy). If the previous version is newer than 7.0.0-beta.10, run `./deploy/dedalo-image-update.sh --site`: the previous image renders it again. For 7.0.0-beta.10 or an older one, the update left the previous site as `deploy/nginx.docker.generated.conf.replaced`: copy it over `deploy/nginx.docker.generated.conf`. A site of your own stays as it is.
7. **Recreate nginx**: `ddc up -d --no-build --no-deps --force-recreate nginx`. Then check from a browser with no session that a published image still opens.

### An installation from before the image pin

Stacks from before 2026-10 built their image with a bare `docker compose build` and have no image keys in `.dedalo.env`. Such an installation needs the keys once — the script refuses with these exact lines until they are there. For an installation that built its image here:

```shell
DEDALO_COMPOSE_FILE=docker-compose.yml
DEDALO_IMAGE=localhost/dedalo
DEDALO_VERSION=7.0.1
DEDALO_IMAGE_MODE=build
DEDALO_IMAGE_VERIFY=none
```

`DEDALO_VERSION` is the version this checkout calls itself (the script prints it): `7.0.1` when it is at the release tag `v7.0.1`, `7.0.1-beta.2` at a prerelease tag. A commit with no release tag is a development build: it has no image, and the installer refuses it. Then build once under the new name and recreate the engine:

```shell
./deploy/dedalo-image-build.sh "$PWD" localhost/dedalo:7.0.1
docker compose -f docker-compose.yml --env-file .dedalo.env up -d
```

The first update from an image built before the update channel existed needs `--skip-version-check`: that image cannot answer the version question yet.

### A stack installed from a beta before 7.0.0-beta.7

Until 7.0.0-beta.6, a beta named its image after the stable release it precedes: a stack built from a beta checkout is pinned at the bare `DEDALO_VERSION=7.0.0`. From 7.0.0-beta.7 on, a beta is pinned under its own name (`7.0.0-beta.7`). Because a prerelease comes **before** its stable release, the update from the old bare pin to `7.0.0-beta.7` reads as a downgrade and is refused.

The update script in such a stack is still the one of its old beta, and that script does not accept a prerelease version at all: it refuses `7.0.0-beta.7` as "not a version" before it reads any flag. So first bring this checkout's scripts to the new release, then run the update once with `--skip-version-check`:

```shell
git fetch --tags
git checkout v7.0.0-beta.7
./deploy/dedalo-image-update.sh --version 7.0.0-beta.7 --skip-version-check
```

The checkout must have no local changes to tracked files (the script refuses them anyway). If the update rolls back, the image and `DEDALO_VERSION` return to the old beta but the checkout stays at `v7.0.0-beta.7`; `git checkout -` takes it back too.

Only that first update needs the flag: it re-pins `DEDALO_VERSION=7.0.0-beta.7`, and later updates compare prerelease names correctly. The running engine of an old beta cannot read a prerelease version either; the script then asks it about the data version instead (`7.0.0-dev` for `7.0.0-beta.7`) and says so, which needs no flag. The database is not affected — its data version is `7.0.0` either way. The flag waives a step back only within one data version (`7.0.0` here); it never lets an update return to an older one such as `6.9.9`.

### The host updater (optional)

With the host updater installed, the *Update code* panel offers **Request this update** instead of only showing the command: an administrator chooses the release in the browser, and the host runs the same script within about a minute. It is **off by default**.

```shell
sudo ./deploy/dedalo-image-updater.sh install-units
```

That writes `/etc/systemd/system/dedalo-image-updater.service` and `.timer` with this stack's path in them, and starts the timer: one pass a minute, run as the owner of the checkout (who must be in the `docker` group; `--user` names another account, which must be able to read `.dedalo.env` and write the checkout, or nothing is installed). `print-units` shows the two files without installing anything.

- **The panel only asks for a version.** The repository, pull or build, signature checking and every flag come from `.dedalo.env` and the script; the engine is never given access to Docker. A request still needs the superuser, maintenance mode and the normal upgrade path.
- **Never a developer image.** A request for an `X.Y.Z-dev` image is refused, whatever the installation runs: Docker has no nightly images. Nightlies reach a tree installation through the code update path.
- **Never without a backup.** The host updater never waives the backup or the version check.
- **An interrupted update is reported, not repeated.** Request it again from the panel once you have looked at why. A build killed before it re-pinned gets your branch back on the next pass.

On a host without systemd (a NAS, for instance), run the pass from the checkout owner's crontab instead:

```shell
* * * * * cd /path/to/master_dedalo && ./deploy/dedalo-image-updater.sh >>/path/to/dedalo-image-updater.log 2>&1
```

To turn it off: `sudo ./deploy/dedalo-image-updater.sh uninstall-units`. A request that was claimed and never finished is recorded as interrupted then. If the command says it could not do that, or the panel still shows a request as claimed, run one pass by hand from the checkout owner's account: `./deploy/dedalo-image-updater.sh run`. Until the request is closed, the update runs and the maintenance tools that change data are refused (`image_update_outstanding`).

## Where the installation lives

The stack runs from **the folder the installer was started in**, and that folder is the installation: `.dedalo.env`, `compose.override.yaml`, `deploy/certs` (with a local CA, its private key too) and the installer's record are only there. Every later command runs from it. The installer names it when it finishes.

Started from a checkout, it is the checkout. Started with `--release <file or URL>`, it is the release tree in the installer's own cache: `~/.cache/dedalo-install/release/<sha256>/…` (`/var/lib/dedalo-install/release/<sha256>/…` as root).

!!! danger "Never clean that cache while the stack is in use"

    `rm -rf ~/.cache/dedalo-install`, or a tool that empties `~/.cache`, deletes the settings, the certificates and the CA key of a stack installed with `--release`. Install from a checkout, in a folder of your choice, when the installation is to stay.

## Removing the stack

An install that **failed or was interrupted** is undone with `sh install.sh --route docker --abort --confirm-database dedalo`: it removes what this install created and names the images it keeps.

A **completed** install is a live instance, and `--abort` never takes it apart — it removes only the `dedalo`, `nginx`, `backup` (and `certbot`) containers, keeps PostgreSQL and the data, and names the images it keeps. To remove the instance, destroy it yourself. **Back up first** ([backups](#backups-from-a-container)): the volumes hold the database, the media and the secrets, and this deletes them:

```shell
ddc down -v
rm .dedalo.env compose.override.yaml deploy/nginx.docker.generated.conf
rm -r deploy/certs .dedalo-install
```

Check that nothing is left: `docker volume ls | grep dedalo_` prints nothing. The images and caches stay until you remove them — several gigabytes. The third line also deletes any **other** stack installed with `--release` ([Where the installation lives](#where-the-installation-lives)): run it only when none is left.

```shell
docker image rm <image>:<version> $(grep -hoE '(postgres|nginx|certbot/certbot):[^ ]+@sha256:[0-9a-f]+' docker-compose.yml)   # the pinned images; certbot exists only with Let's Encrypt
docker builder prune -af                                     # a local build's cache (about 3 GB)
rm -rf ~/.cache/dedalo-install ~/.bun/install/cache          # the installer's Bun and its package cache
rm -rf node_modules                                          # the installer's packages in this checkout (about 400 MB)
```

`docker image ls` names the Dédalo image (`localhost/dedalo` for a local build). Skip the Bun-cache line if you use Bun for anything else. `node_modules` comes back with the next `sh install.sh`; or delete the whole checkout last. If the local CA's certificate is installed on staff computers, remove it from their trust stores too.

## Verify

```shell
ddc ps                                                   # postgres, dedalo, backup healthy; nginx Up
ddc exec dedalo curl --fail --unix-socket /run/dedalo/dedalo_ts.sock http://localhost/health
curl --fail https://<address>/health                     # through nginx (local CA: add --cacert deploy/certs/dedalo-local-ca.pem)
curl -I https://<address>/dedalo/media/.publication/auth/   # 404: the marker store is never served
ddc exec nginx nginx -T 2>/dev/null | grep -n -E '^\s*include .*/media_protection'
```

`nginx` shows *Up*, never *healthy*: it has no healthcheck. The last line must print the two media includes — `media_protection_map.conf` and `media_protection.conf`, both under `/etc/nginx/dedalo/docker/`. Then log in, upload an image, and open it: the derivative and its thumbnail appear.

Open `https://<address>/dedalo/` from the computer you will actually work on, where `<address>` is the name you installed with: the certificate names that name only, so the machine's IP address or `localhost` gives a certificate error. The name must resolve to the machine running Docker from that computer — through DNS, or a hosts entry pointing at the server, the bridged VM, or `127.0.0.1` with Docker Desktop (add `:<port>` when you published another HTTPS port or forward one to a NAT VM). `192.168.65.x` is Docker Desktop's internal network, not an address of your machine.

## When it does not work

Container-specific symptoms; installer refusals are in [Troubleshooting › Docker and trial refusals](troubleshooting.md#docker-and-trial-refusals), and everything else in [troubleshooting](troubleshooting.md).

| Symptom | Cause | Fix |
| --- | --- | --- |
| `required variable POSTGRES_PASSWORD is missing a value` | the command has no `--env-file .dedalo.env` | use the [`ddc` function](#day-to-day-operation) |
| `stack_up`: `nginx did not stay up (…)` | nginx refuses its configuration; the sentence quotes its `[emerg]` line | fix what the line names, then `--resume` |
| `stack_health`: `expected 200, got 000 — the certificate chain is not trusted by this host` | the certificate's CA is not in this host's trust store | install the CA on the host (see [what you need](#what-you-need)), then `--resume` |
| `pull access denied for localhost/dedalo`, or *No such image* | the installation builds its image here and that version was never built on this host — or the command has no `--env-file .dedalo.env` | build it — [a local build](#a-local-build) — or add the flag |
| `manifest unknown` pulling a Dédalo image | that registry does not publish that version | pick a version from the panel's list, another registry, or a local build |
| `dedalo-image-update.sh` refuses: `.dedalo.env does not say where this installation's image comes from` | an installation from before the image pin | [add the keys once](#an-installation-from-before-the-image-pin) |
| The panel shows the host updater as *not heard from recently* | its timer stopped, Docker or the host is down, or it was uninstalled | `systemctl status dedalo-image-updater.timer`, `journalctl -u dedalo-image-updater` |
| Pages break in odd ways right after an update | a browser tab still holds the previous client | reload the page |
| `failed to bind host port 0.0.0.0:80/tcp: address already in use`, or `nginx is running but publishes no port for 443/tcp` | a web server on the host already holds port 80 or 443 | stop it (`sudo ss -tlnp` names it), then `--resume`: the installer recreates nginx with its ports. Or install with other ports |
| `nginx -t`: `open() "/run/nginx.pid" failed (13: Permission denied)` | you ran the **host's** nginx | `ddc exec nginx nginx -t` |
| Every request is a **502** | nginx cannot write to the socket | the socket volume must be shared, and nginx's workers must be in the engine's group: keep the `addgroup` calls in nginx's `command:` — [problem 2](#2-the-socket-is-invisible-across-containers) |
| The `dedalo` container restarts about once a minute; its log says `[boot] REFUSED — not installed` | `/private` is not on a volume, or the stack was started before the install | [problem 1](#1-the-private-directory-has-no-parent-to-live-in); otherwise run the installer |
| Newly uploaded media is a **403**, older media serves | nginx's workers are not in the engine's group | keep the `addgroup` calls in nginx's `command:` — [problem 3](#3-the-engine-writes-the-media-rules-nginx-reads-them) |
| Every media file **404s** for a logged-in user | the derivative is not produced yet, or the browser has no media cookie (log out and in again) | [Troubleshooting › Media](troubleshooting.md#media) |
| Uploads fail with **413** | `client_max_body_size` | the generated site sets it; check you did not replace it |
| Login "succeeds" but bounces back to the form | plain HTTP, and `SESSION_COOKIE_SECURE` is on | reach the site over `https://` |
