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
