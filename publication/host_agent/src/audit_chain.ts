/**
 * THE AUDIT TRAIL'S ROTATION AND HASH CHAIN (owner ruling 2026-12-06 #5;
 * engineering/wire_contract/WC-2026-12-06-pubhost-audit-rotation.md).
 *
 * The live trail `<audit>/audit.jsonl` (agent-owned 0600, chattr +a — audit.ts) is rotated by
 * ROOT, from a timer apply installs (render/audit_rotate.ts), when it is a calendar month old or
 * 64 MiB, whichever comes first. A rotated segment is SEALED: gzip, root:root 0400, chattr +i, in
 * `<audit>/segments/audit.<seq>.jsonl.gz`. Each sealed segment STARTS with a seal header naming the
 * sha256 of the previous sealed file, and `<audit>/chain.head` names the newest — so truncating,
 * editing or deleting any segment (the newest included) breaks the chain, and `verifyChain` says
 * where. After the first seal the live file always begins with root's START line: one that is missing
 * or begins otherwise is a break too, and stays one once it is sealed (`start_problem`, RDA-1764).
 * A lost `chain.head` is a break as well: the segments and the START line say that one was written,
 * and no rotation runs until it is back, so none can seal over a sealed segment (RDA-1425).
 *
 * NO LINE IS LOST TO A ROTATION — a LOCK, not a timing guess (review of becc9cc4c6 #4). The agent
 * opens the trail by path for every line and writes it under a SHARED flock, after checking its
 * descriptor still names the path's file (audit_append.ts). Root takes an EXCLUSIVE flock on the
 * live file — which waits for every append in flight — and, holding it, writes the next file's
 * START line, LINKS the live file aside (`.sealing.jsonl`), RENAMES the ready agent-owned file over
 * the path (one atomic step: never an instant without a trail) and sets +a on it. An append that
 * opened the old file but locks after that sees another inode and starts again on the new file;
 * the seal reads the old inode under an exclusive lock again.
 *
 * NO WRITE REACHES THE SEGMENT ONCE IT IS SET ASIDE (RCY-101). +a must come off the live inode for
 * the link and the rename (Linux refuses both on an append-only inode) — the one instant an agent
 * descriptor could clear O_APPEND, and the old inode stayed the agent's, open-by-path writable,
 * until the seal. So, under the lock: FIRST the live bytes are CAPTURED while +a still holds (their
 * length and sha256 in root's 0400 `.sealing.capture.json`); then the link and the rename; then the
 * sealing inode is SEIZED (root:root 0400) and made append-only again — all before the lock is
 * released. The seal proves the file still begins with the captured bytes, or refuses and keeps it
 * as evidence; bytes past the capture (a writer that bypassed the lock) are sealed and said.
 * The START line
 * (`{"audit_chain":"start",…}`) is stamped under the lock, so every entry dated after it is in the
 * new file: a reader that reaches it knows the lines before it are sealed (init/pair.ts).
 *
 * NO SIZE STOPS A ROTATION, AND NONE NEEDS MEMORY (RDA-412, RDA-507). A trail of any length is sealed,
 * verified and pruned in fixed chunks: the seal compresses SEAL_CHUNK_BYTES at a time, a segment's
 * header is its own first gzip member and is read alone, a segment's hash never inflates it. The unit's
 * MemoryMax (render/audit_rotate.ts) is held above the measured peak by tests/audit_chain_memory.test.ts.
 *
 * NOTHING IS UNLINKED ON THE WORD OF A BUFFER (RDA-572): every write is whole or throws (write_all.ts),
 * and the sealed segment is read back FROM THE DISK and compared before chain.head names it and before
 * the set-aside trail — the only other copy — goes.
 *
 * RETENTION: everything is kept. Deleting is only the declaration's explicit
 * `audit_retention_months` (layout.ts), passed as `--delete-after-months`: a pruned segment
 * leaves a root tombstone with its name and sha256, so the chain still verifies (and says so).
 *
 * A CRASH MID-ROTATION is finished by the next run, at any step: a `.sealing.jsonl` the head
 * already covers (its content sha256 is the head's `content_sha256`: sealed, crashed before the
 * unlink) is only unlinked; any other is seized (root 0400, +a) BEFORE it is read, then sealed
 * against its capture; a capture whose swap never renamed (crashed before the link, or the half
 * swap undone) is PROVED against the live file — which still begins with the captured bytes, or
 * the run refuses and keeps both as evidence (RCZ-253: +a may have been off since 'append-off') —
 * and KEPT until the next swap's capture proves it again under the lock and replaces it — unless
 * the head's segment already sealed exactly those bytes (a leftover of the pre-RCZ-253 dropSealing
 * order: dropped and said, never proved against a live file it does not describe); a
 * `.next.jsonl` that never replaced the live file is removed. EVERY run then — a refused recovery
 * too — re-asserts +a on the live file (a crash or a failed chattr after the rename would
 * otherwise leave it truncatable until the next rotation), and only then reopens the directory a
 * crashed swap left closed (RCZ-047, swapLive). A swap step that THROWS (the process alive) is
 * repaired at once in that same order — +a, the set-aside inode seized, the ready file removed,
 * THEN the directory reopened; a failed repair step leaves it closed — and the failure rethrown.
 *
 * ROOT ACTS ON DESCRIPTORS, NOT NAMES (RCZ-052): every mode and owner change here is fchmod/fchown
 * on a descriptor root opened (O_EXCL or O_NOFOLLOW|O_DIRECTORY) — never chown/chmod by path,
 * which follows a symlink another account swapped in (census: tests/audit_chain.test.ts). The
 * entry (audit_rotate_main.ts) refuses an audit directory whose ancestry a non-root account
 * controls before any of this runs.
 *
 * Root-run only through audit_rotate_main.ts; the drill (tests/audit_chain.test.ts) drives the
 * same functions on a scratch audit directory with the attribute calls recorded.
 */
import { createHash } from 'node:crypto';
import {
	closeSync,
	existsSync,
	constants as FS,
	fchmodSync,
	fchownSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync, constants as ZLIB } from 'node:zlib';
import { AUDIT_DIR_CLOSED_MODE, AUDIT_DIR_OPEN_MODE, AUDIT_FILE_NAME } from './instance/roots';
import { flockIo } from './provision/flock';
import { writeAllSync } from './write_all';

