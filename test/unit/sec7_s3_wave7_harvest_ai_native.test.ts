/**
 * Wave S3-7 (B04_harvest_ai) regression tests: SEC7-115..125, SEC7-127..129
 * (SEC7-119 / 120: external_transport_native.test.ts, steps 5 and 7.)
 */
import { afterAll, afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateChangePlan } from '../../src/ai/agent/change_plan.ts';
import { describeSection } from '../../src/ai/mcp/tools/discovery.ts';
import { uploadMedia } from '../../src/ai/mcp/tools/media.ts';
import { readSectionRecord } from '../../src/ai/mcp/tools/records_read.ts';
import { llmEgress } from '../../src/ai/rag/ask_config.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import {
	acquireTurn,
	clearPacingForTests,
	MAX_FOREGROUND_WAIT_MS,
	MIN_INTERVAL_MS,
	originLoad,
	__test as pacingTest,
} from '../../src/core/harvest/pacing.ts';
import {
	assertRobotsAllow,
	clearRobotsCache,
	ROBOTS_FAILURE_TTL_MS,
	robotsPolicyFor,
	__test as robotsTest,
} from '../../src/core/harvest/robots.ts';
import { withHarvestTransportArmedForTests } from '../../src/core/harvest/transport_arming.ts';
import { currentJobSignal, runAsBackgroundJob } from '../../src/core/media/job_scope.ts';
import { downloadRemoteOntologyFile } from '../../src/core/ontology/data_io_import.ts';
import { getPermissions } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { localAsrProvider } from '../../src/core/tools/transcription_local_asr.ts';
import { downloadReleaseArchive } from '../../src/core/update/code_download.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const { MAX_PLACES_PER_PERSON, personLoad } = pacingTest;

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

/** Run `fn` as the foreground request of user `userId`. */
const asUser = <T>(userId: number, fn: () => T): T =>
	runWithRequestContext(
		{
			principal: { userId, isGlobalAdmin: false, isDeveloper: false },
			session: null,
			requestId: `u${userId}`,
			clientIp: '127.0.0.1',
		} as never,
		fn,
	);
/** The i-th of a crowd in which nobody passes their own share. */
const crowd = (i: number): number => 1 + Math.floor(i / MAX_PLACES_PER_PERSON);

describe('SEC7-116: harvest pacing hard ceilings', () => {
	test('enforces MAX_TRACKED_ORIGINS and MAX_QUEUE_PER_ORIGIN with rate.limited', async () => {
		clearPacingForTests();
		try {
			const pending: Promise<void>[] = [];
			const deps = { now: () => 1_000, sleep: async () => {}, setTimer: () => {} };
			const ask = () => acquireTurn('https://queue-cap.example', 0, deps);
			const first = await asUser(crowd(0), ask);
			for (let i = 1; i < pacingTest.MAX_QUEUE_PER_ORIGIN; i++) {
				pending.push(asUser(crowd(i), ask).then((done) => done()));
			}
			await expect(
				acquireTurn('https://queue-cap.example', 0, {
					now: () => 1_000,
					sleep: async () => {},
					setTimer: () => {},
				}),
			).rejects.toThrow(/queue for https:\/\/queue-cap\.example is full/);
			first();
			await Promise.allSettled(pending);
			expect(pacingTest.MAX_TRACKED_ORIGINS).toBeGreaterThan(0);
		} finally {
			clearPacingForTests();
		}
	});
});

describe('SEC7-127: llmEgress normalizes case and whitespace', () => {
	test('treats padded/uppercase external as external', () => {
		const e = llmEgress({
			DEDALO_RAG_LLM_ENDPOINT: 'http://127.0.0.1:8080',
			DEDALO_RAG_LLM_EGRESS: ' EXTERNAL ',
		} as never);
		expect(e.declaredExternal).toBe(true);
		expect(e.offPremises).toBe(true);
	});
});

