/**
 * THE HARVEST TRANSPORT OVERRIDE IS A TEST'S, AT RUN TIME (engineering/OUTBOUND_SPEC.md §3).
 *
 * The harvesting door's deps can carry fields that REPLACE the SSRF-pinned connect (a scripted
 * site, a scripted resolver or socket). The door honours one only when BOTH hold:
 *  1. `DEDALO_TEST_HARVEST_TRANSPORT=true` in the PROCESS environment (never the configuration
 *     file: an operator who copies the key into `.env` arms nothing) — set for every `bun test`
 *     by test/preload/session_db.ts;
 *  2. the call runs inside a test seam's scope: `withHarvestTransportArmedForTests`, opened ONLY
 *     by the tools' `with*SeamForTests` functions, by `runWithGeoServiceSeams`, and by the
 *     door's own gates. So inside the suite a production path that hands the door an override
 *     is refused just as it would be on an installation.
 * Otherwise deps carrying an override are REFUSED (`internal.invariant`, naming the field)
 * before anything is sent or waited for — never silently dropped.
 *
 * The door checks a SNAPSHOT (`checkedDeps`): one frozen plain copy, read once, and it is that
 * copy every later hop reads — a getter or proxy cannot answer the check one way and the hop
 * another. Gate: test/unit/harvest_transport_arming_native.test.ts.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { processEnvValue } from '../../config/env.ts';
import { DedaloError } from '../errors/index.ts';
import type { FollowDeps } from './follow.ts';
import type { LimiterDeps } from './origin_limiter.ts';
import type { PacingDeps } from './pacing.ts';

/** Every field the door's deps can carry (`InteractiveDeps` = all three). */
type DepsField = keyof (FollowDeps & PacingDeps & LimiterDeps);

/**
 * What each deps field does: `transport` replaces where a byte goes, `clock` only moves time.
 * EXHAUSTIVE by type: a new field on any of the three interfaces does not compile until it is
 * classified here (the gate also reads the interfaces' AST).
 */
export const DEPS_FIELD_ROLE: Readonly<Record<DepsField, 'transport' | 'clock'>> = Object.freeze({
	hop: 'transport',
	pinned: 'transport',
	now: 'clock',
	sleep: 'clock',
	setTimer: 'clock',
	startTimer: 'clock',
} as const satisfies Record<DepsField, 'transport' | 'clock'>);

/** The fields that replace the SSRF-pinned connect, derived from the role map. */
export const TRANSPORT_OVERRIDES: readonly string[] = Object.freeze(
	Object.entries(DEPS_FIELD_ROLE)
		.filter(([, role]) => role === 'transport')
		.map(([field]) => field),
);

/** LIFECYCLE: request-scoped — opened only around one gate's work, carries no identity. */
const armedScope = new AsyncLocalStorage<true>();

/**
 * Run `work` with transport overrides honoured (the env key still required) — TEST ISOLATION
 * ONLY. Called by the test seams and the door's gates; no other production code names it
 * (harvest_transport_arming_native's census).
 */
export function withHarvestTransportArmedForTests<R>(work: () => R): R {
	return armedScope.run(true, work);
}

/** Both halves of the arming: a seam's scope AND the process-environment key. */
function transportArmed(): boolean {
	return (
		armedScope.getStore() === true && processEnvValue('DEDALO_TEST_HARVEST_TRANSPORT') === 'true'
	);
}

/**
 * The deps the door will use: a frozen snapshot, read ONCE, refused when it carries a transport
 * override the call is not armed for.
 */
export function checkedDeps<D extends object>(deps: D): Readonly<D> {
	const snapshot = Object.freeze({ ...deps });
	const carried = snapshot as Readonly<Record<string, unknown>>;
	const override = TRANSPORT_OVERRIDES.find((field) => carried[field] !== undefined);
	if (override === undefined || transportArmed()) return snapshot;
	throw new DedaloError('internal.invariant', {
		message: `harvest door: deps.${override} replaces the SSRF-pinned connect — a test seam's, honoured only inside a test seam's scope while DEDALO_TEST_HARVEST_TRANSPORT arms it`,
		coordinates: { override },
	});
}
