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
 *   F  census: only the job manager calls its work a background job's, so no other door
 *      can lift a person's limit by saying so.
 *   E  A PERSON WAITS AT MOST 30 s FOR A SITE'S TURN (owner ruling 2026-12-18): then
 *      `rate.limited`, with no request sent and the place given back in order. The queue
 *      and the site's pause are ONE wait; the request itself is not in it. A BACKGROUND
 *      JOB, run by the real job manager, waits as long as it takes.
 *
 * Nothing here reaches a site: robots.txt is answered by a scripted hop before the call,
 * and the request never gets its turn (the holder's turn outlives the assertion).
 * Mutants (red here): `whileCallerWaits` removed from either handler → A + B;
 * `clientSignal` not passed by dd_tools_api or by dispatchToolRequest → A; no limit → E;
 * the limit on a job too, or the job manager not marking its scope → E (job); the pause
 * left out of the wait → E (pause); the place released at once on the refusal → E (order).
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { toolsApiActions } from '../../src/core/api/handlers/dd_tools_api.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import {
	acquireTurn,
	clearPacingForTests,
	MAX_FOREGROUND_WAIT_MS,
	originLoad,
	type PacingDeps,
} from '../../src/core/harvest/pacing.ts';
import { clearRobotsCache, robotsPolicyFor } from '../../src/core/harvest/robots.ts';
import { withHarvestTransportArmedForTests } from '../../src/core/harvest/transport_arming.ts';
import { currentJobSignal, runWithJobSignal } from '../../src/core/media/job_scope.ts';
import { MediaJobManager } from '../../src/core/media/jobs.ts';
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
		url: 'https://zz-abandoned.test/index.php/zz/issue/current',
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
			const queued = () => originLoad(new URL(url).origin) >= 2; // the holder and this call
			while (!queued() && early === undefined && Date.now() < deadline) await Bun.sleep(5);
			// one that ends before it queues says why; outside the loop, one run asserts what any does
			expect(early).toBeUndefined();
			expect(queued()).toBe(true);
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

/** A clock the test moves: a timer fires when the clock passes it, unless it was cancelled. */
function fakeClock() {
	const clock = { now: 1_000_000 };
	const timers = new Set<{ at: number; callback: () => void }>();
	const deps: PacingDeps = {
		now: () => clock.now,
		sleep: async (ms) => {
			clock.now += ms;
		},
		setTimer: () => {},
		startTimer: (callback, ms) => {
			const timer = { at: clock.now + ms, callback };
			timers.add(timer);
			return () => {
				timers.delete(timer);
			};
		},
	};
	const advance = async (ms: number) => {
		clock.now += ms;
		for (const timer of [...timers]) if (timer.at <= clock.now) timer.callback();
		await Bun.sleep(0);
	};
	return { deps, advance, timers };
}

describe('RCZ-166 — a person waits at most 30 s for a turn; a background job has no limit', () => {
	const SITE = 'https://zz-wait.test';
	/** No other timer on the path is in (this, 30 s]. */
	const LIMIT_FLOOR_MS = MAX_FOREGROUND_WAIT_MS - 1_000;

	test('E: 30 s in the queue, then rate.limited; the next caller still waits for the one ahead', async () => {
		expect(MAX_FOREGROUND_WAIT_MS).toBe(30_000);
		const { deps, advance, timers } = fakeClock();
		const holder = await acquireTurn(SITE, 3_000, deps);
		const person = settled(acquireTurn(SITE, 3_000, deps));
		await advance(29_999);
		expect(originLoad(SITE)).toBe(2); // still in the queue
		const behind = acquireTurn(SITE, 3_000, deps);
		let behindStarted = false;
		behind.then(() => (behindStarted = true));
		await advance(1);
		expect(await person).toMatchObject({
			code: 'rate.limited',
			coordinates: { reason: 'wait_exceeded', stage: 'queue' },
		});
		await Bun.sleep(5);
		expect(behindStarted).toBe(false); // the refused place let nobody past the holder
		holder();
		(await behind)();
		expect(originLoad(SITE)).toBe(0); // every place was given back
		expect(timers.size).toBe(0); // and no timer outlives its wait
	});

	test('E: the pause counts: a start past the 30 s is refused at once, and takes no turn', async () => {
		const { deps, advance } = fakeClock();
		(await acquireTurn(SITE, 3_000, deps))(40_000); // a Retry-After of 40 s
		expect(await settled(acquireTurn(SITE, 3_000, deps))).toMatchObject({
			code: 'rate.limited',
			retryAfterMs: 40_000,
			coordinates: { reason: 'wait_exceeded', stage: 'pace' },
		});
		expect(originLoad(SITE)).toBe(0);
		await advance(10_000); // now 30 s away: exactly the limit, allowed
		(await acquireTurn(SITE, 3_000, deps))();
	});

	test('E: the queue and the pause are one wait', async () => {
		const { deps, advance } = fakeClock();
		const holder = await acquireTurn(SITE, 3_000, deps);
		const person = settled(acquireTurn(SITE, 3_000, deps));
		await advance(28_000);
		holder(); // its turn, but the site's 3 s pause would end at 31 s
		expect(await person).toMatchObject({ code: 'rate.limited', retryAfterMs: 3_000 });
	});

	test('E: the limit is on the wait, not on the request the turn is held for', async () => {
		const { deps, advance, timers } = fakeClock();
		const done = await acquireTurn(SITE, 3_000, deps);
		expect(timers.size).toBe(0);
		await advance(120_000);
		expect(originLoad(SITE)).toBe(1); // still held, however long the request takes
		done();
	});

	test('E: a background job waits past it, its own narrower signal included', async () => {
		const { deps, advance, timers } = fakeClock();
		const manager = new MediaJobManager();
		for (const scoped of [false, true]) {
			const holder = await acquireTurn(SITE, 3_000, deps);
			const turn = () => acquireTurn(SITE, 3_000, deps);
			const job = manager.submit(
				'zz_harvest_wait',
				async () => {
					// a tool that adds a deadline of its own (the RDF import) is still a job
					const done = await (scoped
						? runWithJobSignal(new AbortController().signal, turn)
						: turn());
					done();
					return 'had its turn';
				},
				{ lane: 'media' },
			);
			while (originLoad(SITE) < 2) await Bun.sleep(1);
			expect(timers.size).toBe(0); // nothing is counting
			await advance(600_000);
			holder(60_000); // and then the longest pause there is
			while (manager.status(job.id)?.status === 'running') await Bun.sleep(1);
			expect(manager.status(job.id)).toMatchObject({ status: 'done', data: 'had its turn' });
			await advance(60_000);
		}
	});

	for (const { tool, url } of PREVIEWS) {
		test(`E: ${tool} preview_url through the door answers rate.limited at the limit`, async () => {
			await getLoadedTool(tool);
			const client = new AbortController();
			const release = await holdTheSite(url);
			const real = globalThis.setTimeout;
			const armed: number[] = [];
			// the real 30 s timer, fired early: the one thing here a test cannot wait for
			globalThis.setTimeout = ((callback: () => void, ms?: number) => {
				// a RANGE: the engine arms what is left of the 30 s, on a later clock read
				if (ms === undefined || ms <= LIMIT_FLOOR_MS || ms > MAX_FOREGROUND_WAIT_MS) {
					return real(callback, ms);
				}
				armed.push(ms);
				return real(callback, 5);
			}) as unknown as typeof setTimeout;
			try {
				const answer = toolRequest(
					{ source: { model: tool, action: 'preview_url' }, options: { url } } as never as Rqo,
					{
						requestId: 'rcz166',
						clientIp: '127.0.0.1',
						session: { userId: ROOT.userId },
						principal: ROOT,
						clientSignal: client.signal,
					} as never,
				).catch((error) => error);
				expect(await answer).toMatchObject({ code: 'rate.limited' });
				expect(armed).toHaveLength(1);
			} finally {
				globalThis.setTimeout = real;
				client.abort(); // whatever went wrong, the freed turn must not reach the site
				release();
			}
		}, 20_000);
	}
});

