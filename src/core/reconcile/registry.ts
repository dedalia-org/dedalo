/**
 * RECONCILE REGISTRY — the ONE shape every cross-store reconcile takes
 * (audit 2026-08-26 S-10).
 *
 * THE DEFECT THIS CLOSES. Dédalo keeps several derived or paired stores next to
 * the matrix: the media tree, the `files_info` disk cache inside the media
 * column, observer mirror slots, the RAG vector index, the publication marker
 * store, the `dd_ontology` projection of its source records, the hierarchy
 * registry's provisioning. Each pair can drift (a restore, a bypass write, a
 * crash between two commits), and each had grown its OWN reconcile — a widget
 * action here, a CLI there, a boot fire-and-forget, an injected callback —
 * with no common way to LIST them, RUN them dry, or SEE their last verdict.
 * An operator on restore day had to know seven doors.
 *
 * WHAT THIS IS. A registry of `ReconcileDefinition`s. Each owner module keeps
 * its logic untouched and exports ONE definition: what it compares, how it is
 * scheduled, and a `run({apply})` that reports drift without writing (the
 * default) or repairs it. The registry remembers the last run per name and
 * publishes them as ONE ops gauge (`reconcile` on GET /api/v1/counters). The
 * doors are then generic: the `reconcile_status` maintenance widget,
 * `scripts/reconcile.ts`, and the boot/interval scheduler (scheduler.ts).
 *
 * The census gate (test/unit/reconcile_registry_tripwire.test.ts) derives every
 * reconcile-shaped module in the tree and demands it be registered here with
 * every facet, or sit in a shrink-only exemption with a reason — so an eighth
 * reconcile cannot land as an eighth shape.
 *
 * SHRINK-ONLY: `REGISTERED_NAMES` below is the closed set the assembly
 * (catalog.ts) must produce; `registerReconcile` refuses a name outside it, so a
 * new reconcile is a deliberate edit here AND a catalog entry, never a drive-by.
 */

import { registerOpsGauge } from '../api/counter_store.ts';
import { DedaloError } from '../errors/dedalo_error.ts';

/**
 * When a reconcile runs by itself (scheduler.ts runs them).
 *  - `operator`: only when an operator asks (widget/CLI). The default for
 *    anything that walks a large store or repairs destructively.
 *  - `boot`: after the server listens (cheap hygiene) — until a run completes:
 *    a DEFERRED run (ReconcileReport.deferred) is re-armed.
 *  - `{ everyMs }`: on an interval while the server lives, `atBoot` also once
 *    after it listens; a deferred run is re-armed sooner than the period.
 */
export type ReconcileSchedule = 'operator' | 'boot' | { everyMs: number; atBoot?: boolean };

/** The scope a run may be narrowed to — per definition (see `scopeLabel`). */
export type ReconcileScope = readonly string[];

export interface ReconcileRunOptions {
	/** false (default everywhere) = dry run: report drift, write nothing. */
	apply: boolean;
	/** Narrow the run (definition-specific; `scopeLabel` says what a value is). */
	scope?: ReconcileScope;
	/**
	 * The CALLER's abort (e.g. the running job's stop / deadline — media/job_scope.ts
	 * currentJobSignal). `runReconcile` composes it with the registry's own
	 * shutdown abort ({@link abortInFlightReconciles}) and hands the definition
	 * the composed signal; a long-running definition checks it between units
	 * and throws a typed error, which `runReconcile` records like any failure.
	 * A definition that walks nothing large may ignore it.
	 */
	signal?: AbortSignal;
	/**
	 * WHO RUNS IT (RCY-070): the user whose request started this run — the
	 * maintenance operator who pressed it (reconcile_status), or the superuser id
	 * named EXPLICITLY by a root-only door (the CLI runs as the install's OS
	 * owner). A definition whose apply WRITES records attributes every write to
	 * this actor and judges it under the actor's own grants; it refuses an apply
	 * with no actor (`internal.invariant`) rather than writing as the superuser.
	 * Absent = a system run (boot / interval schedule, post-restore plan): only
	 * definitions that write no curated record may apply there.
	 */
	actorUserId?: number;
}

/** What a run met and did not judge or repair, counted under the owner's own word for it. */
export type UnjudgedUnits = Readonly<Record<string, number>>;

