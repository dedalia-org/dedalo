/**
 * check_config: DO THE WEB SERVER'S BODY LIMITS STILL FIT THE ENGINE'S CAPS?
 * (owner ruling 2026-12-06, the post-install half of RCX-001 / D2).
 *
 * The web server in front refuses a request body past its own limit with a bare
 * 413, before the engine sees it. Those limits are rendered from the engine's
 * caps (core/api/proxy_body_limits.ts) and RECORDED for the engine as
 * `DEDALO_PROXY_BODY_LIMITS` by whoever rendered them (the production
 * installer's drop-in, the container stacks' compose file). An operator who
 * raises `SERVER_MAX_JSON_BODY_AUTH_BYTES` or `SERVER_MAX_BODY_BYTES` afterwards
 * changes the engine, not the web server: saves or uploads the engine would
 * take die at the proxy, and nothing said why. This check says it, naming the
 * value to set. A cap LOWERED below the record is reported too (the web server
 * then admits what the engine refuses — harmless, but the record and the site
 * no longer describe this engine).
 *
 * Unset record (a host set up by hand): no check. A record not in the exact
 * form: reported, never guessed.
 *
 * Gate: test/unit/proxy_body_limits_check_native.test.ts.
 */

import { config } from '../../../config/config.ts';
import { readNumber, readOptionalString } from '../../../config/readers.ts';
import {
	type EngineBodyCaps,
	formatProxyBodyLimits,
	nginxSize,
	PROXY_LIMITS_KEY,
	type ProxyBodyLimits,
	parseProxyBodyLimits,
	proxyBodyLimits,
} from '../../api/proxy_body_limits.ts';

/** One limit's comparison: which cap feeds it, what it covers. */
const LIMITS = [
	{
		limit: 'apiBytes',
		cap: 'jsonAuthBytes',
		key: 'SERVER_MAX_JSON_BODY_AUTH_BYTES',
		what: 'an API save',
	},
	{
		limit: 'uploadBytes',
		cap: 'uploadBytes',
		key: 'SERVER_MAX_BODY_BYTES',
		what: 'an upload chunk',
	},
] as const;

/** The sentence for one limit that differs from what the caps need. */
function limitError(
	entry: (typeof LIMITS)[number],
	recorded: number,
	needed: number,
	cap: number,
): string {
	const set = `set the web server's limit to ${needed} bytes (${nginxSize(needed)} on nginx), then ${PROXY_LIMITS_KEY} with it (a production instance: the installer's --refresh-units does both from private/.env, then restart the instance)`;
	return needed > recorded
		? `The web server refuses ${entry.what} over ${recorded} bytes, but the engine accepts up to ${cap} (${entry.key}): such requests fail with 413 before the engine sees them — ${set}`
		: `The web server admits ${entry.what} up to ${recorded} bytes, more than the engine's ${entry.key} (${cap}) needs — ${set}`;
}

/** The check, pure: the recorded value (raw) against the caps the engine runs with. */
export function proxyBodyLimitErrors(recorded: string | undefined, caps: EngineBodyCaps): string[] {
	if (recorded === undefined) return [];
	const rendered = parseProxyBodyLimits(recorded);
	if (rendered === null)
		return [
			`${PROXY_LIMITS_KEY} is not in the api=<bytes>,upload=<bytes> form: the web server's request-body limits cannot be checked (expected ${formatProxyBodyLimits(proxyBodyLimits(caps))} for this engine)`,
		];
	const needed: ProxyBodyLimits = proxyBodyLimits(caps);
	return LIMITS.filter((entry) => rendered[entry.limit] !== needed[entry.limit]).map((entry) =>
		limitError(entry, rendered[entry.limit], needed[entry.limit], caps[entry.cap]),
	);
}

/** The check against this process: the record it was started with, the caps it enforces. */
export function liveProxyBodyLimitErrors(): string[] {
	return proxyBodyLimitErrors(readOptionalString('DEDALO_PROXY_BODY_LIMITS'), {
		jsonAuthBytes: config.ops.apiJsonBodyAuthBytes,
		// server.ts MAX_REQUEST_BODY_BYTES reads the same key the same way (readString → readNumber)
		uploadBytes: readNumber('SERVER_MAX_BODY_BYTES'),
	});
}
