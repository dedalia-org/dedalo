/**
 * A MAINTENANCE JOB ALWAYS HAS AN OWNER (RC deep audit RCX-140).
 *
 * The status stream treats an unowned job as open (the AV transcodes' path) —
 * readable by, and stoppable by, any session. update_data_version submitted its
 * background migration with no owner, so once maintenance mode was lifted any
 * logged-in user could stream its report and stop (roll back) the run.
 *
 * The rule lives at the ONE door every job passes (MediaJobManager.submit):
 * a maintenance-lane submit without an owner is refused before an id is spent
 * — no submit site can forget it, and a new one inherits the refusal. The
 * control: an owned one and an unowned job on a lane that allows it.
 */

import { describe, expect, test } from 'bun:test';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { type JobLane, jobIdOwner, MediaJobManager } from '../../src/core/media/jobs.ts';

const done = async () => 'ok';

describe('the maintenance lane refuses an unowned job at submit', () => {
	test('no owner → internal.invariant, nothing registered, no id spent', () => {
		const manager = new MediaJobManager({ budgets: { maintenance: 1 } });
		let refusal: unknown = null;
		try {
			manager.submit('zz_unowned', done, { lane: 'maintenance' });
		} catch (error) {
			refusal = error;
		}
		expect(isDedaloError(refusal) ? refusal.code : String(refusal)).toBe('internal.invariant');
		const owned = manager.submit('zz_owned', done, { lane: 'maintenance', userId: -1 });
		// `<kind>_u<owner>_<instance>_<n>` (RCY-294): n = 1 proves the refusal spent no id.
		expect(owned.id).toMatch(/^zz_owned_u-1_[A-Za-z0-9]+_1$/);
		expect(jobIdOwner(owned.id)).toBe(-1);
		expect(owned.user_id).toBe(-1);
	});

	test('a non-integer owner is no owner', () => {
		const manager = new MediaJobManager({ budgets: { maintenance: 1 } });
		expect(() =>
			manager.submit('zz_nan_owner', done, { lane: 'maintenance', userId: Number.NaN }),
		).toThrow();
	});

	test('control: every OTHER lane still accepts an unowned job', () => {
		const manager = new MediaJobManager();
		for (const lane of ['media', 'transcription', 'rag', 'export', 'export_file'] as JobLane[]) {
			expect(manager.submit(`zz_${lane}`, done, { lane }).user_id).toBe(null);
		}
	});
});
