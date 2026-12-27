# The web server site

> See also: [Production install](production.md) · [Media protection](../administration/configuration/media_protection.md) · [Troubleshooting](troubleshooting.md) · [H.264 streaming module](install_h264_module.md)

Dédalo's engine listens on a **unix socket and nothing else**. The web server in front of it is not an optional performance layer: it owns TCP and TLS, it serves the client files, and — most importantly — **it is what enforces media access control**. On the Production route the installer writes the site for you; this page explains what it writes and why, as reference for system administrators, and how to write a site by hand on a host [installed by hand](manual_install.md).

## What the web server is responsible for

```mermaid
flowchart LR
    B[Browser] -->|443 TLS| P[Web server]
    P -->|unix socket| D[Dedalo engine · Bun]
    P -->|files| C[published client]
    P -->|files + stat gate| M[MEDIA_PATH]
    D -->|generates the rule files| M
    D -->|publishes at every start| C
    D --> PG[(PostgreSQL)]
```

| URL space | Served by | Notes |
| --- | --- | --- |
| `/health` | **web server → socket** | the liveness probe, at the origin root; the browser's maintenance widget and the post-update restart poll probe it there |
| `/api/v1/…`, `/dedalo/core/api/…` | **web server → socket** | the JSON API, uploads, the raw/environment/counters views — rate-limited per source address, unbuffered |
| `/dedalo/lib/…` | **web server → socket** | third-party browser libraries, served through an allowlist |
| `/dedalo/tools/…`, `/dedalo/core/tools_common/…` | **web server → socket** | tool assets live in the tool trees, outside the client |
| `/dedalo/core/component_text_area/tag/` | **web server → socket** | the inline-tag image factory |
| `/dedalo/install/import/ontology/…` | **web server → socket** | only when this instance is an ontology master |
| `/dedalo/install/code/…` | **web server → socket** | the release archives a code master serves |
| `/dedalo/install/import/hierarchy/…` | **web server → socket** | hierarchy export downloads (admin-session-gated) |
| `/dedalo/install/seed_build/…` | **web server → socket** | install-seed build downloads (maintenance-area session-gated) |
| `/dedalo/ai_models/…` | **web server → socket** | the local AI model store; session-gated |
| `/dedalo/upload_tmp/…` | **web server → socket** | staged-upload previews, before the record is saved |
| `/dedalo/export/artifact/…` | **web server → socket**, unbuffered | tool_export's built files; owner-only, session-gated, often many gigabytes |
| `/dedalo/media/…` | **web server, from `MEDIA_PATH`** | gated by the generated rules — see below |
| everything else under `/dedalo/…` | **web server, from the published client** | static files, revalidated (`Cache-Control: no-cache`) |

!!! warning "Never proxy media through the engine"
    Media files reach tens of gigabytes. Authorisation is one `stat()` performed by the web server itself, which is why `sendfile`, HTTP `Range` and the H.264 `?start=` clipping keep working. Put the engine in the byte path and you break streaming, seeking and memory headroom in one move. (The engine has a media route for developers with no web server in front. It applies **no per-record access control** and answers only on the TCP development listener while protection is unconfigured — so behind a web server, on the socket, it never runs. Leave `MEDIA_DEV_ROUTE_ENABLED` unset.)

## What the installer writes

