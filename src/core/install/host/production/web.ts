/**
 * host_web_http + host_web_site — THE INSTANCE'S ONE SITE FILE (terminal
 * installer phase 4, 2026-10-12; owner round 2 #2: one site file per instance,
 * never another site, the default site or global configuration edited).
 *
 *  - host_web_http (Let's Encrypt only): STAGE 1 — the plain-HTTP server with
 *    the HTTP-01 challenge root and the redirect, so certbot can prove the
 *    address before any certificate exists.
 *  - host_web_site: the FULL site (stage 2) — after the first boot, so the
 *    engine's generated media rule files exist (L103) — and, on nginx, the ONE
 *    host-wide media-map include (web/nginx.ts mapInclude, critique B6).
 *
 * nginx: the web server's user joins the instance group (it connects to the
 * socket and reads media and client through it — `usermod -aG`, recorded, the
 * only change to an account the installer did not create). APACHE (owner ruling
 * E4): the host's account joins NO instance group — host_web_site starts the
 * instance's OWN backend httpd (dedalo-web@<i>, account dw_<i>, 127.0.0.1 —
 * production/web_backend.ts) after the rule copies it includes and before the
 * site that proxies to it. Both: Apache's modules
 * CHECKED and the exact enabling command TOLD (never enabled: owner — the run
 * stops, the operator enables them, `--resume` continues); the configuration
 * TESTED before the reload; a reload applies every pending change of the web
 * server's configuration, which the Review says next to the command (A18).
 *
 * THE CATCH-ALL (campaign 3 C3-30 — web/catch_all.ts), nginx: host_web_site
 * also writes the ONE host-wide catch-all site for ports 80/443 when the host
 * has none of the installer's yet (an instance on the standard ports only; a
 * port an operator's `default_server` holds is said so); later instances use
 * it as it is. Refcounted in the registry
 * (`catch_all`). It is the default by ORDER, never by `default_server`, so an
 * operator's default (Debian's own, installed with nginx) stays and never
 * clashes. Apache's vhosts guard their own name instead (web/apache.ts).
 *
 * CLAIMED IPv4 ADDRESSES (2026-10-16 — production/address_claims.ts): an
 * instance whose local CA lists IP addresses RE-RENDERS the catch-all with
 * every instance's claims (nginx; Apache: writes its one, a2ensite on Debian)
 * and records its claims in its registry entry; its --abort re-renders the
 * catch-all from the claims left (or removes it with the last user). The run
 * re-checks and renders against the registry AS IT IS when the step runs
 * (liveClaimCheck), never the preflight's frozen copy: another install that
 * claimed the address in between refuses this one — one address, one
 * instance, never last-writer-wins. The verify reads the catch-all too
 * (catchAllServes), so a resume never adopts a step stopped before it.
 */

import { dirname } from 'node:path';
import {
	acquireRunLock,
	type LockInfo,
	type LockMode,
	type LockNotes,
	releaseRunLock,
} from '../../run_files_core.ts';
import type {
	ExecCommand,
	HostCommand,
	HostCtx,
	HostPlanCtx,
	HostStepDefinition,
	WriteCommand,
} from '../contract.ts';
import { executeCommands, requestOf, succeeded } from '../execute.ts';
import { catchAllState, planBodyCaps } from '../facts.ts';
import type { HostFs } from '../fs.ts';
import { INSTALL_STATE_ROOT } from '../layout.ts';
import { binaryOf } from '../os_support.ts';
import { hostRefuse } from '../refuse.ts';
import { otherClaims, otherEntries, ownEntry, setMapOwner, updateEntry } from '../registry.ts';
import {
	APACHE_EMPTY_ROOT,
	apacheMediaRules,
	apacheModuleCommand,
	missingApacheModules,
	renderApacheSite,
} from '../web/apache.ts';
import { backendUnit, backendUser } from '../web/apache_backend.ts';
import {
	type AddressClaim,
	CATCH_ALL_STAMP,
	catchAllPath,
	catchAllServes,
	keptDefaults,
	type PortDefault,
	portDefaults,
	renderApacheCatchAll,
	renderNginxCatchAll,
} from '../web/catch_all.ts';
import { APACHE_MODULE_LINE, nginxSites } from '../web/clash.ts';
import {
	mapConfigHash,
	mapInclude,
	NGINX_MAP_INCLUDE,
	nginxRuleCopies,
	productionMediaRules,
	renderNginxSite,
	sameMapRules,
} from '../web/nginx.ts';
import { mediaGated, type SiteInput } from '../web/site.ts';
import {
	claimConflicts,
	claimsTold,
	loadedCatchAllPath,
	localCaCertificate,
	ownClaims,
	standardPorts,
} from './address_claims.ts';
import {
	configTest,
	exec,
	probe,
	probeOk,
	probeText,
	ran,
	reloadWeb,
	remember,
	sitePath,
	stampOf,
	verdictOf,
	webFlavor,
} from './common.ts';
import { identityOf } from './identity.ts';
import {
	assertBackendAccount,
	backendChecks,
	backendOf,
	backendRemovalCommands,
	backendSelinuxCommands,
	backendStartCommands,
	backendStopCommands,
	backendUserCommand,
	backendWrites,
	claimBackendPort,
	hasBackend,
	selinuxListings,
	writeBackendSecret,
} from './web_backend.ts';

/** The certificate the full site names. */
export function certificatePaths(ctx: HostPlanCtx): { fullchain: string; key: string } {
	if (ctx.answers.tls_mode === 'files')
		return { fullchain: ctx.answers.tls_cert_path, key: ctx.answers.tls_key_path };
	// The local CA's directory (host_tls): the generator writes these two names.
	if (ctx.answers.tls_mode === 'local_ca') return localCaCertificate(ctx.paths);
	const live = `/etc/letsencrypt/live/dedalo-${ctx.paths.instance}`;
	return { fullchain: `${live}/fullchain.pem`, key: `${live}/privkey.pem` };
}

/** The site's input for a stage (null cert = stage 1) — the site's and the backend's render. */
export function siteInputOf(ctx: HostPlanCtx, cert: SiteInput['cert']): SiteInput {
	return {
		paths: ctx.paths,
		answers: ctx.answers,
		stamp: stampOf(ctx),
		cert,
		acme: ctx.answers.tls_mode === 'letsencrypt',
		logDir: webFlavor(ctx).logDir,
		// ALWAYS the root-owned copies, whatever the media mode (RCY-058, RCX-245).
		mediaRules:
			ctx.facts.web.kind === 'nginx'
				? productionMediaRules(ctx.paths.instance)
				: apacheMediaRules(ruleCopyDir(ctx)),
		// The instance's own private/.env (a state frozen before the fact: the defaults).
		bodyCaps: planBodyCaps(ctx.facts),
	};
}

