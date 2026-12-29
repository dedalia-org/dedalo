/**
 * THE NGINX SITE FILE OF ONE INSTANCE (terminal installer phase 4, 2026-10-12)
 * — `/etc/nginx/conf.d/dedalo-<i>.conf`, rendered from deploy/nginx.conf's
 * routes with every name made the instance's own (`upstream dedalo_<i>`,
 * `zone=dedalo_<i>_api_ip`, `dedalo-<i>.*.log`), so two instances on one host
 * never share a name.
 *
 *  - NO `root`: the media rules carry `alias <MEDIA_PATH>/;` (protection.ts
 *    buildNginxConf) and the client location its own alias, so MEDIA_PATH is any
 *    path and nothing beside it is ever inside a served directory.
 *  - BOTH media includes, always — of ROOT-OWNED, VALIDATED COPIES under
 *    /etc/nginx/dedalo/<i>/ (deploy/dedalo-media-rules.sh), NEVER the engine's
 *    generated files in MEDIA_PATH: nginx's master parses every include as
 *    root, and MEDIA_PATH is the instance user's — an include of it would let
 *    the web-facing engine write root-parsed configuration (an access_log to
 *    any file, another site's server block). The server-scope copy here; the
 *    http-scope map through the ONE host-wide include file
 *    (`dedalo-00-media-map.conf`, mapInclude below — critique B6/F1: the map's
 *    variables are global, so exactly one instance's map copy is included; an
 *    instance whose map differs is refused). The renderer does not decide
 *    which files: the caller names them (SiteInput.mediaRules) — production
 *    passes productionMediaRules(instance); the docker stack, inside its own
 *    nginx container, the engine's files in the read-only media volume
 *    (stack/files.ts — campaign 3 C3-2).
 *  - The client is served from the engine's PUBLISHED copy
 *    (DEDALO_CLIENT_PUBLISH_DIR — the version of the code that runs), or from the
 *    code's own client/ when the operator chose client_source `code`.
 *  - `http2 on;` (nginx >= 1.25.1 — the System check refuses an older one),
 *    `server_tokens off` (L76), the security headers in every location that
 *    sets its own (L5/L55).
 *
 * PURE.
 */

import {
	API_PATH_PATTERN,
	NGINX_UPLOAD_LOCATION,
	nginxUploadLocationLines,
	nginxUploadSplitLines,
	type ProxyBodyLimits,
	proxyBodyLimits,
} from './body_limits.ts';
import {
	ENGINE_PREFIXES,
	enginePagePattern,
	httpsOrigin,
	type MediaRules,
	PROXY_SITE_HEADERS,
	type SiteInput,
	siteHeader,
	siteNames,
} from './site.ts';

/** The security header lines at `indent`. */
function headerLines(indent: string): string[] {
	return PROXY_SITE_HEADERS.map(
		([name, value]) => `${indent}add_header ${name} "${value}" always;`,
	);
}

/**
 * A proxied location to this instance's upstream. EVERY one writes the client's address
 * over whatever the client sent (RDA-067): the engine believes the header on its socket
 * whatever the route, and nginx forwards a client's own header unchanged — the artifact
 * route's DOWNLOAD audit row recorded an address the client chose.
 */
function proxied(name: string, path: string, extra: readonly string[] = []): string[] {
	return [
		`\tlocation ${path} {`,
		`\t\tproxy_pass http://dedalo_${name};`,
		'\t\tproxy_http_version 1.1;',
		'\t\tproxy_set_header Host $host;',
		'\t\tproxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
		'\t\tproxy_set_header X-Forwarded-Proto $scheme;',
		...extra.map((line) => `\t\t${line}`),
		'\t}',
	];
}

/**
 * THE SYMLINK POLICY (RCX-085), server scope so every location inherits it — the
 * included media gate's, the client alias, the challenge root. The web user is in
 * EVERY instance's group, and the media and client-publish trees are the instance
 * user's: without it, a link ded_A plants in its own media
 * (`x.jpg -> /srv/dedalo/B/…/original/…` or B's TLS key, 0640 root:<web user>) is
 * followed and served under A's gate. `if_not_owner` (not `on`): a link is followed
 * only when it and its target have ONE owner, so the engine's own client release
 * link (`<publish>/dedalo -> releases/<id>/dedalo`, client_publish.ts) still
 * resolves, and no `from=` either — the alias root of the client location IS that
 * link, which `from=$document_root` would exempt from the check. Gate:
 * test/unit/web_symlink_plant_drill.test.ts (a real nginx serving the rendered site).
 */
