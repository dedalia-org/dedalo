/**
 * The IMAGE-UPDATE REQUEST and its cancel (installer unification D3/D4,
 * 2026-10-09; core/update/image_update_request.ts; doors
 * `update_code.request_image_update` / `update_code.cancel_image_update_request`).
 *
 * Every refusal id, in the gate order, against a scratch channel dir; success
 * writes exactly ONE request; the walk verdict is the identity walk's
 * (version_walk.ts identityWalkRefusal — the data walk's on a release or -dev
 * target, a prerelease named by its identity); a claimed request cannot be
 * cancelled. The widget's own door is asked once, on this real checkout, for
 * the refusal → `details.refusal` mapping (the serialized body).
 *
 * Recovered 2026-10-30 from update_code_widget_native.test.ts (update audit
 * 2026-10-29, Phase 2 #4/#14), where the block had been dropped.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NOW = new Date('2026-10-09T12:00:00.000Z');
/** Every scratch channel dir this file made — swept after. */
const dirs: string[] = [];

afterAll(async () => {
	const { setServerState } = await import('../../src/core/resolve/server_state.ts');
	setServerState({ maintenance_mode: false });
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function modules() {
	const request = await import('../../src/core/update/image_update_request.ts');
	const channel = await import('../../src/core/update/image_update_channel.ts');
	const walk = await import('../../src/core/update/version_walk.ts');
	const { setServerState } = await import('../../src/core/resolve/server_state.ts');
	const { SUPERUSER_ID } = await import('../../src/core/security/permissions.ts');
	const { DEDALO_ENGINE_VERSION } = await import('../../src/core/update/build_stamp.ts');
	const { readEnv } = await import('../../src/config/env.ts');
	// the scratch state file the preload points at — never the live server's
	expect(readEnv('DEDALO_TS_STATE_PATH')).toBeDefined();
	setServerState({ maintenance_mode: true });
	return {
		...request,
		...channel,
		...walk,
		setServerState,
		superuser: { userId: SUPERUSER_ID } as never,
		DEDALO_ENGINE_VERSION,
	};
}

/** A scratch channel dir with a host updater that checked in `secondsAgo`, pinned at `pinned`. */
function channelDir(secondsAgo: number | null = 10, pinned = '7.0.0'): string {
	const dir = mkdtempSync(join(tmpdir(), 'dedalo_image_request_'));
	dirs.push(dir);
	if (secondsAgo !== null) {
		writeFileSync(
			join(dir, 'host_updater.json'),
			JSON.stringify({
				schema: 1,
				interval_seconds: 60,
				mode: 'pull',
				image: 'ghcr.io/test/dedalo',
				pinned,
				verify: 'none',
				running_digest: null,
				seen_at: new Date(NOW.getTime() - secondsAgo * 1000).toISOString(),
			}),
		);
	}
	return dir;
}

const CURRENT = [7, 0, 0] as const;
const { DEDALO_DATA_VERSION: DEDALO_DATA_VERSION_OF_CODE } = await import(
	'../../src/core/update/version.ts'
);
/** The engine the walk starts from — pinned: the checkout's own identity moves with the commit. */
const RUNNING = '7.0.0';
const seams = (
	dir: string,
	channel: 'image' | 'tree_swap' = 'image',
): import('../../src/core/update/image_update_request.ts').ImageRequestSeams => ({
	dir,
	channel,
	now: NOW,
	running: RUNNING,
	// the data version is CURRENT unless a test says otherwise (RCX-150's own gate below)
	installedDataVersion: async () => [...DEDALO_DATA_VERSION_OF_CODE],
	// the run door (RCY-076): an EMPTY scratch journals root and a free lock, unless a
	// test says otherwise (the run-door describe below; it also takes the REAL lock)
	runsRoot: emptyRunsRoot(),
	acquireRunLock: async () => ({ release: async () => {} }),
});

/** A fresh, empty update-run journals root. */
function emptyRunsRoot(): string {
	const root = mkdtempSync(join(tmpdir(), 'dedalo_image_runs_'));
	dirs.push(root);
	return root;
}
/** The request-state files of a channel dir (the heartbeat is not one). */
const requestFiles = (dir: string) =>
	readdirSync(dir).filter((name) => name === 'request.json' || name === 'inflight.json');

describe('the image-update request (D3/D4): gates, one write, and the walk rule', () => {
	test('the preconditions throw their own typed errors first (superuser, then maintenance mode)', async () => {
		const m = await modules();
		const dir = channelDir();
		try {
			await m.requestImageUpdate({ version: '7.0.1' }, { userId: 42 } as never, seams(dir));
			throw new Error('expected a refusal');
		} catch (error) {
			expect((error as { code?: string }).code).toBe('perm.superuser_required');
		}
		m.setServerState({ maintenance_mode: false });
		try {
			await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, seams(dir));
			throw new Error('expected a refusal');
		} catch (error) {
			expect((error as { code?: string }).code).toBe('maintenance.mode_required');
		}
		m.setServerState({ maintenance_mode: true });
		// floor: the dir holds the heartbeat, so the listing below read a real dir
		expect(readdirSync(dir)).toEqual(['host_updater.json']);
		expect(requestFiles(dir)).toEqual([]);
	});

	test('every refusal id, in gate order, and none of them writes', async () => {
		const m = await modules();
		const ask = (options: Record<string, unknown>, dir: string, channel?: 'image' | 'tree_swap') =>
			m.requestImageUpdate(options, m.superuser, seams(dir, channel));
		const fresh = channelDir();
		expect(await ask({ version: '7.0.1' }, fresh, 'tree_swap')).toEqual({
			ok: false,
			reason: 'not_image_channel',
		});
		expect(await ask({ version: '7.0.1' }, channelDir(null))).toEqual({
			ok: false,
			reason: 'host_updater_not_alive',
		});
		expect(await ask({ version: '7.0.1' }, channelDir(181))).toEqual({
			ok: false,
			reason: 'host_updater_not_alive',
		});
		for (const options of [
			{},
			{ version: '7.0' },
			{ version: '7.0.1-dev' },
			{ version: '7.0.1', channel: 'nightly' },
			{ version: 701 },
		]) {
			expect(await ask(options, fresh)).toEqual({ ok: false, reason: 'malformed_version' });
		}
		expect(readdirSync(fresh)).toEqual(['host_updater.json']);
		expect(requestFiles(fresh)).toEqual([]);
	});

	test('the walk verdict is the identity walk’s, by id (the data walk’s for a release or -dev target)', async () => {
		const m = await modules();
		const cases: [Record<string, unknown>, string | null][] = [
			[{ version: '7.0.1' }, null],
			[{ version: '7.1.0' }, null],
			[{ version: '8.0.0' }, null],
			[{ version: '7.0.0' }, 'not_newer_release'],
			[{ version: '6.9.9' }, 'downgrade_or_same_version'],
			[{ version: '7.0.2' }, 'version_skip'],
			[{ version: '7.2.0' }, 'version_skip'],
			[{ version: '9.0.0' }, 'version_skip'],
		];
		for (const [options, walk] of cases) {
			const target = m.requestedTag(options);
			expect(target).not.toBeNull();
			// the expectation table agrees with THE rule (positive control on the table)
			const sentence = m.assertLinearUpgrade(CURRENT, target?.triple ?? [], target?.channel);
			expect(sentence === null).toBe(walk === null);
			expect(m.walkRefusalOf(RUNNING, target?.identity ?? '', target?.channel)).toBe(walk as never);
			// an installation already on developer images, so the walk is what decides
			const result = await m.requestImageUpdate(
				options,
				m.superuser,
				seams(channelDir(10, '7.0.0-dev')),
			);
			if (walk === null) expect(result.ok).toBe(true);
			else expect(result as unknown).toEqual({ ok: false, reason: 'version_refused', walk });
		}
	});

	test('a PRERELEASE item is requested by its identity: the tag IS the release, the walk starts from the running identity', async () => {
		const m = await modules();
		// malformed: no release, a release of another triple, a release that is no prerelease
		for (const options of [
			{ version: '7.0.1', channel: 'prerelease' },
			{ version: '7.0.1', channel: 'prerelease', release: '7.0.2-beta.1' },
			{ version: '7.0.1', channel: 'prerelease', release: '7.0.1' },
			{ version: '7.0.1', channel: 'prerelease', release: '7.0.1-pre.1' },
		]) {
			const dir = channelDir();
			expect(await m.requestImageUpdate(options, m.superuser, seams(dir))).toEqual({
				ok: false,
				reason: 'malformed_version',
			});
			expect(readdirSync(dir)).toEqual(['host_updater.json']);
			expect(requestFiles(dir)).toEqual([]);
		}
		// the next rung's prerelease from a release: recorded, tagged by the identity
		const dir = channelDir();
		const result = await m.requestImageUpdate(
			{ version: '7.0.1', channel: 'prerelease', release: '7.0.1-beta.2' },
			m.superuser,
			seams(dir),
		);
		expect(result.ok).toBe(true);
		const written = JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8'));
		expect({ tag: written.tag, version: written.version, channel: written.channel }).toEqual({
			tag: '7.0.1-beta.2',
			version: '7.0.1',
			channel: 'prerelease',
		});
		// within a triple the IDENTITY orders: forward from beta.6, back from rc.1
		const within = { version: '7.0.0', channel: 'prerelease', release: '7.0.0-beta.7' };
		expect(
			(
				await m.requestImageUpdate(within, m.superuser, {
					...seams(channelDir()),
					running: '7.0.0-beta.6',
				})
			).ok,
		).toBe(true);
		expect(
			await m.requestImageUpdate(within, m.superuser, {
				...seams(channelDir()),
				running: '7.0.0-rc.1',
			}),
		).toEqual({ ok: false, reason: 'version_refused', walk: 'not_newer_release' });
	});

	test('a -dev image is never requested, on any installation: nightly_image with the nightly sentence, nothing written', async () => {
		// Docker has no nightly images (VERSIONING_SPEC S3). The refusal is the same whatever
		// the installation runs, release or developer, and it writes no request.
		const m = await modules();
		const release = channelDir(10, '7.0.0');
		const onDev = channelDir(10, '7.0.0-dev');
		let asked = 0;
		for (const dir of [release, onDev])
			for (const options of [
				{ version: '7.0.0', channel: 'dev' },
				{ version: '7.0.1', channel: 'dev' },
			]) {
				const result = await m.requestImageUpdate(options, m.superuser, seams(dir));
				expect(result).toMatchObject({ ok: false, reason: 'nightly_image' });
				expect(result.ok === false && result.message).toContain('Docker has no nightly images');
				asked++;
			}
		expect(asked).toBe(4);
		expect(readdirSync(release)).toEqual(['host_updater.json']);
		expect(requestFiles(release)).toEqual([]);
		expect(readdirSync(onDev)).toEqual(['host_updater.json']);
		expect(requestFiles(onDev)).toEqual([]);
		// the release channel is unaffected on a release installation
		expect((await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, seams(release))).ok).toBe(
			true,
		);
	});

	test('success writes exactly ONE request; a second ask is refused as pending', async () => {
		const m = await modules();
		const dir = channelDir();
		const result = await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, seams(dir));
		if (!result.ok) throw new Error(`refused: ${result.reason}`);
		// the floor of every empty requestFiles verdict in this file: the census sees a write
		expect(requestFiles(dir)).toHaveLength(1);
		expect(requestFiles(dir)).toEqual(['request.json']);
		expect(result.request).toMatchObject({
			tag: '7.0.1',
			version: '7.0.1',
			channel: 'master',
			from_version: m.DEDALO_ENGINE_VERSION,
			requested_at: NOW.toISOString(),
			requested_by: -1,
			state: 'requested',
			claimed_at: null,
		});
		expect(m.isUuid4(result.request.id)).toBe(true);
		expect(await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, seams(dir))).toEqual({
			ok: false,
			reason: 'request_pending',
		});
		expect(requestFiles(dir)).toEqual(['request.json']);
		// a developer target is no image (Docker has no nightlies): refused, nothing written
		const devDir = channelDir(10, '7.0.0-dev');
		const dev = await m.requestImageUpdate({ version: '7.0.0', channel: 'dev' }, m.superuser, {
			...seams(devDir),
			running: '7.0.0-dev',
		});
		expect(dev).toMatchObject({ ok: false, reason: 'nightly_image' });
		expect(readdirSync(devDir)).toEqual(['host_updater.json']);
		// an inflight request blocks a new one too
		const busy = channelDir();
		expect((await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, seams(busy))).ok).toBe(
			true,
		);
		expect((await m.claimRequest(NOW, busy)).kind).toBe('claimed');
		expect(requestFiles(busy)).toEqual(['inflight.json']);
		expect(await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, seams(busy))).toEqual({
			ok: false,
			reason: 'request_pending',
		});
	});

	test('cancel: removes an unclaimed request; refused once claimed, or when there is none', async () => {
		const m = await modules();
		const dir = channelDir();
		expect(m.cancelImageUpdateRequest(m.superuser, { dir })).toEqual({
			ok: false,
			reason: 'no_request',
		});
		expect((await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, seams(dir))).ok).toBe(
			true,
		);
		expect(requestFiles(dir)).toEqual(['request.json']);
		expect(m.cancelImageUpdateRequest(m.superuser, { dir })).toEqual({ ok: true });
		expect(readdirSync(dir)).toEqual(['host_updater.json']);
		expect(requestFiles(dir)).toEqual([]);
		expect((await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, seams(dir))).ok).toBe(
			true,
		);
		expect((await m.claimRequest(NOW, dir)).kind).toBe('claimed');
		expect(m.cancelImageUpdateRequest(m.superuser, { dir })).toEqual({
			ok: false,
			reason: 'request_claimed',
		});
		expect(requestFiles(dir)).toEqual(['inflight.json']);
		try {
			m.cancelImageUpdateRequest({ userId: 42 } as never, { dir });
			throw new Error('expected a refusal');
		} catch (error) {
			expect((error as { code?: string }).code).toBe('perm.superuser_required');
		}
		expect(requestFiles(dir)).toEqual(['inflight.json']);
		// no maintenance-mode demand on a withdrawal
		const other = channelDir();
		expect((await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, seams(other))).ok).toBe(
			true,
		);
		m.setServerState({ maintenance_mode: false });
		try {
			expect(m.cancelImageUpdateRequest(m.superuser, { dir: other })).toEqual({ ok: true });
		} finally {
			m.setServerState({ maintenance_mode: true });
		}
		expect(requestFiles(other)).toEqual([]);
	});

	test('the widget door refuses update.image_request_refused, and the SERIALIZED body carries details.refusal (W9 review S2-4)', async () => {
		const m = await modules();
		// THIS checkout is tree_swap, so the first state gate refuses before
		// anything reads or writes the private dir
		const { widget } = await import('../../src/core/area_maintenance/widgets/update_code.ts');
		const { toDedaloError, toErrorBody } = await import('../../src/core/errors/convert.ts');
		expect(typeof widget.apiActions?.request_image_update).toBe('function');
		let thrown: unknown = null;
		try {
			await widget.apiActions?.request_image_update?.({ version: '7.0.1' }, m.superuser);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).not.toBeNull();
		// What the CLIENT receives — the converter's body, never the thrown object.
		const body = toErrorBody(toDedaloError(thrown)) as unknown as Record<string, unknown>;
		expect(body.code).toBe('update.image_request_refused');
		expect(body.details).toEqual({ refusal: 'not_image_channel' });
		expect(body).not.toHaveProperty('coordinates');
	});
});

