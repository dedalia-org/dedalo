/**
 * CACHE RELAY (RDA-1445) — replays another process's cache notices through the two
 * invalidation hooks a local write uses: the section-data listeners (save_event.ts)
 * and the ontology hub (cache_invalidation.ts). The transport, its guarantees and its
 * limits are core/db/cache_channel.ts.
 *
 * Who starts it: every write process (src/write_process_boot.ts: the web server, the
 * stdio MCP server, the repo commands that write records) and the diffusion runner.
 * A process that never starts it still ANNOUNCES its own writes.
 */

import { type CacheDelivery, startCacheChannel } from '../db/postgres.ts';
import { replayOntologyClear } from '../ontology/cache_invalidation.ts';
import { clearSectionDataCaches, replaySectionData } from './save_event.ts';

/** Listen for the caches other processes made stale; `delivery` says how this process sends its own. */
export async function startCacheRelay(delivery: CacheDelivery): Promise<void> {
	await startCacheChannel(
		{
			section: replaySectionData,
			ontology: replayOntologyClear,
			everything() {
				replayOntologyClear();
				clearSectionDataCaches();
			},
		},
		delivery,
	);
}
