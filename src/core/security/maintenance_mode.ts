/**
 * THE ONE DOOR THAT TURNS MAINTENANCE MODE ON OR OFF (RCY-339 / RCY-420, owner ruling E7).
 *
 * `maintenance_mode` refuses every session but root's (Gate 2b, session_gate.ts). Inside
 * this process that is a check per request. Media is different: on a protected install
 * the WEB SERVER serves it, authorising a request by the per-session marker its cookie
 * names, and no request reaches this process. So the state flip alone left every editor
 * logged in reading the protected media tree for the whole maintenance window.
 *
 * This door flips the state AND reconciles the media markers in the same call: entering
 * maintenance unlinks the marker of every session Gate 2b now refuses (rows and keys
 * kept); lifting it re-lays them, so the editors' media works again on their next page
 * without a new login. Between the two, the hourly sweep keeps them withheld
 * (session_media.ts honouredMediaKeys), and a refused session's response clears its media
 * cookie instead of re-issuing it (server.ts appendSessionMediaCookie).
 *
 * Every writer of `maintenance_mode` goes through here — the check_config widget, the
 * restore door's stamp, the update run. Gate: maintenance_media_revocation_native (the
 * outcome, and that no other src/ file writes the flag).
 */

import { type ServerState, setServerState } from '../resolve/server_state.ts';
import { reconcileStoreMarkers } from './session_media.ts';

/** Turn maintenance on or off, and bring the media credentials in line with it. */
export function setMaintenanceMode(on: boolean): ServerState {
	const state = setServerState({ maintenance_mode: on });
	reconcileStoreMarkers();
	return state;
}
