/**
 * The official update servers a v7 engine can use, and the retired ones it cannot.
 *
 * v6 and v7 update from DIFFERENT official servers (master.dedalo.dev / master7.dedalo.dev),
 * so a `CODE_SERVERS` / `ONTOLOGY_SERVERS` value carried from v6 named a server that has no
 * v7 release to offer (RDA-911). The migration converts those entries (`asUpdateServers`);
 * the boot log names one that is still there (`warnRetiredUpdateHost`, readers.ts).
 */

/** The official v7 master: its JSON API endpoint, and the public access code it accepts. */
export const OFFICIAL_UPDATE_SERVER = Object.freeze({
	url: 'https://master7.dedalo.dev/dedalo/core/api/v1/json/',
	code: 'x3a0B4Y020Eg9w',
});

/**
 * The official v7 servers: the release one, and the one that publishes prereleases and developer
 * builds. A release link on any other host is shown with that host named (one_machine_steps.ts):
 * CODE_SERVERS is the service account's to write, and root downloads from the link.
 */
const OFFICIAL_UPDATE_HOSTS: ReadonlySet<string> = new Set([
	'master7.dedalo.dev',
	'beta7.dedalo.dev',
]);

/** Whether an https URL is on an official v7 update server. */
export function isOfficialUpdateUrl(url: string): boolean {
	const { protocol, host } = new URL(url);
	return protocol === 'https:' && OFFICIAL_UPDATE_HOSTS.has(host);
}

/** Official hosts that serve no v7 update: the v6 master, and v7's first address (no alias). */
const RETIRED_UPDATE_HOSTS: ReadonlySet<string> = new Set([
	'master.dedalo.dev',
	'v7.master.dedalo.dev',
]);

/** The two keys that hold a list of update servers. */
const UPDATE_SERVER_KEYS = ['CODE_SERVERS', 'ONTOLOGY_SERVERS'] as const;

/** The retired official host an update-server URL names, or null. */
export function retiredUpdateHost(url: unknown): string | null {
	try {
		const { hostname } = new URL(String(url));
		return RETIRED_UPDATE_HOSTS.has(hostname) ? hostname : null;
	} catch {
		// swallow:probe not an absolute URL: no update host to name
		return null;
	}
}

const namesRetiredHost = (entry: unknown): boolean =>
	retiredUpdateHost((entry as { url?: unknown } | null)?.url) !== null;

/** Migration transform: an entry naming a retired official server names the v7 one; others pass. */
export function asUpdateServers(value: unknown): unknown {
	if (!Array.isArray(value)) return value;
	return value.map((entry) =>
		namesRetiredHost(entry) ? { ...(entry as object), ...OFFICIAL_UPDATE_SERVER } : entry,
	);
}

/** What the migration report says of one list: what it converted, and what the operator must check. */
function updateServersNotice(key: string, servers: readonly unknown[]): string[] {
	const replaced = servers.filter(namesRetiredHost).length;
	const kept = servers.length - replaced;
	const said: string[] = [];
	if (replaced > 0) {
		said.push(
			`entries that named the official v6 server and now name the official v7 one (${OFFICIAL_UPDATE_SERVER.url}): ${replaced}.`,
		);
	}
	if (kept > 0) {
		said.push(
			`entries carried unchanged: ${kept}. A v7 installation updates only from a v7 server, so check that each one is, or remove it.`,
		);
	}
	return said.length === 0 ? [] : [`UPDATE SERVERS — ${key}: ${said.join(' ')}`];
}

/** The migration report's notices about the update servers, from the v6 define()s. */
export function updateServerNotices(
	records: ReadonlyMap<string, { readonly kind: string; readonly value: unknown }>,
): string[] {
	return UPDATE_SERVER_KEYS.flatMap((key) => {
		const record = records.get(key);
		return Array.isArray(record?.value) ? updateServersNotice(key, record.value) : [];
	});
}
