/** A host whose daemon listens where the layout says, and the ways it can fail to. */

import type { PathFacts } from '../../src/provision/apply';
import type { ServedDaemon } from '../../src/provision/daemon_up';

export interface SocketSituation {
	/** Is there a listening socket at all? A stale FILE alone is not one. */
	readonly listens?: boolean;
	/** The socket's group, when it is not the engine's. */
	readonly group?: string;
}

/** The two questions `daemonDownReason` asks about the socket, answered for this daemon. */
export function servedSocket(daemon: ServedDaemon, situation: SocketSituation = {}) {
	const flags = situation.listens === false ? '00000000' : '00010000';
	const table = `Num       RefCount Protocol Flags    Type St Inode Path
0000000000000000: 00000002 00000000 ${flags} 0001 01 21954 ${daemon.socketPath}
0000000000000000: 00000003 00000000 00000000 0001 03 21955
`;
	const facts: PathFacts = {
		type: 'other',
		mode: 0o660,
		owner: daemon.identity.user,
		group: situation.group ?? daemon.identity.engineGroup,
	};
	return {
		readFile: (path: string) => (path === '/proc/net/unix' ? table : null),
		stat: (path: string) => (path === daemon.socketPath ? facts : null),
	};
}
