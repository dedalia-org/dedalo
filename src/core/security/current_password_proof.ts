/**
 * THE CURRENT-PASSWORD PROOF A REQUEST CARRIES (RCY-160, owner ruling E8 —
 * WC-2026-12-13-recovery-email-current-password).
 *
 * WIRE. One optional top-level RQO field, `current_password` (a string; declared and
 * bounded in concepts/rqo.ts). The client sends it with a save the engine refused as
 * `auth.current_password_required` — today a self-service change of the account's
 * recovery email (security/recovery_email_change.ts).
 *
 * THE SECRET NEVER TRAVELS PAST THE DISPATCH DOOR. `takeCurrentPasswordProof` is called
 * FIRST in api/dispatch.ts dispatchRqo, before the idempotency ledger fingerprints the
 * RQO, before the access log summarizes it and before any handler (or the Time
 * Machine, the activity log, an error envelope) can see it: the field is DELETED from
 * the RQO object and the value moves into a `CurrentPasswordProof`, which the dispatch
 * door hands to the request scope (request_context.ts `currentPasswordProof`). The
 * holder keeps the value in an ECMAScript private field and serializes as
 * `"[redacted]"`, so a log line or a JSON dump of the request context prints nothing.
 *
 * ONE VERIFY PER REQUEST. The verdict is memoized per account on the holder: a request
 * that writes the gated key twice proves (and is counted on the login throttle) once.
 * A background job never carries the holder: its request context is a fresh literal
 * (media/jobs.ts), so a job's write of the gated key is refused — the proof is
 * interactive by construction.
 *
 * Gate: test/unit/recovery_email_change_native.test.ts.
 */

import { type CurrentPasswordVerdict, proveCurrentPassword } from './auth.ts';

/** The RQO field that carries the proof. */
export const CURRENT_PASSWORD_FIELD = 'current_password';

/** A request's current-password proof — the value is private and never serialized. */
export class CurrentPasswordProof {
	readonly #secret: string;
	readonly #verdicts = new Map<number, Promise<CurrentPasswordVerdict>>();

	constructor(secret: string) {
		this.#secret = secret;
	}

	/** Prove the secret against `userId`'s stored password — once per account per request. */
	verify(userId: number, clientIp: string): Promise<CurrentPasswordVerdict> {
		const held = this.#verdicts.get(userId);
		if (held !== undefined) return held;
		const verdict = proveCurrentPassword(userId, this.#secret, clientIp);
		this.#verdicts.set(userId, verdict);
		return verdict;
	}

	/** A dump of the request context prints no secret. */
	toJSON(): string {
		return '[redacted]';
	}

	/** Neither does a string conversion. */
	toString(): string {
		return '[redacted]';
	}
}

/**
 * TAKE the proof out of an RQO: the field is removed from the object (whatever its
 * value) and a non-empty string becomes the holder. Anything else is no proof.
 */
export function takeCurrentPasswordProof(rqo: object): CurrentPasswordProof | undefined {
	if (!Object.hasOwn(rqo, CURRENT_PASSWORD_FIELD)) return undefined;
	const bag = rqo as Record<string, unknown>;
	const value = bag[CURRENT_PASSWORD_FIELD];
	delete bag[CURRENT_PASSWORD_FIELD];
	return typeof value === 'string' && value !== '' ? new CurrentPasswordProof(value) : undefined;
}
