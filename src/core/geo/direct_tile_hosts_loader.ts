/**
 * Fills geo/direct_tile_hosts.ts from the installed ontology: every
 * component_geolocation node's `properties.map_sources`, parsed by the ONE
 * defaults validator, the exact hosts of the entries declared `direct`.
 *
 * WHEN. `loadConfiguredDirectTileHosts()` is awaited at boot, before the server
 * answers its first page (server.ts). After that, every dd_ontology write reaches
 * the invalidation hub, which calls the clearer registered here: it starts a fresh
 * load (post-COMMIT — the hub defers inside a transaction), coalesced so a bulk
 * write costs at most two reads (reloadConfiguredDirectTileHosts). Until it ends,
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

/**
 * Process state of the loader (allowlisted in module_state_tripwire; no request
 * identity): the load in flight, whether another fire arrived while it ran, and
 * how many ontology reads were started (the coalescing gate reads it).
 */
const loader: { running: Promise<void> | null; again: boolean; reads: number } = {
	running: null,
	again: false,
	reads: 0,
};

/** One read of the ontology into the holder. Never throws: a failure keeps the previous list. */
async function readOnce(): Promise<void> {
	const generation = nextDirectTileHostsTicket();
	loader.reads += 1;
	try {
		const rows = await listGeolocationMapSourcesProperties();
		setConfiguredDirectTileHosts(directHostsOfNodes(rows), generation);
	} catch (error) {
		console.error(
			'[map_sources] direct tile hosts could not be read; the previous list is kept:',
			error,
		);
	}
}

/**
 * Re-read the ontology, COALESCED: a bulk ontology write fires the hub once per
 * node (thousands, replayed post-COMMIT), and each fire lands here. While a read
 * runs, a fire only asks for one more; when the read ends it runs once more if
 * asked. N fires cost at most two reads, and the last read always starts after
 * the last fire, so the list ends current. The decision to stop and the release
 * of `running` are one synchronous step: a fire can never fall between them.
 */
export function reloadConfiguredDirectTileHosts(): void {
	if (loader.running !== null) {
		loader.again = true;
		return;
	}
	loader.running = (async () => {
		for (;;) {
			loader.again = false;
			await readOnce();
			if (!loader.again) {
				loader.running = null;
				return;
			}
		}
	})();
}

/** Read the ontology now (joining a read in flight, plus one that starts after this call). */
export async function loadConfiguredDirectTileHosts(): Promise<readonly string[]> {
	reloadConfiguredDirectTileHosts();
	await loader.running;
	return configuredDirectTileHosts();
}

/** Wait for the reads the hub started (none in flight → at once). For gates. */
export async function directTileHostsSettled(): Promise<readonly string[]> {
	await loader.running;
	return configuredDirectTileHosts();
}

/** How many ontology reads were started so far (the coalescing gate). */
export function directTileHostsReads(): number {
	return loader.reads;
}

registerOntologyCacheClearer(reloadConfiguredDirectTileHosts);
