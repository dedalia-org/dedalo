/**
 * STAGING GARBAGE COLLECTION — the sweeper for abandoned upload artifacts.
 *
 * WHAT LEAKED. Chunk parts were unlinked ONLY inside a successful join. A user
 * who cancelled a transfer, lost the connection, or closed the tab left every
 * part already delivered parked in their staging dir forever — nothing anywhere
 * in `media/ingest/` collected them. A failed 4 GB upload leaked ~4 GB, and it
 * repeated every retry. (`deleteStagedFile` swept parts of the SAME NAME, but
 * only when the user explicitly removed a row that, for an aborted upload,
 * never existed.)
 *
 * THE RETENTION RULE — an upload is collectable when NOTHING has touched it for
 * STAGING_ORPHAN_TTL_MS (24 h), measured as the NEWEST mtime among the upload
 * directory and its parts, never per part. That distinction is the whole safety
 * argument: chunks arrive concurrently and out of order over hours on a slow
 * link, so part 0 of a live 30 GB transfer can be a day older than the transfer
 * itself — an age rule on individual parts would delete data still in flight.
 * A whole upload untouched for 24 h, by contrast, is dead by construction: the
 * client retries a stalled part 5 times at 5 s intervals and then fails the
 * transfer (`upload_transport.js` send_part_with_retry), so no live upload is
 * ever idle for hours.
 *
 * 24 h and not a config key on purpose: this is an internal GC detail, not an
 * institutional policy, and the value only has to be far larger than any
 * possible client-side stall — which it is by three orders of magnitude.
 *
 * WHERE IT RUNS (RCY-115 / RCX-091 / RCZ-031). Per (user, key_dir): on
 * `listStagedFilesAsync` and on a completed join — the caller's own tree, path rebuilt
 * through `stagingDir`, bounded by that user's staging ceilings (staging_quota.ts).
 * INSTALL-WIDE: {@link maybeSweepAllStaging} walks EVERY user's every key_dir, at
 * most once per {@link STAGING_SWEEP_INTERVAL_MS}, from a BACKGROUND TIMER
 * ({@link startStagingSweeper}, started at boot) — never on a request path, and
 * yielding the event loop between key_dirs: an install-wide walk inside whichever
 * upload or listing triggered it stalled every request of the process for its
 * duration (RCZ-031). So an abandoned transfer of a user who never comes back, or
 * of a key_dir nobody lists again, is collected too. The throttle is a FILE, not
 * process state: the mtime of `<staging base>/.last_sweep` — so two engine
 * instances on one media tree share it, and a restart does not reset it. Before
 * RCX-091 only the per-(user, key_dir) hooks existed, and a quarantined transfer
 * the error sentences said "the 24 h sweep" collects was collected only if that
 * same user re-listed that same key_dir. COMPLETED staged files are never collected (a curator's batch
 * may wait days for its import); their total is bounded per user by the staging
 * quota (staging_quota.ts) — with ONE exception:
 *
 * BY-REFERENCE IMAGES (RCY-023 review round 2, 2026-12-13). A picture uploaded to
 * be NAMED by a JSON request (`dd_identify_api` `image_ref`, the assistant's
 * `images[{key_dir, tmp_name}]`, media/ingest/staged_image.ts) is a query input:
 * nothing imports it, no UI lists it, nobody deletes it. Left to the rule above it
 * would sit in the user's staging forever and fill the quota real media uploads
 * share, until every upload is refused. So it lives only in the reserved key_dirs
 * {@link REFERENCE_IMAGE_KEY_DIRS} (the readers refuse any other), and a completed
 * file there EXPIRES {@link REFERENCE_IMAGE_TTL_MS} after it was staged (its mtime,
 * stamped with this server's clock — {@link stampReferenceImage}). From then the
 * readers refuse it, and the next sweep of that dir deletes it with its preview
 * thumbnail and display-name record. When the quota refuses an upload, the uploading
 * user's own expired pictures are swept and the quota is judged again
 * (`sweepReferenceImagesAsync` in upload.ts admitStagedIntake — so an expired picture
 * never refuses an upload), and the install-wide walk runs hourly in the background.
 * On an idle install an expired file may stay on disk until then; it counts against
 * nobody's upload. Not consumed on read: a request retried after a relogin names the
 * same bytes.
 */

