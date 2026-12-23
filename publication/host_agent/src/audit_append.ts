/**
 * THE AGENT'S ONE WAY TO APPEND A TRAIL LINE — the half of the rotation fence the writer holds
 * (review of becc9cc4c6 #4: "no line lost" was a timing heuristic; it is now a lock).
 *
 * Every append: open the trail BY PATH (O_APPEND — the only open a chattr +a file accepts), take
 * a SHARED flock(2) on that descriptor, then check the descriptor still names the file the path
 * names (fstat ino = stat ino). Only then write, and close (the close releases the lock).
 *
 * Root's rotation (audit_chain.ts) takes an EXCLUSIVE flock on the live file before it links it
 * aside and renames the next file over the path, and holds it through the swap. So:
 *   - an append that holds its shared lock first is WAITED FOR — it lands in the old file before
 *     the old file is linked aside, and the seal reads it;
 *   - an append that opened the old file but locks after the swap sees another inode at the path
 *     and starts again on the new file. No write ever lands in an inode already sealed.
 *
 * THE CLOSED DIRECTORY (RCZ-047): while root prepares and swaps in the next live inode, audit/ is
 * 0700 (audit_chain.ts swapLive) — so no descriptor on the new inode can exist before it is
 * append-only. An open, or the inode re-check's stat, refused EACCES in that window is waited out
 * like the lock, within the SAME deadline; past it the line fails like any other.
 *
 * The lock wait is polled (LOCK_NB + a short sleep), never a blocking call on the event loop;
 * bounded — past APPEND_LOCK_WAIT_MS the line fails like any write failure (audit.ts logs it, and
 * the journald echo still carries it).
 */
import { closeSync, fstatSync, constants as FS, openSync, readSync, statSync } from 'node:fs';
import { flockIo } from './provision/flock';
import { writeAllSync } from './write_all';

export const APPEND_LOCK_WAIT_MS = 30_000;
/** How many times an append follows a rotation to the new file before it gives up. */
export const MAX_REOPENS = 8;

/** GATES ONLY: pause an append at the two instants the rotation fence is about. */
export interface AppendSeams {
	/** After the open, before the shared lock (the descriptor may name a file about to rotate). */
	afterOpen?(): Promise<void>;
	/** With the shared lock held and the inode checked, before the write. */
	afterLock?(): Promise<void>;
	/** The lock wait's bound (default APPEND_LOCK_WAIT_MS) — the refusal's gate. */
	waitMs?: number;
}

/**
 * THE GATES-ONLY SEAMS ARE A STRUCTURE (review of 047266ae2d #1 — the pinned_path.ts gatePin
 * precedent): appendTrailLine honours seams only when `gateSeams` registered them; anything else
 * non-empty is a throw before the open, however it was spelled or passed through audit(). No module
 * under src/ imports `gateSeams` (tests/audit_chain.test.ts: the import census).
 */
const GATE_SEAMS = new WeakSet<AppendSeams>();

/** GATES ONLY: register `seams` as a gate's (frozen). Never imported under src/. */
export function gateSeams(seams: AppendSeams): AppendSeams {
	const registered = Object.freeze({ ...seams });
	GATE_SEAMS.add(registered);
	return registered;
}

/** The seams an append may honour: none, or a registered gate's. */
function seamsOf(seams: AppendSeams): AppendSeams {
	if (GATE_SEAMS.has(seams) || Object.keys(seams).length === 0) return seams;
	throw new Error(
		`audit: gates-only seams (${Object.keys(seams).join(', ')}) reached appendTrailLine from a caller that is not a gate — refused`,
	);
}

async function sharedLock(fd: number, path: string, deadline: number, waitMs: number): Promise<void> {
	const lock = flockIo();
	while (!lock.tryFlock(fd, 'sh')) {
		if (Date.now() > deadline)
			throw new Error(`audit: '${path}' stayed locked past ${waitMs} ms (a rotation hung)`);
		await Bun.sleep(5);
	}
}

const isDenied = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'EACCES';

/**
 * Append `line` whole, on a line of its own (RDA-572). The disk filling mid-line leaves a torn line
 * nobody can repair (the file is chattr +a), and the write THROWS, so audit() reports the entry as not
 * persisted. The next append then starts a new line: a torn line never swallows the entry after it.
 */
function writeLine(fd: number, line: string): void {
	const size = fstatSync(fd).size;
	const last = Buffer.alloc(1);
	const torn = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
	writeAllSync(fd, torn ? `\n${line}` : line);
}

/** Open the trail O_APPEND (and readable: writeLine looks at its last byte); EACCES (the directory closed for a swap, RCZ-047) is waited out until the deadline. */
async function openTrail(path: string, deadline: number, waitMs: number): Promise<number> {
	for (;;) {
		try {
			return openSync(path, FS.O_RDWR | FS.O_APPEND | FS.O_CREAT, 0o666);
		} catch (error) {
			if (!isDenied(error)) throw error;
			if (Date.now() > deadline)
				throw new Error(`audit: '${path}' stayed closed (EACCES) past ${waitMs} ms (a rotation hung mid-swap)`);
			await Bun.sleep(5);
		}
	}
}

/** Does `fd` still name the file at `path`? A path denied (the directory closed: a swap runs) does not. */
function stillNamesPath(fd: number, path: string): boolean {
	try {
		return fstatSync(fd).ino === statSync(path).ino;
	} catch (error) {
		if (isDenied(error)) return false;
		throw error;
	}
}

/** Append `line` to the trail at `path` under the rotation fence (see the header). */
export async function appendTrailLine(
	path: string,
	line: string,
	given: AppendSeams = {},
): Promise<void> {
	const seams = seamsOf(given);
	const waitMs = seams.waitMs ?? APPEND_LOCK_WAIT_MS;
	const deadline = Date.now() + waitMs;
	for (let attempt = 0; attempt < MAX_REOPENS; attempt++) {
		const fd = await openTrail(path, deadline, waitMs);
		try {
			await seams.afterOpen?.();
			await sharedLock(fd, path, deadline, waitMs);
			// rotated between our open and our lock: this inode is sealed (or about to be) — reopen
			if (!stillNamesPath(fd, path)) continue;
			await seams.afterLock?.();
			writeLine(fd, line);
			return;
		} finally {
			closeSync(fd); // releases the shared lock
		}
	}
	throw new Error(`audit: '${path}' rotated under ${MAX_REOPENS} appends in a row`);
}
