/**
 * Non-fatal, fire-and-forget boot cache warm-ups and external DB downloads (Q4.4).
 * Caller gates on `!smokeBoot`.
 */

import { reportDegraded } from '../../errors/swallow.ts';
import { emit } from '../../log/emit.ts';

/**
 * Boot data-cache PRE-WARM (boot backlog #5): the lang-independent ontology
 * caches that gate the FIRST interactive paint (the menu area walk and the
 * active-TLD list) fill before the first request instead of on it.
 */
export function startDataCachePrewarm(): void {
	void (async () => {
		try {
			const startedAt = performance.now();
			// lazy:cold boot-only pre-warm loads menu area walk once
			const { collectAreaRows } = await import('../../ontology/area_walk.ts');
			// lazy:cold boot-only pre-warm loads active TLDs once
			const { getActiveTlds } = await import('../../db/dd_ontology.ts');
			await Promise.all([collectAreaRows(), getActiveTlds()]);
			emit({
				severity: 'info',
				subsystem: 'boot',
				event: 'data_cache_prewarm',
				fields: { ms: Math.round(performance.now() - startedAt) },
			});
		} catch (error) {
			reportDegraded('boot', 'data_cache_prewarm', error);
		}
	})();
}

/** How often a running server looks at its country database again. */
const GEOIP_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

async function ensureCountryDb(): Promise<void> {
	// lazy:cold GeoIP DB initialization: at boot, then once a day
	const { ensureGeoipDb } = await import('../../geoip/ensure.ts');
	await ensureGeoipDb();
}

/**
 * GeoIP country database (section Activity dd542 IP→country resolution).
 * Fire-and-forget and non-fatal: server-side download of DB-IP Country Lite
 * must never block boot.
 *
 * Run at boot and then DAILY: the server stays up for months, so a boot-only check never
 * refreshed the monthly database, and a first download that failed was not tried again
 * until the next restart (RDA-1170). The policy (enabled / auto-update / 30 days) is
 * ensureGeoipDb's; this only calls it. The timer never holds the process open.
 */
export function startGeoipInit(
	ensure: () => Promise<void> = ensureCountryDb,
	everyMs: number = GEOIP_CHECK_INTERVAL_MS,
): ReturnType<typeof setInterval> {
	const check = (): void => {
		void ensure().catch((error) => reportDegraded('geoip', 'country_db_check', error));
	};
	check();
	const timer = setInterval(check, everyMs);
	timer.unref?.();
	return timer;
}
