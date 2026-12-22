/**
 * THE UPLOAD STAGING QUOTA (RCY-115 / RCX-091) AND ITS LEDGER (RCZ-031) — what one
 * user may hold staged at once, judged in O(1) per upload request.
 *
 * Before RCY-115, MEDIA-03's cap bounded ONE transfer (`assembledCap` per
 * `.up_<id>`), but key_dir is any safe segment, upload_id is client-chosen and a
 * staged name is allocated per proposal, so nothing bounded a user's TOTAL. Every
 * byte a user stages lives under `<staging base>/<user id>/` (add_file.ts
 * stagingDir): completed staged files, in-flight parts, quarantined transfers, name
 * records — everything that occupies the volume on the user's behalf.
 *
 * THREE CEILINGS, refused `media.upload_rejected` before a byte is written (400: the
 * upload client fails the transfer and shows why — a 429 would be retried by it):
 *  - BYTES — `DEDALO_UPLOAD_STAGING_QUOTA_BYTES` (0 = off; never below one
 *    maximum-size file);
 *  - IN-FLIGHT TRANSFERS — `DEDALO_UPLOAD_STAGING_MAX_TRANSFERS` (`.up_<id>` dirs:
 *    a transfer still arriving, or refused and quarantined; 0 = off). A FINISHED one
 *    is not in flight: its dir holds only the outcome record a resent join replays
 *    ({@link JOINED_RECORD}). Counting it refused the 65th file of a batch for 24 h;
 *    the records are bounded by {@link collectFinishedTransfers} instead;
 *  - ENTRIES — `DEDALO_UPLOAD_STAGING_MAX_ENTRIES`: the files holding bytes the
 *    user sent, i.e. completed staged files plus received parts (their companions —
 *    thumbnails, name records, transfer meta — are 1:1 with those, not counted; 0 =
 *    off).
 * A zero-length chunk is refused outright: it carries nothing and only adds an entry.
 *
 * A JOIN IS NEVER REFUSED FOR SPACE (SEC7-137, {@link admitAssembly}). Its output is a
 * second copy of parts already admitted, dropped or swapped for them when it ends. A user's
 * joins share the quota, and past it exactly ONE runs at a time while the others wait: the
 * volume holds at most the quota plus one file, and every file whose parts fit can be joined.
 *
 * WHY A LEDGER (RCZ-031). The quota used to be a synchronous walk of the user's
 * whole staging subtree on EVERY upload request, bounded in bytes but not in
 * entries: 50 000 empty transfers made every later request of that account stall
 * the single event loop for seconds — every user's request with it. The walk is
 * now a RECONCILE, run asynchronously (it yields between directory reads), and the
 * per-request judgement reads a per-user running total:
 *  - the receipt ADDS what it writes (the bytes it was sent, a new part or staged
 *    file, a new transfer) in the same synchronous tick as the check, so two
 *    requests of one process can never both pass on the same headroom (the small
 *    companions it also writes — transfer meta, a thumbnail — are found by the next
 *    reconcile);
 *  - a DECREASE (a join, a cancel, a delete, an ingest moving the file out, a
 *    sweep) is not reported to the ledger: it can only leave an OVER-count, and an
 *    over-count never refuses — before any refusal the door awaits a reconcile that
 *    STARTED after the request arrived ({@link prepareStagingLedger});
 *  - a CRASH loses the in-memory totals: the first request of a user after a
 *    restart awaits that user's reconcile (asynchronous — other users' requests run
 *    meanwhile); another instance on the same media tree is seen by a background
 *    reconcile once the totals are older than {@link LEDGER_MAX_AGE_MS} (its uploads
 *    may overshoot by what it received in that window — the same bound the old
 *    best-effort race accepted).
 * There is NO synchronous read: every receipt goes through `receiveUpload`, which
 * awaits the asynchronous half before the synchronous one.
 *
 * WHY NO GRANT CHECK ON THE UPLOAD DOOR (the third leg RCX-091 proposed): every
 * account may write its OWN user image (dd522 is self-editable, permissions.ts
 * SELF_EDITABLE_COMPONENTS), so "may write some media component" admits every
 * session — the check would refuse nobody. The upload request names no target
 * record (the target is judged later, by the ingest door, through
 * authorizeRecordAccess); what bounds a session holder here are these ceilings.
 */