/** A person's caps never reach a background job (owner ruling 2026-12-18, RDA-408). */
describe('RDA-408: the harvest caps refuse people, never a background job', () => {
	const still = { now: () => 1_000, sleep: async () => {}, setTimer: () => {} };
	const asJob = <T>(fn: () => T): T => runAsBackgroundJob(new AbortController().signal, fn);
	/** Did the call take a place, or was it refused at once? */
	const outcome = async (call: Promise<unknown>): Promise<string> =>
		Promise.race([
			call.then(
				() => 'served',
				(error) => String((error as DedaloError).code),
			),
			Bun.sleep(50).then(() => 'waiting'),
		]);

	afterEach(() => {
		clearPacingForTests();
		clearRobotsCache();
	});

	test('a full queue of people: the next person is refused, a job joins and is served', async () => {
		const origin = 'https://rda408-queue.example';
		const holder = await acquireTurn(origin, 0, still);
		const people: Promise<void>[] = [];
		for (let i = 1; i < pacingTest.MAX_QUEUE_PER_ORIGIN; i++) {
			people.push(asUser(crowd(i), () => acquireTurn(origin, 0, still)).then((done) => done()));
		}
		expect(await outcome(acquireTurn(origin, 0, still))).toBe('rate.limited');
		const job = asJob(() => acquireTurn(origin, 0, still));
		expect(await outcome(job)).toBe('waiting');
		// the job's place is not a person's: the queue still admits nobody else
		expect(await outcome(acquireTurn(origin, 0, still))).toBe('rate.limited');
		holder();
		(await job)();
		await Promise.all(people);
		// every place was given back: a person is admitted again
		expect(await outcome(acquireTurn(origin, 0, still))).toBe('served');
	});

	test('one person cannot fill a site’s queue: the rest wait in their own line, a colleague is next', async () => {
		// half the starts that fit in one wait at our floor pace
		expect(MAX_PLACES_PER_PERSON).toBe(5);
		expect(MAX_PLACES_PER_PERSON * MIN_INTERVAL_MS).toBeLessThan(MAX_FOREGROUND_WAIT_MS);
		const origin = 'https://rda408-share.example';
		const order: string[] = [];
		const ask = (user: number, name: string) =>
			asUser(user, () => acquireTurn(origin, 0, still)).then((done) => {
				order.push(name);
				done();
			});
		const holder = await asUser(1, () => acquireTurn(origin, 0, still));
		const busy = Array.from({ length: 40 }, (_, i) => ask(1, `busy ${i}`));
		await Bun.sleep(0);
		expect(originLoad(origin)).toBe(MAX_PLACES_PER_PERSON); // 40 more asked, 4 more admitted
		expect(asUser(1, () => personLoad(origin))).toEqual({
			places: MAX_PLACES_PER_PERSON,
			ownLine: 41 - MAX_PLACES_PER_PERSON,
		});
		const colleague = ask(2, 'colleague');
		await Bun.sleep(0);
		holder();
		await Promise.all([...busy, colleague]);
		// behind the places the busy person held, before everything in their line
		expect(order.indexOf('colleague')).toBe(MAX_PLACES_PER_PERSON - 1);
		expect(order).toHaveLength(41);
		expect(asUser(1, () => personLoad(origin))).toEqual({ places: 0, ownLine: 0 });
		expect(originLoad(origin)).toBe(0);
	});

	test('a refused place gives the share back; a job has no share', async () => {
		const origin = 'https://rda408-back.example';
		const holder = await asJob(() => acquireTurn(origin, 0, still));
		for (let i = 0; i < MAX_PLACES_PER_PERSON * 3; i++) {
			asJob(() => acquireTurn(origin, 0, still)).then((done) => done());
		}
		expect(originLoad(origin)).toBe(1 + MAX_PLACES_PER_PERSON * 3); // no job waited apart
		expect(personLoad(origin)).toEqual({ places: 0, ownLine: 0 });
		holder();
		await Bun.sleep(5);
		for (let i = 0; i < pacingTest.MAX_TRACKED_ORIGINS; i++) {
			await asJob(() => acquireTurn(`https://rda408-t${i}.example`, 0, still));
		}
		const refused = 'https://rda408-refused.example';
		expect(await outcome(acquireTurn(refused, 0, still))).toBe('rate.limited');
		expect(personLoad(refused)).toEqual({ places: 0, ownLine: 0 });
	});

	test('jobs queued on a site never use up the places of people', async () => {
		const origin = 'https://rda408-jobs.example';
		const holder = await acquireTurn(origin, 0, still);
		const jobs: Promise<void>[] = [];
		for (let i = 0; i < pacingTest.MAX_QUEUE_PER_ORIGIN; i++) {
			jobs.push(asJob(() => acquireTurn(origin, 0, still)).then((done) => done()));
		}
		const person = acquireTurn(origin, 0, still);
		expect(await outcome(person)).toBe('waiting');
		holder();
		(await person)();
		await Promise.all(jobs);
	});

	test('a full origin tracker: a person is refused a new site, a job is served', async () => {
		for (let i = 0; i < pacingTest.MAX_TRACKED_ORIGINS; i++) {
			await acquireTurn(`https://rda408-${i}.example`, 0, still);
		}
		expect(await outcome(acquireTurn('https://rda408-new.example', 0, still))).toBe('rate.limited');
		const job = asJob(() => acquireTurn('https://rda408-new.example', 0, still));
		expect(await outcome(job)).toBe('served');
	});

	test('a full robots table: a person hears OUR limit, not the site’s failure; a job asks', async () => {
		const asked: string[] = [];
		const stalled = {
			hop: (request: { url: URL }) => {
				asked.push(request.url.host);
				return new Promise<never>(() => {});
			},
		};
		await withHarvestTransportArmedForTests(async () => {
			const ask = (host: string) => assertRobotsAllow(new URL(`https://${host}/x`), 0, stalled);
			for (let i = 0; i < robotsTest.ROBOTS_MAX_INFLIGHT; i++) {
				void ask(`rda408-r${i}.example`).catch(() => {});
			}
			expect(await outcome(ask('rda408-person.example'))).toBe('rate.limited');
			expect(await outcome(asJob(() => ask('rda408-job.example')))).toBe('waiting');
			// who is already being asked for is shared, not refused
			expect(await outcome(ask('rda408-r0.example'))).toBe('waiting');
		});
		expect(asked).toContain('rda408-job.example');
		expect(asked).not.toContain('rda408-person.example');
	});
});

