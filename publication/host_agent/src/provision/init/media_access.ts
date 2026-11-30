/**
 * CAN THE AGENT REACH THE SHARED MEDIA ROOT? (C6 campaign, every OS: a media root under a home of
 * mode 0750 — the agent could not even stat it; init said nothing; the panel showed
 * "Media mount BLOCKED absent" with no hint.)
 *
 * In `shared` mode the media tree is the work system's: the agent only READS it — it must pass
 * every directory above the root (search, `x`), and list the root and its publication markers
 * (`.publication`, `.publication/pub`: `r-x`). The agent runs as its own account, under the
 * groups its unit gives it (render/unit_agent.ts agentUnitGroups) plus the ones the group
 * database gives that account — never the work system's account, and usually in none of its groups.
 *
 * HOW IT IS JUDGED, per level, top down:
 *   1. the account exists: the KERNEL is asked at every level — the exec door `accessAs` does
 *      the lookup (and the read) AS that identity. Its answer is the verdict, whatever the
 *      permission bits a reader would see: an access list the operator added counts (granted),
 *      and so does a named entry that closes what the bits open (C9 campaign 2026-11-30: the
 *      verdict is the kernel's, never a mode-bit reading);
 *   2. the account does not exist yet: the permission bits, for that identity (owner / group /
 *      others) — exact (nothing can name it in an access list yet).
 * The first level the agent cannot pass is the finding; levels below it cannot be judged (the
 * kernel cannot be asked past a directory it cannot enter: their bits decide what to grant).
 * A level where the kernel COULD NOT BE ASKED (the door takes no such path: a space, an accent —
 * or the question itself failed) falls back to its bits; where they say no it is not a refusal and
 * never an abort: it is reported as `unjudged`, with why, and judging stops there (review
 * 2c8d3d9bb9 F3).
 *
 * THE FIX IT NAMES: an ACL entry for the agent's account on exactly those directories (the
 * narrowest grant: search on the directories above, read on the root and its marker
 * directories), and the alternative — putting the agent in the directory's group — with what
 * that opens. init changes neither: the directories are the operator's.
 *
 * THE WEB SERVER TOO (C7 campaign 2026-11-30, S1 F4). The generated media rules make the web
 * server stat `.publication/pub/<record>` and serve the file: its account (www-data, apache,
 * nginx) must PASS every directory from `/` down to the marker directory — or every media file
 * answers 404, published or not. The same judgement, for that identity, with `search` at every
 * level (judgeMediaAccess `need`); the same fix, for that account. Whether each media FILE is
 * readable by it is not judged here (nothing lists them): the panel's public gate probe proves
 * it once a record is published.
 *
 * PURE, ZERO-DEPENDENCY (the door is injected).
 */
import { dirname, join } from 'node:path';
import type { PathFacts } from '../plan';
import { shellWord } from './item_rules';

/** What the agent needs of one directory. */
export type AccessNeed = 'search' | 'list';

export interface AccessLevel {
	readonly path: string;
	readonly need: AccessNeed;
}

/** Who the agent's process is: its uid (null: the account does not exist yet) and every gid it holds. */
export interface AccessIdentity {
	readonly uid: number | null;
	readonly gids: readonly number[];
}

/** The first level the agent cannot pass, with what stands there. */
export interface AccessBlock extends AccessLevel {
	readonly uid: number;
	readonly gid: number;
	readonly mode: number;
}

export interface MediaAccess {
	/** The media root as it resolves (the levels are judged along the real path). */
	readonly root: string;
	/** Every level judged, in order; empty when the root does not exist (nothing to judge). */
	readonly levels: readonly AccessLevel[];
	/** Null: the agent reaches and lists everything that exists. */
	readonly blocked: AccessBlock | null;
	/** How the finding was reached: the permission bits alone, or the kernel asked as the agent. */
	readonly judgedBy: 'mode' | 'kernel';
	/**
	 * What to grant when blocked: the blocked level, and every level below it whose permission
	 * bits refuse the agent too (the kernel cannot be asked past a directory it cannot enter).
	 * A directory already open to it is never named.
	 */
	readonly grant: readonly AccessLevel[];
	/**
	 * The level that could not be judged (never beside `blocked`): the bits refuse the agent there
	 * and the kernel could not be asked. `grant` then names it and the dark levels below it.
	 */
	readonly unjudged?: (AccessBlock & { readonly why: string }) | null;
}

/** The kernel's answer for one level, or why it could not be asked there. */
export type AgentAnswer = boolean | { readonly unaskable: string };

const PUBLICATION_DIRS = ['.publication', join('.publication', 'pub')];

