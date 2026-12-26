/**
 * THE INSTANCE'S OWN APACHE BACKEND, ON THE HOST (owner ruling E4, 2026-12-11 —
 * the topology and its renders: web/apache_backend.ts). One door for the
 * install (host_web_site, production/web.ts) and the conversion of an earlier
 * Apache install (`--refresh-units`, units_refresh.ts):
 *
 *  - THE ACCOUNT dw_<i>: created (`useradd --system`, no login shell, no home,
 *    primary group the instance's, NO other group); an existing one is used
 *    only when the instance's group is its ONLY group — anything else is
 *    another account by that name and is refused, never changed;
 *  - THE PORT: the frozen plan's (preflight: web/apache_backend.ts
 *    allocateBackendPort), claimed in the host registry BEFORE anything names
 *    it, under the host-wide web lock; another instance that holds it since the
 *    Review refuses this run (claimBackendPort);
 *  - SELinux (the RHEL family): the port labelled dedalo_web_port_t (the
 *    dedalo_engine module's — httpd_t may bind and reach ONLY those ports) and
 *    the backend's runtime dir httpd_var_run_t;
 *  - THE FILES (root-owned, the instance's rules dir): backend.conf (0644), the
 *    proxy secret's two includes (host side 0600 root:root, backend side 0640
 *    root:<group>) — one secret per instance, KEPT across re-renders (read back
 *    from the host side), never in a command a Review lists — and the unit's
 *    drop-in;
 *  - THE UNIT dedalo-web@<i>: daemon-reload, enabled, (re)started — the
 *    backend's configuration TESTED BY THE UNIT (the drop-in's
 *    `ExecStartPre=<httpd> -t -f backend.conf`, RCZ-037: run after systemd made
 *    the runtime dir the configuration names; a root-side test before the
 *    first start fails on that absent dir, never on the configuration). A
 *    failed test fails the restart, and the step with it.
 *
 * The host Apache's account never joins the instance group on this topology;
 * a conversion takes it OUT of the group only when the install record says the
 * installer put it there (`web_group_member`) — a membership that was already
 * there is the operator's, kept and said.
 */

import { randomBytes } from 'node:crypto';
import type { ExecCommand, HostCommand, HostCtx, HostPlanCtx, WriteCommand } from '../contract.ts';
import type { HostFs } from '../fs.ts';
import { hostRefuse } from '../refuse.ts';
import { otherEntries, ownEntry, updateEntry } from '../registry.ts';
import { dropinPath } from '../systemd/render.ts';
import {
	type ApacheBackend,
	backendFiles,
	backendRuntimeDir,
	backendUnit,
	backendUser,
	parseUnprivilegedPortStart,
	privilegedPortProblem,
	renderApacheBackend,
	renderBackendDropin,
	renderBackendSecret,
	renderFrontendSecret,
	secretOf,
	UNPRIVILEGED_PORT_START_PATH,
} from '../web/apache_backend.ts';
import type { SiteInput } from '../web/site.ts';
import {
	exec,
	probe,
	probeOk,
	probeText,
	resetFailed,
	stampOf,
	systemctl,
	webFlavor,
} from './common.ts';
import { canonicalSpelling, fcontextEscape, selinuxApplies } from './selinux.ts';

/** The SELinux type of a backend port (deploy/selinux/dedalo_engine.cil.tpl). */
export const BACKEND_PORT_TYPE = 'dedalo_web_port_t';

/** Does this instance run its own backend (an Apache host — every one, owner ruling E4)? */
export function hasBackend(ctx: HostPlanCtx): boolean {
	return ctx.facts.web.kind === 'apache';
}

/** The row's backend binary and module dir (an Apache row always has them). */
function flavorBackend(ctx: HostPlanCtx): { httpd: string; moduleDir: string } {
	const backend = webFlavor(ctx).backend;
	if (backend === undefined) {
		hostRefuse('install.step_failed', `host steps: ${ctx.row.id} names no Apache backend binary`);
	}
	return backend as { httpd: string; moduleDir: string };
}

/** The instance's root-owned rules dir (the backend's ServerRoot and files). */
function rulesDirOf(ctx: HostPlanCtx): string {
	return webFlavor(ctx).rulesDir.replace('<i>', ctx.paths.instance);
}