/** The site's text for a stage (null cert = stage 1). */
export function siteText(ctx: HostPlanCtx, cert: SiteInput['cert']): string {
	const input = siteInputOf(ctx, cert);
	return ctx.facts.web.kind === 'nginx'
		? renderNginxSite(input)
		: renderApacheSite(input, backendOf(ctx));
}

/**
 * The trade-off of a service group that is an EXISTING account's primary
 * group (owner decisions 2026-10-12 — accepted, told): the web user then
 * reads whatever that group can read. null: the instance's own group.
 */
export function sharedGroupLine(ctx: HostPlanCtx): string | null {
	const owner = identityOf(ctx).group.primaryOf;
	if (owner === null) return null;
	// Apache: the host's account joins no group — the instance's backend account does (E4)
	const user = hasBackend(ctx) ? backendUser(ctx.paths.instance) : webFlavor(ctx).user;
	return `${user} joins ${ctx.paths.group}, the primary group of ${owner}: it can then read whatever that group can read (a group of its own is recommended: --service-group)`;
}

/**
 * The web user joins the service group (unless it already is a member — run-time).
 * nginx only: Apache's host account reads no instance file (owner ruling E4).
 */
function groupCommands(ctx: HostPlanCtx): ExecCommand[] {
	return ctx.facts.web.kind === 'nginx' ? [groupCommand(ctx)] : [];
}

function groupCommand(ctx: HostPlanCtx): ExecCommand {
	const user = webFlavor(ctx).user;
	const shared = sharedGroupLine(ctx);
	return exec(
		ctx,
		'usermod',
		['-aG', ctx.paths.group, user],
		`let ${user} reach the socket, media and client (group ${ctx.paths.group})${shared === null ? '' : ` — ${shared}`}`,
	);
}

/** Apache's shared empty DocumentRoot (nothing is ever served from it). */
function apacheRootCommands(ctx: HostPlanCtx): HostCommand[] {
	if (ctx.facts.web.kind !== 'apache') return [];
	return [
		{
			kind: 'mkdir',
			path: APACHE_EMPTY_ROOT,
			mode: 0o755,
			owner: 'root',
			group: 'root',
			label: 'the empty DocumentRoot every Dédalo vhost points at',
		},
	];
}

/**
 * Debian's a2ensite (our site only) — AFTER the site file is written: a2ensite
 * refuses a site that does not exist yet ("ERROR: Site dedalo-<i> does not
 * exist!"), so it can never precede the write.
 */
function enableCommands(ctx: HostPlanCtx): HostCommand[] {
	if (ctx.facts.web.kind !== 'apache' || !webFlavor(ctx).enableWithA2ensite) return [];
	return [
		exec(ctx, 'a2ensite', [`dedalo-${ctx.paths.instance}`], 'enable this site (only this one)'),
	];
}

/** A site write (0644 root). */
function siteWrite(ctx: HostPlanCtx, content: string, label: string): HostCommand {
	return {
		kind: 'write',
		path: sitePath(ctx),
		mode: 0o644,
		owner: 'root',
		group: 'root',
		content,
		label,
	};
}

/** Stage 1's commands. */
export function httpCommands(ctx: HostPlanCtx): HostCommand[] {
	return [
		...groupCommands(ctx),
		...apacheRootCommands(ctx),
		siteWrite(ctx, siteText(ctx, null), 'the site file, stage 1 (HTTP challenge + redirect)'),
		...enableCommands(ctx),
		configTest(ctx),
		reloadWeb(ctx),
	];
}

/** The host-wide nginx media map include naming this instance's map copy (its ONE render). */
function mapIncludeWrite(ctx: HostPlanCtx): WriteCommand {
	return {
		kind: 'write',
		path: NGINX_MAP_INCLUDE,
		mode: 0o644,
		owner: 'root',
		group: 'root',
		content: mapInclude(ctx.paths.instance),
		label: 'the host-wide media map include',
	};
}

/** The nginx map include write, when this instance becomes the map's owner. */
function mapCommands(ctx: HostPlanCtx, owner: boolean): HostCommand[] {
	return owner ? [mapIncludeWrite(ctx)] : [];
}

/** The instance whose registry entry owns the host-wide nginx map (this one's included), or null. */
function mapOwnerOf(fs: HostFs, paths: HostPlanCtx['paths']): string | null {
	const entries = [ownEntry(fs, paths), ...otherEntries(fs, paths)];
	return entries.find((entry) => entry?.nginx_map_owner === true)?.instance ?? null;
}

/**
 * The map include `--refresh-units` must write before the site it re-renders
 * (review C7a #8): on nginx, when NO registry entry owns the host-wide map —
 * every instance installed with the gate off before RCY-058 never wrote it, and
 * the site now always includes the copies, whose OFF render uses the map's
 * variables — or when this instance owns it and the include is not its render
 * (a run killed after the flag, RCY-203). null: another instance's map is the
 * host's, or ours is in place. The caller records the ownership first.
 */
export function refreshMapClaim(ctx: HostPlanCtx, fs: HostFs): WriteCommand | null {
	if (ctx.facts.web.kind !== 'nginx') return null;
	const owner = mapOwnerOf(fs, ctx.paths);
	const write = mapIncludeWrite(ctx);
	if (owner === null) return write;
	return owner === ctx.paths.instance && fs.readText(write.path) !== write.content ? write : null;
}

/** The root-owned directory of this instance's media-rule copies (the row's web flavour). */
export function ruleCopyDir(ctx: HostPlanCtx): string {
	return webFlavor(ctx).rulesDir.replace('<i>', ctx.paths.instance);
}

/** The root-owned copies the site includes: nginx server scope + map, Apache the media rules. */
export function ruleCopyFiles(ctx: HostPlanCtx): string[] {
	if (ctx.facts.web.kind === 'nginx') {
		const copies = nginxRuleCopies(ctx.paths.instance);
		return [copies.server, copies.map];
	}
	return [apacheMediaRules(ruleCopyDir(ctx)).server];
}

/**
 * The engine's generated rules brought into root's configuration as ROOT'S OWN
 * RENDER (deploy/dedalo-media-rules.sh: byte-equal to this release's generator,
 * holes aside), root-owned under /etc/<web server>/dedalo/<i>/ — never the
 * instance-writable files included in place (web/nginx.ts, web/apache.ts
 * headers). ALWAYS, whatever the media mode (RCY-058): the site always includes
 * the copies, and turning the gate on is a copy refresh. Stage 2 runs after
 * host_first_boot, and a booted engine writes its rule file in every mode: with
 * the GATE ON an absent file is a boot that could not write it (an unmounted
 * media volume), never "no gate" — `--require-source` refuses it rather than
 * installing the OFF render, which would serve every unpublished file to
 * anyone (review C7a R3 #4). Gate off: the OFF render is what the engine writes.
 */
