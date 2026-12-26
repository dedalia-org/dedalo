/**
 * RE-RENDER AN INSTANCE'S UNITS FROM ITS FROZEN PLAN (owner rulings C32 / C33,
 * 2026-11-13) — the units half of THE ROOT COMMAND the writable-roots manifest,
 * the engine's boot refusal and the update run's post-verify offer all name, the
 * installer's `--refresh-units` verb (RCD-04, refresh_units_verb.ts: it runs this
 * from the sha-verified staged release only, never the instance's tree):
 *
 *   sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --route production --instance <i> --refresh-units
 *
 * What it does, from the record host_units wrote (/var/lib/dedalo-install/<i>/:
 * the plan's answers, the preflight's frozen facts) and the host registry's bun
 * pin the instance RUNS (its server drop-in's ExecStart, cross-checked against the
 * registry and the tree — RCY-119; the pin's binary must be installed): renders this release's templates and the instance's drop-ins + the
 * writable-roots manifest EXACTLY as host_units would (one derivation —
 * units.ts templateWrites / dropinWrites, instance_record.ts), then
 *
 *   - a template byte-equal                              → kept;
 *   - a template ABSENT                                  → written, unless a
 *     sibling that is not ready holds a drop-in of it (the sibling law below):
 *     then it is held back (`deferred`) like an upgrade;
 *   - a template a LATER release wrote (the host-wide writer record,
 *     release_provenance.ts — RCY-208)                    → the whole refresh
 *     REFUSED, nothing written: update this instance to that release first;
 *   - a template of an EARLIER SHIPPED RELEASE (its digest in
 *     deploy/systemd/shipped_digests.json — units.ts templateVerdicts)  → upgraded,
 *     UNLESS another instance on the host does not yet run this release's
 *     drop-ins (units.ts THE SIBLING LAW): then it is KEPT (`deferred`) and the
 *     report names each blocking instance with its REMEDY — its own re-render
 *     command when its tree is this release, an update of that instance first
 *     when it is an earlier one; a sibling record that cannot be read (the
 *     CLI's reader throws on a corrupt file) is a named blocker, never a throw
 *     out of this refresh — the last instance brought here upgrades the template;
 *   - a FOREIGN template (another installer's, a hand edit) → the whole refresh
 *     REFUSED, nothing written (units.ts: the installer never overwrites it);
 *   - the drop-ins and the manifest                        → rewritten (they are
 *     this instance's own — the operator's answers, re-rendered);
 *   - the SITE, whenever it differs from this release's render from the caps the
 *     instance's private/.env sets now (owner ruling 2026-12-06 #1, RCY-060/207 —
 *     body_caps_refresh.ts: a moved cap, or an earlier release's render) → re-
 *     rendered (only over the installer's stamped file), the configuration tested
 *     as root (restored and refused on failure), the web server reloaded; the
 *     drop-ins carry the same caps in DEDALO_PROXY_BODY_LIMITS; the record takes
 *     them LAST. On nginx, a host whose registry names no map owner gets the
 *     host-wide media map include with the site (web.ts refreshMapClaim). The
 *     site's work runs under the host-wide web lock (RCY-209); the verb's
 *     `beforeSite` (the media-rule copies the new site includes, from the
 *     verified stage) runs inside it after every other refusal, its `afterSite`
 *     (the root-run scripts, bin/.release last) only once the site is in place;
 *   - on SELinux hosts, the host-wide dedalo_engine module: one no release shipped
 *     refused before any write; an earlier release's upgraded to this release's
 *     under the web lock once the media rules and an existing backend account passed
 *     their judgement too (RDA-298), before the backend names a type it adds
 *     (selinux.ts refreshModule, RCZ-038 — every web server, not only Apache's
 *     backend conversion). The upgrade is SAID when it happens: a later step that
 *     fails (a configuration test) puts its own files back, never the module;
 *   - every reload is OWED before the files it covers change and settled only once it
 *     happened (registry.ts reload_owed, RDA-342): a refresh that stopped between the
 *     two is finished by the next one, whatever the bytes on disk say;
 *   - `systemctl daemon-reload`; the instance is NOT restarted (the operator
 *     chooses the moment: the new unit applies at the next restart).
 *
 * Why not `--resume`: a complete install has nothing pending, and host_units is a
 * step of a RUN; this is a repair of the units ALONE — the run record's only
 * change is the moved body caps' fact.
 * Why a root command and not an update step: the update runs as the service
 * user (code_update.ts) and /etc/systemd is root's — the run only OFFERS this
 * command (run/verify.ts host_units). PURE but for its seams: `fs` (a HostFs —
 * the scratch root in a gate), `run` (systemctl), `source` (the tree whose
 * templates are rendered).
 */

