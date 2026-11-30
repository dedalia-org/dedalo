/**
 * WHERE EVERY INVALIDATED CACHE WAS BUILT — the runtime census behind the
 * security-cache gate (W4 review 2 #4).
 *
 * A module-level cache is only correct if something clears it, and the engine
 * has exactly two clearing channels: the save-event listener
 * (section_record/save_event.ts registerSectionDataListener — every
 * createDataCache) and the ontology hub (cache_invalidation.ts
 * registerOntologyCacheClearer — every createOntologyCache). Each channel
 * records here the SOURCE MODULES on the stack that registered with it, once,
 * at registration (module load). A gate can then ask which module built a
 * cache whatever the call looked like: an aliased import, a wrapper function in
 * another module, or a direct channel registration all leave the building
 * module on the stack. A regex over source would miss all three.
 *
 * Leaf module (no imports): both channels depend on it, it depends on nothing.
 * Boot-time only — registrations happen at module load, never per request.
 */

export type CacheChannel = 'section_data' | 'ontology';

export interface CacheOrigin {
	channel: CacheChannel;
	/** Repo-relative `src/**.ts` / `test/**.ts` paths on the registering stack, innermost first. */
	modules: readonly string[];
}

/** Deep enough for factory → wrapper(s) → the building module's top level. */
const ORIGIN_STACK_DEPTH = 32;
/** A repo source frame: `src/…` (the engine) or `test/…` (a gate's own plant). */
const SOURCE_FRAME = /[/\\]((?:src|test)[/\\][^:()\s]+\.ts):\d+/g;

const origins: CacheOrigin[] = [];

/** The repo modules on a stack, innermost first, deduplicated. */
export function stackSourceModules(stack: string): string[] {
	const seen = new Set<string>();
	for (const match of stack.matchAll(SOURCE_FRAME)) {
		seen.add((match[1] as string).replaceAll('\\', '/'));
	}
	return [...seen];
}

/** Record one channel registration with the modules that made it. */
export function recordCacheOrigin(channel: CacheChannel): void {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = ORIGIN_STACK_DEPTH;
	try {
		const stack = new Error('cache origin').stack ?? '';
		origins.push({ channel, modules: stackSourceModules(stack) });
	} finally {
		Error.stackTraceLimit = limit;
	}
}

/** Every recorded registration (the census reads it; never mutated by readers). */
export function listCacheOrigins(): readonly CacheOrigin[] {
	return origins;
}
