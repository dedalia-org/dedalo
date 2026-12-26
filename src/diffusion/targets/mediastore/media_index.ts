/**
 * MEDIA_INDEX — native port of the old engine's publication-marker store
 * (oracle: v7_php_frozen/master_dedalo/diffusion/api/v1/lib/media_index.ts; S2-31/DEC-19
 * cutover blocker — record-delete propagation and media-index rebuild must
 * not depend on the decommission-bound old-engine socket).
 *
 * Filesystem allowlist of published media records ("publication markers").
 * The web server (Apache/Nginx) authorizes anonymous access to a media file
 * with a single stat() on a zero-byte marker keyed by the record the file
 * belongs to ({section_tipo}_{section_id}, parsed from the media file name).
 * This module is the ONLY writer of those markers; it mirrors the publication
 * state the diffusion module already owns (row existence in the target
 * MariaDB tables).
 *
 * Layout under DEDALO_MEDIA_PATH/.publication/:
 *   pub/{section_tipo}_{section_id}        union across all dbs/tables — the
 *                                          only path web servers test
 *   dbs/{db_name}/{table_name}/{key}       ground truth per publication target
 *   auth/{cookie_value}                    PHP-owned (login cookie markers),
 *                                          never touched here
 *   store_id.json                          THE STORE IDENTITY (RCZ-163): see
 *                                          below
 *
 * Semantics: a pub/ marker exists ⇔ the key exists in at least one
 * dbs/{db}/{table}/ dir. Appliers recompute that union from the full dir
 * state (never counters), so concurrent publish/unpublish stay idempotent.
 *
 * THE UNION LOCK (RCY-094/RCX-061). A recompute is a READ of every dbs/ dir then a
 * WRITE of pub/K — not atomic. Its callers hold only their own database's fence
 * (`sql:<db>`), and runners on two databases are two PROCESSES: X (db1) could read
 * Y's `dbs/db2/…/K`, Y unlink it and `pub/K`, and X write `pub/K` back — pub/K with no
 * dbs/ truth, an unpublished record's media served until the next reconcile. So every
 * union recompute runs under ONE cross-process lock: flock(2) on
 * `.publication/.union.lock` (core/files/atomic_json.ts holdFileLock — the kernel
 * drops it when its holder dies; not re-entrant, so in-process callers serialize on
 * it too), taken around an applyTableState batch's RECOMPUTES — one hold per window of
 * MEDIA_INDEX_UNION_WINDOW_KEYS keys, released between windows (RCZ-182: a reconcile apply's
 * 100k-key unpublish held it for minutes while every publish timed out). Each door writes
 * its own dbs/ markers BEFORE (and outside) the lock, then recomputes under it, so
 * the last recompute to run sees every dbs/ change that precedes it: pub/K ends
 * equal to the union — and a lock timeout leaves dbs/ right for the reconcile. A holder does only filesystem
 * work under it and never asks for a target lock, so a runner waiting for it while
 * holding `sql:<db>` closes no cycle. Waiting is bounded
 * (MEDIA_INDEX_UNION_LOCK_BOUND_MS) and then a typed diffusion.target_busy: the
 * publish writer logs it, the record-delete door keeps its unpublish pending.
 * A publish whose marker failed is fail-closed: the record is not publicly
 * visible until the next publish/reconcile/rebuild, and the publication itself
 * never fails for it (the writer logs — oracle index.ts:212-224). A WITHDRAWAL
 * whose marker failed is not: the media stays public, so the record-delete door
 * keeps that unpublish PENDING for the retry queue (delete_record.ts).
 *
 * DURABLE (core/files/durable.ts). A marker carries no bytes — its directory
 * entry IS the decision — so every door that creates or unlinks one adds the
 * directory to a DirectoryBarrier and flushes it ONCE before it answers (one
 * fsync per touched directory, not per marker): applyTableState before it
 * returns (the delete door flips dd1758 to 'unpublished' on that answer), the
 * reconcile apply and the rebuild's diff-sync before their unit commits. An
 * unlink a power cut takes back would otherwise bring `dbs/…/K` back, the boot
 * reconcile would re-derive `pub/K` from it, and a record the archive withdrew
 * would be publicly readable again with nothing left to retry it. The pub/
 * transition seam hears a flip only AFTER that flush, so no sink acts on a
 * decision a power cut can take back.
 *
 * AN I/O ERROR IS NEVER ABSENCE (RCY-250/RCX-211). Only ENOENT/ENOTDIR mean "not
 * there" (isAbsent). Any other errno from a readdir/access of the store — ESTALE,
 * EIO, EMFILE, EACCES on an NFS or external volume — ABORTS: the reconcile's diff
 * throws (nothing applied, the next period retries), the union recompute throws
 * (the publish writer logs it, the record-delete door keeps its unpublish PENDING —
 * D7), hasPubMarker throws (a copy round stops, nothing withdrawn). Reading a
 * transient failure as "nothing published there" would unlink live pub/ markers
 * and tell every copy host to delete its copies.
 *
 * THE STORE IDENTITY (RCZ-163). The writers create the store with a recursive mkdir, so
 * a publish while the media volume is unmounted builds a FRESH `.publication/` (and the
 * media root above it) on the bare mount point — a store that looks real to a check of
 * "pub/ is a directory" yet holds one record's markers. Its identity cannot be faked
 * that way: the store's first writer stamps `store_id.json` with a new random id
 * (origin `writer`, exclusive create), and media_copy's vanished-tree floor
 * (refuseVanishedStores) compares it with the id the work machine last saw
 * (its witness, under mediaCopyStateDir — another volume). A fabricated store carries
 * another id, so nothing is withdrawn or deleted on a copy host from it. A COMPLETE
 * rebuild (rebuildMediaIndexStore, no error) re-derives the whole store from the
 * publication databases, so it stamps a new id of origin `rebuild`, which the floor
 * adopts: the rebuild is the operator's door for a store deliberately replaced.
 *
 * When DEDALO_MEDIA_PATH is not configured every function is a no-op
 * (feature off). PHP glossary: get_base/make_key/apply_table_state/
 * reconcile/get_status/rebuild → markerStoreBase/makeMarkerKey/
 * applyTableState/reconcileMediaIndex/getMediaIndexStatus/rebuildMediaIndex.
 */

