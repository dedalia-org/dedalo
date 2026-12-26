/**
 * WHEN THE ENGINE SERVES MEDIA ITSELF — the one decision, and the boot line that
 * reports it.
 *
 * The web server serves media (protection.ts generates its rules). The engine's own
 * route is the fallback for a developer on the TCP dev listener, where no web server
 * is in the path; it applies NO per-record access control (MEDIA-04).
 *
 * The boot report is derived from {@link engineServesMedia}, listener by listener: a
 * second reading of the mode said "the engine never serves media" on an install that
 * was serving it (RDA-1178).
 *
 * Pure. Gate: test/unit/media_fallback_listener.test.ts.
 */

import type { resolveMediaAccessModeDetail } from './protection.ts';

export interface MediaFallbackFacts {
	/** protection.ts resolveMediaAccessModeDetail — the mode AND who chose it. */
	access: ReturnType<typeof resolveMediaAccessModeDetail>;
	/** MEDIA_DEV_ROUTE_ENABLED, raw. */
	flag: string | undefined;
}

/**
 * Whether the engine's media route answers on a listener.
 *
 *  1. A mode an operator CHOSE outranks everything: the generated rules are
 *     authoritative and no flag reopens what they gate.
 *  2. The unchosen default ('publication', source 'default') stands the route down on
 *     the SOCKET only — there a web server is in front, reading the rules. On the dev
 *     listener nothing else would show an editor their images.
 *  3. Then the flag, then the default: the dev listener only.
 *
 * So `true` reaches the socket only where protection is switched off (`false`).
 */
export function engineServesMedia(facts: MediaFallbackFacts, devListener: boolean): boolean {
	const { mode, source } = facts.access;
	if (mode !== false && (source !== 'default' || !devListener)) return false;
	if (facts.flag === 'true') return true;
	return facts.flag !== 'false' && devListener;
}

export interface MediaFallbackBootLine {
	severity: 'info' | 'warn';
	/** Who is served media, on which listener. */
	state: string;
	/** What the operator should do about it. */
	advice: string;
}

/** What the boot says about the route: its actual state on the listeners this server has. */
export function mediaFallbackBootLine(
	facts: MediaFallbackFacts,
	hasDevListener: boolean,
): MediaFallbackBootLine | null {
	if (engineServesMedia(facts, false)) {
		return {
			severity: 'warn',
			state:
				'MEDIA_DEV_ROUTE_ENABLED=true with media protection switched off: the engine media fallback ' +
				'is FORCED ON for every listener, the production unix socket included, with NO ' +
				'per-record/per-project access control',
			advice:
				'NEVER force this on in a shared or production environment (MEDIA-04): unset it and let the ' +
				'dev listener decide',
		};
	}
	if (hasDevListener && engineServesMedia(facts, true)) {
		return {
			severity: 'info',
			state:
				'serving media from the engine on the DEV listener only (any logged-in session, no per-record ' +
				'ACL): no web server is in its path. The unix socket never serves media',
			advice:
				'configure DEDALO_MEDIA_ACCESS_MODE + a web server (engineering/MEDIA_PROTECTION.md) for ' +
				'anything shared',
		};
	}
	return facts.flag === 'true' ? inertFlagLine() : null;
}

/** `true` that opens nothing here: said, so a stale key copied between .env files is visible. */
function inertFlagLine(): MediaFallbackBootLine {
	return {
		severity: 'info',
		state:
			'MEDIA_DEV_ROUTE_ENABLED=true is IGNORED: media protection is in force, so the web server ' +
			'enforces the generated rules and the engine serves no media',
		advice: 'remove the key',
	};
}
