/**
 * RCX-057 — the runner options a `diffuse` request may store are an ALLOWLIST
 * (src/diffusion/jobs/runner_options.ts), and `stub_run` — the harness that
 * publishes nothing yet reports a run done — is a TEST-PROCESS seam at BOTH
 * doors: the diffuse door REFUSES it outside a test process (a typed 400,
 * request.invalid_options — never silently dropped), and the runner refuses a
 * stored one outside a test process. The DIFF-B row of engineering/TRIPWIRES.md
 * credits THIS file with these legs and the unknown-key drop.
 *
 * The test-process bit is an explicit parameter (default isTestProcess()), so
 * the production branch is driven here without changing this process's env.
 * The diffuse door's behavioural twin (the STORED spec, real principals) is
 * test/unit/diffusion_diffuse_scope_native.test.ts.
 *
 * HERMETIC: pure functions, no DB.
 */

import { describe, expect, test } from 'bun:test';
import { isDedaloError } from '../../src/core/errors/index.ts';
import { assertRunnableStub, runnerOptionsFor } from '../../src/diffusion/jobs/runner_options.ts';
import { diffusionResolveLevels } from '../../src/diffusion/plan/compile.ts';

const READER = { isGlobalAdmin: false };
const ADMIN = { isGlobalAdmin: true };

describe('RCX-057 — runner options are an allowlist', () => {
	test('an unknown client key never reaches the stored spec', () => {
		const stored = runnerOptionsFor(
			{ dangerous_future_flag: true, type: 'sql', total: 9, process_id: 'x', levels: 1 },
			ADMIN,
			true,
		);
		expect(stored).toEqual({ levels: 1 });
	});

	test('stub_run outside a test process is REFUSED at the request (400), even for a global admin', () => {
		for (const principal of [ADMIN, READER]) {
			let caught: unknown = null;
			try {
				runnerOptionsFor({ stub_run: true }, principal, false);
			} catch (error) {
				caught = error;
			}
			expect((caught as { code?: string } | null)?.code).toBe('request.invalid_options');
		}
		// Not a literal true: not the harness, just an unknown value — dropped.
		expect(Object.hasOwn(runnerOptionsFor({ stub_run: 'true' }, ADMIN, false), 'stub_run')).toBe(
			false,
		);
	});

	test('CONTROL — stub_run inside a test process survives (literal true only)', () => {
		expect(runnerOptionsFor({ stub_run: true }, READER, true).stub_run).toBe(true);
		expect(Object.hasOwn(runnerOptionsFor({ stub_run: 'true' }, READER, true), 'stub_run')).toBe(
			false,
		);
	});

	test('skip_publication_state_check: a global admin literal true only', () => {
		expect(
			Object.hasOwn(
				runnerOptionsFor({ skip_publication_state_check: true }, READER, true),
				'skip_publication_state_check',
			),
		).toBe(false);
		expect(
			Object.hasOwn(
				runnerOptionsFor({ skip_publication_state_check: 1 }, ADMIN, true),
				'skip_publication_state_check',
			),
		).toBe(false);
		expect(
			runnerOptionsFor({ skip_publication_state_check: true }, ADMIN, true)
				.skip_publication_state_check,
		).toBe(true);
	});

	test('levels: a positive integer, ceiling-clamped; anything else absent', () => {
		const ceiling = diffusionResolveLevels();
		expect(runnerOptionsFor({ levels: ceiling + 50 }, ADMIN, true).levels).toBe(ceiling);
		expect(runnerOptionsFor({ levels: 1.9 }, READER, true).levels).toBe(1);
		for (const bad of [0, -2, 'x', null, Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
			expect(Object.hasOwn(runnerOptionsFor({ levels: bad }, READER, true), 'levels')).toBe(false);
		}
	});
});

describe('RCX-057 — the runner refuses a stored stub_run outside a test process', () => {
	test('outside a test process: a typed refusal', () => {
		let caught: unknown = null;
		try {
			assertRunnableStub(false);
		} catch (error) {
			caught = error;
		}
		expect(isDedaloError(caught)).toBe(true);
		expect((caught as { code?: string }).code).toBe('internal.invariant');
	});

	test('CONTROL — inside a test process it passes', () => {
		expect(() => assertRunnableStub(true)).not.toThrow();
	});
});