describe("RCX-150: the image request asks the tree swap's data-version door (U-04)", () => {
	const [major, minor, patch] = DEDALO_DATA_VERSION_OF_CODE as readonly number[];
	const cases: [string, () => Promise<number[]>][] = [
		['pending', async () => [major as number, minor as number, (patch as number) - 1]],
		['ahead', async () => [major as number, minor as number, (patch as number) + 1]],
		// a database from a major no catalog walk starts at (below the lowest reachable one)
		['unreachable', async () => [1, 0, 0]],
		[
			'unknown',
			async () => {
				throw new Error('matrix_updates unreadable');
			},
		],
	];
	for (const [state, read] of cases) {
		test(`${state}: refused data_version_${state}, the door's sentence kept, NOTHING written`, async () => {
			const m = await modules();
			const dir = channelDir();
			const result = await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, {
				...seams(dir),
				installedDataVersion: read,
			});
			expect(result).toMatchObject({ ok: false, reason: `data_version_${state}` });
			const message = result.ok ? '' : (result.message ?? '');
			expect(message).not.toStartWith('Error.');
			expect(message.length).toBeGreaterThan(10);
			expect(requestFiles(dir)).toEqual([]);
		});
	}

	test('W9 review4 #6: the cases walk EVERY refused verdict — each id derived from the verdict type', async () => {
		const { DATA_VERSION_REFUSAL_IDS } = await import(
			'../../src/core/update/image_update_request.ts'
		);
		expect(cases.map(([state]) => `data_version_${state}`).sort()).toEqual(
			[...DATA_VERSION_REFUSAL_IDS].sort(),
		);
	});

	test('W9 review5 #2/#4: a door rule naming NO verdict is thrown (internal.invariant), never narrowed into data_version_unknown', async () => {
		const m = await modules();
		const { DedaloError } = await import('../../src/core/errors/index.ts');
		const dir = channelDir();
		const bogus = async () => {
			throw new DedaloError('update.refused', {
				message: 'probe: a door spelling no verdict',
				coordinates: { rule: 'data_version_zz_bogus' },
			});
		};
		await expect(
			m.requestImageUpdate({ version: '7.0.1' }, m.superuser, {
				...seams(dir),
				dataVersionDoor: bogus,
			}),
		).rejects.toMatchObject({
			code: 'internal.invariant',
			coordinates: { rule: 'data_version_zz_bogus' },
		});
		// control: the same seam with a KNOWN rule is that verdict's id
		const known = async () => {
			throw new DedaloError('update.refused', {
				message: 'probe: ahead',
				coordinates: { rule: 'data_version_ahead' },
			});
		};
		expect(
			await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, {
				...seams(dir),
				dataVersionDoor: known,
			}),
		).toMatchObject({ ok: false, reason: 'data_version_ahead' });
		expect(requestFiles(dir)).toEqual([]);
	});

	test('current: the request is written (control)', async () => {
		const m = await modules();
		const dir = channelDir();
		expect((await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, seams(dir))).ok).toBe(
			true,
		);
		expect(requestFiles(dir)).toEqual(['request.json']);
	});
});

