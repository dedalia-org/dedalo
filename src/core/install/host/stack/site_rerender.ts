/**
 * THE FULL STACK'S SITE, RE-RENDERED BY THE IMAGE THAT WILL RUN (RCZ-030, coordinator
 * ruling 2026-12-17). `deploy/nginx.docker.generated.conf` is written by stack_files at
 * install; the code that renders it ships IN THE IMAGE. An image update therefore asks the
 * NEW image to render the site again (deploy/dedalo-image-update.sh refresh_stack_site →
 * scripts/ops/stack_site_render.ts), from the install record the installer kept in
 * `<checkout>/.dedalo-install/` — never with the checkout's code (in pull mode that is the
 * install-time release) and never with an answer invented at update time:
 *
 *  - the record must be intact (its plan hash) and a docker route's;
 *  - the facts are the ones the System check froze (the same derivation as the executor's
 *    planContext);
 *  - an answer this release's normalizer adds to the RECORDED answers (a key a newer
 *    release introduced) is NEEDED when the site depends on it — measured, not listed:
 *    the site rendered with another value of the key differs (or cannot be rendered).
 *    A needed key that the record lacks REFUSES, naming it, so the update stops before
 *    anything is brought up.
 *
 * The request-body limits are the ones `.dedalo.env` records (DEDALO_PROXY_BODY_LIMITS,
 * RDA-883), handed over beside the record; none recorded = the defaults, as at install.
 *
 * The render is the install's own (renderStackNginx), stamp included: the same plan
 * gives the same stamp, which is how the updater tells the installer's file from a
 * hand-written one.
 *
 * CONFIG-FREE (the privilege gate of host/**): no config.ts, no database.
 */

import { normalizeInstallAnswers } from '../../install_plan.ts';
import { type InstallState, type PlanFile, planHash } from '../../run_files_core.ts';
import type { HostPlanCtx } from '../contract.ts';
import { pathsFor } from '../layout.ts';
import { OS_ROWS, osRowById } from '../os_support.ts';
import { hostRefuse } from '../refuse.ts';
import { bunPinOf } from '../source.ts';
import {
	bodyCapsOfLimits,
	DEFAULT_BODY_CAPS,
	type EngineBodyCaps,
	PROXY_LIMITS_KEY,
	parseProxyBodyLimits,
} from '../web/body_limits.ts';
import { renderStackNginx } from './files.ts';

/** What the updater feeds the renderer: the install record's two files, parsed. */
export interface StackRecord {
	readonly plan: PlanFile | null;
	readonly state: InstallState | null;
	/** DEDALO_PROXY_BODY_LIMITS as .dedalo.env holds it; empty or absent: the defaults. */
	readonly body_limits?: string | null;
}

/** The caps that render the recorded limits; a record no cap gives is refused, never guessed. */
function recordedBodyCaps(record: StackRecord): EngineBodyCaps {
	const text = record.body_limits ?? '';
	if (text === '') return DEFAULT_BODY_CAPS;
	const limits = parseProxyBodyLimits(text);
	const caps = limits === null ? null : bodyCapsOfLimits(limits);
	if (caps === null) {
		hostRefuse(
			'install.state_conflict',
			`${PROXY_LIMITS_KEY} in .dedalo.env is '${text}', not api=<bytes>,upload=<bytes> with each limit a whole number of MiB (2 or more) — Maintenance > Check config names the values`,
		);
	}
	return caps;
}

/** The record's plan, refused unless it is intact and a docker route's. */
function intactDockerPlan(record: StackRecord): PlanFile {
	const plan = record.plan;
	if (plan === null || typeof plan !== 'object') {
		hostRefuse(
			'install.state_conflict',
			'no install plan in the record (.dedalo-install/install.plan.json) — the site can be rendered only from the answers the installer recorded',
		);
	}
	if (planHash(plan) !== plan.plan_hash) {
		hostRefuse(
			'install.state_conflict',
			'the install record was modified (plan hash mismatch) — its answers are not the ones the installer recorded',
		);
	}
	if (plan.answers.route !== 'docker') {
		hostRefuse(
			'install.state_conflict',
			`the install record is a '${String(plan.answers.route)}' route's — only the docker route has a generated site`,
		);
	}
	return plan;
}

/** The frozen facts of the record, refused when the System check never completed. */
function frozenFacts(record: StackRecord): HostPlanCtx['facts'] {
	const facts = record.state?.preflight.host?.facts;
	if (facts === undefined) {
		hostRefuse(
			'install.state_conflict',
			'the install record holds no measured host facts (.dedalo-install/install.state.json) — the System check never completed',
		);
	}
	return facts;
}

/** The site for these answers, with the record's plan and facts (the executor's derivation). */
function siteFor(
	plan: PlanFile,
	facts: HostPlanCtx['facts'],
	answers: HostPlanCtx['answers'],
	source: string,
	bodyCaps: EngineBodyCaps,
): string {
	return renderStackNginx(
		{
			plan,
			answers,
			facts,
			row: facts.os === null ? (OS_ROWS[0] as (typeof OS_ROWS)[number]) : osRowById(facts.os),
			paths: pathsFor(answers, bunPinOf(source), facts),
			source,
		},
		bodyCaps,
	);
}

/** Another value of the same kind as `value` — what the dependence probe renders with. */
function otherValue(value: unknown): unknown {
	if (typeof value === 'boolean') return !value;
	if (typeof value === 'number') return value + 1;
	if (Array.isArray(value)) return [...value, PROBE];
	if (typeof value === 'string') return `${value}${PROBE}`;
	return PROBE;
}

/** The probe value (a name no answer ever holds). */
const PROBE = 'zz-site-dependence-probe';

/**
 * Does the site depend on `key`? Rendered with ANOTHER value of the key: a different
 * site, or none (the renderer refuses it), means the value reaches the site — so a
 * value the normalizer supplied would be a value invented at update time.
 */
function siteNeeds(
	key: string,
	site: string,
	render: (answers: HostPlanCtx['answers']) => string,
	answers: HostPlanCtx['answers'],
): boolean {
	const probed = {
		...answers,
		[key]: otherValue((answers as unknown as Record<string, unknown>)[key]),
	};
	try {
		return render(probed as unknown as HostPlanCtx['answers']) !== site;
	} catch {
		return true;
	}
}

/**
 * The full stack's site of the recorded install, rendered by THIS tree's renderer
 * (inside the image the update brings up). Refuses a broken or foreign record and a
 * recorded answer set that lacks a key the site needs (see the header).
 */
export function renderRecordedStackSite(record: StackRecord, source: string): string {
	const plan = intactDockerPlan(record);
	const facts = frozenFacts(record);
	const answers = normalizeInstallAnswers(plan.answers as Record<string, unknown>).answers;
	const caps = recordedBodyCaps(record);
	const render = (given: HostPlanCtx['answers']) => siteFor(plan, facts, given, source, caps);
	const site = render(answers);
	const added = Object.keys(answers).filter((key) => !(key in plan.answers));
	const needed = added.filter((key) => siteNeeds(key, site, render, answers));
	if (needed.length > 0) {
		hostRefuse(
			'install.state_conflict',
			`the install record has no answer for ${needed.join(', ')}, which this release's site needs — no value is invented at update time: re-run the installer's stack files for this checkout`,
		);
	}
	return site;
}