import type { Stats } from 'node:fs';
import { readdir, rm, rmdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { config } from '../../../config/config.ts';
import { DedaloError } from '../../errors/index.ts';
import { stagingBaseOf } from './add_file.ts';

/** The transfer-dir prefix (staging_gc.ts UPLOAD_DIR_PREFIX — repeated: that module imports this one). */
const UPLOAD_DIR_PREFIX = '.up_';

/** The outcome record of a finished join, alone in its transfer dir (upload.ts retireArtifactDir). */
export const JOINED_RECORD = 'joined.json';

/** A received part inside a transfer dir. */
const PART_NAME = /^[0-9]+\.part$/;

/** Totals older than this are refreshed in the background (another instance's writes). */
export const LEDGER_MAX_AGE_MS = 60_000;

/** What a user holds staged. */
export interface StagingTotals {
	bytes: number;
	entries: number;
	transfers: number;
}

/** One user's running totals. */
interface UserLedger {
	totals: StagingTotals;
	/** When the walk behind the totals started (wall ms). */
	reconciledAt: number;
	/** Walks started — a sequence that cannot tie, unlike a millisecond clock. */
	readsStarted: number;
	/** The walk whose result the totals hold; 0 = never read. */
	totalsRead: number;
	/** The walk in flight, if any (one per user at a time). */
	inFlight: Promise<void> | null;
	/** Growth admitted while a walk runs — added to its result. */
	grownDuringWalk: StagingTotals | null;
	/**
	 * Did growth land during the walk behind the totals? Then they may count it twice
	 * (the walk saw it on disk AND it was added): an upper bound, never a refusal's basis.
	 */
	overlapped: boolean;
	/**
	 * Did ANY intake that adds something (an entry, a transfer, or bytes) land during the
	 * walk in flight? Recorded per intake, never read off the summed growth: a +N and a
	 * −N resend sum to zero while the walk may have seen only the +N.
	 */
	grewDuringWalk: boolean;
	/** The outputs of the joins this process is running for the user (admitAssembly). */
	assemblies: Set<string>;
}

/**
 * The per-user totals, keyed by the user's staging root — user identity IS the key,
 * so no request reads another's. Lifecycle: an entry lives for the process, re-read
 * before any refusal and in the background past {@link LEDGER_MAX_AGE_MS}; bounded
 * by the users who uploaded since boot (three numbers each); a restart re-reads on
 * the user's first request. A fact about files, not a cache of ontology or record
 * data (module_state_tripwire allowlist).
 */
const stagingLedgers = new Map<string, UserLedger>();

function zeroTotals(): StagingTotals {
	return { bytes: 0, entries: 0, transfers: 0 };
}

/** The ledger of `userRoot`, created unread when absent. */
function ledgerAt(userRoot: string): UserLedger {
	let ledger = stagingLedgers.get(userRoot);
	if (ledger === undefined) {
		ledger = {
			totals: zeroTotals(),
			reconciledAt: Number.NEGATIVE_INFINITY,
			readsStarted: 0,
			totalsRead: 0,
			inFlight: null,
			grownDuringWalk: null,
			overlapped: false,
			grewDuringWalk: false,
			assemblies: new Set(),
		};
		stagingLedgers.set(userRoot, ledger);
	}
	return ledger;
}

/** The effective byte quota, or null when switched off. */
export function stagingQuotaBytes(
	quota: number = config.media.upload.stagingQuotaBytes,
	maxFileBytes: number = config.media.upload.maxSizeBytes,
): number | null {
	if (!(quota > 0)) return null;
	return Math.max(quota, maxFileBytes);
}

/** A count ceiling, or null when switched off (0). */
function countCeiling(value: number): number | null {
	return value > 0 ? Math.trunc(value) : null;
}

/** The user's staging root — the ledger key. */
function userRoot(userId: number, mediaRoot?: string): string {
	return resolve(stagingBaseOf(mediaRoot), String(userId));
}

function addTotals(into: StagingTotals, delta: StagingTotals): void {
	into.bytes += delta.bytes;
	into.entries += delta.entries;
	into.transfers += delta.transfers;
}

// ---------------------------------------------------------------------------
// THE RECONCILE — an asynchronous walk of the user's staging subtree.
// ---------------------------------------------------------------------------

/** Where a walked file sits: a key_dir's direct child, inside a transfer, or deeper. */
type Place = 'key_dir' | 'transfer' | 'other';

/** Fold one regular file of `size` into `totals`. */
function countFile(totals: StagingTotals, place: Place, name: string, size: number): void {
	totals.bytes += size;
	if (place === 'key_dir' && !name.startsWith('.')) totals.entries += 1;
	else if (place === 'transfer' && PART_NAME.test(name)) totals.entries += 1;
}

/** The place of the children of a directory named `name` at `depth` (0 = the user root). */
function childPlace(depth: number, name: string): Place {
	if (depth === 0) return 'key_dir';
	if (depth === 1 && name.startsWith(UPLOAD_DIR_PREFIX)) return 'transfer';
	return 'other';
}

/** A transfer dir holding only its outcome record. */
interface FinishedTransfer {
	dir: string;
	at: number;
}

/** Do these names of a transfer dir say its join is over (nothing left but the record)? */
export function isFinishedTransfer(names: readonly string[]): boolean {
	return names.length === 1 && names[0] === JOINED_RECORD;
}

/**
 * The totals on disk, asynchronously: every directory read and stat yields the loop. The
 * finished transfers met on the way are listed in `finished`, not counted as in flight.
 */
export async function walkStagingTotals(
	userId: number,
	mediaRoot?: string,
	finished: FinishedTransfer[] = [],
): Promise<StagingTotals> {
	const totals = zeroTotals();
	const countTransfer = (dir: string, names: readonly string[], at: number): void => {
		if (isFinishedTransfer(names)) finished.push({ dir, at });
		else totals.transfers += 1;
	};
	const walk = async (dir: string, depth: number, place: Place, at: number): Promise<void> => {
		const names = await readdirOrNone(dir);
		if (place === 'transfer') countTransfer(dir, names, at);
		for (const name of names) {
			const full = resolve(dir, name);
			const info = await statOrNull(full);
			if (info?.isDirectory()) await walk(full, depth + 1, childPlace(depth, name), info.mtimeMs);
			else if (info?.isFile()) countFile(totals, place, name, info.size);
		}
	};
	await walk(userRoot(userId, mediaRoot), 0, 'other', 0);
	return totals;
}

/** A finished transfer younger than this keeps its record: its client may still resend the join. */
const FINISHED_REPLAY_MS = 5 * 60 * 1000;

/**
 * Bound the FINISHED transfers of one user (RCZ-031: a user's directories must not make every
 * walk slow). As many records are kept as unfinished uploads are allowed, newest first; older
 * ones answer a resend no client makes any more. The record goes first and the directory only
 * if empty, so a part re-posted meanwhile is never removed.
 */
async function collectFinishedTransfers(finished: FinishedTransfer[]): Promise<void> {
	const keep = countCeiling(config.media.upload.stagingMaxTransfers);
	if (keep === null || finished.length <= keep) return;
	const surplus = finished.sort((a, b) => b.at - a.at).slice(keep);
	for (const { dir, at } of surplus) {
		if (Date.now() - at < FINISHED_REPLAY_MS) continue;
		try {
			await rm(resolve(dir, JOINED_RECORD), { force: true });
			await rmdir(dir);
		} catch {
			// swallow:probe a part arrived, or a cancel removed it first: the 24 h sweep owns the rest
		}
	}
}

/** A directory's names, or none when it cannot be read (gone mid-walk, a permission). */
async function readdirOrNone(dir: string): Promise<string[]> {
	try {
		return await readdir(dir);
	} catch {
		return [];
	}
}

/** An entry's stat, or null when it vanished mid-walk. */
async function statOrNull(path: string): Promise<Stats | null> {
	try {
		return await stat(path);
	} catch {
		return null;
	}
}

/** Bytes a user holds under their staging subtree, read from disk (0 when there is none). */
export async function stagedBytesOfUser(userId: number, mediaRoot?: string): Promise<number> {
	return (await walkStagingTotals(userId, mediaRoot)).bytes;
}

/**
 * Reconcile one user's totals from disk, asynchronously, with a read STARTED after
 * read number `seen` (one walk per user at a time: a walk in flight that started
 * before is awaited, then a new one runs).
 */
async function reconcileAfter(
	ledger: UserLedger,
	seen: number,
	userId: number,
	mediaRoot?: string,
): Promise<void> {
	// At most: the older walk in flight, then ours (a failed walk ends the loop).
	for (let walks = 0; walks < 2 && ledger.totalsRead <= seen; walks++) {
		await (ledger.inFlight ?? startReconcile(ledger, userId, mediaRoot));
	}
}

/** Start one asynchronous reconcile of `ledger` (none in flight). */
function startReconcile(ledger: UserLedger, userId: number, mediaRoot?: string): Promise<void> {
	const startedAt = Date.now();
	const read = ++ledger.readsStarted;
	ledger.grownDuringWalk = zeroTotals();
	ledger.grewDuringWalk = false;
	const finished: FinishedTransfer[] = [];
	ledger.inFlight = walkStagingTotals(userId, mediaRoot, finished)
		.then((walked) => {
			// Growth recorded during the walk may already be in `walked` too: an
			// over-count — `overlapped` keeps a refusal from resting on it.
			const grown = ledger.grownDuringWalk ?? zeroTotals();
			addTotals(walked, grown);
			ledger.overlapped = ledger.grewDuringWalk;
			ledger.totals = walked;
			ledger.totalsRead = read;
			ledger.reconciledAt = startedAt;
			return collectFinishedTransfers(finished);
		})
		.catch((error: unknown) => {
			console.warn('[staging_quota] reconcile failed:', (error as Error).message);
		})
		.finally(() => {
			ledger.inFlight = null;
			ledger.grownDuringWalk = null;
		});
	return ledger.inFlight;
}

/** What one receipt would add. */
export interface StagingIntake {
	/** Bytes the request writes, net of a resent part it replaces. */
	bytes: number;
	/** 1 when it adds a part or a staged file, 0 for a resend. */
	entries: number;
	/** 1 when it opens a new in-flight transfer. */
	transfers: number;
}

/** The ceilings in force (overrides are for gates — never a wire field). */
export interface StagingCeilings {
	quota?: number;
	maxTransfers?: number;
	maxEntries?: number;
}

/** Why `intake` would take `totals` past a ceiling, or null when it fits. */
function excess(
	totals: StagingTotals,
	intake: StagingIntake,
	ceilings: StagingCeilings,
): { what: string; limit: number } | null {
	for (const [what, limit] of stagingLimits(ceilings)) {
		if (limit !== null && intake[what] > 0 && totals[what] + intake[what] > limit) {
			return { what, limit };
		}
	}
	return null;
}

/** The three ceilings in force, in the order a refusal names them (bytes first). */
function stagingLimits(
	ceilings: StagingCeilings,
): [what: 'bytes' | 'transfers' | 'entries', limit: number | null][] {
	const upload = config.media.upload;
	return [
		['bytes', stagingQuotaBytes(ceilings.quota ?? upload.stagingQuotaBytes)],
		['transfers', countCeiling(ceilings.maxTransfers ?? upload.stagingMaxTransfers)],
		['entries', countCeiling(ceilings.maxEntries ?? upload.stagingMaxEntries)],
	];
}

/**
 * THE UPLOAD DOOR'S ASYNCHRONOUS HALF — awaited before the synchronous receipt.
 * Makes `userId`'s totals usable without blocking the event loop: never read →
 * awaits a reconcile; `intake` would be REFUSED → awaits a reconcile started after
 * this call, so a refusal is never judged on an over-count left by an unreported
 * decrease (and one more when that walk overlapped admitted growth, which it may
 * have counted twice); older than {@link LEDGER_MAX_AGE_MS} → refreshes in the background
 * (another instance's writes). Never throws (a failed reconcile is logged; the
 * synchronous half then refuses loudly if the totals were never read).
 */
export async function prepareStagingLedger(
	userId: number,
	intake: StagingIntake,
	mediaRoot?: string,
	ceilings: StagingCeilings = {},
): Promise<void> {
	const ledger = ledgerAt(userRoot(userId, mediaRoot));
	const refused = () => excess(ledger.totals, intake, ceilings) !== null;
	if (ledger.totalsRead === 0 || refused()) {
		await reconcileAfter(ledger, ledger.readsStarted, userId, mediaRoot);
		// A refusal judged on a walk that overlapped admitted growth may be judging a
		// double count: walk once more (bounded — a second overlap is judged as is).
		if (ledger.overlapped && refused()) {
			await reconcileAfter(ledger, ledger.readsStarted, userId, mediaRoot);
		}
		return;
	}
	refreshIfStale(ledger, userId, mediaRoot);
}

/** Older than {@link LEDGER_MAX_AGE_MS} and no walk in flight: refresh in the background. */
function refreshIfStale(ledger: UserLedger, userId: number, mediaRoot?: string): void {
	if (Date.now() - ledger.reconciledAt > LEDGER_MAX_AGE_MS && ledger.inFlight === null) {
		void startReconcile(ledger, userId, mediaRoot);
	}
}

/**
 * THE UPLOAD DOOR'S SYNCHRONOUS HALF, run with no await after
 * {@link prepareStagingLedger}: refuse `intake` when it would take `userId` past a
 * ceiling, else RECORD it — check and record in one tick, so concurrent receipts
 * of this process never share headroom. O(1): it never reads the disk. Totals never read —
 * the reconcile failed, or a caller skipped the first half — refuse loudly: a
 * ceiling judged on zeros would admit anything.
 */
export function admitStagingIntake(
	userId: number,
	intake: StagingIntake,
	mediaRoot?: string,
	ceilings: StagingCeilings = {},
): void {
	const ledger = readLedger(userId, mediaRoot);
	const over = excess(ledger.totals, intake, ceilings);
	if (over !== null) throw stagingRefusal(userId, ledger.totals, intake, over);
	recordIntake(ledger, intake);
}

/** The user's ledger, refused loudly when its totals were never read from disk. */
function readLedger(userId: number, mediaRoot?: string): UserLedger {
	const ledger = ledgerAt(userRoot(userId, mediaRoot));
	if (ledger.totalsRead === 0) {
		throw new DedaloError('internal.invariant', {
			message: `staging ledger of user ${String(userId)} was never read from disk — the reconcile failed or prepareStagingLedger was skipped`,
		});
	}
	return ledger;
}

/** Add an admitted intake to the running totals (and to the walk in flight, if any). */
function recordIntake(ledger: UserLedger, intake: StagingIntake): void {
	addTotals(ledger.totals, intake);
	recordGrowthDuringWalk(ledger, intake);
}

/** A join's admission: it may run (call `release` when it ends), or must wait for `running`. */
export type AssemblyAdmission = { release: () => void } | { running: string[] };

/**
 * Admit the output of a join — `bytes` more on the volume until its parts go (SEC7-137).
 * Judged against the same ceilings as a receipt, but never refused: past them it runs when
 * the user has no other join running, and otherwise WAITS for those (`running`, their
 * outputs), so concurrent joins never hold a second copy of the whole quota.
 */
export async function admitAssembly(
	userId: number,
	output: string,
	bytes: number,
	mediaRoot?: string,
): Promise<AssemblyAdmission> {
	const intake: StagingIntake = { bytes, entries: 1, transfers: 0 };
	await prepareStagingLedger(userId, intake, mediaRoot);
	const ledger = readLedger(userId, mediaRoot);
	if (ledger.assemblies.size > 0 && excess(ledger.totals, intake, {}) !== null) {
		return { running: [...ledger.assemblies] };
	}
	recordIntake(ledger, intake);
	ledger.assemblies.add(output);
	return { release: () => ledger.assemblies.delete(output) };
}

/**
 * A walk in flight may or may not see this intake: record it as growth during the walk
 * (added to the walk's result), and flag the walk as overlapped when it really grew.
 */
function recordGrowthDuringWalk(ledger: UserLedger, intake: StagingIntake): void {
	if (ledger.grownDuringWalk === null) return;
	addTotals(ledger.grownDuringWalk, intake);
	if (intake.entries > 0 || intake.transfers > 0 || intake.bytes > 0) {
		ledger.grewDuringWalk = true;
	}
}

/** The refusal sentence of each ceiling. */
function stagingRefusal(
	userId: number,
	totals: StagingTotals,
	intake: StagingIntake,
	over: { what: string; limit: number },
): DedaloError {
	const why =
		over.what === 'bytes'
			? `your upload area is full (${formatBytes(totals.bytes)} staged, quota ${formatBytes(over.limit)}) — import or remove staged files, or cancel unfinished uploads, and try again`
			: over.what === 'transfers'
				? `you have ${String(totals.transfers)} unfinished uploads (at most ${String(over.limit)}) — let them finish, or cancel the ones you do not need, and try again`
				: `your upload area holds too many files (${String(totals.entries)}, at most ${String(over.limit)}) — import or remove staged files, or cancel unfinished uploads, and try again`;
	return new DedaloError('media.upload_rejected', {
		message: `upload: staging ${over.what} ceiling of user ${String(userId)} exceeded (${JSON.stringify(totals)} + ${JSON.stringify(intake)} > ${String(over.limit)})`,
		publicMessage: `upload: ${why}`,
		coordinates:
			over.what === 'bytes' ? { quota_bytes: over.limit } : { [`max_${over.what}`]: over.limit },
	});
}

/** A human byte count (GiB / MiB), for the refusal sentence. */
function formatBytes(bytes: number): string {
	const gib = bytes / 1024 ** 3;
	return gib >= 1 ? `${gib.toFixed(1)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}
