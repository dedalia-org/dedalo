/**
 * THE CONFIGURED DIRECT TILE HOSTS — the exact hosts of every ontology map-source
 * default declared `"delivery": "direct"` (geo/map_source_defaults.ts), which the
 * page's CSP `img-src` must admit (api/static_asset.ts) because the BROWSER
 * fetches those tiles itself.
 *
 * A LEAF on purpose: static_asset.ts (imported by nearly every response path)
 * reads it synchronously while building a response's headers, so it may import
 * nothing that reaches the database or the ontology. The loader that fills it
 * (direct_tile_hosts_loader.ts) runs at boot and again after every ontology
 * write; this module only holds the last list it produced.
 *
 * The list is NOT per request and NOT per user: it is a fact of the installed
 * ontology (what its administrators chose), the same for every page.
 */

/** A host as the CSP may carry it: a lower-case DNS name, nothing else (no scheme, port, wildcard). */
const CSP_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/**
 * Process state derived from the installed ontology (allowlisted in
 * module_state_tripwire): the current host list, the generation of the load that
 * produced it, and the last ticket handed out — so a slow, older load never
 * overwrites a newer one. No request identity.
 */
const directHosts: { hosts: readonly string[]; generation: number; issued: number } = {
	hosts: Object.freeze([]),
	generation: 0,
	issued: 0,
};

/** A ticket for one load: every load (and every test that sets the list) takes the next one. */
export function nextDirectTileHostsTicket(): number {
	directHosts.issued += 1;
	return directHosts.issued;
}

/** The hosts the CSP admits for direct defaults right now (sorted, unique, CSP-safe). */
export function configuredDirectTileHosts(): readonly string[] {
	return directHosts.hosts;
}

/** Whether `host` is a name the CSP may carry as is (shared with the defaults validator). */
export function isCspHost(host: string): boolean {
	return CSP_HOST.test(host);
}

/** Only `[a-z0-9.-]` DNS names reach a header: anything else is dropped, loudly. */
export function cspSafeHosts(hosts: Iterable<string>): string[] {
	const safe = new Set<string>();
	for (const host of hosts) {
		const lower = host.toLowerCase();
		if (CSP_HOST.test(lower)) safe.add(lower);
		else
			console.warn(
				`[map_sources] direct host not admitted to the CSP (not a plain DNS name): ${JSON.stringify(host).slice(0, 80)}`,
			);
	}
	return [...safe].sort();
}

/**
 * Store the result of the load holding ticket `generation` (nextDirectTileHostsTicket).
 * A result older than the one already held is ignored (two ontology writes in a row
 * start two loads; the later one wins).
 * @returns whether the list was replaced
 */
export function setConfiguredDirectTileHosts(hosts: Iterable<string>, generation: number): boolean {
	if (generation < directHosts.generation) return false;
	directHosts.hosts = Object.freeze(cspSafeHosts(hosts));
	directHosts.generation = generation;
	return true;
}
