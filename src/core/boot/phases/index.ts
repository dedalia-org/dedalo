/**
 * Cohesive boot phases extracted from `src/server.ts startServer()` (Q4.4).
 * Invoked in the exact original startup order by `startServer()`.
 */

export {
	provisionMediaAndRulesAtBoot,
	startAlternateExtensionPreflight,
	startDbStatsWipeProbe,
	startObserverRegistryBootProbe,
	startRelationClosureAndManifestPrewarm,
} from './media_and_probes.ts';
export {
	startMediaPfileReconcile,
	startOntologyMachineNameDerive,
	warnIfUpdateServerHasLocalOrigin,
} from './preflight.ts';
export {
	startReconcileAndMediaCopyAtBoot,
	startRetentionSchedulerAtBoot,
	startToolBootHooksAtBoot,
	startUserStatsSchedulerAtBoot,
} from './schedulers.ts';
export {
	loadDirectTileHostsAtBoot,
	registerSectionIdCoercionObserverAtBoot,
	reportLegacyPasswordAndIdHeadroom,
	startSessionMediaSweeper,
	startUploadStagingSweeper,
} from './security_and_hooks.ts';
export { startDataCachePrewarm, startGeoipInit } from './warmup.ts';
