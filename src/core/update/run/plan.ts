/**
 * THE RUN PLANNER (update audit 2026-10-29, design §3.1; owner decisions D-1,
 * D-2, D-4, D-7): installed state + target release + the catalog → the ordered
 * phase list of one run, or a refusal. Pure — it is also the dry run.
 *
 * A run walks every catalog release after the installed one up to the target,
 * in version order, and runs their declared steps (D-1) with ONE code swap —
 * the target's tree carries every intermediate release's migrations, scripts
 * and tools:
 *
 *   1. every `ontology` step placed BEFORE its release's `code` step (an
 *      ontology precondition, `min`) — they gate the swap, so they come first;
 *   2. one `code` step, of the target release;
 *   3. then each release's remaining steps in its declared order (ontology,
 *      schema, data, ancillary) — a schema phase applies that release's
 *      migrations (the ledger names each file's release), a data phase its rung;
 *   4. then what every code swap owes and no release declared (withOwedPhases):
 *      a schema phase and an ancillary phase of the target.
 *
 * The endpoints carry the data model (version_contract.ts) so the journal can
 * say, before anything runs, whether this run crosses one (D-2).
 */

import { dataVersionOf, RELEASE_PLANS, UPDATE_CATALOG } from '../catalog.ts';
import type { ReleasePlan, ReleaseStep } from '../catalog_file.ts';
import { leavesNightlyBehind, parseReleaseVersion } from '../release_identity.ts';
import { compareVersionArrays, DATA_LINE_START, formatVersion } from '../version.ts';
import { dataModelOf } from '../version_contract.ts';
import type { RunEndpoint, RunJournal } from './journal.ts';

export type PlanRefusal =
	| 'release_unreadable'
	| 'release_unknown'
	| 'not_forward'
	| 'model_unknown'
	| 'data_ahead';

export type RunPlan =
	| {
			ok: true;
			from: RunEndpoint;
			to: RunEndpoint;
			plan: RunJournal['plan'];
			releasePlans: Record<string, ReleasePlan>;
			/** ontologyOnlyPlan: the operator's narrowing (RunJournal.ontology_scope). */
			ontologyScope?: string[];
			/** ontologyOnlyPlan: the operator's picked master (RunJournal.ontology_source). */
			ontologySource?: string;
	  }
	| { ok: false; refusal: PlanRefusal; detail: string };

type Plans = Readonly<Record<string, ReleasePlan>>;

/** The two triples of a run, and which end is a nightly (`X.Y.Z-dev`). */
interface Span {
	from: number[];
	to: number[];
	/** The installed nightly's own release is still to walk (leavesNightlyBehind). */
	ownTriple: boolean;
	toNightly: boolean;
}

/**
 * The releases a run walks, ascending: those after `from` up to and including `to`.
 *
 * A NIGHTLY carries no data change of the release it names (VERSIONING_SPEC D2), so
 * (RDA-717): leaving one walks that release too — `7.1.0-dev` → `7.1.0` or beyond
 * still owes 7.1.0's data and ontology steps (a newer nightly of the same triple
 * owes nothing) — and a run TO one leaves that release's data step for its tag.
 */
function walk(plans: Plans, span: Span): ReleasePlan[] {
	const { from, to, toNightly, ownTriple } = span;
	return Object.values(plans)
		.map((plan) => ({ plan, triple: tripleOf(plan.version) ?? [] }))
		.filter(
			({ triple }) =>
				compareVersionArrays(triple, from) >= (ownTriple ? 0 : 1) &&
				compareVersionArrays(triple, to) <= 0,
		)
		.sort((a, b) => compareVersionArrays(a.triple, b.triple))
		.map(({ plan, triple }) =>
			toNightly && compareVersionArrays(triple, to) === 0 ? withoutDataSteps(plan) : plan,
		);
}

function withoutDataSteps(plan: ReleasePlan): ReleasePlan {
	return { ...plan, steps: plan.steps.filter((step) => step.kind !== 'data') };
}

/** The data version the run ends at: a tagged target's own, never a nightly's claim (see walk). */
function targetDataOf(
	input: Pick<Parameters<typeof planRun>[0], 'installedData' | 'targetData'>,
	span: Span,
	releases: readonly ReleasePlan[],
): readonly number[] {
	if (span.toNightly) return dataAfter(releases, input.installedData);
	return input.targetData ?? dataVersionOf(UPDATE_CATALOG, span.to, true);
}

