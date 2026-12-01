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
 *  (d) no manifest (docker, a hand-made host): nothing pins a root, no refusal.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectRoot } from '../../src/config/env.ts';
import { parseWritableRootsManifest } from '../../src/config/writable_roots.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import {
	dropinStamp,
	rollbackDropin,
	watchdogDropin,
	writableRootsManifest,
} from '../../src/core/install/host/systemd/render.ts';
import type { InstallAnswers } from '../../src/core/install/install_plan.ts';
import {
	resolveBackupRootOrRefuse,
	supervisorBackupRootRefusal,
} from '../../src/core/update/code_update.ts';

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

	test('(d) no manifest named: nothing pins the root', () => {
		expect(supervisorBackupRootRefusal('/anywhere', '')).toBeNull();
		expect(refusalOf('/anywhere/code', '')).toBeNull();
	});

	test('a code_backup_root that is not absolute makes the manifest malformed', () => {
		const bad = { ...(JSON.parse(rendered) as Record<string, unknown>), code_backup_root: 'rel' };
		expect(parseWritableRootsManifest(JSON.stringify(bad))).toBe(
			'code_backup_root is not an absolute path',
		);
	});
});