function ruleCopyCommands(ctx: HostPlanCtx): HostCommand[] {
	return [
		{
			kind: 'mkdir',
			path: dirname(ruleCopyDir(ctx)),
			mode: 0o755,
			owner: 'root',
			group: 'root',
			label: "the root-owned home of the instances' media-rule copies",
		},
		{
			kind: 'exec',
			argv: [...ruleCopyArgv(ctx), ...(mediaGated(ctx.answers) ? ['--require-source'] : [])],
			as: 'root',
			label: "render the engine's media rules as root's own copy (byte-equal to this release's)",
			mutates: true,
		},
	];
}

/**
 * The rule-copy script's argv: the media root and the media URL dir are ROOT
 * FACTS from the frozen plan (never read out of the generated file — RCY-194);
 * `--apache` for the Apache render. The refresh adds `--reload <bin> <service>`.
 */
function ruleCopyArgv(ctx: HostPlanCtx): string[] {
	return [
		`${ctx.paths.binDir}/dedalo-media-rules.sh`,
		'--source',
		ctx.paths.media,
		'--dest',
		ruleCopyDir(ctx),
		'--media-dir',
		ctx.paths.mediaDir,
		...(ctx.facts.web.kind === 'apache' ? ['--apache'] : []),
	];
}

/**
 * The copy-and-reload of the rules the web server serves: the installer's copy
 * argv plus `--reload <binary> <service>` (the script tests the configuration and
 * puts the previous copies back on a failed test). The `--refresh-units` verb
 * RUNS it (RCX-087) — on both web servers, whatever the mode (RCY-058).
 */
export function ruleRefreshArgv(ctx: HostPlanCtx): string[] {
	// --require-source: a refresh of a LIVE instance never renders OFF for an absent
	// generated file (a booted engine writes one in every mode) — it refuses, the
	// previous copies stay (review C7a round 2 #1: absent ⇒ no gate was fail-open).
	return [...ruleCopyArgv(ctx), '--require-source', ...ruleReloadArgs(ctx)];
}

/**
 * Who serves the copies, tested and reloaded: nginx itself; on Apache the
 * instance's OWN backend (owner ruling E4) — its httpd on its configuration,
 * its unit — never the host's Apache, which includes no instance file.
 */
function ruleReloadArgs(ctx: HostPlanCtx): string[] {
	if (!hasBackend(ctx)) return ['--reload', binaryOf(ctx.row, 'nginx'), webFlavor(ctx).service];
	const backend = webFlavor(ctx).backend as { httpd: string };
	return [
		'--reload',
		backend.httpd,
		backendUnit(ctx.paths.instance),
		'--config',
		backendOf(ctx).files.conf,
	];
}

/** The operator's refresh after the engine regenerated its rules (told on Done). */
export function ruleRefreshLine(ctx: HostPlanCtx): string {
	return `the media gate the web server serves is root's own COPY of the engine's rules (${ruleCopyDir(ctx)}): after changing the media access mode or the public qualities, refresh it as root — ${ruleRefreshArgv(ctx).join(' ')} (after an update, the update run says when the copy is stale and offers --refresh-units, which runs this)`;
}

/** The standard ports where an operator's `default_server` stays the default (told). */
export function keptPorts(
	ctx: HostPlanCtx,
	defaults: readonly PortDefault[] = ctx.facts.web.defaults,
): string[] {
	return keptDefaults(defaults);
}

/**
 * The default sites AS THEY ARE when the site step runs (campaign 3d C3d-F2):
 * a run that INSTALLS nginx froze none at its preflight — the package writes
 * its own default site (Debian: sites-enabled/default, `default_server` on
 * 80) at host_packages, after it — so they are read now, from the live
 * configuration dump. An nginx the preflight measured: its frozen facts.
 */
export async function siteDefaults(ctx: HostCtx): Promise<PortDefault[]> {
	const { web } = ctx.facts;
	if (web.kind !== 'nginx' || web.installed) return web.defaults;
	const dump = await probeText(
		ctx,
		probe(ctx, 'nginx', ['-T'], 'the default sites (configuration dump)'),
	);
	return portDefaults(nginxSites(dump));
}

/** A catch-all write (0644 root). */
function catchAllWrite(ctx: HostPlanCtx, content: string, label: string): HostCommand {
	return {
		kind: 'write',
		path: catchAllPath(webFlavor(ctx)),
		mode: 0o644,
		owner: 'root',
		group: 'root',
		content,
		label,
	};
}

/** Debian's a2ensite/a2dissite of the Apache catch-all (no command elsewhere). */
function catchAllSiteToggle(ctx: HostPlanCtx, verb: 'a2ensite' | 'a2dissite'): HostCommand[] {
	if (ctx.facts.web.kind !== 'apache' || !webFlavor(ctx).enableWithA2ensite) return [];
	const label =
		verb === 'a2ensite'
			? 'enable the catch-all (it answers a handshake that names no site)'
			: 'disable the catch-all';
	// a2dissite of a site already disabled exits 1: harmless for a removal (as the instance's).
	return [
		exec(ctx, verb, ['dedalo-00-default'], label, verb === 'a2dissite' ? { okExit: [0, 1] } : {}),
	];
}

/** The other instances' claims as the preflight froze them (the Review's render). */
function frozenClaims(ctx: HostPlanCtx): AddressClaim[] {
	return ctx.facts.web.claims ?? [];
}

/**
 * The host-wide catch-all site (web/catch_all.ts), never written over another
 * file at its path, on the standard ports only:
 *  - nginx: written when the host has none (facts); RE-RENDERED with every
 *    instance's claims (`others` + this one's) when this instance claims an
 *    address — never rewritten by one that claims none. `others`: the
 *    preflight's for the Review, the LIVE registry's when the step runs.
 *  - Apache: only when this instance claims an address (its certificate is
 *    the one a nameless handshake gets), enabled on Debian.
 */
export function catchAllCommands(
	ctx: HostPlanCtx,
	others: readonly AddressClaim[] = frozenClaims(ctx),
): HostCommand[] {
	const { web } = ctx.facts;
	if (!standardPorts(ctx.answers) || web.catchAll === 'foreign') return [];
	return web.kind === 'apache' ? apacheCatchAll(ctx) : nginxCatchAll(ctx, others);
}