export const SEGMENT_DIR = 'segments';
export const CHAIN_HEAD = 'chain.head';
export const SEALING_NAME = '.sealing.jsonl';
export const NEXT_NAME = '.next.jsonl';
/** Root's record of the bytes the swap captured under the lock (RCY-101): `{bytes, sha256}`, root 0400. */
export const CAPTURE_NAME = '.sealing.capture.json';
export const ROTATE_LOCK = '.rotate.lock';
/** Rotate at this size, whatever the age. */
export const ROTATE_BYTES = 64 * 1024 * 1024;
/**
 * A segment is compressed this much at a time, each piece its own gzip member (RFC 1952 §2.2: a gzip
 * file is a series of members; gunzip and zcat read them as one text).
 */
const SEAL_CHUNK_BYTES = 4 * 1024 * 1024;
/** Enough compressed bytes to hold a seal header, whatever deflate did with it. */
const HEADER_READ_BYTES = 8 * 1024;
/** SEC7-171: fixed chunk size for streaming hash/capture/line-count reads. */
const STREAM_CHUNK_BYTES = 64 * 1024;
/** SEC7-171: bound first-line reads (START line / first log entry). */
const MAX_FIRST_LINE_BYTES = 64 * 1024;
/** How many settles root waits for the appends in flight before it refuses (root: 250 ms each). */
const LOCK_ROUNDS = 120;

/** The instants of a rotation a gate may land on (an append, or a crash: a throw). */
export type ChainStep =
	| 'locked'
	| 'captured'
	| 'append-off'
	| 'linked'
	| 'renamed'
	| 'swapped'
	| 'segment'
	| 'sealed'
	| 'head'
	/** dropSealing, between the capture's removal and the sealing link's (RCZ-253: capture first). */
	| 'unsealing';

/** The attribute calls (chattr) — root's on a host; recorded by the drill. */
export interface AttrOps {
	appendOnly(path: string, on: boolean): void;
	immutable(path: string, on: boolean): void;
}

export interface ChainIo {
	readonly attr: AttrOps;
	/**
	 * Make a file root's alone: root:root, 0400 (RCY-101 — the old live inode, still the agent's,
	 * is seized before the lock is released). Root's chown on a host; the drill records it.
	 */
	seize(path: string): void;
	/**
	 * Make the live file's bytes DURABLE before the capture claims them (fsync on the open
	 * descriptor): the agent appends without fsync, so a power cut after the capture record was
	 * made durable but before the page cache was flushed would leave a sealing file SHORTER than
	 * its capture — an honest crash refused forever as a rewrite (review of 3b21825d40, S2).
	 */
	sync(fd: number): void;
	now(): Date;
	/** Wait between two size reads of the sealing file (an in-flight append settling). */
	settle(): void;
	/** Lines for the journal (the unit's stdout). */
	say(line: string): void;
	/**
	 * GATES ONLY: called at each step of a rotation (ChainStep) — the drill lands an append there,
	 * or throws to crash the rotation exactly there.
	 */
	window?(step: ChainStep): void;
}

export interface ChainLink {
	readonly name: string;
	readonly sha256: string;
}

interface SealHeader {
	readonly audit_chain: 'seal';
	readonly seq: number;
	readonly prev: ChainLink | null;
	readonly sealed_at: string;
	readonly bytes: number;
	readonly lines: number;
	/** The bytes captured under the lock (CAPTURE_NAME); `bytes` beyond it came from a writer that bypassed the lock. */
	readonly captured_bytes?: number;
	/** Their sha256: whether a leftover capture is this segment's is answered by its header alone. */
	readonly captured_sha256?: string;
	/** Sealed although its first line was no START continuing `prev` (RDA-1764): entries before it may be lost. */
	readonly start_problem?: string;
}

/** What the swap captured of the old live inode, under the exclusive lock, +a still on (RCY-101). */
interface Capture {
	readonly bytes: number;
	readonly sha256: string;
}

interface Head extends ChainLink {
	readonly seq: number;
	readonly sealed_at: string;
	/** sha256 of the sealed CONTENT (the `.sealing.jsonl` bytes): a crash-resumed run knows it is done. */
	readonly content_sha256?: string;
}

export function segmentName(seq: number): string {
	return `audit.${String(seq).padStart(6, '0')}.jsonl.gz`;
}

export function tombstoneName(seq: number): string {
	return `audit.${String(seq).padStart(6, '0')}.pruned.json`;
}

export function sha256(bytes: Uint8Array): string {
	return createHash('sha256').update(bytes).digest('hex');
}

/** The START line root writes first into every new live file. */
export function startLine(seq: number, started: Date, after: string | null): string {
	return `${JSON.stringify({ audit_chain: 'start', seq, started: started.toISOString(), after })}\n`;
}

/** A trail line that is chain bookkeeping, never an audit entry (readers skip it). */
export function isChainLine(line: string): boolean {
	return line.startsWith('{"audit_chain":');
}

function readHead(dir: string): Head | null {
	const path = join(dir, CHAIN_HEAD);
	if (!existsSync(path)) return null;
	return JSON.parse(readFileSync(path, 'utf8')) as Head;
}

