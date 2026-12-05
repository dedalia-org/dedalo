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

/** The characters a frame's path cannot hold (`[^:()\n]`): the first one ends it. */
const FRAME_PATH_STOP = ':()\n';

/**
 * `index` of the first FRAME_PATH_STOP character at or after `from` (or the
 * text length), memoised forward: candidates are tried left to right, so a stop
 * already found past `from` is still the first one.
 */
function frameStopFinder(stack: string): (from: number) => number {
	let found = -1;
	return (from) => {
		if (found >= from) return found;
		found = from;
		while (found < stack.length && !FRAME_PATH_STOP.includes(stack.charAt(found))) found += 1;
		return found;
	};
}

/** End of the ASCII digit run at `from`. */
function digitRunEnd(text: string, from: number): number {
	let index = from;
	while (index < text.length && text.charAt(index) >= '0' && text.charAt(index) <= '9') index += 1;
	return index;
}

/** Is the character at `index` a path separator (`[/\\]`)? Past the end is not. */
function isPathSeparatorAt(text: string, index: number): boolean {
	const char = text.charAt(index);
	return char === '/' || char === '\\';
}

/** Where the `src/` / `test/` path after `rootEnd` starts its body, or -1 (`[/\\](?:src|test)[/\\]`). */
function frameBodyStart(stack: string, rootEnd: number): number {
	if (!isPathSeparatorAt(stack, rootEnd)) return -1;
	const dir = ['src', 'test'].find((name) => stack.startsWith(name, rootEnd + 1));
	const slashAt = rootEnd + 1 + (dir?.length ?? 0);
	return dir !== undefined && isPathSeparatorAt(stack, slashAt) ? slashAt + 1 : -1;
}

/**
 * The frame at `rootEnd` (just past a root occurrence): `{ module, line, end }`
 * or null. The body `[^:()\n]+?\.ts:` must end at the FIRST stop character,
 * which must be the `:` right after `.ts`; then `(\d+)`.
 */
function frameAt(
	stack: string,
	rootEnd: number,
	stopFrom: (from: number) => number,
): (SourceFrame & { end: number }) | null {
	const bodyStart = frameBodyStart(stack, rootEnd);
	if (bodyStart === -1) return null;
	const stop = stopFrom(bodyStart);
	const ok =
		stack.charAt(stop) === ':' && stop - 3 > bodyStart && stack.startsWith('.ts', stop - 3);
	const lineEnd = ok ? digitRunEnd(stack, stop + 1) : -1;
	if (lineEnd <= stop + 1) return null;
	const module = stack.slice(rootEnd + 1, stop).replaceAll('\\', '/');
	return { module, line: Number(stack.slice(stop + 1, lineEnd)), end: lineEnd };
}

/**
 * The repo source frames on a stack, innermost first — only paths under `root`.
 * The matches of the retired global
 * `<escaped root>[/\\]((?:src|test)[/\\][^:()\n]+?\.ts):(\d+)`, found by a
 * linear scan (W3 ReDoS lint: a runtime-built pattern the checker cannot see).
 */
export function stackFrames(stack: string, root: string = REPO_ROOT): SourceFrame[] {
	const anchor = root.endsWith(sep) ? root.slice(0, -1) : root;
	const stopFrom = frameStopFinder(stack);
	const frames: SourceFrame[] = [];
	let at = stack.indexOf(anchor);
	while (at !== -1 && at < stack.length) {
		const frame = frameAt(stack, at + anchor.length, stopFrom);
		if (frame !== null) frames.push({ module: frame.module, line: frame.line });
		at = stack.indexOf(anchor, frame === null ? at + 1 : frame.end);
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
