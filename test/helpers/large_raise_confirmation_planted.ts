/**
 * PLANTED TYPE CONTROL for the branded large-raise confirmation (review fold 0d3bbc764a
 * S2; gate: test/unit/explicit_id_headroom_census_tripwire.test.ts, which typechecks
 * this file alone and also runs as part of the whole-tree `bunx tsc --noEmit`).
 *
 * Never executed. Each `@ts-expect-error` line is a confirmation that must NOT type-check;
 * an unused directive is itself a tsc error, so a brand that stopped refusing (removed,
 * widened to boolean) fails the typecheck. The unmarked lines are the controls that
 * MUST type-check: the judge's output, and an absent confirmation.
 */

import {
	assertExplicitIdHeadroom,
	type LargeRaiseConfirmation,
} from '../../src/core/db/explicit_id_guard.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import type { RecordAddress } from '../../src/core/tools/import_execute.ts';
import { largeRaiseConfirmed } from '../../src/core/tools/large_raise_confirm.ts';

export function plantedConfirmations(
	principal: Principal,
	body: { confirm_large_raise?: unknown },
	raw: boolean,
): LargeRaiseConfirmation[] {
	const judged = largeRaiseConfirmed(principal, body.confirm_large_raise);
	return [
		judged, // control: the judge's output IS a confirmation
		// @ts-expect-error a raw `true` is no confirmation
		true,
		// @ts-expect-error a raw request option is no confirmation
		body.confirm_large_raise === true,
		// @ts-expect-error `judge() || raw` widens to boolean
		judged || raw,
		// @ts-expect-error `judge() ? true : raw` widens to boolean
		judged ? true : raw,
		// @ts-expect-error a plain boolean is no confirmation
		raw,
	];
}

export async function plantedDoors(principal: Principal, raw: boolean): Promise<RecordAddress[]> {
	// control: the judge's output and an absent confirmation reach the door
	await assertExplicitIdHeadroom('t', 's', 1, {
		door: 'planted',
		confirmedLargeRaise: largeRaiseConfirmed(principal, true),
	});
	await assertExplicitIdHeadroom('t', 's', 1, { door: 'planted' });
	// @ts-expect-error the door refuses a raw value
	await assertExplicitIdHeadroom('t', 's', 1, { door: 'planted', confirmedLargeRaise: raw });
	return [
		{ sectionId: 1, largeRaiseConfirmed: largeRaiseConfirmed(principal, true) },
		// @ts-expect-error an address carries only a judged confirmation
		{ sectionId: 1, largeRaiseConfirmed: true },
	];
}