/** Every site that knows the caller's signal, and why a write never ends with it. */
const REVIEWED_READS: Record<string, { count: number; reason: string }> = {
	'src/server.ts': { count: 1, reason: 'the request layer: where the signal is born' },
	'src/core/api/handler_context.ts': { count: 1, reason: 'the request layer: its declaration' },
	'src/core/api/handlers/dd_tools_api.ts': {
		count: 3,
		reason: 'hands it to the tool dispatcher, and to the session-bound stream of its answer',
	},
	'src/core/api/session_bound_stream.ts': {
		count: 4,
		reason: 'ends the STREAM of a tool whose reader left; the run it follows goes on',
	},
	'src/core/api/handlers/dd_external_api.ts': {
		count: 1,
		reason: 'a read of an external record service',
	},
	'src/core/api/handlers/dd_component_av_api.ts': {
		count: 2,
		reason:
			'import + the clip of a transcription tag: a derivative cut for the reader who waits, rebuilt on the next request',
	},
	'src/core/api/handlers/dd_utils_api.ts': {
		count: 6,
		reason:
			'get_job_events and get_process_status hand it to their job streams (SEC7-070, RDA-121); import + the preview of a staged upload, which stores nothing in a record',
	},
	'src/core/api/process_status.ts': {
		count: 2,
		reason: 'RDA-121: the polled job stream ends with its reader; the job goes on',
	},
	'src/core/api/job_stream.ts': {
		count: 8,
		reason: 'SEC7-070: ends the STREAM of a caller that left; the job it follows runs on',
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
	'tools/tool_pdf_extractor/server/index.ts': {
		count: 2,
		reason: 'import + the text extraction: reads the PDF and answers its text',
	},
	'tools/tool_import_dedalo_csv/server/index.ts': {
		count: 2,
		reason:
			'SEC7-039: get_csv_files and validate_files stop parsing when the caller leaves; import_files follows the run alone (RDA-186)',
	},
};

/** How many times each production file names `pattern`, comments aside. */
function namedIn(pattern: RegExp): Record<string, number> {
	const repo = join(import.meta.dir, '..', '..');
	const found: Record<string, number> = {};
	let scanned = 0;
	for (const root of ['src', 'tools']) {
		for (const path of new Bun.Glob(`${root}/**/*.ts`).scanSync({ cwd: repo })) {
			if (path.endsWith('.test.ts')) continue;
			scanned++;
			const hits = stripComments(readFileSync(join(repo, path), 'utf8')).match(pattern);
			if (hits !== null) found[path] = hits.length;
		}
	}
	expect(scanned).toBeGreaterThan(200);
	return found;
}

test('F: only the job manager marks its work as a background job', () => {
	expect(namedIn(/\brunAsBackgroundJob\b/g)).toEqual({
		'src/core/media/job_scope.ts': 1, // the definition
		'src/core/media/jobs.ts': 2, // import + runWorker
	});
});

test('D: only reviewed, read-only work ends with its caller', () => {
	expect(namedIn(/\bwhileCallerWaits\b|\bclientSignal\b/g)).toEqual(
		Object.fromEntries(Object.entries(REVIEWED_READS).map(([file, entry]) => [file, entry.count])),
	);
});
