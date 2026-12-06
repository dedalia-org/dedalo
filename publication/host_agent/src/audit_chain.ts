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
 * NO LINE IS LOST TO A ROTATION. The agent opens the trail by path for every line (audit.ts, flag
 * 'a', never a held descriptor) and cannot create a file in root's audit/. So root never leaves
 * the path empty: it LINKS the live file aside (`.sealing.jsonl`), then RENAMES a ready agent-owned
 * file over the path (one atomic step), sets +a on it, and waits until the old inode stops
 * growing (an append that opened it just before the rename) before it hashes anything. The new
 * live file's first line is a START line (`{"audit_chain":"start",…}`, written before the swap):
 * a reader that reaches it knows the lines before it are in sealed segments (init/pair.ts).
 *
 * RETENTION: everything is kept. Deleting is only the declaration's explicit
 * `audit_retention_months` (layout.ts), passed as `--delete-after-months`: a pruned segment
 * leaves a root tombstone with its name and sha256, so the chain still verifies (and says so).
 *
 * A CRASH MID-ROTATION is finished by the next run: a `.sealing.jsonl` left behind is sealed
 * first; a `.next.jsonl` that never replaced the live file is removed.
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
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { AUDIT_FILE_NAME } from './instance/roots';

export const SEGMENT_DIR = 'segments';
export const CHAIN_HEAD = 'chain.head';
export const SEALING_NAME = '.sealing.jsonl';
export const NEXT_NAME = '.next.jsonl';
export const ROTATE_LOCK = '.rotate.lock';
/** Rotate at this size, whatever the age. */
export const ROTATE_BYTES = 64 * 1024 * 1024;

/** The attribute calls (chattr) — root's on a host; recorded by the drill. */
export interface AttrOps {
	appendOnly(path: string, on: boolean): void;
	immutable(path: string, on: boolean): void;
}

export interface ChainIo {
	readonly attr: AttrOps;
	now(): Date;
	/** Wait between two size reads of the sealing file (an in-flight append settling). */
	settle(): void;
	/** Lines for the journal (the unit's stdout). */
	say(line: string): void;
	/**
	 * GATES ONLY: called inside the swap — 'linked' (the live path still names the old file),
	 * 'swapped' (it names the new one). The drill lands an agent append exactly there.
	 */
	window?(step: 'linked' | 'swapped'): void;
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
}

interface Head extends ChainLink {
	readonly seq: number;
	readonly sealed_at: string;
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

/** Write a small root file whole: temp, fsync, rename, then its final mode. */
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

/** Wait until the sealing file's size holds across two settles (an in-flight append done). */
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

/** The swap: link aside, rename the ready file over the path, +a on it. No instant without a trail. */
function swapLive(dir: string, io: ChainIo, seq: number, after: string | null): void {
	const live = join(dir, AUDIT_FILE_NAME);
	const sealing = join(dir, SEALING_NAME);
	const next = prepareNext(dir, live, seq, io, after);
	io.attr.appendOnly(live, false);
	linkSync(live, sealing);
	io.window?.('linked');
	renameSync(next, live);
	io.attr.appendOnly(live, true);
	io.window?.('swapped');
}

function countLines(content: Uint8Array): number {
	let lines = 0;
	for (const byte of content) if (byte === 0x0a) lines++;
	return lines;
}

/** Seal `.sealing.jsonl` as segment `seq`: header + content, gzip, 0400, +i; then the head. */
function sealPending(dir: string, io: ChainIo): Head {
	const sealing = join(dir, SEALING_NAME);
	quiesce(sealing, io);
	const prev = readHead(dir);
	const seq = (prev?.seq ?? 0) + 1;
	const content = readFileSync(sealing);
	const header: SealHeader = {
		audit_chain: 'seal',
		seq,
		prev: prev === null ? null : { name: prev.name, sha256: prev.sha256 },
		sealed_at: io.now().toISOString(),
		bytes: content.length,
		lines: countLines(content),
	};
	const sealed = gzipSync(Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), content]));
	const segments = join(dir, SEGMENT_DIR);
	mkdirSync(segments, { recursive: true, mode: 0o755 });
	const name = segmentName(seq);
	const path = join(segments, name);
	// a crash after this write and before the head left it unheaded: it is this seal, redone
	if (existsSync(path)) io.attr.immutable(path, false);
	writeRootFile(path, sealed, 0o400);
	io.attr.immutable(path, true);
	const head: Head = { seq, name, sha256: sha256(sealed), sealed_at: header.sealed_at };
	writeRootFile(join(dir, CHAIN_HEAD), `${JSON.stringify(head)}\n`, 0o444);
	unlinkSync(sealing);
	io.say(`[audit-rotate] sealed ${name} (${header.lines} lines, sha256 ${head.sha256})`);
	return head;
}

/** A crash's leftovers: a pending seal is finished; a ready file that never swapped is removed. */
function recover(dir: string, io: ChainIo): void {
	const sealing = join(dir, SEALING_NAME);
	const next = join(dir, NEXT_NAME);
	const live = join(dir, AUDIT_FILE_NAME);
	if (existsSync(sealing) && lstatSync(sealing).ino === lstatSync(live).ino) {
		// crashed between the link and the rename: the live path is still the old file
		if (existsSync(next)) renameSync(next, live);
		else unlinkSync(sealing);
		io.attr.appendOnly(live, true);
	} else if (existsSync(next)) {
		unlinkSync(next);
	}
	if (existsSync(sealing)) sealPending(dir, io);
}

/** One timer run: finish a crashed rotation, rotate when due, prune when declared. */
export function rotateAudit(
	dir: string,
	io: ChainIo,
	deleteAfterMonths: number | null = null,
): Head | null {
	recover(dir, io);
	const live = join(dir, AUDIT_FILE_NAME);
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
				link: null,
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