import { INSTANCE_PATTERN, instanceNameSentence } from '../../instance_name.ts';
import type { LockNotes } from '../../run_files_core.ts';
import type { HostPlanCtx, WriteCommand } from '../contract.ts';
import type { HostFs } from '../fs.ts';
import { hostRefuse } from '../refuse.ts';
import { owedReloads, oweReload, setOwedReloads } from '../registry.ts';
import { UNIT_TEMPLATES } from '../systemd/render.ts';
import { backendPortContext, leaveInstanceGroup, refreshBackend } from './backend_refresh.ts';
import {
	applySiteRefresh,
	type LiveCaps,
	liveCapsContext,
	persistRefreshedRecord,
	planSiteRefresh,
	type SiteRefresh,
} from './body_caps_refresh.ts';
import { webFlavor } from './common.ts';
import {
	assertRuntimeInstalled,
	type RecordReader,
	recordedPlanContext,
	recordRunningPin,
} from './instance_record.ts';
import { withTemplateLock } from './release_provenance.ts';
import { refreshModule } from './selinux.ts';
import { tlsRenewWrite } from './tls.ts';
import {
	deferredTemplateSentence,
	dropinWrites,
	foreignTemplateSentence,
	recordTemplateWrites,
	type SiblingBlocker,
	type TemplateUpgradeDecision,
	templateUpgradeDecision,
	templateWrites,
} from './units.ts';
import { ruleCopyFiles, withHostWebLockNow } from './web.ts';
import { hasBackend } from './web_backend.ts';

/** What the refresh reads of the host: the record (readHostRecord — the scratch seam applies) and systemctl. */
export interface UnitsRefreshDeps {
	readonly fs: HostFs;
	/** The record of ANY instance on the host (the siblings are judged through it too). */
	readonly readRecord: RecordReader;
	/** Run `systemctl <args>`; throws on a non-zero exit. */
	readonly systemctl: (args: readonly string[]) => void;
	/**
	 * Run one root command (argv[0] absolute) and answer its exit code and output: the
	 * web server's configuration test after a moved body cap (body_caps_refresh.ts) and,
	 * in the verb, the media-rule copy from the verified stage's own script.
	 */
	readonly runRoot: (argv: readonly string[]) => { exitCode: number; output: string };
	readonly source?: string;
	/** --allow-downgrade: a LATER release's templates may go back to this render (units.ts downgradeBlockers). */
	readonly allowDowngrade?: boolean;
	/** Where a reclaimed host-wide web lock is said (default: nowhere). */
	readonly lockNotes?: LockNotes;
}

/** The verb's own work around the site (refresh_units_verb.ts). */
export interface UnitsRefreshHooks {
	/** Inside the host-wide web lock, before the site: the media-rule copies the new site includes. */
	readonly beforeSite?: (ctx: HostPlanCtx) => void;
	/** Once the site is in place, before the units: the root-run scripts and bin/.release. */
	readonly afterSite?: (ctx: HostPlanCtx) => void;
}

const QUIET: LockNotes = { note: () => {}, warn: () => {} };

export interface UnitsRefreshReport {
	readonly instance: string;
	/** Templates written (absent before). */
	readonly written: string[];
	/** Templates upgraded in place (an earlier shipped render). */
	readonly upgraded: string[];
	/** Templates already this release's render. */
	readonly kept: string[];
	/** Templates KEPT at an earlier render or held back absent — the sibling law: `blockers` are not ready. */
	readonly deferred: string[];
	/** The other instances that are not on this release's drop-ins yet, each with its re-render command. */
	readonly blockers: SiblingBlocker[];
	/** Drop-ins and the manifest rewritten (always — they are re-rendered from the plan). */
	readonly dropins: string[];
	/** The site re-rendered (body_caps_refresh.ts), or null: it was this release's render already. */
	readonly site: string | null;
	/** The host-wide nginx media map include this refresh wrote (no instance owned it), or null. */
	readonly mapInclude: string | null;
	/** Apache: the instance's own web backend (converted or kept at this render — owner ruling E4), or null. */
	readonly backend: string | null;
	/** Apache: what became of the host account's membership of the instance group, or null. */
	readonly group: string | null;
	/** The one-line hint for the operator. */
	readonly next: string;
}

/** The template decision; a foreign template refuses (nothing written yet). */
function decideTemplates(ctx: HostPlanCtx, deps: UnitsRefreshDeps): TemplateUpgradeDecision {
	const downgrade = deps.allowDowngrade === true;
	const decision = templateUpgradeDecision(ctx, deps.fs, deps.readRecord, undefined, downgrade);
	if (decision.foreign.length > 0) {
		hostRefuse(
			'install.state_conflict',
			`${foreignTemplateSentence(decision.foreign.map((v) => v.path))}; nothing re-rendered`,
		);
	}
	return decision;
}

