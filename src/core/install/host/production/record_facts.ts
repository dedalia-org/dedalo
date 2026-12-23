/**
 * THE ONE DOOR FOR CHANGING A RECORDED INSTALL'S FACTS (RDA-086).
 *
 * host_preflight freezes two things together: the measured facts, and the digest of the
 * commands each step runs for them. `--refresh-units` later moves a fact (a raised body
 * cap, an Apache instance's own backend port) and brings the instance's files to the
 * release it runs from. A digest left as it was then refused the resume that follows a
 * live `--abort`: "the commands of host_web_site are not the ones this install showed",
 * with the site already taken down. So the facts and the digests move together, in one
 * state write.
 *
 * WHICH DIGESTS: the steps after host_engine — the ones a live `--abort` undoes and a
 * `--resume` runs again, from the release the instance runs (the only one the refresh
 * accepts). The earlier ones are never run again on an instance that has its engine, and
 * host_runtime's name the tree the installer ran from: they stay as they were shown.
 */

import type { HostPlanCtx } from '../contract.ts';
import { commandDigests } from '../host_table.ts';
import { bunPinOf } from '../source.ts';
import type { HostPreflight } from '../state_types.ts';

/** The digests of the steps after host_engine, for `facts` and the release in `ctx.source`. */
function lateDigests(ctx: HostPlanCtx, facts: HostPlanCtx['facts']): Record<string, string> {
	const { plan, answers, source } = ctx;
	// The tree's own pin, as the executor of a resume derives it (host_executor.ts planContext).
	const all = commandDigests({ plan, answers, source, bunPin: bunPinOf(source) }, facts);
	const late = plan.steps.slice(plan.steps.indexOf('host_engine') + 1);
	return Object.fromEntries(Object.entries(all).filter(([step]) => late.some((id) => id === step)));
}

/** Set the record's facts, and re-freeze the digests a later resume is held to. */
export function setRecordedFacts(
	host: HostPreflight,
	ctx: HostPlanCtx,
	facts: HostPlanCtx['facts'],
): void {
	host.facts = facts;
	host.commands_digest = { ...host.commands_digest, ...lateDigests(ctx, facts) };
}
