/**
 * §3l — A USERNAME NAMES ONE ACCOUNT, AT REST (RCD-19 sibling;
 * WC-2026-11-28-username-unique-on-save).
 *
 * Login resolves a username by containment on `matrix_users.string->dd132`
 * (security/auth.ts findUserByUsername) and FAILS CLOSED when more than one
 * dd128 record holds it — except root's name, which root keeps. That made a
 * colliding name a LOCKOUT: anyone allowed to edit some user record could rename
 * it to another (non-root) account's username and that account could no longer
 * log in. So the record-write chokepoint refuses the collision when it is
 * WRITTEN: a write that stores a dd132 value some OTHER dd128 record already
 * holds is refused (`resource.conflict`, 409, nothing written), by EVERY entry —
 * the key entries, the atomic append, the whole-record write, the chokepoint's
 * birth and the two INSERT doors' births (assertBirthLocatorTargetsLive) — and
 * by the one writer that does not pass the chokepoint, the archive restore's
 * verbatim row write (archive/restore.ts judgeUsersRow: same verdict, the LIVE
 * image as `stored` on an overwrite, under the row lock). No
 * principal is read: the rule is about the data, not the caller.
 *
 * WHAT IS JUDGED. Only the values the write ADDS to the record (a value the
 * record already stores is not a new claim — re-saving a record that is part of
 * a PHP-era collision is not refused for a collision this write did not make;
 * login still fails closed on it). The stored value is read under the owner's
 * row lock, so "already stored" cannot change under the verdict. Exact bytes,
 * the comparison login makes (`@>` on `value`); an empty value names nobody.
 *
 * RACE-SAFE. Two transactions claiming the same name on two records lock
 * disjoint rows; the probe is a READ COMMITTED SELECT over the OTHER rows, so
 * each would miss the other's uncommitted write. Every claim therefore takes the
 * value's claim lock first (db/postgres.ts acquireValueClaimLock — the image_id
 * stem's lock, one key per (dd128, dd132, value)), in sorted order, AFTER the
 * owner row lock, and probes under it: the second claimant waits for the first's
 * COMMIT and sees the holder. Callable only inside the write's transaction.
 * LOCK ORDER. Key entries: added targets → owner row → claims. The two BIRTH
 * paths (writeBirth, the INSERT doors' assertBirthLocatorTargetsLive) are the
 * exception: born row (the insert) → claims → the relation bag's target KEY
 * SHARE locks. No cycle: a KEY SHARE conflicts only with a DELETE / key update
 * of the target, and no such writer takes a username claim.
 *
 * DISCLOSURE (accepted). The probe spans every dd128 record, not the caller's
 * scope, so a refusal tells a scoped user-record editor that a name exists
 * somewhere in the installation. Inherent to a system-wide unique name (login
 * resolves it system-wide); holder ids never reach the wire.
 *
 * Gate: test/unit/username_unique_save_native.test.ts (the archive restore:
 * test/unit/archive_restore_username_rule_native.test.ts).
 */

import { readOtherSectionIdsHoldingValue } from '../db/matrix.ts';
import { acquireValueClaimLock } from '../db/postgres.ts';
import { DedaloError } from '../errors/dedalo_error.ts';

export const USERS_SECTION_TIPO = 'dd128';
/** dd132 — the users section's username component (a `string` column key). */
export const USERNAME_COMPONENT = 'dd132';

/** The record a username claim is judged for. */
export interface UsernameClaimant {
	table: string;
	sectionTipo: string;
	sectionId: number;
}

/** Is this a write of the username key of a users record? (two compares: every other write's hot path). */
export function isUsernameKey(sectionTipo: string, column: string, key: string): boolean {
	return key === USERNAME_COMPONENT && sectionTipo === USERS_SECTION_TIPO && column === 'string';
}

/** The distinct non-empty string `value`s of a stored / to-be-stored items array, sorted. */
export function usernamesOf(items: unknown): string[] {
	if (!Array.isArray(items)) return [];
	const names = new Set<string>();
	for (const item of items) {
		const value = (item as { value?: unknown } | null)?.value;
		if (typeof value === 'string' && value !== '') names.add(value);
	}
	return [...names].sort();
}

/** The dd132 items of a whole-record write's `string` column (absent / not a keyed bag → none). */
export function usernameItemsOfColumns(columns: Record<string, unknown>): unknown {
	const bag = columns.string;
	if (bag === null || typeof bag !== 'object' || Array.isArray(bag)) return undefined;
	return (bag as Record<string, unknown>)[USERNAME_COMPONENT];
}

/**
 * THE VERDICT — the usernames `written` adds to the record (those `stored` does
 * not already hold) are claimed and must be held by no other dd128 record.
 * Throws; never returns a verdict a caller could ignore. Not a users record →
 * nothing judged.
 */
export async function assertUsernamesFree(
	claimant: UsernameClaimant,
	written: unknown,
	stored: unknown,
	door: string,
): Promise<void> {
	if (claimant.sectionTipo !== USERS_SECTION_TIPO) return;
	const kept = new Set(usernamesOf(stored));
	const added = usernamesOf(written).filter((name) => !kept.has(name));
	// Every lock before any probe, in sorted order: no two claimants wait in a cycle.
	for (const name of added) {
		await acquireValueClaimLock(USERS_SECTION_TIPO, USERNAME_COMPONENT, name);
	}
	for (const name of added) await assertUsernameNotHeld(claimant, name, door);
}

/** One added username: held by no OTHER users record (committed), else the typed refusal. */
async function assertUsernameNotHeld(
	claimant: UsernameClaimant,
	username: string,
	door: string,
): Promise<void> {
	const holders = await readOtherSectionIdsHoldingValue(
		claimant.table,
		USERS_SECTION_TIPO,
		'string',
		USERNAME_COMPONENT,
		username,
		claimant.sectionId,
	);
	if (holders.length === 0) return;
	const sentence = `The username '${username}' is already used by another account: choose another one`;
	throw new DedaloError('resource.conflict', {
		// Server line names the holders (an operator resolves it); the wire never does.
		message: `${door}: dd128/${claimant.sectionId} ${USERNAME_COMPONENT} → ${sentence} (held by ${holders
			.map((id) => `dd128/${id}`)
			.join(', ')})`,
		publicMessage: sentence,
		coordinates: {
			section_tipo: USERS_SECTION_TIPO,
			section_id: claimant.sectionId,
			component_tipo: USERNAME_COMPONENT,
			holders: holders.join(','),
			door,
		},
	});
}