describe('SEC7-117 / RDA-490: the whole robots.txt chain has one deadline, and its verdict is kept', () => {
	afterEach(() => {
		jest.useRealTimers();
		clearRobotsCache();
	});

	test('a slow redirect chain is cut, remembered as unavailable, and re-asked after the failure TTL', async () => {
		jest.useFakeTimers();
		let hops = 0;
		/** Every hop answers in 9 s — under the per-hop limit — with one more redirect. */
		const slowChain = {
			hop: (request: { url: URL; signal?: AbortSignal | undefined }) => {
				hops++;
				const step = hops;
				return new Promise<never>((resolve, reject) => {
					const signal = currentJobSignal();
					signal?.addEventListener('abort', () =>
						reject(
							new DedaloError('security.outbound_failed', { coordinates: { reason: 'aborted' } }),
						),
					);
					setTimeout(
						() =>
							resolve({
								status: 302,
								headers: new Headers(),
								location: `https://${request.url.host}/r${step}.txt`,
								body: null,
								bytes: new Uint8Array(),
							} as never),
						9_000,
					);
				});
			},
		};
		await withHarvestTransportArmedForTests(async () => {
			const url = new URL('https://rda490.example/x');
			const ask = (now: number) => robotsPolicyFor(url, now, slowChain);
			let kind: string | undefined;
			const first = ask(0).then((policy) => {
				kind = policy.kind;
			});
			for (let ms = 0; ms < robotsTest.ROBOTS_CHAIN_TIMEOUT_MS - 1_000; ms += 1_000) {
				jest.advanceTimersByTime(1_000);
				for (let i = 0; i < 20; i++) await Promise.resolve();
			}
			expect(kind).toBeUndefined();
			jest.advanceTimersByTime(1_000);
			await first;
			expect(kind).toBe('unavailable');
			const spent = hops;
			expect(spent).toBe(3);
			expect((await ask(ROBOTS_FAILURE_TTL_MS - 1)).kind).toBe('unavailable');
			expect(hops).toBe(spent);
			void ask(ROBOTS_FAILURE_TTL_MS + 1).catch(() => {});
			await Promise.resolve();
			expect(hops).toBe(spent + 1);
		});
	});
});

