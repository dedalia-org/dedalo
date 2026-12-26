/**
 * RCX-070 — THE CODE UPDATE PUTS ITS BACKUP WHERE THE SUPERVISOR LOOKS.
 *
 * An installer instance's rollback and watchdog units are pinned to the
 * code-backup root with `--backup-root` (root runs them; they never read .env).
 * The swap writes the previous tree and the pending sentinel under the ENGINE's
 * root (DEDALO_BACKUP_PATH, else the layout's). A different one = both
 * supervisors find "nothing to do" and a broken new tree stays down. Legs:
 *
 *  (a) the manifest the installer renders names the SAME root its rollback and
 *      watchdog drop-ins pin (one value, read back from the rendered units);
 *  (b) the code update's root resolution (resolveBackupRootOrRefuse — the swap
 *      AND the code restore call it) refuses any other root, before a byte moves;
 *  (c) a manifest rendered before `code_backup_root` pins the layout's root (the
 *      only one ever pinned): the same verdicts;
 *  (d) no manifest, root DECLARED by the launcher's process env or a harness
 *      seam: nothing here can read the units, no refusal;
 *  (e) RCY-121 — no manifest, root NOT declared (a ../private/.env value): the
 *      shipped single-unit set pins the layout root, so any other is refused;
 *  RCY-321 — the unwritable-root remedy follows the pin (never "move
 *      DEDALO_BACKUP_PATH" where the pin check would refuse the move).
 *  RDA-077 — a backup root on another filesystem is refused with the other location
 *      refusals, before the download, and no refusal prescribes a mount there.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectRoot } from '../../src/config/env.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import {
	dropinStamp,
	rollbackDropin,
	watchdogDropin,
	writableRootsManifest,
} from '../../src/core/install/host/systemd/render.ts';
import type { InstallAnswers } from '../../src/core/install/install_plan.ts';
import { parseWritableRootsManifest } from '../../src/core/install/writable_roots.ts';
import {
	assertSwapPreconditions,
	resolveBackupRootOrRefuse,
	SWAP_LOCATION_REFUSALS,
	type SwapLocationRefusal,
	supervisorBackupRootRefusal,
	swapLocationOf,
} from '../../src/core/update/code_update.ts';

/** Root ignores mode bits: the unwritable legs are SKIPPED there (never an early return). */
const AS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

