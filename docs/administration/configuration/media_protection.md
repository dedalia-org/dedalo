# Media protection

> See also: [Configuration](config.md) · [Reverse proxy](../../install/reverse_proxy.md) · [area_maintenance](../../core/areas/area_maintenance.md) · [media_protection (internals)](../../core/system/media_protection.md)

Media protection controls who may read the files served from the media directory — images,
audiovisual masters and web copies, PDFs, SVG, 3D and subtitles. This page is for the system
administrator: what to configure, how to wire the web server, and how to verify that the gate
is really closed before you expose media to the internet.

> Example media URL: `https://mydomain.org/dedalo/media/av/404/rsc35_rsc167_2.mp4`

## The model: one tree, two audiences

One media tree serves two audiences at the same URLs, **with no file duplication**:

* **Rule A — the work system.** A logged-in user carries the fixed-name cookie
  `dedalo_media_auth`. Its per-session value must exist as a zero-byte marker file in
  `<media>/.publication/auth/{value}`. Rule A grants unrestricted media access: masters,
  unpublished records, everything.
* **Rule B — publication.** An anonymous visitor may read only the files of **published**
  records, and only inside the configured public quality folders. The web server stats
  `<media>/.publication/pub/{section_tipo}_{section_id}`, deriving the record identity from
  the media **file name**. Those markers are written by the diffusion engine
  (`src/diffusion/targets/mediastore/media_index.ts`) — never by the protection module.

Without this, every media file is readable by anyone who knows or guesses its URL, including
unpublished masters and the `.vtt` subtitle files that carry unpublished transcriptions. That
is why an install that configures nothing now gets `publication` rather than nothing at all. The classic workaround — copying published media to a second public tree —
doubles terabytes of storage and desynchronizes on every publish.

### The web server enforces, not the application

This is the point that justifies the whole design. Authorization is **one `stat()` call per
request, performed by Apache or nginx itself**. Multi-GB files therefore keep native
`sendfile` and HTTP `Range` delivery, and the real-time clip handlers (the Apache H.264
streaming module, the nginx `mp4` module) still receive the request untouched — URL
parameters like `?start=1&end=89` keep working exactly as before.

!!! success "No engine process is ever in the media byte path"
    Dédalo only **maintains the artifacts the web server reads**: the marker files and the
    generated rule files. It never proxies, streams or gates a media byte itself. The
    consequence you can rely on: the gate can never break streaming, and it can never become
    a bottleneck on a busy publication server.

### Fail closed, and as 404

Every failure path — missing marker, malformed cookie, a file name that does not parse, an
absent marker store — **denies**. The default deny answers **404, not 403**, so the existence
of unpublished media is never disclosed.

Rule A markers are engine-owned and completely independent of publication state, so a
diffusion failure can never lock editors out of their own media.

## The marker store

Authorization state lives in a directory of zero-byte marker files inside the media root.
Ownership is exclusive: crossing it is a bug.

```text
<media>/.publication/
    auth/{cookie_value}                 rule A — written by the engine at login, and only there
    pub/{section_tipo}_{section_id}     rule B — "published in at least one target"; the ONLY
                                        thing the web server stats for an anonymous request
    dbs/{database}/{table}/{key}        per-target ground truth; pub/ is the derived union
```

`pub/{key}` exists exactly when the key exists in at least one `dbs/<db>/<table>/` directory.
A record published on two sites stays public until the **last** one unpublishes. An unpublish
takes effect on the very next HTTP request, including for the record's subtitle files.

The store itself is **never served, in any mode** — the file names under `auth/` are live
credentials and the ones under `pub/` would enumerate every published record.

### The file name grammar

The web server maps a URL to its record through the media file name:

