/**
 * A RESTORED TREE STILL BELONGS TO ANOTHER HOST'S NUMBERS (RDA-623).
 *
 * The backup is a plain copy, so it carries uids and gids, and the manual puts the bytes back before
 * the accounts exist. `useradd --system` hands out whatever is free, so on a new host the numbers in
 * a site's workspace and release stores name nobody — or another museum's account. The daemon cannot
 * read the site, its agent cannot write it, and the web server refuses a release whose owner is not
 * the served link's. Nothing looked below the declared roots, so `check` said the host was converged.
 *
 * THE FACT, per tree: its own directory is not the service user's, or it holds an entry owned by a uid
 * or a gid that is none of its accounts'. (Root's entries are left alone: 0 is the same number
 * everywhere, and an operator put them there.)
 *
 * THE REPAIR, in the quiesce phase (daemon stopped, its accounts proved idle), single-link entries
 * only, like every other walk there (`ownershipArgvs`, RCZ-203):
 *   - a WORKSPACE has two authors. Its own directory is always the daemon's, so the number on it says
 *     which one the daemon was: those entries become the service user's, every other one the site
 *     identity's. BOTH IN ONE WALK: system ids are handed out in a row, so the old identity's number
 *     is easily the new service user's, and a second walk would take what the first one just gave.
 *     The directory itself is re-owned LAST, and `chown user:group` is one step per entry, so a run
 *     that stopped half-way still reads the old daemon off it and skips what is already in the
 *     instance's group. (With the SAME group number on both hosts that skip is impossible: there an
 *     interrupted walk whose uids also collide can leave a daemon's file with the identity.);
 *   - a RELEASE STORE has one author, the daemon, and the web server's group.
 *
 * Pure: `apply.ts` runs the question, `plan.ts` places the actions.
 */
import { join } from 'node:path';
import { agentIdentityName } from '../drivers/agent_identity';
import type { AgentLedger } from './identities';
import type { InstanceLayout, SiteLayout } from './layout';

/** A site's trees that a backup holds: its workspace, and `<webspace>/.releases`. */
export interface SiteTree {
	readonly slug: string;
	readonly kind: 'workspace' | 'releases';
	readonly root: string;
}

/** What the tree's own directory says of the accounts it came from. */
export interface RestoredTree {
	/** Its uid: the daemon's, on the host it was written on. */
	readonly uid: number;
	/** It is not `<service user>:<group>` here — or those accounts do not exist yet. */
	readonly moved: boolean;
	/** Its gid is known not to be the group's here: an entry already in the group is already done. */
	readonly groupMoved: boolean;
}

/** Tree root → that, for each tree that needs re-owning. */
export type RestoredTrees = Readonly<Record<string, RestoredTree>>;

export function siteTrees(
	layout: InstanceLayout,
	releaseStoreOf: (site: SiteLayout) => string,
): SiteTree[] {
	return layout.sites.flatMap((site) => [
		{ slug: site.slug, kind: 'workspace' as const, root: join(layout.roots.workspaces, site.slug) },
		{ slug: site.slug, kind: 'releases' as const, root: releaseStoreOf(site) },
	]);
}

/** The ids a tree of this site may carry, as numbers: they are asked before any account is created. */
export interface OwnIds {
	readonly uids: readonly number[];
	readonly gids: readonly number[];
	/** The service user's uid, the instance group's gid, the web group's; undefined = not there yet. */
	readonly user: number | undefined;
	readonly group: number | undefined;
	readonly webGroup: number | undefined;
}

/**
 * Root, the service user, the site's identity `k`, and the accounts whose files the identity
 * migration re-owns itself (the retired per-museum agent, retired identities); the instance's group,
 * the web server's, and those accounts' own. ANOTHER site's active identity is foreign here.
 */
export function ownIds(layout: InstanceLayout, ledger: AgentLedger, k: number | undefined): OwnIds {
	const { user, group, agentUser, webGroup } = layout.identity;
	const names = new Set([
		user,
		agentUser,
		...(k === undefined ? [] : [agentIdentityName(layout.instance, k)]),
	]);
	const accounts = ledger.accounts.filter(
		(account) => names.has(account.name) || account.retired === true,
	);
	const groups = [
		...ledger.groups.map((entry) => ({ name: entry.name, id: entry.gid })),
		...(ledger.hostGroups ?? []),
	];
	const gidOf = (name: string): number | undefined =>
		groups.find((entry) => entry.name === name)?.id;
	const named = [gidOf(group), gidOf(webGroup)].filter((gid) => gid !== undefined);
	return {
		uids: [...new Set([0, ...accounts.map((account) => account.uid)])],
		gids: [...new Set([0, ...accounts.map((account) => account.gid), ...named])],
		user: accounts.find((account) => account.name === user)?.uid,
		group: gidOf(group),
		webGroup: gidOf(webGroup),
	};
}

