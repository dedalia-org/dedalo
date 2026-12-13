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
 * restore door's stamp, the update run. Gate: media_session_revocation_native (the
 * outcome, and that no other src/ file writes the flag).
 *
 * The STATE is the authority: a reconcile that fails after it was written (the media
 * tree unwritable — EACCES / EROFS / ENOSPC) is logged loudly and never thrown. The flag
 * is already flipped, so a throw would only abort the caller's own bookkeeping (an
 * update run's rollback, the widget's answer); Gate 2b holds inside the engine
 * regardless, and the hourly sweep retries the markers.
 */

import { type ServerState, setServerState } from '../resolve/server_state.ts';
import { reconcileStoreMarkers } from './session_media.ts';

/** Turn maintenance on or off, and bring the media credentials in line with it. */
export function setMaintenanceMode(on: boolean): ServerState {
	const state = setServerState({ maintenance_mode: on });
	try {
		reconcileStoreMarkers();
	} catch (error) {
		console.error(
			`[maintenance] maintenance_mode=${on} is set, but reconciling the media markers failed — the hourly sweep retries; until then the web server's media credentials may not match it:`,
			error,
		);
	}
	return state;
}