The `host_web_http` and `host_web_site` steps write **one site file** for the instance, plus, once per host on nginx, the [catch-all site](#the-catch-all-site). They never write another site, your own default site or the global configuration:

| Web server | Site file |
| --- | --- |
| nginx | `/etc/nginx/conf.d/dedalo-<i>.conf` |
| Apache (Debian, Ubuntu) | `/etc/apache2/sites-available/dedalo-<i>.conf`, enabled with `a2ensite` |
| Apache (RHEL family) | `/etc/httpd/conf.d/dedalo-<i>.conf` |

On Apache the instance also gets [its own web backend](#one-apache-backend-per-instance), and the site file only passes requests to it. The shipped reference Apache files, `deploy/apache.conf` (the host's site) and `deploy/apache-backend.conf` (the instance's backend), are this same render for a single-instance layout; the nginx reference files under `deploy/` follow the same rules. The site has:

- **every name made the instance's own** — the nginx `upstream dedalo_<i>`, the rate-limit zone `dedalo_<i>_api`, the log files `dedalo-<i>.*.log` — so two instances on one host never share a name;
- **the instance's paths** — the socket `/run/dedalo-<i>/dedalo_ts.sock`, the client the engine publishes at `/srv/dedalo/<i>/client` (the web server never reads the code tree), the site's `root /srv/dedalo/<i>`;
- **the certificate** — `/etc/letsencrypt/live/dedalo-<i>/` for Let's Encrypt, `/opt/dedalo/instances/<i>/tls/` for a local certificate authority (whose other addresses join the server name), or your institution's files where they are;
- `http2 on;` (nginx 1.25.1 or newer), `server_tokens off`, and the security headers (`Strict-Transport-Security`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`) in every location that sets its own headers;
- **the app page proxied to the engine**: `/dedalo/core/page/` and every `.html` document under `/dedalo/` are served by the engine, with its `Content-Security-Policy`, and only the scripts, styles and images come from the client folder. Served from the folder, the page would carry no policy;
- **request bodies streamed to the engine** (`proxy_request_buffering off` on nginx; Apache streams by default), so the engine refuses an anonymous body on its headers before nginx stores it.

Before every reload the configuration is tested, and a failed test puts the files back as they were. An nginx reload counts as done only when nginx has started new worker processes: nginx can refuse at the reload what its own test passed, and then goes on with the previous configuration while the reload command succeeds. The installer, `--refresh-units`, the media-rules script and the certificate renewal stop and say so ([nginx keeps its previous configuration](troubleshooting.md#nginx-keeps-its-previous-configuration)). A reload applies every pending change of the web server's configuration, not only this site's, which the Review says next to the command.

### One Apache backend per instance

On Apache, every instance runs **its own Apache**, `dedalo-web@<i>.service`, and the host's Apache never reads an instance's files:

```mermaid
flowchart LR
    B[Browser] -->|443 TLS| H[host Apache · site dedalo-i]
    H -->|127.0.0.1 port, proxy secret| W[dedalo-web@i · account dw_i]
    W -->|unix socket| D[Dedalo engine]
    W -->|files| C[published client]
    W -->|files + stat gate| M[MEDIA_PATH]
```

- **The host's site** keeps TLS, the name guard, the security headers and the request limits, and sends every request to the backend. It serves no file and includes no instance file, except root's own file with the instance's proxy secret.
- **The backend** runs as `dw_<i>`, an account whose only group is the instance's service group, so it can read this instance's client and media and nothing of another instance. It listens on a loopback port of its own, the lowest free one in `648`–`704`, which the host registry records (`web_backend_port`) so that no other install takes it. The port is below 1024, so only root can listen on it: while the backend restarts, no other account on the host can take its place and read what the site sends. The backend holds the one capability that binding needs, and its unit lets it bind that port and no other. The installer refuses a host where the kernel lets every account bind ports that low (`net.ipv4.ip_unprivileged_port_start` must stay above `704`; the default is `1024`). In the SELinux policy, no service owns a port in that range. Its configuration, `backend.conf`, lives beside root's copy of the media rules, in `/etc/apache2/dedalo/<i>/` (`/etc/httpd/dedalo/<i>/` on the RHEL family). It serves the client and the media with the gate, and passes the engine's paths to the instance's socket, as nginx does.
- **The proxy secret**: a random value that the host's site sends with every request, in a header. The backend refuses with `403` every request without it, so another account on the host that connects to the port directly gets nothing. The header is removed before the request goes on. Both files that hold it are root's: the host side readable by root alone, the backend side by the service group too.
- **The client address**: the host's site drops any `X-Forwarded-For` the browser sends, then adds the address it sees; the backend believes the header only from `127.0.0.1`. The engine's per-address limits therefore see the real client.
- **SELinux**: the port gets the policy module's type `dedalo_web_port_t`, the only kind of port the module lets Apache bind or connect to, and the backend's runtime directory `/run/dedalo-web-<i>` the type `httpd_var_run_t`.

The host's Apache account joins **no** instance group. An install made before this layout, where it did, converts with the instance's [`--refresh-units` command](multi_instance.md#re-rendering-the-units): it creates the account, the backend and its unit, rewrites the site, then takes the host's account out of the group, but only when the install record says the installer put it there, and reloads the host's Apache once more so that no running worker keeps the group. Nothing converts another instance.

### The media rules: root's own copy

The web server's configuration is read as root, and `MEDIA_PATH` belongs to the instance user. Reading the engine's generated rule files from there would let the web-facing engine write configuration that root parses. So the site **never reads a file the instance can write**, on either web server: `/opt/dedalo/instances/<i>/bin/dedalo-media-rules.sh`, run as root, renders its own copy of the generated rules into `/etc/nginx/dedalo/<i>/` (Apache: `/etc/apache2/dedalo/<i>/`, `/etc/httpd/dedalo/<i>/` on the RHEL family, with `--apache`), and the site includes the copy (on Apache, the instance's backend does). The script accepts a generated file only when it is this release's rules byte for byte, apart from the values the engine fills in (the config hash, the public qualities, the media URL prefix), and those values must have their fixed form. The Apache addons of `MEDIA_HTACCESS_ADDONS` pass only in the engine's own closed grammar ([`MEDIA_HTACCESS_ADDONS`](../administration/configuration/media_protection.md#media_htaccess_addons)): `RewriteRule` to `-`, `RewriteCond` and `SetEnvIf` on fixed request variables, `Header` on the CORS and caching headers only, balanced `<IfModule>`, `AddHandler default-handler`. The script judges the copied set again with the same grammar; one line outside it refuses the copy, and nothing is installed. The script is stricter in one point: a non-ASCII character outside a comment line.

The site always includes the copy, whatever the media access mode. Before the engine's first start, when it has written no rule file yet, and with the gate off (the engine then writes the OFF rules), the copy holds the hardening alone: no access gate, but never the staging tree, a script or an active document. Changing the mode is therefore a refresh of the copy, never a new site: [Production › Changing the media access mode](production.md#changing-the-media-access-mode).

On Apache, no `.htaccess` is read anywhere (`AllowOverride None`): a file the instance writes into its media tree changes nothing. On nginx, the media map's variables are global, so exactly one instance's map copy is included host-wide, by `/etc/nginx/conf.d/dedalo-00-media-map.conf`. Every instance's media headers depend on it, so the script accepts a map only when it is byte for byte the map this release generates, apart from its `# config-hash:` line and the media URL prefix (`<DEDALO_MEDIA_DIR>/<image folder>`, a literal path under the media folder). An instance whose map differs (another release) is refused: keep same-host instances at the same release.

The installer **checks** the Apache modules the site needs (`ssl headers http2 rewrite proxy proxy_http`) and never enables one. It lists the command on the Review's *To do* list before the install. When a module is still missing at the web step, the run stops with the same command: run it, then resume.

The installer never sets `ServerTokens`, because it is a server-wide directive and changing it would change every site on the host. `ServerTokens Prod` in the global configuration keeps the `Server:` header from naming the operating system and version.

### The catch-all site

A web server answers a request for a name **no site declares** with its *default* site for that port: the first virtual host loaded (Apache), or the `default_server` and otherwise the first `server` block (nginx). On a host whose only sites are Dédalo instances, that default is an instance, so `https://<any other name of this server>/` would serve that instance's login page under a name it was never given.

**nginx.** The first production install on ports 80 and 443 writes one host-wide catch-all site, `/etc/nginx/conf.d/dedalo-00-default.conf`. It serves nothing: on port 80 `return 444;` closes the connection, and on port 443 `ssl_reject_handshake on;` presents no certificate at all. It is the default **by order**, never with `default_server`: `conf.d` is read before `sites-enabled` (and, on the RHEL family, before `nginx.conf`'s own server), and the file sorts before every `dedalo-<i>.conf`. **Your own default is kept**: a site that declares `default_server` for a port (Debian's own `default` site does, on port 80) stays that port's default, and nginx never sees two defaults. The run tells you which ports that applies to. When nginx is already installed, the run measures them and names them at the end. When the run installs nginx itself on Debian or Ubuntu, the Review already names port 80 and the package's `sites-enabled/default`, before you type `yes`. A file at that path that the installer did not write is never overwritten. An instance on other ports than 80 and 443 does not use it. The file is shared: later instances use it as it is (one that claims an IP address rewrites it, [below](#reaching-an-instance-by-ip-address)), the host registry counts them, and `--abort` removes it only with the last instance that uses it.

**Apache.** A default virtual host on port 443 would need a certificate of its own, and the installer generates none. Instead, both virtual hosts of each instance's site start by refusing every `Host` but their own:

```apache
	RewriteEngine On
	# Only this site's own name: any other Host is refused (421), never served.
	RewriteCond %{HTTP_HOST} !^dedalo\.example\.org(:443)?$ [NC]
	RewriteRule ^ - [R=421,L]
```

A request for another name that reaches an instance's virtual host, because it is the default, is answered `421 Misdirected Request` before anything is served or proxied. A TLS client still sees that instance's certificate for the handshake, but nothing else.

### Reaching an instance by IP address

On an intranet with no local DNS, staff type the server's address: `https://192.168.1.20/`. A browser sends **no server name** in the TLS handshake for an IP address, so the web server cannot pick the site by name: it answers with the default site of that address and port, which is the catch-all. An instance with a local certificate authority can therefore **claim** IPv4 addresses of this server (**Other addresses**, `--tls-extra-names dedalo.lan,192.168.1.20`). Its certificate names them, its site answers to them, and the installer rewrites the catch-all so that a handshake that names no site, arriving on a claimed address, gets that instance's certificate. The request then reaches the instance's site, which lists the address as one of its names. On port 80, `http://192.168.1.20/` redirects to `https://192.168.1.20/` as for any of the site's names. Every other site of the host keeps working by name, on that address too: the claim never uses `listen 192.168.1.20:443` or `<VirtualHost 192.168.1.20:443>`, because both web servers then route every name arriving on that address to the claimant.

**nginx.** The catch-all chooses the certificate per handshake from the address the connection arrived on. A handshake to an address no instance claims, or one naming a site nobody declares, is still refused: no certificate is sent. Each refusal is logged in `/var/log/nginx/dedalo-catch-all.error.log`, never in the main error log. nginx's worker processes load that certificate, so the claiming instance's site key is readable by the web server's group (`www-data`, `nginx` on the RHEL family; mode `0640`), and its renewal keeps it so. The certificate script records that group in the instance's `tls/dedalo-key-group`, so a rotation you run by hand (the command under [Done](production.md#done)) keeps it too; delete that file only if the instance no longer claims an address. Several instances can each claim their own addresses.

**Apache.** Apache presents one certificate to every handshake that names no site, so **one instance per host** can claim addresses. While it does, a catch-all virtual host (`dedalo-00-default.conf`, enabled with `a2ensite` on Debian and Ubuntu) is the first one on port 443, with that instance's certificate. A request for any name no site declares gets `421`.

The System check refuses a claim, before anything changes, when:

- the address is not one of this server's;
- another instance claims it;
- the instance is not on ports 80 and 443;
- a file the installer did not write sits at the catch-all's path;
- one of your sites listens on that address itself (`listen 192.168.1.20:443` on nginx, `<VirtualHost 192.168.1.20:443>` on Apache, or the same on port 80), or on a host name the web server resolves when it starts: such a site takes every connection to that address, so the catch-all and the instance would never see one;
- on nginx, a `default_server` of yours holds port 443, or one of your sites on port 443 loads before the catch-all (a file in `conf.d` whose name sorts before `dedalo-00-default.conf`, such as `app.conf`): without a `default_server`, nginx answers an unnamed handshake with the first server of the port, so that site would answer every visit by IP address with its own certificate;
- on Apache, another instance already claims an address, or one of your virtual hosts on port 443 loads before the catch-all.

The site step checks the claim again when it runs: if another install claimed the same address after this run's Review (or, on Apache, any address), this run stops before writing the site, and you abort one of the two installs. An address never ends up served by whichever install finished last.

IPv6 addresses are refused, because the authority can be constrained to IPv4 addresses only. When the instance is removed (`--abort`), its addresses are taken out of the catch-all, or the catch-all is removed with the last instance that uses it.

## How the media gate decides

**Rule A — the back-office cookie.** When a user logs in, the engine sets a fixed-name cookie, `dedalo_media_auth`, with a value of its own for that session, also written as a zero-byte marker under `<media>/.publication/auth/`. The web server authorises a request by checking that the file named by the cookie exists. The marker is removed when the session ends (logout, expiry, or the account's sessions being revoked), and the cookie stops working with it. See [media protection](../administration/configuration/media_protection.md) for the details.

**Rule B — the publication markers** (`publication` mode only). An anonymous visitor may read a file only when it sits in a **public quality folder** and its record is **published**. The record identity is parsed from the *file name* (`…{component_tipo}_{section_tipo}_{section_id}[_lg-xxx].{ext}`), and the web server checks for a marker at `<media>/.publication/pub/{section_tipo}_{section_id}`, maintained by the diffusion engine.

The gate fails closed as `404`, never `403`, and the marker store itself is never served. The whole subsystem is defined in `engineering/MEDIA_PROTECTION.md`; the administrator view is [media protection](../administration/configuration/media_protection.md).

### The generated rule files

The **engine generates** the web-server rules; the **web server enforces** them. The files are written into `MEDIA_PATH` at boot, at every login, and by the `media_control` maintenance widget — idempotently, guarded by a config hash embedded in each file.

| Generated file (in `MEDIA_PATH`) | Web server | Included |
| --- | --- | --- |
| `.htaccess` | Apache | never read itself: root's copy (`media_protection.conf`) is included in the media `<Directory>` |
| `dedalo_media_protection.nginx.conf` | nginx | root's copy (`media_protection.conf`) in the `server{}` |
| `dedalo_media_protection_map.nginx.conf` | nginx | root's copy (`media_protection_map.conf`) at `http{}` scope |

!!! danger "Both nginx includes, or none"
    The map file defines `$dedalo_auth_key`, and a `map` cannot live inside `server{}`. Include the server file without the map and **nginx refuses to start** (`unknown "dedalo_auth_key" variable`). That is deliberate: a half-wired gate must never boot half-open.

    On a publication host provisioned with `provision init`, the `http{}` map is pushed by **Apply media rules** into the host-wide include and must not be placed by hand. See [publication host agent](publication_host_manual.md#9-map-the-apis-into-the-sites-virtual-host).

!!! note "Reloads: what needs one and what does not"
    - **A mode change needs a refresh of root's copy** and a reload, on both web servers (above).
    - **Logins and logouts need no reload, ever.** The cookie *name* is fixed and only its *value* changes from session to session: the rules never name a value, they only test whether the file named by the cookie exists.

### Media without access control

An internal instance, or one whose media is public by policy, can serve the media tree openly: set the media access mode to `false`. The engine then writes the OFF rules, and root's copy of them holds the hardening alone, so every media file is served to anyone, while the staging tree, scripts and active documents stay refused.

!!! danger "Open means open"
    No login is required and no per-record or per-project rule applies: anyone who can reach the server reads every image, document and recording. Decide this deliberately for the collection you actually hold — a restricted fonds, an embargoed deposit or personal data makes it the wrong choice.

### The root rule

**The generated nginx locations carry no `root` and no `alias`.** They inherit the server's `root`, so the server `root` must satisfy:

```text
<root> + /dedalo/<media directory>/…   ==   MEDIA_PATH/…
```

On a production instance that is `root /srv/dedalo/<i>;` with `MEDIA_PATH=/srv/dedalo/<i>/dedalo/media` — which is why the installer refuses a production `MEDIA_PATH` that does not end in `/dedalo/media`.

!!! warning "Get this wrong and the symptom lies to you"
    A mismatched root produces a `404` on every media file *while the access gate itself is working perfectly*. It looks like a permissions problem and it is not. Test it against a file you know exists.

Apache has no such subtlety: an `Alias` maps the URL onto `MEDIA_PATH` directly.

## The settings that bite

| Setting | Value | What breaks otherwise |
| --- | --- | --- |
| read timeout | **≥ `SERVER_IDLE_TIMEOUT_S`** (255 s; the site uses 300 s) | a large export or a long tool action is killed by the web server one hop before the engine would have finished it |
| response buffering | **off** on the API location | the assistant chat (SSE), diffusion progress and NDJSON exports stall or die |
| request rate | **`limit_req` per source address** (nginx): 20 requests a second, burst 40, on the API; 100 a second, burst 400, on map tiles; 100 a second, burst 100, on multipart uploads. Each location counts every request against one zone keyed by the source address, whatever headers it carries. **Apache sites have no request-rate ceiling**: `mod_ratelimit` limits bandwidth, not requests. If you need one on Apache, put a rate limiter in front (a load balancer, or a module such as `mod_qos` that you configure and test yourself) | nothing bounds how fast one source may call the API; the engine's login throttle is per account |
| max request body | **the engine's caps + headroom, split by request**: an API multipart upload (one chunk) `SERVER_MAX_BODY_BYTES` + headroom (288 MiB with the defaults), everything else `SERVER_MAX_JSON_BODY_AUTH_BYTES` + headroom (9 MiB). The installer derives both from the instance's `private/.env` when it plans the install; the `deploy/` files carry the defaults. The installer records the limits it wrote as `DEDALO_PROXY_BODY_LIMITS`, and the Maintenance **Check config** card reports a mismatch and names the limit to set (the new value + an eighth, at least 1 MiB). A cap raised later on a production instance has ONE path: the installer's `--refresh-units` (as root) re-renders the site, that record and the install record together from `private/.env`, then restart the instance. On the Docker stack, raise the nginx limit and set the record in `.dedalo.env`. On Apache, `LimitRequestBody` is **not** applied to a proxied request: the sites refuse the declared `Content-Length` with mod_rewrite instead | too low: every upload fails with `413` (nginx's default is 1 MB; the client uploads in ~4 MB chunks). Too high: an oversized body reaches the engine, which then has to refuse it itself |
| `TRUSTED_PROXY_HOPS` | **the number of proxies that append `X-Forwarded-For`** (default `1`). On nginx, every location that proxies to the engine must write the header, not only the API | the login throttle keys on the wrong address; a location that does not write it lets the client choose the address in the audit records |
| `open_file_cache` | **off** on the media locations | unpublishing a record does not take effect until the cache expires |
| socket permissions | the engine sets the socket to `0660`: its own account and the socket's group. `UMask=0007` in the unit; on nginx, the web server's user in the instance group; on Apache, the instance's backend `dedalo-web@<i>` running as `dw_<i>` (the host's Apache account joins **no** instance group). `SERVER_UNIX_SOCKET_GROUP` names another group when the proxy runs in one; it must exist and hold the engine's account, or the server refuses to start | `502` on every request — connecting to a unix socket needs **write** permission on it. On Apache, check `systemctl status dedalo-web@<i>` first; never add the host's account to the group |
| `TRUSTED_PROXY_TRANSPORT` / `TRUSTED_PROXY_ADDRESSES` | `socket` (default): the engine believes `X-Forwarded-For` only over its unix socket, and only when no other account can open it. `tcp` (a proxy in front of `SERVER_TCP_PORT`): list the proxy's addresses in `TRUSTED_PROXY_ADDRESSES`; the header is believed only from them, and with none listed the server refuses to start | a peer the engine believes can write any address into the header: it escapes the per-address login limit and puts that address in the audit records. The start-up log names a socket whose header is not believed |

TLS is a hard requirement: `SESSION_COOKIE_SECURE` defaults to **true**, so a browser does not store the session cookie over plain HTTP and **nobody can log in**. The media-auth cookie carries the same attributes.

## Verify

```shell
# The engine answers over the socket, and PostgreSQL is reachable (the socket's directory is 0750: sudo).
sudo -u <service user> curl --fail --unix-socket /run/dedalo-<i>/dedalo_ts.sock http://localhost/health

# The same probe THROUGH the web server — the surface the browser client uses.
curl --fail https://dedalo.example.org/health

# The web server serves the client over TLS.
curl -I https://dedalo.example.org/dedalo/core/page/

# A media file honours Range (206 — proof that nothing is in the byte path). With the gate on,
# an unpublished file is 404 to an anonymous request: send the media cookie. It is not the
# session cookie. After logging in, copy the value of dedalo_media_auth from the browser's
# developer tools (Application > Cookies).
curl -I -H 'Range: bytes=0-99' -H 'Cookie: dedalo_media_auth=<value>' https://dedalo.example.org/dedalo/media/image/thumb/<a-real-file>.jpg

# A name no site declares reaches no instance (nginx's catch-all refuses the handshake; Apache answers 421).
curl -sk -o /dev/null -w '%{http_code}\n' --resolve unknown.invalid:443:127.0.0.1 https://unknown.invalid/

# The marker store is never served (404).
curl -I https://dedalo.example.org/dedalo/media/.publication/auth/
```

A `/health` that is green over the socket but `404`s or `403`s through the domain means the site is missing its `/health` route: the engine is fine, and only the browser-facing checks can see the difference. A `Range` request that answers `200` with a full body — instead of `206` — means something has been put in the media byte path.

## A site written by hand

A host [installed by hand](manual_install.md) writes the installer's own site file, printed in full in [`host_web_site`](manual_install.md#manual-host_web_site). The reference configurations below, `deploy/nginx.conf` and `deploy/apache.conf`, are for a host on [the single-unit set](manual_install.md#the-single-unit-set) of before 2026-10-12, with its single-instance layout (`MEDIA_PATH=/srv/dedalo/media`, so `root /srv;`). Obtain the certificate with your distribution's `certbot` (`certbot certonly --webroot`, as the installer does) or use your institution's.

`deploy/nginx.conf` is for a **host's** nginx: it includes root's copy of the media rules from `/etc/nginx/dedalo/`, which no container mounts. The [docker stack](docker.md) serves a different file. By default this is `deploy/nginx.docker.conf`, which `scripts/reference_docker_site.ts` generates from the installer's own renderer (gate: `reference_docker_site_tripwire`). The installer writes its own render of it, `deploy/nginx.docker.generated.conf`. Both read only what `docker-compose.yml` mounts: the rules the engine writes into the media volume, and the served pair in `deploy/certs/served/` at `/etc/dedalo/certs`.

Both samples include **root's copy** of the media rules, never the files the engine writes into `MEDIA_PATH` ([The media rules: root's own copy](#the-media-rules-roots-own-copy)). Install `deploy/dedalo-media-rules.sh` as a root-owned file (`/usr/local/sbin/dedalo-media-rules.sh` below), then render the copy before the site's first test, and again after every change of the media access mode and after every update, with the new release's script ([Upgrading](upgrading.md#a-host-set-up-by-hand)) (add `--require-source` to every render after the engine's first boot, so a missing generated file is refused instead of replacing the gate with the hardening alone). It renders even before the engine's first boot: with no generated file it writes the hardening alone, which the site can include.

```shell
sudo install -d -o root -g root -m 0755 /etc/nginx/dedalo
sudo /usr/local/sbin/dedalo-media-rules.sh --source /srv/dedalo/media --dest /etc/nginx/dedalo/dedalo --media-dir media
# Apache: --dest /etc/apache2/dedalo/dedalo (RHEL family: /etc/httpd/dedalo/dedalo) and --apache
```

### nginx

```nginx
# --- http{} scope (a conf.d file is already inside http{}) -------------------
include /etc/nginx/dedalo/dedalo/media_protection_map.conf;   # root's copy (above)

upstream dedalo_ts {
	server unix:/run/dedalo/dedalo_ts.sock;
}

# Request-rate ceiling for the API door, per source address. The engine bounds
# what one request may carry; this bounds how many arrive, and it costs the
# engine nothing because nginx refuses before the proxy hop. `nodelay` releases
# the burst immediately — a page load fans out into a dozen parallel component
# reads, so a burst is normal and only a flood is refused. A multipart upload
# (each chunk of one) gets its own, larger zone in its own location: the client
# sends up to 50 at once. Map tiles get a third zone: one map view asks for up to a
# few hundred, and they must not use up the room of the API calls. Every zone is
# keyed by the source address, never by a header the client chooses.
limit_req_zone $binary_remote_addr zone=dedalo_api_ip:10m rate=20r/s;
limit_req_zone $binary_remote_addr zone=dedalo_upload_ip:10m rate=100r/s;
limit_req_zone $binary_remote_addr zone=dedalo_tiles:10m rate=100r/s;

server {
	listen 80;
	server_name dedalo.example.org;
	# Your own address, never the Host the client sent. An unknown name is the
	# default site's: see "The catch-all site" above.
	return 301 https://dedalo.example.org$request_uri;
}

server {
	listen 443 ssl;
	http2 on;                       # multiplexes the 37-module client boot graph
	server_name dedalo.example.org;

	ssl_certificate     /etc/letsencrypt/live/dedalo.example.org/fullchain.pem;
	ssl_certificate_key /etc/letsencrypt/live/dedalo.example.org/privkey.pem;
	ssl_protocols       TLSv1.2 TLSv1.3;

	root /srv;                      # THE ROOT RULE — see above
	disable_symlinks if_not_owner;  # a link to a file another account owns is never served
	# Request bodies: the engine's caps + headroom (see the table above). 9m for
	# everything; an API multipart upload is moved to its own location (288m).
	# SERVER scope on purpose: nginx checks the limit when it picks a location,
	# before a rewrite inside one could run.
	client_max_body_size 9m;
	set $dedalo_upload_route "${request_method}:${http_content_type}"; # a POST only
	if ($dedalo_upload_route ~ "^POST:multipart/form-data") {
		rewrite ^/(api/v1/|dedalo/core/api/)(.*)$ /__dedalo_upload/$1$2 last;
	}

	add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
	add_header X-Content-Type-Options    "nosniff"    always;
	add_header X-Frame-Options           "SAMEORIGIN" always;
	add_header Referrer-Policy           "strict-origin-when-cross-origin" always;

	# Media — root's copy of the generated gate (above).
	include /etc/nginx/dedalo/dedalo/media_protection.conf;
	open_file_cache off;            # a stat() cache delays an unpublish

	# EVERY request to the engine carries the client's real address, written here over
	# whatever the client sent: the engine records it (a downloaded export, a login). A
	# location that sets a proxy header of its own inherits none of these — repeat them there.
	proxy_set_header Host              $host;
	proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
	proxy_set_header X-Forwarded-Proto $scheme;

	# Liveness probe. The engine serves its health check at the ORIGIN ROOT
	# `/health`. The watchdog hits it over the unix socket, but the browser-facing
	# system_info maintenance widget probes it over HTTP too, so it must be
	# reachable here — otherwise the catch-all `location / { 404 }` below swallows
	# it and the widget reports a healthy engine as down.
	location = /health {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
	}

	# API + dynamic routes. A regex location outranks every prefix location, so
	# this keeps precedence over the /dedalo/ static alias below.
	location ~ ^/(api/v1/|dedalo/core/api/) {
		limit_req zone=dedalo_api_ip burst=40 nodelay;
		proxy_request_buffering off; # the engine refuses a body on its headers
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host              $host;
		proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		proxy_read_timeout 300s;    # >= SERVER_IDLE_TIMEOUT_S (255)
		proxy_send_timeout 300s;
		proxy_buffering off;        # SSE + NDJSON streaming
	}

	# Map tiles: the exact path wins over the API regex above, so only tiles count in
	# the tile zone. The other lines repeat the API location's.
	location = /dedalo/core/api/v1/map_tile {
		limit_req zone=dedalo_tiles burst=400 nodelay;
		proxy_request_buffering off;
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host              $host;
		proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		proxy_read_timeout 300s;
		proxy_send_timeout 300s;
		proxy_buffering off;
	}

	# An API multipart upload (one chunk), moved here by the rewrite above: the
	# original path is restored, the body limit is the upload one. `internal`:
	# unreachable from outside.
	location ^~ /__dedalo_upload/ {
		internal;
		client_max_body_size 288m;
		rewrite ^/__dedalo_upload(/.*)$ $1 break;
		limit_req zone=dedalo_upload_ip burst=100 nodelay;
		proxy_request_buffering off;
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
		proxy_set_header Host              $host;
		proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		proxy_read_timeout 300s;
		proxy_send_timeout 300s;
		proxy_buffering off;
	}

	# Dynamic routes that live under /dedalo/ but are NOT static files. No client
	# subtree answers any of them, so an omitted line does not fall back to the
	# engine — the alias below serves a 404 and the request never reaches the
	# socket. The last three are conditional on what this install does (code
	# master, hierarchy export, in-browser AI) and 404 harmlessly otherwise.
	location /dedalo/lib/                            { proxy_pass http://dedalo_ts; }
	location /dedalo/tools/                          { proxy_pass http://dedalo_ts; }
	location /dedalo/core/tools_common/              { proxy_pass http://dedalo_ts; }
	location = /dedalo/core/component_text_area/tag/ { proxy_pass http://dedalo_ts; }
	location /dedalo/install/import/ontology/        { proxy_pass http://dedalo_ts; }
	location /dedalo/install/code/                   { proxy_pass http://dedalo_ts; }
	location /dedalo/install/import/hierarchy/       { proxy_pass http://dedalo_ts; }
	location /dedalo/install/seed_build/             { proxy_pass http://dedalo_ts; }
	location /dedalo/ai_models/                      { proxy_pass http://dedalo_ts; }
	location /dedalo/upload_tmp/                     { proxy_pass http://dedalo_ts; }
	location ^~ /dedalo/export/artifact/             { proxy_buffering off; proxy_pass http://dedalo_ts; }

	# The app page and every HTML document: the engine, with its
	# Content-Security-Policy. Served from the folder below they would carry none.
	location ~ "^/dedalo/(?!media/)(?:[^/]+/)*(?:[^/]*\.x?html?)?$" {
		proxy_pass http://dedalo_ts;
		proxy_http_version 1.1;
	}

	# Client static files. Served IN PLACE (not content-hashed) — they must
	# revalidate, so they are NEVER immutable. A location that sets its own header
	# inherits none of the server's: each repeats the security headers.
	location /dedalo/ {
		alias /opt/dedalo/master_dedalo/client/dedalo/;
		etag on;
		add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
		add_header X-Content-Type-Options    "nosniff"    always;
		add_header X-Frame-Options           "SAMEORIGIN" always;
		add_header Referrer-Policy           "strict-origin-when-cross-origin" always;
		add_header Cache-Control "no-cache";
		gzip on;
		gzip_types text/css application/javascript application/json image/svg+xml;
		gzip_min_length 1024;
		location ~* \.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf)$ {
			add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
			add_header X-Content-Type-Options    "nosniff"    always;
			add_header X-Frame-Options           "SAMEORIGIN" always;
			add_header Referrer-Policy           "strict-origin-when-cross-origin" always;
			add_header Cache-Control "public, max-age=3600";
		}
	}

	location = / { return 302 /dedalo/core/page/; }
	location   / { return 404; }
}
```

!!! note "Several domains on one box"
    This is a single-domain vhost. To serve more domains, add one `upstream` and one `server{}` per domain, each pointing at that instance's socket and `MEDIA_PATH` — see [Several instances by hand](manual_install.md#several-instances-by-hand).

!!! note "The rule-B location regex is double-quoted, and must stay so"
    In `publication` mode the generated `dedalo_media_protection.nginx.conf` writes its rule-B location as a **quoted** regex, because the pattern contains `{2,12}` and nginx's configuration lexer treats `{` and `}` as block delimiters. Unquoted, nginx refuses to start:

    ```text
    nginx: [emerg] pcre2_compile() failed: missing closing parenthesis in "^/dedalo/media/(?:…"
    ```

    This release never writes it unquoted, so the error means that nginx reads an old or hand-edited copy. Do not edit the rules: the engine compares each generated file whole and rewrites any difference at its next boot or login. Start the engine once, refresh root's copy with `dedalo-media-rules.sh` ([the command](production.md#changing-the-media-access-mode)), and the script tests and reloads nginx.

### Apache

The reference files are **`deploy/apache.conf`** (the host's site) and **`deploy/apache-backend.conf`** (the instance's [own backend](#one-apache-backend-per-instance), run by `deploy/systemd/dedalo-web@.service`): the installer's own render for the single-instance layout, generated from the same code, so they carry every rule an installed site does. Enable the modules, render root's copy of the media rules (above, with `--apache`), copy the files and adjust the names and paths their headers list; [Manual installation › `host_web_site`](manual_install.md#manual-host_web_site) writes them step by step:

```shell
a2enmod ssl headers http2 rewrite proxy proxy_http
```

Read the backend before you change it: in `mod_proxy` and `mod_alias` the first match wins, so the `ProxyPass` lines come before the aliases and `Alias /dedalo/media` before `Alias /dedalo`. These lines are the security boundary, never a style choice:

- The proxy secret: the `Include` of the secret file before the first route of the backend, and the host site's `Include` of its own side. Without them any account on the host reaches the instance through its port.
- `AllowOverride None` on every directory, with the media gate an `Include` of root's copy. A `.htaccess` the instance writes into its media tree is never read, so it can neither open the gate nor switch CGI or symbolic links back on.
- `Options -Indexes -ExecCGI -FollowSymLinks +SymLinksIfOwnerMatch` on the media and client trees (nginx: `disable_symlinks if_not_owner`). A media folder linked to another disk is served only when the link belongs to the account its target belongs to: a link root made answers 403 ([Backup of media files](../administration/backup.md#backup-of-media-files)).
- The `ProxyPassMatch` line that sends the app page and every HTML document to the engine, for its `Content-Security-Policy`.

Serving audiovisual fragments by time range needs an extra Apache module; nginx has the equivalent built in. See [H.264 streaming module](install_h264_module.md).