/** `-uid a -o -uid b …`, parenthesised. */
const anyOf = (test: string, values: readonly (string | number)[]): string[] => [
	'(',
	...values.flatMap((value, index) =>
		index === 0 ? [test, String(value)] : ['-o', test, String(value)],
	),
	')',
];

/** Prints the first entry of the working directory's tree that is not `own`'s, and stops there. */
export function foreignEntryArgv(own: OwnIds): string[] {
	return [
		'find',
		'-P',
		'.',
		'-xdev',
		'(',
		'!',
		...anyOf('-uid', own.uids),
		'-o',
		'!',
		...anyOf('-gid', own.gids),
		')',
		'-print',
		'-quit',
	];
}

/** `undefined` = nothing to do. `own` ids are numbers, `foreign` = `foreignEntryArgv` printed one. */
export function restoredTree(
	directory: { readonly uid: number; readonly gid: number },
	expected: { readonly uid: number | undefined; readonly gid: number | undefined },
	foreign: boolean,
): RestoredTree | undefined {
	const moved =
		directory.uid !== 0 && (directory.uid !== expected.uid || directory.gid !== expected.gid);
	if (!foreign && !moved) return undefined;
	return {
		uid: directory.uid,
		moved,
		groupMoved: expected.gid !== undefined && directory.gid !== expected.gid,
	};
}

/** Who a tree's entries belong to on this host. */
export interface TreeOwners {
	readonly user: string;
	readonly identity: string;
	readonly group: string;
}

/** Everything below the tree that is not root's, on this filesystem, never through a link. */
const BELOW = ['find', '-P', '.', '-mindepth', '1', '-xdev', '!', '-uid', '0'];
const ONE_NAME = ['(', '-type', 'd', '-o', '-links', '1', ')'];
const give = (to: string): string[] => ['-execdir', 'chown', '-h', to, '{}', '+'];

/** The entries the walks take: a predicate, and the action that re-owns what matches it. */
function claims(
	kind: SiteTree['kind'],
	from: RestoredTree,
	owners: TreeOwners,
): (readonly [readonly string[], readonly string[]])[] {
	const daemon = give(`${owners.user}:${owners.group}`);
	const identity = give(`${owners.identity}:${owners.group}`);
	const wrongGroup = ['!', '-group', owners.group];
	if (kind === 'releases')
		return [[['(', '!', '-user', owners.user, '-o', ...wrongGroup, ')'], daemon]];
	// `-links +0` is every entry: the whole tree is pending when the group cannot tell what is done.
	const pending = from.groupMoved ? wrongGroup : ['-links', '+0'];
	return [
		...(from.moved
			? [[pending, ['(', '-uid', String(from.uid), ...daemon, '-o', ...identity, ')']] as const]
			: []),
		[['!', '-user', owners.user, '!', '-user', owners.identity], identity],
		[wrongGroup, give(`:${owners.group}`)],
	];
}

/** Halts the apply, naming them, when an entry the walks below would take has a second name (RCZ-203). */
export function foreignInodeProofArgv(
	tree: SiteTree,
	from: RestoredTree,
	owners: TreeOwners,
): string[] {
	const taken = claims(tree.kind, from, owners).flatMap(([test], index) =>
		index === 0 ? ['(', ...test, ')'] : ['-o', '(', ...test, ')'],
	);
	return [
		...BELOW,
		'!',
		'-type',
		'd',
		'-links',
		'+1',
		'(',
		...taken,
		')',
		'-print',
		'-exec',
		'false',
		'{}',
		'+',
	];
}

/** The walks, in order; the tree's own directory last. Each runs IN the tree. */
export function restoredOwnershipArgvs(
	tree: SiteTree,
	from: RestoredTree,
	owners: TreeOwners,
): string[][] {
	const below = claims(tree.kind, from, owners).map(([test, action]) => [
		...BELOW,
		...test,
		...ONE_NAME,
		...action,
	]);
	return [
		...below,
		[
			'find',
			'-P',
			'.',
			'-maxdepth',
			'0',
			'-type',
			'd',
			'-exec',
			'chown',
			'-h',
			`${owners.user}:${owners.group}`,
			'{}',
			'+',
		],
	];
}