describe('RCY-076: the image request asks the update RUN door (class update_run)', () => {
	async function journals() {
		return await import('../../src/core/update/run/journal.ts');
	}
	/** A planted run of [ontology, code, schema], advanced past its backup and `phasesOk` phases. */
	async function plantedRun(phasesOk = 0) {
		const j = await journals();
		let journal = j.createRunJournal({
			from: { release: '7.0.0', data: '7.0.0', model: '7.0.0' },
			to: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
			plan: [
				{ release: '7.0.1', step: { kind: 'ontology' } },
				{ release: '7.0.1', step: { kind: 'code' } },
				{ release: '7.0.1', step: { kind: 'schema' } },
			],
		});
		journal = j.transition(journal, 'PREFLIGHT_OK');
		journal = j.transition(journal, 'BACKED_UP');
		for (let at = 0; at < phasesOk; at++) journal = j.finishPhase(j.startPhase(journal), 'ok', {});
		return journal;
	}

	const blocks: [string, (root: string) => Promise<void>][] = [
		[
			'restore_pending',
			async (root) => {
				const j = await journals();
				await j.writeRunJournal(
					root,
					j.transition(await plantedRun(2), 'NEEDS_DB_RESTORE', 'planted'),
				);
			},
		],
		[
			'run_in_flight',
			async (root) => {
				const j = await journals();
				await j.writeRunJournal(root, j.startPhase(await plantedRun()));
			},
		],
		[
			// RCY-078: a code rollback ordered against THIS tree (the code phase swapped
			// onto it, the run ended ROLLED_BACK_CODE, no human closed it)
			'rollback_ordered',
			async (root) => {
				const j = await journals();
				const tree = j.thisTree();
				let journal = j.createRunJournal({
					from: { release: '7.0.0', data: '7.0.0', model: '7.0.0' },
					to: {
						release: tree.release,
						data: '7.0.0',
						model: '7.0.0',
						...(tree.digest === null ? {} : { digest: tree.digest }),
					},
					plan: [{ release: tree.release, step: { kind: 'code' } }],
				});
				journal = j.transition(j.transition(journal, 'PREFLIGHT_OK'), 'BACKED_UP');
				journal = j.finishPhase(j.startPhase(journal), 'ok', {});
				await j.writeRunJournal(root, j.transition(journal, 'ROLLED_BACK_CODE', 'planted'));
			},
		],
		[
			'journal_unreadable',
			async (root) => {
				writeFileSync(join(root, '20261211T000000000Z_torn0000.json'), '{"format":1,');
			},
		],
	];
	for (const [reason, plant] of blocks) {
		test(`${reason}: refused with that id and a sentence, the lock never taken, NOTHING written`, async () => {
			const m = await modules();
			const dir = channelDir();
			const root = emptyRunsRoot();
			await plant(root);
			let acquired = 0;
			const result = await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, {
				...seams(dir),
				runsRoot: root,
				acquireRunLock: async () => {
					acquired++;
					return { release: async () => {} };
				},
			});
			expect(result).toMatchObject({ ok: false, reason });
			expect((result.ok ? '' : (result.message ?? '')).length).toBeGreaterThan(20);
			expect(acquired).toBe(0);
			expect(requestFiles(dir)).toEqual([]);
		});
	}

	test('run_locked: the REAL UPDATE_RUN lock held by a destructive door refuses, NOTHING written', async () => {
		const m = await modules();
		const { tryAcquireUpdateRunLock } = await import('../../src/core/update/run/lock.ts');
		const held = await tryAcquireUpdateRunLock();
		expect(held, 'the scratch lane must not already hold the update lock').not.toBeNull();
		try {
			const dir = channelDir();
			const { acquireRunLock: _free, ...withRealLock } = seams(dir);
			const result = await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, withRealLock);
			expect(result).toMatchObject({ ok: false, reason: 'run_locked' });
			expect(requestFiles(dir)).toEqual([]);
		} finally {
			await held?.release();
		}
	});

	test('a run that appears while the lock is taken is refused UNDER the lock (re-check), lock released', async () => {
		const m = await modules();
		const j = await journals();
		const dir = channelDir();
		const root = emptyRunsRoot();
		let released = 0;
		const result = await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, {
			...seams(dir),
			runsRoot: root,
			acquireRunLock: async () => {
				await j.writeRunJournal(root, j.startPhase(await plantedRun()));
				return { release: async () => void released++ };
			},
		});
		expect(result).toMatchObject({ ok: false, reason: 'run_in_flight' });
		expect(released).toBe(1);
		expect(requestFiles(dir)).toEqual([]);
	});

	test('control: a free lock and a terminal-only journal → written, the lock released once', async () => {
		const m = await modules();
		const j = await journals();
		const dir = channelDir();
		const root = emptyRunsRoot();
		await j.writeRunJournal(root, j.transition(await plantedRun(), 'FAILED_PRE_SWAP', 'planted'));
		let released = 0;
		const result = await m.requestImageUpdate({ version: '7.0.1' }, m.superuser, {
			...seams(dir),
			runsRoot: root,
			acquireRunLock: async () => ({ release: async () => void released++ }),
		});
		expect(result.ok).toBe(true);
		expect(released).toBe(1);
		expect(requestFiles(dir)).toEqual(['request.json']);
	});
});
