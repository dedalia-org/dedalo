/**
 * The in-process operational counter STORE (audit S2-37) — a LEAF: it imports
 * nothing, so anything that only counts (the swallow doors, logError, the
 * observer laws, the db pool hook) depends on nothing but this file.
 *
 * A tiny process-lifetime registry: plain named integers (no persistence, no
 * cardinality), the request-latency aggregate, and the gauge providers the
 * owning subsystems register at boot. The admin endpoint that READS all of it
 * — and lazily reaches media jobs, background tools and the session gate to
 * do so — is counters.ts; keeping it out of this file is what keeps a counting
 * module out of the endpoint's import graph (lazy_scc_tripwire).
 *
 * Gate: ops_observability.test.ts asserts this file has no import.
 */

const counters = new Map<string, number>();

/**
 * Named gauge providers, registered at BOOT by the subsystems that own them
 * (the cache_invalidation inversion pattern): core/api must not import
 * src/diffusion — the diffusion boundary tripwire allows exactly two seams —
 * so startServer's diffusion boot chain registers the diffusion gauge here.
 */
export type GaugeProvider = () => Promise<Record<string, unknown>> | Record<string, unknown>;
const gaugeProviders = new Map<string, GaugeProvider>();

export function registerOpsGauge(name: string, provider: GaugeProvider): void {
	gaugeProviders.set(name, provider);
}

/** The registered gauge providers, in registration order (read by the endpoint). */
export function opsGaugeProviders(): ReadonlyMap<string, GaugeProvider> {
	return gaugeProviders;
}

/** Request latency aggregate (count/total/max — enough for "is it slow now"). */
const latency = { count: 0, totalMs: 0, maxMs: 0 };

/** A copy of the request latency aggregate. */
export function requestLatency(): { count: number; totalMs: number; maxMs: number } {
	return { ...latency };
}

export function incrementCounter(name: string, by = 1): void {
	counters.set(name, (counters.get(name) ?? 0) + by);
}

/** Feed one finished request into the aggregates (called by access_log.ts). */
export function observeRequest(status: number, ms: number): void {
	incrementCounter('requests_total');
	if (status >= 500) incrementCounter('requests_5xx');
	else if (status >= 400) incrementCounter('requests_4xx');
	latency.count += 1;
	latency.totalMs += ms;
	if (ms > latency.maxMs) latency.maxMs = ms;
}

/**
 * DB pool saturation hook (S2-32): the db layer calls this whenever a query
 * had to WAIT for a pooled connection.
 */
export function recordPoolWait(waitedMs: number): void {
	incrementCounter('db_pool_waits');
	incrementCounter('db_pool_wait_ms_total', Math.round(waitedMs));
}

/** Snapshot of the plain counters (tests + endpoint). */
export function getCounters(): Record<string, number> {
	return Object.fromEntries(counters.entries());
}

/** Reset (tests only). */
export function resetCountersForTests(): void {
	counters.clear();
	latency.count = 0;
	latency.totalMs = 0;
	latency.maxMs = 0;
}
