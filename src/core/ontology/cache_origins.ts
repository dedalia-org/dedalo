/**
 * WHERE EVERY INVALIDATED CACHE WAS BUILT — the runtime census behind the
 * security-cache gate (W4 reviews 2 #4, 3 #1-#7).
 *
 * A module-level cache is only correct if something clears it, and the engine
 * has exactly two clearing channels: the save-event listener
 * (section_record/save_event.ts registerSectionDataListener — every
 * createDataCache) and the ontology hub (cache_invalidation.ts
 * registerOntologyCacheClearer — every createOntologyCache). Each channel
 * records here, per LIVE registration, the repo source frames on the
 * registering stack: the modules involved and the CALL SITE (module + line)
 * that asked a channel for a registration. An aliased import, a wrapper
 * function in another module or a direct channel registration all leave the
 * building module on the stack; a regex over source would miss all three.
 *
 * What it can NOT see is a registration that has not RUN: a cache built lazily
 * (on first call) records nothing until that call. The census gate pairs this
 * registry with a SOURCE census of the factory call sites, so a site that never
 * ran is named instead of passing silently.
 *
 * Frames are repo-relative: a frame counts only when its path lies under THIS
 * checkout's root, so a checkout under `/home/x/src/…` is never misattributed.
 *
 * Keyed by the registered listener/clearer: unregistering forgets the origin,
 * so the registry holds live registrations only. Bounded (MAX_CACHE_ORIGINS):
 * past the cap nothing more is recorded — the census gate reds on a full
 * registry, because a full one may be incomplete.
 *
 * Leaf module (no engine imports): both channels depend on it.
 */

import { join, sep } from 'node:path';

export type CacheChannel = 'section_data' | 'ontology';

export interface SourceFrame {
	/** Repo-relative `src/**.ts` / `test/**.ts` path. */
	module: string;
	line: number;
}

export interface CacheOrigin {
	channel: CacheChannel;
	/** Repo source frames on the registering stack, innermost first. */
	frames: readonly SourceFrame[];
	/** The frames' modules, innermost first, deduplicated. */
	modules: readonly string[];
	/** The first frame outside the channel machinery: the site that asked for the registration. */
	caller: SourceFrame | null;
}

/** The channel machinery itself — never a cache's call site. */
export const CHANNEL_MODULES: readonly string[] = [
	'src/core/ontology/cache_origins.ts',
	'src/core/ontology/cache_factory.ts',
	'src/core/ontology/cache_invalidation.ts',
	'src/core/section_record/save_event.ts',
];

/** Far above the engine's own registrations (measured by the census gate); a full registry reds it. */
export const MAX_CACHE_ORIGINS = 4096;

/** Deep enough for factory → wrapper(s) → the building module's top level. */
const ORIGIN_STACK_DEPTH = 32;

/** This checkout's root (src/core/ontology → three up). */
const REPO_ROOT = join(import.meta.dir, '..', '..', '..');

const origins = new Map<object, CacheOrigin>();

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The repo source frames on a stack, innermost first — only paths under `root`. */
export function stackFrames(stack: string, root: string = REPO_ROOT): SourceFrame[] {
	const anchored = new RegExp(
		`${escapeRegExp(root.endsWith(sep) ? root.slice(0, -1) : root)}[/\\\\]((?:src|test)[/\\\\][^:()\\n]+?\\.ts):(\\d+)`,
		'g',
	);
	const frames: SourceFrame[] = [];
	for (const match of stack.matchAll(anchored)) {
		frames.push({ module: (match[1] as string).replaceAll('\\', '/'), line: Number(match[2]) });
	}
	return frames;
}

/** The repo modules on a stack, innermost first, deduplicated. */
export function stackSourceModules(stack: string, root: string = REPO_ROOT): string[] {
	return [...new Set(stackFrames(stack, root).map((frame) => frame.module))];
}

/** Record the registration of `key` (the listener/clearer) with the frames that made it. */
export function recordCacheOrigin(channel: CacheChannel, key: object): void {
	if (origins.has(key) || origins.size >= MAX_CACHE_ORIGINS) return;
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = ORIGIN_STACK_DEPTH;
	try {
		const frames = stackFrames(new Error('cache origin').stack ?? '');
		const modules = [...new Set(frames.map((frame) => frame.module))];
		const caller = frames.find((frame) => !CHANNEL_MODULES.includes(frame.module)) ?? null;
		origins.set(key, { channel, frames, modules, caller });
	} finally {
		Error.stackTraceLimit = limit;
	}
}

/** The registration of `key` ended (unregister): it is no longer a live cache. */
export function forgetCacheOrigin(key: object): void {
	origins.delete(key);
}

/** Every live recorded registration, in registration order. */
export function listCacheOrigins(): readonly CacheOrigin[] {
	return [...origins.values()];
}