/** The levels of a media root: each directory above it (search), then the root and the marker directories that exist (list). */
export function mediaLevels(
	root: string,
	exists: (path: string) => boolean,
	need: AccessNeed | null = null,
): AccessLevel[] {
	return levelsOf(root, exists).map((level) => (need === null ? level : { ...level, need }));
}

function levelsOf(root: string, exists: (path: string) => boolean): AccessLevel[] {
	const above: string[] = [];
	for (let at = dirname(root); at !== '/' && at !== '.'; at = dirname(at)) above.unshift(at);
	return [
		...above.map((path) => ({ path, need: 'search' as const })),
		{ path: root, need: 'list' as const },
		...PUBLICATION_DIRS.map((name) => join(root, name))
			.filter(exists)
			.map((path) => ({ path, need: 'list' as const })),
	];
}

/** What the permission bits give this identity on a directory: owner, else group, else others (POSIX: the first class that matches decides). */
export function modeAllows(
	facts: Pick<PathFacts, 'uid' | 'gid' | 'mode'>,
	who: AccessIdentity,
	need: AccessNeed,
): boolean {
	const shift =
		who.uid !== null && facts.uid === who.uid ? 6 : who.gids.includes(facts.gid) ? 3 : 0;
	const bits = (facts.mode >> shift) & 0o7;
	const wanted = need === 'list' ? 0o5 : 0o1;
	return (bits & wanted) === wanted;
}

export interface AccessPorts {
	readonly lstat: (path: string) => PathFacts | null;
	/** The kernel asked as the agent's identity (exec door accessAs); null: it cannot be asked (the account does not exist yet). */
	readonly asAgent: ((level: AccessLevel) => AgentAnswer) | null;
}

/**
 * The access of one identity to a media root that exists, level by level (the header's order).
 * `need`: what THIS identity needs of every level, when it is not the agent's (the web server
 * never lists a directory: it passes through each one to the file a request names — `search`
 * all the way down, the root and the marker directories included).
 */
export function judgeMediaAccess(
	root: string,
	who: AccessIdentity,
	ports: AccessPorts,
	need: AccessNeed | null = null,
): MediaAccess {
	const levels =
		ports.lstat(root) === null
			? []
			: mediaLevels(root, (path) => ports.lstat(path)?.type === 'dir', need);
	let judgedBy: MediaAccess['judgedBy'] = 'mode';
	for (const level of levels) {
		const facts = ports.lstat(level.path);
		if (facts === null) continue;
		const answer: AgentAnswer | null = ports.asAgent === null ? null : ports.asAgent(level);
		if (typeof answer === 'boolean') judgedBy = 'kernel';
		if (answer === true) continue;
		const unaskable = answer !== null && typeof answer === 'object' ? answer.unaskable : null;
		// No kernel answer (no account yet, or not askable here): the bits decide this level.
		if (typeof answer !== 'boolean' && modeAllows(facts, who, level.need)) continue;
		const below = levels.slice(levels.indexOf(level) + 1).filter((row) => {
			const found = ports.lstat(row.path);
			return found !== null && !modeAllows(found, who, row.need);
		});
		const stands = { ...level, uid: facts.uid, gid: facts.gid, mode: facts.mode };
		return unaskable === null
			? { root, levels, judgedBy, blocked: stands, grant: [level, ...below] }
			: {
					root,
					levels,
					judgedBy,
					blocked: null,
					grant: [level, ...below],
					unjudged: { ...stands, why: unaskable },
				};
	}
	return { root, levels, blocked: null, judgedBy, grant: [] };
}

/**
 * The ACL lines that give the agent exactly what it lacks (MediaAccess.grant): search on a
 * directory above the root, read and search on the root and its marker directories. One line
 * per need (setfacl takes several paths). Every path is ONE shell word (item_rules.ts shellWord:
 * a space, a quote, a `$` are single-quoted — these are the operator's directory names, pasted
 * into a root shell); a path no quoting makes safe (a control character) is left out and named
 * by aclUnprintable.
 */
export function aclCommands(access: MediaAccess, agentUser: string): string[] {
	const words = (need: AccessNeed) =>
		access.grant
			.filter((level) => level.need === need)
			.flatMap((level) => shellWord(level.path) ?? []);
	return [
		...(words('search').length > 0
			? [`setfacl -m u:${agentUser}:x ${words('search').join(' ')}`]
			: []),
		...(words('list').length > 0
			? [`setfacl -m u:${agentUser}:rx ${words('list').join(' ')}`]
			: []),
	];
}

/** The paths of the grant no command can carry (a control character in the name). */
export function aclUnprintable(access: MediaAccess): string[] {
	return access.grant.map((level) => level.path).filter((path) => shellWord(path) === null);
}