/**
 * The instance's backend. A plan frozen before E4 has no port: --refresh-units
 * converts it (allocates and records one) — every other door refuses.
 */
export function backendOf(ctx: HostPlanCtx): ApacheBackend {
	const port = ctx.facts.web.backendPort;
	if (typeof port !== 'number') {
		hostRefuse(
			'install.state_conflict',
			`instance ${ctx.paths.instance} has no web backend port in its record (an Apache install made before every instance ran its own backend): run --refresh-units for it — it converts the instance`,
		);
	}
	const dir = rulesDirOf(ctx);
	return {
		instance: ctx.paths.instance,
		port: port as number,
		files: backendFiles(dir),
		dir,
		moduleDir: flavorBackend(ctx).moduleDir,
	};
}

/** The backend unit's drop-in path. */
export function backendDropinPath(ctx: HostPlanCtx): string {
	return dropinPath('dedalo-web@.service', ctx.paths.instance);
}

/** The backend's configuration and the unit's drop-in (the Review lists both). */
export function backendWrites(ctx: HostPlanCtx, input: SiteInput): WriteCommand[] {
	const backend = backendOf(ctx);
	return [
		{
			kind: 'write',
			path: backend.files.conf,
			mode: 0o644,
			owner: 'root',
			group: 'root',
			content: renderApacheBackend(input, backend),
			label: `the instance's own web backend configuration (dedalo-web@${ctx.paths.instance}, 127.0.0.1:${backend.port})`,
		},
		{
			kind: 'write',
			path: backendDropinPath(ctx),
			mode: 0o644,
			owner: 'root',
			group: 'root',
			content: renderBackendDropin(
				stampOf(ctx),
				backend,
				ctx.paths.group,
				flavorBackend(ctx).httpd,
			),
			label: `drop-in dedalo-web@${ctx.paths.instance}.service.d/10-dedalo-install.conf`,
		},
	];
}

/**
 * The account, when absent (a system account, no login shell, no home, its
 * ONLY group the instance's). An existing one is judged at run time
 * (assertBackendAccount).
 */
export function backendUserCommand(ctx: HostPlanCtx): ExecCommand {
	const user = backendUser(ctx.paths.instance);
	return exec(
		ctx,
		'useradd',
		[
			'--system',
			...['--gid', ctx.paths.group, '--no-user-group'],
			...['--home-dir', '/nonexistent', '--no-create-home', '--shell', '/usr/sbin/nologin'],
			user,
		],
		`create ${user}, the account of this instance's web backend (its only group: ${ctx.paths.group})`,
		{ unless: probe(ctx, 'getent', ['passwd', user], `${user} exists`) },
	);
}

/**
 * The backend's configuration test as root (`<httpd> -t -f <conf>`) — valid ONLY while
 * the unit runs: the configuration's DefaultRuntimeDir is the unit's RuntimeDirectory,
 * which exists only then (RCZ-037). The verify (after the start) and a refresh of a
 * RUNNING backend (before its graceful reload) use it; every start tests in the unit.
 */
export function backendConfigTest(ctx: HostPlanCtx): ExecCommand {
	return {
		kind: 'exec',
		argv: [flavorBackend(ctx).httpd, '-t', '-f', backendOf(ctx).files.conf],
		as: 'root',
		label: "test the web backend's configuration",
		mutates: false,
	};
}

/**
 * daemon-reload, enable, (re)start — the backend serves the new configuration. No
 * root-side test: the unit's ExecStartPre tests it once its runtime dir exists (RCZ-037),
 * and a failed test fails the restart.
 */
export function backendStartCommands(ctx: HostPlanCtx): HostCommand[] {
	const unit = backendUnit(ctx.paths.instance);
	return [
		systemctl(ctx, 'daemon-reload', [], 'reload systemd'),
		systemctl(ctx, 'enable', [unit], `enable ${unit}`),
		resetFailed(ctx, unit),
		systemctl(
			ctx,
			'restart',
			[unit],
			`start ${unit} (127.0.0.1:${backendOf(ctx).port}; the unit tests its configuration first)`,
		),
	];
}