export interface ReconcileReport {
	/** Units of disagreement found between the two stores (0 = in sync when `unjudged` is empty). */
	drift: number;
	/** Units repaired by THIS run (always 0 on a dry run). */
	applied: number;
	/**
	 * What the run met and could not judge, or will not repair: a store it could not read, a
	 * record held or skipped, a write that failed (build it with {@link unjudgedUnits}). REQUIRED:
	 * drift 0 beside one of these is not "in sync", and only the definition knows it. Read by
	 * every door that says how a run ended (run_message.ts, post_restore.ts, the CLI).
	 */
	unjudged: UnjudgedUnits;
	/** The owner's own report — whatever its consumers already read. */
	detail: Record<string, unknown>;
	/**
	 * Set when an APPLY could not happen NOW and nothing was applied (another
	 * writer held the store past the run's bound — media_index's fence): the
	 * repair is still owed, and the scheduler re-arms the run until one completes.
	 * `reason` names what held it off. Absent on a run that completed.
	 */
	deferred?: { reason: string };
	/**
	 * Set when an APPLY was REFUSED by the definition's own precondition and
	 * nothing was applied (machine names: the ontology does not define the
	 * tipos yet, or an unscoped apply on an ontology server). Unlike `deferred`
	 * it is NOT owed: re-running unchanged gets the same answer, so the
	 * scheduler does not re-arm it. `reason` says what the operator must change.
	 * Never folded into `detail` — a refusal the operator cannot see reads as
	 * "applied 0" (WC-2026-11-05-reconcile-apply-refused).
	 */
	refused?: { reason: string };
}

export interface ReconcileDefinition {
	/** Stable identifier — the widget/CLI/gauge key. */
	name: string;
	/** The two stores compared, in the owner's words. Must differ. */
	stores: readonly [string, string];
	/** One operator sentence: what drift means here and what apply does. */
	description: string;
	/** What a `scope` entry is (a section tipo, a TLD, …); null when unscopable. */
	scopeLabel: string | null;
	schedule: ReconcileSchedule;
	/**
	 * A SCHEDULED run applies rather than reports. Only for a repair that is
	 * pure hygiene (idempotent, non-destructive) — say why.
	 */
	autoApply?: { reason: string };
	/**
	 * An OPERATOR apply through the maintenance door (reconcile_status.run_reconcile) is
	 * root-only, not merely global admin — say why. Scheduled / post-restore runs carry no
	 * principal and are unaffected; the owner's own root door may still apply.
	 */
	applyRootOnly?: { reason: string };
	/**
	 * An APPLY is never offered through the registry's doors (widget, CLI, scheduler):
	 * the repair has its own door — say which, and why. `runReconcile` refuses such an
	 * apply BEFORE `run` (`request.invalid`, nothing recorded), and the doors publish it
	 * as `applyPolicyOf` = `'refused'` so no client offers a button that cannot succeed.
	 * Exclusive with `applyRootOnly` and `autoApply` (both are about an apply that runs).
	 */
	applyRefused?: { reason: string };
	/**
	 * An APPLY rewrites what the serving process holds in its in-process caches
	 * (dd_ontology, record data) — say what. The CLI is another process, so it refuses
	 * the apply while any other client holds the database (`recovery.writers_active`):
	 * the running server would go on answering from the old rows (RDA-1403). The
	 * widget and the scheduler run inside the server and are unaffected.
	 */
	applyInServer?: { reason: string };
	/** The repo-relative modules this definition wraps (owner + shells) — the census maps hits through it. */
	sources: readonly string[];
	run(options: ReconcileRunOptions): Promise<ReconcileReport>;
}

/** How many units one value names: a count, a list's length, a record's size, or one reason. */
function unitsOf(value: unknown): number {
	if (typeof value === 'number') return value;
	if (typeof value === 'string') return value === '' ? 0 : 1;
	if (value === null || typeof value !== 'object') return 0;
	return Object.keys(value).length;
}

/** A report's `unjudged`, from the owner's counts, lists or reason sentences; the empty ones left out. */
export function unjudgedUnits(named: Readonly<Record<string, unknown>>): UnjudgedUnits {
	return Object.fromEntries(
		Object.entries(named)
			.map(([word, value]) => [word, unitsOf(value)] as const)
			.filter(([, units]) => units > 0),
	);
}

