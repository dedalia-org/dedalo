---
name: dedalo-media-protection
description: Web-server-enforced media file access control in the Dédalo v7 TS/Bun engine — the .publication marker store, the fixed-name PER-SESSION auth cookie and its revocation, the MEDIA-03 SVG response headers, the filename→record grammar, and the GENERATED Apache/nginx rule files. Use when editing src/core/media/protection.ts, the login media-cookie hook (core/security/auth.ts + server.ts Set-Cookie assembly), the media_control maintenance widget, src/diffusion/targets/mediastore/media_index.ts, src/core/media/svg_safety.ts, src/core/security/session_media.ts, or when debugging why media 404s for a logged-in user, why anonymous users can (or cannot) read published media, why an uploaded SVG downloads instead of rendering, or a media_protection_tripwire failure.
---

# Dédalo v7 media protection (TS)

One media tree, two audiences, same URLs, no duplication. Logged-in users read everything
(rule A); anonymous users read only **published** records in the configured public quality
folders (rule B). Authorization is one `stat()` on a zero-byte marker, performed by the
**web server** — no app process in the file-serving path.

Definition: `engineering/MEDIA_PROTECTION.md`. Engine: `src/core/media/protection.ts`.
Marker writer: `src/diffusion/targets/mediastore/media_index.ts`.
Landed 2026-07-12 (closes audit MEDIA-01 / DECISION 1(B)); before that, Rule A and the rule
generation were PHP-owned and died with the cutover.

## Hard rules

1. **Never put an application process in the media-serving path.** No proxying, no
   streaming through Bun, no X-Sendfile for gated media. Files reach 16–32 GB and installs
   hold millions of images: the request must reach the native handlers so `sendfile`, HTTP
   Range and the Apache H.264 / nginx `mp4` `?start=` clipping keep working. The gate never
   inspects the query string; the Apache rewrite substitution is always `-`.
   **Canary:** a `Range: bytes=0-99` request must answer **206**. A `200` with a full body
   means something is in the byte path.

2. **Fail closed, 404 not 403.** Every failure mode denies, and denies without disclosing
   that the file exists. Publication-side failures must never lock editors out — rule A
   markers are independent of publication state.

3. **Three enforcement surfaces stay in lockstep**: the generated Apache rules
   (`buildHtaccess`), the generated nginx rules (`buildNginxConf`), and the marker writer
   (`makeMarkerKey`/`KEY_REGEX` in `media_index.ts`). Touch one → review all three.
   `test/unit/media_protection_tripwire.test.ts` enforces it mechanically: it pulls the
   regexes back OUT of the generated text, compiles them, and asserts all three classify
   one table of real filenames identically.
   The grammar is LOAD-BEARING:
   ```
   [^/]*_([a-z0-9]+)_([0-9]+)(?:_lg-[a-zA-Z0-9-]{2,12})?\.[A-Za-z0-9]+$
   ```
   The greedy prefix pins the LAST TWO underscore tokens (a component tipo also contains
   underscores). **Files that do not parse stay login-only BY DESIGN** (`properties.image_id`
   renames, external sources) — document them, never loosen the regex to "fix" them.

4. **The auth cookie NAME is fixed** (`dedalo_media_auth`); only the 128-hex sha512 VALUE
   varies — one per SESSION (rule 7). The fixed name is what keeps the generated rules
   static, so a new value never needs an nginx **reload**. Never reintroduce varying
   cookie names. The value is validated against `^[a-f0-9]{128}$` before it can
   reach the disk — **it becomes a literal filename**, so that pattern is the traversal
   guard.

5. **Marker-store ownership is exclusive.** Under `<media>/.publication/`:
   `auth/{value}` ← `protection.ts` only; `pub/{key}` + `dbs/{db}/{table}/{key}` ←
   `media_index.ts` only. `pub/{key}` is a DERIVED union: it exists ⇔ the key exists in at
   least one `dbs/` dir, **recomputed from full directory state — never refcounted**. The
   store is never served, in any mode.

