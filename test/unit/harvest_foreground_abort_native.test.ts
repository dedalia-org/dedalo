/**
 * AN ABANDONED PREVIEW LEAVES THE SITE'S QUEUE (RCZ-166).
 *
 * The harvesting door paces one site at a time: a request waits in a per-origin queue.
 * Those waits listened only to a BACKGROUND job's stop signal, so a foreground
 * `preview_url` whose operator closed the window kept its place, and its request still
 * went out, minutes later, for nobody.
 *
 *   A  the two acquisition tools' real `preview_url`, through the real `tool_request` door,
 *      queued behind a held turn: the client goes away → the call ends at once, in the
 *      queue (`stage: 'queue'`).
 *   B  the two handlers alone, so a tool whose handler stops passing the signal is red
 *      on its own.
 *   C  a background call keeps the JOB's signal: a client signal never replaces it.
 *   D  census: who names `whileCallerWaits` or `clientSignal`, anywhere. Each site is
 *      REVIEWED; that a COMMIT finishes for a caller who left is measured by the two
 *      tools' own commit gates (every commit there runs with the client gone).
 *
 * Nothing here reaches a site: robots.txt is answered by a scripted hop before the call,
 * and the request never gets its turn (the holder's turn outlives the assertion).
 * Mutants (red here): `whileCallerWaits` removed from either handler → A + B;
 * `clientSignal` not passed by dd_tools_api or by dispatchToolRequest → A.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { toolsApiActions } from '../../src/core/api/handlers/dd_tools_api.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { acquireTurn, clearPacingForTests, originLoad } from '../../src/core/harvest/pacing.ts';
import { clearRobotsCache, robotsPolicyFor } from '../../src/core/harvest/robots.ts';
import { withHarvestTransportArmedForTests } from '../../src/core/harvest/transport_arming.ts';
import { currentJobSignal, runWithJobSignal } from '../../src/core/media/job_scope.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import { whileCallerWaits } from '../../src/core/tools/module.ts';
import { stripComments } from '../helpers/strip_comments.ts';

const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const toolRequest = toolsApiActions.tool_request as NonNullable<
	typeof toolsApiActions.tool_request
>;
const PREVIEWS = [
	{ tool: 'tool_numisdata_acquisition', url: 'https://www.biddr.com/auctions/zz/browse?a=1' },
	{
		tool: 'tool_bibliography_acquisition',
		url: 'https://zz-abandoned.test/index.php/zz/oai',
	},
] as const;

afterEach(() => {
	clearPacingForTests();
	clearRobotsCache();
});

/** robots.txt already read (nothing disallowed), and the site's one turn taken. */
async function holdTheSite(url: string) {
	const answered = await withHarvestTransportArmedForTests(() =>
		robotsPolicyFor(new URL(url), Date.now(), {
			hop: async () =>
				({ status: 404, headers: new Headers(), body: null, bytes: new Uint8Array() }) as never,
		}),
	);
	expect(answered.kind).not.toBe('unavailable');
	return acquireTurn(new URL(url).origin, 3_000);
}

const settled = async (call: Promise<unknown>): Promise<unknown> =>
	Promise.race([
		call.then(
			() => 'answered',
			(error) => error,
		),
		Bun.sleep(1_500).then(() => 'still waiting'),
	]);

