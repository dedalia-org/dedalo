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
 * where.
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
 * RETENTION: everything is kept. Deleting is only the declaration's explicit
 * `audit_retention_months` (layout.ts), passed as `--delete-after-months`: a pruned segment
 * leaves a root tombstone with its name and sha256, so the chain still verifies (and says so).
 *
 * A CRASH MID-ROTATION is finished by the next run, at any step: a `.sealing.jsonl` the head
 * already covers (its content sha256 is the head's `content_sha256`: sealed, crashed before the
 * unlink) is only unlinked; any other is seized (root 0400, +a) BEFORE it is read, then sealed
 * against its capture; a capture with no sealing file (crashed before the link) is dropped; a `.next.jsonl` that never replaced the live file
 * is removed. EVERY run then re-asserts +a on the live file (a crash or a failed chattr after the
 * rename would otherwise leave it truncatable until the next rotation).
 *
 * Root-run only through audit_rotate_main.ts; the drill (tests/audit_chain.test.ts) drives the
 * same functions on a scratch audit directory with the attribute calls recorded.
 */
import { createHash } from 'node:crypto';
import {
	chmodSync,
	chownSync,
	closeSync,
	existsSync,
	constants as FS,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { AUDIT_FILE_NAME } from './instance/roots';
import { flockIo } from './provision/flock';

export const SEGMENT_DIR = 'segments';
export const CHAIN_HEAD = 'chain.head';
export const SEALING_NAME = '.sealing.jsonl';
export const NEXT_NAME = '.next.jsonl';
/** Root's record of the bytes the swap captured under the lock (RCY-101): `{bytes, sha256}`, root 0400. */
export const CAPTURE_NAME = '.sealing.capture.json';
export const ROTATE_LOCK = '.rotate.lock';
/** Rotate at this size, whatever the age. */
export const ROTATE_BYTES = 64 * 1024 * 1024;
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
	| 'head';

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

/** Write a small root file whole: temp, fsync, rename, its final mode, then its directory flushed. */
function writeRootFile(path: string, text: string | Uint8Array, mode: number): void {
	const temp = `${path}.tmp`;
	const fd = openSync(temp, FS.O_WRONLY | FS.O_CREAT | FS.O_TRUNC | FS.O_NOFOLLOW, 0o600);
	try {
		if (typeof text === 'string') writeSync(fd, text);
		else writeSync(fd, text);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(temp, path);
	chmodSync(path, mode);
	fsyncDir(dirname(path));
}

/** The file is its START line and nothing else (read only when it is that small). */
function onlyStartLine(livePath: string, size: number): boolean {
	if (size > 512) return false;
	const text = readFileSync(livePath, 'utf8');
	return isChainLine(text) && text.indexOf('\n') === text.length - 1;
}

/** When the live segment began: its START line, else its first entry's ts, else its mtime. */
export function segmentStarted(livePath: string): Date {
	const text = readFileSync(livePath, 'utf8');
	const first = text.slice(0, text.indexOf('\n') + 1 || text.length);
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

/** Create the next live file: the live file's owner, 0600, its START line first. */
function prepareNext(
	dir: string,
	live: string,
	seq: number,
	io: ChainIo,
	after: string | null,
): string {
	const next = join(dir, NEXT_NAME);
	const owner = lstatSync(live);
	const fd = openSync(next, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
	try {
		writeSync(fd, startLine(seq, io.now(), after));
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	chownSync(next, owner.uid, owner.gid);
	chmodSync(next, 0o600);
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
 */
function swapLive(dir: string, io: ChainIo, seq: number, after: string | null): void {
	const live = join(dir, AUDIT_FILE_NAME);
	const sealing = join(dir, SEALING_NAME);
	const fd = openSync(live, FS.O_RDONLY | FS.O_NOFOLLOW);
	try {
		exclusiveLock(fd, live, io);
		io.window?.('locked');
		captureLive(dir, fd, io);
		io.window?.('captured');
		const next = prepareNext(dir, live, seq, io, after);
		io.attr.appendOnly(live, false);
		io.window?.('append-off');
		linkSync(live, sealing);
		io.window?.('linked');
		renameSync(next, live);
		io.window?.('renamed');
		io.attr.appendOnly(live, true);
		protectSealing(sealing, io);
		io.window?.('swapped');
	} finally {
		closeSync(fd); // releases the lock: a waiting append finds another inode and reopens
	}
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
	const content = readFileSync(fd);
	const capture: Capture = { bytes: content.length, sha256: sha256(content) };
	writeRootFile(join(dir, CAPTURE_NAME), `${JSON.stringify(capture)}\n`, 0o400);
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
 * The sealing file's bytes, proved against the capture: they must BEGIN with exactly the captured
 * bytes, or the seal is refused and the file kept as evidence (root 0400 +a). Bytes beyond the
 * capture came from a writer that bypassed the append lock: they are sealed too (evidence), and
 * said. Read under an exclusive lock (belt: no honest append can still be in it).
 */
function readSealing(
	dir: string,
	sealing: string,
	io: ChainIo,
): { content: Buffer; captured: number | null } {
	const fd = openSync(sealing, FS.O_RDONLY | FS.O_NOFOLLOW);
	let content: Buffer;
	try {
		exclusiveLock(fd, sealing, io);
		quiesce(sealing, io);
		content = readFileSync(fd);
	} finally {
		closeSync(fd);
	}
	const capture = readCapture(dir);
	if (capture === null) return { content, captured: null };
	const head = content.subarray(0, capture.bytes);
	if (head.length !== capture.bytes || sha256(head) !== capture.sha256) {
		throw new Error(
			`audit rotate: '${sealing}' no longer begins with the ${capture.bytes} bytes captured under the lock (sha256 ${capture.sha256}) — it was rewritten after the swap: refused to seal; the file is kept, root's and append-only, as evidence`,
		);
	}
	if (content.length > capture.bytes) {
		io.say(
			`[audit-rotate] WARNING: ${content.length - capture.bytes} byte(s) reached '${sealing}' after the capture — a writer bypassed the append lock; sealed as evidence`,
		);
	}
	return { content, captured: capture.bytes };
}

function countLines(content: Uint8Array): number {
	let lines = 0;
	for (const byte of content) if (byte === 0x0a) lines++;
	return lines;
}

/** Seal `.sealing.jsonl` as segment `seq`: header + content, gzip, 0400, +i; then the head. */
function sealPending(dir: string, io: ChainIo): Head {
	const sealing = join(dir, SEALING_NAME);
	const { content, captured } = readSealing(dir, sealing, io);
	const prev = readHead(dir);
	const seq = (prev?.seq ?? 0) + 1;
	const header: SealHeader = {
		audit_chain: 'seal',
		seq,
		prev: prev === null ? null : { name: prev.name, sha256: prev.sha256 },
		sealed_at: io.now().toISOString(),
		bytes: content.length,
		lines: countLines(content),
		...(captured === null ? {} : { captured_bytes: captured }),
	};
	const sealed = gzipSync(Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), content]));
	const segments = join(dir, SEGMENT_DIR);
	mkdirSync(segments, { recursive: true, mode: 0o755 });
	const name = segmentName(seq);
	const path = join(segments, name);
	// a crash after this write and before the head left it unheaded: it is this seal, redone
	if (existsSync(path)) io.attr.immutable(path, false);
	writeRootFile(path, sealed, 0o400);
	io.window?.('segment');
	io.attr.immutable(path, true);
	io.window?.('sealed');
	const head: Head = {
		seq,
		name,
		sha256: sha256(sealed),
		sealed_at: header.sealed_at,
		content_sha256: sha256(content),
	};
	// the head is flushed (writeRootFile: file + directory) before the only other copy goes
	writeRootFile(join(dir, CHAIN_HEAD), `${JSON.stringify(head)}\n`, 0o444);
	io.window?.('head');
	dropSealing(dir, sealing, io);
	io.say(`[audit-rotate] sealed ${name} (${header.lines} lines, sha256 ${head.sha256})`);
	return head;
}

/** The sealing link goes (its +a first: an append-only inode cannot be unlinked), then its capture. */
function dropSealing(dir: string, sealing: string, io: ChainIo): void {
	io.attr.appendOnly(sealing, false);
	unlinkSync(sealing);
	dropCapture(dir);
}

function dropCapture(dir: string): void {
	const path = join(dir, CAPTURE_NAME);
	if (existsSync(path)) unlinkSync(path);
}

/** A crash's leftovers: a pending seal is finished; a ready file that never swapped is removed. */
function recover(dir: string, io: ChainIo): void {
	const sealing = join(dir, SEALING_NAME);
	const next = join(dir, NEXT_NAME);
	const live = join(dir, AUDIT_FILE_NAME);
	if (existsSync(sealing) && lstatSync(sealing).ino === lstatSync(live).ino) {
		// crashed between the link and the rename: the live path is still the old file, and the
		// agent may have appended to it since. UNDO the half swap (the sealing name is only a second
		// link to the live inode; the ready file's START was stamped before those appends) — the
		// run then rotates afresh under the lock, with a START dated after every entry it seals
		// (review of f625296fa1 #6). Never rename the stale ready file over the live trail.
		if (existsSync(next)) unlinkSync(next);
		unlinkSync(sealing);
		dropCapture(dir);
		io.attr.appendOnly(live, true);
		io.say(`[audit-rotate] an interrupted swap was undone; the rotation runs again`);
		return;
	} else if (existsSync(next)) {
		unlinkSync(next);
	}
	if (!existsSync(sealing)) {
		// crashed after the capture, before the link: nothing was set aside
		dropCapture(dir);
		return;
	}
	// a crash after the rename may have left the old inode the agent's: root's before any read.
	// A crash AFTER protectSealing left it +a, and the kernel refuses chown/chmod on an append-only
	// inode (EPERM): clear +a first, or every later run fails here for good (review of 3b21825d40,
	// S2). Harmless when already root's 0400: no other account can open it for writing.
	io.attr.appendOnly(sealing, false);
	protectSealing(sealing, io);
	// sealed, head written, crashed before the unlink: the head already covers it — never twice
	const head = readHead(dir);
	if (head?.content_sha256 !== undefined && head.content_sha256 === sha256(readFileSync(sealing))) {
		dropSealing(dir, sealing, io);
		io.say(`[audit-rotate] ${SEALING_NAME} was already sealed as ${head.name}: removed`);
		return;
	}
	sealPending(dir, io);
}

/** One timer run: finish a crashed rotation, rotate when due, prune when declared. */
export function rotateAudit(
	dir: string,
	io: ChainIo,
	deleteAfterMonths: number | null = null,
): Head | null {
	recover(dir, io);
	const live = join(dir, AUDIT_FILE_NAME);
	// every run: +a on the live file, whatever an earlier run left (idempotent)
	if (existsSync(live)) io.attr.appendOnly(live, true);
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

function sealHeaderOf(path: string): SealHeader {
	const text = gunzipSync(readFileSync(path)).toString('utf8');
	return JSON.parse(text.slice(0, text.indexOf('\n'))) as SealHeader;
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
			sha256: sha256(readFileSync(path)),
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
		const bytes = readFileSync(path);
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
				link: { name, sha256: sha256(bytes) },
				problem: `${name}: its header names the previous segment ${JSON.stringify(header.prev)}, the chain has ${JSON.stringify(expectedPrev)}`,
				pruned: false,
			};
		}
		return { link: { name, sha256: sha256(bytes) }, problem: null, pruned: false };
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

/** The live file's START line, when it has one, continues the head. */
function liveStartProblems(dir: string, head: Head): string[] {
	const live = join(dir, AUDIT_FILE_NAME);
	if (!existsSync(live)) return [];
	const text = readFileSync(live, 'utf8');
	const first = text.slice(0, text.indexOf('\n') + 1 || text.length);
	if (!isChainLine(first)) return [];
	const start = JSON.parse(first) as { seq: number; after: string | null };
	return start.seq === head.seq + 1 && start.after === head.name
		? []
		: [
				`${AUDIT_FILE_NAME}: its START line continues seq ${start.seq - 1} (${start.after}), ${CHAIN_HEAD} is seq ${head.seq} (${head.name})`,
			];
}

/** Walk the chain from segment 1 to chain.head; every link and the head must agree. */
export function verifyChain(dir: string): ChainVerdict {
	const head = readHead(dir);
	if (head === null) return { ok: true, segments: 0, pruned: 0, problems: [] };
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
	const after = existsSync(segments)
		? readdirSync(segments).filter(
				(n) => /^audit\.\d{6}\./.test(n) && Number(n.slice(6, 12)) > head.seq,
			)
		: [];
	for (const name of after) problems.push(`${name}: beyond ${CHAIN_HEAD} (seq ${head.seq})`);
	return { ok: problems.length === 0, segments: head.seq, pruned, problems };
}
