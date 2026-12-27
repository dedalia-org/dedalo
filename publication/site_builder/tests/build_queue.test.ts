/**
 * AT MOST TWO BUILDS OF A MUSEUM AT ONCE (RDA-860): a further one waits, in order, and says so; the
 * wait is bounded and refused by name past its bound; and no way out of it — a failure, a
 * cancellation, a shutdown, a restart — keeps a slot or leaves a build "waiting" for ever.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readAudit } from '../src/audit';
import { daemonShutdownSteps, shutdownSequence } from '../src/boot';
import { BuildQueue, MAX_WAITING_BUILDS } from '../src/build/build_queue';
import {
	type BuildAnswer,
	cancelBuild,
	getBuild,
	latestBuild,
	startBuild,
} from '../src/build/builder';
import { config } from '../src/config';
import { MAX_RUNNING_BUILDS } from '../src/drivers/agent_slice';
import { policyFromConfig } from '../src/drivers/confinement';
import {
	ConfinementRefusedError,
	ConflictError,
	LimitExceededError,
	NotFoundError,
} from '../src/errors';
import { handleCancelBuild, handleGetBuild } from '../src/routes/builds';
import { readManifest, writeManifest } from '../src/sites/manifest';
import { createSite, deleteSite } from '../src/sites/workspace';
import { holdsReservation } from '../src/workspace_activity';
import { provisionSite, resetInstance, workspacePath } from './fixtures/instance';
import { PRELOAD_ENV_FILE_VAR } from './preload';

const ACTOR = { user_id: 3, username: 'builder-tester' };

async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
	const start = Date.now();
	while (!(await holds())) {
		if (Date.now() - start > 10_000) throw new Error(`never: ${what}`);
		await Bun.sleep(10);
	}
}

const refusal = async (attempt: Promise<unknown>): Promise<unknown> =>
	attempt.then(
		() => null,
		(error) => error,
	);

describe('the queue', () => {
	const settled = async (turn: Promise<string>): Promise<string> =>
		Promise.race([turn, Bun.sleep(1).then(() => 'waiting')]);

	test('two run, the rest wait in the order they came, and each release starts exactly one', async () => {
		const queue = new BuildQueue();
		const tickets = ['a', 'b', 'c', 'd', 'e'].map((id) => queue.admit(id));
		const turns = () => Promise.all(tickets.map((ticket) => settled(ticket.turn)));
		expect(await turns()).toEqual(['go', 'go', 'waiting', 'waiting', 'waiting']);
		expect(['a', 'b', 'c', 'd', 'e'].map((id) => queue.position(id))).toEqual([
			null,
			null,
			1,
			2,
			3,
		]);
		tickets[1]!.release();
		expect(await turns()).toEqual(['go', 'go', 'go', 'waiting', 'waiting']);
		// A second release of the same build frees nothing: the slot is the next build's by now.
		tickets[1]!.release();
		expect(await turns()).toEqual(['go', 'go', 'go', 'waiting', 'waiting']);
		expect(['d', 'e'].map((id) => queue.position(id))).toEqual([1, 2]);
	});

	test('past its bound it refuses, typed, and the refused build holds no place', () => {
		const queue = new BuildQueue();
		const ids = Array.from({ length: MAX_RUNNING_BUILDS + MAX_WAITING_BUILDS }, (_, i) => `b${i}`);
		const tickets = ids.map((id) => queue.admit(id));
		let refused: unknown = null;
		try {
			queue.admit('over');
		} catch (error) {
			refused = error;
		}
		expect(refused).toBeInstanceOf(LimitExceededError);
		expect((refused as LimitExceededError).reason).toBe('max_waiting_builds');
		tickets[0]!.release();
		queue.admit('next');
		expect(queue.position('next')).toBe(MAX_WAITING_BUILDS);
	});

	test('a cancelled build leaves its place to the next; a running or unknown one cannot be cancelled', async () => {
		const queue = new BuildQueue();
		const [a, , c, d] = ['a', 'b', 'c', 'd'].map((id) => queue.admit(id));
		expect([
			queue.cancel('c'),
			queue.cancel('c'),
			queue.cancel('a'),
			queue.cancel('nobody'),
		]).toEqual([true, false, false, false]);
		expect(await settled(c!.turn)).toBe('cancelled');
		expect(queue.position('d')).toBe(1);
		c!.release(); // its owner always releases: no slot was its to free
		expect(await settled(d!.turn)).toBe('waiting');
		a!.release();
		expect(await settled(d!.turn)).toBe('go');
	});

	test('a build released before its turn came (its record could not be written) is never started', async () => {
		const queue = new BuildQueue();
		const [a, , c, d] = ['a', 'b', 'c', 'd'].map((id) => queue.admit(id));
		c!.release();
		a!.release();
		expect([await settled(c!.turn), await settled(d!.turn)]).toEqual(['waiting', 'go']);
	});

	test('stopped, it ends every wait, starts nothing more and admits nothing more', async () => {
		const queue = new BuildQueue();
		const [a, , c] = ['a', 'b', 'c'].map((id) => queue.admit(id));
		queue.stop();
		a!.release();
		expect(await settled(c!.turn)).toBe('stopped');
		expect(() => queue.admit('late')).toThrow(ConfinementRefusedError);
	});
});

describe('builds of one museum', () => {
	beforeEach(resetInstance);
	afterEach(resetInstance);

	/** A site whose build ends when `release(slug)` writes the file it waits for. */
	async function heldSite(slug: string): Promise<void> {
		const { domain } = await provisionSite(slug);
		await createSite({ slug, name: slug, domain, actor: ACTOR });
		await writeFile(
			workspacePath(slug, 'build.sh'),
			// It also ends when its workspace is gone: no test leaves a process behind.
			'touch started; while [ -e started ] && [ ! -e go ]; do sleep 0.02; done\n',
			'utf8',
		);
		const manifest = await readManifest(slug);
		manifest.build = { install: 'true', build: 'sh build.sh', output: 'src' };
		await writeManifest(manifest);
	}
	const release = (slug: string) => writeFile(workspacePath(slug, 'go'), '');
	const started = (slug: string) => existsSync(workspacePath(slug, 'started'));
	const free = (slug: string) => until(`${slug} is free`, () => !holdsReservation(slug));
	const brief = (record: BuildAnswer | null) => ({
		outcome: record?.outcome,
		place: record?.queue_position,
	});

	/** Two builds running, and `waiting` more behind them, in that order. */
	async function crowd(slugs: readonly string[]): Promise<Record<string, string>> {
		for (const slug of slugs) await heldSite(slug);
		const ids: Record<string, string> = {};
		for (const slug of slugs) ids[slug] = (await startBuild(slug)).build_id;
		await until('two builds run', () => started(slugs[0]!) && started(slugs[1]!));
		return ids;
	}

	test('the third waits, its status says so and where, and it runs when one ends', async () => {
		const ids = await crowd(['one', 'two', 'three', 'four']);
		const status = async (slug: string) => brief(await getBuild(slug, ids[slug]!));
		expect(await status('two')).toEqual({ outcome: 'running', place: null });
		expect(await status('three')).toEqual({ outcome: 'queued', place: 1 });
		expect(await status('four')).toEqual({ outcome: 'queued', place: 2 });
		expect(brief(await latestBuild('three'))).toEqual({ outcome: 'queued', place: 1 });
		const answer = await handleGetBuild(new Request('http://daemon.invalid/'), {
			slug: 'three',
			id: ids.three!,
		});
		expect(await answer.json()).toMatchObject({ outcome: 'queued', queue_position: 1, log: '' });
		// It holds its site while it waits, as a running one does; and it has started nothing.
		expect({ held: holdsReservation('three'), started: started('three') }).toEqual({
			held: true,
			started: false,
		});

		await release('two');
		await until('the third started', () => started('three'));
		expect(await status('three')).toEqual({ outcome: 'running', place: null });
		expect({ four: await status('four'), started: started('four') }).toEqual({
			four: { outcome: 'queued', place: 1 },
			started: false,
		});
		for (const slug of ['one', 'three', 'four']) await release(slug);
		for (const slug of ['one', 'three', 'four']) {
			await free(slug);
			expect(await status(slug)).toEqual({ outcome: 'success', place: null });
		}
	}, 30_000);

	test('a build that fails gives its slot back', async () => {
		const ids = await crowd(['one', 'two', 'three']);
		await writeFile(workspacePath('three', 'go'), '');
		// The first build's output is gone when it ends: it fails after it ran.
		const manifest = await readManifest('one');
		await writeManifest({ ...manifest, build: { ...manifest.build, output: 'src' } });
		await rm(workspacePath('one', 'src'), { recursive: true });
		await release('one');
		await free('one');
		await free('three');
		expect((await getBuild('one', ids.one!))?.outcome).toBe('failed');
		expect((await getBuild('three', ids.three!))?.outcome).toBe('success');
		await release('two');
		await free('two');
	}, 30_000);

	test('cancelled while it waits: it never runs, the site is free at once, and the next moves up', async () => {
		const ids = await crowd(['one', 'two', 'three', 'four']);
		const ask = (slug: string, id: string, body: unknown = { actor: ACTOR }) =>
			handleCancelBuild(
				new Request('http://daemon.invalid/', { method: 'POST', body: JSON.stringify(body) }),
				{ slug, id },
			);
		// Somebody must have asked, and the pair (site, build) must be a real one.
		expect(await refusal(ask('three', ids.three!, {}))).not.toBeNull();
		expect(await refusal(ask('four', ids.three!))).toBeInstanceOf(NotFoundError);
		expect(brief(await getBuild('three', ids.three!))).toEqual({ outcome: 'queued', place: 1 });

		expect(await (await ask('three', ids.three!)).json()).toMatchObject({
			outcome: 'cancelled',
			release: null,
		});
		expect(holdsReservation('three')).toBe(false);
		expect(brief(await getBuild('four', ids.four!))).toEqual({ outcome: 'queued', place: 1 });
		await deleteSite('three', false);

		for (const [slug, id] of [
			['one', ids.one!],
			['four', 'no-such-build'],
		] as const) {
			const refused = await refusal(cancelBuild(slug, id));
			if (slug === 'four') expect(refused).toBeInstanceOf(NotFoundError);
			else expect(refused).toMatchObject({ reason: 'build_not_waiting', status: 409 });
		}
		for (const slug of ['one', 'two', 'four']) await release(slug);
		for (const slug of ['one', 'two', 'four']) await free(slug);
		expect((await getBuild('four', ids.four!))?.outcome).toBe('success');
		// Its record is final: a second cancel is refused, and says why.
		expect(await refusal(cancelBuild('four', ids.four!))).toBeInstanceOf(ConflictError);
	}, 30_000);

	test('a full queue refuses the build before anything is held or recorded', async () => {
		await heldSite('late');
		const queue = new BuildQueue();
		for (let i = 0; i < MAX_RUNNING_BUILDS + MAX_WAITING_BUILDS; i++) queue.admit(`other${i}`);
		expect(await refusal(startBuild('late', policyFromConfig(), queue))).toMatchObject({
			reason: 'max_waiting_builds',
			status: 429,
		});
		expect({ held: holdsReservation('late'), record: await latestBuild('late') }).toEqual({
			held: false,
			record: null,
		});
	});

	/** What the record says on disk now, not what this process would answer for it. */
	const onDisk = async (slug: string, id: string) =>
		JSON.parse(await readFile(recordPath(slug, `${id}.json`), 'utf8'));
	const recordPath = (slug: string, name: string) =>
		workspacePath(slug, '.builder', 'builds', name);
	const NOT_STARTED = {
		outcome: 'failed',
		error: 'the site builder stopped before this build started',
	};
	const shutdownWith = (queue: BuildQueue, order: string[] = []) =>
		shutdownSequence(
			daemonShutdownSteps({
				policy: policyFromConfig,
				buildQueue: queue,
				drain: async () => {
					// The queue is closed before anything is waited for.
					expect(() => queue.admit('late')).toThrow(ConfinementRefusedError);
					order.push('drain');
				},
				interrupt: async () => {},
				cleanup: () => void order.push('cleanup'),
			}),
		);

	test('the daemon stops: when the sequence returns, a waiting build is on disk as not started', async () => {
		await heldSite('waiter');
		const queue = new BuildQueue();
		for (let i = 0; i < MAX_RUNNING_BUILDS; i++) queue.admit(`other${i}`);
		const { build_id } = await startBuild('waiter', policyFromConfig(), queue);
		await shutdownWith(queue);
		expect(await onDisk('waiter', build_id)).toMatchObject(NOT_STARTED);
		expect({ held: holdsReservation('waiter'), started: started('waiter') }).toEqual({
			held: false,
			started: false,
		});
	}, 30_000);

	test('the daemon stops: a record that is never written does not hold the exit', async () => {
		await heldSite('stuck');
		const { build_id } = await startBuild('stuck');
		// A queue that names a build which does not end: the wait for it has a bound.
		class Stuck extends BuildQueue {
			override stop(): string[] {
				super.stop();
				return [build_id];
			}
		}
		const order: string[] = [];
		await shutdownWith(new Stuck(), order);
		expect({ order, held: holdsReservation('stuck') }).toEqual({
			order: ['drain', 'cleanup'],
			held: true,
		});
		await release('stuck');
		await free('stuck');
	}, 30_000);

	test('a build whose files cannot be written leaves no slot, no reservation and no "running" behind', async () => {
		/** A queue with one slot free, that plants `plant` once it knows the build's id. */
		class Planting extends BuildQueue {
			constructor(private readonly plant: (id: string) => void) {
				super();
				for (let i = 1; i < MAX_RUNNING_BUILDS; i++) super.admit(`other${i}`);
			}
			override admit(id: string) {
				this.plant(id);
				return super.admit(id);
			}
		}
		for (const [slug, name] of [
			['norecord', (id: string) => `${id}.json`],
			['nolog', (id: string) => `${id}.log`],
		] as const) {
			await heldSite(slug);
			let taken = '';
			const queue = new Planting((id) => {
				taken = id;
				mkdirSync(recordPath(slug, name(id)), { recursive: true });
			});
			expect(await refusal(startBuild(slug, policyFromConfig(), queue))).toBeInstanceOf(Error);
			const record = slug === 'nolog' ? await getBuild(slug, taken) : null;
			expect({ slug, held: holdsReservation(slug), waits: false }).toEqual({
				slug,
				held: false,
				waits: BuildQueue.prototype.admit.call(queue, 'next').waits,
			});
			if (slug === 'nolog') expect(record).toMatchObject({ outcome: 'failed' });
		}
	}, 30_000);

	/** The daemon as systemd runs it: its own process, its own queue, its own routes. */
	test('the running daemon: a waiting build is cancelled over HTTP, and SIGTERM records the other', async () => {
		const slugs = ['one', 'two', 'three', 'four'];
		for (const slug of slugs) await heldSite(slug);
		const suiteEnv = process.env[PRELOAD_ENV_FILE_VAR]!;
		const envFile = join(dirname(suiteEnv), '.env.daemon');
		const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
		const port = probe.port;
		await probe.stop(true);
		await writeFile(
			envFile,
			`${await readFile(suiteEnv, 'utf8')}\nLISTEN_KIND=tcp\nHOST=127.0.0.1\nPORT=${port}\n`,
		);
		const daemon = Bun.spawn(
			[process.execPath, 'run', join(import.meta.dir, '..', 'src', 'index.ts')],
			{
				env: { ...process.env, [PRELOAD_ENV_FILE_VAR]: envFile },
				stdout: 'ignore',
				stderr: 'ignore',
			},
		);
		const ask = async (path: string, method = 'GET') => {
			const response = await fetch(`http://127.0.0.1:${port}${config.BASE_PATH}${path}`, {
				method,
				headers: { authorization: `Bearer ${config.SERVICE_TOKEN}` },
				...(method === 'POST' ? { body: JSON.stringify({ actor: ACTOR }) } : {}),
			});
			return { status: response.status, body: (await response.json()) as Record<string, unknown> };
		};
		try {
			await until('the daemon answers', () =>
				ask('/health').then(
					() => true,
					() => false,
				),
			);
			const ids: Record<string, string> = {};
			for (const slug of slugs)
				ids[slug] = String((await ask(`/v1/sites/${slug}/build`, 'POST')).body.build_id);
			expect((await ask(`/v1/sites/four/builds/${ids.four}`)).body).toMatchObject({
				outcome: 'queued',
				queue_position: 2,
			});
			expect(await ask(`/v1/sites/three/builds/${ids.three}/cancel`, 'POST')).toMatchObject({
				status: 200,
				body: { outcome: 'cancelled' },
			});
			expect(
				(await readAudit({ site: 'three' })).filter((line) => line.action === 'cancel_build'),
			).toMatchObject([{ actor: ACTOR, detail: { build_id: ids.three } }]);

			daemon.kill('SIGTERM');
			expect(await daemon.exited).toBe(0);
			expect(await onDisk('four', ids.four!)).toMatchObject(NOT_STARTED);
			expect(started('four')).toBe(false);
		} finally {
			for (const slug of slugs) await release(slug); // the two that ran end with their file
			daemon.kill('SIGKILL');
			await daemon.exited;
			await rm(envFile, { force: true });
		}
	}, 40_000);

	test('the daemon is killed: what a new one reads of a waiting build is an end, not a wait', async () => {
		await heldSite('killed');
		const queue = new BuildQueue();
		for (let i = 0; i < MAX_RUNNING_BUILDS; i++) queue.admit(`other${i}`);
		const { build_id } = await startBuild('killed', policyFromConfig(), queue);
		const path = workspacePath('killed', '.builder', 'builds', `${build_id}.json`);
		const onDisk = await readFile(path, 'utf8');
		queue.cancel(build_id);
		await free('killed');
		// The bytes the dead daemon left, read by a process that has no such build.
		await writeFile(path, onDisk, 'utf8');
		expect(brief(await getBuild('killed', build_id))).toEqual({ outcome: 'failed', place: null });
		// …and the new daemon's slots are all free.
		await release('killed');
		const next = await startBuild('killed');
		await free('killed');
		expect((await getBuild('killed', next.build_id))?.outcome).toBe('success');
	}, 30_000);
});