/** Apache's catch-all: only with this instance's claims (enabled on Debian). */
function apacheCatchAll(ctx: HostPlanCtx): HostCommand[] {
	const own = ownClaims(ctx);
	const first = own[0];
	if (first === undefined) return [];
	const addresses = own.map((claim) => claim.address);
	return [
		catchAllWrite(
			ctx,
			renderApacheCatchAll(first, addresses),
			`the host-wide catch-all site (a handshake that names no site gets this instance's certificate: ${addresses.join(', ')})`,
		),
		...catchAllSiteToggle(ctx, 'a2ensite'),
	];
}

/** nginx's catch-all: written when absent; re-rendered with every claim when this instance claims. */
function nginxCatchAll(ctx: HostPlanCtx, others: readonly AddressClaim[]): HostCommand[] {
	const own = ownClaims(ctx);
	if (ctx.facts.web.catchAll === 'ours' && own.length === 0) return [];
	const claims = [...others, ...own];
	const reached =
		claims.length === 0
			? ''
			: `; the claimed addresses ${claims.map((claim) => claim.address).join(', ')} reach their instance`;
	return [
		catchAllWrite(
			ctx,
			renderNginxCatchAll(claims, webFlavor(ctx).logDir),
			`the host-wide catch-all site (a name no site declares reaches no instance${reached})`,
		),
	];
}

/** Does this instance use the catch-all once its site is in place? */
function usesCatchAll(ctx: HostPlanCtx): boolean {
	if (ctx.facts.web.kind === 'apache') return catchAllCommands(ctx).length > 0;
	return ctx.facts.web.catchAll === 'ours' || catchAllCommands(ctx).length > 0;
}

/** What the operator is told about the default site of the standard ports (`defaults`: siteDefaults). */
export function catchAllTold(
	ctx: HostPlanCtx,
	defaults: readonly PortDefault[] = ctx.facts.web.defaults,
): string[] {
	if (ctx.facts.web.kind !== 'nginx' || !standardPorts(ctx.answers)) return [];
	const path = catchAllPath(webFlavor(ctx));
	if (ctx.facts.web.catchAll === 'foreign') {
		return [
			`${path} exists and is not the installer's: no catch-all site was written — a name no site declares reaches whatever site the web server loads first`,
		];
	}
	return keptPorts(ctx, defaults).map((port) => {
		const file = defaults.find((item) => item.port === port)?.file ?? 'another file';
		return `port ${port}: the default site stays yours (${file}, default_server) — a name no site declares reaches it, never an instance`;
	});
}

/**
 * The Review's default-site note of a run that INSTALLS nginx (campaign 3e E5):
 * the package's own `default_server` (os row `packageDefault`) does not exist
 * yet to be measured, so the note host_web_site tells after the run — the same
 * words (catchAllTold) — is said BEFORE `yes`, from what the package installs.
 * nginx already installed: [] (host_web_site measures and tells it).
 */
export function plannedDefaultTold(ctx: HostPlanCtx): string[] {
	const { web } = ctx.facts;
	const shipped = webFlavor(ctx).packageDefault;
	if (web.kind !== 'nginx' || web.installed || shipped === undefined) return [];
	return catchAllTold(ctx, [shipped]);
}

/**
 * Stage 2's commands (`mapOwner`: this instance's map is the host's;
 * `others`: the other instances' claims — both decided at run time).
 */
export function siteCommands(
	ctx: HostPlanCtx,
	mapOwner = ctx.facts.web.kind === 'nginx',
	others: readonly AddressClaim[] = frozenClaims(ctx),
): HostCommand[] {
	return [...siteCopyPhase(ctx), ...siteWritePhase(ctx, mapOwner, others)];
}

/**
 * Stage 2, first phase: nginx's group; Apache's empty root; the rule copies;
 * Apache's own backend (its account, SELinux labels, configuration, unit —
 * started on the copies it includes, before the site proxies to it). `listings`:
 * the host's local SELinux rules (run time; the Review lists every label).
 */
function siteCopyPhase(
	ctx: HostPlanCtx,
	listings: { ports: string; fcontexts: string } = { ports: '', fcontexts: '' },
): HostCommand[] {
	return [
		...groupCommands(ctx),
		...apacheRootCommands(ctx),
		...ruleCopyCommands(ctx),
		...(hasBackend(ctx)
			? [
					backendUserCommand(ctx),
					...backendSelinuxCommands(ctx, listings.ports, listings.fcontexts),
					...backendWrites(ctx, siteInputOf(ctx, certificatePaths(ctx))),
					...backendStartCommands(ctx),
				]
			: []),
	];
}

/** Stage 2, second phase: the map include, the site, the catch-all, test, reload. */
function siteWritePhase(
	ctx: HostPlanCtx,
	mapOwner: boolean,
	others: readonly AddressClaim[],
): HostCommand[] {
	return [
		...mapCommands(ctx, mapOwner),
		siteWrite(
			ctx,
			siteText(ctx, certificatePaths(ctx)),
			'the site file (HTTPS, media gate, client)',
		),
		...enableCommands(ctx),
		...catchAllCommands(ctx, others),
		configTest(ctx),
		reloadWeb(ctx),
	];
}

/**
 * The other instances' claims AS THE REGISTRY HOLDS THEM NOW — re-checked
 * against this instance's (claimConflicts, the Review's own words): an
 * install that claimed one of these addresses after this run's Review (or,
 * on Apache, any address) refuses this run before anything is written; the
 * catch-all is then rendered from these, so a claim made since the Review is
 * never dropped.
 */
export function liveClaimCheck(ctx: HostCtx): AddressClaim[] {
	const others = otherClaims(ctx.fs, ctx.paths);
	const conflicts = claimConflicts(ctx, others);
	if (conflicts.length > 0) {
		hostRefuse(
			'install.state_conflict',
			`${conflicts.join('; ')} (claimed by another install after this run's Review — nothing of the site was written; abort one of the two installs with --abort)`,
		);
	}
	return others;
}

/**
 * The context with the catch-all file AS IT IS NOW (RDA-726) — under the web
 * lock, like the claims: another install's --abort may have removed it since the
 * preflight (the last user takes it away), and a step that trusted the frozen
 * 'ours' left the host without one, a nameless request reaching an instance.
 */
function withLiveCatchAll(ctx: HostCtx): HostCtx {
	const catchAll = catchAllState(ctx.fs, ctx.row, ctx.facts.web.kind);
	if (catchAll === 'foreign' && ctx.facts.web.catchAll !== 'foreign' && ownClaims(ctx).length > 0)
		hostRefuse(
			'install.state_conflict',
			`${catchAllPath(webFlavor(ctx))} is not the installer's any more (it was replaced after this run's Review), and the installer's catch-all is what picks the certificate by address — move that file away, then run the installer with --resume; nothing of the site was written`,
		);
	return { ...ctx, facts: { ...ctx.facts, web: { ...ctx.facts.web, catchAll } } };
}