import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { config } from '../../../config/config.ts';
import {
	boundSqlTargetStatement,
	OPERATOR_FENCE_BOUND_MS,
	remainingFenceBudget,
	sqlTargetLockKey,
	withTargetLock,
	withTargetLocks,
} from '../../../core/diffusion_bridge/target_lock.ts';
import { DedaloError } from '../../../core/errors/index.ts';
import { holdFileLock } from '../../../core/files/atomic_json.ts';
import {
	DirectoryBarrier,
	isNoHardLinkError,
	syncCreatedLevels,
} from '../../../core/files/durable.ts';
import { syncPathAsync } from '../../../core/files/durable_async.ts';
import { isTempSibling, tempPathFor } from '../../../core/files/temp_path.ts';
import { assertMediaMounted } from '../../../core/media/mounted_tree.ts';
import { countRegularFilesBounded, MARKER_COUNT_CAP } from '../../../core/media/protection.ts';
import { assertTestMediaRoot } from '../../../core/media/test_media_root.ts';
import { escapeSqlIdentifier } from '../../plan/identifier.ts';
import { reportFailureText } from '../../report_line.ts';
import { getTargetPool, isMissingDatabaseError, isMissingTableError } from '../mariadb/db.ts';
import { emitPubTransition } from './pub_transitions.ts';

// {section_tipo}_{section_id} — tipos are strictly alphanumeric (rsc167, oh21…)
const KEY_REGEX = /^[a-z0-9]+_[0-9]+$/i;

// database/table names become directory names: stay strict
const NAME_REGEX = /^[A-Za-z0-9_.-]+$/;

// Per-key mutation chains: serialize marker updates for the same key inside this
// process. Since RCY-094 every batch runs under THE UNION LOCK (header), which already
// serializes them across and within processes; the chain is kept as the in-process
// ordering of same-key ops should a caller ever run outside a batch.
// NOT request state (module_state rule): a pure serialization primitive whose
// entries are deleted as soon as their chain drains.
const keyLocks = new Map<string, Promise<void>>();

/** Test seam: override the store base (a scratch temp dir) — null restores
 * the config resolution. Guarded to tmp-ish paths so a test can never point
 * the writer at a real media tree. */
let baseOverrideForTests: string | null = null;
export function overrideMediaIndexBaseForTests(base: string | null): void {
	if (base !== null && !/\/(tmp|T)\//.test(base) && !base.startsWith('/tmp')) {
		throw new Error('overrideMediaIndexBaseForTests only accepts temp-dir paths');
	}
	baseOverrideForTests = base;
}

/**
 * markerStoreBase (oracle get_base): the store base dir from the media root.
 * Returns null when unset (feature disabled).
 */
export function markerStoreBase(): string | null {
	// The override is a STORE base, not a media root (a tmp dir standing in for
	// `<root>/.publication`), and its own tmp-only guard above already keeps it off
	// a real tree — so it short-circuits before the media-root guard.
	if (baseOverrideForTests !== null) return baseOverrideForTests;
	const mediaPath = config.media.rootPath;
	if (mediaPath === null || !path.isAbsolute(mediaPath)) {
		return null;
	}
	// A ROOT RESOLVER: this module WRITES the publication marker store inside the
	// media tree without going through path.ts, so the test-media guard sits here
	// too (inert outside the test seam — core/media/test_media_root.ts).
	assertTestMediaRoot(mediaPath, 'media_index.markerStoreBase');
	return path.join(mediaPath, '.publication');
}

/** The store's one creating call: a directory of `.publication`, never on an unmounted volume. */
async function makeStoreDir(dir: string): Promise<string | undefined> {
	assertMediaMounted(dir);
	return fs.mkdir(dir, { recursive: true });
}

/**
 * makeMarkerKey (oracle make_key): builds and validates the marker key for a
 * record. Returns null on invalid input (logged by callers as a skip, never
 * a throw).
 */
export function makeMarkerKey(sectionTipo: string, sectionId: string | number): string | null {
	const key = `${sectionTipo}_${sectionId}`;
	return KEY_REGEX.test(key) ? key : null;
}

/**
 * Whether `pub/<key>` exists NOW — the gate's own decision, read at the instant a
 * copy unit is about to put (media_copy_apply.ts, decision M4). False when the
 * store is off or the key is outside the grammar; THROWS when the store cannot be
 * read (an I/O error is never "unpublished": its caller would withdraw the key).
 */
export async function hasPubMarker(key: string): Promise<boolean> {
	const base = markerStoreBase();
	if (base === null || !KEY_REGEX.test(key)) return false;
	return fileExists(path.join(base, 'pub', key));
}

/** The union lock's file, beside pub/ and dbs/ (dot-named: never a marker key, never served). */
const UNION_LOCK_FILE = '.union.lock';

/** How long a batch waits for the union lock another process (or batch) holds. */
export const MEDIA_INDEX_UNION_LOCK_BOUND_MS = 30_000;

/**
 * THE HOLD IS BOUNDED BY WEIGHT, NOT BY CALLER (RCZ-182): a batch recomputes at most this
 * many keys per union-lock acquisition, then releases it and yields one poll interval, so a
 * waiter (a runner's one-record publish, an editor's record delete) takes it between windows
 * instead of timing out behind a reconcile apply's 100k-key unpublish. Measured ~0.7 ms a key
 * on a local disk: a window holds well under a second against the 30 s bound. Safe to split
 * for the reason a timeout is: each key's recompute is independent and reads dbs/ under the
 * lock.
 */
export const MEDIA_INDEX_UNION_WINDOW_KEYS = 500;
let unionWindowOverrideForTests: number | null = null;
/** Test seam: a smaller window, so a gate measures the hand-over without 100k keys. */
export function overrideMediaIndexUnionWindowForTests(keys: number | null): void {
	unionWindowOverrideForTests = keys;
}

/**
 * @internal TEST SEAM (named exemption, DEC-12): the union-lock wait, so a gate
 * proves the timeout path in milliseconds (media_index_union_race_native). Null
 * restores MEDIA_INDEX_UNION_LOCK_BOUND_MS.
 */
