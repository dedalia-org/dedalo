/**
 * Tool cache invalidation — THE single entry point (PHP
 * tools_register::invalidate_all_tool_caches / clean_cache).
 *
 * Every write path that changes the tools registry (dd1324), install config
 * (dd996) or a user's tool profile (dd234) must fire the save event of that section
 * (section_record/save_event.ts), which calls invalidateAllToolCaches() here and in the
 * other processes. The record chokepoint does; a writer that bypasses it (the registry
 * import) fires it itself.
 *
 * This TS engine is the ONLY writer of those sections (2026-07-11 cutover), and another
 * process's write replays this clear here (section_record/cache_relay.ts), so there is no
 * TTL and no restart-after-external-write rule.
 * (The coexistence-era S2-09/DEC-20 restart rule and registry TTL are
 * deleted; rewrite/COEXISTENCE.md history.)
 *
 * A LEAF: it imports no tools module. Each module that owns such a cache registers its
 * reset here when it loads, so a loaded cache is always covered and one never loaded holds
 * nothing. The save chokepoint (section_record/save_event.ts) imports this module, and
 * naming the owners here closed a dependency cycle through the whole engine core.
 * Gate: tools_cache_invalidation, "invalidateAllToolCaches is total".
 */

/** The registered resets: code references added once per module load, never request state. */
const toolCacheResets = new Set<() => void>();

/** Register a tools module's cache reset. Call once at module load, beside the reset. */
export function registerToolCacheReset(reset: () => void): void {
	toolCacheResets.add(reset);
}

/** Clear every tools cache of THIS process. After a dd1324/dd996/dd234 write, fire the save event instead. */
export function invalidateAllToolCaches(): void {
	for (const reset of toolCacheResets) reset();
}
