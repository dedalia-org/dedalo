/**
 * `--refresh-units` AND THE INSTANCE'S OWN APACHE BACKEND (owner ruling E4,
 * 2026-12-11 — production/web_backend.ts, web/apache_backend.ts): the one path
 * by which an Apache install made before every instance ran its own backend
 * CONVERTS — this instance only, never another one — and by which a converted
 * one keeps its backend at this release's render. Under the host-wide web lock
 * (units_refresh.ts), in this order, each refusal before the next write:
 *
 *  1. THE PORT: the record's, else the lowest free one (the host's listeners
 *     now, the registry's other instances) — RECORDED FIRST (registry + the
 *     install record's frozen facts, with what this refresh is about to create:
 *     the account, the SELinux label), so a refresh killed half-way leaves
 *     --abort and the next refresh a complete account of it;
 *  2. THE ACCOUNT dw_<i> (created when absent; an existing one must have the
 *     instance group as its ONLY group — else refused, never changed);
 *  3. SELinux (RHEL family): the port label, the runtime dir's file context —
 *     the dedalo_engine module that defines the port type is already this
 *     release's: units_refresh.ts loads it first, on every web server, under
 *     the template and web locks (selinux.ts refreshModule, RCZ-038);
 *  4. the media-rule copies (the verb's beforeSite, the staged script — copied
 *     only: the backend's test below judges them), the backend's files (only
 *     those that moved), its template unit when the template decision writes
 *     it, daemon-reload (template or drop-in moved), the backend's
 *     configuration TEST — as root while the unit RUNS (its runtime dir, which
 *     the configuration names, exists only then — RCZ-037), else by the unit
 *     itself (ExecStartPre) at the start — enable, then a graceful reload — a
 *     restart when it was not running or its unit moved. Nothing moved, the unit running
 *     and no reload owed by a refresh that stopped half-way (registry.ts reload_owed,
 *     RDA-342): nothing at all. A failure puts every backend file back as it was, stops a
 *     backend this refresh started, and refuses — the host's site is not
 *     touched yet, so the instance keeps serving as before;
 *  5. the site door (body_caps_refresh.ts: the host vhost now proxies);
 *  6. LAST, once the site is in place: the host's Apache account leaves the
 *     instance group — only when the install record says the installer put it
 *     there (`web_group_member`); a membership that was there before is the
 *     operator's: kept, and the report says so.
 */

import { readStateFile, writeStateFile } from '../../run_files_core.ts';
import type { HostPlanCtx, WriteCommand } from '../contract.ts';
import type { HostFs } from '../fs.ts';
import { INSTALL_STATE_ROOT } from '../layout.ts';
import { binaryOf } from '../os_support.ts';
import { hostRefuse } from '../refuse.ts';
import { type OwedReload, otherBackendPorts, oweReload, reloadsDone } from '../registry.ts';
import type { HostCreated, HostPreflight } from '../state_types.ts';
import { renderTemplate, SYSTEMD_DIR } from '../systemd/render.ts';
import {
	allocateBackendPort,
	backendUnit,
	backendUser,
	parseUnprivilegedPortStart,
	privilegedPortProblem,
	UNPRIVILEGED_PORT_START_PATH,
} from '../web/apache_backend.ts';
import { listeningPorts } from '../web/clash.ts';
import { webFlavor } from './common.ts';
import { setRecordedFacts } from './record_facts.ts';
import { selinuxApplies } from './selinux.ts';
import type { TemplateUpgradeDecision } from './units.ts';
import { certificatePaths, ruleCopyFiles, siteInputOf } from './web.ts';
import {
	backendConfigTest,
	backendDropinPath,
	backendFilePaths,
	backendSecretAgrees,
	backendSelinuxCommands,
	backendUserCommand,
	backendWrites,
	claimBackendPort,
	hasBackend,
	writeBackendSecret,
} from './web_backend.ts';

/** What the backend half needs of the host (units_refresh.ts UnitsRefreshDeps). */
export interface BackendRefreshDeps {
	readonly fs: HostFs;
	readonly runRoot: (argv: readonly string[]) => { exitCode: number; output: string };
	readonly systemctl: (args: readonly string[]) => void;
}

/** The install record's dir of an instance. */
function recordDir(fs: HostFs, instance: string): string {
	return fs.real(`${INSTALL_STATE_ROOT}/${instance}`);
}

