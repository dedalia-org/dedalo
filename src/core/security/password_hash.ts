/**
 * PASSWORD HASHING — the ONE place a password value becomes storable.
 *
 * `component_password` (dd133 on the users section) is, to the generic write
 * engine, an ordinary string component: its descriptor declares `column:'string'`
 * and nothing else. Without this chokepoint the client's PLAINTEXT would be
 * written straight into `matrix_users.string.dd133` — and would then also fail
 * every login, because `auth.ts` accepts ONLY Argon2id (`$argon2…`). PHP hashed on
 * the way in (`component_password::Save` → `hash_password`); this is the TS twin.
 *
 * ALGORITHM: Argon2id (`Bun.password`), the same PHP v7 used
 * (`password_hash($pw, PASSWORD_ARGON2ID)`) — the two are interoperable, which is
 * why a hash written by either engine verifies against the other. The per-password
 * random salt is embedded IN the hash string, so no global salt exists (v6's
 * DEDALO_SALT_STRING never was one — it seeded a session token).
 *
 * PASS-THROUGH RULE: a value that is ALREADY a hash AT THE SERVER'S PARAMETERS
 * (argon2_params.ts isPolicyArgon2Hash, owner ruling D4) is stored verbatim BY AN
 * IMPORT — accounts carried over from another installation. Re-hashing it would
 * double-wrap and lock the user out. A hash at any other parameters is refused
 * at every door. On every OTHER save a hash is refused too (SEC7-064): nobody
 * can say whether the password behind it meets the policy.
 */

import { DedaloError } from '../errors/index.ts';
import { ARGON2_OPTIONS, argon2VerifyCostBounded, isPolicyArgon2Hash } from './argon2_params.ts';
import { assertPasswordPolicy } from './password_policy.ts';
import { accountRevocationSuppressedBy, LOGIN_COST_UPGRADE_SCOPE } from './revocation_scope.ts';

/** An Argon2 (any variant) PHC string, as produced by Bun.password / PHP password_hash. */
export function isArgon2Hash(value: unknown): value is string {
	return typeof value === 'string' && value.startsWith('$argon2');
}

/**
 * What checking a typed password against a STORED Argon2 value found — THE ONE
 * verify of a stored dd133 value (owner ruling LP-Q8, 2026-11-27):
 *   `match`     the password is right;
 *   `mismatch`  the password is wrong;
 *   `malformed` the stored value starts `$argon2` but is no hash Bun can read
 *               (a hand-edited row, a cut restore): `Bun.password.verify`
 *               THREW. `code` is Bun's own refusal code
 *               (PASSWORD_INVALID_ENCODING, …) — never its message and never
 *               the value, so a caller may log it.
 * Never throws: the login answers a malformed value as a wrong password
 * (auth.ts) instead of an internal error.
 *
 * BOUNDED BEFORE IT RUNS (owner ruling D4, RCX-025): `Bun.password.verify` pays
 * whatever cost the stored string declares, so a value this module cannot read
 * whole, or one above `ARGON2_VERIFY_CEILING`, is never handed to it —
 * `malformed` with code `COST_OUT_OF_BOUND`, instantly (the login spends the
 * decoy on that outcome).
 */
/** The `malformed` code of a stored value no verify may run against (see verifyStoredPassword). */
export const COST_OUT_OF_BOUND = 'COST_OUT_OF_BOUND';

export type StoredPasswordCheck =
	| { outcome: 'match' }
	| { outcome: 'mismatch' }
	| { outcome: 'malformed'; code: string };

export async function verifyStoredPassword(
	password: string,
	stored: string,
): Promise<StoredPasswordCheck> {
	if (!argon2VerifyCostBounded(stored)) return { outcome: 'malformed', code: COST_OUT_OF_BOUND };
	try {
		return { outcome: (await Bun.password.verify(password, stored)) ? 'match' : 'mismatch' };
	} catch (error) {
		const code = (error as { code?: unknown } | null)?.code;
		// Bun's codes are short upper-case identifiers; anything else is not echoed.
		return {
			outcome: 'malformed',
			code: typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'UNKNOWN',
		};
	}
}

/**
 * How a stored dd133 value stands with the login — THE ONE DEFINITION of a
 * "legacy account" (T2 B1 review LOW-1: the login, the /health counter and the
 * conversion door each spelled their own):
 *   `none`    no password at all (absent, null, empty) — not a legacy account;
 *   `argon2`  an Argon2 hash: the only form the login verifies;
 *   `legacy`  anything else — above all v6's reversible AES value. The login
 *             refuses it, /health counts it, the conversion door examines it.
 * Read by auth.ts (the refusal) and legacy_password_migration.ts (the census,
 * the batch, and through the census the boot / `/health` count). No SQL
 * predicate restates it: the readers fetch the value and ask here.
 */
