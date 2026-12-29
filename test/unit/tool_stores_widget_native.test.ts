/**
 * A TOOL'S STORE AND THE INSTALLATION IT BELONGS TO — the `tool_stores` maintenance widget
 * (WC-2026-12-28-maintenance-tool-stores-widget) and tool_export's side of it
 * (tools/tool_export/server/store_owner.ts).
 *
 * Pinned: the state every door would meet; setting another installation's content aside
 * deletes nothing, moves only user directories and leaves a store that works; it refuses,
 * changing nothing, a stale owner, a store in use and every state but `other_install`; a
 * failure puts everything back; the door is the superuser's.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	dispatchGetWidgetValue,
	dispatchWidgetRequest,
} from '../../src/core/area_maintenance/widgets/registry.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { validateToolModule } from '../../src/core/tools/loader.ts';
import {
	defaultExportArtifactsRoot,
	EXPORT_ARTIFACTS_OWNER_MARKER,
	exportStoreInstallFingerprint,
	openArtifactStore,
	ownerMarkerText,
	webServedTrees,
} from '../../tools/tool_export/server/artifact_store.ts';
import { __test as storeOwner } from '../../tools/tool_export/server/store_owner.ts';
import { markExportArtifactsRoot } from '../helpers/media_scratch_root.ts';

const { inspectExportStore, setExportStoreAside } = storeOwner;
const THEIRS = exportStoreInstallFingerprint('another_archive_db');
const OLD = '2026-01-02T03:04:05.000Z';
const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function scratchRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), 'dedalo_tool_stores_'));
	dirs.push(dir);
	return markExportArtifactsRoot(join(dir, 'export_artifacts'));
}

function plantJob(root: string, user: string, job: string, manifest: object): string {
	const dir = join(root, user, job);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
	writeFileSync(join(dir, 'export.csv'), `${user}/${job}`);
	return dir;
}

/** A store another installation claimed, with two ended exports. */
function theirRoot(): string {
	const root = scratchRoot();
	writeFileSync(join(root, EXPORT_ARTIFACTS_OWNER_MARKER), ownerMarkerText(THEIRS));
	plantJob(root, '-1', 'a', { status: 'ended', updated_at: OLD });
	plantJob(root, '7', 'b', { status: 'running', updated_at: '2025-01-01T00:00:00.000Z' });
	return root;
}

/** Every path under `dir` with its content: equal before and after = nothing changed. */
function tree(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of readdirSync(dir, { recursive: true, withFileTypes: true })) {
		const path = join(name.parentPath, name.name);
		out[path] = name.isFile() ? readFileSync(path, 'utf8') : '';
	}
	return out;
}

async function refused(work: Promise<unknown>, code: string): Promise<DedaloError> {
	const error = await work.then(
		() => null,
		(caught) => caught,
	);
	expect(error).toBeInstanceOf(DedaloError);
	expect((error as DedaloError).code).toBe(code as DedaloError['code']);
	return error as DedaloError;
}

const OPEN = { quotaBytes: 0, minFreeBytes: 0, ttlHours: 24 };
const JOB = {
	userId: -1,
	jobId: 'after',
	sectionTipo: 'test3',
	sections: ['test3'],
	options: {},
	frameColumns: [],
	recordScope: 'global',
	applicationLang: 'lg-eng',
};

