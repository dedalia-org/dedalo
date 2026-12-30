/**
 * host_selinux — SELINUX CONTEXTS ON THE RHEL FAMILY (terminal installer phase
 * 4, 2026-10-12; enforcing or permissive — a no-op elsewhere):
 *
 *  - file contexts, every spec DERIVED FROM THE ANSWERS (the socket's dir, the
 *    media, the install folder — any path, regex-escaped):
 *      <socket dir>(/.*)?               httpd_var_run_t   (the socket — in the
 *                                       spelling THIS host's policy accepts:
 *                                       its file_contexts.subs_dist/.subs
 *                                       equivalences, measured into the facts,
 *                                       map a path onto their TARGET side —
 *                                       `/var/run /run` on EL 10, so
 *                                       /run/dedalo-<i>; `semanage fcontext -a`
 *                                       refuses the other side: campaign 3 C3-3)
 *      /srv/dedalo/<i>(/.*)? and        httpd_sys_content_t (the published
 *      MEDIA_PATH(/.*)?                 client + media — never the code tree,
 *                                       which an update replaces unlabelled: B13;
 *                                       so client_source `code` is refused here)
 *      /var/lib/dedalo-install/acme/<i>(/.*)?  httpd_sys_content_t (the HTTP-01
 *                                       challenge root — var_lib_t is denied: B13)
 *      /opt/dedalo/instances/<i>/tls(/.*)?  cert_t (local_ca: the certificate
 *                                       directory — relabelled by host_tls, which
 *                                       creates it after this step)
 *      <install folder>/{dedalo,private,backups}(/.*)?  var_lib_t — and the
 *                                       backup dir when it lies outside, and the
 *                                       folder itself (not recursive) when this
 *                                       install created it: init_t reaches the
 *                                       WorkingDirectory= there, the engine and the backup units
 *                                       are unconfined, and httpd_t is DENIED
 *                                       var_lib_t (B13) — so the web server never
 *                                       reads the tree, whatever path it is at
 *                                       (a /home path would be user_home_t, a
 *                                       /data path default_t: init_t cannot
 *                                       enter it, /opt usr_t: httpd reads it).
 *                                       Never a relabel of an existing folder
 *                                       itself (a hosting account's .ssh stays);
 *    then `restorecon -RF` on each (the instance's subtrees AS the service
 *    user: root never works by path inside the install folder — B1);
 *  - ONE host-wide CIL module, `dedalo_engine` (deploy/selinux/): the engine's
 *    own domain dedalo_engine_t (systemd starts the pinned runtime, labelled
 *    dedalo_engine_exec_t, into it) and httpd_t → dedalo_engine_t connectto
 *    (L12) — the web server reaches the engine's socket and NO other
 *    service's (connectto is checked against the listener's domain, so a rule
 *    naming unconfined_service_t would open every service in it). Written to
 *    /var/lib/dedalo-install/selinux/, loaded at priority 400, stamped. A
 *    LOADED module is judged by its file there against the SHIPPED-RENDER
 *    LEDGER (deploy/selinux/shipped_digests.json, RCZ-038 — the unit
 *    templates' law, systemd/shipped_digests.ts): this release's render is
 *    kept, an EARLIER release's is upgraded in place (every instance runs the
 *    new module at once: the template is ADDITIVE — a release never drops a
 *    rule an earlier released module held; install_host_render_tripwire (k)
 *    holds it over every render the ledger accepts, with one named exemption:
 *    the pre-domain render, which no release shipped alone),
 *    any other bytes — another program's, a hand edit, a LATER release's — or
 *    no file at all are refused, never replaced. Judged and written under the
 *    host-wide template lock. --refresh-units runs the same door
 *    (refreshModule) on every web server. Refcounted.
 *    Then `restorecon -F` on the runtime: `install` gave it the directory's
 *    type, the module's filecon applies only once it is loaded.
 *
 * No boolean is changed (no setsebool). The firewall is checked and told by
 * host_preflight, never changed.
 */

