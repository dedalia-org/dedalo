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
 * pin: renders this release's templates and the instance's drop-ins + the
 * writable-roots manifest EXACTLY as host_units would (one derivation —
 * units.ts templateWrites / dropinWrites, instance_record.ts), then
 *
 *   - a template ABSENT or byte-equal                    → written / kept;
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
 *   - a BODY CAP the instance's private/.env moved since the record (owner ruling
 *     2026-12-06 #1 — body_caps_refresh.ts) → the site re-rendered from it (only
 *     over the installer's stamped file), the configuration tested as root
 *     (restored and refused on failure), the web server reloaded; the drop-ins
 *     carry the same caps in DEDALO_PROXY_BODY_LIMITS; the record takes them LAST;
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
import type { HostPlanCtx, WriteCommand } from '../contract.ts';
import type { HostFs } from '../fs.ts';
import { hostRefuse } from '../refuse.ts';
import { UNIT_TEMPLATES } from '../systemd/render.ts';
import {
	applySiteRefresh,
	liveCapsContext,
	persistBodyCaps,
	planSiteRefresh,
} from './body_caps_refresh.ts';
import { webFlavor } from './common.ts';
import { type RecordReader, recordedPlanContext } from './instance_record.ts';
import { tlsRenewWrite } from './tls.ts';
import {
	deferredTemplateSentence,
	dropinWrites,
	foreignTemplateSentence,
	type SiblingBlocker,
	type TemplateUpgradeDecision,
	templateUpgradeDecision,
	templateWrites,
} from './units.ts';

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
	 * in the verb, the media-rule copy from the freshly staged bin dir.
	 */
	readonly runRoot: (argv: readonly string[]) => { exitCode: number; output: string };
	readonly source?: string;
}

export interface UnitsRefreshReport {
	readonly instance: string;
	/** Templates written (absent before). */
	readonly written: string[];
	/** Templates upgraded in place (an earlier shipped render). */
	readonly upgraded: string[];
	/** Templates already this release's render. */
	readonly kept: string[];
	/** Shipped templates KEPT at an earlier render — the sibling law: `blockers` are not ready. */
	readonly deferred: string[];
	/** The other instances that are not on this release's drop-ins yet, each with its re-render command. */
	readonly blockers: SiblingBlocker[];
	/** Drop-ins and the manifest rewritten (always — they are re-rendered from the plan). */
	readonly dropins: string[];
	/** The site re-rendered for moved body caps (body_caps_refresh.ts), or null: the caps did not move. */
	readonly site: string | null;
	/** The one-line hint for the operator. */
	readonly next: string;
}

/** The template decision; a foreign template refuses (nothing written yet). */
function decideTemplates(ctx: HostPlanCtx, deps: UnitsRefreshDeps): TemplateUpgradeDecision {
	const decision = templateUpgradeDecision(ctx, deps.fs, deps.readRecord);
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

/** Re-render the instance's units (see the header). Refuses before writing anything. */
export function refreshInstanceUnits(instance: string, deps: UnitsRefreshDeps): UnitsRefreshReport {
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
	const decision = decideTemplates(ctx, deps);
	const site = planSiteRefresh(live, deps.fs);
	applySiteRefresh(site, ctx, deps);
	const { written, upgraded, kept, deferred, blockers } = applyTemplates(ctx, deps, decision);
	const dropins = rewriteInstanceFiles(ctx, deps);
	deps.systemctl(['daemon-reload']);
	persistBodyCaps(instance, live, deps.fs);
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
		next: `the rendered units apply at the next start: systemctl restart dedalo-ts@${instance}.service (${UNIT_TEMPLATES.length} templates: ${written.length} written, ${upgraded.length} upgraded, ${kept.length} current, ${deferred.length} kept at an earlier release; ${dropins.length} instance files re-rendered)${site === null ? '' : `; ${site.path} re-rendered for the body caps in private/.env and ${webFlavor(ctx).service} reloaded`}${deferredNote}`,
	};
}
