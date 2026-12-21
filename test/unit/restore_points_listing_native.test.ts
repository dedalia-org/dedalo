/**
 * P2-19 — the restore-point listing never answers "none" for points it could not read.
 *
 * THE FINDING. `readRestorePoints` wrapped the whole listing in one try/catch returning
 * `[]`: ONE restore point whose facts threw (a dangling entry, a permission error) and an
 * unreadable backup root both read as "this installation has no restore points" — to the
 * panel, to the restore and delete doors ("unknown restore point"), and to the retention
 * prune.
 *
 * SITUATION. A scratch backup root (test/helpers/scratch_dir.ts) per test, holding plain
 * `dedalo_*` directories (facts read from an empty tree: not bootable, no version — a point
 * all the same) and, for the unreadable point, a dangling symlink under a name the swap never
 * minted (its stamp falls back to stat, which throws). No live tree: L5 pins every other
 * input of the panel (DB-backup dir, disk measure, channel, tree, runs root, data version).
 *
 * ASSERTED
 *   L1 one unreadable point is skipped and NAMED; the readable points are still listed;
 *   L2 an absent backup root is an empty listing (nothing was ever swapped);
 *   L3 a backup root that exists but cannot be listed THROWS update.failed — both doors;
 *   L4 the panel shows an `unknown` `restore_points` check naming what it could not read,
 *      and no such check when everything was read; the check's title and state note (keys
 *      derived from the returned check) are in the master and every catalog;
 *   L5 the update panel itself (consumerStatus, the installation root through
 *      DEDALO_BACKUP_PATH; channel, tree, runs root and data version pinned) carries that
 *      check and the readable points;
 *   L6 the delete door over a root it can lock in but cannot LIST (mode 0300) refuses
 *      `update.failed` naming the listing — never "unknown restore point" — and deletes
 *      nothing; control: a listable root answers an unknown name `update.refused`.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { SUPERUSER_ID } from '../../src/core/security/permissions.ts';
import { deleteRestorePoint } from '../../src/core/update/code_restore.ts';
import {
	consumerStatus,
	readRestorePoints,
	__test as statusTest,
} from '../../src/core/update/status.ts';
import { DEDALO_DATA_VERSION } from '../../src/core/update/version.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = scratchDir('restore_points_listing');
const LABELS = join(import.meta.dir, '../../src/core/labels');
const MASTER = join(LABELS, 'master.json');
const CATALOG_DIR = join(LABELS, 'catalog');

afterAll(() => {
	removeScratchDir(ROOT);
});

/** A backup root holding two readable points and one that cannot be read. */
function rootWithOneUnreadable(name: string): string {
	const root = join(ROOT, name);
	mkdirSync(join(root, 'dedalo_alpha'), { recursive: true });
	mkdirSync(join(root, 'dedalo_beta'), { recursive: true });
	symlinkSync(join(root, 'nowhere'), join(root, 'dedalo_gone'));
	return root;
}

