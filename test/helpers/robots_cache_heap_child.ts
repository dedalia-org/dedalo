/**
 * THE MEASURED PROCESS of harvest_door_native "512 hostile files of short rules
 * retain no more than the cache budget" (the robots.txt cache's memory promise).
 *
 * A live heap can only be read honestly in a process that does ONE thing:
 * measured in the gate's own process, a shared one of some 250 test files, the
 * forced-GC `heapUsed` delta read 60.8 MB against a 20 MB bound for a cache
 * whose code had not changed (GitHub, db part 4, 2026-12-29) — `heapUsed` is
 * the whole process's, whatever allocates in it. Same defect, same cure as
 * media_zip_heap_child.ts; read from a shallow stack (live_heap.ts).
 *
 * WHAT IS LOADED: `ROBOTS_MAX_ORIGINS` origins, each `ROBOTS_MAX_RULES`
 * one-character rules plus one reserved escape (which once copied them all):
 * 230 MB pinned while the weight read a quarter of its budget (2026-09-29).
 *
 * WRITES NOTHING, sends nothing: the hop is scripted.
 *
 *   bun run robots_cache_heap_child.ts
 */

import {
	cachedRobotsOrigins,
	cachedRobotsWeight,
	ROBOTS_MAX_ORIGINS,
	ROBOTS_MAX_RULES,
	robotsPolicyFor,
} from '../../src/core/harvest/robots.ts';
import { liveHeapFromShallowStack } from './live_heap.ts';

/** What the parent parses (the last stdout line). */
export interface RobotsCacheHeapReport {
	/** Live-heap growth (bytes) over the post-GC baseline, the cache full. */
	retained: number;
	/** The cache's own estimate of what it retains, and how many origins it kept. */
	weight: number;
	origins: number;
}

const encoded = new TextEncoder().encode(
	`User-agent: *\n${'Disallow: /\n'.repeat(ROBOTS_MAX_RULES - 1)}Disallow: /%2F\n`,
);
let served = 0;
const hop = async () => {
	served++;
	return {
		status: 200,
		headers: new Headers(),
		location: null,
		bytes: encoded,
		truncated: false,
		bodySkipped: false,
	};
};
const load = (origin: number, now: number) =>
	robotsPolicyFor(new URL(`https://s${origin}.hostile.test/x`), now, { hop });

const now = Date.now();
const baseline = await liveHeapFromShallowStack();
for (let origin = 0; origin < ROBOTS_MAX_ORIGINS; origin++) await load(origin, now);
const retained = (await liveHeapFromShallowStack()) - baseline;

// Anti-vacuity: every origin was really asked for, or nothing was measured.
if (served !== ROBOTS_MAX_ORIGINS) {
	console.error(`robots_cache_heap_child: ${served} files served, not ${ROBOTS_MAX_ORIGINS}`);
	process.exit(3);
}
// Read AFTER the measurement: the cache is still full, so it was full during it.
const report: RobotsCacheHeapReport = {
	retained,
	weight: cachedRobotsWeight(),
	origins: cachedRobotsOrigins(),
};
console.log(JSON.stringify(report));
process.exit(0);
