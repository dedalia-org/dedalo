/**
 * THE ONE SUPPORTED PATH FOR A RAISED BODY CAP (owner ruling 2026-12-06 #1) —
 * the `--refresh-units` half that follows the instance's own `private/.env`.
 *
 * The web server's request-body limits, the server drop-in's
 * `DEDALO_PROXY_BODY_LIMITS` record and the install record's frozen `bodyCaps`
 * fact are ONE derivation of the engine caps (`SERVER_MAX_JSON_BODY_AUTH_BYTES`,
 * `SERVER_MAX_BODY_BYTES` — src/core/api/proxy_body_limits.ts). The preflight
 * froze the caps the instance had at install; an operator who raises one later
 * runs the refresh, which here:
 *
 *   1. re-gathers the caps from the instance's `private/.env` (read as
 *      untrusted: the service user writes it). NO file yet = the defaults; a
 *      file that is THERE but cannot be read as one (a symlink, not a regular
 *      file, past ENV_READ_MAX_BYTES, unreadable) or does not parse REFUSES
 *      before any write — never read as the defaults, which would silently
 *      lower a raised cap on the site, the drop-in and the record (review of
 *      61fbefb4c6 #4);
 *   2. THE SITE'S ONE MAINTENANCE DOOR (RCY-060/207): whenever the instance's
 *      site file differs from THIS release's render from those caps — moved
 *      caps, or an earlier release's render (a security fix to the renderer: the
 *      symlink policy, the rate zones, the media include, the page routed to the
 *      engine) — re-renders it, only over a file whose first line is this plan's
 *      stamp (anything else is not the installer's: refused before any write),
 *      tests the web server's configuration (nginx -t / apachectl configtest, as
 *      root) and on failure RESTORES the previous bytes and refuses; else
 *      reloads it. So the drop-in's DEDALO_PROXY_BODY_LIMITS record is written
 *      only beside a site that IS its render — a pre-beta.10 site with its old
 *      300 MB limit no longer sits under a 9 MiB record. On an nginx host whose
 *      registry names NO map owner (every instance installed with the gate off
 *      before RCY-058), the door also writes the host-wide media map include the
 *      site's rule copies need — ownership recorded first, put back with the
 *      site on a failed test (web.ts refreshMapClaim, review C7a #8). All of it
 *      under the host-wide web lock (web.ts withHostWebLockNow, RCY-209);
 *   3. the drop-ins are then rendered from the same caps by the refresh itself
 *      (units_refresh.ts: one ctx), so the record line and the site agree;
 *   4. last, the caps are written into the install record (state.json
 *      `preflight.host.facts.bodyCaps`): a later refresh, a sibling's template
 *      decision and the host steps' verify all render what is now on disk —
 *      with the digests a later `--resume` is held to (record_facts.ts, RDA-086),
 *      re-frozen on every refresh: it brought the files to this release's render.
 *
 * A site already equal to its render is not touched (no write, no reload) — unless a reload
 * is OWED (registry.ts reload_owed): the Apache proxy secret was written again (the site only
 * includes it, RDA-275), or a refresh stopped between its write and the reload (RDA-342). The
 * mark is made before the first write and removed only after the reload. The engine reads
 * the new record at its next start — the maintenance check_config card compares
 * the record it started with against the caps it enforces, so it clears after
 * the restart the refresh's report names.
 */

import type { EngineBodyCaps } from '../../../api/proxy_body_limits.ts';
import { DEFAULT_BODY_CAPS } from '../../../api/proxy_body_limits.ts';
import { readStateFile, writeStateFile } from '../../run_files_core.ts';
import type { HostPlanCtx } from '../contract.ts';
import { ENV_READ_MAX_BYTES, planBodyCaps } from '../facts.ts';
import type { HostFs } from '../fs.ts';
import { INSTALL_STATE_ROOT } from '../layout.ts';
import { hostRefuse } from '../refuse.ts';
import { owedReloads, oweReload, ownEntry, reloadsDone, updateEntry } from '../registry.ts';
import { bodyCapsFromEnvText } from '../web/body_limits.ts';
import { configTest, reloadWeb, sitePath, stampOf, webFlavor } from './common.ts';
import { setRecordedFacts } from './record_facts.ts';
import { certificatePaths, refreshMapClaim, siteText } from './web.ts';

/** What the caps half needs of the host (the refresh's own seams). */
export interface BodyCapsRefreshDeps {
	readonly fs: HostFs;
	/** Run one root command; answers its exit code and output. */
	readonly runRoot: (argv: readonly string[]) => { exitCode: number; output: string };
	/** Run `systemctl <args>`; throws on a non-zero exit. */
	readonly systemctl: (args: readonly string[]) => void;
}