/** Apache's modules: checked, the enabling command TOLD — never enabled (owner). */
async function assertApacheModules(ctx: HostCtx): Promise<void> {
	if (ctx.facts.web.kind !== 'apache') return;
	const query = probe(ctx, 'apache-query', ['-M'], 'loaded modules');
	const result = await ctx.runner.run(requestOf(query, ctx));
	if (!succeeded(query, result)) {
		// A failed listing is no evidence of absent modules: say what failed.
		hostRefuse(
			'install.step_failed',
			`listing Apache's modules failed (\`${query.argv.join(' ')}\`, exit ${result.exitCode}) — fix the Apache configuration, then run the installer with --resume`,
		);
	}
	const loaded = [...result.stdout.matchAll(APACHE_MODULE_LINE)].map((m) => m[1] as string);
	const missing = missingApacheModules(loaded);
	if (missing.length > 0) {
		hostRefuse(
			'install.state_conflict',
			`Apache lacks the modules ${missing.join(', ')} — enabling modules is the system administrator's: ${apacheModuleCommand(missing, webFlavor(ctx).enableWithA2ensite)}; then run the installer with --resume`,
		);
	}
}

/** Is the web user already in the instance group? */
async function inGroup(ctx: HostCtx): Promise<boolean> {
	const line = await probeText(
		ctx,
		probe(ctx, 'getent', ['group', ctx.paths.group], 'group members'),
	);
	const members = (line.trim().split(':')[3] ?? '').split(',');
	return members.includes(webFlavor(ctx).user);
}

/** Drop the group command when the membership is already there (it was ours or not — recorded). */
async function withoutDoneGroup(ctx: HostCtx, commands: HostCommand[]): Promise<HostCommand[]> {
	if (groupCommands(ctx).length === 0 || !(await inGroup(ctx))) return commands;
	return commands.slice(1);
}

/**
 * The nginx media map (F1/B6): ONE include host-wide. The first nginx instance
 * owns it (the map is included whatever the mode — RCY-058); a later one is
 * refused when its map copy's RULES differ from the included copy
 * (assertSameMap, after the copy is rendered).
 */
function mapOwnerNeeded(ctx: HostCtx): boolean {
	if (ctx.facts.web.kind !== 'nginx') return false;
	return !otherEntries(ctx.fs, ctx.paths).some((entry) => entry.nginx_map_owner);
}

/** A value copied out of a file into a message: printable ASCII only, bounded (RCX-246). */
function printable(value: string | null, fallback: string): string {
	if (value === null) return fallback;
	return /^[\x21-\x7e]{1,128}$/.test(value) ? value : '(unprintable)';
}

/**
 * Refuse when the included map (the owner's copy) and this instance's copy
 * serve different rules — compared as text, never by the config-hash comment
 * alone (RCX-248). BOTH ARE ROOT'S OWN RENDERS (deploy/dedalo-media-rules.sh
 * rendered ours a moment ago), so no service-user file is read here (RCY-202):
 * the comparison judges the copies nginx will actually include.
 */
function assertSameMap(ctx: HostCtx): void {
	if (ctx.facts.web.kind !== 'nginx') return;
	const owner = otherEntries(ctx.fs, ctx.paths).find((entry) => entry.nginx_map_owner);
	if (owner === undefined) return;
	const theirText = ctx.fs.readText(nginxRuleCopies(owner.instance).map);
	const ourText = ctx.fs.readText(nginxRuleCopies(ctx.paths.instance).map);
	if (sameMapRules(theirText, ourText)) return;
	const theirs = printable(mapConfigHash(theirText), 'missing');
	const ours = printable(mapConfigHash(ourText), 'missing');
	hostRefuse(
		'install.state_conflict',
		`the nginx media map of instance ${owner.instance} (config-hash ${theirs}) differs from this one's (${ours}) — same-host instances must run the same release and the same media URL (the map's variables are global to nginx); nothing of the site was written`,
	);
}

/**
 * With a claim on the standard ports: the installer's catch-all serves every
 * claimed address with this instance's certificate (catchAllServes) — and, on
 * Debian Apache, is enabled. Without it a step stopped between the site write
 * and the catch-all write would be ADOPTED by a resume, the address unserved.
 */
function catchAllClaimCheck(ctx: HostCtx): [boolean, string][] {
	const own = ownClaims(ctx);
	if (own.length === 0 || !standardPorts(ctx.answers)) return [];
	const path = catchAllPath(webFlavor(ctx));
	const kind = ctx.facts.web.kind;
	const served = catchAllServes(kind, ctx.fs.readText(path) ?? '', own);
	const enabled = kind !== 'apache' || ctx.fs.exists(loadedCatchAllPath(ctx));
	return [
		[
			served && enabled,
			`${path} does not serve ${own.map((claim) => claim.address).join(', ')} with this instance's certificate`,
		],
	];
}

/** An instance recorded as using the installer's catch-all: the file is there, and the installer's (RDA-726). */
function catchAllUseCheck(ctx: HostCtx): [boolean, string][] {
	if (ownEntry(ctx.fs, ctx.paths)?.catch_all !== true) return [];
	return [
		[
			catchAllState(ctx.fs, ctx.row, ctx.facts.web.kind) === 'ours',
			`${catchAllPath(webFlavor(ctx))} is missing or not the installer's — a request that names no site would reach an instance`,
		],
	];
}

/** After a reload: the configuration test passes and our file is the render (`extra`: more checks). */
async function siteVerdict(
	ctx: HostCtx,
	text: string,
	copies = false,
	extra: readonly [boolean, string][] = [],
) {
	return verdictOf(
		[
			[ctx.fs.readText(sitePath(ctx)) === text, `${sitePath(ctx)} differs from its render`],
			...extra,
			[
				!copies || ruleCopyFiles(ctx).every((path) => ctx.fs.exists(path)),
				`the root-owned media-rule copies are missing in ${ruleCopyDir(ctx)}`,
			],
			...(copies && hasBackend(ctx)
				? await backendChecks(ctx, siteInputOf(ctx, certificatePaths(ctx)))
				: []),
			[await probeOk(ctx, configTest(ctx)), 'the web server configuration test fails'],
		],
		`${sitePath(ctx)} in place, configuration valid`,
	);
}

