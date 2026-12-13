/**
 * GATE 2b's RULE (maintenance), as a LEAF: the server state and the root id only, so
 * every layer can ask it — the dispatcher and the non-dispatch routes (through
 * session_gate.ts, which re-exports these) and the media-marker reconcile
 * (session_media.ts, which may not import the permission engine: S2-20 cycle).
 */

import { getServerState } from '../resolve/server_state.ts';
import { SUPERUSER_ID } from './superuser.ts';

/**
 * While `maintenance_mode` is on, every session but the superuser's is treated as
 * unauthenticated — root is who lifts it. The dispatcher throws `auth.maintenance` on
 * it (dispatch.ts runAuthGates); a non-dispatch route answers its null/404 on it; the
 * media reconcile withholds its marker (session_media.ts). Read uncached per call
 * (getServerState reads ts_state.json), so it bites the instant root sets it.
 */
export function refusedUnderMaintenance(userId: number): boolean {
	return !exemptFromMaintenance(userId) && maintenanceModeHeld();
}

/** The one exemption of Gate 2b, without the state read — for a pass over many sessions. */
export function exemptFromMaintenance(userId: number): boolean {
	return userId === SUPERUSER_ID;
}

/** Is the system held in maintenance mode right now (live, uncached)? */
export function maintenanceModeHeld(): boolean {
	return getServerState().maintenance_mode === true;
}
