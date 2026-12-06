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
import type { InteractiveDeps } from './harvest.ts';

/**
 * Every field the door's deps can carry: the door's own widest parameter type (`InteractiveDeps`
 * extends `HarvestDeps`, so it is both entries' fields), not a list of the interfaces it happens
 * to extend today — a member written on `HarvestDeps` or `InteractiveDeps` itself counts too.
 */
type DepsField = keyof InteractiveDeps;

/**
 * What each deps field does: `transport` replaces where a byte goes, `clock` only moves time.
 * EXHAUSTIVE by type: a new field anywhere in the door's deps type does not compile until it is
 * classified here (the gate also walks that type's `extends` chain in the AST).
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
 * ONLY. Called by the test seams and the door's gates; no other production module binds it, by any
 * route (ssrf_one_guard_tripwire's import-graph census; binders pinned to the four seams).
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
 * The snapshot copies OWN ENUMERABLE fields; a field it would drop silently (one on a prototype, a
 * non-enumerable one) would leave the door on the real clock or past a check while the caller
 * believes it set it. Such deps are refused, loudly — a plain object (or a null-prototype one)
 * whose every own field is enumerable is what the door takes.
 */
function assertPlainDeps(deps: object): void {
	const prototype = Object.getPrototypeOf(deps);
	const hidden = Reflect.ownKeys(deps).find(
		(key) => !Object.prototype.propertyIsEnumerable.call(deps, key),
	);
	if ((prototype === Object.prototype || prototype === null) && hidden === undefined) return;
	throw new DedaloError('internal.invariant', {
		message:
			'harvest door: deps must be a plain object with enumerable fields — a prototype or hidden field would be dropped from the snapshot, silently',
		coordinates: { field: hidden === undefined ? '<prototype>' : String(hidden) },
	});
}

/**
 * The deps the door will use: a frozen snapshot, read ONCE, refused when it carries a transport
 * override the call is not armed for.
 */
export function checkedDeps<D extends object>(deps: D): Readonly<D> {
	assertPlainDeps(deps);
	const snapshot = Object.freeze({ ...deps });
	const carried = snapshot as Readonly<Record<string, unknown>>;
	const override = TRANSPORT_OVERRIDES.find((field) => carried[field] !== undefined);
	if (override === undefined || transportArmed()) return snapshot;
	throw new DedaloError('internal.invariant', {
		message: `harvest door: deps.${override} replaces the SSRF-pinned connect — a test seam's, honoured only inside a test seam's scope while DEDALO_TEST_HARVEST_TRANSPORT arms it`,
		coordinates: { override },
	});
}