describe('SEC7-115: the local ASR door judges what a name resolves to, and dials that address', () => {
	const originalFetch = globalThis.fetch;
	const KEY = 'DEDALO_TRANSCRIBER_ALLOW_PRIVATE_HOSTS';
	const originalKey = process.env[KEY];
	let dialled: { url: string; host: string | null; tls: unknown }[] = [];

	beforeEach(() => {
		dialled = [];
		globalThis.fetch = (async (url: string | URL | Request, init?: BunFetchRequestInit) => {
			dialled.push({
				url: String(url),
				host: new Headers(init?.headers).get('host'),
				tls: init?.tls,
			});
			return new Response(JSON.stringify({ id: 'job-1' }));
		}) as unknown as typeof fetch;
	});
	afterEach(() => {
		globalThis.fetch = originalFetch;
		if (originalKey === undefined) delete process.env[KEY];
		else process.env[KEY] = originalKey;
	});

	const submit = (exemption: boolean, answers: string[][]) => {
		process.env[KEY] = exemption ? 'true' : '';
		return localAsrProvider({
			uri: 'https://asr.example.org:9000/',
			key: '',
			engine: 'local_whisper',
			quality: 'x',
			audioUrl: '',
			audioPath: '/zz.wav',
			langTld2: 'es',
			userId: 1,
			entityName: 'test',
			readFile: async () => new Blob(['x']),
			lookup: async () => (answers.shift() ?? []).map((address) => ({ address })),
		});
	};

	test('the socket goes to the vetted address; a second, different DNS answer changes nothing', async () => {
		expect((await submit(false, [['93.184.216.34'], ['169.254.169.254']])).ok).toBe(true);
		expect(dialled).toHaveLength(1);
		expect(new URL(dialled[0]?.url as string).hostname).toBe('93.184.216.34');
		expect(dialled[0]?.host).toContain('asr.example.org');
		expect(dialled[0]?.tls).toMatchObject({ serverName: 'asr.example.org' });
	});

	test('any forbidden answer refuses: metadata always, private without the exemption', async () => {
		expect((await submit(true, [['93.184.216.34', '169.254.169.254']])).ok).toBe(false);
		expect((await submit(false, [['93.184.216.34', '192.168.1.20']])).ok).toBe(false);
		expect((await submit(true, [[]])).ok).toBe(false);
		expect(dialled).toEqual([]);
		expect((await submit(true, [['192.168.1.20']])).ok).toBe(true);
		expect(new URL(dialled[0]?.url as string).hostname).toBe('192.168.1.20');
	});
});

