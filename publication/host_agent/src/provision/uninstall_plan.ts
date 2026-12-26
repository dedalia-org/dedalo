/**
 * WHAT `provision uninstall <instance>` TAKES AWAY (owner ruling 2026-12-24, I-undo-late) — the plan
 * only: pure judgements on observed facts. uninstall.ts observes, shows this, asks, and does it.
 *
 * REMOVED, in this order, so that nothing is left running without its files, no file is served
 * without its service, and no account goes while something still runs as it:
 *   1. the lines `provision init` put in a virtual host (web_edit.ts, both, only under OUR marker);
 *   2. the instance's services: stopped and disabled, only when their unit file carries our stamp;
 *   3. the web include, then the PHP pool: each through the server's own configuration test, put
 *      back when it fails;
 *   4. every other file `provision apply` stamped for THIS instance;
 *   5. what holds files of its accounts is closed to everybody but root (0700): a deleted account's
 *      number is given to the next one, which must not find those files open to it;
 *   6. the accounts, then their groups;
 *   7. the fapolicyd rule file, LAST: it is what lets this very program start, so a run that
 *      stopped earlier can be run again.
 *
 * NEVER REMOVED: a file without our stamp, or stamped for another instance (named, left); a file of
 * ours edited by hand (the run is refused before anything changes, as `apply` refuses it); a
 * published database or medium; the declaration; credentials; the release and audit trees. What
 * stays is named, with what the operator does about it (uninstall.ts leftBehind).
 *
 * A HOST-WIDE file (stamped `_host`) goes only with the last instance of the host.
 *
 * The plan is made from what is THERE, so a run after a partial one holds only what is left.
 *
 * PURE: no I/O, no clock.
 */
import { basename, dirname, join } from 'node:path';
import { NOLOGIN_SHELLS } from './exec_contract';
import { hasDrifted, parseStamp } from './hash';
import type { GroupRow, PasswdRow } from './init/types';
import type { AgentLayout, WebServer } from './layout';
import {
	ENGINE_GROUP_SUFFIX,
	FORBIDDEN_V1_USERS,
	PLANNED_UNIT_PATTERN,
	PUBHOST_GROUP,
	V2_SCRATCH_TEMPLATE_SUFFIX,
} from './layout';
import { renderAll } from './plan';
import type { Artifact } from './render/types';
import type { ProvisionRecord } from './retire';
import { formerV2Unit, RULES_KIND } from './retire';
import type { Sibling } from './siblings';

/** The configuration test one removal goes through, and the service that reads the file. */
export type RemovalTest =
	| {
			readonly kind: 'web';
			readonly bin: string;
			readonly unit: string;
			readonly server: WebServer;
	  }
	| { readonly kind: 'fpm'; readonly bin: string; readonly unit: string };

export type UninstallStep =
	| { readonly op: 'vhost'; readonly path: string }
	| { readonly op: 'service'; readonly unit: string }
	| { readonly op: 'scratch'; readonly unit: string }
	| {
			readonly op: 'file';
			readonly path: string;
			readonly kind: string;
			readonly test: RemovalTest | null;
	  }
	| { readonly op: 'daemon-reload' }
	| { readonly op: 'close'; readonly path: string }
	| { readonly op: 'user'; readonly name: string; readonly uid: number }
	| { readonly op: 'group'; readonly name: string; readonly gid: number }
	| { readonly op: 'fapolicyd'; readonly path: string };

/** One entry of the host at a path this instance uses. `text` null: a file that could not be read. */
export interface FoundEntry {
	readonly type: string;
	readonly uid: number;
	readonly mode: number;
	readonly text: string | null;
}