export type StoredPasswordState = 'none' | 'argon2' | 'legacy';

export function storedPasswordState(value: unknown): StoredPasswordState {
	if (value === null || value === undefined || value === '') return 'none';
	return isArgon2Hash(value) ? 'argon2' : 'legacy';
}

/**
 * A legacy v6 password: reversible AES ciphertext keyed by DEDALO_INFORMATION,
 * NOT a hash. Never produced by v7; recognised so a REPLAY of stored bytes
 * (write_value_gates.ts gateReplayedValue) puts it back verbatim — hashed, the
 * ciphertext would be frozen as if it were the password and
 * `scripts/migrate_v6_passwords.ts` could never convert it.
 *
 * THE DISCRIMINATOR IS THE v6 STORAGE FORMAT, nothing looser (C58, owner ruling
 * 2026-11-18). v6 stored `base64( openssl_encrypt(serialize($pw),
 * 'AES-256-CBC', …, 0, $iv) )` and `openssl_encrypt` with options 0 already
 * answers base64 (legacy_password.ts), so the stored value is:
 *   - CANONICAL base64 (alphabet, padding, length — it re-encodes to itself),
 *   - whose decoded bytes are AGAIN canonical base64 text,
 *   - whose decoded bytes are a non-empty whole number of 16-byte AES blocks.
 * "A non-empty string that is no hash" — the test this replaced — is also what
 * a plaintext a pre-gate door stored looks like, and a replay must never write
 * a plaintext.
 *
 * RESIDUAL (stated, not hidden): the key material is not in a v7 install (the
 * config migration drops it), so this cannot DECRYPT — it recognises the shape.
 * A plaintext that is itself a double-base64 of an AES-block-sized body passes;
 * a human password is not one (the outer layer alone must decode to pure
 * base64 text, 1 chance in 4 per byte over ≥ 24 bytes), and a value crafted to
 * pass is replayed as the inert string it is: `auth.ts` accepts only Argon2id,
 * so it is no working credential, and the migration script reports it
 * undecryptable.
 */
export function isLegacyEncryptedPassword(value: unknown): boolean {
	if (typeof value !== 'string') return false;
	const inner = canonicalBase64Bytes(value);
	if (inner === null) return false;
	const cipher = canonicalBase64Bytes(inner.toString('latin1'));
	return cipher !== null && cipher.length % AES_BLOCK_BYTES === 0;
}

const AES_BLOCK_BYTES = 16;
const BASE64_TEXT = /^[A-Za-z0-9+/]+={0,2}$/;

/** The bytes `text` encodes when it is CANONICAL, non-empty base64; else null. */
function canonicalBase64Bytes(text: string): Buffer | null {
	if (text.length % 4 !== 0 || !BASE64_TEXT.test(text)) return null;
	const bytes = Buffer.from(text, 'base64');
	return bytes.toString('base64') === text ? bytes : null;
}

/**
 * Whether a STORED password value (an item array, or one item) can be replayed
 * as it is: every value empty, an Argon2 hash AT THE SERVER'S PARAMETERS — the
 * PASS-THROUGH RULE's own domain (D4: a hash declaring any other cost is a work
 * order for every later verify, never stored) — or a legacy v6 ciphertext ({@link isLegacyEncryptedPassword}:
 * the state the upgrade leaves and the migration recovers from, no working
 * credential). Anything else in stored bytes is a plaintext a pre-gate door
 * stored: never written back, never minted into a hash. The restore doors
 * refuse it (write_value_gates.ts gateReplayedValue).
 */
export function isReplayablePasswordValue(value: unknown): boolean {
	const items = Array.isArray(value) ? value : [value];
	return items.every((item) => isReplayablePassword(storedPasswordOf(item)));
}

/** One stored password: not a string, empty, a hash, or a v6 ciphertext. */
function isReplayablePassword(stored: unknown): boolean {
	if (typeof stored !== 'string' || stored === '') return true;
	// D4: a replayed hash is stored only at the server's own parameters.
	return isPolicyArgon2Hash(stored) || isLegacyEncryptedPassword(stored);
}

/** The password an item carries: its `value` (the `{id, value, lang}` shape), or the bare item. */
function storedPasswordOf(item: unknown): unknown {
	return item !== null && typeof item === 'object' ? (item as { value?: unknown }).value : item;
}

