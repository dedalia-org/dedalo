/**
 * RCY-250 / RCX-211 — AN I/O ERROR IS NEVER ABSENCE in the media_index marker store
 * (media_index.ts header). Only ENOENT/ENOTDIR mean "not there"; any other errno from a
 * readdir/access of `dbs/` or `pub/` aborts: the reconcile's diff throws (nothing
 * applied), the union recompute throws (pub/K kept; the delete door keeps its unpublish
 * pending — D7), hasPubMarker throws (a copy round withdraws nothing), the rebuild's
 * stale-table sweep reports instead of skipping silently.
 *
 * The failure is REAL, not mocked: a directory made unreadable (mode 000) answers
 * EACCES — the same class as an NFS ESTALE/EIO. The precondition is asserted (a root
 * user ignores the mode bits: this gate goes red there rather than vacuously green).
 *
 * WRITES: a per-test temp store (overrideMediaIndexBaseForTests); the rebuild leg takes
 * and releases publication-target advisory locks on the lane database.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DedaloError } from '../../src/core/errors/index.ts';
import * as mountedTree from '../../src/core/media/mounted_tree.ts';
import {
	applyTableState,
	diffMediaIndex,
	hasPubMarker,
	overrideMediaIndexBaseForTests,
	rebuildMediaIndexStore,
} from '../../src/diffusion/targets/mediastore/media_index.ts';

const K = 'test3_7';
let base: string;
const locked: string[] = [];

async function touch(rel: string): Promise<void> {
	const abs = join(base, rel);
	await fs.mkdir(join(abs, '..'), { recursive: true });
	await fs.writeFile(abs, '');
}

async function exists(rel: string): Promise<boolean> {
	return fs
		.access(join(base, rel))
		.then(() => true)
		.catch(() => false);
}

/** Make a store directory unreadable, and prove the OS now refuses it (not ENOENT). */
async function makeUnreadable(rel: string): Promise<void> {
	const abs = join(base, rel);
	await fs.chmod(abs, 0o000);
	locked.push(abs);
	const code = await fs.readdir(abs).then(
		() => 'readable',
		(error: NodeJS.ErrnoException) => error.code,
	);
	expect(code).toBe('EACCES'); // precondition: a real non-ENOENT failure
}

beforeEach(async () => {
	base = await fs.mkdtemp(join(tmpdir(), 'dedalo_ts_media_index_io_'));
	overrideMediaIndexBaseForTests(base);
});

afterEach(async () => {
	for (const dir of locked.splice(0)) await fs.chmod(dir, 0o755);
	overrideMediaIndexBaseForTests(null);
	await fs.rm(base, { recursive: true, force: true });
});

describe('media_index: an unreadable store directory aborts, never reads as "nothing published"', () => {
	test('the reconcile diff throws on an unreadable dbs/<db>/<table> (nothing to apply), not toRemove', async () => {
		await touch(`dbs/db1/t1/${K}`);
		await touch(`pub/${K}`);
		expect(await diffMediaIndex()).toEqual({ toAdd: [], toRemove: [] });
		await makeUnreadable('dbs/db1/t1');
		await expect(diffMediaIndex()).rejects.toMatchObject({ code: 'EACCES' });
	});

	test('the reconcile diff throws on an unreadable dbs/<db>', async () => {
		await touch(`dbs/db1/t1/${K}`);
		await touch(`pub/${K}`);
		await makeUnreadable('dbs/db1');
		await expect(diffMediaIndex()).rejects.toMatchObject({ code: 'EACCES' });
	});

	test('the union recompute throws and KEEPS pub/K when another database’s dir cannot be read', async () => {
		await touch(`dbs/db1/t1/${K}`);
		await touch(`dbs/db2/t2/${K}`);
		await touch(`pub/${K}`);
		await makeUnreadable('dbs/db1');
		await expect(applyTableState('db2', 't2', 'test3', [], [7])).rejects.toMatchObject({
			code: 'EACCES',
		});
		expect(await exists(`pub/${K}`)).toBe(true);
	});

	test('the union recompute throws when a table dir cannot be searched (access ≠ absent)', async () => {
		await touch(`dbs/db1/t1/${K}`);
		await touch(`dbs/db2/t2/${K}`);
		await touch(`pub/${K}`);
		await makeUnreadable('dbs/db1/t1');
		await expect(applyTableState('db2', 't2', 'test3', [], [7])).rejects.toMatchObject({
			code: 'EACCES',
		});
		expect(await exists(`pub/${K}`)).toBe(true);
	});

	test('a volume that goes after the publication opened: the creating call refuses, no store directory appears', async () => {
		const gone = spyOn(mountedTree, 'assertMediaMounted')
			.mockImplementation(() => {
				throw new DedaloError('media.not_configured');
			})
			.mockImplementationOnce(() => {}); // mounted when the door asked
		try {
			await expect(applyTableState('db1', 't1', 'test3', [7], [])).rejects.toMatchObject({
				code: 'media.not_configured',
			});
		} finally {
			gone.mockRestore();
		}
		expect(await exists('dbs')).toBe(false);
		await applyTableState('db1', 't1', 'test3', [7], []); // control: the volume is back
		expect(await exists(`dbs/db1/t1/${K}`)).toBe(true);
	});

	test('hasPubMarker throws on an unreadable pub/ (a copy round never withdraws on it)', async () => {
		await touch(`pub/${K}`);
		expect(await hasPubMarker(K)).toBe(true);
		await makeUnreadable('pub');
		await expect(hasPubMarker(K)).rejects.toMatchObject({ code: 'EACCES' });
	});

	test('absence is still absence: no store, no dbs/, no pub/ → empty diff, false', async () => {
		expect(await diffMediaIndex()).toEqual({ toAdd: [], toRemove: [] });
		expect(await hasPubMarker(K)).toBe(false);
	});

	test('the rebuild names an unreadable dbs/<db> it could not sweep (never a silent skip)', async () => {
		await touch(`dbs/dbstale/t9/${K}`);
		await makeUnreadable('dbs/dbstale');
		const report = await rebuildMediaIndexStore([], async () => [], { boundMs: 5_000 });
		expect(report.ok).toBe(false);
		expect(report.errors?.some((line) => line.startsWith('dbstale:'))).toBe(true);
		expect(report.errors?.some((line) => line.includes('stale tables not swept'))).toBe(true);
	});
});