import { mediaInPlace } from '../../existing_project.ts';
import type {
	ExecCommand,
	HostCommand,
	HostCtx,
	HostPlanCtx,
	HostStepDefinition,
} from '../contract.ts';
import { executeCommands } from '../execute.ts';
import { type HostFs, isInside, sha256Text } from '../fs.ts';
import { usesSrv } from '../layout.ts';
import { binaryOf } from '../os_support.ts';
import { hostRefuse } from '../refuse.ts';
import { otherEntries, updateEntry } from '../registry.ts';
import { sourceText } from '../source.ts';
import { readDigestLedger } from '../systemd/shipped_digests.ts';
import { exec, probe, probeText, ran, remember, verdictOf } from './common.ts';
import { between, identityOf } from './identity.ts';
import { withHostTemplateLock } from './release_provenance.ts';

/** The engine runtime's file type and the domain systemd starts it into (the module's). */
export const ENGINE_EXEC_TYPE = 'dedalo_engine_exec_t';
export const ENGINE_DOMAIN = 'dedalo_engine_t';

/**
 * The types the web server (httpd_t) may not search without a boolean: a user's home, and a
 * new filesystem nobody labelled. The installer never relabels a directory it did not make.
 */
export const UNSEARCHABLE_TYPES: readonly string[] = Object.freeze([
	'user_home_dir_t',
	'user_home_t',
	'admin_home_t',
	'unlabeled_t',
]);

/** Does SELinux apply here (RHEL family, enforcing or permissive)? */
export function selinuxApplies(ctx: HostPlanCtx): boolean {
	return (
		ctx.row.selinux && (ctx.facts.selinux === 'enforcing' || ctx.facts.selinux === 'permissive')
	);
}

/** A path as a literal inside a file-context regex (its metacharacters escaped). */
export function fcontextEscape(path: string): string {
	return path.replace(/[.^$*+?()[\]{}|\\]/g, '\\$&');
}

/**
 * A path in the spelling the host's policy accepts: the FIRST equivalence
 * (file_contexts.subs_dist / .subs: `<alias> <target>`) whose alias is the
 * path or a parent of it maps it onto the target side — `semanage fcontext -a`
 * refuses a spec on the alias side ("conflicts with equivalency rule"). No
 * equivalence names it: the path as it is.
 */
export function canonicalSpelling(
	path: string,
	equivalences: readonly (readonly [string, string])[],
): string {
	for (const [alias, target] of equivalences) {
		if (path === alias) return target;
		if (path.startsWith(`${alias}/`)) return `${target}${path.slice(alias.length)}`;
	}
	return path;
}

/** The socket directory's spec: its canonical spelling on this host (see the header). */
function socketSpec(ctx: HostPlanCtx): string {
	return `${fcontextEscape(canonicalSpelling(ctx.paths.socketDir, ctx.facts.selinuxSubs))}(/.*)?`;
}

/**
 * Every spelling verify accepts for the socket's rule: the canonical one and
 * each alias that the policy maps onto it (a rule an operator added in the
 * other spelling, on a policy that took it, is the same rule).
 */
function socketSpecs(ctx: HostPlanCtx): string[] {
	const canonical = canonicalSpelling(ctx.paths.socketDir, ctx.facts.selinuxSubs);
	const aliases = ctx.facts.selinuxSubs.flatMap(([alias, target]) =>
		canonical === target || canonical.startsWith(`${target}/`)
			? [`${alias}${canonical.slice(target.length)}`]
			: [],
	);
	return [canonical, ...aliases].map((path) => `${fcontextEscape(path)}(/.*)?`);
}

/** One file-context rule. */
export interface FcontextRule {
	spec: string;
	type: string;
	/**
	 * The path relabelled now (null: created later — systemd at each start, or
	 * host_tls, which relabels it itself).
	 */
	path: string | null;
	/** Relabelled as the service user (inside the install folder — B1). */
	byUser?: true;
	/** Only the path itself (the install folder this install created), not its tree. */
	single?: true;
}

/** A recursive rule over `path`. */
function treeRule(path: string, type: string, extra: Partial<FcontextRule> = {}): FcontextRule {
	return { spec: `${fcontextEscape(path)}(/.*)?`, type, path, ...extra };
}