describe('P2-19 — restore points: skip and name, never empty the list', () => {
	test('L1 one unreadable point is named; the others are still listed', async () => {
		const root = rootWithOneUnreadable('one_unreadable');
		const listing = await statusTest.readRestorePointListing(root);
		expect(listing.points.map((point) => point.name).sort()).toEqual([
			'dedalo_alpha',
			'dedalo_beta',
		]);
		expect(listing.unreadable.map((entry) => entry.name)).toEqual(['dedalo_gone']);
		expect(listing.unreadable[0]?.error.length).toBeGreaterThan(0);
		// The door every caller reads lists the same readable points.
		expect((await readRestorePoints(root)).map((point) => point.name).sort()).toEqual([
			'dedalo_alpha',
			'dedalo_beta',
		]);
	});

	test('L2 an absent backup root is an empty listing', async () => {
		expect(await statusTest.readRestorePointListing(join(ROOT, 'never_created'))).toEqual({
			points: [],
			unreadable: [],
		});
	});

	test('L3 a backup root that cannot be listed throws, through both doors', async () => {
		const notADirectory = join(ROOT, 'root_is_a_file');
		writeFileSync(notADirectory, 'x');
		await expect(statusTest.readRestorePointListing(notADirectory)).rejects.toMatchObject({
			code: 'update.failed',
		});
		await expect(readRestorePoints(notADirectory)).rejects.toMatchObject({ code: 'update.failed' });
	});

	test('L4 the panel says what it could not read, and only then', async () => {
		const partial = await statusTest.restorePointsForPanel(rootWithOneUnreadable('panel_partial'));
		expect(partial.points).toHaveLength(2);
		expect(partial.check?.id).toBe('restore_points');
		expect(partial.check?.state).toBe('unknown');
		expect(partial.check?.detail).toContain('dedalo_gone');

		const notADirectory = join(ROOT, 'panel_root_is_a_file');
		writeFileSync(notADirectory, 'x');
		const unlisted = await statusTest.restorePointsForPanel(notADirectory);
		expect(unlisted.points).toEqual([]);
		expect(unlisted.check?.state).toBe('unknown');

		const whole = join(ROOT, 'panel_whole');
		mkdirSync(join(whole, 'dedalo_alpha'), { recursive: true });
		expect(await statusTest.restorePointsForPanel(whole)).toMatchObject({ check: null });

		// the check the panel receives is LABELLED: its title and its state note, derived from
		// the check itself, are defined in the master and translated in every catalog
		const check = partial.check;
		if (check === null) throw new Error('the partial listing carries a check');
		const keys = [`update_code_check_${check.id}`, `update_code_note_${check.id}_${check.state}`];
		const catalogs = readdirSync(CATALOG_DIR).filter((file) => /^lg-[a-z]+\.json$/.test(file));
		expect(catalogs.length).toBeGreaterThan(10);
		const master = JSON.parse(readFileSync(MASTER, 'utf8')) as Record<string, string>;
		for (const key of keys) {
			expect(typeof master[key], `${key} in the master`).toBe('string');
			for (const file of catalogs) {
				if (file === 'lg-eng.json') continue; // the master IS English (a sparse catalog)
				const catalog = JSON.parse(readFileSync(join(CATALOG_DIR, file), 'utf8'));
				expect(typeof catalog[key], `${key} in ${file}`).toBe('string');
			}
		}
	});

	test('L5 the update panel carries the check: consumerStatus over an installation root with an unreadable point', async () => {
		const saved = process.env.DEDALO_BACKUP_PATH;
		process.env.DEDALO_BACKUP_PATH = rootWithOneUnreadable('consumer_root');
		try {
			// every other input the panel reads is PINNED to what this leg built
			const tree = join(ROOT, 'consumer_tree');
			const runs = join(ROOT, 'consumer_runs');
			mkdirSync(tree, { recursive: true });
			mkdirSync(runs, { recursive: true });
			const status = await consumerStatus({ userId: SUPERUSER_ID } as never, {
				backupDir: join(ROOT, 'consumer_db_backups'),
				waitMs: 60_000,
				space: { measure: async () => 1024, available: () => 10 ** 12, exists: () => false },
				channel: 'tree_swap',
				treeRoot: tree,
				runsRoot: runs,
				installedDataVersion: async () => [...DEDALO_DATA_VERSION],
			});
			expect(status.restore_points.map((point) => point.name).sort()).toEqual([
				'dedalo_alpha',
				'dedalo_beta',
			]);
			const check = status.checks.find((entry) => entry.id === 'restore_points');
			expect(check?.state).toBe('unknown');
			expect(check?.detail).toContain('dedalo_gone');
		} finally {
			if (saved === undefined) delete process.env.DEDALO_BACKUP_PATH;
			else process.env.DEDALO_BACKUP_PATH = saved;
		}
	});

	test('L6 the delete door over an unlistable root refuses typed, never "unknown restore point"; nothing is touched', async () => {
		const tree = join(ROOT, 'delete_tree');
		mkdirSync(tree, { recursive: true });
		const call = (backupRoot: string, name: string) =>
			deleteRestorePoint({ name }, { userId: SUPERUSER_ID } as never, {
				backupRoot,
				targetRoot: tree,
			});
		// the CONTROL: a listable root answers an unknown name as unknown (update.refused)
		const listable = join(ROOT, 'delete_listable');
		mkdirSync(join(listable, 'dedalo_alpha'), { recursive: true });
		await expect(call(listable, 'dedalo_nope')).rejects.toMatchObject({ code: 'update.refused' });

		// a root the door can LOCK in (write + search) but cannot LIST (no read): the door gets
		// past its run lock and fails in the listing — never "unknown restore point"
		const unlistable = join(ROOT, 'delete_unlistable');
		mkdirSync(join(unlistable, 'dedalo_alpha'), { recursive: true });
		chmodSync(unlistable, 0o300);
		try {
			// the precondition, asserted: this process really cannot list it (root could)
			expect(() => readdirSync(unlistable)).toThrow();
			await expect(call(unlistable, 'dedalo_alpha')).rejects.toMatchObject({
				code: 'update.failed',
				message: expect.stringContaining('cannot be listed'),
			});
		} finally {
			chmodSync(unlistable, 0o755);
		}
		expect(existsSync(join(unlistable, 'dedalo_alpha')), 'nothing is deleted').toBe(true);
	});
});