/**
 * Record what the site work is about to create — BEFORE it runs, so a failed
 * step still leaves --abort a complete list: the site file (host_preflight
 * refused an existing one, so it is this install's), the empty DocumentRoot,
 * the group membership when the web user is not a member yet.
 */
function recordWeb(ctx: HostCtx, member: boolean, stage: 'http' | 'site'): void {
	ctx.created.web_group_member ||= groupCommands(ctx).length > 0 && !member;
	remember(ctx.created.site_files, sitePath(ctx));
	if (ctx.facts.web.kind === 'apache') rememberNewDir(ctx, APACHE_EMPTY_ROOT);
	if (stage === 'site') recordRuleCopies(ctx);
}

/**
 * This instance's claimed addresses and its use of the catch-all into its
 * registry entry — BEFORE the catch-all names them, so an --abort of a run
 * that stops after the write (an error, or a killed process the snapshot
 * never restored) still knows to re-render it without them, and the refcount
 * counts this instance (catchAllRemoval; a catch-all put back to absent is
 * never the installer's, so a recorded use removes nothing).
 */
function recordClaims(ctx: HostCtx): void {
	const claims = ownClaims(ctx);
	updateEntry(ctx.fs, ctx.paths, {
		addresses: claims.map((claim) => claim.address),
		...(claims.length === 0 ? {} : { certificate: localCaCertificate(ctx.paths) }),
		...(usesCatchAll(ctx) ? { catch_all: true } : {}),
	});
}

/** The rule-copy directories this install created, once empty (a live abort keeps the identity step's). */
function removeRuleDirs(ctx: HostCtx): void {
	for (const dir of [ruleCopyDir(ctx), dirname(ruleCopyDir(ctx))])
		if (ctx.created.dirs.includes(dir)) ctx.fs.rmdirIfEmpty(dir);
}

/** A directory this run is about to create (absent now). */
function rememberNewDir(ctx: HostCtx, dir: string): void {
	if (!ctx.fs.exists(dir)) remember(ctx.created.dirs, dir);
}

/** The root-owned rule copies and their directories. */
function recordRuleCopies(ctx: HostCtx): void {
	rememberNewDir(ctx, dirname(ruleCopyDir(ctx)));
	rememberNewDir(ctx, ruleCopyDir(ctx));
	for (const path of ruleCopyFiles(ctx)) remember(ctx.created.site_files, path);
}

/** A file's bytes before the work (null: absent). */
interface Snapshot {
	path: string;
	before: string | null;
}

/** Put every written file back as it was (or remove it); Debian Apache: disable a new site. */
async function restoreSnapshot(ctx: HostCtx, snapshot: readonly Snapshot[]): Promise<void> {
	for (const { path, before } of snapshot) {
		if (before === null) ctx.fs.remove(path);
		else ctx.fs.write(path, before, 0o644, 'root', 'root');
	}
	await executeCommands(
		[
			...catchAllUndo(ctx, snapshot),
			...backendUndo(ctx, snapshot),
			...siteEnableUndo(ctx, snapshot),
		],
		ctx,
	);
}

/** Was `path` written FIRST by this run (absent before it)? */
function firstWritten(snapshot: readonly Snapshot[], path: string): boolean {
	return snapshot.some((item) => item.path === path && item.before === null);
}

/** A catch-all this run wrote first: disabled again (Debian's a2ensite). */
function catchAllUndo(ctx: HostCtx, snapshot: readonly Snapshot[]): HostCommand[] {
	return firstWritten(snapshot, catchAllPath(webFlavor(ctx)))
		? catchAllSiteToggle(ctx, 'a2dissite')
		: [];
}

/** A backend whose configuration this run wrote first (none before): stopped again. */
function backendUndo(ctx: HostCtx, snapshot: readonly Snapshot[]): HostCommand[] {
	return hasBackend(ctx) && firstWritten(snapshot, backendOf(ctx).files.conf)
		? backendStopCommands(ctx)
		: [];
}

/** A site this run wrote first and enabled (a2ensite): disabled again. */
function siteEnableUndo(ctx: HostCtx, snapshot: readonly Snapshot[]): HostCommand[] {
	if (!firstWritten(snapshot, sitePath(ctx)) || enableCommands(ctx).length === 0) return [];
	return [
		exec(ctx, 'a2dissite', [`dedalo-${ctx.paths.instance}`], 'disable this site', {
			okExit: [0, 1],
		}),
	];
}

/**
 * Apply the site commands, phase by phase (`check` runs between them). Any
 * failure (the configuration test above all) puts the files back as they were
 * before the step — every file a phase writes, the rule copies the script
 * renders included (RCY-205: a copy nginx -t refuses must not stay included) —
 * so the host's web server is never left with a configuration it would refuse
 * at its next reload; then refuses.
 */
async function applySite(
	ctx: HostCtx,
	phases: readonly (readonly HostCommand[])[],
	check: () => void = () => {},
): Promise<void> {
	const written = phases
		.flat()
		.filter((command) => command.kind === 'write')
		.map((command) => command.path);
	const copies = phases.flat().some((command) => command.kind === 'exec' && isRuleCopy(command))
		? ruleCopyFiles(ctx)
		: [];
	const snapshot: Snapshot[] = [...new Set([...copies, ...written])].map((path) => ({
		path,
		before: ctx.fs.readText(path),
	}));
	try {
		for (const [index, phase] of phases.entries()) {
			if (index > 0) check();
			await executeCommands(phase, ctx);
		}
	} catch (error) {
		await restoreSnapshot(ctx, snapshot);
		throw error;
	}
}

/** The rule-copy script's run. */
function isRuleCopy(command: ExecCommand): boolean {
	return command.argv[0]?.endsWith('/dedalo-media-rules.sh') === true;
}

/**
 * THE HOST-WIDE WEB LOCK (RCY-209): the claim check, the catch-all render, the
 * map ownership and the registry updates of two installs (or an install and an
 * --abort) on one host are one critical section — a check-then-act across them
 * let two installs claim one address or overwrite each other's catch-all. Held
 * from the registry read through the registry update; waits for a live holder
 * (at most WEB_LOCK_WAIT_MS), reclaims a dead one.
 */
export const WEB_LOCK_WAIT_MS = 300_000;

/**
 * The lock's directory. `web-lock`: a hyphen no instance name can spell
 * (INSTANCE_PATTERN), so this host-wide dir never shares
 * /var/lib/dedalo-install/<i> with an instance (RCX-241).
 */
export const WEB_LOCK_DIR = `${INSTALL_STATE_ROOT}/web-lock`;