/** The data version a run to a nightly ends at: its last walked data step, else the installed one. */
function dataAfter(releases: readonly ReleasePlan[], installed: readonly number[]): number[] {
	const moved = releases.filter((plan) => plan.steps.some((step) => step.kind === 'data')).at(-1);
	return (moved && tripleOf(moved.version)) ?? [...installed];
}

/**
 * RDA-1735 — a nightly's code works on the data of the last data release BELOW the one it
 * names (dataVersionOf, untagged). A database a prerelease of that release already moved
 * stands above it: the nightly would boot over data newer than its code, stand still and
 * finish nothing. Refused here, before the backup and the swap.
 */
function dataAheadOfNightly(
	plans: Plans,
	span: Span,
	installed: readonly number[],
): readonly number[] | null {
	if (!span.toNightly) return null;
	const carried = Object.values(plans)
		.filter((plan) => plan.steps.some((step) => step.kind === 'data'))
		.map((plan) => tripleOf(plan.version) ?? [])
		.filter((triple) => compareVersionArrays(triple, span.to) < 0)
		.reduce<readonly number[]>(
			(newest, triple) => (compareVersionArrays(triple, newest) > 0 ? triple : newest),
			DATA_LINE_START,
		);
	return compareVersionArrays(installed, carried) > 0 ? carried : null;
}

function tripleOf(release: string): number[] | null {
	const parsed = parseReleaseVersion(release);
	return parsed === null ? null : [...parsed.triple];
}

/** A release's steps split at its code step: the ontology preconditions before, the rest after. */
function splitAtCode(plan: ReleasePlan): { pre: ReleaseStep[]; post: ReleaseStep[] } {
	const code = plan.steps.findIndex((step) => step.kind === 'code');
	return {
		pre: plan.steps.slice(0, Math.max(code, 0)).filter((step) => step.kind === 'ontology'),
		post: plan.steps.slice(code + 1),
	};
}

/** The ordered phases of a walk (see the header). */
export function phasesOf(releases: readonly ReleasePlan[], target: string): RunJournal['plan'] {
	const split = releases.map((plan) => ({ release: plan.version, ...splitAtCode(plan) }));
	return [
		...split.flatMap(({ release, pre }) => pre.map((step) => ({ release, step }))),
		{ release: target, step: { kind: 'code' } },
		...split.flatMap(({ release, post }) => post.map((step) => ({ release, step }))),
	];
}

/** An endpoint: the release, its data version, the data model. */
function endpoint(release: string, data: readonly number[], plans: Plans): RunEndpoint | null {
	const model = dataModelOf(data, plans);
	return model === null
		? null
		: { release, data: formatVersion(data), model: formatVersion(model) };
}

/**
 * Plan the run from the installed release (and the data version its database
 * stands at) to `target`. Refuses an unreadable or uncatalogued target, a
 * target triple below the installed one, a nightly whose code is behind the database
 * (dataAheadOfNightly), or a data model it cannot name. A
 * same-triple target walks no release: the swap and the phases it owes (see walkSpan)
 * — unless a nightly is left for the release it names (see walk).
 */
export function planRun(input: {
	installedRelease: string;
	installedData: readonly number[];
	target: string;
	plans?: Plans;
	targetData?: readonly number[];
}): RunPlan {
	const plans = input.plans ?? RELEASE_PLANS;
	const span = walkSpan(plans, input);
	if (!('from' in span)) return span;
	const carried = dataAheadOfNightly(plans, span, input.installedData);
	if (carried !== null) {
		return {
			ok: false,
			refusal: 'data_ahead',
			detail: `The database is at data version ${formatVersion(input.installedData)} and the developer build ${input.target} works on ${formatVersion(carried)}: a developer build carries no data change of the release it names. Wait for the next prerelease, or for the release itself`,
		};
	}
	const releases = walk(plans, span);
	const targetData = targetDataOf(input, span, releases);
	const start = endpoint(input.installedRelease, input.installedData, plans);
	const end = endpoint(input.target, targetData, plans);
	if (start === null || end === null) {
		return {
			ok: false,
			refusal: 'model_unknown',
			detail: 'a data model of this walk is not in the catalog',
		};
	}
	const releasePlans = Object.fromEntries(releases.map((plan) => [plan.version, plan]));
	const phases = withOwedPhases(phasesOf(releases, input.target), formatVersion(span.to));
	return { ok: true, from: start, to: end, plan: phases, releasePlans };
}

