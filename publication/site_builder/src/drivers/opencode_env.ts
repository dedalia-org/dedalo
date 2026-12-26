/**
 * WHAT `OPENCODE_ENV` MAY CARRY — a leaf (no config, no I/O): the daemon refuses its boot by it
 * (`src/config.ts`) and an adoption asks it BEFORE it stops the daemon that works (RDA-859).
 */

import {
	isOpencodeCredentialKey,
	isOpencodeRedirectionKey,
	OPENCODE_AUTH_CONTENT_KEY,
	OPENCODE_DB_KEY,
	OPENCODE_RESTRICTION_KEYS,
	OPENCODE_TRAFFIC_SWITCHES,
	opencodeAuthContentProblem,
} from './opencode_argv';
import { isFixedEnvKey } from './unit_frames';

/**
 * WHY `OPENCODE_ENV` MAY NOT NAME `key`, or null. OPENCODE_ENV carries a provider's credentials to
 * the opencode child — merged into its environment, so anything else in it is an operator setting
 * the daemon did not state. It is an ALLOWLIST (`isOpencodeCredentialKey`, `opencode_argv.ts`):
 * opencode reads ~80 keys of its own and its runtime more (the census:
 * tests/fixtures/opencode_1.18.32_env_keys.json), and a denylist would be a release behind. The
 * sentence names the key's owner when the daemon states that key itself (the PLANT restriction,
 * the traffic switches and database, a unit-fixed key, a configuration/HOME redirection).
 */
function opencodeEnvRefusal(key: string): string | null {
	if (isOpencodeCredentialKey(key)) return null;
	const owner = (OPENCODE_RESTRICTION_KEYS as readonly string[]).includes(key)
		? 'the PLANT restriction every opencode turn carries'
		: Object.hasOwn(OPENCODE_TRAFFIC_SWITCHES, key) || key === OPENCODE_DB_KEY
			? "the turn's traffic switches and database"
			: isFixedEnvKey(key)
				? 'the environment the agent unit fixes'
				: isOpencodeRedirectionKey(key)
					? "a redirection of opencode's configuration, HOME or search path"
					: null;
	return (
		`OPENCODE_ENV names '${key}', which ${owner === null ? 'is not a provider credential' : `is ${owner}: the daemon states it for every opencode turn`}. ` +
		`OPENCODE_ENV carries provider credentials only (OPENCODE_API_KEY, OPENCODE_AUTH_CONTENT, or a <PROVIDER>_API_KEY / ` +
		`_AUTH_TOKEN / _ACCESS_KEY_ID / _SECRET_ACCESS_KEY / _SESSION_TOKEN); remove '${key}'.`
	);
}

/** Splits a comma-separated KEY=VALUE env value into a record (driver cred allowlists). */
export function parseEnvPairs(value: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const pair of value.split(',')) {
		const trimmed = pair.trim();
		if (!trimmed) continue;
		const eq = trimmed.indexOf('=');
		if (eq <= 0) continue;
		out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
	}
	return out;
}

/** Everything the daemon would refuse its boot for in this OPENCODE_ENV value. Names, never values. */
export function opencodeEnvProblems(value: string): string[] {
	const pairs = parseEnvPairs(value);
	const problems = Object.keys(pairs).flatMap((key) => opencodeEnvRefusal(key) ?? []);
	// The inline credential store is a credential only when it holds credentials only.
	const authContent = pairs[OPENCODE_AUTH_CONTENT_KEY];
	const authProblem = authContent === undefined ? null : opencodeAuthContentProblem(authContent);
	if (authProblem) problems.push(`OPENCODE_ENV: ${authProblem}; correct or remove it.`);
	return problems;
}