export interface UninstallFacts {
	readonly entry: (path: string) => FoundEntry | null;
	/** The virtual host files the web server loads that hold our marked lines. */
	readonly vhosts: readonly string[];
	/** The v2 scratch instances systemd lists. */
	readonly scratch: readonly string[];
	/** A unit whose file is gone and that systemd still knows: a run that stopped before its reload. */
	readonly reloadOwed: boolean;
	readonly users: readonly PasswdRow[];
	readonly groups: readonly GroupRow[];
	/** What earlier applies provisioned (retire.ts), a former PHP pool among it. */
	readonly record: ProvisionRecord;
	/** The other instances declared on this host. */
	readonly siblings: readonly Sibling[];
	/** The directories that hold files of the instance's accounts, judged ours by the caller. */
	readonly ownDirs: readonly string[];
	/** The fapolicyd rule file, when it is this instance's. */
	readonly fapolicydRules: string | null;
}

export interface UninstallPlan {
	/** Non-empty: nothing is done. */
	readonly refusals: readonly string[];
	readonly steps: readonly UninstallStep[];
	/** What is at a place of ours and is not removed, and why. */
	readonly kept: readonly string[];
}

interface Candidate {
	readonly path: string;
	readonly kind: string;
	readonly hostWide: boolean;
	readonly test: RemovalTest | null;
}

/** Suffixes a tested write or removal leaves beside its file while it is not settled (plan.ts). */
const BACKUP_SUFFIX = '.dedalo-provision.bak';
/** Accounts below this number are the system's (`useradd --system`); a person's is never removed. */
const FIRST_PERSON_ID = 1000;

/* ── the files ─────────────────────────────────────────────────────────────────────── */

function testOf(layout: AgentLayout, artifact: Artifact): RemovalTest | null {
	if (artifact.validate === 'web')
		return {
			kind: 'web',
			server: layout.web.server,
			bin: layout.web.configtestBin,
			unit: layout.web.unit,
		};
	const fpm = layout.site?.v1?.fpm;
	return artifact.validate === 'fpm' && fpm !== undefined
		? { kind: 'fpm', bin: fpm.bin, unit: fpm.unit }
		: null;
}

/** Files no renderer names now and an earlier apply may have left: the sudoers rule, a v2 service under its former name. */
function formerFiles(layout: AgentLayout, facts: UninstallFacts): Candidate[] {
	const former = formerV2Unit(layout, facts.entry(layout.envFile)?.text);
	const units =
		former === null
			? []
			: [
					{ path: former.path, kind: 'unit_v2' },
					{
						path: join(dirname(former.path), `${former.unit}${V2_SCRATCH_TEMPLATE_SUFFIX}.service`),
						kind: 'v2_scratch_unit',
					},
				];
	return [{ path: layout.sudoersPath, kind: 'sudoers' }, ...units].map((entry) => ({
		...entry,
		hostWide: false,
		test: null,
	}));
}

/** Every file this instance may have on the host: what its declaration renders, and what its record names. */
function candidates(layout: AgentLayout, facts: UninstallFacts): Candidate[] {
	const rendered = renderAll(layout).map((artifact) => ({
		path: artifact.path,
		kind: artifact.kind as string,
		hostWide: artifact.hostWide,
		test: testOf(layout, artifact),
	}));
	const known = new Set(rendered.map((entry) => entry.path));
	const recorded = facts.record.artifacts
		.filter((entry) => entry.kind !== RULES_KIND && !known.has(entry.path))
		.map((entry) => ({
			path: entry.path,
			kind: entry.kind as string,
			hostWide: false,
			test: entry.fpm === undefined ? null : ({ kind: 'fpm', ...entry.fpm } as const),
		}));
	return [
		...rendered,
		...recorded,
		...formerFiles(layout, facts).filter((entry) => !known.has(entry.path)),
	];
}

type FileVerdict = 'absent' | 'ours' | { readonly keep: string } | { readonly refuse: string };