/** Change the install record (its frozen facts and its `created`) in place. */
function updateRecord(
	fs: HostFs,
	instance: string,
	change: (host: HostPreflight, created: HostCreated | undefined) => void,
): void {
	const dir = recordDir(fs, instance);
	const state = readStateFile(dir);
	const host = state?.preflight.host;
	if (state === null || host === undefined) {
		hostRefuse(
			'install.state_conflict',
			`the install record of '${instance}' vanished during the refresh — run --refresh-units again`,
		);
	}
	change(host, state.created.host as HostCreated | undefined);
	writeStateFile(state, dir);
}

/** One root command; refuses on a non-zero exit (nothing of the site touched yet). */
function mustRun(deps: BackendRefreshDeps, argv: readonly string[], what: string): string {
	const run = deps.runRoot(argv);
	if (run.exitCode !== 0) {
		hostRefuse(
			'install.step_failed',
			`${what} FAILED (${argv.join(' ')} exited ${run.exitCode}: ${run.output.trim().split('\n').slice(-2).join(' ')}) — the instance keeps serving as before; fix the cause and run --refresh-units again`,
		);
	}
	return run.output;
}

/** The backend port this refresh renders with: the record's, else allocated now (null: range full). */
function portFor(ctx: HostPlanCtx, deps: BackendRefreshDeps): number {
	const recorded = ctx.facts.web.backendPort;
	if (typeof recorded === 'number') return recorded;
	const ss = mustRun(deps, [binaryOf(ctx.row, 'ss'), '-ltnpH'], 'listing the listening ports');
	const port = allocateBackendPort(
		listeningPorts(ss).map((item) => item.port),
		otherBackendPorts(deps.fs, ctx.paths),
	);
	if (port === null) {
		hostRefuse(
			'install.state_conflict',
			'no port of the web backend range is free on this host (each Apache instance runs its own backend on 127.0.0.1): free one, then run --refresh-units again — nothing was converted',
		);
	}
	return port as number;
}

/**
 * The context with the backend port (Apache); nginx: as it is. The kernel must
 * keep that port for root NOW (review E4 #1 — a limit lowered since the
 * install re-opens the squat): refused before anything is written.
 */
export function backendPortContext(ctx: HostPlanCtx, deps: BackendRefreshDeps): HostPlanCtx {
	if (!hasBackend(ctx)) return ctx;
	const port = portFor(ctx, deps);
	const start = parseUnprivilegedPortStart(deps.fs.readText(UNPRIVILEGED_PORT_START_PATH));
	const squat = privilegedPortProblem(start, port);
	if (squat !== null) hostRefuse('install.state_conflict', `${squat} — nothing was refreshed`);
	return { ...ctx, facts: { ...ctx.facts, web: { ...ctx.facts.web, backendPort: port } } };
}

/** Does `dw_<i>` exist? An existing one must have the instance group as its only group. */
function accountExists(ctx: HostPlanCtx, deps: BackendRefreshDeps): boolean {
	const user = backendUser(ctx.paths.instance);
	if (deps.runRoot([binaryOf(ctx.row, 'getent'), 'passwd', user]).exitCode !== 0) return false;
	const groups = mustRun(deps, [binaryOf(ctx.row, 'id'), '-Gn', user], `reading ${user}'s groups`)
		.trim()
		.split(/\s+/)
		.filter((name) => name !== '');
	if (groups.length !== 1 || groups[0] !== ctx.paths.group) {
		hostRefuse(
			'install.state_conflict',
			`the account ${user} exists and its groups are ${groups.join(', ') || '(none)'} — the web backend's account must have the instance group ${ctx.paths.group} as its ONLY group; the installer never changes an existing account: remove it or fix its groups, then run --refresh-units again`,
		);
	}
	return true;
}

/** The SELinux listings the label commands are judged against (empty off the RHEL family). */
function listings(
	ctx: HostPlanCtx,
	deps: BackendRefreshDeps,
): { ports: string; fcontexts: string } {
	if (!selinuxApplies(ctx)) return { ports: '', fcontexts: '' };
	const semanage = binaryOf(ctx.row, 'semanage');
	return {
		ports: mustRun(deps, [semanage, 'port', '-l', '-C'], 'listing the local port labels'),
		fcontexts: mustRun(deps, [semanage, 'fcontext', '-l', '-C'], 'listing the local file contexts'),
	};
}

/**
 * Step 1: claim the port and record — BEFORE any of it is made — what this
 * refresh will create (the account when absent, the SELinux label and rule
 * when missing). Answers the label commands still to run.
 */