6. **The day-global auth store is RETIRED.** `<private>/media_auth.json` held the shared
   values; there is no shared value any more, so boot renames it `.migrated` once
   (`retireLegacyAuthStore`). Do not reintroduce a store: a fetchable one let anyone set
   the cookie and read the whole tree for ~48 h, which is why it lived outside every
   served root.

7. **The credential is per SESSION, and revocation is the point.** The marker set is a
   PROJECTION of the sessions table, so every way a session ends must unlink its marker.
   Since 2026-08-28 the ORDER lives in `session_store.ts`
   (`endSessionRows`: marker unlinked BEFORE the row is deleted, on every path), so a bare
   `destroySession`/`pruneExpiredSessions` is safe; `src/core/security/session_media.ts`
   (`endSession` / `endUserSessions` / `sweepExpiredSessions`) holds the NAMED doors plus
   the orphan reconcile. Never add a session-row delete that bypasses `endSessionRows`.
   The cookie's life is the session's life (WC-051): it is re-issued on any authenticated
   request whose cookie is missing or is not this session's key, with `Max-Age` = the
   session idle window. The per-session value INVERTED an older rule ("logout must never
   unlink the marker"): the value used to be install-global and daily, so unlinking it
   would have locked out every other editor — and the price was that a stolen cookie survived logout AND a password reset for up to
   ~48 h, outside the session store's reach entirely.
   **The orphan reconcile must NOT run at boot**: the update's smoke boot starts with an
   empty throwaway session store and the inherited `MEDIA_PATH`, so it would unlink every
   live editor's marker on the production tree.

8. **`original`/`modified` are never public.** `filterPublicQualities()` refuses master/work
   qualities even when explicitly configured — and refuses this install's *configured*
   original/retouched names, not just the two literals (stricter than the PHP original).

9. **Mode `off` writes the hardening-only template — it NEVER unlinks the rule files.** The
   media root is full of user-uploaded files; an `.htaccess`-less media dir is one where
   Apache executes an uploaded `.php`. The SEC-088 script block and the `.publication` deny
   are emitted in EVERY mode. The engine compares each rule file WHOLE
   and rewrites any difference; `# config-hash:` (the rendered text + `TEMPLATE_VERSION`) is
   what judges ROOT'S COPY current. **Bump `TEMPLATE_VERSION` whenever a template changes**,
   then `bun run scripts/media_rules_templates.ts` and `scripts/derivation_versions.ts --update`.

10. **Mode precedence**: `ts_state.json media_access_mode` (root-only, from the widget) →
    `.env DEDALO_MEDIA_ACCESS_MODE` → legacy `DEDALO_PROTECT_MEDIA_FILES` → the fail-closed
    default `publication` (`readMediaAccessMode` in `src/config/readers.ts`; an invalid
    value also falls back to it). `false` only on an EXPLICIT opt-out (`false`/`off`/`0`,
    legacy `=false`, or the widget). In `ts_state.json`, `null` = no override; `false` =
    explicit OFF — the two are NOT the same. The override
    lives in `ts_state.json` because `../private/.env` is append-only *and* parsed once at
    import (this process lives for weeks). When changing the mode, thread it **explicitly**
    into `writeRuleFiles(mode)` — never let the writer re-derive it from a cached layer.

## The traps that have actually shipped as bugs

- **Apache rule B uses `$1_$2`** (captures of the FOLLOWING RewriteRule), **not `%1`**
  (rule A's last RewriteCond capture). The RewriteRule must immediately follow its
  RewriteCond.
- **The nginx gate is ONE outer `location ^~ <media url>/`, hardening + rule B NESTED inside,
  rule A its own default** (RCX-096, 2026-12-11). The old plain-prefix rule A beside a sibling
  rule B lost to ANY server-level regex location (`location ~* \.(jpg|mp4)$`), so masters and
  unpublished files were served from the server root. Nested regexes under `^~` still run;
  a `^~` on a SIBLING would skip them — that was the earlier trap.
- **Only the media TYPE folders are a media URL; no `deleted/` directory is** (RCX-251/254):
  `upload/` (other users' staging), the rule files, everything else under the root 404s in
  every mode. Rule B crosses `initial_media_path` segments but never a master tier, `deleted`
  or a hidden segment, in any case (`ruleBPathPattern`, RCY-219) — and, BEFORE the public
  quality, never another quality-position name (`qualityPositionNames`), or a bucket named
  like the public tier under a private one is served anonymously.
- **The web server serves ROOT-OWNED COPIES** (nginx `/etc/nginx/dedalo/<i>/`, Apache
  `AllowOverride None` + Include `/etc/<apache2|httpd>/dedalo/<i>/media_protection.conf`, RCX-245) — a
  mode change is a root refresh. The engine writes its files in EVERY mode, atomically.
  `MEDIA_HTACCESS_ADDONS` is a CLOSED GRAMMAR (`validateHtaccessAddons`; a bad line refuses
  the whole set). The real-server drill `test/unit/media_protection_served_drill.test.ts`
  boots nginx + Apache against the generated copies.
- **nginx rule B needs NAMED captures** (`dd_s`/`dd_i`): the inner `if (-f …)` runs its own
  regex and resets the numeric captures.
- **The generated rules emit HEADERS as well as access control** (MEDIA-03, 2026-08-24):
  SVG is the one image format that is also a document. The selection rule, the two CSPs
  and the disposition live in ONE place, `src/core/media/svg_safety.ts`, shared with the
  Bun media route. The envelope sits one bucket dir BELOW its `svg/` segment — a pattern
  anchoring it directly inside `svg/` matches nothing and blanks every edit view. The
  nginx map is no longer static: it carries a config hash and must be rewritten on drift,
  or an existing install cannot reload nginx at all.
- **The default mode is fail-closed** (`publication`, 2026-08-24). Read the mode's SOURCE,
  not just its value (`resolveMediaAccessModeDetail()`): `source === 'default'` means
  nobody chose, and two things must DEGRADE there rather than fail — the engine's media
  fallback route (or a web-server-less install 404s every image for its own editors) and
  `issueSessionMediaKey` on an unset `MEDIA_PATH` (or nobody can log in to fix it).
- **`server.ts` response headers must be a `Headers` object**, not a `Record<string,string>`:
  an object key holds ONE `Set-Cookie`, so the media cookie would silently clobber the
  session cookie (login "breaks", and the tempting fix is to switch protection off — i.e.
  world-open media). Never comma-fold Set-Cookie (RFC 6265 §3).
- **`MEDIA_HTACCESS_ADDONS` is JSON-only.** A comma-list reader shreds
  `RewriteRule ^ - [R=404,L]` into two broken directives.
- **A mode change needs root's copy refresh** (both servers serve root-owned copies) and, on
  nginx, a reload. A new per-session cookie value needs neither.

## Operational gotchas

`open_file_cache` off (or `_valid ≤ 2s`) — it caches `stat()` and delays unpublish. NFS
attribute cache lags unpublish across web farms. CDNs must purge on unpublish (especially
`.vtt`). Users logged in *before* protection is enabled get their cookie on their next authenticated
request (WC-051 re-issue, the session is re-keyed) — no re-login.
Existing publications need one `rebuild_media_index` run. The #1 misconfiguration is a
web server that serves another directory than `config.media.rootPath` (an unset `MEDIA_PATH`
derives to `<private dir>/media`): publishes succeed, anonymous access stays 404.

## Verifying a change (the definition of done)

Unit tests prove the patterns; only a real web server proves the ENGINES — and this method
is what caught the `$1_$2` and `^~` bugs. Boot a throwaway Apache/nginx against the
**actually generated** rule files over a scratch media tree, then run the curl matrix in
`engineering/MEDIA_PROTECTION.md` §9 (anonymous vs cookie × published/unpublished ×
public-quality/master, subtitle lang suffix, non-grammar name, marker-store paths, hostile
cookies, uploaded `.php`, `Range → 206`, and an unpublish flipping 200→404 on the next
request).

Then: `bun test test/unit/media_protection*.test.ts` and `bun run scripts/verify.ts`.