/** Is the file at `path` this instance's own, unedited? */
function fileVerdict(
	layout: AgentLayout,
	candidate: Candidate,
	path: string,
	found: FoundEntry | null,
): FileVerdict {
	if (found === null) return 'absent';
	if (found.type !== 'file')
		return { keep: `${path}: a ${found.type}, not a file provision apply wrote` };
	if (found.text === null)
		return { refuse: `${path} could not be read, so whose it is is not known` };
	const stamp = parseStamp(found.text);
	if (stamp === null) return { keep: `${path}: it does not carry the stamp of provision apply` };
	const owner = candidate.hostWide ? '_host' : layout.instance;
	if (stamp.instance !== owner || stamp.kind !== candidate.kind)
		return { keep: `${path}: it is stamped for ${stamp.instance} (${stamp.kind})` };
	if (hasDrifted(found.text))
		return {
			refuse: `${path} was edited by hand after provision apply wrote it: move it aside, or remove it by hand`,
		};
	return 'ours';
}

interface JudgedFiles {
	readonly ours: readonly Candidate[];
	readonly kept: readonly string[];
	readonly refusals: readonly string[];
}

type SaidVerdict = Exclude<FileVerdict, string>;

/** One candidate's verdicts. A tested file has a second name while a change of it is not settled: both are judged. */
function verdictsOf(
	layout: AgentLayout,
	facts: UninstallFacts,
	candidate: Candidate,
): FileVerdict[] {
	if (candidate.hostWide && facts.siblings.length > 0) {
		return [
			facts.entry(candidate.path) === null
				? 'absent'
				: { keep: `${candidate.path}: every publication host of this server uses it` },
		];
	}
	const paths =
		candidate.test === null
			? [candidate.path]
			: [candidate.path, `${candidate.path}${BACKUP_SUFFIX}`];
	return paths.map((path) => fileVerdict(layout, candidate, path, facts.entry(path)));
}

function judgeFiles(layout: AgentLayout, facts: UninstallFacts): JudgedFiles {
	const judged = candidates(layout, facts).map((candidate) => ({
		candidate,
		verdicts: verdictsOf(layout, facts, candidate),
	}));
	const said = judged.flatMap(({ verdicts }) =>
		verdicts.filter((verdict): verdict is SaidVerdict => typeof verdict !== 'string'),
	);
	return {
		ours: judged
			.filter(
				({ verdicts }) =>
					verdicts.includes('ours') && verdicts.every((verdict) => typeof verdict === 'string'),
			)
			.map(({ candidate }) => candidate),
		kept: said.flatMap((verdict) => ('keep' in verdict ? [verdict.keep] : [])),
		refusals: said.flatMap((verdict) => ('refuse' in verdict ? [verdict.refuse] : [])),
	};
}

/* ── the services ──────────────────────────────────────────────────────────────────── */

/** The unit a stamped unit file defines (`x` for x.service, `x.timer`), or null: no unit file, or a template. */
function unitOf(path: string): string | null {
	const name = basename(path).replace(/\.service$/, '');
	return isUnitFile(path) && !name.endsWith('@') ? name : null;
}

function isUnitFile(path: string): boolean {
	return path.endsWith('.service') || path.endsWith('.timer');
}

/** The unit files whose service this command cannot stop, because systemctl is not given such a name: never passed over. */
function unnamedUnits(files: readonly Candidate[]): string[] {
	return files
		.filter(({ path }) => !PLANNED_UNIT_PATTERN.test(unitOf(path) ?? 'none'))
		.map(
			({ path }) =>
				`${path}: this command does not stop a unit of that name. Stop and disable it and remove its file by hand, then run this again`,
		);
}

/** Timers first (one would start its service again), then the agent (it starts v2's scratch), v2 last. */
function serviceSteps(
	layout: AgentLayout,
	files: readonly Candidate[],
	scratch: readonly string[],
): UninstallStep[] {
	const rank = (unit: string): number =>
		unit.endsWith('.timer')
			? 0
			: unit === layout.agentUnitName
				? 1
				: unit === layout.v2.unit
					? 3
					: 2;
	const units = files.flatMap((file) => unitOf(file.path) ?? []).sort((a, b) => rank(a) - rank(b));
	const template = files.some((file) => file.path === layout.v2ScratchUnitPath);
	return [
		...units.map((unit) => ({ op: 'service', unit }) as const),
		...(template ? scratch : []).map((unit) => ({ op: 'scratch', unit }) as const),
	];
}