function recordIntent(ctx: HostPlanCtx, deps: BackendRefreshDeps) {
	claimBackendPort(ctx, deps.fs);
	const createUser = !accountExists(ctx, deps);
	const { ports, fcontexts } = listings(ctx, deps);
	const labels = backendSelinuxCommands(ctx, ports, fcontexts);
	updateRecord(deps.fs, ctx.paths.instance, (host, created) => {
		setRecordedFacts(host, ctx, {
			...host.facts,
			web: { ...host.facts.web, backendPort: ctx.facts.web.backendPort },
		});
		if (created === undefined) return;
		if (createUser) created.web_backend_user = true;
		for (const command of labels) {
			if (command.argv[1] === 'port') created.web_backend_port_label = true;
			else if (!created.selinux_fcontexts.includes(command.argv.at(-1) as string))
				created.selinux_fcontexts.push(command.argv.at(-1) as string);
		}
	});
	return { createUser, labels };
}

/**
 * The web backend's template, when the decision writes it now (absent, or an
 * earlier release's): the unit must exist before it is enabled. One the
 * decision holds back (the sibling law) but that IS there — an earlier
 * release's — runs as it is: the deferral is the template report's, never a
 * refusal (review E4 #5: two instances each waiting for the other's refresh
 * could never finish). Refused only when there is NO template to run.
 */
function ensureTemplate(
	ctx: HostPlanCtx,
	deps: BackendRefreshDeps,
	decision: TemplateUpgradeDecision,
): boolean {
	const path = `${SYSTEMD_DIR}/dedalo-web@.service`;
	const verdict = decision.verdicts.find((item) => item.path === path);
	if (verdict?.verdict === 'current') return false;
	if (decision.write.some((item) => item.path === path)) {
		oweReload(deps.fs, ctx.paths, 'backend_unit');
		deps.fs.write(
			path,
			renderTemplate('dedalo-web@.service', ctx.row, ctx.source),
			0o644,
			'root',
			'root',
		);
		return true;
	}
	if (deps.fs.exists(path)) return false;
	hostRefuse(
		'install.state_conflict',
		`${path} is not on this host and cannot be written now (${verdict?.verdict ?? 'held back'} — another instance is not on this release's units yet): this instance's web backend needs it; bring the other instances to this release first — nothing was converted`,
	);
}

/** A file's bytes before the work (null: absent). */
interface Before {
	readonly path: string;
	readonly text: string | null;
}

/** A backend file's mode and owner (the secret includes are not world-readable). */
function ownershipOf(ctx: HostPlanCtx, path: string): [number, string, string] {
	if (path.endsWith('/frontend_secret.conf')) return [0o600, 'root', 'root'];
	if (path.endsWith('/backend_secret.conf')) return [0o640, 'root', ctx.paths.group];
	return [0o644, 'root', 'root'];
}

/**
 * Put the backend's files AND the rule copies back as they were (the copies at
 * their bytes BEFORE the verb's hook rendered them — review E4 #3/#4: the
 * script ran without its own test, so nothing else puts them back); stop a
 * backend this refresh made; a backend that was running is restarted on the
 * restored configuration (review E4 #12: a failed restart left it down) — but
 * only when this refresh had reached it (`reached`, RDA-770): one never
 * signalled still serves the configuration just restored, and a restart would
 * drop its requests in flight for nothing.
 */
function restore(
	ctx: HostPlanCtx,
	deps: BackendRefreshDeps,
	before: readonly Before[],
	wasRunning: boolean,
	reached: boolean,
): void {
	for (const { path, text } of before) {
		if (text === null) deps.fs.remove(path);
		else deps.fs.write(path, text, ...ownershipOf(ctx, path));
	}
	const unit = backendUnit(ctx.paths.instance);
	if (before[0]?.text === null) {
		deps.runRoot([binaryOf(ctx.row, 'systemctl'), 'disable', '--now', unit]);
	} else if (wasRunning) settleRestored(ctx, deps, unit, reached);
}

/** systemd reads the restored unit; a backend this refresh reached is started again (best effort: the refusal that called this is what the operator reads). */
function settleRestored(
	ctx: HostPlanCtx,
	deps: BackendRefreshDeps,
	unit: string,
	reached: boolean,
): void {
	const systemctl = binaryOf(ctx.row, 'systemctl');
	deps.runRoot([systemctl, 'daemon-reload']);
	if (!reached) return;
	deps.runRoot([systemctl, 'reset-failed', unit]);
	deps.runRoot([systemctl, 'restart', unit]);
}

/**
 * The files `--refresh-units` re-renders for the backend (its configuration and
 * its unit's drop-in — the install's own writes, host_web_site): [] on nginx.
 * The drop-in census (RCX-242) reads this list beside refreshWrites.
 */