/** The recorded context with the LIVE caps, and whether they moved. */
export interface LiveCaps {
	readonly ctx: HostPlanCtx;
	readonly changed: boolean;
}

/** The site re-render: its path, the bytes on disk, the new render, and whether the caps moved. */
export interface SiteRefresh {
	readonly path: string;
	readonly before: string;
	readonly after: string;
	readonly capsMoved: boolean;
}

/** The two caps equal, key by key. */
function sameBodyCaps(a: EngineBodyCaps, b: EngineBodyCaps): boolean {
	return a.jsonAuthBytes === b.jsonAuthBytes && a.uploadBytes === b.uploadBytes;
}

/** Why a private/.env that is there is not one the refresh can read (the stat it has). */
function unreadableEnvWhy(stat: NonNullable<ReturnType<HostFs['stat']>>): string {
	if (stat.isSymlink)
		return 'a symbolic link (never followed: the service user writes that directory)';
	if (!stat.isFile) return 'not a regular file';
	return `larger than ${ENV_READ_MAX_BYTES} bytes, or unreadable`;
}

/**
 * The caps private/.env sets NOW: no file = the defaults; a file the refresh
 * cannot read, or that does not parse, refuses (nothing written yet).
 */
function liveEnvCaps(fs: HostFs, privateDir: string): EngineBodyCaps {
	const path = `${privateDir}/.env`;
	const stat = fs.stat(path);
	if (stat === null) return DEFAULT_BODY_CAPS;
	const text = fs.readUntrustedText(path, ENV_READ_MAX_BYTES);
	const refuse = (why: string): never =>
		hostRefuse(
			'install.state_conflict',
			`${path} is ${why}: the body caps it sets are not known, and reading it as the defaults would lower a raised cap on the site, the drop-in and the record — nothing re-rendered; make it the instance's own regular file and run --refresh-units again`,
		);
	if (text === null) return refuse(unreadableEnvWhy(stat));
	try {
		return bodyCapsFromEnvText(text);
	} catch (error) {
		return refuse(`not a valid env file (${(error as Error).message})`);
	}
}

/** The recorded ctx with the caps the instance's private/.env sets now. */
export function liveCapsContext(recorded: HostPlanCtx, fs: HostFs): LiveCaps {
	const caps = liveEnvCaps(fs, recorded.paths.privateDir);
	return {
		ctx: { ...recorded, facts: { ...recorded.facts, bodyCaps: caps } },
		changed: !sameBodyCaps(caps, planBodyCaps(recorded.facts)),
	};
}

/**
 * The site to re-render (null: it IS this release's render from the live caps).
 * Refuses, before any write, a site that is not the installer's.
 */
export function planSiteRefresh(live: LiveCaps, fs: HostFs): SiteRefresh | null {
	const path = sitePath(live.ctx);
	const after = siteText(live.ctx, certificatePaths(live.ctx));
	const before = fs.readText(path);
	if (before === after) return null;
	if (before === null || before.split('\n', 1)[0] !== stampOf(live.ctx)) {
		hostRefuse(
			'install.state_conflict',
			`${path} is ${before === null ? 'missing' : `not this instance's site (its first line is not the installer's stamp '${stampOf(live.ctx)}')`}: the site follows this release and the body caps in private/.env only through the installer's render — nothing re-rendered`,
		);
	}
	return { path, before, after, capsMoved: live.changed };
}

/** A file the site door writes before the configuration test (before null: absent). */
interface DoorFile {
	readonly path: string;
	readonly before: string | null;
	readonly after: string;
}

/** The host-wide map include the door claims (web.ts refreshMapClaim), or null. */
function mapDoorFile(ctx: HostPlanCtx, fs: HostFs): DoorFile | null {
	const claim = refreshMapClaim(ctx, fs);
	if (claim === null) return null;
	return { path: claim.path, before: fs.readText(claim.path), after: claim.content };
}

/** Put every door file at its `which` bytes (null: removed). */
function writeDoorFiles(files: readonly DoorFile[], fs: HostFs, which: 'before' | 'after'): void {
	for (const file of files) {
		const text = file[which];
		if (text === null) fs.remove(file.path);
		else fs.write(file.path, text, 0o644, 'root', 'root');
	}
}

/** The map ownership the claim records — BEFORE the include is written, its prior value back after it is gone (RCY-203). */
function recordMapClaim(
	ctx: HostPlanCtx,
	fs: HostFs,
	include: DoorFile | null,
	owner: boolean,
): void {
	if (include !== null) updateEntry(fs, ctx.paths, { nginx_map_owner: owner });
}

