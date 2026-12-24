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

/**
 * GeoIP country database (section Activity dd542 IP→country resolution).
 * Fire-and-forget and non-fatal: server-side download of DB-IP Country Lite
 * must never block boot.
 */
export function startGeoipInit(): void {
	void (async () => {
		// lazy:cold boot-only GeoIP DB initialization runs once
		const { ensureGeoipDb } = await import('../../geoip/ensure.ts');
		await ensureGeoipDb();
	})().catch((error) => {
		reportDegraded('geoip', 'boot_init', error);
	});
}