/** MEDIA_PATH, when /srv/dedalo/<i>'s own rule does not cover it, and the folders down to it. */
function mediaRules(ctx: HostPlanCtx): FcontextRule[] {
	const { paths } = ctx;
	if (isInside(paths.srv, paths.media)) return [];
	const inside = isInside(paths.instanceDir, paths.media);
	const byUser = inside || identityOf(ctx).mediaBy === 'user' ? { byUser: true as const } : {};
	// Folders between the install folder and a deeper media directory: passed through.
	const passed = inside ? between(paths.instanceDir, paths.media) : [];
	return [
		...passed.map((path) => ({
			spec: fcontextEscape(path),
			type: 'httpd_sys_content_t',
			path,
			single: true as const,
			byUser: true as const,
		})),
		treeRule(paths.media, 'httpd_sys_content_t', byUser),
	];
}

/** The web content: /srv/dedalo/<i> when used, the media, the ACME challenges, the certificate. */
function webRules(ctx: HostPlanCtx): FcontextRule[] {
	const { paths } = ctx;
	return [
		...(usesSrv(paths) ? [treeRule(paths.srv, 'httpd_sys_content_t')] : []),
		...mediaRules(ctx),
		...(ctx.answers.tls_mode === 'letsencrypt'
			? [treeRule(paths.acmeDir, 'httpd_sys_content_t')]
			: []),
		...tlsRules(ctx),
	];
}

/**
 * local_ca: the certificate directory is cert_t — the type the web server
 * (httpd_t) reads certificates and keys as, wherever they are. Its path is
 * relabelled by host_tls, which creates it AFTER this step (a new directory
 * gets its parent's type, never the rule's, until restorecon); the renewals
 * write inside it and inherit cert_t.
 */
function tlsRules(ctx: HostPlanCtx): FcontextRule[] {
	if (ctx.answers.tls_mode !== 'local_ca') return [];
	return [{ ...treeRule(ctx.paths.tlsDir, 'cert_t'), path: null }];
}

/** The install folder itself — only when this install created it (never an existing folder). */
function folderRule(ctx: HostPlanCtx): FcontextRule[] {
	const folder = identityOf(ctx).folder;
	if (folder.kind !== 'create') return [];
	const dir = ctx.paths.instanceDir;
	return [
		{
			spec: fcontextEscape(dir),
			type: 'var_lib_t',
			path: dir,
			single: true,
			...(folder.by === 'user' ? { byUser: true as const } : {}),
		},
	];
}

/** The instance's own subtrees (var_lib_t — see the header). */
function instanceRules(ctx: HostPlanCtx): FcontextRule[] {
	const { paths } = ctx;
	const backupOutside = !isInside(paths.instanceDir, paths.backupDir);
	return [
		...folderRule(ctx),
		...[paths.tree, paths.privateDir, paths.instanceBackups].map((path) =>
			treeRule(path, 'var_lib_t', { byUser: true }),
		),
		...(backupOutside ? [treeRule(paths.backupDir, 'var_lib_t')] : []),
	];
}

/** The file-context rules (see the header). */
export function fcontextRules(ctx: HostPlanCtx): FcontextRule[] {
	return [
		{ spec: socketSpec(ctx), type: 'httpd_var_run_t', path: null },
		...webRules(ctx),
		...instanceRules(ctx),
	];
}

/** The relabel of one rule's path (the instance's subtrees as the service user). */
function relabelCommand(ctx: HostPlanCtx, rule: FcontextRule & { path: string }): ExecCommand {
	return exec(ctx, 'restorecon', [rule.single ? '-F' : '-RF', rule.path], `relabel ${rule.path}`, {
		...(rule.byUser ? { as: 'instance' as const } : {}),
	});
}

/** Does a `semanage fcontext -l -C` listing define exactly `spec` (its first column)? */
export function hasSpec(listing: string, spec: string): boolean {
	return listing.split('\n').some((line) => line.trim().split(/\s+/)[0] === spec);
}