describe('the state of the export store', () => {
	test('absent, ready, not owned, misplaced, unusable, and another installation’s', async () => {
		const root = scratchRoot();
		expect((await inspectExportStore(join(root, 'none', 'deeper'))).state).toBe('absent');
		expect((await inspectExportStore(root)).state).toBe('ready');
		writeFileSync(join(root, EXPORT_ARTIFACTS_OWNER_MARKER), 'a marker naming no install\n');
		expect((await inspectExportStore(root)).state).toBe('ready');
		writeFileSync(
			join(root, EXPORT_ARTIFACTS_OWNER_MARKER),
			ownerMarkerText(exportStoreInstallFingerprint()),
		);
		expect((await inspectExportStore(root)).state).toBe('ready');
		rmSync(join(root, EXPORT_ARTIFACTS_OWNER_MARKER));
		mkdirSync(join(root, '2019'));
		expect((await inspectExportStore(root)).state).toBe('not_owned');
		expect((await inspectExportStore(join(webServedTrees()[0] as string, 'x'))).state).toBe(
			'misplaced',
		);
		expect(await inspectExportStore(theirRoot())).toMatchObject({
			state: 'other_install',
			owner: THEIRS,
			entries: 2,
			last_activity: OLD,
			in_use: false,
			set_aside: [],
		});
	});

	test('a directory the engine cannot write is unusable, never ready', async () => {
		const root = scratchRoot();
		chmodSync(root, 0o500);
		try {
			// root ignores modes: there the directory IS usable
			const expected = process.getuid?.() === 0 ? 'ready' : 'unusable';
			expect((await inspectExportStore(root)).state).toBe(expected);
			// nor is one the first use could not create
			expect((await inspectExportStore(join(root, 'none'))).state).toBe(
				process.getuid?.() === 0 ? 'absent' : 'unusable',
			);
		} finally {
			chmodSync(root, 0o700);
		}
	});
});