export const NGINX_SYMLINK_POLICY = 'disable_symlinks if_not_owner;';

/** The plain-HTTP server: the challenge root (Let's Encrypt) and the redirect. */
function httpServer(input: SiteInput): string[] {
	const { answers, paths } = input;
	const acme = input.acme
		? [
				'\tlocation ^~ /.well-known/acme-challenge/ {',
				`\t\troot ${paths.acmeDir};`,
				'\t\tdefault_type text/plain;',
				'\t}',
			]
		: [];
	return [
		'server {',
		`\tlisten ${answers.http_port};`,
		`\tlisten [::]:${answers.http_port};`,
		`\tserver_name ${siteNames(answers).join(' ')};`,
		'\tserver_tokens off;',
		`\t${NGINX_SYMLINK_POLICY}`,
		...acme,
		`\tlocation / { return 301 https://$host${httpsOrigin(answers)}$request_uri; }`,
		'}',
		'',
	];
}

/**
 * THE RATE CEILINGS (SEC-21, RCY-427): every request to the API door is counted
 * against a per-address zone, whatever its headers. The API location carries the
 * API zone, the upload location (an API multipart request, moved there at server
 * scope) the larger upload zone — both keyed by the client address, never by a
 * header the client chooses (a `Content-Range` key let any API request out of the
 * API zone and into the 5x upload allowance). Map tiles have a zone of their own
 * (tileLocation): one map view asks for up to a few hundred of them.
 *
 * A ZONE NAME KEEPS ITS KEY AND SIZE FOR GOOD. nginx cannot change the key of a shared zone
 * at a reload: it logs [emerg] and goes on with the whole previous configuration, while
 * `nginx -t` and the reload command succeed (measured on beta.10 → RC1: beta.10 keyed
 * `_api` and `_upload` by a map variable). Another key is another NAME — hence `_ip`. The
 * record of every shipped name: engineering/nginx_shared_zones.json (gate:
 * nginx_site_policy_tripwire). The rate may change.
 */
export const NGINX_RATE_ZONES = ['api_ip', 'upload_ip', 'tiles'] as const;

/** Zones an earlier release's site defined (beta.5–beta.10): never rendered again. */
export const RETIRED_NGINX_ZONES = ['api', 'upload'] as const;

export function nginxRateZoneLines(name: string): string[] {
	return [
		`limit_req_zone $binary_remote_addr zone=dedalo_${name}_api_ip:10m rate=20r/s;`,
		`limit_req_zone $binary_remote_addr zone=dedalo_${name}_upload_ip:10m rate=100r/s;`,
		`limit_req_zone $binary_remote_addr zone=dedalo_${name}_tiles:10m rate=100r/s;`,
	];
}

/**
 * The API door's proxy settings: long timeouts, streaming BOTH ways.
 * `proxy_request_buffering off` (RCY-197): nginx's default reads the whole body
 * into client_body_temp before it opens the upstream connection, so the engine's
 * header-time refusals (an anonymous multipart 404, the 64 KiB anonymous JSON
 * cap) ran only after nginx had stored up to the upload ceiling per request.
 * Streamed, the engine refuses on headers and nginx forwards what it reads.
 */
function apiProxyLines(zone: string): string[] {
	return [
		zone,
		'proxy_read_timeout 300s;',
		'proxy_send_timeout 300s;',
		'proxy_buffering off;',
		'proxy_request_buffering off;',
	];
}

/** The API door (its body limit is the server's: body_limits.ts nginxUploadSplitLines). */
function apiLocation(name: string): string[] {
	return proxied(
		name,
		`~ ${API_PATH_PATTERN}`,
		apiProxyLines(`limit_req zone=dedalo_${name}_api_ip burst=40 nodelay;`),
	);
}

/** The map tile proxy's one path (core/edge/routes.ts `map_tile`; the site policy gate holds the two equal). */
const MAP_TILE_LOCATION = '/dedalo/core/api/v1/map_tile';

/**
 * The map tiles: the API door's settings under their own ceiling (owner 2026-12-26). In the
 * API zone (20r/s, burst 40) one map view on a large screen was refused with 503 and took
 * the page's own calls with it. An EXACT location: it wins over the API regex and takes no
 * other path. burst=400 is also the burst the engine grants one person's provider calls
 * (geo/tile_proxy/principal_budget.ts), so neither hop refuses a view the other admits.
 */
