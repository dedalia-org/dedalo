/**
 * WHICH DRIVERS A CONFINED HOST CAN RUN — one answer for its two askers: the driver, which refuses
 * a turn, and the declaration (`provision/schema.ts`), which refuses to provision a host whose
 * every turn would be refused (RDA-625). `provision apply` renders `AGENT_CONFINEMENT=systemd_scope`
 * on every host, so "cannot be confined" and "cannot be provisioned" are the same fact.
 *
 * A leaf: the provisioner reads it without the daemon's configuration.
 */
import { TURN_CONFIG_SUBDIRS } from './agent_identity';
import type { DriverId } from './types';

/**
 * WHERE A CONFINED opencode KEEPS ITS PROVIDER-SDK CACHE — UNDECIDED. opencode installs a
 * provider's SDK package from npm on first use and keeps it under its data/cache directories; under
 * a unit those are the identity's writable `state/`, i.e. CODE the next turn of the site loads. Until
 * where that cache lives (and who may write it) is decided, no confined opencode turn runs.
 */
export const OPENCODE_CONFINED_CACHE: 'undecided' | 'decided' = 'undecided';

/** What lifting the `systemd_scope` refusal needs (phase B) — the derived conditions, a seam for the gate. */
export interface OpencodePhaseB {
	/** The root-owned mount points `.config` may hold (`agent_identity.ts` TURN_CONFIG_SUBDIRS). */
	readonly configSubdirs: readonly string[];
	readonly cache: 'undecided' | 'decided';
}

export const OPENCODE_PHASE_B: OpencodePhaseB = {
	configSubdirs: TURN_CONFIG_SUBDIRS,
	cache: OPENCODE_CONFINED_CACHE,
};

/** What a confined opencode turn still lacks: nothing = it can run. */
export function opencodeConfinementGaps(phaseB: OpencodePhaseB = OPENCODE_PHASE_B): string[] {
	const missing: string[] = [];
	if (!phaseB.configSubdirs.includes('opencode')) {
		missing.push(
			"a root-owned per-run mount for opencode's own configuration directories (~/.config/opencode, ~/.opencode)",
		);
	}
	if (phaseB.cache === 'undecided')
		missing.push(
			"a decided home for opencode's provider-SDK cache (code the next turn would load)",
		);
	return missing;
}

/** Why no turn of this driver can run on a confined host, or null: it can. */
export function confinedDriverProblem(driver: DriverId): string | null {
	if (driver === 'pi') return 'the pi driver is not implemented yet';
	if (driver !== 'opencode') return null;
	const gaps = opencodeConfinementGaps();
	return gaps.length === 0 ? null : `a confined opencode turn has no ${gaps.join(', and no ')}`;
}
