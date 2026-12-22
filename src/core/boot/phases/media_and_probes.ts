/**
 * Media-tree provisioning, release-files directory provisioning, rule-file
 * refresh, and advisory boot probes/gauges (Q4.4). Caller gates on `!smokeBoot`.
 */

import { registerOpsGauge } from '../../api/counter_store.ts';
import { reportDegraded } from '../../errors/swallow.ts';
import { provisionMediaTreeAtBoot } from '../../install/media_tree.ts';
import { emit } from '../../log/emit.ts';
import { retireLegacyAuthStore, writeRuleFiles } from '../../media/protection.ts';
import { ensureCodeFilesDirAtBoot } from '../../update/code_files_dir.ts';

/**
 * Provision the media tree (before rule files — rule files live under it),
 * ensure a code server's release files dir exists, refresh web-server media
 * rules, announce default protection mode, and retire any legacy day-global
 * auth store. Never fatal.
 */
export function provisionMediaAndRulesAtBoot(
	hasDevListener: boolean,
	announceUnconfigured: (hasDevListener: boolean) => void,
): void {
	provisionMediaTreeAtBoot();
	ensureCodeFilesDirAtBoot();
	try {
		writeRuleFiles();
		announceUnconfigured(hasDevListener);
		retireLegacyAuthStore();
	} catch (error) {
		reportDegraded('media_protection', 'boot_rule_files', error);
	}
}

/**
 * ALTERNATE-EXTENSION PRE-FLIGHT — advisory, never fatal, reporting configured
 * formats refused or unencodable on this host.
 */
export function startAlternateExtensionPreflight(): void {
	void (async () => {
		// lazy:cold boot-only advisory media alternate-extension preflight
		const { reportAlternateExtensionSupport } = await import('../../media/alternate_preflight.ts');
		await reportAlternateExtensionSupport();
	})().catch((error) => {
		reportDegraded('media', 'alternate_preflight', error);
	});
}

/**
 * Observer subscription registry boot probe (Act 2 remediation, 2026-08-02):
 * warms the registry against the real ontology at boot and registers the
 * `observers_registry` gauge on `/api/v1/counters`.
 */
export function startObserverRegistryBootProbe(): void {
	void (async () => {
		// lazy:cold boot-only observer registry warm-up and gauge registration
		const { getSubscriptionRegistry, validateSubscriptionContract } = await import(
			'../../section/record/observer_subscriptions.ts'
		);
		registerOpsGauge('observers_registry', async () => {
			const index = await getSubscriptionRegistry();
			return {
				contract_violations: validateSubscriptionContract(index),
				dead_wildcards: index.diagnostics.deadWildcards,
				host_unresolved: index.diagnostics.hostUnresolved,
				cycles: index.diagnostics.cycles.length,
			};
		});
		await getSubscriptionRegistry(); // warm + loud-validate the real ontology
	})().catch((error) => {
		reportDegraded('observers', 'subscription_registry_probe', error);
	});
}

/**
 * RELATION-CLOSURE gauge (PERF-04) + client-asset MANIFEST prewarm (PERF-13).
 * Registered here so `core/relations` and `core/api` never import the process
 * root and the manifest walk happens at boot rather than on a request.
 */
export function startRelationClosureAndManifestPrewarm(): void {
	void (async () => {
		// lazy:cold boot-only relation-closure gauge registration
		const { relatedClosureStats } = await import('../../relations/related.ts');
		registerOpsGauge('relation_closure', async () => relatedClosureStats());
		// lazy:cold boot-only client manifest walk prewarm
		const { prewarmDedaloFilesManifest } = await import('../../api/dedalo_files.ts');
		prewarmDedaloFilesManifest();
	})().catch((error) => {
		reportDegraded('boot', 'relation_manifest_prewarm', error);
	});
}

/**
 * Statistics-collector wipe detection (WC-074). DETECTION ONLY — never repairs
 * (repair is `analyze_statistics` in the Database-info panel).
 */
export function startDbStatsWipeProbe(): void {
	void (async () => {
		// lazy:cold boot-only pg_stat_bgwriter wipe probe runs once
		const { sql } = await import('../../db/postgres.ts');
		const rows = (await sql.unsafe(
			`SELECT (stats_reset >= pg_postmaster_start_time()) AS wiped, stats_reset
			 FROM pg_stat_bgwriter`,
			[],
		)) as { wiped: boolean | null; stats_reset: unknown }[];
		if (rows[0]?.wiped === true) {
			emit({
				severity: 'warn',
				subsystem: 'db_stats',
				event: 'counters_wiped',
				fields: {
					stats_reset: String(rows[0].stats_reset),
					hint: 'Check Database-info panel and run Repair table statistics (ANALYZE) if degraded',
				},
			});
		}
	})().catch((error) => {
		reportDegraded('db_stats', 'boot_wipe_probe', error);
	});
}