let unionLockBoundOverrideForTests: number | null = null;
export function overrideMediaIndexUnionLockBoundForTests(boundMs: number | null): void {
	if (boundMs !== null && !(Number.isInteger(boundMs) && boundMs > 0)) {
		throw new DedaloError('internal.invariant', {
			message: 'overrideMediaIndexUnionLockBoundForTests takes a positive integer (ms) or null',
		});
	}
	unionLockBoundOverrideForTests = boundMs;
}

/** Poll backoff while the union lock is held elsewhere: 1 ms doubling to this. */
const UNION_LOCK_POLL_MAX_MS = 50;

/**
 * Run `work` holding THE UNION LOCK (see the header). One non-blocking flock attempt
 * per poll (the wait yields the event loop), bounded; the lock is released on resolve
 * AND reject. Creates `.publication/` when absent (touchMarker would, a moment later).
 */
async function withUnionLock<T>(base: string, work: () => Promise<T>): Promise<T> {
	await makeStoreDir(base);
	const lockPath = path.join(base, UNION_LOCK_FILE);
	const boundMs = unionLockBoundOverrideForTests ?? MEDIA_INDEX_UNION_LOCK_BOUND_MS;
	const deadline = Date.now() + boundMs;
	for (let pause = 1; ; pause = Math.min(pause * 2, UNION_LOCK_POLL_MAX_MS)) {
		const held = holdFileLock(lockPath);
		if (held !== null) {
			try {
				await ensureMarkerStoreIdentity(base);
				return await work();
			} finally {
				held.release();
			}
		}
		if (Date.now() >= deadline) {
			throw new DedaloError('diffusion.target_busy', {
				message: `media_index: the pub/ union lock (${lockPath}) stayed held past ${boundMs} ms — dbs/ written, pub/ heals on the next reconcile`,
			});
		}
		await Bun.sleep(pause);
	}
}

/** The store identity file (header: THE STORE IDENTITY). */
export const MARKER_STORE_ID_FILE = 'store_id.json';

/** Who stamped a store's identity: its first writer, or a complete rebuild (adopted by the floor). */
export interface MarkerStoreIdentity {
	id: string;
	origin: 'writer' | 'rebuild';
}

function parseStoreIdentity(text: string): MarkerStoreIdentity | null {
	try {
		const value = JSON.parse(text) as Partial<MarkerStoreIdentity> | null;
		if (typeof value?.id !== 'string' || value.id === '') return null;
		if (value.origin !== 'writer' && value.origin !== 'rebuild') return null;
		return { id: value.id, origin: value.origin };
	} catch {
		return null;
	}
}

/**
 * The store's identity, or null when it has none (a store older than RCZ-163, or a torn /
 * foreign file — never adopted). Absent only on ENOENT/ENOTDIR; any other errno throws.
 */
export async function readMarkerStoreIdentity(base: string): Promise<MarkerStoreIdentity | null> {
	try {
		return parseStoreIdentity(await fs.readFile(path.join(base, MARKER_STORE_ID_FILE), 'utf8'));
	} catch (error) {
		if (isAbsent(error)) return null;
		throw error;
	}
}

/**
 * Write `identity` to a temp sibling, fsynced, for a link / rename into place. The name is a
 * recognised temp sibling (temp_path.ts), so one a crash left is found and swept
 * (sweepStaleIdentityTemps).
 */
async function stagedIdentity(base: string, identity: MarkerStoreIdentity): Promise<string> {
	const tmp = tempPathFor(path.join(base, MARKER_STORE_ID_FILE));
	const handle = await fs.open(tmp, 'wx', 0o644);
	try {
		await handle.writeFile(`${JSON.stringify(identity)}\n`);
		await handle.sync();
	} finally {
		await handle.close();
	}
	return tmp;
}

/**
 * Stamp the store's identity when it has none — origin `writer`, never a torn file: a complete
 * temp file, hard-linked into place, EXCLUSIVE (EEXIST = another writer was first). A media
 * volume with no hard links (exFAT, some network shares) checks and renames instead — safe
 * because every writer runs this UNDER THE UNION LOCK (withUnionLock).
 */
async function ensureMarkerStoreIdentity(base: string): Promise<void> {
	if (existsSync(path.join(base, MARKER_STORE_ID_FILE))) return;
	const tmp = await stagedIdentity(base, { id: crypto.randomUUID(), origin: 'writer' });
	try {
		await placeIdentity(tmp, path.join(base, MARKER_STORE_ID_FILE));
		await syncPathAsync(base, true);
	} finally {
		await fs.rm(tmp, { force: true });
	}
}

/** `tmp` as `target` unless something is there already. */
async function placeIdentity(tmp: string, target: string): Promise<void> {
	try {
		await fs.link(tmp, target);
	} catch (error) {
		// swallow:probe EEXIST is the answer: an identity is already there and stands
		if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') return;
		if (!isNoHardLinkError(error)) throw error;
		if (!existsSync(target)) await fs.rename(tmp, target);
	}
}

/**
 * A staging temp lives milliseconds; one older than this was left by a crashed writer. The
 * age gate makes the sweep safe beside a writer staging right now (no lock needed).
 */
const STALE_IDENTITY_TEMP_MS = 10 * 60_000;

/** Remove the identity staging temps a crash left (review of RCZ-163: never swept before). */
async function sweepStaleIdentityTemps(base: string): Promise<void> {
	const prefix = `${MARKER_STORE_ID_FILE}.`;
	for (const name of await fs.readdir(base)) {
		if (!name.startsWith(prefix) || !isTempSibling(name)) continue;
		const stat = await fs.lstat(path.join(base, name)).catch(() => null);
		if (stat !== null && Date.now() - stat.mtimeMs > STALE_IDENTITY_TEMP_MS) {
			await fs.rm(path.join(base, name), { force: true });
		}
	}
}

/** A COMPLETE rebuild re-stamps the store: a new id of origin `rebuild` (header). */
async function stampRebuiltStoreIdentity(base: string): Promise<void> {
	await makeStoreDir(base);
	await sweepStaleIdentityTemps(base);
	const tmp = await stagedIdentity(base, { id: crypto.randomUUID(), origin: 'rebuild' });
	try {
		await fs.rename(tmp, path.join(base, MARKER_STORE_ID_FILE));
	} finally {
		await fs.rm(tmp, { force: true });
	}
	await syncPathAsync(base, true);
}