/** `failed 2, unreadable 1`; empty when the run judged and repaired everything it met. */
export function unjudgedNote({ unjudged }: Pick<ReconcileReport, 'unjudged'>): string {
	return Object.entries(unjudged)
		.map(([word, units]) => `${word} ${units}`)
		.join(', ');
}

/** The last outcome the registry saw for one definition. */
export interface ReconcileRunRecord {
	name: string;
	apply: boolean;
	scope: ReconcileScope | null;
	ranAt: string;
	durationMs: number;
	drift: number;
	applied: number;
	/** The report's `deferred.reason` — the apply did not happen and is owed — else null. */
	deferred: string | null;
	/** The report's `refused.reason` — the apply was refused, nothing applied, not owed — else null. */
	refused: string | null;
	/**
	 * Set when the run threw: the DedaloError CODE (or `internal.unexpected`
	 * for an untyped throw) — never the exception text, which goes to the log.
	 * drift/applied are then 0 and meaningless.
	 */
	error: string | null;
}

/**
 * The CLOSED set of registered reconciles (shrink/grow deliberately, with the
 * catalog). Order = the widget/CLI listing order.
 */
export const REGISTERED_NAMES: readonly string[] = [
	'counters_media',
	'files_info',
	'observer_mirrors',
	'media_index',
	'rag_index',
	'ontology',
	'ontology_identifiers',
	'ontology_machine_names',
	'ontology_machine_names_strays',
	'hierarchy',
	'public_tier',
	'publication_apis',
	'media_copy',
	'publication_probe',
	'rich_text_images',
	'web_image_exposure',
	'portal_declared_order',
	'ddo_self_depth',
	'wiped_filter_projects',
	'record_missing_defaults',
];

// Process-lifetime registry state (module_state_tripwire allowlisted): the
// definitions are boot-stable wiring, the run records are ops visibility — the
// same lifecycle as core/api/counter_store.ts gaugeProviders.
const definitions = new Map<string, ReconcileDefinition>();
const lastRuns = new Map<string, ReconcileRunRecord>();
// One controller per run IN FLIGHT through runReconcile, added before `run` and
// removed when it settles — so the SIGTERM drain (scheduler.ts
// stopReconcileScheduler → abortInFlightReconciles) can stop a long sweep a
// request or a job is awaiting, without poisoning a later run (each run gets a
// fresh controller). Holds controllers only, no request identity.
const inFlightAborts = new Set<AbortController>();

/** Register one definition. Idempotent per name (same object re-registered = no-op). */
export function registerReconcile(definition: ReconcileDefinition): void {
	validateDefinition(definition);
	const existing = definitions.get(definition.name);
	if (existing !== undefined && existing !== definition) {
		throw new DedaloError('internal.invariant', {
			message: `reconcile '${definition.name}' registered twice with different definitions`,
		});
	}
	definitions.set(definition.name, definition);
	ensureGauge();
}

/** The reason-required facets: each one declared must say why; a refused apply excludes the others. */
function facetProblems(definition: ReconcileDefinition): string[] {
	const facets = {
		autoApply: definition.autoApply,
		applyRootOnly: definition.applyRootOnly,
		applyRefused: definition.applyRefused,
		applyInServer: definition.applyInServer,
	};
	const problems = Object.entries(facets).flatMap(([facet, value]) =>
		value !== undefined && value.reason.trim() === '' ? [`${facet} needs a reason`] : [],
	);
	if (
		definition.applyRefused !== undefined &&
		(definition.applyRootOnly !== undefined || definition.autoApply !== undefined)
	) {
		problems.push('applyRefused excludes applyRootOnly and autoApply (an apply that never runs)');
	}
	return problems;
}

/**
 * Who may APPLY a definition through the registry's operator doors — the ONE derivation
 * every door publishes (the reconcile_status row, the CLI listing):
 *  - `'refused'` — nobody: `applyRefused` (the repair has its own door);
 *  - `'root'`    — the root user only: `applyRootOnly`;
 *  - `'admin'`   — whoever may open the door (a global admin).
 */
export type ReconcileApplyPolicy = 'admin' | 'root' | 'refused';

export function applyPolicyOf(definition: ReconcileDefinition): ReconcileApplyPolicy {
	if (definition.applyRefused !== undefined) return 'refused';
	if (definition.applyRootOnly !== undefined) return 'root';
	return 'admin';
}