/**
 * The phases EVERY code swap owes its target tree, in order, whatever its releases
 * declared:
 *  - `schema`: a run with a code phase OWNS the new tree's boot migrations
 *    (run/boot.ts: the boot skips them), so the plan must apply them — else a new
 *    migration is never applied and post-verify (schema_clean) rolls a healthy
 *    build back (review 2026-10-30 #3);
 *  - `ancillary`: the same boot also skips the search-store provisioning, and no
 *    boot registers tools: without this phase the release's tools, search stores
 *    and media rules stay the previous build's under a CONFIRMED run (RDA-088).
 */
const CODE_SWAP_OWES = ['schema', 'ancillary'] as const;

/**
 * Close a plan with every phase its code swap owes and nothing after the swap
 * declares — a same-triple run (a developer build, a prerelease → its stable: the
 * walk is empty), or releases that declared no such step. A plan with no code
 * phase is returned as it came. Also asked by the BOOTED target tree of a run an
 * older release planned (executor.ts settleCodePhase).
 */
export function withOwedPhases(plan: RunJournal['plan'], targetTriple: string): RunJournal['plan'] {
	const code = plan.findIndex((entry) => entry.step.kind === 'code');
	if (code === -1) return plan;
	const after = new Set(plan.slice(code + 1).map((entry) => entry.step.kind));
	const owed = CODE_SWAP_OWES.filter((kind) => !after.has(kind));
	return [...plan, ...owed.map((kind) => ({ release: targetTriple, step: { kind } }))];
}

/** The release triple of an endpoint's identity ('7.0.2-rc.1' → '7.0.2'), as its phases name it. */
export function releaseTripleOf(release: string): string {
	const triple = tripleOf(release);
	return triple === null ? release : formatVersion(triple);
}

/** The walk's two triples, or why it cannot be planned. */
function walkSpan(
	plans: Plans,
	input: { installedRelease: string; target: string },
): Extract<RunPlan, { ok: false }> | Span {
	const installed = parseReleaseVersion(input.installedRelease);
	const target = parseReleaseVersion(input.target);
	if (installed === null || target === null) {
		return {
			ok: false,
			refusal: 'release_unreadable',
			detail: `${input.installedRelease} → ${input.target}`,
		};
	}
	const [from, to] = [[...installed.triple], [...target.triple]];
	// The SAME triple (a prerelease → its stable, a developer build of the
	// installed release) walks no catalog release: a code-only run, whose
	// identity move code_update.ts judges (version_walk.ts) — a nightly → its
	// release excepted (walk). It is never refused as unknown: the line start has
	// no catalog entry.
	const sameTriple = compareVersionArrays(to, from) === 0;
	if (!sameTriple && plans[formatVersion(to)] === undefined) {
		return {
			ok: false,
			refusal: 'release_unknown',
			detail: `${input.target} is in no catalog this run can read (this tree's, or the master's manifest)`,
		};
	}
	if (compareVersionArrays(to, from) < 0) {
		return {
			ok: false,
			refusal: 'not_forward',
			detail: `${input.target} is not ahead of ${input.installedRelease}`,
		};
	}
	return { from, to, ownTriple: leavesNightlyBehind(installed, target), toNightly: target.dev };
}

/**
 * The plan of an ONTOLOGY-ONLY run (the maintenance panel's Update ontology):
 * the installed release stays, one ontology phase updates every shared TLD
 * this install takes from its sources (run/ontology_phase.ts). No code phase,
 * so no restart, and a failure is a pre-swap failure (the previous code is the
 * running code).
 */
export function ontologyOnlyPlan(input: {
	installedRelease: string;
	installedData: readonly number[];
	plans?: Plans;
	scope?: string[];
	source?: string;
}): RunPlan {
	const here = endpoint(input.installedRelease, input.installedData, input.plans ?? RELEASE_PLANS);
	if (here === null) {
		return {
			ok: false,
			refusal: 'model_unknown',
			detail: 'the installed data model is not in the catalog',
		};
	}
	const plan = [{ release: input.installedRelease, step: { kind: 'ontology' as const } }];
	const scope = input.scope === undefined ? {} : { ontologyScope: input.scope };
	const source = input.source === undefined ? {} : { ontologySource: input.source };
	return { ok: true, from: here, to: here, plan, releasePlans: {}, ...scope, ...source };
}
