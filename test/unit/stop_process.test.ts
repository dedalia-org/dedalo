/**
 * dd_utils_api::stop_process — the generic Stop button's wire (WC-043).
 *
 * The copied client has ALWAYS posted this action; until WC-043 no handler was
 * registered and every Stop click surfaced "Not retry-able HTTP error 400".
 * The handler derives the job id from the pfile basename, gates on ownership
 * (same rule as the status stream — no existence oracle for foreign job ids),
 * and aborts the job's controller so the tool handler winds down cooperatively.
 *
 * ENVELOPE v2 (engineering/ERRORS_SPEC.md §4): a refusal is a THROWN registry
 * code — `request.invalid_options` for an unusable pfile, and ONE
 * `resource.not_found` for unknown / terminal / FOREIGN alike, which is what
 * keeps a guessable job id from being an existence oracle.
 */

import { describe, expect, test } from 'bun:test';
import { stopUtilsProcess } from '../../src/core/api/process_status.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { mediaJobs } from '../../src/core/media/jobs.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';

const CLIENT_CORE = '../../client/dedalo/core';

const rqoWith = (options: Record<string, unknown>): Rqo =>
	({ dd_api: 'dd_utils_api', action: 'stop_process', options }) as unknown as Rqo;

/** The DedaloError a synchronous call threw, or a loud failure if it did not. */
function refusalOf(call: () => unknown): DedaloError {
	try {
		const value = call();
		throw new Error(`expected a refusal, got ${JSON.stringify(value)}`);
	} catch (error) {
		if (!(error instanceof DedaloError)) throw error;
		return error;
	}
}

describe('dd_utils_api stop_process', () => {
	test('registered in the utils action registry', async () => {
		const { utilsApiActions } = await import('../../src/core/api/handlers/dd_utils_api.ts');
		expect(typeof utilsApiActions.stop_process).toBe('function');
	});

	test('invalid or traversal pfile fails closed', async () => {
		const principal = await resolvePrincipal(-1);
		for (const pfile of ['', '../../etc/passwd', 'a/b.json', 'UPPER!bad.json']) {
			const refusal = refusalOf(() =>
				stopUtilsProcess(rqoWith({ pid: 1, pfile }), principal, 'stop-test'),
			);
			expect(refusal.code).toBe('request.invalid_options');
			expect(refusal.spec.status).toBe(400);
		}
	});

	test('unknown job answers "not running" (no existence oracle)', async () => {
		const principal = await resolvePrincipal(-1);
		const refusal = refusalOf(() =>
			stopUtilsProcess(
				rqoWith({ pid: 1, pfile: 'tool_x_run_99999_1.json' }),
				principal,
				'stop-test',
			),
		);
		// ONE code for unknown / terminal / foreign — the whole point of the shape.
		expect(refusal.code).toBe('resource.not_found');
		expect(refusal.spec.status).toBe(404);
	});

	test('stops a LIVE job: the worker signal aborts and the job ends stopped', async () => {
		const principal = await resolvePrincipal(-1);
		let sawAbort = false;
		const record = mediaJobs.submit(
			'test_stop_process',
			async ({ signal }) => {
				// Cooperative loop: run until the stop arrives (or a safety timeout).
				const deadline = Date.now() + 10_000;
				while (!signal.aborted && Date.now() < deadline) {
					await Bun.sleep(20);
				}
				sawAbort = signal.aborted;
				return { done: signal.aborted ? 'aborted' : 'timeout' };
			},
			{ lane: 'media', userId: -1 },
		);

		// Give the worker a tick to start, then stop it through the API handler.
		await Bun.sleep(50);
		const res = stopUtilsProcess(
			rqoWith({ pid: process.pid, pfile: `${record.id}.json` }),
			principal,
			'stop-test',
		);
		expect((res.body as { ok: boolean; data: boolean }).ok).toBe(true);
		expect((res.body as { data: boolean }).data).toBe(true);

		// The job must reach a terminal state with the signal observed.
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			const status = mediaJobs.status(record.id)?.status;
			if (status !== 'running' && status !== 'queued') break;
			await Bun.sleep(20);
		}
		expect(sawAbort).toBe(true);
		expect(mediaJobs.status(record.id)?.status).toBe('stopped');
	});

	test('the job tray’s Cancel sends the body this handler reads (RDA-153)', async () => {
		const body = await trayStopBody('observer_deferred_recompute_u7_1');
		const refusal = refusalOf(() =>
			stopUtilsProcess(body as unknown as Rqo, { userId: 7 } as Principal, 'stop-test'),
		);
		// the id was understood: an unknown job (404), not an unusable request (400)
		expect(refusal.code).toBe('resource.not_found');
		expect(refusal.message).toContain('observer_deferred_recompute_u7_1');
	});
});

/** The request body the client's tray posts to stop `jobId` (its own module, transport stubbed). */
async function trayStopBody(jobId: string): Promise<Record<string, unknown>> {
	const scope = globalThis as unknown as Record<string, unknown>;
	const saved = { window: scope.window, document: scope.document };
	scope.window = globalThis;
	scope.document = { addEventListener() {}, createElement: () => ({}), documentElement: {} };
	try {
		const { data_manager } = await import(`${CLIENT_CORE}/common/js/data_manager.js`);
		const { stop_job } = await import(`${CLIENT_CORE}/page/js/job_tray.js`);
		const request = data_manager.request;
		let sent: Record<string, unknown> = {};
		data_manager.request = async (options: { body: Record<string, unknown> }) => {
			sent = options.body;
			return { ok: true, data: true };
		};
		try {
			await stop_job({ job_id: jobId });
		} finally {
			data_manager.request = request;
		}
		return sent;
	} finally {
		Object.assign(scope, saved);
	}
}