/** One attempt at the host-wide web lock (a dead holder reclaimed and said). */
function tryHostWebLock(fs: HostFs, notes: LockNotes, mode: LockMode) {
	fs.mkdir(WEB_LOCK_DIR, 0o700, 'root', 'root');
	return acquireRunLock(mode, notes, fs.real(WEB_LOCK_DIR));
}

/** A live holder kept the lock: refused, `then` saying what to do. */
function webLockRefusal(holder: LockInfo, then: string): never {
	return hostRefuse(
		'install.state_conflict',
		`another install holds the host-wide web lock (pid ${holder.pid}, since ${holder.started_at}) — ${then}`,
	);
}

async function withHostWebLock<T>(ctx: HostCtx, work: () => Promise<T>): Promise<T> {
	const notes = {
		note: (line: string) => ctx.say(`  ${line}`),
		warn: (line: string) => ctx.warn(`  ⚠ ${line}`),
	};
	const started = ctx.now();
	for (;;) {
		const lock = tryHostWebLock(ctx.fs, notes, 'fresh');
		if (lock.ok) break;
		if (ctx.now() - started > WEB_LOCK_WAIT_MS)
			webLockRefusal(lock.holder, 'let it finish, then run the installer with --resume');
		await ctx.sleep(500);
	}
	try {
		return await work();
	} finally {
		releaseRunLock(ctx.fs.real(WEB_LOCK_DIR));
	}
}

/**
 * The same lock for `--refresh-units` (a synchronous root command): it never
 * waits — a live holder refuses before the verb writes anything of the site.
 */
export function withHostWebLockNow<T>(fs: HostFs, notes: LockNotes, work: () => T): T {
	const lock = tryHostWebLock(fs, notes, 'refresh_units');
	if (!lock.ok)
		webLockRefusal(lock.holder, 'nothing was re-rendered; run --refresh-units again when it ends');
	try {
		return work();
	} finally {
		releaseRunLock(fs.real(WEB_LOCK_DIR));
	}
}

/** Is this instance the LAST user of the installer's own catch-all (its registry entry released)? */
function lastCatchAllUser(ctx: HostCtx): boolean {
	if (ownEntry(ctx.fs, ctx.paths)?.catch_all !== true) return false;
	updateEntry(ctx.fs, ctx.paths, { catch_all: false });
	if (otherEntries(ctx.fs, ctx.paths).some((entry) => entry.catch_all)) return false;
	const text = ctx.fs.readText(catchAllPath(webFlavor(ctx))) ?? '';
	return text.startsWith(`${CATCH_ALL_STAMP}\n`);
}

/**
 * The catch-all's removal: only when this instance used it, no other
 * instance's entry still does, and the file is the installer's own. Not the
 * last user but a claimant (nginx): re-rendered from the claims left — this
 * instance's addresses no longer reach anything.
 */
export function catchAllRemoval(ctx: HostCtx): HostCommand[] {
	const claimed = releaseClaims(ctx);
	if (lastCatchAllUser(ctx)) {
		return [
			...catchAllSiteToggle(ctx, 'a2dissite'),
			{
				kind: 'remove',
				path: catchAllPath(webFlavor(ctx)),
				label: 'the host-wide catch-all site (no instance uses it any more)',
			},
		];
	}
	return claimed ? catchAllWithoutOwn(ctx) : [];
}

/** Empty this instance's claims in its entry; answers whether it had any. */
function releaseClaims(ctx: HostCtx): boolean {
	const claimed = (ownEntry(ctx.fs, ctx.paths)?.addresses ?? []).length > 0;
	if (claimed) updateEntry(ctx.fs, ctx.paths, { addresses: [] });
	return claimed;
}

/** nginx's catch-all (the installer's own) re-rendered from the OTHER instances' claims. */
function catchAllWithoutOwn(ctx: HostCtx): HostCommand[] {
	const text = ctx.fs.readText(catchAllPath(webFlavor(ctx))) ?? '';
	if (ctx.facts.web.kind !== 'nginx' || !text.startsWith(`${CATCH_ALL_STAMP}\n`)) return [];
	return [
		catchAllWrite(
			ctx,
			renderNginxCatchAll(otherClaims(ctx.fs, ctx.paths), webFlavor(ctx).logDir),
			`the host-wide catch-all site, without instance ${ctx.paths.instance}'s addresses`,
		),
	];
}

/**
 * The site's removal: a2dissite (Debian Apache), the map handover, our files, the
 * catch-all, test, reload — only the last two when an earlier --abort stopped there.
 */
function siteRemoval(
	ctx: HostCtx,
	files: readonly string[],
	catchAll: HostCommand[],
): HostCommand[] {
	if (ctx.created.web_reload_owed !== true) return [];
	const disable =
		webFlavor(ctx).enableWithA2ensite && files.includes(sitePath(ctx))
			? [
					exec(ctx, 'a2dissite', [`dedalo-${ctx.paths.instance}`], 'disable this site', {
						okExit: [0, 1],
					}),
				]
			: [];
	return [
		...disable,
		...mapHandover(ctx),
		...files.map((path): HostCommand => ({ kind: 'remove', path, label: `remove ${path}` })),
		...catchAll,
		configTest(ctx),
		reloadWeb(ctx),
	];
}

/**
 * gpasswd's exit when the user is NOT a member of the group (already out: an
 * earlier --abort, or by hand) — a harmless outcome for a removal, here and in
 * multi_instance.md's manual removal list (step 9).
 */
export const GPASSWD_NOT_A_MEMBER = 3;

/** The web user leaves the instance group — even when a failed step already put the files back. */
function groupRemoval(ctx: HostCtx): HostCommand[] {
	if (!ctx.created.web_group_member) return [];
	return [
		exec(
			ctx,
			'gpasswd',
			['-d', webFlavor(ctx).user, ctx.paths.group],
			'remove the web user from the instance group',
			{ okExit: [0, GPASSWD_NOT_A_MEMBER] },
		),
	];
}

/** Undo the site: remove our files (+ a2dissite), hand the map over or remove it, test, reload; the group. */
async function undoSite(ctx: HostCtx): Promise<string> {
	const files = ctx.created.site_files.filter((path) => ctx.fs.exists(path));
	let reloaded = false;
	const catchAll = await withHostWebLock(ctx, async () => {
		const removal = catchAllRemoval(ctx);
		// Owed from before the first removal until the reload: once the files are gone,
		// nothing else tells the next --abort the server still serves them from memory.
		ctx.created.web_reload_owed ||= files.length > 0 || removal.length > 0;
		ctx.save();
		await executeCommands(siteRemoval(ctx, files, removal), ctx);
		reloaded = ctx.created.web_reload_owed;
		ctx.created.web_reload_owed = false;
		return removal;
	});
	await executeCommands(groupRemoval(ctx), ctx);
	ctx.created.web_group_member = false;
	await executeCommands(backendRemovalCommands(ctx), ctx);
	ctx.created.web_backend_user = false;
	ctx.created.web_backend_port_label = false;
	removeRuleDirs(ctx);
	if (files.length === 0 && catchAll.length === 0)
		return reloaded
			? `no site file left to remove, ${webFlavor(ctx).service} reloaded (an earlier --abort stopped before it)`
			: 'no site file left to remove';
	return `${files.join(', ')} removed, ${webFlavor(ctx).service} reloaded`;
}

