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
 * THE RULE. Two limits, both computed here from the engine's EFFECTIVE caps
 * (EngineBodyCaps), never hand-written in a renderer or a shipped file:
 *  - API limit — every request except a multipart upload to an API path:
 *    the authenticated JSON cap plus headroom (proxyLimitBytes). The headroom
 *    keeps the ENGINE the one that refuses a slightly-too-large body, with its
 *    typed `request.body_too_large` envelope, instead of the proxy's HTML 413;
 *    the proxy only stops what is far past any cap.
 *  - upload limit — a `multipart/form-data` request to an API path (one
 *    upload chunk): `SERVER_MAX_BODY_BYTES` plus the same headroom.
 *
 * WHERE THE CAPS COME FROM. The production installer's site renders from the
 * instance's own `private/.env` (bodyCapsFromEnvText over the host fact
 * `bodyCaps`, gathered at the Review and FROZEN with the plan, so a resume
 * re-renders — and verifies — the same bytes). An install over an instance
 * that already raised a key follows it; one with no .env yet gets the
 * defaults, which is what its engine runs with. The fixed files in deploy/
 * carry the catalog defaults (DEFAULT_BODY_CAPS); the gate holds them to that.
 * NOT FOLLOWED, REPORTED: (1) a key raised AFTER the install is not followed
 * by the site already written; (2) the docker installer renders
 * DEFAULT_BODY_CAPS — its engine .env lives in the `private` volume, which the
 * host does not read. In both, the record below (PROXY_LIMITS_KEY) still says
 * what the web server was given, so check_config reports the mismatch and names
 * proxyLimitBytes(<new cap>) for the operator to set. On the docker stack that
 * record IS the setting: the operator writes it in .dedalo.env and the site is
 * rendered from it again (bodyCapsOfLimits; dedalo-image-update.sh --site, and
 * every image update — RDA-883).
 *
 * The derivation itself (proxyBodyLimits, the record form) is core/api/proxy_body_limits.ts,
 * re-exported here: the engine reads it too, and host/** is off its import closure.
 *
 * Gate: test/unit/proxy_body_limits_native.test.ts (every shipped and rendered
 * config states exactly the derived values; a render follows a raised key; a
 * real nginx and a real Apache refuse past the API limit and admit an upload
 * past it).
 *
 * PURE.
 */

import { SERVER_KEYS } from '../../../../config/catalog/server.ts';
import { parseEnvFile } from '../../../../config/env.ts';
import {
	CAP_KEYS,
	DEFAULT_BODY_CAPS,
	type EngineBodyCaps,
	MIB,
	nginxSize,
	type ProxyBodyLimits,
	proxyLimitBytes,
} from '../../../api/proxy_body_limits.ts';

// The derivation lives in core/api/proxy_body_limits.ts (the engine reads it too); the
// installer's renderers import it through here.
export {
	API_BODY_LIMIT_BYTES,
	DEFAULT_BODY_CAPS,
	DEFAULT_PROXY_LIMITS,
	type EngineBodyCaps,
	formatProxyBodyLimits,
	MIB,
	nginxSize,
	PROXY_LIMITS_KEY,
	type ProxyBodyLimits,
	parseProxyBodyLimits,
	proxyBodyLimits,
	proxyLimitBytes,
	UPLOAD_BODY_LIMIT_BYTES,
} from '../../../api/proxy_body_limits.ts';

/**
 * One cap as the ENGINE resolves it (config/readers.ts readNumber): a finite
 * number is clamped by the catalog entry, anything else is the default.
 */
function effectiveCap(values: Record<string, string>, key: keyof typeof CAP_KEYS): number {
	const name = CAP_KEYS[key];
	const raw = values[name];
	// unset or blank = the default (a number key's empty value is unset — readers.ts raw)
	const parsed = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
	let value = Number.isFinite(parsed) ? parsed : DEFAULT_BODY_CAPS[key];
	const clamp: { readonly min?: number; readonly max?: number } | undefined =
		SERVER_KEYS[name].clamp;
	if (clamp?.min !== undefined) value = Math.max(clamp.min, value);
	if (clamp?.max !== undefined) value = Math.min(clamp.max, value);
	return value;
}

/** The caps an instance's `private/.env` text sets (null: no file yet — the defaults). */
export function bodyCapsFromEnvText(text: string | null): EngineBodyCaps {
	if (text === null) return DEFAULT_BODY_CAPS;
	const values = parseEnvFile(text);
	return {
		jsonAuthBytes: effectiveCap(values, 'jsonAuthBytes'),
		uploadBytes: effectiveCap(values, 'uploadBytes'),
	};
}

/** The largest cap whose proxy limit is `limit`; null when no cap has that limit. */
function capOfLimit(limit: number): number | null {
	const cap = Math.min(Math.floor((limit * 8) / 9), limit - MIB);
	return cap > 0 && proxyLimitBytes(cap) === limit ? cap : null;
}

/**
 * Caps that render exactly `limits` — the docker stack's site from its record
 * (`DEDALO_PROXY_BODY_LIMITS`). Null: a limit no cap gives (not whole MiB, under 2 MiB).
 */