/** Is `rule` defined in `listing` (the socket's rule in either spelling)? */
function specPresent(ctx: HostPlanCtx, listing: string, rule: FcontextRule): boolean {
	const specs = rule.spec === socketSpec(ctx) ? socketSpecs(ctx) : [rule.spec];
	return specs.some((spec) => hasSpec(listing, spec));
}

/** The module's shipped-render ledger (the unit templates' format) and its one entry. */
export const MODULE_DIGESTS_FILE = 'deploy/selinux/shipped_digests.json';
export const MODULE_LEDGER_NAME = 'dedalo_engine.cil';

/**
 * A loaded dedalo_engine module, judged by this installer's file of it: `absent` (none
 * loaded — the file, whatever it holds, is this installer's own dir), `current` (this
 * release's render), `shipped` (an EARLIER release's render: upgraded), `unknown` (bytes
 * no release up to this one shipped: another program's, a hand edit, a LATER release's)
 * or `fileless` (loaded, no file: not this installer's load). The last two refuse.
 */
export type ModuleVerdict = 'absent' | 'current' | 'shipped' | 'unknown' | 'fileless';

export function moduleVerdict(
	ctx: HostPlanCtx,
	loaded: boolean,
	onDisk: string | null,
): ModuleVerdict {
	if (!loaded) return 'absent';
	if (onDisk === null) return 'fileless';
	if (onDisk === moduleText(ctx)) return 'current';
	const shipped = readDigestLedger(MODULE_DIGESTS_FILE, ctx.source).templates[MODULE_LEDGER_NAME];
	return (shipped ?? []).includes(sha256Text(onDisk)) ? 'shipped' : 'unknown';
}

/** The refusal of a module this installer may not replace (null: it may). */
export function moduleRefusal(ctx: HostPlanCtx, verdict: ModuleVerdict): string | null {
	const path = modulePath(ctx);
	if (verdict === 'fileless')
		return `an SELinux module named dedalo_engine is loaded, but this installer's file of it (${path}) is absent — it was loaded by another program or by hand; refusing to replace it (nothing was changed). If no Dédalo instance on this host was installed by this installer, remove it (semodule -X 400 -r dedalo_engine) and run this again`;
	if (verdict === 'unknown')
		return `an SELinux module named dedalo_engine is loaded whose file (${path}) is no render any Dédalo release up to this one shipped (${MODULE_DIGESTS_FILE}) — another program's module, an edit by hand, or a LATER Dédalo release's (then run this installer from that release); refusing to replace it (nothing was changed)`;
	return null;
}

/** Is a module named dedalo_engine in a `semodule -l` listing? */
export function moduleListed(listing: string): boolean {
	return listing.split('\n').some((line) => line.trim().split(/\s+/)[0] === 'dedalo_engine');
}

/**
 * --refresh-units' module door, for EVERY web server (RCZ-038), in two halves: this JUDGE
 * runs first — a module it may not replace refuses before anything is written — and
 * answers the LOAD, which the caller runs only once its own judgements have passed (review
 * S3 #9, RDA-298: a refusal that says nothing changed must not follow a host-wide module
 * upgrade; units_refresh.ts says the upgrade when it happens).
 * The load (this release's module when the loaded one is an earlier release's, or none
 * is loaded) writes its record only after it succeeded (loadModule). Both run under the
 * caller's host-wide template lock. The load answers true when it loaded.
 */
export function refreshModule(
	ctx: HostPlanCtx,
	fs: HostFs,
	runRoot: (argv: readonly string[]) => { exitCode: number; output: string },
): () => boolean {
	const nothing = () => false;
	if (!selinuxApplies(ctx)) return nothing;
	const semodule = binaryOf(ctx.row, 'semodule');
	const listing = runRoot([semodule, '-l']);
	if (listing.exitCode !== 0) {
		hostRefuse(
			'install.step_failed',
			`listing the SELinux modules FAILED (semodule -l exited ${listing.exitCode}) — nothing re-rendered; run it again`,
		);
	}
	const verdict = moduleVerdict(ctx, moduleListed(listing.output), recordedModule(ctx, fs));
	const refused = moduleRefusal(ctx, verdict);
	if (refused !== null) hostRefuse('install.state_conflict', `${refused}; nothing re-rendered`);
	if (verdict === 'current') return nothing;
	return () => {
		loadModule(ctx, fs, () => runRoot([semodule, '-X', '400', '-i', stagedModulePath(ctx)]));
		return true;
	};
}