function tileLocation(name: string): string[] {
	return proxied(
		name,
		`= ${MAP_TILE_LOCATION}`,
		apiProxyLines(`limit_req zone=dedalo_${name}_tiles burst=400 nodelay;`),
	);
}

/**
 * The upload door: an API multipart request, moved here at server scope
 * (nginxUploadSplitLines), proxied back under its original path with the
 * upload limit. `internal`: unreachable from outside.
 */
function uploadLocation(name: string, limits: ProxyBodyLimits): string[] {
	return proxied(name, `^~ ${NGINX_UPLOAD_LOCATION}`, [
		...nginxUploadLocationLines(limits),
		// ONE zone, the upload one: the client sends 50 chunks at once, and the API's burst of 40
		// (added here by SEC7-208, removed by owner decision 2026-12-22) refused parts of large
		// uploads with 503. Only a POST multipart request is moved here (nginxUploadSplitLines).
		...apiProxyLines(`limit_req zone=dedalo_${name}_upload_ip burst=100 nodelay;`),
	]);
}

/** tool_export's built files: streamed, never buffered (the one engine prefix with its own directives). */
export const ARTIFACT_PREFIX = '/dedalo/export/artifact/';

/** The engine's own routes and the entry redirects. */
function engineLocations(name: string, limits: ProxyBodyLimits, mediaDir: string): string[] {
	return [
		...proxied(name, '= /health'),
		...apiLocation(name),
		...tileLocation(name),
		...uploadLocation(name, limits),
		...ENGINE_PREFIXES.flatMap((prefix) => proxied(name, prefix)),
		...proxied(name, '= /dedalo/core/component_text_area/tag/'),
		// `^~` (RCZ-119): an artifact named `*.html` (the HTML export) would otherwise be
		// taken by the HTML-document regex below — nginx prefers a regex to a plain prefix —
		// and lose `proxy_buffering off` (a multi-GB export spooled to proxy temp files).
		...proxied(name, `^~ ${ARTIFACT_PREFIX}`, ['proxy_buffering off;']),
		...['/dedalo', '/dedalo/', '/dedalo/core', '/dedalo/core/'].map(
			(path) => `\tlocation = ${path} { return 302 /dedalo/core/page/; }`,
		),
		...proxied(name, `~ "${enginePagePattern(mediaDir)}"`),
	];
}

/** The client tree (layout.ts clientRoot: the engine's published copy, or the code's own). */
function clientLocation(input: SiteInput): string[] {
	return [
		'\tlocation /dedalo/ {',
		`\t\talias ${input.paths.clientRoot}/;`,
		'\t\tetag on;',
		...headerLines('\t\t'),
		'\t\tadd_header Cache-Control "no-cache";',
		'\t\tgzip on;',
		'\t\tgzip_types text/css application/javascript application/json image/svg+xml;',
		'\t\tgzip_min_length 1024;',
		'\t\tlocation ~* \\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf)$ {',
		...headerLines('\t\t\t'),
		'\t\t\tadd_header Cache-Control "public, max-age=3600";',
		'\t\t}',
		'\t}',
	];
}

/** The root-owned directory of an instance's validated media-rule copies. */
export function nginxRulesDir(instance: string): string {
	return `/etc/nginx/dedalo/${instance}`;
}

/** The root-owned copies (server scope, http-scope map) of an instance's generated rules. */
export function nginxRuleCopies(instance: string): { server: string; map: string } {
	return {
		server: `${nginxRulesDir(instance)}/media_protection.conf`,
		map: `${nginxRulesDir(instance)}/media_protection_map.conf`,
	};
}

/** A production site's media gate: the instance's root-owned rendered copies, whatever the mode. */
export function productionMediaRules(instance: string): MediaRules {
	return {
		...nginxRuleCopies(instance),
		note: [
			"The media gate: root's own render of the rules the engine generates",
			'(deploy/dedalo-media-rules.sh — never the instance-writable file itself). Always',
			'included: with the gate off it is the OFF render (hardening, no access gate), so',
			'turning the gate on is a copy refresh, never a new site (RCY-058).',
		],
	};
}

/**
 * The media: the gate's server-scope rule file the caller named, or — a docker
 * stack whose gate is off (mediaRules null) — the open location, said so.
 */
function mediaLines(input: SiteInput): string[] {
	if (input.mediaRules !== null) {
		return [
			...input.mediaRules.note.map((line) => `\t# ${line}`),
			`\tinclude ${input.mediaRules.server};`,
		];
	}
	return [
		'\t# MEDIA ACCESS CONTROL IS OFF (media_access_mode false): every media file is public.',
		`\tlocation ^~ /dedalo/${input.paths.mediaDir}/ { alias ${input.paths.media}/; open_file_cache off; }`,
	];
}

