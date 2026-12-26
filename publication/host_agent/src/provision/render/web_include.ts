/**
 * THE WEB INCLUDE (spec S4) — `<configBase>/<instance>/web.<server>.conf`, the one file the
 * operator's vhost references (init's stamped `IncludeOptional`, nginx: a zero-match glob include),
 * so a removed instance never breaks the web server. It maps the instance into the site: the
 * agent's media rules, the v1 API (its own FPM pool, decision A — only when the declaration has the
 * v1 block: a v2-only instance's include carries no Alias and no PHP handler) and the v2 API
 * (a proxy to its unix socket).
 *
 * THE v2 PROXY GOES TO v2's UNIX SOCKET (owner ruling 2026-12-16, RCZ-049): Apache mod_proxy's
 * `unix:<socket>|http://localhost<v2 path>/` (2.4.7+, the same mod_proxy_http that APACHE_MODULES
 * already requires), nginx `proxy_pass http://unix:<socket>:<v2 path>/;`. The socket is layout.ts
 * v2Sockets(instance).live — derived, never declared — so no loopback port exists for another local
 * process to take; v2 identifies the caller by the X-Forwarded-For entry this proxy appends (a unix
 * peer has no address: server_api/v2 src/listen.ts, security/client-ip.ts).
 *
 * THE v2 PROXY KEEPS THE MOUNT PATH. `site.api_paths.v2` reaches the v2 process unchanged
 * (`ProxyPass unix:<socket>|http://localhost<v2 path>/`; nginx `proxy_pass http://unix:<socket>:<v2 path>/;`)
 * and the v2 units start the process with `BASE_PATH=<v2 path>` (render/unit_v2.ts), both read from
 * ONE function, `v2MountPath` — so the include and the process cannot disagree. v2 builds every
 * self-link (docs pages, their assets, the spec URL, openapi `servers`) from BASE_PATH; a proxy
 * that stripped the prefix left BASE_PATH at v2's default, and the docs linked to paths the site
 * does not serve (measured 2026-11-28: /docs loaded, Swagger blank, every link a 404). nginx gets the
 * explicit URI rather than none: with a URI nginx passes the NORMALIZED path it matched the location
 * against (dot segments resolved, slashes merged), so v2 routes exactly the path nginx judged; without
 * one it would pass the client's raw request line.
 * THE MOUNT PATH WITHOUT ITS SLASH (C10 S2): Apache's `<Location <v2 path>/>` matches only below the
 * path, so `<v2 path>` itself fell through to the site and answered 404. The Apache include sends it
 * to `<v2 path>/` with `RedirectMatch 301 ^<path>$ <path>/` (mod_alias: in APACHE_MODULES, which init
 * enables/checks — test/unit/publication_host_apache_modules_census.test.ts counts it; the query is kept). nginx needs nothing: a prefix location ending in `/`
 * served by proxy_pass answers the bare path with that 301 itself, the query kept, even against a
 * site regex location (measured; test/unit/publication_host_v2_slash_redirect.test.ts pins both).
 * Effect `reload_web`, validator `web`: apply.ts renames it into place under the host web lock,
 * runs the server's configtest, restores the previous bytes on failure, and reloads only after a
 * passing configtest (with the post-reload active poll).
 *
 * ROOT-RENDERED, NOT AGENT-PUSHED: this file is the provisioner's (root renders it from the
 * declaration), so src/rules/directives.ts refuseDirectives — the allowlist for the agent-pushed
 * media include — does not apply; every interpolated value is grammar-checked again here.
 *
 * APACHE. The v1 handler sits INSIDE `<If "-f %{REQUEST_FILENAME}">`: EL's conf.d/php.conf sends
 * `.php` to its www pool server-wide from a `<FilesMatch \.(php|phar)$>` (captured: EL 9, EL 10,
 * Remi — none uses an `<If>`), and `<FilesMatch>` merges AFTER `<Directory>`, so a SetHandler set
 * directly in our `<Directory>` would lose to it. `<If>` sections merge LAST: ours wins in the v1
 * tree (the EL drill's claim under EL 9's and EL 10's php.conf).
 * THE PATTERN `\.ph(?:ar|p|tml)$` is the union of every distribution handler the v1 tree can meet
 * (captured): Debian 12/13 and Ubuntu 24.04 `.+\.ph(?:ar|p|tml)$`, Ubuntu 26.04 `\.ph(?:ar|p|tml)$`,
 * EL's php.conf `\.(php|phar)$` (unanchored). The last two also claim a file NAMED `.php`/`.phar`
 * (no stem), which a `.+`-anchored pattern would leave to the site's www pool — so the pattern has no
 * `.+`: every name another handler claims is ours in the v1 tree, and no PHP-ish file there reaches
 * the website's pool (decision A). mod_php's engine is switched off in the tree (Debian mod_php, Remi's
 * php<NN>-php under EL prefork): guarded by `<IfModule>`, so the same bytes serve a host without mod_php — a renderer is
 * a pure function of the declaration and never depends on a discovered module list. The same text
 * serves Debian and EL; the families differ only in the socket path (layout.ts fpmLayout).
 *
 * THE v1 RELEASE'S OWN RULES ARE HERE, NOT IN ITS `.htaccess`. The v1 tree ships two per-directory
 * files (publication/server_api/v1): `json/.htaccess`, the router that turns the documented
 * `<v1>/json/<call>` into `json/index.php?dedalo_get=<call>`, and `config_api/.htaccess`, which
 * refuses the configuration directory to every visitor. The include keeps `AllowOverride None` (a
 * release, pushed by the agent, never reconfigures the web server), so neither file is read: the
 * documented call answered 404 (measured, C6 campaign 2026-11-30, Ubuntu 24.04 and RHEL 10.2) while
 * `json/index.php?dedalo_get=…` answered 200. Both rules are rendered from V1_JSON_ROUTE and
 * V1_DENIED_DIRS, for Apache AND nginx (which never reads an `.htaccess` at all), and
 * test/unit/publication_host_v1_routing_census.test.ts holds the two to the release's files: a new
 * `.htaccess` in the v1 tree, or a changed rule, is red until it is translated here.
 *
 * nginx. The v1 location is `^~` (no regex location of the site's can take it) with a nested
 * handler location for the same pattern; nginx has no optional include, so the
 * media rules are included through a one-character class glob that matches zero files until the
 * agent writes them.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import { join } from 'node:path';
import type { AgentLayout, WebServer } from '../layout';
import { ABSOLUTE_PATH_PATTERN, API_PATH_PATTERN } from '../layout';
import type { Artifact, Renderer, RenderFacts } from './types';
import { artifact } from './types';

/** src/rules/apply.ts RULES_FILE_PREFIX (that module reads the agent config; tests hold the two equal). */
export const MEDIA_RULES_FILE_PREFIX = 'dedalo_media_publication';