/**
 * This release's module loaded from its staged file, and only THEN recorded (the module
 * file is the proof of the load the next refresh reads, so it is written after the load
 * succeeded — review S2 #1: a run killed mid-load must leave the previous record, which
 * the next refresh judges `shipped` and loads again). A failed load refuses; the previous
 * record and module stay.
 */
function loadModule(
	ctx: HostPlanCtx,
	fs: HostFs,
	load: () => { exitCode: number; output: string },
): void {
	fs.mkdir(ctx.paths.selinuxDir, 0o700, 'root', 'root');
	fs.mkdir(stagedModuleDir(ctx), 0o700, 'root', 'root');
	fs.write(stagedModulePath(ctx), moduleText(ctx), 0o600, 'root', 'root');
	const run = load();
	if (run.exitCode === 0) {
		fs.write(modulePath(ctx), moduleText(ctx), 0o600, 'root', 'root');
		fs.remove(stagedModulePath(ctx));
		return;
	}
	fs.remove(stagedModulePath(ctx));
	hostRefuse(
		'install.step_failed',
		`loading the dedalo_engine SELinux module FAILED (semodule exited ${run.exitCode}: ${run.output.trim().split('\n').slice(-2).join(' ')}) — the previous module stays loaded; fix the cause and run --refresh-units again`,
	);
}

/** The module file (stamped with the template's own hash). */
export function moduleText(ctx: HostPlanCtx): string {
	return sourceText('deploy/selinux/dedalo_engine.cil.tpl', ctx.source).replace(
		'@@STAMP@@',
		'dedalo-install',
	);
}

export function modulePath(ctx: HostPlanCtx): string {
	return `${ctx.paths.selinuxDir}/dedalo_engine.cil`;
}

/** Where a render waits for its load — its own dir, because `semodule -i` names the module by the file. */
export function stagedModuleDir(ctx: HostPlanCtx): string {
	return `${ctx.paths.selinuxDir}/staged`;
}

export function stagedModulePath(ctx: HostPlanCtx): string {
	return `${stagedModuleDir(ctx)}/dedalo_engine.cil`;
}

/**
 * The module this installer last loaded: its record, else a staged render — a run killed
 * between a load that succeeded and the record it writes next leaves only the staged file
 * (the module is loaded; without this it would read `fileless` and refuse forever).
 */
export function recordedModule(ctx: HostPlanCtx, fs: HostFs): string | null {
	return fs.readText(modulePath(ctx)) ?? fs.readText(stagedModulePath(ctx));
}

/**
 * The commands. `present` = the local rules already defined (a re-run after a
 * kill adds only the missing ones: `semanage fcontext -a` refuses a duplicate).
 */
export function selinuxCommands(ctx: HostPlanCtx, present = ''): HostCommand[] {
	if (!selinuxApplies(ctx)) return [];
	return [
		...fcontextRules(ctx)
			.filter((rule) => !specPresent(ctx, present, rule))
			.map((rule) =>
				exec(
					ctx,
					'semanage',
					['fcontext', '-a', '-t', rule.type, rule.spec],
					`label ${rule.spec} ${rule.type}`,
				),
			),
		...fcontextRules(ctx).flatMap((rule) =>
			rule.path === null ? [] : [relabelCommand(ctx, { ...rule, path: rule.path })],
		),

		{
			kind: 'mkdir',
			path: ctx.paths.selinuxDir,
			mode: 0o700,
			owner: 'root',
			group: 'root',
			label: 'the policy module dir',
		},
		{
			kind: 'mkdir',
			path: stagedModuleDir(ctx),
			mode: 0o700,
			owner: 'root',
			group: 'root',
			label: 'the staged module dir',
		},
		{
			kind: 'write',
			path: stagedModulePath(ctx),
			mode: 0o600,
			owner: 'root',
			group: 'root',
			content: moduleText(ctx),
			label:
				"the dedalo_engine policy module — the engine's own domain; the web server may connect to it and to no other service",
		},
		exec(
			ctx,
			'semodule',
			['-X', '400', '-i', stagedModulePath(ctx)],
			'load the dedalo_engine module (httpd → the engine socket)',
		),
		// recorded only once loaded: the record is the proof of the load a refresh reads
		// (review S2 #2 — written first, a failed or killed load left it claiming the new module)
		{
			kind: 'write',
			path: modulePath(ctx),
			mode: 0o600,
			owner: 'root',
			group: 'root',
			content: moduleText(ctx),
			label: 'the record of the loaded module',
		},
		{ kind: 'remove', path: stagedModulePath(ctx), label: 'the staged module' },
		exec(ctx, 'restorecon', ['-F', ctx.paths.bun], `label the engine runtime ${ENGINE_EXEC_TYPE}`),
	];
}

