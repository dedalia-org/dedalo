/**
 * PLANTED CONTROLS for security_cache_generation_native's census (W4 reviews 2
 * #4, 3 #1/#6). Every name is imported ALIASED, so a name-based scan sees
 * neither the factory nor the channel.
 *
 * - `lazyGrants` builds a raw cache on FIRST CALL and is never called: the
 *   runtime registry records nothing for it, so only the source census can name
 *   it — the census must report its site as never-run.
 * - `plantWrappedListener` is a WRAPPER in another module around a direct
 *   channel registration: the registration must be attributed to the wrapper's
 *   CALLER, with the wrapper's own line as its call site. It hands back a
 *   disposer, so the plant leaves no listener (and no origin) behind.
 */

import { createDataCache as buildEvictingMap } from '../../src/core/ontology/cache_factory.ts';
import {
	registerSectionDataListener as subscribeToSaves,
	unregisterSectionDataListener as unsubscribeFromSaves,
} from '../../src/core/section_record/save_event.ts';

let grants: Map<number, number> | null = null;

/** NEVER CALLED: a lazily built raw cache. */
export function lazyGrants(): Map<number, number> {
	grants ??= buildEvictingMap<number, number>(() => {});
	return grants;
}

export function plantWrappedListener(listener: (sectionTipo: string) => void): () => void {
	// NOT a tail call (a strict-mode tail call drops this frame): work follows.
	subscribeToSaves(listener);
	const dispose = () => unsubscribeFromSaves(listener);
	return dispose;
}