describe('setting another installation’s content aside', () => {
	test('stray content does not block it: a numeric plain file, torn and empty manifests', async () => {
		const root = theirRoot();
		writeFileSync(join(root, '2019'), 'a plain file');
		const past = new Date('2026-01-01T00:00:00Z');
		for (const [job, manifest] of [
			['null', 'null'],
			['torn', '{"status":'],
			['bare', '{}'],
			['odd', '{"updated_at":5,"builds":"x"}'],
		] as const) {
			const dir = plantJob(root, '7', job, {});
			writeFileSync(join(dir, 'manifest.json'), manifest);
			utimesSync(dir, past, past);
		}
		expect(await inspectExportStore(root)).toMatchObject({
			state: 'other_install',
			entries: 6,
			in_use: false,
		});
		const { path } = await setExportStoreAside(THEIRS, root);
		expect(readFileSync(join(path, '2019'), 'utf8')).toBe('a plain file');
		expect((await inspectExportStore(root)).state).toBe('ready');
	});

	test('a run killed halfway is finished by the next one', async () => {
		const root = theirRoot();
		const half = join(root, '.set_aside-20260101T000000000Z-dead');
		mkdirSync(half);
		renameSync(join(root, '-1'), join(half, '-1'));
		writeFileSync(join(root, EXPORT_ARTIFACTS_OWNER_MARKER), ownerMarkerText('set-aside-dead'));
		expect(await inspectExportStore(root)).toMatchObject({
			state: 'other_install',
			owner: 'set-aside-dead',
			entries: 1,
		});
		const { path } = await setExportStoreAside('set-aside-dead', root);
		expect(existsSync(join(half, '-1', 'a', 'export.csv'))).toBe(true);
		expect(existsSync(join(path, '7', 'b', 'export.csv'))).toBe(true);
		expect((await inspectExportStore(root)).state).toBe('ready');
	});

	test('the other installation, already past its owner check, leaves nothing in the new store', async () => {
		const root = scratchRoot();
		const claim = (text: string) => writeFileSync(join(root, EXPORT_ARTIFACTS_OWNER_MARKER), text);
		claim(ownerMarkerText(exportStoreInstallFingerprint()));
		const late = openArtifactStore({
			root,
			quotaBytes: 0,
			ttlHours: 24,
			minFreeBytes: 1,
			// asked after the owner check and before the directory is made
			freeBytes: async () => {
				claim(ownerMarkerText(THEIRS));
				return Number.MAX_SAFE_INTEGER;
			},
		});
		await refused(late.createJob(JOB), 'export.store_unavailable');
		expect(existsSync(join(root, '-1', 'after'))).toBe(false);

		// and its sweep stops at the job where the store changed hands
		claim(ownerMarkerText(exportStoreInstallFingerprint()));
		const jobs = Array.from({ length: 200 }, (_, index) =>
			plantJob(root, '7', `job${index}`, {
				user_id: 7,
				job_id: `job${index}`,
				status: 'ended',
				ended_at: OLD,
				updated_at: OLD,
			}),
		);
		const left = () => jobs.filter((dir) => existsSync(dir)).length;
		const sweep = openArtifactStore({ root, ...OPEN })
			.sweep()
			.catch((caught) => caught);
		const giveUp = Date.now() + 10_000;
		while (left() === jobs.length && Date.now() < giveUp) {
			await new Promise((resolve) => setImmediate(resolve));
		}
		expect(left()).toBeLessThan(jobs.length);
		claim(ownerMarkerText(THEIRS));
		await refused(Promise.reject(await sweep), 'export.store_unavailable');
		expect(left()).toBeGreaterThan(0);
	});

	test('moves every user directory, deletes nothing, and the store works again', async () => {
		const root = theirRoot();
		writeFileSync(join(root, 'notes.txt'), 'stays');
		await refused(openArtifactStore({ root, ...OPEN }).sweep(), 'export.store_unavailable');
		const { path, moved } = await setExportStoreAside(THEIRS, root);
		expect(moved).toBe(2);
		expect(path.startsWith(`${root}/.set_aside-`)).toBe(true);
		expect(readFileSync(join(path, '-1', 'a', 'export.csv'), 'utf8')).toBe('-1/a');
		expect(readFileSync(join(path, '7', 'b', 'export.csv'), 'utf8')).toBe('7/b');
		expect(readFileSync(join(path, EXPORT_ARTIFACTS_OWNER_MARKER), 'utf8')).toContain(THEIRS);
		expect(readFileSync(join(root, 'notes.txt'), 'utf8')).toBe('stays');
		expect(await inspectExportStore(root)).toMatchObject({ state: 'ready', set_aside: [path] });

		const store = openArtifactStore({ root, ...OPEN });
		const { job } = await store.createJob(JOB);
		expect((await store.listJobStates(-1)).map((state) => state.job_id)).toEqual(['after']);
		await store.updateManifest(job, { status: 'ended', ended_at: new Date().toISOString() });
		// the sweep, far past every lifetime, leaves what was set aside
		await store.sweep({ now: Date.now() + 365 * 24 * 3600_000 });
		expect(existsSync(join(path, '-1', 'a', 'export.csv'))).toBe(true);
		expect(existsSync(job.dir)).toBe(false);
	});

	test('through a symlinked root the link stays and the store works', async () => {
		const target = theirRoot();
		const link = `${target}_link`;
		symlinkSync(target, link);
		await setExportStoreAside(THEIRS, link);
		expect((await inspectExportStore(link)).state).toBe('ready');
		await openArtifactStore({ root: link, ...OPEN }).createJob(JOB);
		expect(existsSync(join(target, '-1', 'after'))).toBe(true);
	});

	test('while the directories move, the store names nobody: neither installation can write', async () => {
		const root = theirRoot();
		for (let user = 100; user < 500; user++) mkdirSync(join(root, String(user)));
		const seen = new Set<string>();
		let running = true;
		const work = setExportStoreAside(THEIRS, root).finally(() => {
			running = false;
		});
		while (running) {
			seen.add(readFileSync(join(root, EXPORT_ARTIFACTS_OWNER_MARKER), 'utf8'));
			await new Promise((resolve) => setImmediate(resolve));
		}
		expect((await work).moved).toBe(402);
		const nobody = [...seen].filter((text) => text.includes('set-aside-'));
		expect(nobody).toHaveLength(1);
		expect(nobody[0]).not.toContain(exportStoreInstallFingerprint());
	});

	test('two at once: one sets aside, the other is refused', async () => {
		const root = theirRoot();
		const outcomes = await Promise.allSettled([
			setExportStoreAside(THEIRS, root),
			setExportStoreAside(THEIRS, root),
		]);
		expect(outcomes.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
		expect((await inspectExportStore(root)).set_aside).toHaveLength(1);
	});

	test('refused, nothing changed: a stale owner, our own store, a store in use', async () => {
		const now = new Date().toISOString();
		const running = theirRoot();
		plantJob(running, '7', 'live', { status: 'running', updated_at: now, owner_pid: 1 });
		const building = theirRoot();
		const job = plantJob(building, '7', 'c', {
			status: 'ended',
			updated_at: OLD,
			builds: { 'export.csv.tmp': { basename: 'export.csv' } },
		});
		writeFileSync(join(job, 'export.csv.tmp'), 'half');
		const finished = theirRoot();
		plantJob(finished, '7', 'd', { status: 'ended', updated_at: now });
		const ours = scratchRoot();
		writeFileSync(
			join(ours, EXPORT_ARTIFACTS_OWNER_MARKER),
			ownerMarkerText(exportStoreInstallFingerprint()),
		);
		for (const [root, owner] of [
			[theirRoot(), 'somebody_else'],
			[ours, exportStoreInstallFingerprint()],
			[running, THEIRS],
			[building, THEIRS],
			[finished, THEIRS],
		] as const) {
			const before = tree(root);
			await refused(setExportStoreAside(owner, root), 'maintenance.action_refused');
			expect(tree(root)).toEqual(before);
		}
	});

	test('a failure halfway puts every directory and the marker back', async () => {
		const root = theirRoot();
		// a directory that is not writable cannot change parent (its '..' is rewritten)
		chmodSync(join(root, '7'), 0o500);
		const before = tree(root);
		if (process.getuid?.() === 0) return expect(before).not.toEqual({}); // root ignores modes
		const error = await setExportStoreAside(THEIRS, root).catch((caught) => caught);
		chmodSync(join(root, '7'), 0o700);
		expect(error.code).toBe('EACCES');
		// '-1' had moved before '7' failed; not even an empty set-aside directory is left
		expect(tree(root)).toEqual(before);
		expect((await inspectExportStore(root)).state).toBe('other_install');
		await setExportStoreAside(THEIRS, root);
		expect((await inspectExportStore(root)).state).toBe('ready');
	});
});

describe('the widget and its door', () => {
	const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
	const ASIDE = { model: 'tool_stores', action: 'set_aside' };
	let root = '';
	let planted = false;
	beforeAll(async () => {
		// the suite's own derived root, created and marked by the store itself
		root = defaultExportArtifactsRoot();
		await openArtifactStore(OPEN).sweep();
		await setupForeign();
	});
	async function setupForeign(): Promise<void> {
		mkdirSync(root, { recursive: true });
		markExportArtifactsRoot(root);
		// the suite's own marked root: a job an earlier test left would read as in use
		for (const name of readdirSync(root)) {
			if (/^-?\d+$/.test(name)) rmSync(join(root, name), { recursive: true });
		}
		writeFileSync(join(root, EXPORT_ARTIFACTS_OWNER_MARKER), ownerMarkerText(THEIRS));
		planted = true;
	}
	afterAll(() => {
		if (!planted) return;
		writeFileSync(
			join(root, EXPORT_ARTIFACTS_OWNER_MARKER),
			ownerMarkerText(exportStoreInstallFingerprint()),
		);
		for (const name of readdirSync(root)) {
			if (name.startsWith('.set_aside-')) rmSync(join(root, name), { recursive: true });
		}
	});

	test('the panel lists tool_export’s store; root sets it aside and reads the new state', async () => {
		const { data } = await dispatchGetWidgetValue(ROOT, { model: 'tool_stores' });
		expect(data).toMatchObject({
			stores: [{ tool: 'tool_export', state: 'other_install', path: root, owner: THEIRS }],
			capabilities: { set_aside: true },
		});
		const answer = await dispatchWidgetRequest(ROOT, ASIDE, { tool: 'tool_export', owner: THEIRS });
		expect(answer.data).toMatchObject({ stores: [{ state: 'ready', owner: null }] });
	});

	test('an unknown tool or a missing owner is refused; anybody but root is denied', async () => {
		await refused(
			dispatchWidgetRequest(ROOT, ASIDE, { tool: 'tool_none', owner: THEIRS }),
			'maintenance.action_refused',
		);
		await refused(
			dispatchWidgetRequest(ROOT, ASIDE, { tool: 'tool_export' }),
			'maintenance.action_refused',
		);
		const admin: Principal = { userId: 954002, isGlobalAdmin: true, isDeveloper: true };
		const error = await dispatchWidgetRequest(admin, ASIDE, {
			tool: 'tool_export',
			owner: THEIRS,
		}).catch((caught) => caught);
		expect(['perm.denied', 'perm.superuser_required']).toContain(error.code);
	});

	test('a tool that declares half a store is refused at load', () => {
		const half = { tool: { name: 'tool_x', apiActions: {}, artifactStore: { inspect() {} } } };
		expect(() => validateToolModule(half, 'tool_x')).toThrow('artifactStore');
	});
});