export function bodyCapsOfLimits(limits: ProxyBodyLimits): EngineBodyCaps | null {
	const jsonAuthBytes = capOfLimit(limits.apiBytes);
	const uploadBytes = capOfLimit(limits.uploadBytes);
	return jsonAuthBytes === null || uploadBytes === null ? null : { jsonAuthBytes, uploadBytes };
}

/** The API paths the engine accepts a body on (JSON or multipart) — the proxy's split. */
export const API_PATH_PATTERN = '^/(api/v1/|dedalo/core/api/)';

/**
 * Which request is an UPLOAD, for the proxy — the ONE predicate of both the zone/limit
 * split here and the engine's own branch (RCZ-148). The engine takes its multipart door
 * when the Content-Type CONTAINS `multipart/form-data`, compared case-SENSITIVELY
 * (src/server.ts); a case-insensitive split here sent `Multipart/Form-Data` to the
 * upload zone (5x the API rate, the upload body limit) while the engine dispatched it as
 * an ordinary JSON request. Case-sensitive and anchored, every request the proxy calls an
 * upload is one the engine handles as an upload; any other request is rated and bounded
 * as an API request — the stricter side. Gates: proxy_body_limits_native (b2) — every
 * Content-Type match in every shipped conf and both renders is this pattern,
 * case-sensitive, plus the pattern's corpus; web_site_gate_drill (e) on a real nginx. The
 * engine's own predicate (src/server.ts) is not shared with this one yet.
 */
export const UPLOAD_CONTENT_TYPE_PATTERN = '^multipart/form-data';

/** The internal nginx location an API multipart upload is routed through (never reachable from outside). */
export const NGINX_UPLOAD_LOCATION = '/__dedalo_upload/';

/**
 * nginx, SERVER scope: route an API multipart upload to the upload location.
 * SERVER scope on purpose: nginx compares Content-Length with the location's
 * limit when it picks the location, BEFORE a location-level rewrite runs — a
 * rewrite inside the API location would 413 every chunk over the API limit
 * before it could move it.
 */
export function nginxUploadSplitLines(indent: string, limits: ProxyBodyLimits): string[] {
	return [
		`${indent}# Request bodies (body_limits.ts): ${nginxSize(limits.apiBytes)} everywhere = the engine's`,
		`${indent}# authenticated API JSON cap (SERVER_MAX_JSON_BODY_AUTH_BYTES) + headroom; an API`,
		`${indent}# multipart upload is moved to ${NGINX_UPLOAD_LOCATION} (SERVER_MAX_BODY_BYTES + headroom).`,
		`${indent}client_max_body_size ${nginxSize(limits.apiBytes)};`,
		// SEC7-208: only case-sensitive POST multipart/form-data may enter the upload location.
		`${indent}set $dedalo_upload_route "\${request_method}:\${http_content_type}";`,
		`${indent}if ($dedalo_upload_route ~ "^POST:${UPLOAD_CONTENT_TYPE_PATTERN.slice(1)}") {`,
		`${indent}\trewrite ${API_PATH_PATTERN.replace(')', ')(.*)$')} ${NGINX_UPLOAD_LOCATION}$1$2 last;`,
		`${indent}}`,
	];
}

/** nginx: the upload location's own lines (before its proxy lines). */
export function nginxUploadLocationLines(limits: ProxyBodyLimits): string[] {
	return [
		'internal;',
		`client_max_body_size ${nginxSize(limits.uploadBytes)};`,
		`rewrite ^${NGINX_UPLOAD_LOCATION.slice(0, -1)}(/.*)$ $1 break;`,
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
export function apacheBodyLimitLines(indent: string, limits: ProxyBodyLimits): string[] {
	const declared = "req('Content-Length') =~ /^[0-9]{1,15}$/";
	const apiUpload = `%{REQUEST_URI} =~ m#${API_PATH_PATTERN}# && req('Content-Type') =~ m#${UPLOAD_CONTENT_TYPE_PATTERN}#`;
	return [
		`${indent}# Request bodies (body_limits.ts): the engine's authenticated API JSON cap`,
		`${indent}# (SERVER_MAX_JSON_BODY_AUTH_BYTES) + headroom everywhere; an API multipart`,
		`${indent}# upload gets SERVER_MAX_BODY_BYTES + headroom. Refused on the declared length:`,
		`${indent}# httpd does not apply LimitRequestBody to a proxied request. A length of 16+`,
		`${indent}# digits is past every limit: refused too, never skipped as unreadable.`,
		`${indent}RewriteCond expr "req('Content-Length') =~ /^[0-9]{16,}$/"`,
		`${indent}RewriteRule ^ - [R=413,L]`,
		`${indent}RewriteCond expr "${declared} && req('Content-Length') -gt ${limits.uploadBytes}"`,
		`${indent}RewriteRule ^ - [R=413,L]`,
		`${indent}RewriteCond expr "${declared} && req('Content-Length') -gt ${limits.apiBytes} && !(${apiUpload})"`,
		`${indent}RewriteRule ^ - [R=413,L]`,
	];
}
