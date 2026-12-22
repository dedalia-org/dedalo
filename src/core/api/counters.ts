/**
 * The admin counters endpoint (audit S2-37): GET /api/v1/counters, over the
 * leaf counter store (counter_store.ts — plain named integers, the request
 * latency aggregate, the registered gauges). It aggregates the gauges
 * that already exist piecemeal across subsystems: diffusion queue depths, the
 * media job manager's headroom, background tool jobs, request totals/latency
 * from the access-log path, and the DB-pool saturation counter (fed by the db
 * layer via recordPoolWait — wiring inside core/db/postgres.ts is WS-A's).
 *
 * SECURITY: the endpoint is session-gated AND global-admin-only — counters
 * leak operational shape (job names, load), never record data. Fail-closed
 * 404 like every other admin surface (no existence leak).
 */

import { edgeFailureResponse } from '../edge/failure.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { reportIssue } from '../errors/report_issue.ts';
import { globalAdminSessionFromCookie } from '../security/session_gate.ts';
import { getCounters, opsGaugeProviders, requestLatency } from './counter_store.ts';
import { getProcessPoison } from './process_health.ts';

// The store this endpoint reads lives in counter_store.ts, the import-free leaf. This
// module re-exports none of it: a module that COUNTS imports the leaf, never the
// endpoint (ops_observability.test.ts pins both — no re-export, and who loads this file).

/** The full aggregated payload served by the endpoint. */
export async function collectOpsCounters(): Promise<Record<string, unknown>> {
	const latency = requestLatency();
	const payload: Record<string, unknown> = {
		ts: new Date().toISOString(),
		pid: process.pid,
		uptime_s: Math.round(process.uptime()),
		rss_bytes: process.memoryUsage().rss,
		// TDZ poison latch (process_health.ts): poisoned=true means /health is
		// already 503 and the watchdog is about to recycle this process.
		process_poison: getProcessPoison(),
		counters: getCounters(),
		requests: {
			count: latency.count,
			avg_ms: latency.count > 0 ? Math.round((latency.totalMs / latency.count) * 10) / 10 : 0,
			max_ms: Math.round(latency.maxMs * 10) / 10,
		},
	};
	// Each gauge source is best-effort: a broken subsystem must not take the
	// diagnostics endpoint down with it (that is when it is needed most).
	for (const [name, provider] of opsGaugeProviders()) {
		try {
			payload[name] = await provider();
		} catch (error) {
			// The thrown value goes to the log; the payload carries the registered
			// body + request id (P2-23 — never raw exception text).
			payload[name] = { error: reportIssue(error, { subsystem: 'counters', subject: name }) };
		}
	}
	try {
		const { mediaJobs } = await import('../media/jobs.ts');
		payload.media_jobs = {
			has_headroom: mediaJobs.hasHeadroom(),
			// PER-LANE DEPTH (PERF-11) — the in-process twin of the diffusion queue's
			// depth. `has_headroom` alone is a boolean about ONE budget: it cannot say
			// which class of work is backed up, which is the only question worth asking
			// of a saturated box.
			lanes: mediaJobs.laneDepths(),
		};
	} catch (error) {
		payload.media_jobs = {
			error: reportIssue(error, { subsystem: 'counters', subject: 'media_jobs' }),
		};
	}
	try {
		const { getBackgroundJobStats } = await import('../tools/background.ts');
		payload.background_jobs = getBackgroundJobStats();
	} catch (error) {
		payload.background_jobs = {
			error: reportIssue(error, { subsystem: 'counters', subject: 'background_jobs' }),
		};
	}
	return payload;
}

/**
 * GET /api/v1/counters — session-gated, global-admin-only diagnostics.
 * Anything short of a session whose Principal is a global admin AS OF THIS
 * REQUEST (security/session_gate.ts) answers a plain 404 (fail-closed).
 */
export async function handleCountersRequest(
	request: Request,
	// server.ts routes by path + method only and does not thread its per-request
	// id here yet; a fresh one keeps `request_id` present and unique per response.
	requestId: string = crypto.randomUUID(),
): Promise<Response> {
	// The Principal, resolved for THIS request — never the login-time session stamp
	// (SEC-14: a demoted admin kept these counters for the session TTL).
	const session = await globalAdminSessionFromCookie(request.headers.get('cookie'));
	if (session === null) {
		// Converter-made (ERRORS_SPEC §4): the same 404 shape a route miss answers.
		return edgeFailureResponse(new DedaloError('resource.not_found'), requestId);
	}
	return new Response(JSON.stringify(await collectOpsCounters(), null, '\t'), {
		status: 200,
		headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
	});
}