/** The https server (stage 2: the certificate exists). */
function httpsServer(input: SiteInput, cert: { fullchain: string; key: string }): string[] {
	const { answers, paths } = input;
	const name = paths.instance;
	const logs = input.logs ?? {
		access: `${input.logDir}/dedalo-${name}.access.log`,
		error: `${input.logDir}/dedalo-${name}.error.log`,
	};
	return [
		'server {',
		`\tlisten ${answers.https_port} ssl;`,
		`\tlisten [::]:${answers.https_port} ssl;`,
		'\thttp2 on;',
		`\tserver_name ${siteNames(answers).join(' ')};`,
		'\tserver_tokens off;',
		`\tssl_certificate     ${cert.fullchain};`,
		`\tssl_certificate_key ${cert.key};`,
		'\tssl_protocols       TLSv1.2 TLSv1.3;',
		`\taccess_log ${logs.access};`,
		`\terror_log  ${logs.error};`,
		`\t${NGINX_SYMLINK_POLICY}`,
		...nginxUploadSplitLines('\t', proxyBodyLimits(input.bodyCaps)),
		...headerLines('\t'),
		...mediaLines(input),
		'\topen_file_cache off;',
		...engineLocations(name, proxyBodyLimits(input.bodyCaps), input.paths.mediaDir),
		...clientLocation(input),
		'\tlocation = / { return 302 /dedalo/core/page/; }',
		'\tlocation   / { return 404; }',
		'}',
		'',
	];
}

/** The whole site file (stage 1 without a certificate: upstream, zone and the HTTP server). */
export function renderNginxSite(input: SiteInput): string {
	const name = input.paths.instance;
	return [
		...siteHeader(input),
		// Upload chunks (multipart: the upload location) get their own, larger allowance:
		// 50 concurrent chunks against the API's burst of 40 refused parts of large
		// uploads with 503. Both keyed by address (nginxRateZoneLines).
		...nginxRateZoneLines(name),
		`upstream dedalo_${name} { server unix:${input.paths.socket}; }`,
		'',
		...httpServer(input),
		...(input.cert === null ? [] : httpsServer(input, input.cert)),
	].join('\n');
}

/** The host-wide map include file (F1): ONE instance's live map, included in place. */
export const NGINX_MAP_INCLUDE = '/etc/nginx/conf.d/dedalo-00-media-map.conf';

/** The map include file's text, pointing at `instance`'s root-owned map copy. */
export function mapInclude(instance: string): string {
	return [
		"# dedalo-install media map — WRITTEN BY THE INSTALLER. The media gate's map variables",
		"# are global to nginx: ONE instance's map (its root-owned, validated copy) is included",
		'# here for every Dédalo instance on this host (the installer refuses an instance whose',
		'# map differs — keep same-host instances at the same release).',
		`include ${nginxRuleCopies(instance).map};`,
		'',
	].join('\n');
}

/**
 * Two generated maps serve the same rules: equal text once the `# config-hash:`
 * line is set aside (RCX-248). The hash is a comment the instance writes — a
 * hash compare let two different maps pass as one, and refused two identical
 * ones whose TEMPLATE_VERSION alone differed. A missing map (null) is never the same.
 */
export function sameMapRules(theirs: string | null, ours: string | null): boolean {
	if (theirs === null || ours === null) return false;
	const rules = (text: string) => text.replace(/^# config-hash: .*$/m, '');
	return rules(theirs) === rules(ours);
}

/**
 * The SVG envelope prefix a map copy serves (`<media dir>/<image folder>`), or
 * null. Host-wide: every instance's SVGs are judged by the ONE included map, so
 * the refresh holds the owner's prefix to every sibling's (RCY-194). Reads the key
 * of both generators: `"~*^` (this release) and `"~^` (up to 7.0.0-beta.10), because a
 * sibling's root copy stays as its last refresh wrote it (RDA-596).
 */
export function mapEnvelopePrefix(text: string | null): string | null {
	return (
		/"~\*?\^\/dedalo\/([A-Za-z0-9_/-]+)\/\(\?:\[\^\/\]\+\/\)\*svg\//.exec(text ?? '')?.[1] ?? null
	);
}

/** The `# config-hash:` of a generated map text, or null. */
export function mapConfigHash(text: string | null): string | null {
	return /^# config-hash: (\S+)$/m.exec(text ?? '')?.[1] ?? null;
}