/**
 * Hash one incoming password value for storage.
 * - an Argon2 hash at the server's parameters → verbatim (see PASS-THROUGH RULE;
 *   {@link hashNewPassword} admits one only from an import)
 * - an Argon2 hash at ANY other parameters → REFUSED, `validation.password_policy`
 *   rule `hash_parameters` (owner ruling D4, RCX-025): the parameters a stored
 *   hash declares are the cost every later anonymous login verify of it pays,
 *   so they are the server's to choose. Never hashed as a plaintext either —
 *   a `$argon2…` string is not a password anyone typed.
 * - empty / null → verbatim (the caller means "no change"/"no password")
 * - anything else → treated as PLAINTEXT and Argon2id-hashed
 */
export async function hashPasswordForStorage(value: unknown): Promise<unknown> {
	if (typeof value !== 'string' || value === '') return value;
	if (isArgon2Hash(value)) {
		if (isPolicyArgon2Hash(value)) return value;
		throw new DedaloError('validation.password_policy', {
			details: { rule: HASH_PARAMETERS_RULE },
		});
	}
	return await Bun.password.hash(value, ARGON2_OPTIONS);
}

/** The `details.rule` of a refused foreign-parameter hash (D4). */
export const HASH_PARAMETERS_RULE = 'hash_parameters';

/** The `details.rule` of a hash sent where a password is typed (SEC7-064). */
const PREHASHED_RULE = 'prehashed';

/**
 * The item shape the write engine carries for a literal component:
 * `{ id, value, lang }`. Hash the `value` in place, leaving everything else alone.
 */
async function hashItem(item: unknown, allowPrehashed: boolean): Promise<unknown> {
	if (item === null || typeof item !== 'string') {
		if (item !== null && typeof item === 'object' && 'value' in (item as object)) {
			const record = item as { value: unknown };
			return { ...record, value: await hashNewPassword(record.value, allowPrehashed) };
		}
		return item;
	}
	// A bare string item (some doors send the value unwrapped).
	return await hashNewPassword(item, allowPrehashed);
}

/** The policy, for every plaintext but the login's own cost upgrade (see hashNewPassword). */
function assertNewPasswordPolicy(plaintext: string): void {
	if (accountRevocationSuppressedBy() !== LOGIN_COST_UPGRADE_SCOPE) assertPasswordPolicy(plaintext);
}

/**
 * A save carries a NEW password: plaintext must satisfy the policy before it is
 * hashed (password_policy.ts). A hash cannot be judged by that policy, so it is
 * refused (SEC7-064) unless the save is an import of stored credentials — and
 * even then only at the server's parameters (hashPasswordForStorage).
 *
 * The login's cost upgrade (LOGIN_COST_UPGRADE_SCOPE, the scope root_password_guard admits
 * by name) carries NO new password: it is the one the account just proved it holds, so the
 * policy — which judges new passwords only (password_policy.ts) — does not refuse it
 * (RDA-203). Refusing left exactly the oldest, weakest accounts at a foreign cost for good.
 */
async function hashNewPassword(value: unknown, allowPrehashed: boolean): Promise<unknown> {
	if (typeof value !== 'string' || value === '') return value;
	if (!isArgon2Hash(value)) assertNewPasswordPolicy(value);
	else if (!allowPrehashed && isPolicyArgon2Hash(value)) {
		throw new DedaloError('validation.password_policy', { details: { rule: PREHASHED_RULE } });
	}
	return await hashPasswordForStorage(value);
}

/**
 * Hash every password value carried by a save's changed_data, refusing a new
 * plaintext that breaks the password policy (`validation.password_policy`). Applied by
 * `save_component.ts` for model `component_password` ONLY — every write door
 * (client API, MCP tools, the agent change-plan, import) funnels through there, so
 * this is the single gate. `allowPrehashed` is the CSV import's alone
 * (SaveRequest.importsStoredCredential).
 */
export async function hashPasswordChanges<T extends { value: unknown }>(
	changes: readonly T[],
	allowPrehashed = false,
): Promise<T[]> {
	const out: T[] = [];
	for (const change of changes) {
		if (Array.isArray(change.value)) {
			const items: unknown[] = [];
			for (const item of change.value) items.push(await hashItem(item, allowPrehashed));
			out.push({ ...change, value: items });
			continue;
		}
		out.push({ ...change, value: await hashItem(change.value, allowPrehashed) });
	}
	return out;
}
