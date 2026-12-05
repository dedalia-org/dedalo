/**
 * The daemon packages whose config resolves AT IMPORT and that root test files
 * import (repo-relative). Side-effect free: the root preload
 * (test/preload/daemon_run_roots.ts) declares each; the gate
 * (test/unit/daemon_run_roots_native.test.ts) reads this list WITHOUT running
 * the preload, so a missing preload line is red.
 */
export const DAEMON_PACKAGES = [
	{
		packageDir: 'publication/host_agent',
		envFileVar: 'DEDALO_HOST_AGENT_ENV_FILE',
		label: 'root_host_agent',
	},
	{
		packageDir: 'publication/site_builder',
		envFileVar: 'DEDALO_SITE_ENV_FILE',
		label: 'root_site_builder',
	},
] as const;

/**
 * Packages with an import-time `src/config.ts` the root preload does NOT declare —
 * each with its reason. The gate holds every one OUT of the root suite's
 * transitive import closure: an exemption is valid only while nothing reaches it.
 */
export const UNDECLARED_DAEMON_PACKAGES: Readonly<Record<string, string>> = {
	'publication/server_api/v2':
		'the publication API v2 server: no root test imports its src/ (tests read its files as text); it ships no .env.test to declare a run root from — a root test that imports it must first give it one and move it to DAEMON_PACKAGES',
};