/**
 * The Host this include sets on its media proxy to the work instance's backend (layout.ts
 * BACKEND_HTTPD_CANDIDATES): it selects the backend's publication vhost — Rule B from the agent's
 * include, no proxy secret. RFC 2606 `.invalid`: never a real site's name. The work installer
 * spells it PUBLICATION_MEDIA_HOST (src/core/install/host/web/apache_backend.ts; a gate of the
 * engine's suite holds the two equal).
 */
export const MEDIA_BACKEND_HOST = 'publication-media.dedalo.invalid';

/** The include's path for this instance and server. */
export function webIncludePath(layout: AgentLayout, server: WebServer = layout.web.server): string {
  return join(layout.instanceDir, `web.${server}.conf`);
}

/** nginx accepts a glob matching zero files where it refuses a missing file: the last character as a class. */
export function zeroMatchGlob(path: string): string {
  return `${path.slice(0, -1)}[${path.slice(-1)}]`;
}

/** The v1 handler's file pattern — matches every name Debian's, Ubuntu's and EL's PHP handlers claim (a stemless `.php` included). */
export const PHP_HANDLER_PATTERN = '\\.ph(?:ar|p|tml)$';

/**
 * The v1 release's `json/.htaccess` router, as data. Its pattern `^/?(\w+)+/?$` is respelled
 * without the nested quantifier (`(\w+)+` captures the same one word and backtracks
 * exponentially on a long word that fails to match): the same names, the same `$1`. A
 * per-directory pattern never sees the leading `/`.
 */
