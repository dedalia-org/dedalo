/**
 * THE WEB SERVER'S REQUEST-BODY LIMITS, DERIVED FROM THE ENGINE'S OWN CAPS
 * (RCX-001 / D2 follow-up, 2026-12-05).
 *
 * The engine caps an API JSON body by caller class BEFORE it reads or parses it
 * (core/api/json_body.ts: anonymous `SERVER_MAX_JSON_BODY_ANON_BYTES`, with a
 * session `SERVER_MAX_JSON_BODY_AUTH_BYTES`), and a multipart upload — the ONLY
 * other body the engine accepts, on the same API paths — under
 * `SERVER_MAX_BODY_BYTES`. The proxy in front used to admit 300 MB on every
 * path: the hop that costs the engine nothing let through 37× the largest JSON
 * body the engine would ever take.
 *
 * THE RULE. Two limits, both computed here from the CATALOG DEFAULTS, never
 * hand-written in a renderer or a shipped file:
 *  - API_BODY_LIMIT — every request except a multipart upload to an API path:
 *    the authenticated JSON cap plus headroom (proxyLimitBytes). The headroom
 *    keeps the ENGINE the one that refuses a slightly-too-large body, with its
 *    typed `request.body_too_large` envelope, instead of the proxy's HTML 413;
 *    the proxy only stops what is far past any cap.
 *  - UPLOAD_BODY_LIMIT — a `multipart/form-data` request to an API path (one
 *    upload chunk): `SERVER_MAX_BODY_BYTES` plus the same headroom.
 *
 * An operator who raises either key in `../private/.env` raises the proxy limit
 * by hand to match — the rendered files carry the catalog's defaults.
 *
 * Gate: test/unit/proxy_body_limits_native.test.ts (every shipped and rendered
 * config states exactly these values; a real nginx refuses past the API limit
 * and admits an upload past it).
 *
 * PURE.
 */

import { SERVER_KEYS } from '../../../../config/catalog/server.ts';

export const MIB = 1024 * 1024;

/**
 * The proxy limit for an engine cap: the cap plus an eighth (at least 1 MiB),
 * rounded UP to whole MiB so it renders exactly as nginx's `<n>m`.
 */
export function proxyLimitBytes(engineCapBytes: number): number {
	const headroom = Math.max(MIB, Math.ceil(engineCapBytes / 8));
	return Math.ceil((engineCapBytes + headroom) / MIB) * MIB;
}

/** A catalog key's numeric default (a key without one is a wiring error, refused loudly). */
function catalogDefault(entry: { default?: unknown }, key: string): number {
	if (typeof entry.default !== 'number')
		throw new Error(`catalog key ${key} has no numeric default`);
	return entry.default;
}

/** The proxy limit on every request but an API multipart upload. */
export const API_BODY_LIMIT_BYTES = proxyLimitBytes(
	catalogDefault(SERVER_KEYS.SERVER_MAX_JSON_BODY_AUTH_BYTES, 'SERVER_MAX_JSON_BODY_AUTH_BYTES'),
);

/** The proxy limit on a multipart upload to an API path (one chunk). */
export const UPLOAD_BODY_LIMIT_BYTES = proxyLimitBytes(
	catalogDefault(SERVER_KEYS.SERVER_MAX_BODY_BYTES, 'SERVER_MAX_BODY_BYTES'),
);

/** nginx's size syntax for a whole-MiB limit. */
export function nginxSize(bytes: number): string {
	if (bytes % MIB !== 0) throw new Error(`nginx size ${bytes} is not whole MiB`);
	return `${bytes / MIB}m`;
}

/** The API paths the engine accepts a body on (JSON or multipart) — the proxy's split. */
export const API_PATH_PATTERN = '^/(api/v1/|dedalo/core/api/)';

/** The internal nginx location an API multipart upload is routed through (never reachable from outside). */
export const NGINX_UPLOAD_LOCATION = '/__dedalo_upload/';

/**
 * nginx, SERVER scope: route an API multipart upload to the upload location.
 * SERVER scope on purpose: nginx compares Content-Length with the location's
 * limit when it picks the location, BEFORE a location-level rewrite runs — a
 * rewrite inside the API location would 413 every chunk over the API limit
 * before it could move it.
 */
export function nginxUploadSplitLines(indent: string): string[] {
	return [
		`${indent}# Request bodies (body_limits.ts): ${nginxSize(API_BODY_LIMIT_BYTES)} everywhere = the engine's`,
		`${indent}# authenticated API JSON cap (SERVER_MAX_JSON_BODY_AUTH_BYTES) + headroom; an API`,
		`${indent}# multipart upload is moved to ${NGINX_UPLOAD_LOCATION} (SERVER_MAX_BODY_BYTES + headroom).`,
		`${indent}client_max_body_size ${nginxSize(API_BODY_LIMIT_BYTES)};`,
		`${indent}if ($http_content_type ~* "^multipart/form-data") {`,
		`${indent}\trewrite ${API_PATH_PATTERN.replace(')', ')(.*)$')} ${NGINX_UPLOAD_LOCATION}$1$2 last;`,
		`${indent}}`,
	];
}

/**
 * Apache, vhost scope, AFTER `RewriteEngine On`: the same two limits.
 *
 * NOT `LimitRequestBody`: httpd skips it for a reverse-proxied request (it is
 * not enforced when the request is proxied — measured on 2.4.66: a 9 MiB + 1
 * body passed a vhost- and a Location-scope LimitRequestBody 9437184 to the
 * backend). The 300 MB line these files carried bounded nothing on the API. So
 * the DECLARED Content-Length is refused here, 413, before any proxying; a
 * chunked body (no declared length) is bounded by the engine's own counted read
 * (core/api/json_body.ts abandons the stream past its cap).
 */
export function apacheBodyLimitLines(indent: string): string[] {
	const declared = "req('Content-Length') =~ /^[0-9]{1,15}$/";
	const apiUpload = `%{REQUEST_URI} =~ m#${API_PATH_PATTERN}# && req('Content-Type') =~ m#^multipart/form-data#i`;
	return [
		`${indent}# Request bodies (body_limits.ts): the engine's authenticated API JSON cap`,
		`${indent}# (SERVER_MAX_JSON_BODY_AUTH_BYTES) + headroom everywhere; an API multipart`,
		`${indent}# upload gets SERVER_MAX_BODY_BYTES + headroom. Refused on the declared length:`,
		`${indent}# httpd does not apply LimitRequestBody to a proxied request.`,
		`${indent}RewriteCond expr "${declared} && req('Content-Length') -gt ${UPLOAD_BODY_LIMIT_BYTES}"`,
		`${indent}RewriteRule ^ - [R=413,L]`,
		`${indent}RewriteCond expr "${declared} && req('Content-Length') -gt ${API_BODY_LIMIT_BYTES} && !(${apiUpload})"`,
		`${indent}RewriteRule ^ - [R=413,L]`,
	];
}