const scratch = mkdtempSync(join(tmpdir(), 'dedalo_rcx070_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const ANSWERS = {
	instance: 'museo',
	install_dir: '/home/ded_museo',
	service_user: 'ded_museo',
	service_group: 'ded_museo',
	media_path: '/srv/dedalo/museo/dedalo/media',
	unix_socket: '/run/dedalo-museo/dedalo_ts.sock',
	backup_dir: '/var/backups/dedalo/museo',
	backup_site_builder: false,
	server_name: 'dedalo.museum.test',
	http_port: '80',
	https_port: '443',
	media_access_mode: 'publication',
	tls_mode: 'files',
	tls_extra_names: '',
} as InstallAnswers;
const PATHS = instancePaths(ANSWERS, '1.4.5', 'ded_museo');
const STAMP = dropinStamp('museo', `sha256:${'ab'.repeat(32)}`);

/** Every `--backup-root <dir>` a rendered drop-in passes. */
function pinnedRoots(dropin: string): string[] {
	return [...dropin.matchAll(/--backup-root (\S+)/g)].map((match) => match[1] as string);
}

function manifestFile(name: string, text: string): string {
	const path = join(scratch, name);
	writeFileSync(path, text);
	return path;
}

/** The refusal resolveBackupRootOrRefuse throws, or null when it resolves. */
function refusalOf(backupRoot: string, manifest: string | undefined): string | null {
	try {
		resolveBackupRootOrRefuse('/nonexistent/tree/master_dedalo', {
			backupRoot,
			writableRootsManifest: manifest,
		});
		return null;
	} catch (error) {
		return String((error as Error).message);
	}
}

describe('the code-backup root the swap uses is the one the supervisor reads (RCX-070)', () => {
	const rendered = writableRootsManifest(PATHS, ANSWERS, STAMP);
	const parsed = parseWritableRootsManifest(rendered);

	test('(a) the manifest names the root both supervisor drop-ins pin', () => {
		if (typeof parsed === 'string') throw new Error(parsed);
		const pins = [
			...pinnedRoots(rollbackDropin(PATHS, STAMP)),
			...pinnedRoots(watchdogDropin(PATHS, STAMP)),
		];
		expect(pins.length).toBe(3); // rollback condition + start, watchdog
		expect(new Set(pins)).toEqual(new Set([parsed.code_backup_root as string]));
	});

	test('(b) another root is refused before the swap; the pinned one resolves', () => {
		if (typeof parsed === 'string') throw new Error(parsed);
		const manifest = manifestFile('current.json', rendered);
		const pinned = parsed.code_backup_root as string;
		expect(refusalOf(pinned, manifest)).toBeNull();
		const moved = refusalOf('/home/ded_museo/code_backups', manifest);
		expect(moved).toContain('not the one this instance');
		expect(moved).toContain(pinned);
		// a trailing slash or a dot segment is the same directory, not a move
		expect(refusalOf(`${pinned}/`, manifest)).toBeNull();
	});

	test('(c) a manifest predating code_backup_root pins the layout root', () => {
		const old = JSON.parse(rendered) as Record<string, unknown>;
		old.code_backup_root = undefined; // JSON.stringify omits it: the manifest has no key
		const manifest = manifestFile('old.json', JSON.stringify(old));
		const layout = join(projectRoot, '..', 'backups', 'code');
		expect(supervisorBackupRootRefusal(layout, manifest)).toBeNull();
		expect(supervisorBackupRootRefusal('/elsewhere/code', manifest)).toContain(layout);
		// unreadable or malformed: the layout root too (fail closed, never "no pin")
		expect(supervisorBackupRootRefusal('/elsewhere/code', join(scratch, 'absent.json'))).toContain(
			layout,
		);
		expect(supervisorBackupRootRefusal('/elsewhere/code', manifestFile('bad.json', '{'))).toContain(
			layout,
		);
	});

	test('(d) no manifest, root DECLARED (launcher process env / harness seam): nothing here pins it', () => {
		expect(supervisorBackupRootRefusal('/anywhere', '', true)).toBeNull();
		// the seam hands the root in: the harness owns both sides
		expect(refusalOf('/anywhere/code', '')).toBeNull();
	});

	/**
	 * RCY-121 — the single-unit set (deploy/dedalo-ts-rollback.service +
	 * dedalo-ts-watchdog.service, no manifest) pins `--backup-root
	 * <instance>/backups/code` too, which outranks any .env. A
	 * DEDALO_BACKUP_PATH from ../private/.env alone moved the swap's root away
	 * from it, silently: no refusal, no rollback.
	 */
	test('(e) no manifest, root NOT declared (a .env value): the shipped units pin the layout root (RCY-121)', () => {
		const layout = join(projectRoot, '..', 'backups', 'code');
		const unread = supervisorBackupRootRefusal('/srv/elsewhere/code', '', false);
		expect(unread).toContain('not the one this instance');
		expect(unread).toContain(layout);
		expect(supervisorBackupRootRefusal(layout, '', false)).toBeNull();
		expect(supervisorBackupRootRefusal(`${layout}/`, undefined, false)).toBeNull();
	});

	test('(e) the default declaration is the PROCESS environment, never ../private/.env', () => {
		const saved = process.env.DEDALO_BACKUP_PATH;
		try {
			delete process.env.DEDALO_BACKUP_PATH;
			expect(swapLocationOf('/t/tree', '/srv/x', { writableRootsManifest: '' }).rootDeclared).toBe(
				false,
			);
			expect(supervisorBackupRootRefusal('/srv/elsewhere/code', '')).not.toBeNull();
			process.env.DEDALO_BACKUP_PATH = '/srv/elsewhere/code';
			expect(swapLocationOf('/t/tree', '/srv/x', { writableRootsManifest: '' }).rootDeclared).toBe(
				true,
			);
			expect(supervisorBackupRootRefusal('/srv/elsewhere/code', '')).toBeNull();
		} finally {
			if (saved === undefined) delete process.env.DEDALO_BACKUP_PATH;
			else process.env.DEDALO_BACKUP_PATH = saved;
		}
	});

	test('a code_backup_root that is not absolute makes the manifest malformed', () => {
		const bad = { ...(JSON.parse(rendered) as Record<string, unknown>), code_backup_root: 'rel' };
		expect(parseWritableRootsManifest(JSON.stringify(bad))).toBe(
			'code_backup_root is not an absolute path',
		);
	});
});

/**
 * RDA-077 — the swap renames the tree into the backup root. `/dev` is a real other
 * filesystem on every host the suite runs on, so no device is faked.
 */
describe('a backup root on another filesystem is refused before anything runs (RDA-077)', () => {
	const instance = join(scratch, 'one_filesystem');
	const tree = join(instance, 'dedalo');
	mkdirSync(tree, { recursive: true });
	const preconditions = (backupRoot: string): string => {
		try {
			return assertSwapPreconditions(tree, {
				backupRoot,
				writableRootsManifest: '',
				channel: 'tree_swap',
			});
		} catch (error) {
			return String((error as Error).message);
		}
	};

	test('the pre-download battery refuses it, whether the folder exists or not', () => {
		expect(statSync('/dev').dev).not.toBe(statSync(tree).dev);
		for (const root of ['/dev', '/dev/zz_absent/code']) {
			const refusal = preconditions(root);
			expect(refusal).toContain('is on another filesystem than the code tree');
			expect(refusal).toContain('copy them there');
		}
	});

	test('control: a root on the tree filesystem, absent yet, passes', () => {
		const root = join(instance, 'backups', 'code');
		expect(preconditions(root)).toBe(root);
	});

	test('no location refusal sends the operator to a mount the swap refuses', () => {
		const elsewhere = supervisorBackupRootRefusal('/srv/elsewhere/code', '', false);
		expect(elsewhere).toContain('no other storage mounted there');
		expect(elsewhere).not.toMatch(/mount (it|that|writable)/);
	});
});

/**
 * RCY-321 — the unwritable-backup-root refusal's remedy FOLLOWS THE PIN. Where
 * the supervisor units name the root, moving DEDALO_BACKUP_PATH is itself
 * refused (above), so the only remedy offered is the pinned folder's ownership.
 */
describe.skipIf(AS_ROOT)('the unwritable backup-root remedy follows the pin (RCY-321)', () => {
	const instance = join(scratch, 'instance');
	const tree = join(instance, 'dedalo');
	const pinnedRoot = join(instance, 'backups', 'code');
	mkdirSync(tree, { recursive: true });
	mkdirSync(pinnedRoot, { recursive: true });
	const writable = SWAP_LOCATION_REFUSALS.find((entry) => entry.id === 'swap_dirs_writable');
	if (writable === undefined) throw new Error('swap_dirs_writable left the table');

	function remedyFor(manifestPath: string, rootDeclared: boolean): string | null {
		chmodSync(pinnedRoot, 0o555);
		try {
			return (writable as SwapLocationRefusal).refusal({
				targetRoot: tree,
				backupRoot: pinnedRoot,
				manifestPath,
				rootDeclared,
			});
		} finally {
			chmodSync(pinnedRoot, 0o755);
		}
	}

	test('pinned (installer manifest): only the ownership remedy, never "set DEDALO_BACKUP_PATH"', () => {
		const pinned = { ...(JSON.parse(writableRootsManifest(PATHS, ANSWERS, STAMP)) as object) };
		const manifest = manifestFile(
			'pinned_here.json',
			JSON.stringify({ ...pinned, code_backup_root: pinnedRoot }),
		);
		const message = remedyFor(manifest, false);
		expect(message).toContain(`cannot write the code-backup root ${pinnedRoot}`);
		expect(message).toContain('DEDALO_BACKUP_PATH cannot move it');
		expect(message).not.toContain('set DEDALO_BACKUP_PATH');
		expect(message).not.toContain('point DEDALO_BACKUP_PATH');
		// following the remedy is not refused by the pin check (same root)
		expect(supervisorBackupRootRefusal(pinnedRoot, manifest)).toBeNull();
	});

	test('no manifest, root not declared (single-unit set): same — the layout pin', () => {
		expect(remedyFor('', false)).toContain('DEDALO_BACKUP_PATH cannot move it');
	});

	test('nothing here pins it (declared): the remedy names BOTH ends — env and the units', () => {
		const message = remedyFor('', true);
		expect(message).toContain('--backup-root');
		expect(message).toContain('DEDALO_BACKUP_PATH');
	});

	test('control: a writable pinned root raises nothing', () => {
		expect(
			(writable as SwapLocationRefusal).refusal({
				targetRoot: tree,
				backupRoot: pinnedRoot,
				manifestPath: '',
				rootDeclared: false,
			}),
		).toBeNull();
	});
});
