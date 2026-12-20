/**
 * Structured API access log + request gauges (audit S2-37, WS-E item 4).
 *
 * The minimum viable ops surface: ONE JSON line per API request on stdout —
 * `{ts, request_id, user_id, api, status, ms, error_code?, error_category?}`
 * (the error identity ONLY on an ok:false outcome) — enabled by DEDALO_ACCESS_LOG
 * (config.ops.accessLog; journald/systemd captures stdout, PRODUCTION.md).
 * Independent of the flag, requests slower than config.ops.slowRequestMs emit
 * a warn line, and every request feeds the in-memory counters the admin
 * counters endpoint aggregates (core/api/counters.ts).
 *
 * dispatchRqo calls this once per request from its logging wrapper — the
 * timing (`startedAt`, performance.now() based) and identity are already in
 * hand there; this module only formats and counts. No I/O beyond console.
 */

import { config } from '../../config/config.ts';
import { emit, type LogEvent } from '../log/emit.ts';
import { actionIdentifier } from '../log/sanitize.ts';
import { incrementCounter, observeRequest } from './counter_store.ts';

export interface AccessLogEntry {
	requestId: string;
	/** Resolved user id, or null for unauthenticated requests. */
	userId: number | null;
	apiClass: string;
	action: string;
	/** HTTP status of the dispatch outcome. */
	status: number;
	/** Wall-clock handler duration in milliseconds. */
	ms: number;
	/** Compact request-shape summary (dispatch summarizeRqo) — printed on the
	 * slow-request warn so a slow line is diagnosable after the fact. */
	detail?: string;
	/** Registered error code of an ok:false outcome (envelope v2); absent on success. */
	error_code?: string;
	/** Its category (caller/auth/permission/…); absent on success. */
	error_category?: string;
}

/**
 * `class::action` as a log may print it: each half only when it IS an identifier
 * (log/sanitize.ts actionIdentifier, P3-3) — an unauthenticated caller chooses both, and
 * the unknown-action refusal reaches this line before any gate has vetted them.
 */
export function apiIdentifier(apiClass: unknown, action: unknown): string {
	return `${actionIdentifier(apiClass)}::${actionIdentifier(action)}`;
}

/**
 * The access line as an event — ALWAYS rendered as JSON (a documented machine contract,
 * PRODUCTION.md §5): `{ts, severity, subsystem:"api", event:"access", request_id, type:
 * "access", user_id, api, status, ms, error_code?, error_category?}`. Pure, so the gate pins
 * the exact key set without the boot-frozen flag (structured_log_native).
 */
export function accessLogEvent(
	entry: AccessLogEntry,
	api = apiIdentifier(entry.apiClass, entry.action),
	ms = Math.round(entry.ms * 10) / 10,
): LogEvent {
	return {
		severity: 'info',
		subsystem: 'api',
		event: 'access',
		requestId: entry.requestId,
		fields: {
			type: 'access',
			user_id: entry.userId,
			api,
			status: entry.status,
			ms,
			error_code: entry.error_code,
			error_category: entry.error_category,
		},
	};
}

/** Log one finished API request (call unconditionally; flags are checked here). */
export function logApiAccess(entry: AccessLogEntry): void {
	const ms = Math.round(entry.ms * 10) / 10;
	const api = apiIdentifier(entry.apiClass, entry.action);
	observeRequest(entry.status, ms);
	// One parseable JSON object per line — the documented log contract (PRODUCTION.md §5).
	if (config.ops.accessLog) emit(accessLogEvent(entry, api, ms), 'json');
	if (config.ops.slowRequestMs > 0 && ms >= config.ops.slowRequestMs) {
		incrementCounter('requests_slow');
		emit({
			severity: 'warn',
			subsystem: 'slow-request',
			event: 'request.slow',
			requestId: entry.requestId,
			fields: {
				api,
				ms,
				threshold_ms: config.ops.slowRequestMs,
				user: entry.userId ?? 'anon',
				// The request shape — caller-chosen text, so a FIELD: escaped and capped.
				detail: entry.detail === '' ? undefined : entry.detail,
			},
		});
	}
}