/** Write every template the decision writes; a deferred one is kept. */
function applyTemplates(
	ctx: HostPlanCtx,
	deps: UnitsRefreshDeps,
	decision: TemplateUpgradeDecision,
): Pick<UnitsRefreshReport, 'written' | 'upgraded' | 'kept' | 'deferred' | 'blockers'> {
	const report = {
		written: [] as string[],
		upgraded: [] as string[],
		kept: decision.verdicts.filter((v) => v.verdict === 'current').map((v) => v.path),
		deferred: decision.deferred.map((v) => v.path),
		blockers: decision.blockers,
	};
	const writes = templateWrites(ctx);
	for (const verdict of decision.write) {
		const write = writes.find((w) => w.path === verdict.path);
		if (write === undefined) continue;
		deps.fs.write(write.path, write.content, write.mode, write.owner, write.group);
		(verdict.verdict === 'absent' ? report.written : report.upgraded).push(verdict.path);
	}
	// Who wrote them (RCY-208): a later release's bytes are then never taken for an earlier one's.
	recordTemplateWrites(ctx, deps.fs, decision);
	return report;
}

/**
 * EVERY instance file the verb re-renders (RCX-242): host_units' drop-ins + the
 * writable-roots manifest AND, on local_ca, host_tls's renewal drop-in (root-run:
 * its argv pairs with the dedalo-tls-rotate.sh the verb re-stages — an old line
 * against a new generator fails every day, the leaf expires silently). One
 * derivation each (units.ts dropinWrites, tls.ts tlsRenewWrite). Census: every
 * drop-in an install writes is in this set
 * (test/unit/refresh_units_dropin_census_native.test.ts).
 */
export function refreshWrites(ctx: HostPlanCtx): WriteCommand[] {
	return [
		...dropinWrites(ctx),
		...(ctx.answers.tls_mode === 'local_ca' ? [tlsRenewWrite(ctx)] : []),
	];
}

/** Rewrite the instance's own files (the drop-ins and the writable-roots manifest) from the plan. */
function rewriteInstanceFiles(ctx: HostPlanCtx, deps: UnitsRefreshDeps): string[] {
	const dropins: string[] = [];
	for (const write of refreshWrites(ctx)) {
		deps.fs.mkdir(write.path.slice(0, write.path.lastIndexOf('/')), 0o755, 'root', 'root');
		deps.fs.write(write.path, write.content, write.mode, write.owner, write.group);
		dropins.push(write.path);
	}
	return dropins;
}

/** What the web half did (the context carries an Apache instance's backend port). */
interface WebRefresh {
	readonly ctx: HostPlanCtx;
	readonly site: SiteRefresh | null;
	readonly mapInclude: string | null;
	readonly backend: string | null;
	readonly group: string | null;
	/** The host's web server was reloaded by the site door. */
	readonly reloaded: boolean;
}

/**
 * The web half under the host-wide web lock (RCY-209): an Apache instance's
 * backend port (its record's, or allocated now — backend_refresh.ts), the site
 * judged (a foreign one refuses before any write), the hook's rule copies, the
 * instance's own backend (Apache — converted here when it has none, owner
 * ruling E4), the site, and last the host account's leaving the instance group.
 */
function siteUnderWebLock(
	live: LiveCaps,
	deps: UnitsRefreshDeps,
	hooks: UnitsRefreshHooks,
	decision: TemplateUpgradeDecision,
	loadModule: () => boolean,
): WebRefresh {
	return withHostWebLockNow(deps.fs, deps.lockNotes ?? QUIET, () => {
		const ctx = backendPortContext(live.ctx, deps);
		const site = planSiteRefresh({ ...live, ctx }, deps.fs);
		// the copies' bytes BEFORE the hook renders them: the backend reads them (a
		// move reloads it) and its door puts them back on any failure (review E4 #3/#4)
		const copies = ruleCopyFiles(ctx).map((path) => deps.fs.readText(path));
		const backend = refreshRulesAndBackend(ctx, deps, hooks, {
			copies,
			decision,
			loadModule: () => sayLoaded(loadModule(), deps),
		});
		const door = applySiteRefresh(site, ctx, deps);
		return { ctx, site, ...door, backend, group: leaveInstanceGroup(ctx, deps) };
	});
}

/** The host-wide module's upgrade, said when it happened (a later refusal does not undo it — RDA-298). */
function sayLoaded(loaded: boolean, deps: UnitsRefreshDeps): void {
	if (!loaded) return;
	(deps.lockNotes ?? QUIET).note(
		"the host-wide SELinux module dedalo_engine is now this release's (every instance on this host)",
	);
}

