/**
 * THE LIVE HEAP, read from a SHALLOW stack — for a heap child that samples the
 * live heap while the code under measurement is suspended mid-flight.
 *
 * JavaScriptCore's collector scans the machine stack CONSERVATIVELY: any word
 * that looks like a pointer keeps its cell alive. Measured 2026-12-18 (leg M
 * of tool_export_media_zip_native, 10-14 CPU hogs, never without load; a
 * forced full sweep removed nothing — retained, not unswept):
 *
 *  - a full GC run INSIDE the deep write call (writer → zip entry → sink)
 *    scanned that call's stale stack slots: in ~1 run of 3 it counted +5 MB
 *    (once +15 MB) of a spool chunk nothing referenced any more, constant over
 *    every later sample;
 *  - collected on a fresh macrotask instead (setImmediate: the active stack is
 *    the event loop's, a few frames deep), that offset never appeared, but the
 *    FIRST sample after the rows walk could still read +5..10 MB, gone at the
 *    very next macrotask.
 *
 * Hence TWO collections, each on its own fresh macrotask, and the LOWER of the
 * two. The code under measurement stays suspended across both (its async
 * frames are heap objects, scanned exactly): what it holds — a failure list, a
 * whole decoded file — is live in both reads and counted in full. A stale
 * pointer is only ever an over-count, so the minimum discards it and can never
 * hide real retention. No bound is widened.
 */
export async function liveHeapFromShallowStack(): Promise<number> {
	const first = await collectedOnNextMacrotask();
	const second = await collectedOnNextMacrotask();
	return Math.min(first, second);
}

/** One full collection on a fresh macrotask; the live heap after it. */
function collectedOnNextMacrotask(): Promise<number> {
	return new Promise((resolve) => {
		setImmediate(() => {
			Bun.gc(true);
			resolve(process.memoryUsage().heapUsed);
		});
	});
}