export const V1_JSON_ROUTE = Object.freeze({
  /** The release directory the router serves. */
  dir: 'json',
  /** The release's own pattern, verbatim (the census reads the `.htaccess` and compares). */
  releasePattern: '^/?(\\w+)+/?$',
  /** The same language, per directory, without the nested quantifier. */
  pattern: '^(\\w+)/?$',
  /** The entry and its query; QSA keeps the visitor's own query (the access code, `lang`…). */
  target: 'index.php?dedalo_get=$1',
});

/** The v1 release directories its `.htaccess` refuses to every visitor (`Require all denied`). */
export const V1_DENIED_DIRS: readonly string[] = Object.freeze(['config_api']);

/** A path as a literal inside a PCRE (nginx location / rewrite). */
function regexLiteral(path: string): string {
  return path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function checked(field: string, pattern: RegExp, value: string): string {
  if (!pattern.test(value) || value.split('/').includes('..')) {
    throw new Error(`render(web_include): ${field} '${value}' does not match ${pattern.source}. Nothing was rendered.`);
  }
  return value;
}

/**
 * The v2 API's public mount path, `site.api_paths.v2`, grammar-checked: the include's proxy location
 * and target AND the v2 units' `BASE_PATH=` (render/unit_v2.ts) — the one source both read.
 * null without a site: no include is rendered, and v2's BASE_PATH is then the operator's (v2.env).
 */
export function v2MountPath(layout: AgentLayout): string | null {
  if (layout.site === null) return null;
  return checked('site.api_paths.v2', API_PATH_PATTERN, layout.site.v2ApiPath);
}

function values(layout: AgentLayout) {
  const site = layout.site;
  if (site === null) throw new Error('render(web_include): the declaration has no site. Nothing was rendered.');
  // A clean absolute path: no space, quote, '|' or ':' can split Apache's `unix:…|http://…` or nginx's `unix:…:`.
  const v2Socket = checked('the v2 socket', ABSOLUTE_PATH_PATTERN, layout.v2.sockets.live);
  if ((site.v1 === null) !== (layout.v1 === null)) {
    throw new Error('render(web_include): the site and the instance disagree about v1. Nothing was rendered.');
  }
  // null on a v2-only instance: the include then carries the v2 proxy only — no Alias, no handler.
  const v1 =
    site.v1 === null || layout.v1 === null
      ? null
      : {
          root: checked('the v1 root', ABSOLUTE_PATH_PATTERN, layout.v1.dirs.root),
          current: checked('the v1 current link', ABSOLUTE_PATH_PATTERN, layout.v1.dirs.current),
          path: checked('site.api_paths.v1', API_PATH_PATTERN, site.v1.apiPath),
          listen: checked('site.fpm.listen', ABSOLUTE_PATH_PATTERN, site.v1.fpm.listen),
        };
  const backend = layout.media.backend;
  return {
    rules: checked('the rules directory', ABSOLUTE_PATH_PATTERN, layout.state.rules),
    backend:
      backend === null
        ? null
        : {
            unit: backend.unit,
            port: backend.port,
            path: checked('media.backend.path', API_PATH_PATTERN, backend.path),
          },
    v1,
    v2Path: v2MountPath(layout) as string,
    v2Socket,
  };
}

function apacheV1(v1: { root: string; current: string; path: string; listen: string }): string[] {
  return [
    '# Publication API v1, in its OWN PHP-FPM pool (never the site\'s).',
    `Alias ${v1.path} ${v1.current}`,
    `<Directory ${v1.root}>`,
    '    Options SymLinksIfOwnerMatch',
    '    AllowOverride None',
    '    Require all granted',
    '    # mod_php (Debian, EL prefork) never runs a v1 file as the web user.',
    '    <IfModule php_module>',
    '        php_admin_flag engine off',
    '    </IfModule>',
    '    <IfModule php7_module>',
    '        php_admin_flag engine off',
    '    </IfModule>',
    "    # Inside <If>: <If> merges after the server-wide FilesMatch section of EL's php.conf, so ours wins here.",
    `    <FilesMatch "${PHP_HANDLER_PATTERN}">`,
    '        <If "-f %{REQUEST_FILENAME}">',
    `            SetHandler "proxy:unix:${v1.listen}|fcgi://localhost"`,
    '        </If>',
    '    </FilesMatch>',
    '</Directory>',
    "# The release's json/.htaccess, here (AllowOverride None: no .htaccess is read): <v1>/json/<call> → json/index.php?dedalo_get=<call>.",
    `<Directory ${v1.current}/${V1_JSON_ROUTE.dir}>`,
    '    RewriteEngine On',
    `    RewriteBase ${v1.path}/${V1_JSON_ROUTE.dir}/`,
    '    RewriteCond %{REQUEST_FILENAME} !-d',
    '    RewriteCond %{REQUEST_FILENAME} !-f',
    `    RewriteRule ${V1_JSON_ROUTE.pattern} ${V1_JSON_ROUTE.target} [QSA,L]`,
    '</Directory>',
    ...V1_DENIED_DIRS.flatMap(dir => [
      `# The release's ${dir}/.htaccess, here: the configuration is never served.`,
      `<Directory ${v1.current}/${dir}>`,
      '    Require all denied',
      '</Directory>',
    ]),
    '',
  ];
}

function nginxV1(v1: { current: string; path: string; listen: string }): string[] {
  return [
    "# Publication API v1, in its OWN PHP-FPM pool (never the site's). ^~: no regex location of the site takes it.",
    `location ^~ ${v1.path}/ {`,
    `    alias ${v1.current}/;`,
    '    disable_symlinks if_not_owner;',
    "    # The release's json/.htaccess (nginx reads none): <v1>/json/<call> → json/index.php?dedalo_get=<call>, the query kept.",
    `    rewrite ^${regexLiteral(v1.path)}/${V1_JSON_ROUTE.dir}/${V1_JSON_ROUTE.pattern.slice(1)} ${v1.path}/${V1_JSON_ROUTE.dir}/${V1_JSON_ROUTE.target} last;`,
    ...V1_DENIED_DIRS.flatMap(dir => [
      `    # The release's ${dir}/.htaccess: the configuration is never served.`,
      `    location ^~ ${v1.path}/${dir}/ {`,
      '        deny all;',
      '    }',
    ]),
    `    location ~ ${PHP_HANDLER_PATTERN} {`,
    '        include fastcgi_params;',
    '        fastcgi_param SCRIPT_FILENAME $request_filename;',
    `        fastcgi_pass unix:${v1.listen};`,
    '    }',
    '}',
    '',
  ];
}

const HEADER = (layout: AgentLayout, comment: string): string[] => [
  `${comment} GENERATED by publication/host_agent/src/provision/render/web_include.ts — do NOT edit.`,
  `${comment} Derived from ${layout.declarationPath}; referenced once from the site's vhost (provision init).`,
];

/**
 * The media lines. The web server serves the agent's include itself — or, with a media backend,
 * proxies the media URL to the work instance's own backend, which alone can read the shared tree
 * (the work installer's owner ruling E4: the host Apache's account is in no instance group) and
 * serves the agent's include in its publication vhost, selected by the Host set here (a client
 * cannot choose it: the header is replaced, never passed). Nothing else of this site goes there.
 */
function apacheMedia(v: ReturnType<typeof values>): string[] {
  if (v.backend === null) {
    return [
      "# The agent's media rules: before any other /dedalo alias. Absent until the first push.",
      `IncludeOptional ${v.rules}/${MEDIA_RULES_FILE_PREFIX}.apache.conf`,
    ];
  }
  const target = `http://127.0.0.1:${v.backend.port}${v.backend.path}/`;
  return [
    `# The shared media: served by the work instance's own backend (${v.backend.unit}), which alone`,
    "# can read them; its publication vhost answers this Host only and serves the agent's media rules.",
    `<Location ${v.backend.path}/>`,
    '    ProxyPreserveHost On',
    `    RequestHeader set Host "${MEDIA_BACKEND_HOST}"`,
    `    ProxyPass        ${target}`,
    `    ProxyPassReverse ${target}`,
    '</Location>',
  ];
}

export function apacheWebInclude(layout: AgentLayout): string {
  const v = values(layout);
  return [
    ...HEADER(layout, '#'),
    '',
    ...apacheMedia(v),
    '',
    ...(v.v1 === null ? [] : apacheV1(v.v1)),
    `# Publication API v2, on its unix socket ${v.v2Socket}. The path passes unchanged: v2 runs with BASE_PATH=${v.v2Path}.`,
    `# ${v.v2Path} without its slash is sent to ${v.v2Path}/ (the Location below matches only below it; the query is kept).`,
    `RedirectMatch 301 ^${regexLiteral(v.v2Path)}$ ${v.v2Path}/`,
    `<Location ${v.v2Path}/>`,
    `    ProxyPass        unix:${v.v2Socket}|http://localhost${v.v2Path}/`,
    `    ProxyPassReverse http://localhost${v.v2Path}/`,
    '    Header always set X-Content-Type-Options "nosniff"',
    '    Header always set X-Frame-Options "DENY"',
    '    Header always set Referrer-Policy "no-referrer"',
    '</Location>',
    '',
  ].join('\n');
}

export function nginxWebInclude(layout: AgentLayout): string {
  const v = values(layout);
  return [
    ...HEADER(layout, '#'),
    '',
    "# The agent's media rules (a zero-match glob until the first push: nginx has no optional include).",
    `include ${zeroMatchGlob(`${v.rules}/${MEDIA_RULES_FILE_PREFIX}.nginx.conf`)};`,
    '',
    ...(v.v1 === null ? [] : nginxV1(v.v1)),
    `# Publication API v2, on its unix socket ${v.v2Socket}. The path passes unchanged: v2 runs with BASE_PATH=${v.v2Path}.`,
    `# ${v.v2Path} without its slash: nginx itself answers 301 ${v.v2Path}/ (a proxied prefix location ending in /).`,
    "# ^~: no regex location of the site (a `~* \\.(css|js)$` static block) takes the docs pages' assets.",
    // RDA-539: a location with ONE add_header inherits none of the server's (Strict-Transport-Security, a CSP). v2
    // sends its own nosniff / X-Frame-Options / Referrer-Policy on every answer (server_api/v2 src/app.ts).
    '# No add_header here: with one, nginx would drop every header the server block sets (HSTS included).',
    `location ^~ ${v.v2Path}/ {`,
    `    proxy_pass http://unix:${v.v2Socket}:${v.v2Path}/;`,
    '    proxy_set_header Host $host;',
    '    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    '    proxy_set_header X-Forwarded-Proto $scheme;',
    '}',
    '',
  ].join('\n');
}

export const webIncludeRenderer: Renderer = {
  kind: 'web_include',
  appliesTo: layout => layout.site !== null,
  render(layout: AgentLayout, _facts: RenderFacts): Artifact[] {
    const body = layout.web.server === 'apache' ? apacheWebInclude(layout) : nginxWebInclude(layout);
    return [
      artifact(layout, {
        kind: 'web_include',
        path: webIncludePath(layout),
        mode: 'webInclude',
        body,
        effects: ['reload_web'],
        validate: 'web',
      }),
    ];
  },
};
