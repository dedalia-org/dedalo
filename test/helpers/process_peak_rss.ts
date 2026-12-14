/**
 * A SPAWNED MEASUREMENT CHILD'S OWN PEAK RSS — the one implementation the
 * peak-measuring children share (diffusion_rss_child, csv_parse_heap_child).
 *
 * LINUX: the peak is the kernel's VmHWM, RESET at the baseline. getrusage's
 * ru_maxrss SURVIVES execve on Linux, so a spawned child starts with its
 * PARENT's high-water mark: measured 2026-10-01 in the CI image, every rdf child
 * began at 791 MiB (the gate process had just read A's 320 MiB archive whole to
 * check its CRCs) and reported that as close()'s growth; 2026-12-14, the CSV
 * parse child reported 4.4 GB "growth" for a 48 MB file under the unit tier's
 * `bun test` (a parent holding 1 GB → a 1 GB growth, reproduced in the image).
 * `clear_refs` 5 resets VmHWM to the current RSS. Elsewhere (macOS: not
 * inherited) ru_maxrss stands.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const PROC_STATUS = '/proc/self/status';
const resettablePeak = existsSync(PROC_STATUS);

/** This process's resident high-water mark (KiB) — since the last baseline on Linux. */
export function peakRssKiB(): number {
	if (!resettablePeak) return process.resourceUsage().maxRSS;
	const hwm = /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync(PROC_STATUS, 'utf8'));
	if (hwm === null) throw new Error('process_peak_rss: no VmHWM in /proc/self/status');
	return Number(hwm[1]);
}

/** The resident size NOW (KiB), after a full collection, the peak reset to it — the delta's baseline. */
export function baselineRssKiB(): number {
	Bun.gc(true);
	if (resettablePeak) writeFileSync('/proc/self/clear_refs', '5');
	return Math.floor(process.memoryUsage().rss / 1024);
}
