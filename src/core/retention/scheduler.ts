/**
 * RETENTION SCHEDULER — applies the configured windows by itself: once shortly
 * after boot, then daily (registry.ts + prune.ts, audit 2026-08-26 P2-9).
 *
 * SCHEDULED RUNS APPLY, unlike the reconcile scheduler's dry default, and that
 * asymmetry is deliberate: a reconcile REPAIRS drift between two stores and an
 * operator wants to see it before it happens, while a retention window is a
 * decision already taken — the operator set the number of days. A scheduler that
 * only reported would mean the window did nothing until someone remembered to
 * run a command, which is the state P2-9 exists to end.
 *
 * It is NOT idle at defaults (RCX-184): `error_reports` (90 days and 100000
 * rows), terminal `diffusion_jobs` (7 days) and expired `session_store` rows
 * (about a day) carry non-zero default windows; only `matrix_activity` and the
 * `diffusion_publication_ledger` default to 0 (keep everything). So
 * DEDALO_RETENTION_SCHEDULER_ENABLED=false is REQUIRED on an instance sharing a
 * database it does not own (a maintenance or smoke copy of the live one) —
 * armed, it deletes the live install's error reports and job history.
 * store_retention_tripwire holds this header and the catalog doc to the
 * registry: every window that prunes at defaults is named in both.
 *
 * Fire-and-forget and NON-FATAL, like every boot chore.
 */

import { registerOpsGauge } from '../api/counter_store.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { emit } from '../log/emit.ts';
import { listRetentions, runRetention } from './registry.ts';
import './prune.ts';

interface RetentionPassOptions {
	apply: boolean;
	signal?: AbortSignal;
	/** Rows per step of the batched prunes (default RETENTION_PRUNE_BATCH_ROWS). */
	batchRows?: number;
}

/**
 * Test seam (retention_prune_batched_native's SIGTERM-drain leg): the server
 * passes nothing. A gate needs the scheduled pass to start at once and to take
 * more than one batch, so the drain can land BETWEEN steps.
 */
export interface RetentionSchedulerOptions {
	/** Delay before the first pass (default FIRST_PASS_DELAY_MS). */
	firstPassDelayMs?: number;
	/** Rows per step of the batched prunes (default RETENTION_PRUNE_BATCH_ROWS). */
	batchRows?: number;
}

/** One pass over every registered store. Exported for the operator surfaces. */
export async function runRetentionPass(options: RetentionPassOptions): Promise<void> {
	for (const definition of listRetentions()) {
		if (definition.policy.kind === 'forever') continue;
		// SIGTERM drain: stop between stores (and, inside a batched prune, between
		// steps) — every step already committed stands.
		if (options.signal?.aborted === true) return;
		await runOneStore(definition.name, options);
	}
}

/** A prune that stopped before its window's end says so: it goes on once those days are saved. */
function reportHeld(store: string, heldFrom: unknown): void {
	if (typeof heldFrom !== 'string') return;
	emit({
		severity: 'warn',
		subsystem: 'retention',
		event: 'store_held',
		fields: { store, held_from: heldFrom },
	});
}

/** What the `retention` gauge says of a store that failed. */
function noteFailure(store: string): void {
	retentionFailureCount += 1;
	lastRetentionFailure = { store, at: new Date().toISOString() };
}

/** One store of a pass: logged when it found anything, never fatal. */
async function runOneStore(name: string, options: RetentionPassOptions): Promise<void> {
	try {
		const report = await runRetention(name, {
			apply: options.apply,
			signal: options.signal,
			batchRows: options.batchRows,
		});
		reportHeld(name, report.detail.held_from);
		if (report.deleted > 0 || report.candidates > 0) {
			console.log(
				`[retention] ${name}: ${report.candidates} candidate(s), ${report.deleted} removed`,
			);
		}
	} catch (error) {
		// SEC7-233: counted and logged; the gauge names the store.
		noteFailure(name);
		reportDegraded('retention', 'store_pass_failed', error, { store: name });
	}
}

// Process-lifetime timer/abort/gauge handles (module_state_tripwire allowlisted):
// armed by startRetentionScheduler, released by stopRetentionScheduler (SIGTERM).
let firstTimer: ReturnType<typeof setTimeout> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let started = false;
let inFlight = false;
let retentionFailureCount = 0;
let lastRetentionFailure: { store: string; at: string } | null = null;
let drain: AbortController | null = null;

/** The `retention` gauge of /api/v1/counters. The cause of a failure is only in the log (P2-23). */
function retentionGauge(): Record<string, unknown> {
	return {
		in_flight: inFlight,
		failures: retentionFailureCount,
		last_failure: lastRetentionFailure,
	};
}

const DAILY_MS = 24 * 60 * 60 * 1000;
/** Let the server finish booting before the first pass touches the database. */
const FIRST_PASS_DELAY_MS = 60_000;

export function startRetentionScheduler(options: RetentionSchedulerOptions = {}): void {
	if (started) return;
	started = true;
	registerOpsGauge('retention', retentionGauge);
	const controller = new AbortController();
	drain = controller;
	const pass = (): void => {
		if (inFlight) return;
		inFlight = true;
		void runRetentionPass({
			apply: true,
			signal: controller.signal,
			batchRows: options.batchRows,
		}).finally(() => {
			inFlight = false;
		});
	};
	firstTimer = setTimeout(pass, options.firstPassDelayMs ?? FIRST_PASS_DELAY_MS);
	firstTimer.unref?.();
	timer = setInterval(pass, DAILY_MS);
	timer.unref?.();
}

export function stopRetentionScheduler(): void {
	if (firstTimer !== null) clearTimeout(firstTimer);
	firstTimer = null;
	if (timer !== null) clearInterval(timer);
	timer = null;
	drain?.abort();
	drain = null;
	inFlight = false;
	started = false;
}