import {
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
} from 'node:fs';
import { readdir, rm, rmdir, stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { reportDegraded } from '../../errors/swallow.ts';
import { sanitizeSegment, stagingBaseOf, stagingDir } from './add_file.ts';
import { forgetStagedDisplayName, pruneOrphanStagedNames } from './staged_name_record.ts';

/** How long an untouched in-flight upload survives before it is collected. */
export const STAGING_ORPHAN_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The staging dirs a by-reference image may live in (and the only ones its readers
 * accept): `assistant` (the assistant's attachments) and `identify` (object
 * identification by photograph).
 */
export const REFERENCE_IMAGE_KEY_DIRS: ReadonlySet<string> = new Set(['assistant', 'identify']);

/**
 * How long a by-reference image survives after it was staged. A query input is named
 * by the request that follows its upload within seconds; an hour covers a slow
 * retry. Not a config key, for the same reason as STAGING_ORPHAN_TTL_MS.
 */
export const REFERENCE_IMAGE_TTL_MS = 60 * 60 * 1000;

/** True when a staged file of `stagedAtMs` in a reference key_dir has outlived its lifetime. */
export function referenceImageExpired(stagedAtMs: number, now: number = Date.now()): boolean {
	return now - stagedAtMs > REFERENCE_IMAGE_TTL_MS;
}

/**
 * Stamp a just-staged file of a reference key_dir with THIS server's clock: the
 * lifetime is judged against `Date.now()`, and on network media (NFS/SMB) the file
 * server sets the mtime — a server clock an hour behind would expire every picture
 * on arrival. Best effort (a failed stamp leaves the file server's time).
 */
export function stampReferenceImage(dir: string, keyDir: string, name: string): void {
	if (!REFERENCE_IMAGE_KEY_DIRS.has(keyDir)) return;
	try {
		const at = new Date();
		utimesSync(resolve(dir, name), at, at);
	} catch {
		// the stamp is a refinement; the file is still read and swept by its own mtime
	}
}

/**
 * The preview-thumbnail subdirectory (staged_files.ts STAGED_THUMB_DIR — restated, not
 * imported: staged_files imports this module).
 */
const THUMB_DIR = 'thumbnail';

/**
 * Directory prefix for one logical upload's in-flight artifacts. The leading dot
 * keeps it out of `listStagedFilesAsync` (which skips dotfiles) and out of
 * `resolveStagedPath` (which only ever accepts `<key_dir>[/thumbnail]/<name>`).
 */
export const UPLOAD_DIR_PREFIX = '.up_';

/** Absolute path of one logical upload's artifact directory, confined to key_dir. */
export function uploadArtifactDir(
	userId: number,
	keyDir: string,
	uploadId: string,
	mediaRoot?: string,
): string {
	const dir = stagingDir(userId, keyDir, mediaRoot);
	// sanitizeSegment fail-closes on '', '.', '..', NUL, '/' and anything outside
	// [A-Za-z0-9_.-] — the upload id is validated far more strictly upstream
	// (upload.ts assertUploadId), this is the defense-in-depth twin.
	const name = sanitizeSegment(`${UPLOAD_DIR_PREFIX}${uploadId}`);
	const full = resolve(dir, name);
	if (!full.startsWith(dir + sep)) throw new Error('upload artifact dir escapes the staging dir');
	return full;
}

/** True for a leftover of the PRE-2026-08-03 flat layout (`<i>-<name>.blob`, `<name>.assembling`). */
function isLegacyArtifact(name: string): boolean {
	return name.endsWith('.blob') || name.endsWith('.assembling');
}

/**
 * The ACTIVITY stamp of an artifact: its own mtime, or — for an upload
 * directory — the NEWEST mtime among it and its parts. Anything unreadable
 * reports +Infinity, i.e. never collectable: the sweeper's failure mode must be
 * keeping data, never deleting it.
 */
function lastActivity(path: string): number {
	let newest: number;
	try {
		newest = statSync(path).mtimeMs;
	} catch {
		return Number.POSITIVE_INFINITY;
	}
	// A legacy flat artifact is a FILE: readdir fails on it and its own mtime is
	// the whole answer (reading the directory listing inside the same try would
	// have discarded it — and with it every legacy orphan).
	let entries: string[];
	try {
		entries = readdirSync(path);
	} catch {
		return newest;
	}
	for (const entry of entries) {
		try {
			newest = Math.max(newest, statSync(resolve(path, entry)).mtimeMs);
		} catch {
			// Raced with our own join unlinking a part — not an error.
		}
	}
	return newest;
}

/**
 * Remove every abandoned in-flight artifact under ONE user's key_dir. Returns
 * how many were removed. Completed staged files are never touched, and neither
 * is an upload whose newest artifact is younger than the TTL.
 *
 * Best effort by contract: it runs on the listing path, where a GC failure must
 * never turn into a failed render.
 */
function sweepStagedOrphans(
	userId: number,
	keyDir: string,
	mediaRoot?: string,
	now: number = Date.now(),
): number {
	const dir = existingStagingDir(userId, keyDir, mediaRoot);
	if (dir === null) return 0;
	let removed = 0;
	for (const entry of safeReaddir(dir)) removed += removeIfAbandoned(dir, entry, now);
	if (REFERENCE_IMAGE_KEY_DIRS.has(keyDir)) removed += sweepExpiredReferenceImages(dir, now);
	// The display-name records (staged_name_record.ts) follow the same rule as the
	// artifacts above: one belongs to ONE staged file, and is collectable once that
	// file is gone AND it has been untouched for the retention window. Normally
	// they are dropped with their file (by the ingest or by deleteStagedFile); this
	// is the backstop for a file removed by something that did neither.
	removed += pruneOrphanStagedNames(dir, now, STAGING_ORPHAN_TTL_MS);
	return removed;
}

/**
 * Collect the COMPLETED files of one reference key_dir past {@link REFERENCE_IMAGE_TTL_MS}
 * — each with its thumbnail and display-name record. Dot entries (in-flight uploads,
 * the name records) and directories are left to the rules above.
 */
function sweepExpiredReferenceImages(dir: string, now: number): number {
	let removed = 0;
	for (const entry of safeReaddir(dir)) removed += removeIfExpiredReference(dir, entry, now);
	return removed;
}

/** The user's staging dir for `keyDir` when it exists; null for a malformed key_dir or none. */
function existingStagingDir(userId: number, keyDir: string, mediaRoot?: string): string | null {
	let dir: string;
	try {
		dir = stagingDir(userId, keyDir, mediaRoot);
	} catch {
		return null; // a malformed key_dir is the caller's problem, not the sweeper's
	}
	return existsSync(dir) ? dir : null;
}

/** `entry` of `dir` as a contained absolute path, or null when it would escape. */
function containedEntry(dir: string, entry: string): string | null {
	const full = resolve(dir, entry);
	return full.startsWith(dir + sep) ? full : null;
}

/** Remove one abandoned in-flight artifact (past STAGING_ORPHAN_TTL_MS). 1 = removed. */
function removeIfAbandoned(dir: string, entry: string, now: number): number {
	if (!entry.startsWith(UPLOAD_DIR_PREFIX) && !isLegacyArtifact(entry)) return 0;
	const full = containedEntry(dir, entry);
	if (full === null || now - lastActivity(full) <= STAGING_ORPHAN_TTL_MS) return 0;
	try {
		rmSync(full, { recursive: true, force: true });
		return 1;
	} catch (error) {
		console.warn('[staging_gc] could not remove', entry, (error as Error).message);
		return 0;
	}
}

/** The staging time (mtime) of a regular file; null for anything else or a raced entry. */
function stagedAtOf(full: string): number | null {
	try {
		const info = statSync(full);
		return info.isFile() ? info.mtimeMs : null;
	} catch {
		return null; // raced with a reader or another sweep — keep, never guess
	}
}

/** The path of `entry` when it is a completed by-reference image past its lifetime; else null. */
function expiredReferencePath(dir: string, entry: string, now: number): string | null {
	if (entry.startsWith('.')) return null; // in-flight uploads, the name records
	const full = containedEntry(dir, entry);
	if (full === null) return null;
	const stagedAt = stagedAtOf(full);
	return stagedAt !== null && referenceImageExpired(stagedAt, now) ? full : null;
}

/** Remove one expired by-reference image with its thumbnail and name record. 1 = removed. */
function removeIfExpiredReference(dir: string, entry: string, now: number): number {
	const full = expiredReferencePath(dir, entry, now);
	if (full === null) return 0;
	try {
		rmSync(full, { force: true });
		rmSync(resolve(dir, THUMB_DIR, `${entry}.jpg`), { force: true });
		forgetStagedDisplayName(dir, entry);
		return 1;
	} catch (error) {
		console.warn('[staging_gc] could not remove', entry, (error as Error).message);
		return 0;
	}
}

/** Per-(userId, keyDir) throttle window for request-path staging sweeps (SEC7-034). */
const REQUEST_SWEEP_THROTTLE_MS = 30_000;
const REQUEST_SWEEP_MAX_ENTRIES = 1024;
const lastRequestSweepAt = new Map<string, number>();

function requestSweepKey(userId: number, keyDir: string): string {
	return `${userId}:${keyDir}`;
}

const FORCE_SWEEP_COOLDOWN_MS = 5_000;

/** The request sweep running now for a (user, keyDir): a forced caller the throttle stops waits for it. */
const requestSweepsInFlight = new Map<string, Promise<number>>();

function shouldRunRequestSweep(
	userId: number,
	keyDir: string,
	now: number,
	force = false,
): boolean {
	const key = requestSweepKey(userId, keyDir);
	const last = lastRequestSweepAt.get(key) ?? 0;
	const cooldown = force ? FORCE_SWEEP_COOLDOWN_MS : REQUEST_SWEEP_THROTTLE_MS;
	if (now - last < cooldown) return false;
	if (lastRequestSweepAt.size >= REQUEST_SWEEP_MAX_ENTRIES) {
		const oldest = lastRequestSweepAt.keys().next().value;
		if (oldest !== undefined) lastRequestSweepAt.delete(oldest);
	}
	lastRequestSweepAt.set(key, now);
	return true;
}

const ASYNC_SWEEP_YIELD_EVERY = 64;

async function safeReaddirAsync(dir: string): Promise<string[] | null> {
	try {
		return await readdir(dir);
	} catch {
		// swallow:probe directory vanished or unreadable; caller treats null as empty
		return null;
	}
}

async function statMtimeAsync(path: string): Promise<number | null> {
	try {
		return (await stat(path)).mtimeMs;
	} catch {
		// swallow:probe entry vanished or unreadable; caller keeps artifact safe
		return null;
	}
}

async function lastActivityAsync(path: string): Promise<number> {
	let newest = await statMtimeAsync(path);
	if (newest === null) return Number.POSITIVE_INFINITY;
	const entries = await safeReaddirAsync(path);
	if (entries === null) return newest;
	let seen = 0;
	for (const entry of entries) {
		if (++seen % ASYNC_SWEEP_YIELD_EVERY === 0) await yieldToLoop();
		const mtime = await statMtimeAsync(resolve(path, entry));
		if (mtime !== null) newest = Math.max(newest, mtime);
	}
	return newest;
}

async function removeIfAbandonedAsync(
	dir: string,
	entry: string,
	now: number,
): Promise<number | null> {
	if (!entry.startsWith(UPLOAD_DIR_PREFIX) && !isLegacyArtifact(entry)) return 0;
	const full = containedEntry(dir, entry);
	if (full === null || now - (await lastActivityAsync(full)) <= STAGING_ORPHAN_TTL_MS) return 0;
	try {
		await rm(full, { recursive: true, force: true });
		return 1;
	} catch (error) {
		reportDegraded('staging_gc', 'remove_abandoned_failed', error);
		return null;
	}
}

async function expiredReferencePathAsync(
	dir: string,
	entry: string,
	now: number,
): Promise<string | null> {
	if (entry.startsWith('.')) return null;
	const full = containedEntry(dir, entry);
	if (full === null) return null;
	const info = await stat(full).catch(() => {
		// swallow:probe entry vanished or unreadable; leave it for next sweep
		return null;
	});
	return info?.isFile() && referenceImageExpired(info.mtimeMs, now) ? full : null;
}

async function removeIfExpiredReferenceAsync(
	dir: string,
	entry: string,
	now: number,
): Promise<number | null> {
	const full = await expiredReferencePathAsync(dir, entry, now);
	if (full === null) return 0;
	try {
		await rm(full, { force: true });
		await rm(resolve(dir, THUMB_DIR, `${entry}.jpg`), { force: true });
		forgetStagedDisplayName(dir, entry);
		return 1;
	} catch (error) {
		reportDegraded('staging_gc', 'remove_reference_failed', error);
		return null;
	}
}

async function sweepEntriesAsync(
	entries: readonly string[],
	visit: (entry: string) => Promise<number | null>,
): Promise<number> {
	let removed = 0;
	let seen = 0;
	for (const entry of entries) {
		if (++seen % ASYNC_SWEEP_YIELD_EVERY === 0) await yieldToLoop();
		removed += (await visit(entry)) ?? 0;
	}
	return removed;
}

/**
 * Async, yielding, throttled variant of {@link sweepStagedOrphans} for request paths
 * (SEC7-034): uses `node:fs/promises`, yields every 64 entries, and runs at most once
 * per 30 s per (user, keyDir) — 5 s with `force`. A forced call the throttle stops waits
 * for the sweep still running, so when it answers that sweep's space is free (RDA-1619).
 * Answers what THIS call's sweep removed: 0 never means there was nothing to free.
 */
export async function sweepStagedOrphansAsync(
	userId: number,
	keyDir: string,
	mediaRoot?: string,
	now: number = Date.now(),
	force = false,
): Promise<number> {
	const dir = existingStagingDir(userId, keyDir, mediaRoot);
	if (dir === null) return 0;
	const key = requestSweepKey(userId, keyDir);
	if (!shouldRunRequestSweep(userId, keyDir, now, force)) {
		if (force) await requestSweepsInFlight.get(key);
		return 0;
	}
	const sweep = sweepStagingDirAsync(dir, keyDir, now);
	requestSweepsInFlight.set(key, sweep);
	try {
		return await sweep;
	} finally {
		if (requestSweepsInFlight.get(key) === sweep) requestSweepsInFlight.delete(key);
	}
}

/** One pass over one staging dir ({@link sweepStagedOrphansAsync} holds the throttle). */
async function sweepStagingDirAsync(dir: string, keyDir: string, now: number): Promise<number> {
	const entries = (await safeReaddirAsync(dir)) ?? [];
	let removed = await sweepEntriesAsync(entries, (entry) =>
		removeIfAbandonedAsync(dir, entry, now),
	);
	if (REFERENCE_IMAGE_KEY_DIRS.has(keyDir)) {
		removed += await sweepEntriesAsync(entries, (entry) =>
			removeIfExpiredReferenceAsync(dir, entry, now),
		);
	}
	return removed + pruneOrphanStagedNames(dir, now, STAGING_ORPHAN_TTL_MS);
}

/**
 * Async, yielding, throttled sweep of one user's expired by-reference images (SEC7-034).
 */
export async function sweepReferenceImagesAsync(
	userId: number,
	mediaRoot?: string,
	now: number = Date.now(),
	force = false,
): Promise<number> {
	let removed = 0;
	for (const keyDir of REFERENCE_IMAGE_KEY_DIRS) {
		removed += await sweepStagedOrphansAsync(userId, keyDir, mediaRoot, now, force);
	}
	return removed;
}

/**
 * Drop ONE logical upload's artifacts immediately — the explicit cancel that
 * backs `dd_utils_api::delete_uploaded_file` when the client passes an
 * `upload_id` (its Dropzone `removedfile` / transport `abort()` path). Returns
 * true when something was removed.
 *
 * This is the only way to free a cancelled transfer's bytes BEFORE the TTL; the
 * age sweep above is the backstop for a client that never gets to send it.
 */
export function cancelStagedUpload(
	userId: number,
	keyDir: string,
	uploadId: string,
	mediaRoot?: string,
): boolean {
	const dir = uploadArtifactDir(userId, keyDir, uploadId, mediaRoot);
	if (!existsSync(dir)) return false;
	rmSync(dir, { recursive: true, force: true });
	return true;
}

/** How often, at most, the install-wide sweep walks every user's staging tree. */
export const STAGING_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** The throttle file, beside the per-user dirs (a dotfile: never a user id). */
export const STAGING_SWEEP_STAMP = '.last_sweep';

/** `<media root>/<tmpSubdir>` — the base every user's staging dir lives under. */
export function stagingBase(mediaRoot?: string): string {
	return stagingBaseOf(mediaRoot); // confined (RCY-213) — one answer for every door
}

/**
 * Sweep every user's every key_dir — at most once per interval (RCY-115). Claims
 * the interval FIRST (the stamp's mtime moves to `now`), so two instances on one
 * tree do not both walk it; a lost race only means two walks, and a walk is
 * idempotent. Yields the event loop between key_dirs (RCZ-031): one user's
 * key_dir is bounded by their staging ceilings, the install is not. Returns how
 * many artifacts were removed (0 when throttled). Best effort: never rejects.
 */
export async function maybeSweepAllStaging(
	mediaRoot?: string,
	now: number = Date.now(),
): Promise<number> {
	try {
		const base = stagingBase(mediaRoot);
		if (!existsSync(base)) return 0;
		if (!claimSweepInterval(resolve(base, STAGING_SWEEP_STAMP), now)) return 0;
		return await sweepAllStaging(base, mediaRoot, now);
	} catch (error) {
		console.warn('[staging_gc] install-wide sweep failed:', (error as Error).message);
		return 0;
	}
}

/** How soon after boot the first install-wide sweep runs (not inside the boot itself). */
const FIRST_STAGING_SWEEP_DELAY_MS = 5 * 60 * 1000;

/** The background sweep's timers; null when not started (one per process). */
let stagingSweepTimers: {
	interval: ReturnType<typeof setInterval>;
	first: ReturnType<typeof setTimeout>;
} | null = null;

/** Test seams of the background sweep: the first tick's delay and the media root. */
export interface StagingSweeperOptions {
	readonly firstDelayMs?: number;
	readonly mediaRoot?: string;
}

/**
 * Start the install-wide staging sweep in the background (RCZ-031): five minutes
 * after boot, then every {@link STAGING_SWEEP_INTERVAL_MS} — the stamp file still
 * decides whether a tick walks, so instances sharing a tree share the interval.
 * Idempotent; the timers are `unref`'d so they never hold a draining process open.
 * The caller (`src/server.ts`) starts it only in a serving boot. `options` are the
 * gate's (media_staging_ledger_native): a serving boot passes none.
 */
export function startStagingSweeper(options: StagingSweeperOptions = {}): void {
	if (stagingSweepTimers !== null) return;
	const tick = (): void => {
		void maybeSweepAllStaging(options.mediaRoot).then((removed) => {
			if (removed > 0)
				console.log(`[staging_gc] install-wide sweep removed ${String(removed)} artifact(s).`);
		});
	};
	const interval = setInterval(tick, STAGING_SWEEP_INTERVAL_MS);
	interval.unref?.();
	const first = setTimeout(tick, options.firstDelayMs ?? FIRST_STAGING_SWEEP_DELAY_MS);
	first.unref?.();
	stagingSweepTimers = { interval, first };
}

/** Stop the background sweep — both timers (tests, and a shutdown that wants a quiet loop). */
export function stopStagingSweeper(): void {
	if (stagingSweepTimers === null) return;
	clearInterval(stagingSweepTimers.interval);
	clearTimeout(stagingSweepTimers.first);
	stagingSweepTimers = null;
}

/** True (and the stamp moved to `now`) when the last sweep is older than the interval. */
function claimSweepInterval(stamp: string, now: number): boolean {
	let last = 0;
	try {
		last = statSync(stamp).mtimeMs;
	} catch {
		closeSync(openSync(stamp, 'a')); // first sweep on this tree
	}
	if (now - last < STAGING_SWEEP_INTERVAL_MS) return false;
	const at = new Date(now);
	utimesSync(stamp, at, at);
	return true;
}

/** Walk `<base>/<user id>/<key_dir>` and sweep each — the user id re-parsed, never trusted. */
async function sweepAllStaging(
	base: string,
	mediaRoot: string | undefined,
	now: number,
): Promise<number> {
	let removed = 0;
	for (const userEntry of safeReaddir(base)) {
		const userId = Number(userEntry);
		if (!/^-?[1-9][0-9]*$/.test(userEntry) || !Number.isSafeInteger(userId)) continue;
		for (const keyDir of safeReaddir(resolve(base, userEntry))) {
			await yieldToLoop();
			removed += sweepStagedOrphans(userId, keyDir, mediaRoot, now);
			await removeStaleEmptyKeyDirAsync(resolve(base, userEntry, keyDir), now);
		}
	}
	return removed;
}

/** Remove an empty key_dir older than STAGING_ORPHAN_TTL_MS (async). */
async function removeStaleEmptyKeyDirAsync(path: string, now: number): Promise<void> {
	try {
		if ((await readdir(path)).length > 0) return;
		if (now - (await stat(path)).mtimeMs <= STAGING_ORPHAN_TTL_MS) return;
		await rmdir(path);
	} catch {
		// swallow:cleanup best-effort removal of empty stale staging dir
	}
}

/** Let queued requests run before the next key_dir. */
function yieldToLoop(): Promise<void> {
	return new Promise((done) => setImmediate(done));
}

/** readdir that answers [] for an unreadable or vanished directory. */
function safeReaddir(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

export const __test = { sweepStagedOrphans };