/**
 * The hook's rule copies, then the backend that reads them (Apache). Its reload is owed
 * from before the copies until it is done; a failure puts the files back, and with them
 * what was owed before this run.
 */
function refreshRulesAndBackend(
	ctx: HostPlanCtx,
	deps: UnitsRefreshDeps,
	hooks: UnitsRefreshHooks,
	work: {
		copies: readonly (string | null)[];
		decision: TemplateUpgradeDecision;
		loadModule: () => void;
	},
): string | null {
	const owed = owedReloads(deps.fs, ctx.paths);
	try {
		if (hasBackend(ctx)) oweReload(deps.fs, ctx.paths, 'backend');
		hooks.beforeSite?.(ctx);
		return refreshBackend(ctx, deps, work.decision, work.copies, owed, work.loadModule);
	} catch (error) {
		setOwedReloads(deps.fs, ctx.paths, owed);
		throw error;
	}
}

/** The report's words for the site door (empty: nothing of the web server touched). */
function siteNote({ site, mapInclude, reloaded }: WebRefresh, ctx: HostPlanCtx): string {
	const why = site?.capsMoved ? 'the body caps in private/.env moved' : "this release's render";
	const written = [
		...(mapInclude === null
			? []
			: [`${mapInclude} written (no instance's media map was included)`]),
		...(site === null ? [] : [`${site.path} re-rendered (${why})`]),
	];
	if (written.length === 0) return reloaded ? `; ${webFlavor(ctx).service} reloaded` : '';
	return `; ${written.join(', ')} and ${webFlavor(ctx).service} reloaded`;
}

/** Re-render the instance's units (see the header). Refuses before writing anything. */
export function refreshInstanceUnits(
	instance: string,
	deps: UnitsRefreshDeps,
	hooks: UnitsRefreshHooks = {},
): UnitsRefreshReport {
	if (!INSTANCE_PATTERN.test(instance)) {
		hostRefuse(
			'install.state_conflict',
			`'${instance}' is not an instance name: ${instanceNameSentence(instance)}`,
		);
	}
	// The caps the instance's private/.env sets NOW (body_caps_refresh.ts): one ctx
	// renders the site, the drop-ins' DEDALO_PROXY_BODY_LIMITS and the record.
	const live = liveCapsContext(recordedPlanContext(instance, deps), deps.fs);
	const ctx = live.ctx;
	assertRuntimeInstalled(ctx, deps.fs);
	// Judgement → template writes → writer record: ONE host-wide critical section
	// (review A #18, release_provenance.ts TEMPLATE_LOCK_DIR). Taken BEFORE the web lock,
	// never after it: no path nests them the other way round.
	const notes = deps.lockNotes ?? QUIET;
	const { decision, web, applied } = withTemplateLock(deps.fs, notes, () => {
		const decision = decideTemplates(ctx, deps);
		// the host-wide SELinux module, on EVERY web server (RCZ-038): judged here (a module
		// it may not replace refuses before any write), loaded inside the web lock
		const loadModule = refreshModule(ctx, deps.fs, deps.runRoot);
		const web = siteUnderWebLock(live, deps, hooks, decision, loadModule);
		hooks.afterSite?.(web.ctx);
		return {
			web,
			decision,
			applied: { ctx: web.ctx, report: applyTemplates(web.ctx, deps, decision) },
		};
	});
	const { written, upgraded, kept, deferred, blockers } = applied.report;
	const { site, mapInclude, backend, group } = web;
	const dropins = rewriteInstanceFiles(applied.ctx, deps);
	deps.systemctl(['daemon-reload']);
	recordRunningPin(deps.fs, ctx.paths);
	persistRefreshedRecord(instance, live, deps.fs);
	const deferredNote = deferred.length === 0 ? '' : `; ${deferredTemplateSentence(decision, ctx)}`;
	return {
		instance,
		written,
		upgraded,
		kept,
		deferred,
		blockers,
		dropins,
		site: site?.path ?? null,
		mapInclude,
		backend,
		group,
		next: `the rendered units apply at the next start: systemctl restart dedalo-ts@${instance}.service (${UNIT_TEMPLATES.length} templates: ${written.length} written, ${upgraded.length} upgraded, ${kept.length} current, ${deferred.length} kept or held back; ${dropins.length} instance files re-rendered)${siteNote(web, ctx)}${[
			backend,
			group,
		]
			.filter((line) => line !== null)
			.map((line) => `; ${line}`)
			.join('')}${deferredNote}`,
	};
}