/** The SELinux port spec as `semanage port -l -C` lists it. */
function portListed(listing: string, port: number): boolean {
	return listing
		.split('\n')
		.some(
			(line) =>
				line.trim().startsWith(BACKEND_PORT_TYPE) &&
				line.split(/\s+/).slice(2).join('').split(',').includes(String(port)),
		);
}

/** The backend runtime dir's file-context spec (the host's canonical spelling). */
export function backendRuntimeSpec(ctx: HostPlanCtx): string {
	const dir = canonicalSpelling(backendRuntimeDir(ctx.paths.instance), ctx.facts.selinuxSubs);
	return `${fcontextEscape(dir)}(/.*)?`;
}

/**
 * SELinux (RHEL family): the port's label and the runtime dir's file context,
 * each only when the host's local rules lack it (`ports`/`fcontexts`: the
 * `semanage … -l -C` listings). [] elsewhere.
 */
export function backendSelinuxCommands(
	ctx: HostPlanCtx,
	ports = '',
	fcontexts = '',
): ExecCommand[] {
	if (!selinuxApplies(ctx)) return [];
	const port = backendOf(ctx).port;
	const spec = backendRuntimeSpec(ctx);
	const listed = fcontexts.split('\n').some((line) => line.trim().split(/\s+/)[0] === spec);
	return [
		...(portListed(ports, port)
			? []
			: [
					exec(
						ctx,
						'semanage',
						['port', '-a', '-t', BACKEND_PORT_TYPE, '-p', 'tcp', String(port)],
						`label port ${port} ${BACKEND_PORT_TYPE} (httpd may bind and reach it)`,
					),
				]),
		...(listed
			? []
			: [
					exec(
						ctx,
						'semanage',
						['fcontext', '-a', '-t', 'httpd_var_run_t', spec],
						`label ${spec} httpd_var_run_t`,
					),
				]),
	];
}

/** The local SELinux listings the commands are judged against (empty off the RHEL family). */
export async function selinuxListings(ctx: HostCtx): Promise<{ ports: string; fcontexts: string }> {
	if (!selinuxApplies(ctx)) return { ports: '', fcontexts: '' };
	return {
		ports: await probeText(ctx, probe(ctx, 'semanage', ['port', '-l', '-C'], 'local port labels')),
		fcontexts: await probeText(
			ctx,
			probe(ctx, 'semanage', ['fcontext', '-l', '-C'], 'local file contexts'),
		),
	};
}

/**
 * The account is THIS instance's backend account, or absent: an existing
 * dw_<i> whose groups are not exactly the instance's group is another account
 * (refused, never changed — it would read what it should not, or be someone's).
 */
export async function assertBackendAccount(ctx: HostCtx): Promise<boolean> {
	const user = backendUser(ctx.paths.instance);
	if (!(await probeOk(ctx, probe(ctx, 'getent', ['passwd', user], `${user} exists`)))) return false;
	const groups = (await probeText(ctx, probe(ctx, 'id', ['-Gn', user], `${user}'s groups`)))
		.trim()
		.split(/\s+/)
		.filter((name) => name !== '');
	if (groups.length !== 1 || groups[0] !== ctx.paths.group) {
		hostRefuse(
			'install.state_conflict',
			`the account ${user} exists and its groups are ${groups.join(', ') || '(none)'} — the web backend's account must have the instance group ${ctx.paths.group} as its ONLY group; the installer never changes an existing account: remove it or fix its groups, then run again`,
		);
	}
	return true;
}

/**
 * Claim the backend port in this instance's registry entry — BEFORE anything
 * names it — refusing when another instance holds it now (an install that
 * took it after this run's Review). Runs under the host-wide web lock.
 */
export function claimBackendPort(ctx: HostPlanCtx, fs: HostFs): void {
	const port = backendOf(ctx).port;
	const holder = otherEntries(fs, ctx.paths).find((entry) => entry.web_backend_port === port);
	if (holder !== undefined) {
		hostRefuse(
			'install.state_conflict',
			`port ${port} (this instance's web backend) is held by instance ${holder.instance} since this run's Review — nothing of the site was written; abort this run (--abort) and install again (a new port is chosen)`,
		);
	}
	updateEntry(fs, ctx.paths, { web_backend_port: port });
}