```text
{component_tipo}_{section_tipo}_{section_id}[_{lang}].{extension}

rsc35_rsc167_2.mp4              → record rsc167-2  (web quality video)
rsc35_rsc167_2.jpg              → record rsc167-2  (posterframe)
rsc35_rsc167_2_lg-spa.vtt       → record rsc167-2  (Spanish subtitles)
rsc29_rsc170_3_lg-spa.jpg       → record rsc170-3  (translatable image)
```

The gate takes the **last two** underscore tokens (`section_tipo`, `section_id`) and stats
`pub/rsc167_2`. One marker therefore covers every derived artifact of the record: all
qualities, the posterframe, every subtitle language.

!!! note "Files that do not parse stay login-only — by design"
    Media renamed away from this grammar (for example images renamed through
    `properties.image_id`, or an external-source file name) cannot be mapped to a record, so
    rule B never matches them and they remain readable only by logged-in users. That is
    fail-closed behavior, not a defect. Never ask for the grammar to be "loosened" to fix
    them: that would hand anonymous visitors every unparseable file in a public folder.

!!! note "Images inserted into rich text"
    An image inserted from the rich-text editor's toolbar is stored in `image/web` (the
    `DEDALO_IMAGE_WEB_FOLDER`) under a name that ends with the record it was inserted into,
    for example `photo_rsc167_2.jpg`. It is therefore public exactly while that record is
    published, like the record's own media. Only a user who may edit that text can insert an
    image into it. Images inserted before this naming (for example `photo.jpg`) have no record
    in their name and stay login-only until the `rich_text_images` entry of **Maintenance →
    Reconcile status** renames them after their record (see
    [Upgrading](../../install/upgrading.md#one-time-data-update-images-inserted-into-rich-text)).
    The `web_image_exposure` entry, which runs at every start, lists any file in `image/web`
    that is public although the published record its name points at does not use it.

## Configuration

All keys live in `../private/.env`.

### `DEDALO_MEDIA_ACCESS_MODE`

`private` | `publication` | `false` (**unset = `publication`**, fail-closed since 2026-08-24)

| Mode | Logged-in users | Anonymous users |
|---|---|---|
| *unset* | everything | **published records only** — the fail-closed default |
| `publication` | everything | published records only, and only in the public quality folders |
| `private` | everything | nothing |
| `false` / `off` / `0` | everything | everything — an EXPLICIT choice to serve an open tree |
| *an unrecognised value* | everything | published records only (a typo fails closed, and is logged) |

!!! warning "The default changed on 2026-08-24"
    It used to be "protection off". An institution that installed Dédalo and configured
    nothing served its entire media tree — unpublished records, master-quality originals,
    rights-restricted material — to anyone who could guess a URL.

    `publication` rather than `private`, because on an install with no publications the two
    behave identically, while `private` would later 404 the archive's own published site the
    day diffusion writes its first marker.

    Setting `false` is still a real choice and is honoured; what is no longer honoured is
    silence. The new mode takes effect when **root's copy** of the rules is refreshed:
    [Changing the media access mode](../../install/production.md#changing-the-media-access-mode).

```ini
# ../private/.env
DEDALO_MEDIA_ACCESS_MODE=publication
```

Use `private` for a pure work system with no public website. Use `publication` when the same
server — or a server sharing the media tree — also feeds public websites.

**Precedence** (`resolveMediaAccessMode()`), highest first:

1. The runtime override in `<private>/ts_state.json` (`media_access_mode`), written by the
   **media_control** maintenance widget. `null` or absent means "no override"; a stored
   `false` means "explicitly off" and does **not** fall through to the `.env` value. Any other
   stored value (a hand-edited typo) is read as `publication`, and the server log names it
   until it is set again in the widget.
2. `DEDALO_MEDIA_ACCESS_MODE` from `../private/.env`.
3. The deprecated `DEDALO_PROTECT_MEDIA_FILES=true`, honored as `private`.
4. Otherwise: the **fail-closed default, `publication`** — logged-in users see everything,
   anonymous users only the published records' public qualities.

Only `DEDALO_MEDIA_ACCESS_MODE=false` (or `off`, `0`) turns protection off. A value that is
not a mode (`privat`, `public`) is a typo: it falls back to the fail-closed default and is
logged at boot. The deprecated key's `false` is **not** an opt-out: it is the value every v6
sample configuration shipped, so a v6-migrated `.env` that carries
`DEDALO_PROTECT_MEDIA_FILES=false` and no mode resolves to `publication`, and the
media_control widget says that this key was ignored. An install that really serves its
whole media tree to anyone sets `DEDALO_MEDIA_ACCESS_MODE=false` explicitly. The override is
re-read from disk on every request, so a mode change from the widget reaches the engine
immediately, with no restart. The web server follows when root's copy of the rules is
[refreshed](#nginx).

!!! warning "A stale runtime override is the classic 'my config change did nothing'"
    The widget's override **wins over `.env`**. If you edit `DEDALO_MEDIA_ACCESS_MODE` and
    nothing changes, open the media_control widget: it reports the effective mode *and where
    it came from*. Set the selector back to "Use config file value" to drop the override.

### `MEDIA_PATH`

The absolute filesystem media root. Everything in this subsystem hangs off it: the marker
store, the generated rule files, the file the web server finally serves.

Unset, it is `media` beside the private directory (inside it, where an installation already had one), and protection
works there like in any other place. What must not happen is that Dédalo and the web server
use two different directories: Dédalo then writes its markers where the web server does not
look, and every media file answers 404. After changing this key, change the media path of the
web server too.

### `DEDALO_MEDIA_PUBLIC_QUALITIES`

The quality folders (relative to the media root) an anonymous user may read in `publication`
mode when the record is published. When unset, they are **derived from this install's own
quality catalog**, so an install that renamed a quality still gets rules that match its real
folder names:

```text
av/404, av/posterframe, av/subtitles, image/1.5MB, image/thumb, image/web, pdf/web, svg/web, 3d/web
```

`image/web` holds the images inserted into rich text. If you set this key yourself, list it,
or those images stay private. A change of the list, like a change of the mode, reaches the web
server (nginx or Apache) when root's copy of the rules is
[refreshed](../../install/production.md#changing-the-media-access-mode).

```ini
# publish higher-quality video too, and keep thumbnails private
DEDALO_MEDIA_PUBLIC_QUALITIES=["av/404","av/720","av/posterframe","av/subtitles","image/1.5MB","pdf/web"]
```

!!! danger "Master qualities can never be made public"
    `filterPublicQualities()` refuses `original` and `modified`, **plus this install's
    configured original quality for every media type and the retouched image twin**, whatever
    you write in the list. It also refuses `..` and any character outside
    `[A-Za-z0-9_./-]` — these strings are interpolated into a web-server regex. A refused
    entry is dropped and logged; it never silently becomes public and never aborts the boot.

### `MEDIA_HTACCESS_ADDONS`

A JSON array of Apache directives, appended to the generated `.htaccess` just before the
final deny rule. The web server serves **root's copy** of that file (see
[Apache](#apache) below), so what an addon may say is a **closed grammar**, applied the same
way by the engine and by root's copy script:

| Line | Allowed |
|---|---|
| `RewriteRule <regex> - [L]` / `- [R=404,L]` | the substitution is always `-` |
| `RewriteCond %{VAR} <regex> [NC]`/`[OR]` | followed by the `RewriteRule` it belongs to, inside the same `<IfModule>`; `VAR` is `HTTP_COOKIE`, `REQUEST_URI`, `QUERY_STRING`, `HTTP_REFERER`, `HTTP_USER_AGENT` or `REMOTE_ADDR`; never a file or integer test |
| `AddHandler default-handler .<ext>…` | makes files of those extensions inert |
| `SetEnvIf <Origin\|Referer\|Host\|Remote_Addr\|Request_URI\|Request_Method> "<regex>" DEDALO_<NAME>[=value]` | the CORS shape |
| `Header [always] set\|unset\|append\|merge <name> [value] [env=[!]DEDALO_<NAME>]` | `<name>` is an `Access-Control-*` CORS header, `Timing-Allow-Origin`, `Vary` or `Cache-Control`; the value is literal text or echoes a `DEDALO_<NAME>` variable (`"%{DEDALO_CORS_ORIGIN}e"`) — no `expr=` (in any case), no other `%` |
| `<IfModule mod_headers.c\|mod_setenvif.c\|mod_rewrite.c>` … `</IfModule>` | balanced |
| blank, `# comment` | — |

Each line is read the way Apache reads it, so a line Apache would read differently is
refused: a line ending in a backslash (Apache joins it with the next line — a comment
too), a single quote (`'…'` is one word to Apache), a double quote inside a word or left
open, a backslash before a blank or a quote.

A condition belongs to the **next** `RewriteRule`, so a set that ends in a `RewriteCond` (its
rule was left out, or deleted) is refused too: Apache would apply the condition to the rule
that comes after your lines, which is the one that denies everything else.

**One line outside the grammar refuses the whole set**: the generated file carries none of
your lines, and the server log names the refused line (`[media_protection]
MEDIA_HTACCESS_ADDONS line N has …`) each time the rules are written. A half-applied set
would be a different policy from the one you wrote.

```ini
# allow an internal network unconditionally
MEDIA_HTACCESS_ADDONS=["RewriteCond %{REMOTE_ADDR} ^10\\.0\\.","RewriteRule ^ - [L]"]
```

!!! warning "It is **JSON**, so every backslash must be doubled"
    Note the `\\.` above. A regex is written `^10\.0\.` in Apache, but inside a JSON string
    each backslash must be escaped again — so the value carries `\\.`. Write it the natural
    way (`^10\.0\.`) and the value is no longer valid JSON.

    When that happens the key is **refused, loudly, and ignored**:

    ```text
    [config] MEDIA_HTACCESS_ADDONS must be a JSON array of strings — ignoring the value.
    ```

    Your addon lines simply do not appear in the `.htaccess` — the gate itself is unaffected
    and stays closed. Fix the escaping and restart. (The reader is deliberately JSON-only: a
    directive legitimately contains commas — `[R=404,L]` — so a comma-separated list would
    tear one directive into two invalid ones and Apache would then reject the whole media
    directory.)

### `MEDIA_DEV_ROUTE_ENABLED`

**You normally leave this unset.** The engine can serve media itself, with **no per-record
access control**, bypassing everything on this page. That fallback exists for the one setup
with no web server in the request path: a developer on the TCP dev listener. It is bound to
conditions production cannot meet, so it needs no flag and cannot leak:

| Situation | Engine serves media? |
|---|---|
| TCP dev listener (`SERVER_TCP_PORT`) **and** no `DEDALO_MEDIA_ACCESS_MODE` | **yes** — session-gated, no per-record ACL |
| Unix socket (production is socket-only) | **no** — unless protection is `false` **and** this key is `true` |
| Any listener, once protection is `private`/`publication` | **no** — the generated rules are authoritative and the engine must not undercut them |

Set the key only to override: `false` forces the fallback off even in development. `true`
never reopens a gate: with a mode chosen it is ignored, and with none chosen the default still
keeps the route off the socket. It reaches **every** listener, the production socket included,
only where protection is switched off (`DEDALO_MEDIA_ACCESS_MODE=false`): the server logs a
loud warning — do not do this on a shared host. Gate:
`test/unit/media_fallback_listener.test.ts`.

## The generated rule files

This is the operator step nobody can guess. The engine **generates** its web-server rules into
the media root; the web server includes **root's copy** of them, made by
`deploy/dedalo-media-rules.sh`. Never `include` the generated files themselves: the instance user
writes them, and the web server reads its configuration as root.

| Generated file | Web server | What you must do |
|---|---|---|
| `.htaccess` | Apache | Include **root's copy** in the media `<Directory>` (`AllowOverride None`) — see [Apache](#apache). |
| `dedalo_media_protection.nginx.conf` | nginx | Include **root's copy** (`/etc/nginx/dedalo/<instance>/media_protection.conf`) in the site's `server{}` — see [nginx](#nginx). |
| `dedalo_media_protection_map.nginx.conf` | nginx | Include **root's copy** (`media_protection_map.conf`, same folder) at **`http{}`** scope (a `map` cannot live inside `server{}`). |

The exact wiring, with the surrounding site configuration, is in
[the web server site](../../install/reverse_proxy.md).

The files are written at **boot**, at **every login**, and whenever the mode is changed from
the media_control widget — so a fresh deploy or a wiped media directory heals itself without
anyone noticing. The engine compares each file **whole** with what it would write now, and
rewrites it on any difference: a changed setting, a new release or a hand edit. A login
normally finds them equal and writes nothing.

!!! note "`# config-hash:`"
    Each file carries a hash of its own text and of the release's template version. The engine
    does not use it to decide whether to write; it is how the media_control panel and the
    update tell whether **root's copy** is the current one. A new release can change it with
    no change in your settings: the copy is then shown as outdated until it is refreshed.

### Apache

Requirements: `mod_rewrite`. The media `<Directory>` is **`AllowOverride None`** and
**Includes root's copy** of the generated `.htaccess` —
`/etc/apache2/dedalo/<instance>/media_protection.conf` (Debian, Ubuntu) or
`/etc/httpd/dedalo/<instance>/media_protection.conf` (EL) — made by
`deploy/dedalo-media-rules.sh --apache`, which refuses any file that is not this release's
render. The instance user writes the media directory, so an `.htaccess` Apache read
directly was a configuration that user could change at will (`SetHandler server-status`,
CGI). A mode change therefore applies after **root's copy refresh** and an Apache reload.

The generated gate, in order: deny the marker store → rule A (cookie value exists as an `auth/`
marker) → rule B (public quality folder **and** a `pub/` marker for the record the file name
identifies) → your addon lines → default deny as 404. The rewrite substitution is always `-`
and the query string is never touched, which is why `Range` requests and `?start=` clipping
survive.

### nginx

nginx includes **root's copy** of the generated rules, and reads it at **reload**, not per request.
The Docker stack does both for you: its nginx container takes a mode change within seconds ([Docker](../../install/docker.md#3-the-engine-writes-the-media-rules-nginx-reads-them)).

!!! warning "A mode change needs root's copy refreshed, then a reload"
    `nginx -t && nginx -s reload` alone succeeds and applies **nothing**: nginx reads root's old
    copy again. After a change from `off` to `publication` or `private`, every file stays public
    until the copy is rendered again. Run `dedalo-media-rules.sh` with `--require-source` and
    `--reload`, as root, which also tests the configuration and reloads nginx: the command is in
    [Changing the media access mode](../../install/production.md#changing-the-media-access-mode).
    The widget's success message says so.

    What does **not** need a refresh or a reload: a **new session's cookie value**. The cookie *name* is fixed
    and the rules never mention a *value* — only the marker file whose name is the value. That
    is the entire reason the name is fixed.

An `include` of a file that does not exist makes nginx refuse to start. That is fail-closed and
intended. The tempting "fix" — commenting the include out — leaves your media world-open;
generate the rules instead (boot the engine once).

Operational notes, also written into the generated file:

* Do **not** enable `open_file_cache` on the media locations (or keep `open_file_cache_valid`
  ≤ 2s): it caches `stat()` results and delays an unpublish taking effect.
* On NFS or a shared-storage web farm the marker `stat()` honors the attribute cache, so an
  unpublish can lag a few seconds across hosts.
* Behind a CDN or caching proxy, **purge the record's media paths on unpublish** (especially
  the `.vtt` subtitles): the origin denies immediately, downstream caches do not.

!!! note "Verification status"
    The Apache rules have been exercised end-to-end against a live server, including the
    `Range`/`206` check. The nginx rules are currently **pattern-verified only** (the tripwire
    compiles them and pins the known traps) — run the verification matrix against a real nginx
    before your first nginx deployment.

## Always-on hardening

Three things are emitted in **every** mode, including `off`, because none of them is part of
the access gate:

* **Script execution under the media root is denied.** The media root is full of user-uploaded
  files, and the web server must never interpret one as code. Extensions no media model
  accepts at all (`.html`, `.swf`, `.hta`…) are refused outright.
* **SVG is served inert.** SVG is the one image format that is also a *document*: it can carry
  `<script>`, inline event handlers and `<foreignObject>`. Since the media origin is the
  application origin, an uploaded `.svg` served inline is stored XSS against a curator's
  session. So every uploader-supplied `.svg`/`.xml` is handed over as a **download**
  (`Content-Disposition: attachment`) inside an opaque origin
  (`Content-Security-Policy: default-src 'none'; sandbox`), while the *server-generated*
  image envelope — the file the edit view embeds through `<object>` — stays inline under a
  CSP that blocks script but preserves the same-origin access that view needs.
  `X-Content-Type-Options: nosniff` is emitted for the whole tree.
* **The marker store is denied.** The names under `auth/` are working media credentials and the
  ones under `pub/` enumerate every published record.

!!! note "Uploaded SVG is never refused or rewritten"
    Refusing a curator's vector file would be data loss — a heritage archive legitimately
    holds files it did not author — and sanitising SVG is lossy and unverifiable. The serving
    rule above is what makes such a file harmless; active content in an upload is *noticed* in
    the server log so it can be found, never rejected.

!!! warning "Apache needs `mod_headers`"
    Without it the CSP cannot be emitted, so the rules **deny** every SVG and XML file
    rather than serve it unprotected — uploaded vector files and the drawing overlay of
    images alike: images show without their drawing until `mod_headers` is enabled.
    Headers may not fail open.

!!! danger "`off` disables the gate — it never deletes the rule file"
    Turning protection off writes a **hardening-only** rule file. It must never unlink it: a
    media directory with no rule file is one where an uploaded script becomes executable, and
    where yesterday's credential file names were harvestable. "Protection is off today" must
    not mean "the cookie that works tomorrow was readable yesterday".

## The auth cookie

* **Fixed name**, `dedalo_media_auth`; **one value per session**, 128 hex characters.
* Each login mints its own value and lays its own marker, so two sessions of the same user
  hold two credentials and neither displaces the other. The fixed *name* is what keeps the
  generated rules static: they never mention a value, so no rotation needs an nginx reload.
* Attributes: `HttpOnly; SameSite=Lax; Path=/`, `Max-Age` = the session idle window
  (`SESSION_TTL_SECONDS`), plus `Secure` when the session cookie is configured secure.
  `HttpOnly` still lets the browser attach it to `<img>` and `<video>` subresource loads —
  that is the whole mechanism.
* **The cookie lives exactly as long as the session.** It is re-issued on any authenticated
  request whose value is missing or stale, so it can neither expire under a live session nor
  outlive a dead one. See [login](../../core/system/login.md) for the two session clocks.
* **Logout revokes it.** The value is one per SESSION, so logging out unlinks that session's
  marker and no other; a password reset unlinks every marker belonging to that user.
* The old day-global store, `<private>/media_auth.json`, is retired: boot renames it
  `.migrated` once. There is no shared value left to persist.

!!! danger "What the old design cost"
    Until 2026-08-24 the value was one per **install per day** — every logged-in editor held
    the identical cookie — so logout could not unlink the marker without locking everyone out,
    and a stolen cookie stayed valid for up to **48 hours** across a logout *and* a password
    reset. Holders of an old cookie lose access at the first boot after the upgrade and are
    re-issued on their next request; no re-login is needed.

!!! warning "Replacing or restoring the session store revokes media access at the next sweep"
    The markers live in the media tree; each one records which instance and which session
    store laid it. If the session store (`<private>/dedalo_ts_sessions.sqlite`) is deleted (for
    example to log everyone out) or restored from an older backup, the sessions it no longer
    holds are refused by Dédalo at once, and their markers are removed by the next hourly sweep.
    To remove them at once, open the **media_control** widget and re-apply the mode. Markers of
    other instances that share the media tree are never touched.

    Markers laid before this rule existed (7.0.0 release candidates) record no owner: they
    stay valid until they are older than `SESSION_ABSOLUTE_TTL_SECONDS` plus one minute
    (12 hours by default; never, when that setting is `0`). To remove those as well, delete the
    files in `<media>/.publication/auth/` and then re-apply the mode: the markers of the
    sessions that are still live are laid again.

!!! warning "Delete `dedalo_ts_sessions.sqlite.instance` when you clone an installation"
    The file `<private>/dedalo_ts_sessions.sqlite.instance` is this installation's identity on
    a shared media tree. It records the path it was created at, so a copy in another directory
    gets a new identity on its own. A copy at the SAME path on another machine (a copied
    container volume) cannot be told apart: delete the file in the copy before its first start,
    or the two instances remove each other's markers and their users lose media access until
    the next hourly sweep lays them again. Keep the file when you restore THIS installation.

A leaked value now grants media read access until that session ends. The cookie NAME is still
fixed and the value is still 128 hex characters, so none of this needs an nginx reload.

## The media_control widget

Area Maintenance carries the **Media access control** widget:

* it reports the effective mode **and where it came from** (runtime override, `.env`, or the
  legacy flag), the public quality folders actually in force, the media path, the state of both
  generated rule files (`exists` / `up_to_date`, and `reload_required` for nginx), the marker
  counts, and whether the media index is live;
* the **root user** can change the mode (`Use config file value` / `Off` / `Private` /
  `Publication`). The first option names what the configuration decides: the mode set in
  `.env`, the mode the legacy flag decided, or *unconfigured — fail-closed default:
  publication* when no mode is set (the legacy `DEDALO_PROTECT_MEDIA_FILES=false` counts as
  not set). The engine applies the change in the same request: the override is stored, both rule
  files are regenerated with the new mode, and the auth markers are re-laid so users who
  already hold a cookie keep access without re-authenticating. Everyone else receives the
  cookie at their next login. The web server follows when root's copy of the rules is
  [refreshed](../../install/production.md#changing-the-media-access-mode);
* **Rebuild media index** (global admins) resyncs the publication markers from the publication
  databases. It is safe to re-run at any time and never opens a deny-everything window;
* a read-only line links to the **Publication hosts** panel, where the media rules of each
  separate publication server are compared and applied
  ([publication host agent](../../install/publication_host_operations.md#the-publication-hosts-panel)).

The mode switch is **root-only**, not merely admin-only: setting the mode to `off` opens the
entire media tree to the world.

## Enabling on an existing installation

1. Set the mode:

    ```ini
    # ../private/.env
    DEDALO_MEDIA_ACCESS_MODE=publication
    ```

2. Restart the server. It writes the rule files into `MEDIA_PATH` at boot.
3. On **both web servers**, refresh root's copy of the rules
   ([Production › Changing the media access mode](../../install/production.md#changing-the-media-access-mode)).
   The site must include that copy: a site written by hand needs the lines shown in
   [the web server site](../../install/reverse_proxy.md#a-site-written-by-hand).
4. If the instance already has published records, run **Rebuild media index** once from the
   widget so the `pub/` markers exist.
5. Ask editors to log out and back in once — the auth cookie is minted at login.

## Verify before you expose anything

Take one published record and one unpublished record and check the three answers that matter:

```shell
# published record, public quality, no cookie → served
curl -I https://mydomain.org/dedalo/media/av/404/rsc35_rsc167_2.mp4
# HTTP/1.1 200 OK

# unpublished record, same folder, no cookie → denied, and denied as 404
curl -I https://mydomain.org/dedalo/media/av/404/rsc35_rsc167_3.mp4
# HTTP/1.1 404 Not Found

# a master, no cookie → denied even though the record IS published
curl -I https://mydomain.org/dedalo/media/av/original/rsc35_rsc167_2.mp4
# HTTP/1.1 404 Not Found
```

The **full verification matrix** — subtitles, non-grammar file names, traversal and hostile
cookie values, the marker store, `Range`/`206`, uploaded-script execution, and marker removal
taking effect on the next request — is the definition of done for this subsystem and lives in
`engineering/MEDIA_PROTECTION.md`. Run it against the **generated** rule files, never against
hand-written ones.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Published media still 404s for anonymous users | `pub/` marker missing, the file is outside the public qualities, or its name does not follow the grammar | check the widget status; **Rebuild media index**; review `DEDALO_MEDIA_PUBLIC_QUALITIES` |
| Editors get 404 on everything after enabling | they logged in before protection was on, so they hold no cookie | log out, log in |
| Mode changed but nothing happened (nginx or Apache) | the web server still reads root's old copy of the rules; a reload alone changes nothing | refresh the copy: [Changing the media access mode](../../install/production.md#changing-the-media-access-mode) |
| Mode changed in `.env` but nothing happened (any server) | a runtime override from the widget wins over `.env` | check "mode source" in the widget; select "Use config file value" |
| Publishes succeed but anonymous access stays 404 | the web server serves another directory than Dédalo's media directory (`MEDIA_PATH`, or `media` beside the private directory when unset), so it never sees the markers | make both the same directory, then check the widget status |
| `.publication/` deleted, or the media tree restored from a backup | markers gone | **Rebuild media index**; the auth markers are re-laid at the next login |
| Unpublished media still reachable | a downstream CDN or proxy holds the copy | purge the record's media paths on unpublish |
| nginx refuses to start: unknown `$dedalo_auth_key` | the `http{}` map include is missing | add it — never comment the includes out. On a publication host provisioned with `provision init`, the `http{}` map is pushed by **Apply media rules** into the host-wide include and must not be placed by hand; the manual path below still applies to work hosts and hand-provisioned publication hosts. There, run **Apply media rules** in the **Publication hosts** panel; `provision check` on the host shows whether the host-wide map include exists |
| **Apply media rules** says the media map is *not managed* (`map_unmanaged`) | the publication host's nginx declaration has no `"nginx_map": "conf_d"`, so its map is placed by hand | expected on such a host (the rules are still applied); to let the panel push the map, provision the host with `provision init` |
| **Apply media rules** refuses the media map: *a newer contribution* (`map_contribution_newer`) | this instance runs a newer Dédalo than the publication host's shared map renderer; only this instance is refused (its previous map entry stays served, the other instances are not affected) | run `provision apply` of this instance on the host: it upgrades the renderer |
| **Apply media rules** refuses the media map: *undeclared folders* (`map_envelope_undeclared`) | `DEDALO_MEDIA_DIR` or the image folder of this work system is not the one the publication host's declaration names | set `media.url_dir` and `media.image_folder` in that declaration and run `provision apply` there: [media folders on nginx](../../install/publication_host_operations.md#media-folders-on-nginx) |

## Internals

The maintainer's view of the subsystem — the module map, the three enforcement surfaces kept in
lockstep, the historical bugs the tripwire pins — is in
[media_protection](../../core/system/media_protection.md). The authoritative definition, including
the curl verification matrix, is `engineering/MEDIA_PROTECTION.md`.