/** The refusal of a failed configuration test (the door's files already put back). */
function refuseFailedTest(
	ctx: HostPlanCtx,
	files: readonly DoorFile[],
	test: { exitCode: number; output: string },
): never {
	const paths = files.map((file) => file.path).join(' and ');
	const failed = `(${configTest(ctx).argv.join(' ')} exited ${test.exitCode}: ${test.output.trim().split('\n').slice(-2).join(' ')})`;
	return hostRefuse(
		'install.step_failed',
		files.length === 0
			? `the web server's configuration test FAILED ${failed} — ${webFlavor(ctx).service} was not reloaded and still runs the configuration it loaded before; fix the cause and run --refresh-units again`
			: `the web server's configuration test FAILED with the site re-rendered ${failed} — the previous ${paths} ${files.length === 1 ? 'is' : 'are'} restored and nothing else was re-rendered; fix the cause and run --refresh-units again`,
	);
}

/**
 * Reload the web server (reloadWeb), refused when the reload failed — or when nginx answered
 * it and kept its previous configuration, in the script's own words.
 */
function reloadNow(ctx: HostPlanCtx, deps: BodyCapsRefreshDeps): void {
	if (ctx.facts.web.kind === 'apache') {
		deps.systemctl(['reload', webFlavor(ctx).service]);
		return;
	}
	const reload = deps.runRoot(reloadWeb(ctx).argv);
	if (reload.exitCode === 0) return;
	const said = reload.output.trim().split('\n').at(-1) ?? '';
	hostRefuse(
		'install.step_failed',
		`${webFlavor(ctx).service} does not run on the configuration written (the reload exited ${reload.exitCode}: ${said}) — the site file is this release's and tested; the units were not re-rendered: once ${webFlavor(ctx).service} runs on it, run --refresh-units again`,
	);
}

/**
 * Write the site — and, on an nginx host whose registry names no map owner, the
 * host-wide media map include the site's rule copies need (review C7a #8, its
 * ownership recorded first) — test the configuration (every file put back and
 * refused on failure), reload; the test and the reload alone when only a reload is
 * owed. Answers the map include written (or null) and whether the server reloaded.
 */
export function applySiteRefresh(
	site: SiteRefresh | null,
	ctx: HostPlanCtx,
	deps: BodyCapsRefreshDeps,
): { mapInclude: string | null; reloaded: boolean } {
	const include = mapDoorFile(ctx, deps.fs);
	const files = [include, site].filter((file): file is DoorFile => file !== null);
	const owedBefore = owedReloads(deps.fs, ctx.paths).includes('web');
	if (files.length === 0 && !owedBefore) return { mapInclude: null, reloaded: false };
	oweReload(deps.fs, ctx.paths, 'web');
	// the flag as it was: a failed test puts it BACK (an owner whose include drifted stays the owner)
	const wasOwner = ownEntry(deps.fs, ctx.paths)?.nginx_map_owner === true;
	recordMapClaim(ctx, deps.fs, include, true);
	writeDoorFiles(files, deps.fs, 'after');
	const test = deps.runRoot(configTest(ctx).argv);
	if (test.exitCode !== 0) {
		writeDoorFiles(files, deps.fs, 'before');
		recordMapClaim(ctx, deps.fs, include, wasOwner);
		if (!owedBefore) reloadsDone(deps.fs, ctx.paths, 'web');
		refuseFailedTest(ctx, files, test);
	}
	// refused: the site stays (it is tested), the reload stays owed — the next refresh retries it
	reloadNow(ctx, deps);
	reloadsDone(deps.fs, ctx.paths, 'web');
	return { mapInclude: include?.path ?? null, reloaded: true };
}

/**
 * Bring the install record to what the refresh put on disk: the live caps, and the
 * digests of the steps a resume may run again. Written only when one of them moved.
 */
export function persistRefreshedRecord(instance: string, live: LiveCaps, fs: HostFs): void {
	const dir = fs.real(`${INSTALL_STATE_ROOT}/${instance}`);
	const state = readStateFile(dir);
	const host = state?.preflight.host;
	if (state === null || host === undefined) {
		hostRefuse(
			'install.state_conflict',
			`the install record of '${instance}' vanished during the refresh — the units and the site are re-rendered, the record does not say so; run --refresh-units again`,
		);
	}
	const before = JSON.stringify(host);
	const facts = live.changed
		? { ...host.facts, bodyCaps: planBodyCaps(live.ctx.facts) }
		: host.facts;
	setRecordedFacts(host, live.ctx, facts);
	if (JSON.stringify(host) !== before) writeStateFile(state, dir);
}