describe('RCZ-166 — a foreground preview waits only as long as its caller', () => {
	for (const { tool, url } of PREVIEWS) {
		test(`A: ${tool} preview_url through the door ends when the client goes`, async () => {
			await getLoadedTool(tool); // the cold registry load is not the wait under test
			const release = await holdTheSite(url);
			const client = new AbortController();
			const call = toolRequest(
				{ source: { model: tool, action: 'preview_url' }, options: { url } } as never as Rqo,
				{
					requestId: 'rcz166',
					clientIp: '127.0.0.1',
					session: { userId: ROOT.userId },
					principal: ROOT,
					clientSignal: client.signal,
				} as never,
			);
			let early: unknown;
			call.then(
				(answered) => (early = { answered }),
				(error) => (early = error),
			);
			const deadline = Date.now() + 10_000;
			while (originLoad(new URL(url).origin) < 2) {
				// the holder and this call; one that ends before it queues says why
				expect(early).toBeUndefined();
				expect(Date.now()).toBeLessThan(deadline);
				await Bun.sleep(5);
			}
			client.abort();
			expect(await settled(call)).toMatchObject({
				coordinates: { reason: 'aborted', stage: 'queue' },
			});
			release();
		}, 20_000);

		test(`B: the ${tool} handler hands its caller's signal to the wait`, async () => {
			const release = await holdTheSite(url);
			const handler = (await getLoadedTool(tool))?.module?.apiActions.preview_url?.handler;
			if (handler === undefined) throw new Error(`${tool} has no preview_url`);
			const client = new AbortController();
			const queued = Promise.withResolvers<void>();
			const answer = settled(
				handler({
					principal: ROOT,
					userId: ROOT.userId,
					options: { url },
					background: false,
					clientSignal: client.signal,
					publishProgress: () => queued.resolve(), // the door says it is waiting
				}),
			);
			await queued.promise;
			client.abort();
			expect(await answer).toMatchObject({ coordinates: { reason: 'aborted', stage: 'queue' } });
			release();
		}, 20_000);
	}

	test('C: the job signal wins over a client signal; with neither, the work runs unscoped', () => {
		const job = new AbortController().signal;
		const client = new AbortController().signal;
		expect(whileCallerWaits({ clientSignal: client }, currentJobSignal)).toBe(client);
		expect(
			runWithJobSignal(job, () => whileCallerWaits({ clientSignal: client }, currentJobSignal)),
		).toBe(job);
		expect(whileCallerWaits({}, currentJobSignal)).toBeUndefined();
	});
});

/** Every site that knows the caller's signal, and why a write never ends with it. */
const REVIEWED_READS: Record<string, { count: number; reason: string }> = {
	'src/server.ts': { count: 1, reason: 'the request layer: where the signal is born' },
	'src/core/api/handler_context.ts': { count: 1, reason: 'the request layer: its declaration' },
	'src/core/api/handlers/dd_tools_api.ts': { count: 1, reason: 'hands it to the tool dispatcher' },
	'src/core/api/handlers/dd_external_api.ts': {
		count: 1,
		reason: 'a read of an external record service',
	},
	'src/core/tools/dispatch.ts': { count: 2, reason: 'hands the signal to the handler context' },
	'src/core/tools/module.ts': { count: 5, reason: 'the definition itself' },
	'tools/tool_bibliography_acquisition/server/index.ts': {
		count: 2,
		reason: 'import + preview_url: fetches and parses a page',
	},
	'tools/tool_numisdata_acquisition/server/index.ts': {
		count: 2,
		reason: 'import + preview_url: fetches and parses a page',
	},
};

test('D: only reviewed, read-only work ends with its caller', () => {
	const repo = join(import.meta.dir, '..', '..');
	const SITE = /\bwhileCallerWaits\b|\bclientSignal\b/g;
	const found: Record<string, number> = {};
	let scanned = 0;
	for (const root of ['src', 'tools']) {
		for (const path of new Bun.Glob(`${root}/**/*.ts`).scanSync({ cwd: repo })) {
			if (path.endsWith('.test.ts')) continue;
			scanned++;
			const hits = stripComments(readFileSync(join(repo, path), 'utf8')).match(SITE);
			if (hits !== null) found[path] = hits.length;
		}
	}
	expect(scanned).toBeGreaterThan(200);
	expect(found).toEqual(
		Object.fromEntries(Object.entries(REVIEWED_READS).map(([file, entry]) => [file, entry.count])),
	);
});