export function backendRefreshWrites(ctx: HostPlanCtx): WriteCommand[] {
	return hasBackend(ctx) ? backendWrites(ctx, siteInputOf(ctx, certificatePaths(ctx))) : [];
}

/** The backend unit is running now (`systemctl is-active`). */
function backendActive(ctx: HostPlanCtx, deps: BackendRefreshDeps): boolean {
	const unit = backendUnit(ctx.paths.instance);
	return (
		deps.runRoot([binaryOf(ctx.row, 'systemctl'), 'is-active', '--quiet', unit]).exitCode === 0
	);
}

/** Step 4's files: the secret pair when its two halves disagree, then every backend file that moved. */
function writeBackendFiles(
	ctx: HostPlanCtx,
	deps: BackendRefreshDeps,
): { secret: boolean; moved: WriteCommand[] } {
	const secret = !backendSecretAgrees(ctx, deps.fs);
	if (secret) {
		// Both sides read it: the backend below, and the HOST's Apache, whose site only
		// includes it — byte-equal, so nothing else would reload it (RDA-275).
		oweReload(deps.fs, ctx.paths, 'web');
		writeBackendSecret(ctx, deps.fs);
	}
	const moved = backendRefreshWrites(ctx).filter(
		(write) => deps.fs.readText(write.path) !== write.content,
	);
	if (moved.some((write) => write.path === backendDropinPath(ctx)))
		oweReload(deps.fs, ctx.paths, 'backend_unit');
	for (const write of moved) {
		deps.fs.mkdir(write.path.slice(0, write.path.lastIndexOf('/')), 0o755, 'root', 'root');
		deps.fs.write(write.path, write.content, write.mode, write.owner, write.group);
	}
	return { secret, moved };
}

/**
 * Steps 2–4 up to the start: the account, the module (`loadModule` — once the
 * account and the listings are judged, before a label names its type: RDA-298),
 * the labels, the template, the files. `due`: something moved (or the rule copies did — the
 * backend reads them); `restart`: the unit itself moved (template or drop-in),
 * so systemd reloads and the unit restarts instead of a graceful reload.
 */
function convergeBackend(
	ctx: HostPlanCtx,
	deps: BackendRefreshDeps,
	decision: TemplateUpgradeDecision,
	intent: ReturnType<typeof recordIntent>,
	copiesMoved: boolean,
	loadModule: () => void,
): { due: boolean; restart: boolean } {
	const { createUser, labels } = intent;
	loadModule();
	if (createUser)
		mustRun(deps, backendUserCommand(ctx).argv, `creating ${backendUser(ctx.paths.instance)}`);
	for (const command of labels) mustRun(deps, command.argv, command.label);
	const template = ensureTemplate(ctx, deps, decision);
	const { secret, moved } = writeBackendFiles(ctx, deps);
	const dropinMoved = moved.some((write) => write.path === backendDropinPath(ctx));
	const steps = [createUser, labels.length > 0, template, secret, moved.length > 0];
	return { due: [...steps, copiesMoved].includes(true), restart: template || dropinMoved };
}

/**
 * The test, then the unit enabled and (re)started — reloaded gracefully when it runs and
 * its unit did not move. Root tests only a RUNNING backend (RCZ-037: the configuration's
 * DefaultRuntimeDir is the unit's RuntimeDirectory, absent while it is stopped — a test
 * then fails on the directory, never on the configuration); a stopped one is tested by
 * its own ExecStartPre, and a failed test fails the restart (refused, files put back).
 */
function startBackend(
	ctx: HostPlanCtx,
	deps: BackendRefreshDeps,
	restart: boolean,
	running: boolean,
	reaching: () => void,
): void {
	const unit = backendUnit(ctx.paths.instance);
	if (restart) deps.systemctl(['daemon-reload']);
	if (running) mustRun(deps, backendConfigTest(ctx).argv, "the web backend's configuration test");
	deps.systemctl(['enable', unit]);
	reaching();
	const reload = running && !restart;
	// Earlier failed starts count against StartLimitBurst (resetFailed, common.ts); best effort.
	if (!reload) deps.runRoot([binaryOf(ctx.row, 'systemctl'), 'reset-failed', unit]);
	deps.systemctl([reload ? 'reload' : 'restart', unit]);
}

