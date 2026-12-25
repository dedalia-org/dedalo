/**
 * Security notices, background sweepers, and leaf observers wired during a
 * serving (non-smoke) boot (Q4.4). Caller gates on `!smokeBoot`.
 */

import { incrementCounter } from '../../api/counter_store.ts';
import { emit } from '../../log/emit.ts';
import { refreshLegacyPasswordNotice } from '../../update/boot_state.ts';

/**
 * The page CSP's img-src carries the exact hosts of the ontology's map-source
 * defaults declared `delivery: "direct"` (geo/direct_tile_hosts.ts): read ONCE
 * here, before the first page is served, then re-read after every ontology
 * write (the loader's hub clearer). Never fatal.
 */
export async function loadDirectTileHostsAtBoot(): Promise<void> {
	// lazy:cold boot-only loader populates CSP direct map-source hosts once
	const { loadConfiguredDirectTileHosts } = await import('../../geo/direct_tile_hosts_loader.ts');
	const hosts = await loadConfiguredDirectTileHosts();
	if (hosts.length > 0) {
		emit({
			severity: 'info',
			subsystem: 'boot',
			event: 'direct_tile_hosts',
			fields: { hosts: hosts.join(' ') },
		});
	}
}

/**
 * What the database says about this installation: accounts still on a v6 password
 * value, which cannot log in (T2 D08-a); sequence-fed integer ids near their
 * ceiling (E9, owner ruling 2026-12-13); a request time limit that is not the
 * configured one (a pooler dropped it, VM F8):
 * counted and reported NOW, never fatal.
 */
export async function reportDatabaseStateAtBoot(): Promise<void> {
	// lazy:cold boot-only legacy password account count runs once
	const { countLegacyPasswordAccounts } = await import(
		'../../security/legacy_password_migration.ts'
	);
	await refreshLegacyPasswordNotice(countLegacyPasswordAccounts);
	// lazy:cold boot-only sequence headroom check runs once
	const { warnLowIdHeadroom } = await import('../../db/id_headroom.ts');
	await warnLowIdHeadroom();
	// lazy:cold boot-only read of the statement ceiling in force runs once
	const { warnStatementCeilingNotApplied } = await import('../../db/statement_ceiling_report.ts');
	await warnStatementCeilingNotApplied();
}

/**
 * EXPIRED-SESSION SWEEPER (SEC-09, 2026-08-28). Hourly from five minutes after
 * boot; the sweep also reconciles the marker directory. The safety refusal
 * lives inside `reconcileIsSafeHere` (session_media.ts) as well as the caller's
 * `!smokeBoot` guard.
 */
export async function startSessionMediaSweeper(): Promise<void> {
	// lazy:cold boot-only session media sweeper starts once
	const { startExpiredSessionSweeper } = await import('../../security/session_media.ts');
	startExpiredSessionSweeper();
}

/**
 * INSTALL-WIDE STAGING SWEEP (RCY-115 / RCZ-031): abandoned upload transfers of
 * every user, hourly in the background and yielding between key_dirs. Caller
 * calls unconditionally inside `if (!smokeBoot)`.
 */
export async function startUploadStagingSweeper(): Promise<void> {
	// lazy:cold boot-only upload staging sweeper starts once
	const { startStagingSweeper } = await import('../../media/ingest/staging_gc.ts');
	startStagingSweeper();
}

/**
 * section_id deprecation counters (WC-2026-08-10-section-id-int-canonical, D10):
 * the pure concepts leaf can't import api/counters, so the observer is wired
 * here — every legacy string→int coercion increments a per-door counter.
 */
export async function registerSectionIdCoercionObserverAtBoot(): Promise<void> {
	// lazy:cold boot-only wiring registers section_id coercion observer
	const { registerSectionIdCoercionObserver } = await import('../../concepts/section_id.ts');
	registerSectionIdCoercionObserver((source) =>
		incrementCounter(`section_id_string_coercions.${source}`),
	);
}
