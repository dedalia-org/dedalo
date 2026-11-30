/**
 * THE RUNNER OPTIONS A `diffuse` REQUEST MAY STORE — an ALLOWLIST (RCX-057).
 *
 * The job spec is what the runner executes; its `options` used to be the
 * client's own object minus two denied keys, so any key the runner later
 * learned to read (and `stub_run`, the P0 lifecycle harness that publishes
 * NOTHING yet reports the run as done) was a client switch. Now every key is
 * built here from a typed rule, and anything not named below is dropped:
 *
 *   levels                        relation-graph recursion budget: a positive
 *                                 integer, clamped to the server ceiling
 *                                 (diffusionResolveLevels) for everyone;
 *                                 anything else → absent (runner default);
 *   skip_publication_state_check  turns OFF the per-record publication gate:
 *                                 a GLOBAL ADMIN's literal `true` only;
 *   stub_run                      the test harness: a literal `true`, in a
 *                                 TEST PROCESS only (isTestProcess). Outside
 *                                 one the REQUEST is refused (400
 *                                 request.invalid_options, W7 review #9 —
 *                                 silently dropping it turned a no-op harness
 *                                 run into a REAL publication), and the runner
 *                                 refuses it again (assertRunnableStub), so a
 *                                 spec stored by any other door cannot fake a
 *                                 run either.
 *
 * Absence is the contract for an unset option (a present-but-undefined key
 * reads as "explicitly set" downstream).
 */

import { isTestProcess } from '../../config/suite_database.ts';
import { DedaloError } from '../../core/errors/index.ts';
import { diffusionResolveLevels } from '../plan/compile.ts';

/** The keys a stored diffusion job spec's `options` may carry — nothing else. */
export interface RunnerOptions {
	levels?: number;
	skip_publication_state_check?: true;
	stub_run?: true;
}

/** Build the stored runner options from the client's, by rule. */
export function runnerOptionsFor(
	client: Readonly<Record<string, unknown>>,
	principal: { readonly isGlobalAdmin: boolean },
	testProcess: boolean = isTestProcess(),
): RunnerOptions {
	const options: RunnerOptions = {};
	const levels = clampedLevels(client.levels);
	if (levels !== undefined) options.levels = levels;
	if (principal.isGlobalAdmin && client.skip_publication_state_check === true) {
		options.skip_publication_state_check = true;
	}
	if (client.stub_run === true) {
		refuseStubOutsideTests(testProcess);
		options.stub_run = true;
	}
	return options;
}

/** The request door's refusal of the harness outside a test process. */
function refuseStubOutsideTests(testProcess: boolean): void {
	if (testProcess) return;
	const sentence = 'stub_run is a test-suite harness: it is refused outside a test process';
	throw new DedaloError('request.invalid_options', { message: sentence, publicMessage: sentence });
}

/** A positive integer budget, ceiling-clamped; undefined = the runner default. */
function clampedLevels(requested: unknown): number | undefined {
	const value = Math.floor(Number(requested));
	if (!Number.isFinite(value) || value < 1) return undefined;
	return Math.min(value, diffusionResolveLevels());
}

/**
 * The runner's own refusal: a stored `stub_run` outside a test process is a
 * forged or legacy spec — failing the job beats reporting a publication that
 * never happened.
 */
export function assertRunnableStub(testProcess: boolean = isTestProcess()): void {
	if (testProcess) return;
	throw new DedaloError('internal.invariant', {
		message: 'diffusion job spec asks for stub_run outside a test process — refused',
	});
}