/**
 * Steps 2–4 (see the header). The rule copies are already in place (the verb's
 * beforeSite, which on Apache only copies — no test, no restore of its own);
 * `copiesBefore`: their bytes before it, in ruleCopyFiles order. Moved copies
 * reload the backend (it reads them). Nothing moved and the unit running:
 * nothing is done (null). The unit is RESTARTED only when it was not running
 * or its unit moved; otherwise reloaded gracefully (in-flight requests
 * finish). `owed`: the reloads an earlier refresh left undone — done now although
 * nothing moved. Any failure puts the backend's files and the copies back, stops a
 * backend this refresh made, restarts one that was running and that it reached.
 */
export function refreshBackend(
	ctx: HostPlanCtx,
	deps: BackendRefreshDeps,
	decision: TemplateUpgradeDecision,
	copiesBefore: readonly (string | null)[],
	owed: readonly OwedReload[],
	loadModule: () => void,
): string | null {
	if (!hasBackend(ctx)) {
		loadModule();
		return null;
	}
	const copies = ruleCopyFiles(ctx);
	const copiesMoved = copies.some((path, index) => deps.fs.readText(path) !== copiesBefore[index]);
	// the snapshot FIRST: a refusal of step 1 (the account, a listing, the claim) puts the
	// hook's untested copies back too (review E4 #2/#4 of the second pass)
	const before: Before[] = [
		...backendFilePaths(ctx).map((path) => ({ path, text: deps.fs.readText(path) })),
		...copies.map((path, index) => ({ path, text: copiesBefore[index] ?? null })),
	];
	const wasRunning = backendActive(ctx, deps);
	let reached = false;
	try {
		const intent = recordIntent(ctx, deps);
		const moved = convergeBackend(ctx, deps, decision, intent, copiesMoved, loadModule);
		const restart = moved.restart || owed.includes('backend_unit');
		if (wasRunning && ![moved.due, restart, owed.includes('backend')].includes(true)) {
			reloadsDone(deps.fs, ctx.paths, 'backend');
			return null;
		}
		startBackend(ctx, deps, restart, wasRunning, () => {
			reached = true;
		});
		reloadsDone(deps.fs, ctx.paths, 'backend', 'backend_unit');
	} catch (error) {
		restore(ctx, deps, before, wasRunning, reached);
		throw error;
	}
	return `${backendUnit(ctx.paths.instance)} serves the instance on 127.0.0.1:${ctx.facts.web.backendPort}`;
}

/** A membership the installer did not add: never removed, only reported. */
function foreignMembership(
	ctx: HostPlanCtx,
	deps: BackendRefreshDeps,
	user: string,
): string | null {
	const member = deps.runRoot([binaryOf(ctx.row, 'id'), '-Gn', user]).output.split(/\s+/);
	return member.includes(ctx.paths.group)
		? `${user} stays in ${ctx.paths.group} (the installer did not put it there — remove it yourself if nothing else needs it: gpasswd -d ${user} ${ctx.paths.group})`
		: null;
}

/**
 * Step 6, once the site proxies: the host's Apache account leaves the instance
 * group when the installer put it there, then the host's Apache reloads once more
 * (its running workers keep the groups they were forked with). Answers the report's words.
 */
export function leaveInstanceGroup(ctx: HostPlanCtx, deps: BackendRefreshDeps): string | null {
	if (!hasBackend(ctx)) return null;
	const user = webFlavor(ctx).user;
	let ours = false;
	updateRecord(deps.fs, ctx.paths.instance, (_host, created) => {
		ours = created?.web_group_member === true;
	});
	if (!ours) return foreignMembership(ctx, deps, user);
	// running workers took their groups when forked: only a reload AFTER the removal
	// leaves no worker holding the instance group (second review pass #6)
	oweReload(deps.fs, ctx.paths, 'web');
	// gpasswd: 0 removed, 3 not a member (already out).
	const run = deps.runRoot([binaryOf(ctx.row, 'gpasswd'), '-d', user, ctx.paths.group]);
	if (run.exitCode !== 0 && run.exitCode !== 3) {
		reloadsDone(deps.fs, ctx.paths, 'web');
		return `${user} could NOT leave ${ctx.paths.group} (gpasswd exited ${run.exitCode}) — run: gpasswd -d ${user} ${ctx.paths.group}`;
	}
	updateRecord(deps.fs, ctx.paths.instance, (_host, created) => {
		if (created !== undefined) created.web_group_member = false;
	});
	if (run.exitCode === 0) deps.systemctl(['reload', webFlavor(ctx).service]);
	reloadsDone(deps.fs, ctx.paths, 'web');
	return `${user} left ${ctx.paths.group} (it reads no instance file any more)`;
}
