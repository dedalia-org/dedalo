/**
 * Background schedulers and tool boot hooks wired during a serving (non-smoke)
 * boot (Q4.4). Caller gates on `!smokeBoot`.
 *
 * The diffusion job-table/scheduler/gauge/activity chain and `diffusion/api/media_copy.ts`
 * loader stay in `src/server.ts` so `src/core/` never imports `src/diffusion/`
 * (`diffusion_boundaries`, `boundary_seam_tripwire`).
 */

import { readString } from '../../../config/readers.ts';
import { reportDegraded } from '../../errors/swallow.ts';
import { emit } from '../../log/emit.ts';
import type { CopyBatchCounts } from '../../publication_host/probe.ts';
import { startToolBootHooks } from '../../tools/loader.ts';

type MediaCopyStarter = (options: {
	afterSync: (name: string, counts: CopyBatchCounts) => void;
}) => Promise<() => void>;

/**
 * {@link startReconcileAndCopy}; the worker's stop joins `stops`, which the shutdown drain runs.
 */
export async function startReconcileAndMediaCopyAtBoot(
	startMediaCopy: MediaCopyStarter,
	stops: (() => void)[],
): Promise<void> {
	const stop = await startReconcileAndCopy(startMediaCopy);
	if (stop !== null) stops.push(stop);
}

/**
 * RECONCILE REGISTRY (audit 2026-08-26 S-10) + MEDIA COPY WORKER
 * (PUBLICATION_HOST_SPEC §5.2, M3/M4): registers all reconciles, starts the
 * reconcile scheduler behind `DEDALO_RECONCILE_SCHEDULER_ENABLED`, and starts
 * the media copy worker whose `afterSync` schedules the public-URL probe.
 */
async function startReconcileAndCopy(
	startMediaCopy: MediaCopyStarter,
): Promise<(() => void) | null> {
	try {
		// lazy:cold boot-only reconcile catalog registration runs once
		const { registerAllReconciles } = await import('../../reconcile/catalog.ts');
		await registerAllReconciles();
		if (readString('DEDALO_RECONCILE_SCHEDULER_ENABLED') !== 'false') {
			// lazy:cold boot-only reconcile scheduler starts once
			const { startReconcileScheduler } = await import('../../reconcile/scheduler.ts');
			startReconcileScheduler();
			// lazy:cold boot-only probe scheduler wired as media copy afterSync hook
			const { scheduleProbeAfterCopyBatch } = await import('../../publication_host/probe.ts');
			return await startMediaCopy({
				afterSync: (host, report) => {
					void scheduleProbeAfterCopyBatch(host, report);
				},
			});
		}
		emit({
			severity: 'warn',
			subsystem: 'reconcile',
			event: 'scheduler_disabled',
			fields: { key: 'DEDALO_RECONCILE_SCHEDULER_ENABLED' },
		});
		return null;
	} catch (error) {
		reportDegraded('reconcile', 'registry_boot', error);
		return null;
	}
}

/**
 * RETENTION (audit 2026-08-26 P2-9): apply the configured retention windows
 * once shortly after boot and daily thereafter, behind
 * `DEDALO_RETENTION_SCHEDULER_ENABLED`.
 */
export async function startRetentionSchedulerAtBoot(): Promise<void> {
	try {
		if (readString('DEDALO_RETENTION_SCHEDULER_ENABLED') !== 'false') {
			// lazy:cold boot-only retention scheduler starts once
			const { startRetentionScheduler } = await import('../../retention/scheduler.ts');
			startRetentionScheduler();
		}
	} catch (error) {
		reportDegraded('retention', 'scheduler_boot', error);
	}
}

/**
 * USER-STATS CATCH-UP (RCZ-143): nightly maintenance-lane job that saves each
 * user's activity days (dd1521), behind `DEDALO_USER_STATS_SCHEDULER_ENABLED`.
 */
export async function startUserStatsSchedulerAtBoot(): Promise<void> {
	try {
		if (readString('DEDALO_USER_STATS_SCHEDULER_ENABLED') !== 'false') {
			// lazy:cold boot-only user stats scheduler starts once
			const { startUserStatsScheduler } = await import(
				'../../area_maintenance/user_stats_scheduler.ts'
			);
			startUserStatsScheduler();
		}
	} catch (error) {
		reportDegraded('user_stats', 'scheduler_boot', error);
	}
}

/**
 * TOOL BOOT HOOKS (`ToolServerModule.onBoot` — e.g. tool_export's TTL sweeper).
 * Loads the tool registry now so the first request never evaluates tool modules.
 */
export async function startToolBootHooksAtBoot(): Promise<(() => void)[] | null> {
	try {
		return await startToolBootHooks();
	} catch (error) {
		reportDegraded('tools', 'boot_hooks', error);
		return null;
	}
}
