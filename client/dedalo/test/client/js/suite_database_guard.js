// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0

/**
 * SUITE DATABASE GUARD — no client suite runs outside the suite database.
 *
 * The suites save, delete and duplicate records through the server that serves
 * the page. `bun run test:client` proves that server's database before it starts
 * Chrome; a page opened by hand on `bun run dev` had no such check and ran them
 * against the APPLICATION's records (TODO-116).
 *
 * `/health` answers `test_database` with an opaque fingerprint on a marked suite
 * database (dev mode only) and null otherwise (src/server.ts). The marker vouches
 * for the database and its `test` TLD, NOT for the run fixtures (nested portal,
 * index pointer): those are installed by the commands named below, so a server
 * started by hand on the suite database passes here without them.
 *
 * Asked twice, on purpose: index.js, before it lists anything, and
 * frame_runner.js, the one door every suite is loaded through — frame.html can
 * be opened directly.
 *
 * No imports and no DOM at import time: the decision is driven in bun by
 * test/unit/client_gate_inventory_tripwire.test.ts.
 */

/** The commands that do serve this page on the suite database. */
export const SUITE_COMMANDS = [
	{
		command: 'bun run test:client:server',
		purpose: 'browse and run this page on the suite database',
	},
	{ command: 'bun run test:client', purpose: 'run every suite headless' },
	{ command: 'bun run test:db:setup', purpose: 'build the suite database (once, before either)' },
];

/**
 * suite_database_refusal
 * @param {object|null} health the parsed /health body, or null when it could not be read
 * @returns {string|null} why the suites must not run here; null when they may
 */
export function suite_database_refusal(health) {
	const fingerprint = health && health.test_database;
	if (typeof fingerprint === 'string' && fingerprint.length > 0) return null;
	if (!health) {
		return 'This server did not answer /health, so its database could not be verified. No suite was loaded.';
	}
	return 'This server did not identify itself as running on the suite database (/health carries no test_database fingerprint). The client suites write, delete and duplicate records, so they run nowhere else. No suite was loaded.';
}

/**
 * check_suite_database
 * Ask the server that serves this page. Anything unreadable is a refusal: an
 * unverified database is treated as the application's.
 * @returns {Promise<string|null>} see suite_database_refusal
 */
export async function check_suite_database() {
	let health = null;
	try {
		const response = await fetch('/health', {
			cache: 'no-store',
			signal: AbortSignal.timeout(10000),
		});
		health = await response.json();
	} catch (error) {
		console.error('suite database guard: /health could not be read', error);
	}
	return suite_database_refusal(health);
}

/**
 * render_suite_refusal
 * Replace the content of `container` with the refusal and the right commands.
 * @param {HTMLElement} container
 * @param {string} refusal
 */
export function render_suite_refusal(container, refusal) {
	const add = (parent, tag, class_name, text) => {
		const node = document.createElement(tag);
		node.className = class_name;
		if (text) node.textContent = text;
		parent.appendChild(node);
		return node;
	};
	container.replaceChildren();
	const banner = add(container, 'div', 'suite_refusal');
	banner.setAttribute('role', 'alert');
	add(banner, 'h2', 'suite_refusal_title', 'Suite database required');
	add(banner, 'p', 'suite_refusal_text', refusal);
	const list = add(banner, 'dl', 'suite_refusal_commands');
	for (const { command, purpose } of SUITE_COMMANDS) {
		add(list, 'dt', 'suite_refusal_command', command);
		add(list, 'dd', 'suite_refusal_purpose', purpose);
	}
}

// @license-end
