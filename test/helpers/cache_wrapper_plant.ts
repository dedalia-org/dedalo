/**
 * A WRAPPER around createDataCache, in its OWN module — the planted control of
 * security_cache_generation_native's runtime census (W4 review 2 #4): a cache
 * built through a wrapper in another file must still be attributed to the
 * module that CALLED the wrapper. Imported aliased by that gate, so a name-based
 * scan would see neither the factory nor the cache.
 */

import { createDataCache as buildEvictingMap } from '../../src/core/ontology/cache_factory.ts';

export function plantWrappedCache(): Map<number, number> {
	// The call is NOT in tail position: a strict-mode tail call drops this frame
	// (proper tail calls — and Bun folds `const x = f(); return x` into one), and
	// the control asserts the wrapper IS on the stack. A real wrapper doing work
	// after the factory call looks exactly like this.
	const cache = buildEvictingMap<number, number>(() => {});
	cache.set(0, 0);
	cache.delete(0);
	return cache;
}