/** The declared reason behind a non-`'admin'` apply policy (null for `'admin'`). */
export function applyPolicyReason(definition: ReconcileDefinition): string | null {
	return definition.applyRefused?.reason ?? definition.applyRootOnly?.reason ?? null;
}

/** operator | boot | {everyMs > 0, atBoot?: boolean} — nothing else schedules a run. */
function isValidSchedule(schedule: ReconcileSchedule): boolean {
	if (schedule === 'operator' || schedule === 'boot') return true;
	return typeof schedule === 'object' && isValidInterval(schedule);
}

function isValidInterval(schedule: { everyMs: number; atBoot?: boolean }): boolean {
	const atBoot = schedule.atBoot;
	return (
		Number.isFinite(schedule.everyMs) &&
		schedule.everyMs > 0 &&
		(atBoot === undefined || typeof atBoot === 'boolean')
	);
}

/** The facet contract, enforced at registration so a half definition cannot hide. */
export function validateDefinition(definition: ReconcileDefinition): void {
	const problems: string[] = [];
	if (!REGISTERED_NAMES.includes(definition.name)) {
		problems.push(`name '${definition.name}' is not in REGISTERED_NAMES (registry.ts)`);
	}
	if (definition.stores.length !== 2 || definition.stores[0] === definition.stores[1]) {
		problems.push('stores must name two DIFFERENT stores');
	}
	if (definition.description.trim() === '') problems.push('description is empty');
	if (definition.sources.length === 0) problems.push('sources is empty');
	if (typeof definition.run !== 'function') problems.push('run is not a function');
	if (!isValidSchedule(definition.schedule)) {
		problems.push('schedule must be operator | boot | {everyMs > 0, atBoot?: boolean}');
	}
	problems.push(...facetProblems(definition));
	if (problems.length > 0) {
		throw new DedaloError('internal.invariant', {
			message: `reconcile definition '${definition.name}' is incomplete: ${problems.join('; ')}`,
		});
	}
}

/** Every registered definition, in REGISTERED_NAMES order. */
export function listReconciles(): ReconcileDefinition[] {
	return REGISTERED_NAMES.flatMap((name) => {
		const definition = definitions.get(name);
		return definition === undefined ? [] : [definition];
	});
}

export function getReconcile(name: string): ReconcileDefinition | null {
	return definitions.get(name) ?? null;
}

/** The last run record per name (null when it never ran in this process). */
export function lastReconcileRun(name: string): ReconcileRunRecord | null {
	return lastRuns.get(name) ?? null;
}

/**
 * A scope the definition cannot honour is refused: `[]` reads as EVERYTHING in several
 * owners, and an unscopable one would run whole while the record says it was narrowed
 * (RDA-1001).
 */
function scopeProblem(
	definition: ReconcileDefinition,
	scope: ReconcileScope | undefined,
): string | null {
	if (scope === undefined) return null;
	if (definition.scopeLabel === null) return 'it cannot be narrowed to a scope';
	if (scope.length === 0 || scope.some((entry) => entry.trim() === ''))
		return `an empty scope is not a scope (expected: ${definition.scopeLabel})`;
	return null;
}

/**
 * The registered definition `name` names, when this request may run it: unknown
 * names are `resource.not_found`; an APPLY of an `applyRefused` definition, and a
 * scope it cannot honour, are `request.invalid`. None is a run, so the caller records nothing.
 */
function runnableDefinition(
	name: string,
	{ apply, scope }: Pick<ReconcileRunOptions, 'apply' | 'scope'>,
): ReconcileDefinition {
	const definition = definitions.get(name);
	if (definition === undefined) {
		throw new DedaloError('resource.not_found', {
			message: `reconcile '${name}' is not registered`,
			coordinates: { reconcile: name },
		});
	}
	if (apply && definition.applyRefused !== undefined) {
		// Not a run: nothing ran, so nothing is recorded (the gauge keeps the last real run).
		throw new DedaloError('request.invalid', {
			message: `reconcile '${name}': apply is refused through the registry — ${definition.applyRefused.reason}`,
			publicMessage: `The '${name}' reconcile cannot be applied here: ${definition.applyRefused.reason}`,
			coordinates: { reconcile: name },
		});
	}
	const problem = scopeProblem(definition, scope);
	if (problem !== null) {
		throw new DedaloError('request.invalid', {
			message: `reconcile '${name}': ${problem}`,
			publicMessage: `The '${name}' reconcile was not run: ${problem}`,
			coordinates: { reconcile: name },
		});
	}
	return definition;
}