describe('SEC7-118: a download that stalls, or cannot be written, ends and lets go of the source', () => {
	const originalFetch = globalThis.fetch;
	const dir = mkdtempSync(join(tmpdir(), 'dedalo_sec7_118_'));
	afterEach(() => {
		globalThis.fetch = originalFetch;
		jest.useRealTimers();
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	/** A source that sends one chunk, then nothing (or, unstalled, another chunk per pull). */
	function serve(stall: boolean): { cancelled: () => boolean; pulls: () => number } {
		let cancelled = false;
		let pulls = 0;
		globalThis.fetch = (async () =>
			new Response(
				new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							pulls++;
							if (stall && pulls > 1) return new Promise<void>(() => {});
							controller.enqueue(new Uint8Array(1024));
							return Bun.sleep(1);
						},
						cancel() {
							cancelled = true;
						},
					},
					{ highWaterMark: 0 },
				),
			)) as unknown as typeof fetch;
		return { cancelled: () => cancelled, pulls: () => pulls };
	}

	const DOORS = {
		'the release archive': (target: string) =>
			downloadReleaseArchive({
				url: 'https://code.example.org/v.tgz',
				configuredOrigin: 'https://code.example.org',
				targetPath: join(target, 'test.copy.gz'),
			}).then(
				() => true,
				() => false,
			),
		'an ontology file': (target: string) =>
			downloadRemoteOntologyFile({
				url: 'https://master.example.org/test.copy.gz',
				configuredOrigin: 'https://master.example.org',
				expectedBasename: 'test.copy.gz',
				targetDir: target,
			}).then((answer) => answer.ok),
	};

	for (const [name, download] of Object.entries(DOORS)) {
		test(`${name}: a stalled source is given up after 60 s and cancelled, no file left`, async () => {
			const source = serve(true);
			jest.useFakeTimers();
			let ok: boolean | undefined;
			const running = download(dir).then((answer) => {
				ok = answer;
			});
			while (source.pulls() < 2) {
				jest.advanceTimersByTime(1);
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			jest.advanceTimersByTime(59_000);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(ok).toBeUndefined();
			jest.advanceTimersByTime(2_000);
			await running;
			expect(ok).toBe(false);
			expect(source.cancelled()).toBe(true);
			expect(existsSync(join(dir, 'test.copy.gz'))).toBe(false);
		});

		test(`${name}: a target that cannot be written fails the download and cancels the source`, async () => {
			const source = serve(false);
			const readOnly = join(dir, 'test.copy.gz');
			writeFileSync(readOnly, 'x', { mode: 0o444 });
			expect(await download(dir)).toBe(false);
			expect(source.cancelled()).toBe(true);
			// far from the size ceiling: it stopped on the write failure
			expect(source.pulls()).toBeLessThan(1_000);
			rmSync(readOnly, { force: true });
		});
	}
});

describe('SEC7-121..129: source contract checks', () => {
	test('SEC7-121..125 & SEC7-128/129: MCP AuthZ, RAG model filter & fail-closed ask, identify scope', () => {
		expect(read('src/ai/mcp/tools/fields_write.ts')).toContain(
			'isTargetAllowed(targets, locator.section_tipo)',
		);
		expect(read('src/ai/rag/vector_store.ts')).toContain('AND model = $');
		expect(read('src/ai/rag/ask.ts')).toContain("passage.component_tipo.startsWith('rag:')");
		expect(read('src/core/identify/match.ts')).toContain(
			'const allReadable = await filterAccessible(principal, pool)',
		);
		expect(read('src/config/catalog/ai.ts')).toContain("choices: ['address', 'external']");
	});

	test.if(DB_READY)(
		'SEC7-125: MCP discovery, read, media, and change_plan refuse unauthorized sections',
		async () => {
			const noGrant = { userId: 999_999_942, isGlobalAdmin: false, isDeveloper: false };
			expect(await getPermissions(noGrant, 'test3', 'test3')).toBe(0);

			const descErr = await describeSection(noGrant, { section: 'test3' }).catch(
				(error: unknown) => error,
			);
			expect(descErr).toBeInstanceOf(DedaloError);
			expect((descErr as DedaloError).code).toBe('resource.not_found');

			const readErr = await readSectionRecord(noGrant, {
				section_tipo: 'test3',
				section_id: 1,
			}).catch((error: unknown) => error);
			expect(readErr).toBeInstanceOf(DedaloError);
			expect((readErr as DedaloError).code).toBe('perm.denied');

			const mediaErr = await uploadMedia(noGrant, {
				section_tipo: 'test3',
				section_id: 1,
				field: 'test52',
				source: { kind: 'base64', data: 'eA==', filename: 'x.jpg' },
			}).catch((error: unknown) => error);
			expect(mediaErr).toBeInstanceOf(DedaloError);
			expect((mediaErr as DedaloError).code).toBe('perm.denied');

			const planErr = await validateChangePlan(
				noGrant,
				{
					plan_version: 1,
					summary: 'probe unauthorized field resolution',
					ops: [
						{
							op_id: 'op1',
							tool: 'dedalo_set_field',
							args: { section_tipo: 'test3', section_id: 1, field: 'Title', value: 'x' },
							summary: 'probe',
						},
					],
				},
				{ allowWrite: true },
			).catch((error: unknown) => error);
			expect(planErr).toBeInstanceOf(DedaloError);
			expect((planErr as DedaloError).code).toBe('perm.denied');
			expect((planErr as DedaloError).extend).toMatchObject({ op_id: 'op1' });
		},
	);
});
