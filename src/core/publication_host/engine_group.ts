/**
 * WHY A ONE-MACHINE AGENT IS "UNREACHABLE" RIGHT AFTER ITS INSTALL (C6 campaign, Ubuntu 24.04 F2):
 * the agent's socket lives in a directory only ONE group may enter (`<account>_pubagent`,
 * RuntimeDirectoryMode=0750). init adds the account that runs Dédalo to that group — but a
 * PROCESS keeps the groups it was started with. A Dédalo started before the account joined (or
 * restarted from the same login shell or tmux session, which hand their own old groups down)
 * cannot open the socket, and the panel said only `publication_host.unreachable`.
 *
 * So the engine looks at ITSELF: the group of the socket's directory against the groups this
 * very process holds (/proc/self/status `Gid:` and `Groups:`). Missing = the cause is known, and
 * so is the fix: start Dédalo again from its service or from a NEW login.
 *
 * Read-only, three small reads, Linux only (no /proc: nothing is said). PURE but for the
 * injected reads; never throws.
 */
import { lstatSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface EngineGroupGap {
	readonly gid: number;
	/** The group's name from /etc/group, or null when it is not listed there. */
	readonly name: string | null;
}

export interface EngineGroupPorts {
	/** lstat of a directory: its owner and group, or null when it cannot be read. */
	dirOwner(path: string): { readonly uid: number; readonly gid: number } | null;
	/** A small text file, or null. */
	readText(path: string): string | null;
	euid(): number | null;
}

/** The gids a running process holds: its effective gid (`Gid:`, 2nd value) and `Groups:`. Null: not a status text. */
export function processGids(status: string): number[] | null {
	const numbers = (line: string | undefined): number[] =>
		(line ?? '')
			.split(/\s+/)
			.filter((field) => /^\d+$/.test(field))
			.map(Number);
	const gid = /^Gid:\s*(.*)$/m.exec(status);
	const groups = /^Groups:[ \t]*(.*)$/m.exec(status);
	if (gid === null && groups === null) return null;
	const effective = numbers(gid?.[1])[1];
	return [...new Set([...(effective === undefined ? [] : [effective]), ...numbers(groups?.[1])])];
}

/** A group's name by gid in /etc/group text (`name:x:gid:members`). */
export function groupNameOf(groupFile: string | null, gid: number): string | null {
	for (const line of (groupFile ?? '').split('\n')) {
		const [name, , id] = line.split(':');
		if (name !== undefined && name !== '' && id === String(gid)) return name;
	}
	return null;
}

/**
 * The group THIS process lacks to enter the directory of `socket`, or null: it holds it, it
 * owns the directory, it is root, or nothing can be read (the cause is then not this one).
 */
export function engineGroupGap(socket: string, ports: EngineGroupPorts): EngineGroupGap | null {
	const owner = ports.dirOwner(dirname(socket));
	if (owner === null || entersAsOwner(owner.uid, ports.euid())) return null;
	const held = processGids(ports.readText('/proc/self/status') ?? '');
	if (held === null || held.includes(owner.gid)) return null;
	return { gid: owner.gid, name: groupNameOf(ports.readText('/etc/group'), owner.gid) };
}

/** No group is needed (root, or the directory's own account) — or who this process is cannot be told. */
function entersAsOwner(ownerUid: number, euid: number | null): boolean {
	return euid === null || euid === 0 || ownerUid === euid;
}

/** What the panel's Reachable row says about it (the engine's own fact, never the agent's words). */
export function engineGroupSentence(gap: EngineGroupGap): string {
	const group = gap.name === null ? `gid ${gap.gid}` : `${gap.name} (gid ${gap.gid})`;
	return `this running Dédalo is not in the group ${group} that may open the agent's socket: it was started before its account joined that group. Restart Dédalo from its service, or from a NEW login (a shell or tmux session opened earlier keeps the old groups)`;
}

/** The production reads. */
export const hostEngineGroupPorts: EngineGroupPorts = {
	dirOwner(path) {
		try {
			const facts = lstatSync(path);
			return facts.isDirectory() ? { uid: facts.uid, gid: facts.gid } : null;
		} catch {
			return null;
		}
	},
	readText(path) {
		try {
			return readFileSync(path, 'utf8');
		} catch {
			return null;
		}
	},
	euid: () => (typeof process.geteuid === 'function' ? process.geteuid() : null),
};