/**
 * Run one reconcile through the registry, so the outcome (or the failure) is
 * remembered and published. Rethrows after recording — a caller must still
 * see its error.
 */
export async function runReconcile(
	name: string,
	options: ReconcileRunOptions,
): Promise<{ report: ReconcileReport; record: ReconcileRunRecord }> {
	const definition = runnableDefinition(name, options);
	const startedAt = Date.now();
	const base = {
		name,
		apply: options.apply,
		scope: options.scope ?? null,
		ranAt: new Date(startedAt).toISOString(),
	};
	const controller = new AbortController();
	inFlightAborts.add(controller);
	const signal = runSignal(controller, options.signal);
	try {
		const report = await definition.run({ ...options, signal });
		const record: ReconcileRunRecord = {
			...base,
			durationMs: Date.now() - startedAt,
			drift: report.drift,
			applied: report.applied,
			deferred: report.deferred?.reason ?? null,
			refused: report.refused?.reason ?? null,
			error: null,
		};
		lastRuns.set(name, record);
		return { report, record };
	} catch (error) {
		recordRunFailure(base, startedAt, error);
		throw error;
	} finally {
		inFlightAborts.delete(controller);
	}
}

/**
 * The signal a run sees: the registry's own controller (abortInFlightReconciles)
 * joined with the caller's, when the caller passed one.
 */
function runSignal(
	controller: AbortController,
	callerSignal: AbortSignal | undefined,
): AbortSignal {
	return callerSignal === undefined
		? controller.signal
		: AbortSignal.any([controller.signal, callerSignal]);
}

/**
 * Remember a FAILED run (runReconcile's catch — the caller rethrows). The gauge
 * is a wire surface: record the CODE (a typed DedaloError's, else
 * `internal.unexpected`), log the text.
 */
function recordRunFailure(
	base: Pick<ReconcileRunRecord, 'name' | 'apply' | 'scope' | 'ranAt'>,
	startedAt: number,
	error: unknown,
): void {
	console.error(`[reconcile] ${base.name} (${base.apply ? 'apply' : 'dry'}) failed:`, error);
	lastRuns.set(base.name, {
		...base,
		durationMs: Date.now() - startedAt,
		drift: 0,
		applied: 0,
		deferred: null,
		refused: null,
		error: error instanceof DedaloError ? error.code : 'internal.unexpected',
	});
}

/**
 * Abort every run IN FLIGHT through runReconcile (the SIGTERM drain:
 * scheduler.ts stopReconcileScheduler). A definition honouring its signal stops
 * at its next unit and its run is recorded failed (typed); one that ignores it
 * runs on. Returns how many runs were signalled. Later runs are unaffected.
 */
export function abortInFlightReconciles(reason: string): number {
	const count = inFlightAborts.size;
	for (const controller of inFlightAborts) controller.abort(reason);
	return count;
}

/** The gauge payload: per registered name, its schedule and last run. */
export function reconcileGauge(): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const definition of listReconciles()) {
		const last = lastRuns.get(definition.name) ?? null;
		out[definition.name] = {
			schedule: definition.schedule,
			auto_apply: definition.autoApply !== undefined,
			...gaugeLastRun(last),
		};
	}
	return out;
}

/** The gauge's `last_*` keys for one name (all null before its first run). */
function gaugeLastRun(last: ReconcileRunRecord | null): Record<string, unknown> {
	if (last === null) {
		return {
			last_run_at: null,
			last_apply: null,
			last_drift: null,
			last_applied: null,
			last_deferred: null,
			last_refused: null,
			last_error: null,
		};
	}
	return {
		last_run_at: last.ranAt,
		last_apply: last.apply,
		last_drift: last.drift,
		last_applied: last.applied,
		last_deferred: last.deferred,
		last_refused: last.refused,
		last_error: last.error,
	};
}

let gaugeRegistered = false;
function ensureGauge(): void {
	if (gaugeRegistered) return;
	gaugeRegistered = true;
	registerOpsGauge('reconcile', reconcileGauge);
}

/** Tests only: forget run records (definitions stay — they are wiring). */
export function resetReconcileRunsForTests(): void {
	lastRuns.clear();
}
