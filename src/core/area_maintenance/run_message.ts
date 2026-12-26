/**
 * WHAT ONE RECONCILE RUN MAY BE SAID TO MEAN — the operator sentence of a
 * `ReconcileReport`, for every door that prints one (the reconcile_status widget;
 * the CLI and the post-restore plan read the same `unjudged` and the same advice).
 *
 * Two laws:
 *  - "The two stores agree" is said ONLY when everything was judged. A run answers
 *    drift 0 also when it could not read a store, could not rank a record (the report's
 *    `unjudged`), or was given a scope that names nothing: that is "not judged", never
 *    "OK" (RDA-1167).
 *  - A dry run invites to apply ONLY where an apply exists: a report-only definition
 *    answers with its declared reason (which names the real repair), a root-only one
 *    says that root applies it (RDA-1002).
 *
 * Pure.
 */

import {
	type ReconcileApplyPolicy,
	type ReconcileReport,
	unjudgedNote,
} from '../reconcile/registry.ts';

/** What the sentence needs beside the report; the defaults are an ordinary, unscoped run. */
export interface ReconcileVerdictContext {
	/** registry.ts applyPolicyOf / applyPolicyReason of the definition that ran. */
	policy?: ReconcileApplyPolicy;
	policyReason?: string | null;
	/** Scope values that name nothing this install knows: a definition matches no record by them. */
	unknownScope?: readonly string[];
}

/** The closing advice of a dry run that found drift, by who may apply it; `how` is the door's own words. */
export function dryRunAdvice(
	{ policy, policyReason }: ReconcileVerdictContext,
	how = 'Run with apply to repair',
): string {
	if (policy === 'refused') return `It cannot be applied here: ${policyReason ?? 'report-only'}`;
	if (policy === 'root') return 'Only the root user can apply it';
	return how;
}

/** The part of the sentence that keeps it from reading as a clean result. */
function unresolvedNote(report: ReconcileReport, unknownScope: readonly string[]): string {
	const units = unjudgedNote(report);
	const scope =
		unknownScope.length === 0
			? ''
			: `; the scope names nothing this installation knows: ${unknownScope.join(', ')}`;
	return `${units === '' ? '' : `; unresolved: ${units} — see the report`}${scope}`;
}

/** A run that compared or applied nothing: a store off, deferred, or refused; null for any other. */
function notRunMessage(name: string, report: ReconcileReport): string | null {
	if (report.detail.enabled === false) {
		return `${name}: nothing was compared — one of its stores is switched off on this installation`;
	}
	if (report.deferred !== undefined) {
		return `${name}: drift ${report.drift}, nothing applied — DEFERRED: ${report.deferred.reason}. Run it again`;
	}
	if (report.refused !== undefined) {
		return `${name}: drift ${report.drift}, nothing applied — REFUSED: ${report.refused.reason}`;
	}
	return null;
}

/** The operator sentence for one run: in sync, not judged, repaired, DEFERRED / REFUSED, or dry. */
export function runMessage(
	name: string,
	apply: boolean,
	report: ReconcileReport,
	context: ReconcileVerdictContext = {},
): string {
	const notRun = notRunMessage(name, report);
	if (notRun !== null) return notRun;
	const note = unresolvedNote(report, context.unknownScope ?? []);
	if (report.drift === 0) {
		return note === ''
			? `OK. ${name}: the two stores agree (drift 0)`
			: `${name}: drift 0, nothing to repair${note}`;
	}
	return apply
		? `${name}: drift ${report.drift}, applied ${report.applied}${note}`
		: `${name}: drift ${report.drift} — dry run, nothing written. ${dryRunAdvice(context)}${note}`;
}
