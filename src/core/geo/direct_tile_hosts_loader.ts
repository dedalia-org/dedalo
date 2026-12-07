/**
 * Fills geo/direct_tile_hosts.ts from the installed ontology: every
 * component_geolocation node's `properties.map_sources`, parsed by the ONE
 * defaults validator, the exact hosts of the entries declared `direct`.
 *
 * WHEN. `loadConfiguredDirectTileHosts()` is awaited at boot, before the server
 * answers its first page (server.ts). After that, every dd_ontology write reaches
 * the invalidation hub, which calls the clearer registered here: it starts a fresh
 * load (post-COMMIT — the hub defers inside a transaction). Until that load ends,
 * the previous list keeps being served: the CSP never drops to an empty list in
 * between. A failed load keeps the previous list and logs.
 */

import { listGeolocationMapSourcesProperties } from '../db/dd_ontology.ts';
import { registerOntologyCacheClearer } from '../ontology/cache_invalidation.ts';
import {
	configuredDirectTileHosts,
	nextDirectTileHostsTicket,
	setConfiguredDirectTileHosts,
} from './direct_tile_hosts.ts';
import { directDefaultHosts, parseMapSourceDefaults } from './map_source_defaults.ts';

/** The direct hosts of a set of node properties (pure; what the loader computes). */
export function directHostsOfNodes(rows: readonly { properties: unknown }[]): string[] {
	const hosts = new Set<string>();
	for (const row of rows) {
		for (const host of directDefaultHosts(parseMapSourceDefaults(row.properties).defaults)) {
			hosts.add(host);
		}
	}
	return [...hosts];
}

/** Read the ontology and replace the held list. Never throws: a failure keeps the previous list. */
export async function loadConfiguredDirectTileHosts(): Promise<readonly string[]> {
	const generation = nextDirectTileHostsTicket();
	try {
		const rows = await listGeolocationMapSourcesProperties();
		setConfiguredDirectTileHosts(directHostsOfNodes(rows), generation);
	} catch (error) {
		console.error(
			'[map_sources] direct tile hosts could not be read; the previous list is kept:',
			error,
		);
	}
	return configuredDirectTileHosts();
}

registerOntologyCacheClearer(() => {
	void loadConfiguredDirectTileHosts();
});
