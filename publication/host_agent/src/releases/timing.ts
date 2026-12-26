/**
 * How long an install or a rollback may wait. The engine's own waits (agent_client.ts
 * AGENT_TIMEOUTS_MS) are above these: test/unit/publication_host_timeout_nesting.test.ts.
 */
import { BODY_IDLE_MS, BUNDLE_BODY_MS } from '../util/body';

export interface InstallTiming {
	/** Bound for the scratch-booted v2 to answer 200. */
	scratchHealthMs: number;
	/** Bound for the restarted unit to answer 200 on V2_HEALTH_URL. */
	restartHealthMs: number;
	pollIntervalMs: number;
	/** One probe's own timeout. */
	probeTimeoutMs: number;
	/** The whole bundle must have arrived within this. */
	bodyMs: number;
	/** Its sender may stay silent this long. */
	bodyIdleMs: number;
}

export const INSTALL_TIMING_MS: InstallTiming = {
	scratchHealthMs: 60_000,
	restartHealthMs: 60_000,
	pollIntervalMs: 500,
	probeTimeoutMs: 5_000,
	bodyMs: BUNDLE_BODY_MS,
	bodyIdleMs: BODY_IDLE_MS,
};