/** The runtime's SELinux label, read back (`stat -c %C`). */
export function runtimeLabelProbe(ctx: HostPlanCtx): ExecCommand {
	return probe(ctx, 'stat', ['-c', '%C', ctx.paths.bun], 'the engine runtime label');
}

/**
 * Record — and save, BEFORE `semanage fcontext -a` runs — exactly the rules
 * this run is about to ADD (`present` = the local rules defined now). A rule
 * that was already there (an operator's own label of the chosen path) is never
 * recorded, so --abort never deletes it; a rule an earlier, killed attempt
 * added was recorded by that attempt.
 */
function claimFcontexts(ctx: HostCtx, present: string): void {
	const adding = fcontextRules(ctx).filter((rule) => !specPresent(ctx, present, rule));
	if (adding.length === 0) return;
	for (const rule of adding) remember(ctx.created.selinux_fcontexts, rule.spec);
	ctx.save();
}

/**
 * The loaded dedalo_engine module, judged (RCZ-038): one this installer may not replace
 * refuses; an earlier release's is answered `shipped` (the run upgrades it).
 */
async function judgeModule(ctx: HostCtx): Promise<ModuleVerdict> {
	const loaded = moduleListed(await probeText(ctx, probe(ctx, 'semodule', ['-l'], 'modules')));
	const verdict = moduleVerdict(ctx, loaded, recordedModule(ctx, ctx.fs));
	const refused = moduleRefusal(ctx, verdict);
	if (refused !== null) hostRefuse('install.state_conflict', refused);
	return verdict;
}

export const host_selinux: HostStepDefinition = {
	id: 'host_selinux',
	privilege: 'root',
	kind: 'action',
	needs: [],
	label: () => 'SELinux file contexts and the socket policy (RHEL family)',
	commands: (ctx) => selinuxCommands(ctx),
	verify: async (ctx) => {
		if (!selinuxApplies(ctx)) return { ok: true, detail: 'SELinux does not apply on this host' };
		const rules = await probeText(
			ctx,
			probe(ctx, 'semanage', ['fcontext', '-l', '-C'], 'local rules'),
		);
		const modules = await probeText(ctx, probe(ctx, 'semodule', ['-l'], 'modules'));
		const runtime = await probeText(ctx, runtimeLabelProbe(ctx));
		return verdictOf(
			[
				...fcontextRules(ctx).map((rule): [boolean, string] => [
					specPresent(ctx, rules, rule),
					`no file context for ${rule.spec}`,
				]),
				[/^dedalo_engine\b/m.test(modules), 'the dedalo_engine module is not loaded'],
				[
					runtime.includes(`:${ENGINE_EXEC_TYPE}:`),
					`${ctx.paths.bun} is not labelled ${ENGINE_EXEC_TYPE} (${runtime.trim() || 'no label'}) — restorecon -F ${ctx.paths.bun}`,
				],
			],
			'file contexts and the socket policy in place',
		);
	},
	run: async (ctx) => {
		if (!selinuxApplies(ctx)) return ran(`SELinux ${ctx.facts.selinux} — nothing to do`);
		// the host-wide module: judged and (re)loaded under the template lock (RCZ-038)
		const verdict = await withHostTemplateLock(ctx, async () => {
			const judged = await judgeModule(ctx);
			const present = await probeText(
				ctx,
				probe(ctx, 'semanage', ['fcontext', '-l', '-C'], 'local rules'),
			);
			claimFcontexts(ctx, present);
			await executeCommands(selinuxCommands(ctx, present), ctx);
			updateEntry(ctx.fs, ctx.paths, { selinux_module: true });
			return judged;
		});
		return ran(`${fcontextRules(ctx).length} file contexts, the dedalo_engine module`, {
			told: [
				`SELinux: the engine runs as ${ENGINE_DOMAIN}; the web server (httpd_t) may connect to it and to no other service's socket`,
				...(verdict === 'shipped'
					? [
							"SELinux: the dedalo_engine module an earlier Dédalo release loaded was upgraded to this release's (every instance on this host runs under it at once; every rule an earlier release's module held is kept)",
						]
					: []),
			],
		});
	},
	// The file contexts are recorded by claimFcontexts (run), never here: only the
	// ones this install ADDS are its own.
	intent: (ctx) => {
		if (!selinuxApplies(ctx)) return;
		ctx.created.selinux_module ||= !ctx.fs.exists(modulePath(ctx));
	},
	// the module's refcount and its removal under the host-wide template lock (RCZ-038) —
	// only where SELinux applies: elsewhere there is no module, and a lock taken for nothing
	// made a non-SELinux abort refuse here, before host_units' own lock (review 2 #1)
	undo: (ctx) =>
		selinuxApplies(ctx) ? withHostTemplateLock(ctx, () => undoSelinux(ctx)) : undoSelinux(ctx),
};

