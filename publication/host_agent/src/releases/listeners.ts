/**
 * WHO ANSWERS ON A LOOPBACK PORT (RCY-104). A 200 on the v2 health URL proves only that SOMETHING
 * answered: on a multi-instance host a sibling's code could hold the port in a restart gap (or
 * before the first release) and answer for it. release.install therefore also proves the answer
 * came from the unit it restarted (or scratch-booted): every LISTEN socket on the port belongs to
 * the uid that unit runs as. siblings.ts keeps the instances' users disjoint, so another
 * instance's process can never pass.
 *
 * The kernel's own table, /proc/net/tcp and /proc/net/tcp6 (proc(5)): one row per socket, the
 * local address as `<hex ip>:<hex port>`, the state (`0A` = LISTEN) and the owning uid. Readable
 * by any process, the agent's ProtectProc=invisible sandbox included (it names sockets, not
 * processes). src/exec.ts reads and parses them (listenerUids, there because exec.ts is in the
 * root-run closures and value-imports nothing new) and resolves the unit's uid; this module is
 * the verdict, PURE.
 */

/** What answers on a port, as exec().v2PortOwnership reports it. */
export interface PortOwnership {
	/** The uid the unit runs as (its User=, resolved); null = unknown (no such unit, no such user). */
	readonly unitUid: number | null;
	/** The uid of every LISTEN socket on the port (tcp and tcp6). */
	readonly listenerUids: readonly number[];
}

/** null = the unit's own process holds the port alone; else why the answer cannot be trusted. */
export function ownershipProblem(unit: string, port: number, owned: PortOwnership): string | null {
	if (owned.unitUid === null)
		return `the uid ${unit} runs as could not be resolved, so the answer on port ${port} is not proved to be its own`;
	if (owned.listenerUids.length === 0)
		return `no socket listens on port ${port}, so the answer is not proved to be ${unit}'s`;
	const foreign = [...new Set(owned.listenerUids.filter((uid) => uid !== owned.unitUid))].sort(
		(a, b) => a - b,
	);
	if (foreign.length === 0) return null;
	return `port ${port} is held by uid ${foreign.join(', ')}, not by ${unit} (uid ${owned.unitUid}) — another process answered in its place`;
}