/* ── the accounts ──────────────────────────────────────────────────────────────────── */

function siblingNames(siblings: readonly Sibling[]): ReadonlySet<string> {
	return new Set(
		siblings
			.flatMap(({ layout }) => [
				layout.identity.agentUser,
				layout.identity.v2User,
				layout.identity.v2Group,
				layout.identity.engineGroup,
				layout.v2.socketGroup,
				layout.v1?.user,
			])
			.filter((name) => typeof name === 'string'),
	);
}

/** Why this account is not removed, or null. */
function userKept(row: PasswdRow, shared: ReadonlySet<string>): string | null {
	if (shared.has(row.name))
		return `the account ${row.name}: another publication host of this server uses it`;
	if (FORBIDDEN_V1_USERS.includes(row.name))
		return `the account ${row.name}: it is the web server's, or everybody's`;
	if (row.uid === 0 || row.uid >= FIRST_PERSON_ID)
		return `the account ${row.name}: its number is ${row.uid}, not a system account's`;
	if (!(NOLOGIN_SHELLS as readonly string[]).includes(row.shell))
		return `the account ${row.name}: it can log in (${row.shell})`;
	return null;
}

interface JudgedAccounts {
	readonly steps: readonly UninstallStep[];
	readonly kept: readonly string[];
}

function judgeUsers(
	layout: AgentLayout,
	facts: UninstallFacts,
	shared: ReadonlySet<string>,
): { removed: PasswdRow[]; kept: string[] } {
	const names = new Set([
		layout.identity.agentUser,
		...(layout.v1 === null ? [] : [layout.v1.user]),
		layout.identity.v2User,
	]);
	const out = { removed: [] as PasswdRow[], kept: [] as string[] };
	for (const row of facts.users.filter((user) => names.has(user.name))) {
		const why = userKept(row, shared);
		if (why === null) out.removed.push(row);
		else out.kept.push(why);
	}
	return out;
}

interface GroupContext {
	readonly layout: AgentLayout;
	readonly users: readonly PasswdRow[];
	readonly gone: ReadonlySet<string>;
	readonly shared: ReadonlySet<string>;
}

/** The members a group of ours has besides our accounts: the engine's, and the web server's. */
function hasOwnMembers(name: string, { layout }: GroupContext): boolean {
	return (
		name === layout.v2.socketGroup ||
		(name === layout.identity.engineGroup && name.endsWith(ENGINE_GROUP_SUFFIX))
	);
}

function isHostGroup(row: GroupRow): boolean {
	return row.gid === 0 || row.gid >= FIRST_PERSON_ID || FORBIDDEN_V1_USERS.includes(row.name);
}

/** Why this group is not removed, or null. */
function groupKept(row: GroupRow, ctx: GroupContext): string | null {
	if (ctx.shared.has(row.name))
		return `the group ${row.name}: another publication host of this server uses it`;
	if (isHostGroup(row))
		return `the group ${row.name} (${row.gid}): it is not a group of its own for this instance`;
	const primary = ctx.users.find((user) => user.gid === row.gid && !ctx.gone.has(user.name));
	if (primary !== undefined)
		return `the group ${row.name}: it is the main group of ${primary.name}`;
	const others = hasOwnMembers(row.name, ctx)
		? []
		: row.members.filter((member) => !ctx.gone.has(member));
	return others.length === 0
		? null
		: `the group ${row.name}: it has other members (${others.join(', ')})`;
}

function judgeAccounts(layout: AgentLayout, facts: UninstallFacts): JudgedAccounts {
	const shared = siblingNames(facts.siblings);
	const { removed, kept } = judgeUsers(layout, facts, shared);
	const ctx: GroupContext = {
		layout,
		users: facts.users,
		gone: new Set(removed.map((row) => row.name)),
		shared,
	};
	const names = new Set([
		layout.identity.agentUser,
		layout.identity.v2Group,
		layout.v2.socketGroup,
		layout.identity.engineGroup,
		layout.v1?.user,
	]);
	const groups = facts.groups.filter(
		(group) => names.has(group.name) && group.name !== PUBHOST_GROUP,
	);
	const judged = groups.map((row) => ({ row, why: groupKept(row, ctx) }));
	return {
		steps: [
			...removed.map(({ name, uid }) => ({ op: 'user', name, uid }) as const),
			...judged
				.filter(({ why }) => why === null)
				.map(({ row }) => ({ op: 'group', name: row.name, gid: row.gid }) as const),
		],
		kept: [...kept, ...judged.flatMap(({ why }) => why ?? [])],
	};
}