/** The project's media stays: it gets back the labels it has without this install's rule (one of `removed`). */
function mediaRelabel(ctx: HostPlanCtx, removed: readonly string[]): HostCommand[] {
	if (!mediaInPlace(ctx.answers)) return [];
	const path = ctx.paths.media;
	return fcontextRules(ctx)
		.filter((rule) => rule.path === path && removed.includes(rule.spec))
		.map((rule) => ({ ...relabelCommand(ctx, { ...rule, path }), okExit: [0, 1] }));
}

/** host_selinux's undo (under the template lock). */
async function undoSelinux(ctx: HostCtx): Promise<string> {
	// Claimed BEFORE `semanage -a` ran (kill-safety), so a claim may name a rule
	// that was never added (the add failed, or the run died first): only the
	// claimed specs the host DEFINES now are deleted (campaign 3 C3-3).
	const defined = selinuxApplies(ctx)
		? await probeText(ctx, probe(ctx, 'semanage', ['fcontext', '-l', '-C'], 'local rules'))
		: '';
	const added = ctx.created.selinux_fcontexts.filter((spec) => hasSpec(defined, spec));
	const commands: HostCommand[] = added.map((spec) =>
		exec(ctx, 'semanage', ['fcontext', '-d', spec], `remove the file context ${spec}`, {
			okExit: [0, 1],
		}),
	);
	commands.push(...mediaRelabel(ctx, added));
	updateEntry(ctx.fs, ctx.paths, { selinux_module: false });
	const shared = otherEntries(ctx.fs, ctx.paths).some((entry) => entry.selinux_module);
	if (ctx.created.selinux_module && !shared) {
		commands.push(
			exec(
				ctx,
				'semodule',
				['-X', '400', '-r', 'dedalo_engine'],
				'unload the dedalo_engine module',
				{ okExit: [0, 1] },
			),
		);
		commands.push({ kind: 'remove', path: modulePath(ctx), label: 'the module file' });
		commands.push({ kind: 'remove', path: stagedModulePath(ctx), label: 'a staged module' });
		// The runtime's label names a type that no longer exists: give it its default back
		// (host_runtime's undo, which runs next, removes it only when no instance shares it).
		if (ctx.fs.exists(ctx.paths.bun))
			commands.push(
				exec(ctx, 'restorecon', ['-F', ctx.paths.bun], 'relabel the engine runtime', {
					okExit: [0, 1],
				}),
			);
	}
	await executeCommands(commands, ctx);
	return `${added.length} file context(s) removed${shared ? '; module kept (another instance uses it)' : ''}`;
}