/** The map include: pointed at another gated instance's map, or removed with the last one. */
function mapHandover(ctx: HostCtx): HostCommand[] {
	// The registry flag (recorded BEFORE the include is written — RCY-203), or the
	// include itself naming this instance (a run killed between the two).
	const named = ctx.fs.readText(NGINX_MAP_INCLUDE) === mapInclude(ctx.paths.instance);
	if (ownEntry(ctx.fs, ctx.paths)?.nginx_map_owner !== true && !named) return [];
	updateEntry(ctx.fs, ctx.paths, { nginx_map_owner: false });
	const heir = otherEntries(ctx.fs, ctx.paths).find((entry) =>
		ctx.fs.exists(nginxRuleCopies(entry.instance).map),
	);
	if (heir === undefined) {
		return [{ kind: 'remove', path: NGINX_MAP_INCLUDE, label: 'the host-wide media map include' }];
	}
	setMapOwner(ctx.fs, ctx.paths.registryDir, heir.instance);
	return [
		{
			kind: 'write',
			path: NGINX_MAP_INCLUDE,
			mode: 0o644,
			owner: 'root',
			group: 'root',
			content: mapInclude(heir.instance),
			label: `the media map include, now instance ${heir.instance}'s`,
		},
	];
}

/**
 * Apache: what the backend work is about to create — BEFORE it runs, so a
 * failed step still leaves --abort a complete list: the account (judged first:
 * an existing dw_<i> that is not this instance's refuses), the SELinux port
 * label and runtime-dir rule. Answers the host's local SELinux listings.
 */
async function recordBackend(ctx: HostCtx): Promise<{ ports: string; fcontexts: string }> {
	const none = { ports: '', fcontexts: '' };
	if (!hasBackend(ctx)) return none;
	const exists = await assertBackendAccount(ctx);
	ctx.created.web_backend_user ||= !exists;
	const listings = await selinuxListings(ctx);
	for (const command of backendSelinuxCommands(ctx, listings.ports, listings.fcontexts)) {
		if (command.argv[1] === 'port') ctx.created.web_backend_port_label = true;
		else remember(ctx.created.selinux_fcontexts, command.argv.at(-1) as string);
	}
	return listings;
}

export const host_web_http: HostStepDefinition = {
	id: 'host_web_http',
	privilege: 'root',
	kind: 'action',
	needs: [],
	label: () => "web: the plain-HTTP site for the Let's Encrypt challenge",
	commands: httpCommands,
	verify: async (ctx) => {
		const text = ctx.fs.readText(sitePath(ctx));
		// Stage 2 written later also satisfies stage 1 (it keeps the challenge server).
		return text === siteText(ctx, null) || text === siteText(ctx, certificatePaths(ctx))
			? siteVerdict(ctx, text)
			: { ok: false, detail: `${sitePath(ctx)} is not the stage-1 render` };
	},
	run: async (ctx) => {
		await assertApacheModules(ctx);
		const member = groupCommands(ctx).length === 0 || (await inGroup(ctx));
		recordWeb(ctx, member, 'http');
		ctx.save();
		await applySite(ctx, [await withoutDoneGroup(ctx, httpCommands(ctx))]);
		return ran(`${sitePath(ctx)} (stage 1) — ${webFlavor(ctx).service} reloaded`, {
			told: [sharedGroupLine(ctx)].filter((line): line is string => line !== null),
		});
	},
	undo: undoSite,
};

export const host_web_site: HostStepDefinition = {
	id: 'host_web_site',
	privilege: 'root',
	kind: 'action',
	needs: [],
	label: (plan) =>
		`web: the site of ${String(plan.answers.server_name)} (HTTPS, media gate, client)`,
	commands: (ctx) => siteCommands(ctx),
	verify: async (ctx) =>
		siteVerdict(ctx, siteText(ctx, certificatePaths(ctx)), true, [
			...catchAllClaimCheck(ctx),
			...catchAllUseCheck(ctx),
		]),
	run: async (planned) => {
		let ctx = planned;
		await assertApacheModules(ctx);
		const member = groupCommands(ctx).length === 0 || (await inGroup(ctx));
		recordWeb(ctx, member, 'site');
		const listings = await recordBackend(ctx);
		ctx.save();
		await withHostWebLock(ctx, async () => {
			const others = liveClaimCheck(ctx);
			ctx = withLiveCatchAll(ctx);
			if (hasBackend(ctx)) claimBackendPort(ctx, ctx.fs);
			const owner = mapOwnerNeeded(ctx);
			// Review C7a R3 #12: a failure gives back only an ownership THIS run took — a
			// resumed run of an instance that already owned the map (its include restored
			// to the bytes naming it) keeps it, or the host is left with an owner-less include.
			const wasOwner = ownEntry(ctx.fs, ctx.paths)?.nginx_map_owner === true;
			recordClaims(ctx);
			// RCY-203: the ownership recorded BEFORE the include is written, as the claims are.
			if (owner) updateEntry(ctx.fs, ctx.paths, { nginx_map_owner: true });
			ctx.save();
			try {
				if (hasBackend(ctx)) writeBackendSecret(ctx, ctx.fs);
				await applySite(
					ctx,
					[
						await withoutDoneGroup(ctx, siteCopyPhase(ctx, listings)),
						siteWritePhase(ctx, owner, others),
					],
					() => assertSameMap(ctx),
				);
			} catch (error) {
				if (owner) updateEntry(ctx.fs, ctx.paths, { nginx_map_owner: wasOwner });
				throw error;
			}
			updateEntry(ctx.fs, ctx.paths, { catch_all: usesCatchAll(ctx) });
		});
		return ran(`${sitePath(ctx)} — ${webFlavor(ctx).service} reloaded`, {
			told: [
				ruleRefreshLine(ctx),
				...[sharedGroupLine(ctx)].filter((line): line is string => line !== null),
				...catchAllTold(ctx, await siteDefaults(ctx)),
				...claimsTold(ctx),
			],
		});
	},
	undo: undoSite,
};
