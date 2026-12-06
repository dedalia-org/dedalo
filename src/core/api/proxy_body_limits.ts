/**
 * THE PROXY'S REQUEST-BODY LIMITS AS A FUNCTION OF THE ENGINE'S CAPS — the pure
 * derivation both sides share (RCX-001 / D2; owner ruling 2026-12-06):
 *  - the installer renders the web server's limits from it
 *    (install/host/web/body_limits.ts — host/** is root's code, off the server's
 *    import closure: install_host_privilege_tripwire (d));
 *  - the engine's check_config compares the record of what was rendered
 *    (`DEDALO_PROXY_BODY_LIMITS`) with it (area_maintenance/widgets/proxy_body_limits_check.ts).
 * One module, so the two can never derive the limits differently. PURE.
 */

import { SERVER_KEYS } from '../../config/catalog/server.ts';
import { DedaloError } from '../errors/dedalo_error.ts';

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
		throw new DedaloError('internal.invariant', {
			message: `catalog key ${key} has no numeric default`,
		});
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

export const CAP_KEYS = {
	jsonAuthBytes: 'SERVER_MAX_JSON_BODY_AUTH_BYTES',
	uploadBytes: 'SERVER_MAX_BODY_BYTES',
} as const;

/** The caps an install has before its operator configures either key. */
export const DEFAULT_BODY_CAPS: EngineBodyCaps = {
	jsonAuthBytes: catalogDefault(SERVER_KEYS[CAP_KEYS.jsonAuthBytes], CAP_KEYS.jsonAuthBytes),
	uploadBytes: catalogDefault(SERVER_KEYS[CAP_KEYS.uploadBytes], CAP_KEYS.uploadBytes),
};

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
	if (bytes % MIB !== 0)
		throw new DedaloError('internal.invariant', {
			message: `nginx size ${bytes} is not whole MiB`,
		});
	return `${bytes / MIB}m`;
}
