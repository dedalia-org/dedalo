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

/**
 * ONE WRAPPER, TWO CALLERS (W4 review 4): `plantWrappedListener` runs through
 * `plantEager` (the census control calls it) and would run through `plantLazy`
 * (never called). The wrapper's own raw site RAN, so a per-site rule calls the
 * lazy build covered; the census judges each wrapper CALL SITE on its own and
 * must name `plantLazy`'s call.
 */
export function plantEager(listener: (sectionTipo: string) => void): () => void {
	const dispose = plantWrappedListener(listener);
	// not a tail call (Bun folds `const d = f(); return d` into one): work follows
	const disposeOnce = () => dispose();
	return disposeOnce;
}

/** NEVER CALLED: a lazy build through a wrapper that also runs eagerly. */
export function plantLazy(listener: (sectionTipo: string) => void): () => void {
	const dispose = plantWrappedListener(listener);
	// not a tail call (Bun folds `const d = f(); return d` into one): work follows
	const disposeOnce = () => dispose();
	return disposeOnce;
}
