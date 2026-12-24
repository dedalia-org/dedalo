/**
 * WHAT ONE RECONCILE RUN MAY BE SAID TO MEAN — the operator sentence of a
 * `ReconcileReport`, for every door that prints one (the reconcile_status widget;
 * the CLI and the post-restore plan are to read the same helpers).
 *
 * Two laws:
 *  - "The two stores agree" is said ONLY when everything was judged. A run answers
 *    drift 0 also when it could not read a store, could not rank a record, or was
 *    given a scope that names nothing: that is "not judged", never "OK" (RDA-1167).
 *  - A dry run invites to apply ONLY where an apply exists: a report-only definition
 *    answers with its declared reason (which names the real repair), a root-only one
 *    says that root applies it (RDA-1002).
 *
 * Pure: types from the registry, nothing else.
 */

import type { ReconcileApplyPolicy, ReconcileReport } from '../reconcile/registry.ts';

/**
 * The report-detail keys under which the registered definitions name what they
 * could not judge or repair. An owner writes a list, a per-key record, a count or
 * one reason sentence; `unitsOf` reads them all. A definition that gives the fact a
 * new name adds it here (gate: reconcile_apply_policy_native P6).
 */
const UNRESOLVED_KEYS = [
	'missing',
	'held',
	'kept_held',
	'failed',
	'skipped',
	'suspect',
	'unreadable',
	'unreachable',
	'unjudgeable',
	'unrecorded',
	'refused',
	'validation_error',
	// left out by the comparison itself, under the name their owner gives them
	'locked',
	'heldOnApply',
	'recent',
	'sourceless',
	'shared_tables',
	'sublawRefused',
	'unrecoverable',
	'project_missing',
] as const;

/** How many units one detail value names: list length, record size, count, or one reason. */
function unitsOf(value: unknown): number {
	if (typeof value === 'number') return value;
	if (typeof value === 'string') return value === '' ? 0 : 1;
	if (value === null || typeof value !== 'object') return 0;
	return Object.keys(value).length;
}

/** `failed 2, unreadable 1` — empty when the run judged and repaired everything it met. */
function unresolvedUnits(report: ReconcileReport): string {
	return UNRESOLVED_KEYS.map((key) => ({ key, units: unitsOf(report.detail[key]) }))
		.filter(({ units }) => units > 0)
		.map(({ key, units }) => `${key} ${units}`)
		.join(', ');
}

/** What the sentence needs beside the report; the defaults are an ordinary, unscoped run. */
export interface ReconcileVerdictContext {
	/** registry.ts applyPolicyOf / applyPolicyReason of the definition that ran. */
	policy?: ReconcileApplyPolicy;
	policyReason?: string | null;
	/** Scope values that name nothing this install knows: a definition matches no record by them. */
	unknownScope?: readonly string[];
}

/** The closing advice of a dry run that found drift, by who may apply it. */
function dryRunAdvice({ policy, policyReason }: ReconcileVerdictContext): string {
	if (policy === 'refused') return `It cannot be applied here: ${policyReason ?? 'report-only'}`;
	if (policy === 'root') return 'Only the root user can apply it';
	return 'Run with apply to repair';
}

/** The part of the sentence that keeps it from reading as a clean result. */
function unresolvedNote(report: ReconcileReport, unknownScope: readonly string[]): string {
	const units = unresolvedUnits(report);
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