/** Chains fn onto the per-key mutation queue (oracle with_key_lock). */
async function withKeyLock(key: string, fn: () => Promise<void>): Promise<void> {
	const prev = keyLocks.get(key) ?? Promise.resolve();
	const next = prev.then(fn, fn);
	keyLocks.set(key, next);
	try {
		await next;
	} finally {
		if (keyLocks.get(key) === next) {
			keyLocks.delete(key);
		}
	}
}

/**
 * Creates a zero-byte marker (parent levels included), durable at `barrier`'s
 * flush: its directory — and the parent of every level mkdir created — joins it.
 */
async function touchMarker(filePath: string, barrier: DirectoryBarrier): Promise<void> {
	const dir = path.dirname(filePath);
	syncCreatedLevels(dir, await makeStoreDir(dir), barrier);
	await fs.writeFile(filePath, '');
	barrier.add(dir);
}

/**
 * Removes a marker, tolerating ENOENT, its absence durable at `barrier`'s flush.
 * An ABSENT marker's directory joins the barrier too: another door may have
 * unlinked it and not flushed yet, and this door's answer must not outrun that.
 */
async function unlinkMarker(filePath: string, barrier: DirectoryBarrier): Promise<void> {
	const dir = path.dirname(filePath);
	try {
		await fs.unlink(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
		if (!existsSync(dir)) return; // no directory: nothing was ever there to take back
	}
	barrier.add(dir);
}

/** A pub/ decision that flipped, told to the transition seam once the barrier flushed. */
interface PubFlip {
	key: string;
}

/**
 * Tell the seam every flip, AFTER the flush that made it durable. The value is
 * READ BACK now, not remembered: two doors flipping one key on different
 * databases (each under its own `sql:<db>` lock) flush and emit in either
 * order, and the last emitter states what `pub/` holds — never a stale flip.
 * A read-back that FAILS (existsSync answers false on any error) announces
 * "unpublished" on purpose — the one place an I/O error may read as absence: it
 * destroys nothing here (a copy host's `mark false`, which the next copy plan
 * re-grants from a readable pub/), and an unpublish must never fail open.
 */
function emitFlips(base: string, flips: readonly PubFlip[]): void {
	for (const { key } of flips) emitPubTransition(key, existsSync(path.join(base, 'pub', key)));
}

/** The errno codes that mean "not there"; every other one is a failure (see the header). */
function isAbsent(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Whether `filePath` exists: absent → false, any other failure THROWS (never "absent"). */
async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch (error) {
		if (isAbsent(error)) return false;
		throw error;
	}
}

/** A directory's entries: absent → [], any other failure THROWS (never "empty"). */
async function readdirOrEmpty(dir: string): Promise<string[]> {
	try {
		return await fs.readdir(dir);
	} catch (error) {
		if (isAbsent(error)) return [];
		throw error;
	}
}

/**
 * Derives pub/{key} from the full dbs/<db>/<table>/{key} state (its change joins
 * `barrier`). Answers the flip when the gate's decision changed, else null.
 */
async function recomputeUnion(
	base: string,
	key: string,
	barrier: DirectoryBarrier,
): Promise<PubFlip | null> {
	const dbsDir = path.join(base, 'dbs');
	let published = false;

	outer: for (const dbName of await readdirOrEmpty(dbsDir)) {
		for (const tableName of await readdirOrEmpty(path.join(dbsDir, dbName))) {
			if (await fileExists(path.join(dbsDir, dbName, tableName, key))) {
				published = true;
				break outer;
			}
		}
	}

	const pubMarker = path.join(base, 'pub', key);
	const wasPublished = await fileExists(pubMarker);
	if (published) {
		await touchMarker(pubMarker, barrier);
	} else {
		await unlinkMarker(pubMarker, barrier);
	}
	// The gate's decision flipped: the caller tells the copy worker once it is
	// durable (best-effort seam, pub_transitions.ts). An unchanged decision is silent.
	return wasPublished === published ? null : { key };
}

/**
 * applyTableState (oracle apply_table_state): mirrors one publication write
 * into the marker store — publishedIds gain a marker in dbs/{db}/{table}/,
 * unpublishedIds lose it, and the pub/ union is recomputed per touched key.
 *
 * Never throws on per-key problems: invalid keys are skipped (returned in
 * the skipped list) so a single odd record cannot abort a diffusion. A
 * filesystem failure throws: the publish writer logs it (never failing the
 * publication), the record-delete door keeps its unpublish pending.
 *
 * Each key's OWN dbs/ marker is written first, outside THE UNION LOCK; the pub/
 * recomputes then run under it (header). Waiting past
 * MEDIA_INDEX_UNION_LOCK_BOUND_MS throws diffusion.target_busy with the dbs/ truth
 * already landed and NO pub/ recompute done — the periodic reconcile (which diffs
 * pub/ against dbs/) heals the union; before, a timeout skipped the dbs/ marker
 * too and no reconcile could ever see the debt (review 2026-12-11). Safe to split:
 * every recompute follows its own dbs/ write and reads the dbs/ state under the
 * lock, so the last recompute of a key sees every write before it.
 *
 * DURABLE when it returns: every marker it created or unlinked — `dbs/` and
 * `pub/` — is flushed through ONE DirectoryBarrier before the answer, and the
 * pub/ flips are told to the seam only after that flush.
 */
export async function applyTableState(
	databaseName: string,
	tableName: string,
	sectionTipo: string,
	publishedIds: (string | number)[],
	unpublishedIds: (string | number)[],
): Promise<{ applied: number; skipped: string[] }> {
	const base = markerStoreBase();
	if (base === null) {
		return { applied: 0, skipped: [] };
	}
	if (!NAME_REGEX.test(databaseName) || !NAME_REGEX.test(tableName)) {
		return { applied: 0, skipped: [`invalid db/table name: ${databaseName}.${tableName}`] };
	}
	// Scratch-surface guard (the test law: DB writes in tests only on scratch
	// surfaces): `dedalo_ts_*` tables are scratch by convention — their rows
	// must NEVER widen the PRODUCTION media allowlist (markers only ever widen
	// access). The integration writer/delete gates run real scratch upserts;
	// without this guard they would mint real pub/ markers for real tipos.
	if (tableName.startsWith('dedalo_ts_')) {
		return { applied: 0, skipped: [] };
	}
	assertMediaMounted(base); // a marker laid or withdrawn on the bare mount point is lost at the remount

	const tableDir = path.join(base, 'dbs', databaseName, tableName);
	const skipped: string[] = [];

	const ops: Array<{ key: string; publish: boolean }> = [];
	for (const id of publishedIds) {
		const key = makeMarkerKey(sectionTipo, id);
		if (key === null) {
			skipped.push(`${sectionTipo}_${id}`);
			continue;
		}
		ops.push({ key, publish: true });
	}
	for (const id of unpublishedIds) {
		const key = makeMarkerKey(sectionTipo, id);
		if (key === null) {
			skipped.push(`${sectionTipo}_${id}`);
			continue;
		}
		ops.push({ key, publish: false });
	}

	const barrier = new DirectoryBarrier();
	const flips: PubFlip[] = [];
	const progress = { applied: 0 };
	try {
		if (ops.length > 0) {
			await writeOwnMarkers(tableDir, ops, barrier);
			await recomputeInWindows(base, ops, { barrier, flips, progress });
		}
	} finally {
		// What landed before a failure is made durable and told too: a retry finds
		// pub/ already flipped and would never tell the seam again.
		barrier.flush();
		emitFlips(base, flips);
	}

	return { applied: progress.applied, skipped };
}

/** recomputeUnions, one union-lock hold per MEDIA_INDEX_UNION_WINDOW_KEYS keys (RCZ-182). */
async function recomputeInWindows(
	base: string,
	ops: readonly { key: string; publish: boolean }[],
	into: { barrier: DirectoryBarrier; flips: PubFlip[]; progress: { applied: number } },
): Promise<void> {
	const window = unionWindowOverrideForTests ?? MEDIA_INDEX_UNION_WINDOW_KEYS;
	for (let start = 0; start < ops.length; start += window) {
		// a yield of one full poll interval: a waiter's next attempt lands while it is free
		if (start > 0) await Bun.sleep(UNION_LOCK_POLL_MAX_MS + 10);
		await withUnionLock(base, () => recomputeUnions(base, ops.slice(start, start + window), into));
	}
}

/**
 * One batch's OWN dbs/<db>/<table>/ markers, in order, each under its key lock —
 * outside the union lock (applyTableState), so a union-lock timeout still leaves
 * the dbs/ truth the reconcile heals pub/ from.
 */
async function writeOwnMarkers(
	tableDir: string,
	ops: readonly { key: string; publish: boolean }[],
	barrier: DirectoryBarrier,
): Promise<void> {
	for (const op of ops) {
		await withKeyLock(op.key, async () => {
			const marker = path.join(tableDir, op.key);
			if (op.publish) await touchMarker(marker, barrier);
			else await unlinkMarker(marker, barrier);
		});
	}
}

/**
 * One batch's pub/ union recomputes, in order, under the caller's union lock
 * (flips collected, `applied` counted as each key lands — what landed before a
 * failure is still flushed and told).
 */
async function recomputeUnions(
	base: string,
	ops: readonly { key: string; publish: boolean }[],
	into: { barrier: DirectoryBarrier; flips: PubFlip[]; progress: { applied: number } },
): Promise<void> {
	const { barrier, flips, progress } = into;
	for (const op of ops) {
		await withKeyLock(op.key, async () => {
			const flip = await recomputeUnion(base, op.key, barrier);
			if (flip !== null) flips.push(flip);
		});
		progress.applied++;
	}
}

/**
 * diffMediaIndex — the READ half of the reconcile: which pub/ markers the
 * dbs/ ground truth says are missing, and which are stray. Pure filesystem
 * read, no SQL, writes nothing — the dry run every door (boot, widget, CLI)
 * reports from. Null when the store is off.
 */
export async function diffMediaIndex(): Promise<{ toAdd: string[]; toRemove: string[] } | null> {
	const base = markerStoreBase();
	if (base === null) {
		return null;
	}
	// the read half every door reports from: a bare mount point is not an empty, in-sync store
	assertMediaMounted(base);

	// collect every key present under dbs/<db>/<table>/
	// (an unreadable dir THROWS — nothing is diffed, so nothing is applied: the header)
	const truth = new Set<string>();
	const dbsDir = path.join(base, 'dbs');
	for (const dbName of await readdirOrEmpty(dbsDir)) {
		for (const tableName of await readdirOrEmpty(path.join(dbsDir, dbName))) {
			for (const key of await readdirOrEmpty(path.join(dbsDir, dbName, tableName))) {
				if (KEY_REGEX.test(key)) truth.add(key);
			}
		}
	}

	// current pub/ state
	const current = await readdirOrEmpty(path.join(base, 'pub'));

	const currentSet = new Set(current);
	const toAdd = [...truth].filter((key) => !currentSet.has(key)).sort();
	const toRemove = current.filter((key) => !truth.has(key)).sort();
	return { toAdd, toRemove };
}

/** Most rounds the fenced apply re-runs because a database appeared during it. */
const MEDIA_INDEX_FENCE_ROUNDS = 5;

/**
 * How long ONE reconcile — or ONE rebuild, its closing reconcile included —
 * waits IN TOTAL for publication targets other writers hold. The multi-target
 * fence holds nothing while it waits (withTargetLocks is all-or-none), so the
 * bound costs nobody but the door: it ends a wait that needs every marker
 * database free at one instant, and the rebuild request that runs it. Spent ⇒
 * the reconcile is DEFERRED (nothing applied, the busy target named), the
 * rebuild reports what it could not resync.
 */
export const MEDIA_INDEX_FENCE_BOUND_MS = OPERATOR_FENCE_BOUND_MS;

/**
 * @internal TEST SEAM (named exemption, DEC-12): the DEFAULT budget of a
 * reconcile that names none (the registry's run, so the scheduler's) — null
 * restores MEDIA_INDEX_FENCE_BOUND_MS. Only a gate moves it, to defer a
 * scheduled run in milliseconds instead of two minutes
 * (reconcile_scheduler_native). An explicit `boundMs` still wins.
 */
let fenceBoundOverrideForTests: number | null = null;
export function overrideMediaIndexFenceBoundForTests(boundMs: number | null): void {
	if (boundMs !== null && !(Number.isInteger(boundMs) && boundMs > 0)) {
		throw new DedaloError('internal.invariant', {
			message: 'overrideMediaIndexFenceBoundForTests takes a positive integer (ms) or null',
		});
	}
	fenceBoundOverrideForTests = boundMs;
}

/**
 * A reconcile's outcome: healed (what the apply touched), or DEFERRED — the
 * budget ran out with `busy_target` held by a writer, and nothing was applied.
 */
export type MediaIndexReconcileOutcome =
	| { added: number; removed: number; deferred?: undefined }
	| { deferred: { busy_target: string } };

export interface MediaIndexFenceOptions {
	/** Total fence-wait budget (ms); default MEDIA_INDEX_FENCE_BOUND_MS. */
	boundMs?: number;
}

/** The databases with a `dbs/<db>` subtree now (the marker writers to hold off). */
async function listMarkerDatabases(base: string): Promise<string[]> {
	return readdirOrEmpty(path.join(base, 'dbs'));
}

/**
 * reconcileMediaIndex (oracle reconcile): rebuilds pub/ from the dbs/ ground
 * truth (pure filesystem diff, diffMediaIndex above, then applied). Run by the
 * `media_index` registry definition at boot and on its period, to heal drift
 * from crashes between SQL commit and marker apply — that run probes UNFENCED
 * first and calls this door only on drift (diffusion/api/reconcile.ts
 * runMediaIndexReconcile). Cheap: two directory walks, no SQL on the target.
 *
 * THE ONE APPLY DOOR, FENCED (DIFF-2, WC-2026-09-30-diffusion-target-fence).
 * A batch writing `dbs/<db>/…/K` then `pub/K` holds `sql:<db>`; the diff reads
 * dbs/ first and pub/ second, so a marker pair landing between the two reads
 * would be classed stray and unlinked (a just-published record's media 404s).
 * So the diff runs under the fence of every database with a `dbs/` subtree —
 * and since that set cannot be known before the locks are held, the apply
 * CHECKS BEFORE IT WRITES: after the diff it re-lists dbs/, and a database it
 * did not hold (a FIRST publication, whose writer was never held off) voids
 * the round — nothing is touched or unlinked — and the next round holds that
 * database too. A writer that creates its subtree only after the re-list wrote
 * nothing the diff read (its pub/ marker follows its dbs/ one), so the round
 * that ends with no new database is exact and is the only one applied.
 * Bounded (a store that keeps growing names more databases than any install
 * has): the typed internal.invariant. This is the ONLY exported apply: the
 * boot registry definition, the media_control widget (through the
 * core/diffusion_bridge seam) and the rebuild all come through it.
 *
 * THE WAIT HOLDS NOTHING AND ENDS: the databases are taken all or none
 * (withTargetLocks), so a busy one never keeps a free one locked — a runner or
 * an unpublish on A is never held off because B's writer is busy — and the
 * whole reconcile shares ONE budget (`boundMs`). Spent ⇒ DEFERRED, nothing
 * applied, the target that held it off named.
 */
export async function reconcileMediaIndex(
	options: MediaIndexFenceOptions = {},
): Promise<MediaIndexReconcileOutcome | null> {
	const base = markerStoreBase();
	if (base === null) return null;
	const deadline =
		Date.now() + (options.boundMs ?? fenceBoundOverrideForTests ?? MEDIA_INDEX_FENCE_BOUND_MS);
	const held = new Set(await listMarkerDatabases(base));
	for (let round = 1; ; round++) {
		type Round =
			| { grown: string[]; healed?: undefined }
			| { grown?: undefined; healed: { added: number; removed: number } }
			| null;
		const fenced = await withTargetLocks(
			[...held].map(sqlTargetLockKey),
			async (): Promise<Round> => {
				const diff = await diffMediaIndex();
				if (diff === null) return null;
				const grown = (await listMarkerDatabases(base)).filter((database) => !held.has(database));
				// A database nobody held: the diff may have read half of its writer's
				// pair — apply NOTHING of it.
				if (grown.length > 0) return { grown };
				const pubDir = path.join(base, 'pub');
				const barrier = new DirectoryBarrier();
				for (const key of diff.toAdd) await touchMarker(path.join(pubDir, key), barrier);
				for (const key of diff.toRemove) await unlinkMarker(path.join(pubDir, key), barrier);
				barrier.flush();
				emitFlips(
					base,
					[...diff.toAdd, ...diff.toRemove].map((key) => ({ key })),
				);
				return { healed: { added: diff.toAdd.length, removed: diff.toRemove.length } };
			},
			{ mode: remainingFenceBudget(deadline) },
		);
		if (!fenced.acquired) return { deferred: { busy_target: fenced.busyKey } };
		const outcome = fenced.value;
		if (outcome === null) return null;
		if (outcome.healed !== undefined) return outcome.healed;
		if (round >= MEDIA_INDEX_FENCE_ROUNDS) {
			throw new DedaloError('internal.invariant', {
				message: `media_index reconcile: new publication databases kept appearing under the fence (${outcome.grown.join(', ')}) after ${round} rounds`,
			});
		}
		for (const database of outcome.grown) held.add(database);
	}
}

/**
 * getMediaIndexStatus (oracle get_status): lightweight inspection of the
 * marker store for the maintenance UI (media_control widget). Read-only. The two marker
 * counts stop at MARKER_COUNT_CAP and say so (`…_capped`: "the cap or more", RDA-1233):
 * `pub/` holds one file per published record.
 */
export async function getMediaIndexStatus(): Promise<{
	enabled: boolean;
	base: string | null;
	pub_markers: number;
	pub_markers_capped: boolean;
	auth_markers: number;
	auth_markers_capped: boolean;
	databases: string[];
}> {
	const base = markerStoreBase();
	if (base === null) {
		return {
			enabled: false,
			base: null,
			pub_markers: 0,
			pub_markers_capped: false,
			auth_markers: 0,
			auth_markers_capped: false,
			databases: [],
		};
	}

	const pub = await countMarkers(path.join(base, 'pub'));
	const auth = await countMarkers(path.join(base, 'auth'));
	const databases = await readdirOrEmpty(path.join(base, 'dbs'));

	return {
		enabled: true,
		base,
		pub_markers: pub.count,
		pub_markers_capped: pub.capped,
		auth_markers: auth.count,
		auth_markers_capped: auth.capped,
		databases,
	};
}

/** The markers of `dir`, bounded: absent → 0; one that cannot be listed THROWS (never "empty"). */
async function countMarkers(dir: string): Promise<{ count: number; capped: boolean }> {
	const counted = countRegularFilesBounded(dir, MARKER_COUNT_CAP);
	if (typeof counted !== 'string') return counted;
	// the full listing is the error's own voice: an absent folder is empty, any other errno throws
	return { count: (await readdirOrEmpty(dir)).length, capped: false };
}

export interface RebuildTarget {
	database_name: string;
	table_name: string;
	section_tipo: string;
}

/**
 * validateRebuildTargets (oracle validate_rebuild_targets): manual validation.
 * Error message or null. An empty array is valid: it means "no publication
 * targets in the ontology" and rebuild clears the store accordingly.
 */
export function validateRebuildTargets(targets: unknown): string | null {
	if (!Array.isArray(targets)) {
		return 'Missing targets array';
	}
	for (const target of targets) {
		if (typeof target !== 'object' || target === null) {
			return 'Invalid target: not an object';
		}
		const t = target as Partial<RebuildTarget>;
		if (typeof t.database_name !== 'string' || !NAME_REGEX.test(t.database_name)) {
			return 'Invalid target: missing database_name';
		}
		if (typeof t.table_name !== 'string' || !NAME_REGEX.test(t.table_name)) {
			return 'Invalid target: missing table_name';
		}
		if (typeof t.section_tipo !== 'string' || t.section_tipo.length === 0) {
			return `Invalid target: missing section_tipo for table "${t.table_name}"`;
		}
	}
	return null;
}

/** Published section_ids of one target table (SELECT DISTINCT — the rebuild
 * ground truth). Missing table (1146) / database (1049) mean "nothing
 * published there" (empty set), mirroring delete_record.ts semantics. */
async function fetchPublishedSectionIds(
	databaseName: string,
	tableName: string,
): Promise<(string | number)[]> {
	const pool = getTargetPool(databaseName);
	// The PUBLISHED MariaDB target, not the matrix: its section_id column carries
	// the published string shape (a pinned edge — publication v1 LIKE-probes the
	// quoted form), so the union stays. WC-2026-08-10-section-id-int-canonical.
	// Lock-wait bounded: it runs under the database's exclusive fence, and a
	// read queued behind another session's pending schema change (an exclusive
	// metadata lock) would keep it there.
	const rows = (await pool.unsafe(
		boundSqlTargetStatement(`SELECT DISTINCT section_id FROM ${escapeSqlIdentifier(tableName)}`),
		[],
	)) as { section_id: string | number }[];
	return rows.map((row) => row.section_id);
}

/**
 * rebuildMediaIndexStore (oracle rebuild): full resync from the publication
 * databases, for initial migration and drift repair. Core resolves the
 * targets from the diffusion ontology (this module never interprets it).
 *
 * Diff-syncs each dbs/{db}/{table} dir against SELECT DISTINCT section_id
 * (create missing markers, unlink extras — never a wipe, so there is no
 * deny-everything window), removes per-table dirs no longer present in the
 * ontology targets, then reconciles pub/.
 */
/**
 * The rebuild outcome — an INTERNAL report handed to the diffusion bridge, not
 * a wire body: `ok` + a human `message`, never the envelope-shaped
 * `{result,msg}` pair the P1 error sweep retires.
 */
export interface MediaIndexRebuildReport {
	ok: boolean;
	message: string;
	markers: number;
	errors?: string[];
}

type FetchPublishedIds = (databaseName: string, tableName: string) => Promise<(string | number)[]>;

/**
 * Diff-sync ONE target table's `dbs/<db>/<table>` markers against the ids its
 * MariaDB table publishes. The number of published markers, or null when the
 * target failed (its finding pushed to `errors`, its markers kept —
 * fail-closed for changes, not deletions). Runs under the database's fence.
 */
async function syncTargetMarkers(
	base: string,
	target: RebuildTarget,
	fetchIds: FetchPublishedIds,
	errors: string[],
): Promise<number | null> {
	const tableDir = path.join(base, 'dbs', target.database_name, target.table_name);
	// desired state from the publication database
	let desired = new Set<string>();
	try {
		for (const sectionId of await fetchIds(target.database_name, target.table_name)) {
			const key = makeMarkerKey(target.section_tipo, sectionId);
			if (key !== null) desired.add(key);
		}
	} catch (error) {
		if (!isMissingTableError(error) && !isMissingDatabaseError(error)) {
			// The registered sentence + code; the driver's text goes to the log (P2-23).
			errors.push(
				`${target.database_name}.${target.table_name}: ${reportFailureText(error, { subsystem: 'media_index' })}`,
			);
			return null;
		}
		// table/database missing: nothing published there
		desired = new Set();
	}

	// current state on disk
	let current: string[];
	try {
		current = await readdirOrEmpty(tableDir);
	} catch (error) {
		// The raw I/O text goes to the log; the report names the table and the class.
		console.error(
			`[media_index] rebuild: ${target.database_name}.${target.table_name} marker directory unreadable:`,
			error,
		);
		errors.push(
			`${target.database_name}.${target.table_name}: marker directory unreadable — not resynced (see the server log)`,
		);
		return null;
	}

	// diff-sync, durable before the database's fence is released
	const currentSet = new Set(current);
	const barrier = new DirectoryBarrier();
	for (const key of desired) {
		if (!currentSet.has(key)) await touchMarker(path.join(tableDir, key), barrier);
	}
	for (const key of current) {
		if (!desired.has(key)) await unlinkMarker(path.join(tableDir, key), barrier);
	}
	barrier.flush();
	return desired.size;
}

/**
 * Run `work` holding database `database`'s publication-target fence, waiting at
 * most what is left of the rebuild's budget. Not acquired ⇒ a writer kept the
 * database the whole time: its finding goes to `errors` (that database is not
 * resynced, its markers kept) and the answer is null.
 */
async function underDatabaseFence<T>(
	database: string,
	deadline: number,
	errors: string[],
	work: () => Promise<T>,
): Promise<T | null> {
	const held = await withTargetLock(sqlTargetLockKey(database), work, {
		mode: remainingFenceBudget(deadline),
	});
	if (held.acquired) return held.value;
	errors.push(
		`${database}: publication target busy (a writer held it past the rebuild's wait) — not resynced, its markers kept; re-run the rebuild`,
	);
	return null;
}

/**
 * RCX-066: the "db/table" dirs more than one section claims, with their
 * sections. A source table is keyed (section_id, lang) — no section_tipo — so a
 * diff-sync per claiming section would unlink the other's markers and mint its
 * own under the other's ids. Such a dir is never synced nor swept, and named.
 */
function sharedTableDirs(targets: readonly RebuildTarget[]): Map<string, string[]> {
	const owners = new Map<string, Set<string>>();
	for (const target of targets) {
		const dir = `${target.database_name}/${target.table_name}`;
		const set = owners.get(dir) ?? new Set<string>();
		set.add(target.section_tipo);
		owners.set(dir, set);
	}
	const shared = new Map<string, string[]>();
	for (const [dir, set] of owners) if (set.size > 1) shared.set(dir, [...set].sort());
	return shared;
}

/**
 * The rebuild's closing pub/ derivation (the fenced reconcile, on what is left of the
 * budget): null when applied, else the finding — deferred by a busy target, or
 * ABORTED by a store directory it could not read (nothing applied: RCY-250).
 */
async function derivePub(deadline: number): Promise<string | null> {
	try {
		const derived = await reconcileMediaIndex(remainingFenceBudget(deadline));
		if (derived?.deferred === undefined) return null;
		return `pub/: derivation deferred (${derived.deferred.busy_target} held by a writer past the rebuild's wait) — re-run the rebuild`;
	} catch (error) {
		return `pub/: derivation aborted, nothing applied (${reportFailureText(error, { subsystem: 'media_index' })}) — re-run the rebuild once the store is readable`;
	}
}

/**
 * THE REBUILD IS FENCED PER DATABASE (DIFF-2): a runner batch holding
 * `sql:<db>` inserts row K and writes marker K in one unit, so the rebuild's
 * SELECT → readdir → diff-sync of that database must not interleave with it —
 * a row landing after the SELECT would have its just-written marker unlinked as
 * "not published" (and the pub/ pass would then unlink `pub/K`). Each
 * database's targets sync under its own fence, one database at a time (a
 * runner holds one target, so no lock cycle); the stale-table sweep of a
 * database takes that database's fence too; the closing pub/ derivation is the
 * fenced reconcileMediaIndex. ONE budget (`boundMs`) for every wait of the
 * rebuild: a database a writer keeps past it is reported, not resynced, and the
 * request ends.
 */
export async function rebuildMediaIndexStore(
	targets: RebuildTarget[],
	/** Test seam: replaces the MariaDB SELECT (temp-dir tests, no target DB). */
	fetchIds: FetchPublishedIds = fetchPublishedSectionIds,
	options: MediaIndexFenceOptions = {},
): Promise<MediaIndexRebuildReport> {
	const base = markerStoreBase();
	if (base === null) {
		return {
			ok: false,
			message: 'DEDALO_MEDIA_PATH is not configured in the diffusion engine environment',
			markers: 0,
		};
	}
	assertMediaMounted(base); // never stamp a rebuilt store identity on a bare mount point

	const deadline = Date.now() + (options.boundMs ?? MEDIA_INDEX_FENCE_BOUND_MS);
	const errors: string[] = [];
	const validDirs = new Set<string>(); // "db/table" covered by the ontology
	const shared = sharedTableDirs(targets);
	for (const [dir, sections] of shared) {
		errors.push(
			`${dir}: one table claimed by sections ${sections.join(', ')} — its ids cannot be attributed to one section, so its markers are left as they are (RCX-066); give each section its own table`,
		);
	}
	const byDatabase = new Map<string, RebuildTarget[]>();
	for (const target of targets) {
		validDirs.add(`${target.database_name}/${target.table_name}`);
		if (shared.has(`${target.database_name}/${target.table_name}`)) continue;
		const group = byDatabase.get(target.database_name) ?? [];
		group.push(target);
		byDatabase.set(target.database_name, group);
	}

	let markers = 0;
	for (const [database, group] of byDatabase) {
		markers +=
			(await underDatabaseFence(database, deadline, errors, async () => {
				let synced = 0;
				for (const target of group)
					synced += (await syncTargetMarkers(base, target, fetchIds, errors)) ?? 0;
				return synced;
			})) ?? 0;
	}

	// remove per-table dirs no longer covered by the ontology (stale DBs/tables
	// would otherwise keep union markers alive forever)
	const dbsDir = path.join(base, 'dbs');
	for (const dbName of await listMarkerDatabases(base)) {
		await underDatabaseFence(dbName, deadline, errors, async () => {
			let tableEntries: string[];
			try {
				tableEntries = await readdirOrEmpty(path.join(dbsDir, dbName));
			} catch (error) {
				// unreadable ≠ empty: nothing is swept, and the rebuild says so (raw text: the log)
				console.error(`[media_index] rebuild: dbs/${dbName} unreadable:`, error);
				errors.push(
					`${dbName}: marker directory unreadable — stale tables not swept (see the server log)`,
				);
				return;
			}
			const barrier = new DirectoryBarrier();
			for (const tableName of tableEntries) {
				if (!validDirs.has(`${dbName}/${tableName}`)) {
					await fs.rm(path.join(dbsDir, dbName, tableName), { recursive: true, force: true });
					barrier.add(path.join(dbsDir, dbName));
				}
			}
			barrier.flush();
		});
	}

	// derive pub/ from the new ground truth (the fenced apply), on what is left
	// of the budget
	const derivation = await derivePub(deadline);
	if (derivation !== null) errors.push(derivation);
	// the store now IS the publication databases' truth: the copy floor may adopt it
	if (errors.length === 0) await stampRebuiltStoreIdentity(base);

	return {
		ok: errors.length === 0,
		message:
			errors.length === 0
				? `OK. Media index rebuilt (${markers} published record(s))`
				: `Partial failure. ${errors.length} target(s) failed`,
		markers,
		errors: errors.length > 0 ? errors : undefined,
	};
}
