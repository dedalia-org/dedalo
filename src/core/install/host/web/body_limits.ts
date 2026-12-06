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
 * by the site already written; (2) the docker stack's generated site renders
 * DEFAULT_BODY_CAPS — its engine .env lives in the `private` volume, which the
 * host installer does not read. In both, the record below (PROXY_LIMITS_KEY)
 * still says what the web server was given, so check_config reports the
 * mismatch and names proxyLimitBytes(<new cap>) for the operator to set.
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

/** The engine's two body caps a proxy must admit (bytes, after the catalog clamp). */
export interface EngineBodyCaps {
	/** SERVER_MAX_JSON_BODY_AUTH_BYTES — the largest API JSON body the engine reads. */
	readonly jsonAuthBytes: number;
	/** SERVER_MAX_BODY_BYTES — the largest single request (an upload chunk). */
	readonly uploadBytes: number;
}

/** The proxy's two limits for a set of engine caps. */
export interface ProxyBodyLimits {
	readonly apiBytes: number;
	readonly uploadBytes: number;
}

const CAP_KEYS = {
	jsonAuthBytes: 'SERVER_MAX_JSON_BODY_AUTH_BYTES',
	uploadBytes: 'SERVER_MAX_BODY_BYTES',
} as const;

/** The caps an install has before its operator configures either key. */
export const DEFAULT_BODY_CAPS: EngineBodyCaps = {
	jsonAuthBytes: catalogDefault(SERVER_KEYS[CAP_KEYS.jsonAuthBytes], CAP_KEYS.jsonAuthBytes),
	uploadBytes: catalogDefault(SERVER_KEYS[CAP_KEYS.uploadBytes], CAP_KEYS.uploadBytes),
};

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

/** The proxy limits for `caps`. */
export function proxyBodyLimits(caps: EngineBodyCaps): ProxyBodyLimits {
	return {
		apiBytes: proxyLimitBytes(caps.jsonAuthBytes),
		uploadBytes: proxyLimitBytes(caps.uploadBytes),
	};
}

/** The proxy limits of the catalog defaults (what deploy/'s fixed files carry). */
export const DEFAULT_PROXY_LIMITS: ProxyBodyLimits = proxyBodyLimits(DEFAULT_BODY_CAPS);

/**
 * THE RECORD OF WHAT WAS RENDERED (owner ruling 2026-12-06). Whoever writes the
 * web server's limits also hands the engine the limits it wrote, as
 * `DEDALO_PROXY_BODY_LIMITS` (production: the server's systemd drop-in, from
 * the same frozen fact as the site; the container stacks: their compose
 * environment, the defaults their nginx files carry). The engine compares it
 * with proxyBodyLimits(its live caps) in check_config, so a cap raised after
 * the site was written is REPORTED, never silently 413'd by the proxy.
 */
export const PROXY_LIMITS_KEY = 'DEDALO_PROXY_BODY_LIMITS';

/** The recorded form: `api=<bytes>,upload=<bytes>`. */
export function formatProxyBodyLimits(limits: ProxyBodyLimits): string {
	return `api=${limits.apiBytes},upload=${limits.uploadBytes}`;
}

/** The recorded form read back; anything but the exact form is null (never guessed). */
export function parseProxyBodyLimits(text: string): ProxyBodyLimits | null {
	const match = /^api=([1-9][0-9]{0,15}),upload=([1-9][0-9]{0,15})$/.exec(text.trim());
	if (!match) return null;
	return { apiBytes: Number(match[1]), uploadBytes: Number(match[2]) };
}

/** The default proxy limit on every request but an API multipart upload. */
export const API_BODY_LIMIT_BYTES = DEFAULT_PROXY_LIMITS.apiBytes;

/** The default proxy limit on a multipart upload to an API path (one chunk). */
export const UPLOAD_BODY_LIMIT_BYTES = DEFAULT_PROXY_LIMITS.uploadBytes;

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
export function nginxUploadSplitLines(indent: string, limits: ProxyBodyLimits): string[] {
	return [
		`${indent}# Request bodies (body_limits.ts): ${nginxSize(limits.apiBytes)} everywhere = the engine's`,
		`${indent}# authenticated API JSON cap (SERVER_MAX_JSON_BODY_AUTH_BYTES) + headroom; an API`,
		`${indent}# multipart upload is moved to ${NGINX_UPLOAD_LOCATION} (SERVER_MAX_BODY_BYTES + headroom).`,
		`${indent}client_max_body_size ${nginxSize(limits.apiBytes)};`,
		`${indent}if ($http_content_type ~* "^multipart/form-data") {`,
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
	const apiUpload = `%{REQUEST_URI} =~ m#${API_PATH_PATTERN}# && req('Content-Type') =~ m#^multipart/form-data#i`;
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
