/**
 * GEOIP — boot orchestration: ensure the country database is present, fresh,
 * and loaded into the in-memory reader.
 *
 * Called fire-and-forget from server boot (src/server.ts, inside the
 * !smokeBoot block). NON-FATAL by construction — a failed/slow/absent
 * download never blocks boot and never throws; resolution simply degrades to
 * "IP shown, no country flag" (S1-15 posture). No runtime third-party
 * dependency: the browser never calls out, and after the one-time server-side
 * download the lookups are local and offline.
 *
 * COVERAGE POSTURE (rewrite/CRAP_COVERAGE_PLAN.md §3.15): the enabled /
 * auto-update / freshness policy lives in the pure `decideGeoipAction`, gated by
 * test/unit/geoip_ensure_native.test.ts. The `ensureGeoipDb` shell around it
 * (config read, statSync, the awaited download, the loadReader try/catch, logs)
 * is EXEMPT — `config.geoip` is Object.frozen, so a shell test could only assert
 * its own mock. Known residue, stated not hidden: the `await downloadCountryDb`
 * at the download step has no try/catch; it is safe only because that function
 * is documented never to throw.
 */

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../config/config.ts';
import { reportDegraded } from '../errors/swallow.ts';
import {
	DB_BASENAME,
	downloadCountryDb,
	quarantineCountryDb,
	verifyCountryDb,
} from './download.ts';
import { isUnreadableDatabase, loadReader } from './reader.ts';

/** Refresh the database when the cached file is older than this (DB-IP publishes monthly). */
const REFRESH_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/** What the boot task should do with the cached database. */
export interface GeoipAction {
	/** Attempt a download now. */
	download: boolean;
	/** Attempt to load the reader afterwards. */
	load: boolean;
	/** Cache state that drove the decision. */
	present: boolean;
	stale: boolean;
	reason: 'disabled' | 'absent' | 'stale' | 'fresh';
}

/**
 * Freshness/auto-update policy (pure). `mtimeMs === null` means the cached file
 * could not be stat'ed — treated as stale. Staleness is STRICT (`>`): an age
 * exactly equal to the refresh window is still fresh.
 */
export function decideGeoipAction(input: {
	enabled: boolean;
	autoUpdate: boolean;
	present: boolean;
	mtimeMs: number | null;
	now: number;
	refreshAfterMs?: number;
}): GeoipAction {
	if (!input.enabled) {
		return {
			download: false,
			load: false,
			present: input.present,
			stale: false,
			reason: 'disabled',
		};
	}
	const refreshAfterMs = input.refreshAfterMs ?? REFRESH_AFTER_MS;
	const stale = input.present
		? input.mtimeMs === null || input.now - input.mtimeMs > refreshAfterMs
		: false;
	return {
		download: input.autoUpdate && (!input.present || stale),
		load: true,
		present: input.present,
		stale,
		reason: !input.present ? 'absent' : stale ? 'stale' : 'fresh',
	};
}

/**
 * What the cache holds, AFTER its rest-integrity check (P1-25): a database whose
 * bytes no longer hash to the sidecar written at download is quarantined and
 * reported ABSENT, so the policy re-downloads instead of loading it. So is one
 * whose bytes are no database, whatever its sidecar says (RDA-1710). A cache
 * with no sidecar (pre-2026-09-04) loads as-is and is pinned by its next
 * refresh — stated, not hidden. Exported for its gate; pure but for the disk.
 */
export async function verifiedCacheState(
	dbPath: string,
): Promise<{ present: boolean; mtimeMs: number | null; verdict: string }> {
	const verdict = await verifyCountryDb(dbPath);
	if (verdict === 'mismatch') {
		console.error(
			`[geoip] INTEGRITY: ${dbPath} does not hash to its sidecar — quarantined, will re-download`,
		);
		quarantineCountryDb(dbPath);
		return { present: false, mtimeMs: null, verdict };
	}
	const present = verdict !== 'absent' && existsSync(dbPath);
	if (present && isUnreadableDatabase(dbPath)) {
		reportDegraded(
			'geoip',
			'cache_no_database',
			new Error(`${dbPath} is not a country database — quarantined, will re-download`),
		);
		quarantineCountryDb(dbPath);
		return { present: false, mtimeMs: null, verdict };
	}
	let mtimeMs: number | null = null;
	if (present) {
		try {
			mtimeMs = statSync(dbPath).mtimeMs;
		} catch {
			mtimeMs = null;
		}
	}
	return { present, mtimeMs, verdict };
}

/**
 * Ensure the country database is downloaded (if auto-update is on and the cache
 * is absent or stale) and loaded. Safe to await; never throws.
 */
/*
 * COVERAGE-EXEMPT (coverage plan §5.2; reason registered in
 * engineering/crap_coverage_exempt.json): it downloads the GeoIP database from a
 * third-party provider. Never fetch in a test; inject at the boundary if the
 * surrounding logic is ever needed.
 */
export async function ensureGeoipDb(): Promise<void> {
	const dir = config.geoip.dir;
	const dbPath = join(dir, DB_BASENAME);

	const { present, mtimeMs } = await verifiedCacheState(dbPath);

	const action = decideGeoipAction({
		enabled: config.geoip.enabled,
		autoUpdate: config.geoip.autoUpdate,
		present,
		mtimeMs,
		now: Date.now(),
	});

	if (!action.load) {
		console.log('[geoip] disabled (DEDALO_GEOIP_ENABLED=false) — IP country resolution off');
		return;
	}

	if (action.download) {
		console.log(
			`[geoip] ${present ? 'refreshing stale' : 'downloading'} IP-to-Country database (DB-IP Country Lite, CC-BY-4.0)…`,
		);
		const result = await downloadCountryDb(dir, config.geoip.dbUrl);
		if (result.ok) {
			console.log('[geoip] IP-to-Country database ready');
		} else {
			// Keep any pre-existing (stale) copy usable; only warn.
			console.warn(`[geoip] database download failed: ${result.error}`);
		}
	}

	if (existsSync(dbPath)) {
		try {
			loadReader(dbPath);
			console.log('[geoip] country reader loaded');
		} catch (error) {
			console.warn(`[geoip] failed to load database: ${(error as Error).message}`);
		}
	} else {
		// IP addresses are shown without a country flag until this file exists
		reportDegraded('geoip', 'database_absent', 'no country database', { path: dbPath });
	}
}