/** Flush a directory's entries (a rename into it) before the only other copy goes. */
function fsyncDir(path: string): void {
	const fd = openSync(path, FS.O_RDONLY);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

/** Unlink `path` if it is there (never follows it: unlink(2) removes the name, link or not). */
function unlinkIfPresent(path: string): void {
	try {
		unlinkSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
}

/**
 * Create a root file whole: a FRESH temp (O_EXCL — a stale temp a crash left is unlinked
 * first, never reopened), its final mode set ON THE DESCRIPTOR, fsync, rename, then its directory
 * flushed. No mode change ever goes by path (RCZ-052: a path is a name another account may swap
 * for a symlink between two calls; a descriptor is the inode root created). A write that fails
 * (a full disk) removes its temp and is thrown.
 */
function createRootFile<T>(path: string, mode: number, write: (fd: number) => T): T {
	const temp = `${path}.tmp`;
	unlinkIfPresent(temp);
	const fd = openSync(temp, FS.O_RDWR | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
	let result: T;
	try {
		result = write(fd);
		fchmodSync(fd, mode);
		fsyncSync(fd);
	} catch (error) {
		unlinkIfPresent(temp);
		throw error;
	} finally {
		closeSync(fd);
	}
	renameSync(temp, path);
	fsyncDir(dirname(path));
	return result;
}

/** Write a small root file whole (createRootFile). */
function writeRootFile(path: string, text: string, mode: number): void {
	createRootFile(path, mode, (fd) => writeAllSync(fd, text));
}

/** The audit directory's open (0755) and closed (0700, RCZ-047) modes — instance/roots.ts, the boot preflight's too. */
export { AUDIT_DIR_CLOSED_MODE, AUDIT_DIR_OPEN_MODE };

/**
 * Set the audit directory's mode ON A DESCRIPTOR of it (O_DIRECTORY | O_NOFOLLOW: the directory
 * itself, never what a name points at). RCZ-047: CLOSED (0700) from before the next live file
 * exists until it is append-only, so no other account can look a name up in it — and Linux checks
 * search permission at every lookup (fs/namei.c may_lookup), against the directory's CURRENT mode:
 * a directory descriptor or a working directory opened earlier does not reopen the way.
 */
export function setAuditDirMode(dir: string, mode: number): void {
	const fd = openSync(dir, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW);
	try {
		fchmodSync(fd, mode);
	} finally {
		closeSync(fd);
	}
}

/** The file is its START line and nothing else (read only when it is that small). */
function onlyStartLine(livePath: string, size: number): boolean {
	if (size > 512) return false;
	const text = readFileSync(livePath, 'utf8');
	return isChainLine(text) && text.indexOf('\n') === text.length - 1;
}

/** Read at most the first line of `path` using a bounded buffer (SEC7-171). */
function readFirstLine(path: string): string {
	const fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW);
	try {
		const buf = Buffer.allocUnsafe(MAX_FIRST_LINE_BYTES);
		const n = readSync(fd, buf, 0, buf.length, 0);
		const slice = buf.subarray(0, n);
		const nl = slice.indexOf(0x0a);
		return slice.subarray(0, nl >= 0 ? nl + 1 : n).toString('utf8');
	} finally {
		closeSync(fd);
	}
}

/** Every chunk of `fd` from offset 0, at most `size` bytes each (one buffer, reused: `each` keeps none of it). */
function eachChunk(fd: number, size: number, each: (chunk: Buffer) => void): void {
	const buf = Buffer.allocUnsafe(size);
	for (let offset = 0; ; ) {
		const n = readSync(fd, buf, 0, buf.length, offset);
		if (n === 0) return;
		each(buf.subarray(0, n));
		offset += n;
	}
}

interface Scan {
	readonly bytes: number;
	readonly lines: number;
	readonly sha256: string;
	readonly prefixMatches: boolean;
}

/** Stream `fd` from offset 0 in fixed chunks: byte length, lines, sha256, and optional capture-prefix match (SEC7-171). */
function scanFd(fd: number, capture: Capture | null): Scan {
	const fullHash = createHash('sha256');
	const prefixHash = createHash('sha256');
	let bytes = 0;
	let lines = 0;
	let prefixRemaining = capture?.bytes ?? 0;
	eachChunk(fd, STREAM_CHUNK_BYTES, (chunk) => {
		fullHash.update(chunk);
		const take = Math.min(chunk.length, prefixRemaining);
		if (take > 0) prefixHash.update(chunk.subarray(0, take));
		prefixRemaining -= take;
		bytes += chunk.length;
		lines += countLines(chunk);
	});
	const prefixMatches =
		capture === null || (prefixRemaining === 0 && prefixHash.digest('hex') === capture.sha256);
	return { bytes, lines, sha256: fullHash.digest('hex'), prefixMatches };
}

function countLines(chunk: Uint8Array): number {
	let lines = 0;
	for (let at = chunk.indexOf(0x0a); at !== -1; at = chunk.indexOf(0x0a, at + 1)) lines++;
	return lines;
}

/** The sha256 of what `fd` holds on the disk, read in chunks. */
function sha256Fd(fd: number): string {
	const hash = createHash('sha256');
	eachChunk(fd, STREAM_CHUNK_BYTES, (chunk) => hash.update(chunk));
	return hash.digest('hex');
}

/** The sha256 of the file at `path`, read in chunks: a segment is never held whole. */
function sha256File(path: string): string {
	const fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW);
	try {
		return sha256Fd(fd);
	} finally {
		closeSync(fd);
	}
}

/** When the live segment began: its START line, else its first entry's ts, else its mtime. */
export function segmentStarted(livePath: string): Date {
	const first = readFirstLine(livePath);
	try {
		const parsed = JSON.parse(first) as { started?: string; ts?: string };
		const stamp = parsed.started ?? parsed.ts;
		if (typeof stamp === 'string' && !Number.isNaN(Date.parse(stamp))) return new Date(stamp);
	} catch {
		// not a JSON first line: the file's own clock
	}
	return lstatSync(livePath).mtime;
}

/** `from` plus `months` calendar months (UTC), the day clamped to the month's last (31 Oct + 1 = 30 Nov). */
export function addMonths(from: Date, months: number): Date {
	const out = new Date(from.getTime());
	const day = out.getUTCDate();
	out.setUTCDate(1);
	out.setUTCMonth(out.getUTCMonth() + months);
	const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
	out.setUTCDate(Math.min(day, last));
	return out;
}

/** Why the live file is due, or null: never without an entry (an idle host seals no empty segment); 64 MiB; a calendar month since it began. */
export function rotationDue(livePath: string, now: Date): string | null {
	const size = lstatSync(livePath).size;
	if (size === 0 || onlyStartLine(livePath, size)) return null;
	if (size >= ROTATE_BYTES) return `${size} bytes (≥ ${ROTATE_BYTES})`;
	const started = segmentStarted(livePath);
	return addMonths(started, 1) <= now
		? `began ${started.toISOString()} (a month or more ago)`
		: null;
}

/**
 * Create the next live file: its START line first, 0600, then the live file's owner — the mode and
 * the owner set ON THE O_EXCL DESCRIPTOR root created (RCZ-052: never chown/chmod by path, which
 * follows a symlink swapped in for the name), the mode first while the file is still root's. The
 * owner is read from the LOCKED live descriptor, not from a name.
 */
function prepareNext(
	dir: string,
	liveFd: number,
	seq: number,
	io: ChainIo,
	after: string | null,
): string {
	const next = join(dir, NEXT_NAME);
	const owner = fstatSync(liveFd);
	const fd = openSync(next, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
	try {
		writeAllSync(fd, startLine(seq, io.now(), after));
		fchmodSync(fd, 0o600);
		fchownSync(fd, owner.uid, owner.gid);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	return next;
}

/** Hold an EXCLUSIVE flock on `fd` (every shared append in flight done first) or refuse. */
function exclusiveLock(fd: number, path: string, io: ChainIo): void {
	const lock = flockIo();
	for (let round = 0; round < LOCK_ROUNDS; round++) {
		if (lock.tryFlock(fd, 'ex')) return;
		io.settle();
	}
	throw new Error(`audit rotate: an append still holds '${path}' — refused to rotate under it`);
}

/** Belt to the lock: the sealing file's size holds across two settles. */
function quiesce(path: string, io: ChainIo): void {
	let size = lstatSync(path).size;
	for (let round = 0; round < 50; round++) {
		io.settle();
		const now = lstatSync(path).size;
		if (now === size) return;
		size = now;
	}
	throw new Error(`audit rotate: '${path}' is still growing — refused to seal a moving file`);
}

/**
 * The swap, under an EXCLUSIVE lock on the live file: the next file (its START stamped now), link
 * aside, rename the ready file over the path, +a on it. No instant without a trail.
 *
 * THE DIRECTORY IS CLOSED AROUND THE NEW INODE (RCZ-047). The next file is the agent's (it must
 * append to it) and cannot be +a before its chown (Linux refuses chown/chmod on an append-only
 * inode). From its chown to its +a the agent could open it O_RDWR and keep that descriptor — the
 * kernel checks append-only only at open, F_SETFL, truncate and fallocate — and pwrite the next
 * segment at will. So audit/ is 0700 from before the next file exists until it is +a (and the
 * set-aside inode seized): no lookup of any name in it by another account, so no descriptor on the
 * new inode can exist before +a, and every open after +a is refused unless O_APPEND. Hence no
 * /proc fd scan: the inode is born inside the closed window, and nothing but root can name it
 * there. An append in that window waits (audit_append.ts retries EACCES within its deadline). A
 * crash inside it leaves the directory closed — safe — until the next run reopens it, after +a: the
 * agent unit wants and is ordered after the rotator unit (render/unit_agent.ts), so that run comes
 * at the latest when the agent (re)starts or the host boots, and the agent's boot preflight waits a
 * closed directory out within a bound, then names it (instance/roots.ts). A step that THROWS is
 * repaired at once (repairFailedSwap), the failure still thrown.
 */
function swapLive(dir: string, io: ChainIo, seq: number, after: string | null): void {
	const live = join(dir, AUDIT_FILE_NAME);
	const fd = openSync(live, FS.O_RDONLY | FS.O_NOFOLLOW);
	try {
		exclusiveLock(fd, live, io);
		io.window?.('locked');
		captureLive(dir, fd, io);
		io.window?.('captured');
		setAuditDirMode(dir, AUDIT_DIR_CLOSED_MODE);
		try {
			swapClosed(dir, fd, io, seq, after);
		} catch (error) {
			repairFailedSwap(dir, io); // a THROW, the process alive: never an hour closed (see below)
			throw error; // …and still a failed rotation: the unit says BROKEN
		}
		setAuditDirMode(dir, AUDIT_DIR_OPEN_MODE); // the new inode is +a: the agent may look again
		io.window?.('swapped');
	} finally {
		closeSync(fd); // releases the lock: a waiting append finds another inode and reopens
	}
}

/** The swap's steps inside the closed directory: the next file, link aside, rename over, +a, seize. */
function swapClosed(
	dir: string,
	liveFd: number,
	io: ChainIo,
	seq: number,
	after: string | null,
): void {
	const live = join(dir, AUDIT_FILE_NAME);
	const sealing = join(dir, SEALING_NAME);
	const next = prepareNext(dir, liveFd, seq, io, after);
	io.attr.appendOnly(live, false);
	io.window?.('append-off');
	linkSync(live, sealing);
	io.window?.('linked');
	renameSync(next, live);
	io.window?.('renamed');
	io.attr.appendOnly(live, true);
	protectSealing(sealing, io);
}

/**
 * A step inside the closed window THREW (a failed chattr, link, rename or seize — the process is
 * alive). Left as is, audit/ would stay 0700 until the next hourly run: every agent append waits
 * its whole deadline and fails. So the same repair the next run would make, now, in the order that
 * never opens the directory over a writable inode: `+a` on the live file (whichever inode it is),
 * the set-aside inode seized and `+a` when it is a separate one, the ready file removed (agent-
 * owned, never `+a`) — and only then the directory reopened. Any of those failing leaves it CLOSED
 * (safe; the next run's recover finishes it). The capture stays: the next run proves it (RCZ-253).
 */
function repairFailedSwap(dir: string, io: ChainIo): void {
	const live = join(dir, AUDIT_FILE_NAME);
	const sealing = join(dir, SEALING_NAME);
	try {
		io.attr.appendOnly(live, true);
		if (existsSync(sealing) && lstatSync(sealing).ino !== lstatSync(live).ino)
			protectSealing(sealing, io);
		unlinkIfPresent(join(dir, NEXT_NAME));
	} catch (error) {
		io.say(
			`[audit-rotate] the failed swap could not be repaired (${(error as Error).message}): '${dir}' stays closed until the next run`,
		);
		return;
	}
	setAuditDirMode(dir, AUDIT_DIR_OPEN_MODE);
	io.say(`[audit-rotate] the failed swap was repaired: the live file +a, '${dir}' reopened`);
}

/**
 * THE CAPTURE (RCY-101). Under the exclusive lock and while the live inode is still append-only,
 * its bytes are exactly the trail: no append is in flight (the lock), and no descriptor can rewrite
 * or truncate an append-only inode. Their length and sha256 go into a root 0400 record BEFORE +a
 * comes off for the link and the rename — the instant a descriptor the agent opened earlier could
 * clear O_APPEND, or a path open could write. The seal then proves the sealing file still begins
 * with exactly these bytes, or refuses (sealPending).
 */
function captureLive(dir: string, fd: number, io: ChainIo): void {
	io.sync(fd); // durable first: the capture never claims bytes a power cut can still take back
	const earlier = readCapture(dir);
	// SEC7-171: stream-hash live fd in fixed chunks instead of buffering the whole trail in memory.
	const scanned = scanFd(fd, earlier);
	// RCZ-253: a capture a crashed run left (recover kept it, proved) is of THIS inode, whose +a may
	// have been off since: it is replaced only by bytes that still begin with it — the chain of
	// custody from the crashed run's lock to this one has no gap a rewrite could fall into
	if (earlier !== null && !scanned.prefixMatches)
		throw rewrittenSinceCapture(join(dir, AUDIT_FILE_NAME), earlier, CRASHED_REWRITE);
	const capture: Capture = { bytes: scanned.bytes, sha256: scanned.sha256 };
	writeRootFile(join(dir, CAPTURE_NAME), `${JSON.stringify(capture)}\n`, 0o400);
}

const SEAL_REWRITE =
	"it was rewritten after the swap: refused to seal; the file is kept, root's and append-only, as evidence";
const CRASHED_REWRITE = `a rotation crashed with its append-only attribute off, and it was rewritten since: refused to drop the capture or rotate; the file and ${CAPTURE_NAME} are kept as evidence`;

/** The one refusal: `path` no longer begins with the bytes captured under the lock. */
function rewrittenSinceCapture(path: string, capture: Capture, why: string): Error {
	return new Error(
		`audit rotate: '${path}' no longer begins with the ${capture.bytes} bytes captured under the lock (sha256 ${capture.sha256}) — ${why}`,
	);
}

/** The capture of the pending seal, or null (none: a sealing file from before RCY-101). */
function readCapture(dir: string): Capture | null {
	const path = join(dir, CAPTURE_NAME);
	if (!existsSync(path)) return null;
	return JSON.parse(readFileSync(path, 'utf8')) as Capture;
}

/**
 * The old live inode, now `.sealing.jsonl`, becomes root's alone and append-only BEFORE the lock
 * is released (RCY-101): the agent account can no longer open it for writing, and no descriptor
 * can truncate or rewrite it. Also every leftover a crash left (recover), before it is read.
 */
function protectSealing(sealing: string, io: ChainIo): void {
	io.seize(sealing);
	io.attr.appendOnly(sealing, true);
}

/**
 * The sealing file, proved against the capture: it must BEGIN with exactly the captured bytes, or the
 * seal is refused and the file kept as evidence (root 0400 +a). Bytes beyond the capture came from a
 * writer that bypassed the append lock: they are sealed too (evidence), and said. Read under an
 * exclusive lock (belt: no honest append can still be in it), which `fd` holds until the segment is
 * written.
 */
function proveSealing(fd: number, sealing: string, capture: Capture | null, io: ChainIo): Scan {
	exclusiveLock(fd, sealing, io);
	quiesce(sealing, io);
	const scan = scanFd(fd, capture);
	if (capture === null) return scan;
	if (!scan.prefixMatches) throw rewrittenSinceCapture(sealing, capture, SEAL_REWRITE);
	if (scan.bytes > capture.bytes) {
		io.say(
			`[audit-rotate] WARNING: ${scan.bytes - capture.bytes} byte(s) reached '${sealing}' after the capture — a writer bypassed the append lock; sealed as evidence`,
		);
	}
	return scan;
}

/**
 * Write the segment — the header, then the sealing file's bytes, each piece a gzip member — and
 * return its sha256, only once what the DISK holds is what was compressed and what was compressed is
 * what was proved (RDA-572): the caller removes the only other copy on the strength of it.
 */
function writeSegment(path: string, header: SealHeader, sealingFd: number, proved: Scan): string {
	return createRootFile(path, 0o400, (fd) => {
		const sealedHash = createHash('sha256');
		const contentHash = createHash('sha256');
		const put = (plain: Uint8Array): void => {
			const member = gzipSync(plain);
			sealedHash.update(member);
			writeAllSync(fd, member);
		};
		put(Buffer.from(`${JSON.stringify(header)}\n`));
		eachChunk(sealingFd, SEAL_CHUNK_BYTES, (chunk) => {
			contentHash.update(chunk);
			put(chunk);
		});
		const sealed = sealedHash.digest('hex');
		if (contentHash.digest('hex') !== proved.sha256 || sha256Fd(fd) !== sealed)
			throw new Error(
				`audit rotate: '${path}' does not read back as the bytes sealed — nothing was chained or removed; the next run seals again`,
			);
		return sealed;
	});
}

/** Seal `.sealing.jsonl` as segment `seq`: header + content, gzip, 0400, +i; then the head. */
function sealPending(dir: string, io: ChainIo): Head {
	const sealing = join(dir, SEALING_NAME);
	const fd = openSync(sealing, FS.O_RDONLY | FS.O_NOFOLLOW);
	let head: Head;
	let lines: number;
	try {
		const capture = readCapture(dir);
		const proved = proveSealing(fd, sealing, capture, io);
		lines = proved.lines;
		const prev = readHead(dir);
		const startProblem = startProblemOf(readFirstLine(sealing), prev);
		head = sealAs(dir, fd, sealHeader(prev, proved, capture, startProblem, io.now()), proved, io);
	} finally {
		closeSync(fd);
	}
	// the head is flushed (writeRootFile: file + directory) before the only other copy goes
	writeRootFile(join(dir, CHAIN_HEAD), `${JSON.stringify(head)}\n`, 0o444);
	io.window?.('head');
	dropSealing(dir, sealing, io);
	io.say(`[audit-rotate] sealed ${head.name} (${lines} lines, sha256 ${head.sha256})`);
	return head;
}

/**
 * Every live file after the first rotation begins with the START line root wrote into it. One that
 * does not was replaced or re-created (a restore, a hand, an apply over a missing trail): the entries
 * since the last seal may be gone. It is still sealed (no entry is thrown away for it), and the seal
 * SAYS it, so the gap stays a break of the chain and never becomes a valid link (RDA-1764).
 */
function sealHeader(
	prev: Head | null,
	proved: Scan,
	capture: Capture | null,
	startProblem: string | null,
	now: Date,
): SealHeader {
	return {
		audit_chain: 'seal',
		seq: (prev?.seq ?? 0) + 1,
		prev: prev === null ? null : { name: prev.name, sha256: prev.sha256 },
		sealed_at: now.toISOString(),
		bytes: proved.bytes,
		lines: proved.lines,
		...(capture === null ? {} : { captured_bytes: capture.bytes, captured_sha256: capture.sha256 }),
		...(startProblem === null ? {} : { start_problem: startProblem }),
	};
}

/** The segment `header` describes, on disk and immutable; the head that will name it. */
function sealAs(dir: string, sealingFd: number, header: SealHeader, proved: Scan, io: ChainIo): Head {
	const segments = join(dir, SEGMENT_DIR);
	mkdirSync(segments, { recursive: true, mode: 0o755 });
	const name = segmentName(header.seq);
	const path = join(segments, name);
	// a crash after this write and before the head left it unheaded: it is this seal, redone
	if (existsSync(path)) {
		assertSameSeal(path, header);
		io.attr.immutable(path, false);
	}
	const digest = writeSegment(path, header, sealingFd, proved);
	io.window?.('segment');
	io.attr.immutable(path, true);
	io.window?.('sealed');
	return {
		seq: header.seq,
		name,
		sha256: digest,
		sealed_at: header.sealed_at,
		content_sha256: proved.sha256,
	};
}

/** The segment on disk under this seal's name must be this same seal, or it is kept as it is (RDA-1425). */
function assertSameSeal(path: string, header: SealHeader): void {
	const found = sealHeaderOf(path);
	const identity = (seal: SealHeader): string =>
		JSON.stringify([seal.seq, seal.prev, seal.captured_sha256 ?? seal.bytes]);
	if (identity(found) === identity(header)) return;
	throw new Error(
		`audit rotate: '${path}' is already sealed with other entries — refused to replace it; the segment and ${SEALING_NAME} are kept as evidence`,
	);
}

/**
 * The capture goes, then the sealing link (its +a first: an append-only inode cannot be unlinked).
 * Capture FIRST: a crash between the two leaves a sealing file the head already covers (recover
 * removes it), never a capture beside a live file it does not describe (RCZ-253: recover would
 * prove the NEW live file against it and refuse).
 */
function dropSealing(dir: string, sealing: string, io: ChainIo): void {
	dropCapture(dir);
	io.window?.('unsealing');
	io.attr.appendOnly(sealing, false);
	unlinkSync(sealing);
}

function dropCapture(dir: string): void {
	const path = join(dir, CAPTURE_NAME);
	if (existsSync(path)) unlinkSync(path);
}

/**
 * RCZ-253: a crash before the rename leaves the live path the OLD inode, its +a possibly off since
 * 'append-off' — the agent could rewrite or truncate it until the next run. That run proves the
 * live file still BEGINS with the captured bytes, and KEEPS the capture: the next captureLive (under
 * the lock) proves it again before replacing it, so no instant between the crashed run's lock and
 * the next seal escapes the proof. Appends after the crash only add (honest); a rewrite does not —
 * refused like readSealing: the file and the capture are kept as evidence, and every later run
 * refuses again (the unit reports BROKEN, audit_rotate_main.ts).
 */
function proveLiveKeepsCapture(dir: string, live: string): void {
	const capture = readCapture(dir);
	if (capture === null) return;
	const fd = openSync(live, FS.O_RDONLY | FS.O_NOFOLLOW);
	let prefixMatches: boolean;
	try {
		// SEC7-171: stream-check capture prefix in fixed chunks.
		prefixMatches = scanFd(fd, capture).prefixMatches;
	} finally {
		closeSync(fd);
	}
	if (!prefixMatches) throw rewrittenSinceCapture(live, capture, CRASHED_REWRITE);
}

/**
 * The no-sealing-file case's capture: proved against the live file — unless it is STALE. The
 * pre-RCZ-253 dropSealing unlinked the sealing link FIRST and the capture second; a crash between
 * them (state an upgrade inherits) left a capture of the segment chain.head already sealed beside
 * a NEW live file, which never begins with it: proving it would refuse on every run for an intact
 * trail. Stale = the head's own segment (its sha256 the head's) sealed exactly these captured bytes
 * (`captured_bytes` and the prefix's sha256): dropped and said, no proof. Unambiguous: a genuine
 * capture is of the live file, whose START names the NEXT seq, never a prefix of the head's body.
 */
function proveOrDropCapture(dir: string, live: string, io: ChainIo): void {
	const capture = readCapture(dir);
	const sealedAs = capture === null ? null : segmentSealingCapture(dir, capture);
	if (sealedAs === null) {
		proveLiveKeepsCapture(dir, live);
		return;
	}
	dropCapture(dir);
	io.say(
		`[audit-rotate] ${CAPTURE_NAME} was left by a crash after ${sealedAs} was sealed (it describes that segment, not the live file): removed`,
	);
}

/**
 * The head's segment name when it sealed exactly `capture`'s bytes, else null. Only a segment that IS
 * the head's (its sha256) excuses a capture: anything else excuses nothing.
 */
function segmentSealingCapture(dir: string, capture: Capture): string | null {
	const head = readHead(dir);
	if (head === null) return null;
	const path = join(dir, SEGMENT_DIR, head.name);
	if (!existsSync(path) || sha256File(path) !== head.sha256) return null;
	const header = sealHeaderOf(path);
	return header.captured_bytes === capture.bytes && header.captured_sha256 === capture.sha256
		? head.name
		: null;
}

/** A crash's leftovers: a pending seal is finished; a ready file that never swapped is removed. */
function recover(dir: string, io: ChainIo): void {
	const sealing = join(dir, SEALING_NAME);
	const live = join(dir, AUDIT_FILE_NAME);
	if (!existsSync(sealing)) {
		recoverBeforeLink(dir, live, io);
		return;
	}
	if (lstatSync(sealing).ino === lstatSync(live).ino) {
		undoHalfSwap(dir, live, sealing, io);
		return;
	}
	finishSealing(dir, sealing, io);
}

/**
 * Crashed after the capture, before the link: nothing was set aside — but the live inode may have
 * been without +a since 'append-off': its captured prefix proved first (RCZ-253). A capture the
 * head's segment already sealed is a leftover, not a proof owed (proveOrDropCapture). The capture
 * stays until the next captureLive proves and replaces it.
 */
function recoverBeforeLink(dir: string, live: string, io: ChainIo): void {
	proveOrDropCapture(dir, live, io);
	unlinkIfPresent(join(dir, NEXT_NAME));
}

/**
 * Crashed (or failed) between the link and the rename: the live path is still the old file, and
 * the agent may have appended to it since. UNDO the half swap (the sealing name is only a second
 * link to the live inode; the ready file's START was stamped before those appends) — the run then
 * rotates afresh under the lock, with a START dated after every entry it seals (review of
 * f625296fa1 #6). Never rename the stale ready file over the live trail.
 *
 * The inode may be APPEND-ONLY (a failed swap's repair re-asserted +a on it, or a refused run's
 * finally did) and the kernel refuses to unlink a name of an append-only inode (may_delete: EPERM)
 * — every later run would fail here for good (final review, S2). So +a comes off for the unlink
 * INSIDE A CLOSED DIRECTORY (RCZ-047: no other account can look the trail up while it is -a), then
 * back on; rotateAudit's finally reopens the directory only after its own +a. The capture stays:
 * the fresh swap's captureLive proves it again, so a descriptor that cleared O_APPEND meanwhile
 * cannot rewrite unseen.
 */
function undoHalfSwap(dir: string, live: string, sealing: string, io: ChainIo): void {
	proveLiveKeepsCapture(dir, live); // RCZ-253: never drop the proof unread
	setAuditDirMode(dir, AUDIT_DIR_CLOSED_MODE);
	io.attr.appendOnly(live, false);
	unlinkIfPresent(join(dir, NEXT_NAME));
	unlinkSync(sealing);
	io.attr.appendOnly(live, true);
	io.say(`[audit-rotate] an interrupted swap was undone; the rotation runs again`);
}

/**
 * Crashed after the rename: the old inode is set aside. It may still be the agent's: root's before
 * any read. A crash AFTER protectSealing left it +a, and the kernel refuses chown/chmod on an
 * append-only inode (EPERM): clear +a first, or every later run fails here for good (review of
 * 3b21825d40, S2). Harmless when already root's 0400: no other account can open it for writing.
 * Sealed, head written, crashed before the unlink: the head already covers it — never twice.
 */
function finishSealing(dir: string, sealing: string, io: ChainIo): void {
	unlinkIfPresent(join(dir, NEXT_NAME));
	io.attr.appendOnly(sealing, false);
	protectSealing(sealing, io);
	const head = readHead(dir);
	if (head?.content_sha256 !== undefined) {
		const fd = openSync(sealing, FS.O_RDONLY | FS.O_NOFOLLOW);
		let digest: string;
		try {
			// SEC7-171: stream-hash .sealing.jsonl in fixed chunks.
			digest = scanFd(fd, null).sha256;
		} finally {
			closeSync(fd);
		}
		if (head.content_sha256 === digest) {
			dropSealing(dir, sealing, io);
			io.say(`[audit-rotate] ${SEALING_NAME} was already sealed as ${head.name}: removed`);
			return;
		}
	}
	sealPending(dir, io);
}

/**
 * recover, then — every run, a refused recovery too — +a on the live file, whatever an earlier run
 * left (idempotent), THEN the directory reopened (RCZ-047: a crash inside the swap left it closed).
 * A failed +a throws first and leaves it closed: never an open directory over a writable trail.
 *
 * THE PRIMARY ERROR WINS (review r4): a recovery REFUSED as evidence (RCZ-253, "rewritten since
 * capture … kept as evidence") is the run's verdict. If the +a or the reopen then fails too, that
 * failure is said on the journal and the REFUSAL is what is thrown (and reported BROKEN by the
 * entry) — never replaced by a chattr or chmod message. Without a refusal, the +a/reopen failure
 * is thrown as before.
 */
function recoverThenReopen(dir: string, io: ChainIo): void {
	let refusal: unknown = null;
	try {
		refuseLostHead(dir);
		recover(dir, io);
	} catch (error) {
		refusal = error;
	}
	try {
		reassertAndReopen(dir, io);
	} catch (error) {
		if (refusal === null) throw error;
		io.say(
			`[audit-rotate] WARNING: after the refused recovery, re-asserting +a / reopening '${dir}' failed too — ${(error as Error).message}`,
		);
	}
	if (refusal !== null) throw refusal;
}

/** +a on the live file (when there is one), THEN the directory reopened. */
function reassertAndReopen(dir: string, io: ChainIo): void {
	const live = join(dir, AUDIT_FILE_NAME);
	if (existsSync(live)) io.attr.appendOnly(live, true);
	setAuditDirMode(dir, AUDIT_DIR_OPEN_MODE);
}

/** One timer run: finish a crashed rotation, rotate when due, prune when declared. */
export function rotateAudit(
	dir: string,
	io: ChainIo,
	deleteAfterMonths: number | null = null,
): Head | null {
	const live = join(dir, AUDIT_FILE_NAME);
	recoverThenReopen(dir, io);
	const why = rotationDue(live, io.now());
	let sealed: Head | null = null;
	if (why !== null) {
		const seq = (readHead(dir)?.seq ?? 0) + 1;
		swapLive(dir, io, seq + 1, segmentName(seq));
		io.say(`[audit-rotate] rotating ${live}: ${why}`);
		sealed = sealPending(dir, io);
	}
	if (deleteAfterMonths !== null) pruneSegments(dir, io, deleteAfterMonths);
	return sealed;
}

/** A segment's seal header: its first line, from its first compressed bytes (the rest is never inflated). */
function sealHeaderOf(path: string): SealHeader {
	const fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW);
	const start = Buffer.allocUnsafe(HEADER_READ_BYTES);
	let size: number;
	try {
		size = readSync(fd, start, 0, start.length, 0);
	} finally {
		closeSync(fd);
	}
	const text = gunzipSync(start.subarray(0, size), { finishFlush: ZLIB.Z_SYNC_FLUSH });
	return JSON.parse(text.subarray(0, text.indexOf(0x0a)).toString('utf8')) as SealHeader;
}

/** The DECLARED retention only: a segment sealed `months` ago or more leaves a tombstone, then goes. */
export function pruneSegments(dir: string, io: ChainIo, months: number): string[] {
	const segments = join(dir, SEGMENT_DIR);
	if (!existsSync(segments)) return [];
	const pruned: string[] = [];
	for (const name of readdirSync(segments)
		.filter((n) => n.endsWith('.jsonl.gz'))
		.sort()) {
		const path = join(segments, name);
		const header = sealHeaderOf(path);
		if (addMonths(new Date(header.sealed_at), months) > io.now()) continue;
		const stone = {
			seq: header.seq,
			name,
			sha256: sha256File(path),
			sealed_at: header.sealed_at,
			pruned_at: io.now().toISOString(),
			reason: `audit_retention_months=${months}`,
		};
		writeRootFile(join(segments, tombstoneName(header.seq)), `${JSON.stringify(stone)}\n`, 0o444);
		io.attr.immutable(path, false);
		unlinkSync(path);
		pruned.push(name);
		io.say(`[audit-rotate] pruned ${name} (declared retention ${months} months; tombstone kept)`);
	}
	return pruned;
}

/** One link of the chain as found on disk, or the problem with it. */
function linkAt(
	segments: string,
	seq: number,
	expectedPrev: ChainLink | null,
): { link: ChainLink | null; problem: string | null; pruned: boolean } {
	const name = segmentName(seq);
	const path = join(segments, name);
	const stone = join(segments, tombstoneName(seq));
	if (existsSync(path)) {
		const link: ChainLink = { name, sha256: sha256File(path) };
		let header: SealHeader;
		try {
			header = sealHeaderOf(path);
		} catch {
			return {
				link: null,
				problem: `${name}: not a readable sealed segment (gzip or header broken)`,
				pruned: false,
			};
		}
		if (header.seq !== seq)
			return { link: null, problem: `${name}: its header says seq ${header.seq}`, pruned: false };
		if (JSON.stringify(header.prev) !== JSON.stringify(expectedPrev)) {
			return {
				// the break is reported HERE; the walk goes on from what is on disk (no cascade)
				link,
				problem: `${name}: its header names the previous segment ${JSON.stringify(header.prev)}, the chain has ${JSON.stringify(expectedPrev)}`,
				pruned: false,
			};
		}
		const gap = header.start_problem;
		return { link, problem: gap === undefined ? null : `${name}: sealed from a trail that ${gap}`, pruned: false };
	}
	if (existsSync(stone)) {
		const record = JSON.parse(readFileSync(stone, 'utf8')) as ChainLink;
		return { link: { name: record.name, sha256: record.sha256 }, problem: null, pruned: true };
	}
	return { link: null, problem: `${name}: missing (no segment, no tombstone)`, pruned: false };
}

export interface ChainVerdict {
	readonly ok: boolean;
	readonly segments: number;
	readonly pruned: number;
	readonly problems: readonly string[];
}

/** The START record a trail file's first line is, or null: any other line, or a cut one. */
function startOf(first: string): { seq: number; after: string | null } | null {
	if (!isChainLine(first)) return null;
	try {
		return JSON.parse(first) as { seq: number; after: string | null };
	} catch {
		return null;
	}
}

/** What is wrong with a trail file beginning with `first` after `head`, or null (before any head: nothing to continue). */
function startProblemOf(first: string, head: Head | null): string | null {
	if (head === null) return null;
	const start = startOf(first);
	const newest = `${CHAIN_HEAD} is seq ${head.seq} (${head.name})`;
	if (start === null) return `has no START line, ${newest}: entries written since that seal may be missing`;
	if (start.seq === head.seq + 1 && start.after === head.name) return null;
	return `has a START line that continues seq ${start.seq - 1} (${start.after}), ${newest}`;
}

/** The live file is there and begins with the START line that continues the head (RDA-1764). */
function liveStartProblems(dir: string, head: Head): string[] {
	const live = join(dir, AUDIT_FILE_NAME);
	if (!existsSync(live))
		return [`${AUDIT_FILE_NAME}: missing, ${CHAIN_HEAD} is seq ${head.seq} (${head.name}): the entries written since that seal are gone`];
	// SEC7-171: read only the bounded first line rather than loading the entire live trail.
	const problem = startProblemOf(readFirstLine(live), head);
	return problem === null ? [] : [`${AUDIT_FILE_NAME}: ${problem}`];
}

/**
 * What shows that a seal NEWER than `head` was made, so chain.head was lost or put back old (RDA-1425).
 * Sealed names beyond the head — except the next segment while its trail is still set aside: that seal
 * crashed before the head. With no head at all, also a trail whose START line continues a sealed segment;
 * the trail that started first is the set-aside one when there is one.
 */
function lostHeadProblems(dir: string, head: Head | null): string[] {
	const pending = existsSync(join(dir, SEALING_NAME));
	const next = (head?.seq ?? 0) + 1;
	const state = head === null ? 'missing' : `is seq ${head.seq}`;
	const problems = sealedNames(dir)
		.filter((name) => Number(name.slice(6, 12)) >= next && !(pending && name === segmentName(next)))
		.map((name) => `${CHAIN_HEAD}: ${state}, but ${SEGMENT_DIR}/${name} is sealed`);
	const oldest = join(dir, pending ? SEALING_NAME : AUDIT_FILE_NAME);
	if (head !== null || !existsSync(oldest)) return problems;
	const after = startOf(readFirstLine(oldest))?.after ?? null;
	return after === null ? problems : [...problems, `${CHAIN_HEAD}: missing, but the trail continues ${after}`];
}

/** The segments and tombstones on disk, by name; a `.tmp` is a write that was cut (createRootFile), never a seal. */
function sealedNames(dir: string): string[] {
	const segments = join(dir, SEGMENT_DIR);
	if (!existsSync(segments)) return [];
	return readdirSync(segments)
		.filter((name) => /^audit\.\d{6}\./.test(name) && !name.endsWith('.tmp'))
		.sort();
}

/** No swap and no seal over a chain whose head was lost: the next seal would take a sealed segment's name. */
function refuseLostHead(dir: string): void {
	const problems = lostHeadProblems(dir, readHead(dir));
	if (problems.length === 0) return;
	throw new Error(
		`audit rotate: refused, nothing is rotated or sealed until ${CHAIN_HEAD} is put back (publication host operations, "The audit trail") — ${problems.join('; ')}`,
	);
}

/** Walk the chain from segment 1 to chain.head; every link and the head must agree. */
export function verifyChain(dir: string): ChainVerdict {
	const head = readHead(dir);
	if (head === null) {
		const lost = lostHeadProblems(dir, null);
		return { ok: lost.length === 0, segments: 0, pruned: 0, problems: lost };
	}
	const segments = join(dir, SEGMENT_DIR);
	const problems: string[] = [];
	let prev: ChainLink | null = null;
	let pruned = 0;
	for (let seq = 1; seq <= head.seq; seq++) {
		const at = linkAt(segments, seq, prev);
		if (at.problem !== null) problems.push(at.problem);
		if (at.pruned) pruned++;
		prev = at.link;
	}
	if (prev === null || prev.name !== head.name || prev.sha256 !== head.sha256) {
		problems.push(
			`${CHAIN_HEAD}: names ${head.name} sha256 ${head.sha256}, the newest segment on disk is ${prev === null ? 'unreadable' : `${prev.name} sha256 ${prev.sha256}`}`,
		);
	}
	problems.push(...liveStartProblems(dir, head));
	const after = sealedNames(dir).filter((name) => Number(name.slice(6, 12)) > head.seq);
	for (const name of after) problems.push(`${name}: beyond ${CHAIN_HEAD} (seq ${head.seq})`);
	return { ok: problems.length === 0, segments: head.seq, pruned, problems };
}
