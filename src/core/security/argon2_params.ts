/**
 * THE ONE ARGON2 COST DEFINITION.
 *
 * Every password this system stores — user passwords (dd133), the root password an
 * installer sets, the password-reset code, the suite's own credential, and the decoy
 * hash login spends on its failure paths — is produced with THESE parameters, from this
 * constant, imported. A cost that is chosen per call site is a cost that drifts per call
 * site, and the drift is invisible: a weaker hash looks exactly like a stronger one.
 *
 * WHY EXPLICIT AT ALL. Every site used to pass `{ algorithm: 'argon2id' }` and inherit
 * whatever the runtime chose. That is not a defensible position for a system whose data
 * outlives its dependencies: the cost of a heritage archive's password hashes would then
 * be a property of whichever Bun version happened to be installed the day each account
 * was created, changing silently under a runtime upgrade in either direction, with
 * nothing in the repo recording what was actually used.
 *
 * THE VALUES. m=65536 KiB (64 MiB), t=3, p=1. Measured on this project's pinned runtime:
 * ~90 ms per hash. Above the OWASP interactive floor for Argon2id (m=19456, t=2, p=1) on
 * the memory axis — memory is the axis that costs a GPU attacker most — and one
 * iteration above the runtime's own default (m=65536, t=2, p=1), which is what this
 * pins rather than inherits. p=1 deliberately: a Dédalo host also runs Postgres and
 * ImageMagick/ffmpeg conversions, and parallelism here buys an attacker with dedicated
 * hardware more than it buys a curator logging in. Peak memory is bounded by the login
 * throttle, not by concurrency.
 *
 * RAISING THEM LATER is a one-line change here: `needsPasswordRehash` compares a stored
 * hash against this constant, and the next successful login of each account rewrites it.
 *
 * SERVER-OWNED (owner ruling D4, 2026-11-30 — RC deep audit RCX-025). The parameters a
 * stored hash declares are the cost every later verify of it pays: `Bun.password.verify`
 * honours whatever `m=`/`t=`/`p=` the PHC string says. A hash is therefore not inert
 * data a caller may hand in — it is a work order the anonymous login executes. So:
 *   - WRITE: a stored hash must declare EXACTLY these parameters
 *     ({@link isPolicyArgon2Hash}); anything else is refused at every write door
 *     (password_hash.ts — a fresh save and a replay alike);
 *   - VERIFY: no verify runs against a hash above {@link ARGON2_VERIFY_CEILING}
 *     ({@link argon2VerifyCostBounded}) — refused as malformed, at the decoy's cost;
 *   - LOGIN: a hash inside the ceiling but not at the policy (a PHP-era m=65536,t=4,
 *     an older runtime's t=2) is rewritten at the next successful login, in EITHER
 *     direction: the cost is the server's to choose, not the row's.
 */

import { DedaloError } from '../errors/dedalo_error.ts';

/** The parameters every `Bun.password.hash` call in this codebase must pass. */
export const ARGON2_OPTIONS = {
	algorithm: 'argon2id',
	/** KiB. The axis that costs a GPU attacker most. */
	memoryCost: 65_536,
	/** Iterations over that memory. */
	timeCost: 3,
} as const;

/**
 * Lanes. `Bun.password.hash` takes no parallelism option and always writes p=1;
 * stated here so the policy comparison names every axis a PHC string carries.
 */
const POLICY_PARALLELISM = 1;

/** The Argon2 version every hash this system writes declares (0x13). */
const POLICY_VERSION = 19;

/**
 * THE VERIFY CEILING: the dearest stored hash any verify will run. It must admit
 * every hash an install may legitimately carry — this policy, the PHP-era
 * `password_hash(PASSWORD_ARGON2ID)` default (m=65536, t=4, p=1), an older
 * runtime's t=2 — and nothing an attacker could use to hold the shared work pool:
 * 128 MiB and 8 passes is ~4× one policy verify, worst case. A raised policy that
 * outgrows it fails the module load below, never silently.
 */
export const ARGON2_VERIFY_CEILING = {
	memoryCost: 131_072,
	timeCost: 8,
	parallelism: 4,
} as const;

if (
	ARGON2_OPTIONS.memoryCost > ARGON2_VERIFY_CEILING.memoryCost ||
	ARGON2_OPTIONS.timeCost > ARGON2_VERIFY_CEILING.timeCost ||
	POLICY_PARALLELISM > ARGON2_VERIFY_CEILING.parallelism
) {
	throw new DedaloError('internal.invariant', {
		message:
			'argon2_params: ARGON2_OPTIONS exceeds ARGON2_VERIFY_CEILING — raise the ceiling with the policy',
	});
}

/** Every parameter a PHC Argon2 string declares. */
export interface Argon2Params {
	variant: 'argon2id' | 'argon2i' | 'argon2d';
	version: number;
	memoryCost: number;
	timeCost: number;
	parallelism: number;
}

/**
 * The parameters a PHC string declares, or null when it is not one this parser
 * reads WHOLE: `$argon2<variant>$v=<n>$m=<n>,t=<n>,p=<n>$<salt>$<digest>`. Digit
 * runs are length-capped so a 400-digit `t=` is "unreadable", not `Infinity`.
 * A string this cannot read is never verified (it is not bounded).
 */
export function parseArgon2Params(hash: unknown): Argon2Params | null {
	if (typeof hash !== 'string') return null;
	// SEC7-064: bound PHC salt and digest base64 lengths (reject multi-MB inputs).
	const match =
		/^\$(argon2id|argon2i|argon2d)\$v=(\d{1,3})\$m=(\d{1,10}),t=(\d{1,10}),p=(\d{1,3})\$[A-Za-z0-9+/]{1,128}\$[A-Za-z0-9+/]{1,256}$/.exec(
			hash,
		);
	if (match === null) return null;
	return {
		variant: match[1] as Argon2Params['variant'],
		version: Number(match[2]),
		memoryCost: Number(match[3]),
		timeCost: Number(match[4]),
		parallelism: Number(match[5]),
	};
}

/** May a verify run against this stored value? Only a readable hash within the ceiling. */
export function argon2VerifyCostBounded(hash: unknown): boolean {
	const params = parseArgon2Params(hash);
	return (
		params !== null &&
		params.memoryCost <= ARGON2_VERIFY_CEILING.memoryCost &&
		params.timeCost <= ARGON2_VERIFY_CEILING.timeCost &&
		params.parallelism <= ARGON2_VERIFY_CEILING.parallelism
	);
}

/** Does this hash declare EXACTLY the server's parameters? The only hash a write stores. */
export function isPolicyArgon2Hash(hash: unknown): boolean {
	const params = parseArgon2Params(hash);
	return (
		params !== null &&
		params.variant === ARGON2_OPTIONS.algorithm &&
		params.version === POLICY_VERSION &&
		params.memoryCost === ARGON2_OPTIONS.memoryCost &&
		params.timeCost === ARGON2_OPTIONS.timeCost &&
		params.parallelism === POLICY_PARALLELISM
	);
}

/**
 * Should this stored hash be rewritten at the next successful verify? When it is a
 * readable hash within the verify ceiling (only such a hash can have verified) and
 * its parameters are not the policy's — weaker OR stronger (D4: the cost is the
 * server's; this replaced the 2026-08-24 upgrade-only rule).
 *
 * A hash this cannot parse is left alone: not knowing its cost is not a reason to
 * rewrite a credential (and it never verifies).
 */
export function needsPasswordRehash(hash: unknown): boolean {
	return argon2VerifyCostBounded(hash) && !isPolicyArgon2Hash(hash);
}