/* ── the plan ──────────────────────────────────────────────────────────────────────── */

/** The directories still open to others: closed before an account of theirs goes. */
function closeSteps(facts: UninstallFacts): UninstallStep[] {
	return facts.ownDirs
		.filter((path) => ((facts.entry(path)?.mode ?? 0o700) & 0o077) !== 0)
		.map((path) => ({ op: 'close', path }) as const);
}

export function uninstallPlan(layout: AgentLayout, facts: UninstallFacts): UninstallPlan {
	const files = judgeFiles(layout, facts);
	const accounts = judgeAccounts(layout, facts);
	const file = ({ path, kind, test }: Candidate): UninstallStep => ({
		op: 'file',
		path,
		kind,
		test,
	});
	const tested = files.ours.filter((candidate) => candidate.test !== null);
	const plain = files.ours.filter((candidate) => candidate.test === null);
	// The host-wide map include is read by the web include: it goes after it.
	const inOrder = [...tested].sort((a, b) => Number(a.hostWide) - Number(b.hostWide));
	const reload = facts.reloadOwed || plain.some((candidate) => isUnitFile(candidate.path));
	return {
		refusals: [...files.refusals, ...unnamedUnits(files.ours)],
		kept: [...files.kept, ...accounts.kept],
		steps: [
			...facts.vhosts.map((path) => ({ op: 'vhost', path }) as const),
			...serviceSteps(layout, files.ours, facts.scratch),
			...inOrder.map(file),
			...plain.map(file),
			...(reload ? [{ op: 'daemon-reload' } as const] : []),
			...closeSteps(facts),
			...accounts.steps,
			...(facts.fapolicydRules === null
				? []
				: [{ op: 'fapolicyd', path: facts.fapolicydRules } as const]),
		],
	};
}

/** The directories that may hold files of the instance's accounts (uninstall.ts judges each ours). */
export function accountDirs(layout: AgentLayout): string[] {
	const dirs = [layout.state.root, layout.instanceDir, layout.state.apis.v2.root];
	if (layout.site?.v1 != null) dirs.push(dirname(layout.site.v1.var.root));
	if (layout.v1 !== null) dirs.push(layout.v1.dirs.root);
	return [...new Set(dirs)].filter(
		(dir) => !dirs.some((parent) => dir !== parent && dir.startsWith(join(parent, '/'))),
	);
}

type StepOf<Op extends UninstallStep['op']> = Extract<UninstallStep, { op: Op }>;

const DESCRIPTIONS: { readonly [Op in UninstallStep['op']]: (step: StepOf<Op>) => string } = {
	vhost: (step) => `take the two Dédalo lines out of the virtual host ${step.path}`,
	service: (step) => `stop and disable the service ${step.unit}`,
	scratch: (step) => `stop the service ${step.unit}`,
	file: (step) =>
		`remove ${step.path}${step.test === null ? '' : ` (tested, then ${step.test.unit} reloaded)`}`,
	'daemon-reload': () => 'have systemd read its services again',
	close: (step) => `close ${step.path} to every account but root (nothing in it is removed)`,
	user: (step) => `remove the account ${step.name} (${step.uid})`,
	group: (step) => `remove the group ${step.name} (${step.gid})`,
	fapolicyd: (step) => `remove ${step.path} and have fapolicyd read its rules again`,
};

/** One step, as the operator reads it before the question and while it runs. */
export function describeStep(step: UninstallStep): string {
	return (DESCRIPTIONS[step.op] as (of: UninstallStep) => string)(step);
}
