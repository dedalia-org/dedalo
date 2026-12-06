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
 *   2. when they differ from the record's: re-renders the instance's ONE site
 *      file from them — only over a file whose first line is this plan's stamp
 *      (anything else is not the installer's: refused before any write) — tests
 *      the web server's configuration (nginx -t / apachectl configtest, as root)
 *      and on failure RESTORES the previous bytes and refuses; else reloads it;
 *   3. the drop-ins are then rendered from the same caps by the refresh itself
 *      (units_refresh.ts: one ctx), so the record line and the site agree;
 *   4. last, the caps are written into the install record (state.json
 *      `preflight.host.facts.bodyCaps`): a later refresh, a sibling's template
 *      decision and the host steps' verify all render what is now on disk.
 *
 * Unchanged caps touch nothing here (no site write, no reload). The engine reads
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
import { bodyCapsFromEnvText } from '../web/body_limits.ts';
import { configTest, sitePath, stampOf, webFlavor } from './common.ts';
import { certificatePaths, siteText } from './web.ts';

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

/** The site re-render a moved cap needs: its path, the bytes on disk, the new render. */
export interface SiteRefresh {
	readonly path: string;
	readonly before: string;
	readonly after: string;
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

/** The site to re-render (null: the caps did not move). Refuses a site that is not the installer's. */
export function planSiteRefresh(live: LiveCaps, fs: HostFs): SiteRefresh | null {
	if (!live.changed) return null;
	const path = sitePath(live.ctx);
	const before = fs.readText(path);
	if (before === null || before.split('\n', 1)[0] !== stampOf(live.ctx)) {
		hostRefuse(
			'install.state_conflict',
			`the body caps in private/.env changed, but ${path} is ${before === null ? 'missing' : `not this instance's site (its first line is not the installer's stamp '${stampOf(live.ctx)}')`}: the web server's limits follow the caps only through the installer's render — nothing re-rendered`,
		);
	}
	return { path, before, after: siteText(live.ctx, certificatePaths(live.ctx)) };
}

/** Write the site, test the configuration (restore + refuse on failure), reload. */
export function applySiteRefresh(
	site: SiteRefresh | null,
	ctx: HostPlanCtx,
	deps: BodyCapsRefreshDeps,
): void {
	if (site === null) return;
	deps.fs.write(site.path, site.after, 0o644, 'root', 'root');
	const test = deps.runRoot(configTest(ctx).argv);
	if (test.exitCode !== 0) {
		deps.fs.write(site.path, site.before, 0o644, 'root', 'root');
		hostRefuse(
			'install.step_failed',
			`the web server's configuration test FAILED with the site rendered for the new body caps (${configTest(ctx).argv.join(' ')} exited ${test.exitCode}: ${test.output.trim().split('\n').slice(-2).join(' ')}) — the previous ${site.path} is restored and nothing else was re-rendered; fix the cause and run --refresh-units again`,
		);
	}
	deps.systemctl(['reload', webFlavor(ctx).service]);
}

/** Write the live caps into the install record (only when they moved). */
export function persistBodyCaps(instance: string, live: LiveCaps, fs: HostFs): void {
	if (!live.changed) return;
	const dir = fs.real(`${INSTALL_STATE_ROOT}/${instance}`);
	const state = readStateFile(dir);
	const host = state?.preflight.host;
	if (state === null || host === undefined) {
		hostRefuse(
			'install.state_conflict',
			`the install record of '${instance}' vanished during the refresh — the units and the site carry the new body caps, the record does not; run --refresh-units again`,
		);
	}
	host.facts = { ...host.facts, bodyCaps: planBodyCaps(live.ctx.facts) };
	writeStateFile(state, dir);
}
