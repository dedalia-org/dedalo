/**
 * WHO ANSWERED ON v2's SOCKET (RCY-104, RCZ-295; owner ruling 2026-12-16, RCZ-049). A 200 on the v2
 * health request proves only that SOMETHING answered. release.install therefore also proves the
 * answer came from a process running as the uid of the unit it restarted (or scratch-booted).
 *
 * v2 listens on a unix socket in its own systemd RuntimeDirectory= (layout.ts v2Sockets), and Bun
 * cannot read SO_PEERCRED. The honest proof is the filesystem's, and it is EXACTLY this:
 *
 *   1. the socket inode at the path is owned by the unit's uid — bind(2) creates it with the
 *      binding process's uid, and only root could chown it afterwards;
 *   2. every directory on the path, from the socket's own up to `/`, is a real directory (lstat,
 *      never a symlink) owned by root or by that uid, and writable by nobody else (group/other
 *      write off — a sticky directory excepted: there no one can rename or remove an entry they
 *      do not own, and every entry below it on this path is root's or the uid's).
 *
 * So no account but root and the unit's uid can have created, replaced or renamed anything on the
 * path, before or after the probe: the process that answered runs as the unit's uid (or root).
 * siblings.ts keeps every instance's v2 uid its own, so a sibling's code can never pass.
 *
 * What it does NOT prove: WHICH process of that uid answered — the live unit and a scratch boot run
 * as the same user (each binds only its own runtime directory, and the agent probes each at its own
 * path). The TCP proof it replaces (/proc/net/tcp listener uids) had the same strength; what changed
 * is that no other account can even reach the place where the answer comes from.
 *
 * src/exec.ts gathers the facts (lstat, the unit's resolved uid); this module is the verdict, PURE.
 */

/** One lstat of a path on the socket's way: what it is, its owner and its mode (st_mode, type bits included). */
export interface PathEntry {
	readonly path: string;
	/** `other` = anything that is neither (a symlink included: lstat never follows it). */
	readonly kind: 'socket' | 'dir' | 'other' | 'absent';
	readonly uid: number;
	readonly mode: number;
}

/** What exec().v2SocketOwnership reports. */
export interface SocketOwnership {
	/** The uid the unit runs as (its User=, resolved); null = unknown (no such unit, no such user). */
	readonly unitUid: number | null;
	/** The socket's own lstat. */
	readonly socket: PathEntry;
	/** Every directory from the socket's own up to `/`, nearest first. */
	readonly chain: readonly PathEntry[];
}

const GROUP_OR_OTHER_WRITE = 0o022;
const STICKY = 0o1000;

/** Why one directory on the path could have been written by another account, or null. */
function directoryProblem(entry: PathEntry, unitUid: number): string | null {
	if (entry.kind !== 'dir') return `${entry.path} is not a directory (a symlink or another file)`;
	if (entry.uid !== 0 && entry.uid !== unitUid)
		return `${entry.path} is owned by uid ${entry.uid}, not root nor the unit's uid ${unitUid}`;
	const othersWrite = (entry.mode & GROUP_OR_OTHER_WRITE) !== 0;
	if (othersWrite && (entry.mode & STICKY) === 0) {
		return `${entry.path} is writable by others (mode ${(entry.mode & 0o7777).toString(8)})`;
	}
	return null;
}

/** The first directory on the path another account could have written, or null. */
function chainProblem(chain: readonly PathEntry[], unitUid: number): string | null {
	if (chain.length === 0) return 'no directory of the path was read';
	for (const entry of chain) {
		const problem = directoryProblem(entry, unitUid);
		if (problem !== null) return problem;
	}
	return null;
}

/** null = the answer is proved to be a process of the unit's uid; else why it cannot be trusted. */
export function socketOwnershipProblem(unit: string, owned: SocketOwnership): string | null {
	const { unitUid, socket } = owned;
	if (unitUid === null)
		return `the uid ${unit} runs as could not be resolved, so the answer on ${socket.path} is not proved to be its own`;
	if (socket.kind !== 'socket')
		return `${socket.path} is not a socket (${socket.kind}), so the answer is not proved to be ${unit}'s`;
	if (socket.uid !== unitUid) {
		return `${socket.path} was bound by uid ${socket.uid}, not by ${unit} (uid ${unitUid}) — another process answered in its place`;
	}
	const problem = chainProblem(owned.chain, unitUid);
	return problem === null
		? null
		: `${problem}, so the answer on ${socket.path} is not proved to be ${unit}'s`;
}