/**
 * The proxy secret's two includes (root-owned, never in a Review): the secret
 * the host side already carries, else a new one. Answers the paths written.
 */
export function writeBackendSecret(ctx: HostPlanCtx, fs: HostFs): string[] {
	const { files } = backendOf(ctx);
	const secret = secretOf(fs.readText(files.frontendSecret)) ?? randomBytes(32).toString('hex');
	fs.write(files.frontendSecret, renderFrontendSecret(secret), 0o600, 'root', 'root');
	fs.write(files.backendSecret, renderBackendSecret(secret), 0o640, 'root', ctx.paths.group);
	return [files.frontendSecret, files.backendSecret];
}

/** Both includes carry ONE secret (the verify's check). */
export function backendSecretAgrees(ctx: HostPlanCtx, fs: HostFs): boolean {
	const { files } = backendOf(ctx);
	const secret = secretOf(fs.readText(files.frontendSecret));
	return secret !== null && fs.readText(files.backendSecret) === renderBackendSecret(secret);
}

/** The verify's checks of the backend (the files are the render, the unit is active, the test passes). */
export async function backendChecks(ctx: HostCtx, input: SiteInput): Promise<[boolean, string][]> {
	const unit = backendUnit(ctx.paths.instance);
	return [
		...backendWrites(ctx, input).map((write): [boolean, string] => [
			ctx.fs.readText(write.path) === write.content,
			`${write.path} differs from its render`,
		]),
		[
			backendSecretAgrees(ctx, ctx.fs),
			`the web backend's proxy secret includes are missing or disagree`,
		],
		[
			await probeOk(ctx, probe(ctx, 'systemctl', ['is-active', '--quiet', unit], `${unit} active`)),
			`${unit} is not running`,
		],
		[await probeOk(ctx, backendConfigTest(ctx)), "the web backend's configuration test fails"],
		[
			privilegedPortProblem(
				parseUnprivilegedPortStart(ctx.fs.readText(UNPRIVILEGED_PORT_START_PATH)),
				backendOf(ctx).port,
			) === null,
			`the web backend's port is one any account may bind (${UNPRIVILEGED_PORT_START_PATH})`,
		],
	];
}

/** Every file of the backend (the snapshot and --abort's list). */
export function backendFilePaths(ctx: HostPlanCtx): string[] {
	const { files } = backendOf(ctx);
	return [files.conf, files.frontendSecret, files.backendSecret, backendDropinPath(ctx)];
}

/** Stop and disable the backend (an --abort, or a run that started it and then failed). */
export function backendStopCommands(ctx: HostPlanCtx): HostCommand[] {
	return [
		exec(
			ctx,
			'systemctl',
			['disable', '--now', backendUnit(ctx.paths.instance)],
			"stop and disable this instance's web backend",
			{ okExit: [0, 1, 5] },
		),
	];
}

/**
 * --abort's removal: the unit stopped, its files gone, the port label and the
 * account only when THIS install made them, the registry's port released.
 */
export function backendRemovalCommands(ctx: HostCtx): HostCommand[] {
	if (!hasBackend(ctx) || typeof ctx.facts.web.backendPort !== 'number') return [];
	const port = String(backendOf(ctx).port);
	const user = backendUser(ctx.paths.instance);
	if (ownEntry(ctx.fs, ctx.paths) !== null)
		updateEntry(ctx.fs, ctx.paths, { web_backend_port: undefined });
	return [
		...backendStopCommands(ctx),
		...backendFilePaths(ctx)
			.filter((path) => ctx.fs.exists(path))
			.map((path): HostCommand => ({ kind: 'remove', path, label: `remove ${path}` })),
		systemctl(ctx, 'daemon-reload', [], 'reload systemd'),
		...(ctx.created.web_backend_port_label === true
			? [
					exec(
						ctx,
						'semanage',
						['port', '-d', '-t', BACKEND_PORT_TYPE, '-p', 'tcp', port],
						`remove the label of port ${port}`,
						{ okExit: [0, 1] },
					),
				]
			: []),
		...(ctx.created.web_backend_user === true
			? [exec(ctx, 'userdel', [user], `remove the account ${user}`, { okExit: [0, 6] })]
			: []),
	];
}
