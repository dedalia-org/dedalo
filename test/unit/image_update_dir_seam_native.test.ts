/**
 * A SUITE GATE NEVER READS THE INSTALLATION'S IMAGE-UPDATE CHANNEL (C8 review F10/F11).
 *
 * The panel's request door, the image block and the claim CLI default to
 * `<private>/image_update` (image_update_channel.ts imageUpdateDir). Gates that
 * take the production default — transform_run_native, update_engine,
 * widget_request_native — read the installation's channel: a real pending
 * request or a live host heartbeat changed their verdict, and a gate could
 * answer a real request. The test preload (test/preload/session_db.ts) now
 * points the default at the run's own scratch dir through the test seam
 * DEDALO_IMAGE_UPDATE_DIR (process environment only). Legs:
 *
 *  (a) in this run the default resolves to the preload's dir, outside the
 *      private directory;
 *  (b) OUTCOME, in a child with its own private dir holding a planted request:
 *      the seam set → the default sees no request; the control without the seam
 *      → the same default reads the planted one (the seam is what hides it).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { privateDir, processEnvValue } from '../../src/config/env.ts';
import { imageUpdateDir, REQUEST_FILE } from '../../src/core/update/image_update_channel.ts';

const SCRATCH = mkdtempSync(join(tmpdir(), 'dd_iud_'));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

const CHANNEL = join(
	import.meta.dir,
	'..',
	'..',
	'src',
	'core',
	'update',
	'image_update_channel.ts',
);

/** Is `path` inside `root` (or root itself)? */
function inside(path: string, root: string): boolean {
	const rel = relative(resolve(root), resolve(path));
	return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}

describe('the image-update channel default is the suite run’s own dir', () => {
	test('(a) the preload armed the seam: the default is its dir, never under the private directory', () => {
		const armed = processEnvValue('DEDALO_IMAGE_UPDATE_DIR');
		expect(armed, 'test/preload/session_db.ts must set DEDALO_IMAGE_UPDATE_DIR').toBeDefined();
		expect(imageUpdateDir()).toBe(armed as string);
		expect(inside(imageUpdateDir(), privateDir)).toBe(false);
		// an explicit dir (the CLI's --dir, a gate's scratch) still wins
		expect(imageUpdateDir(join(SCRATCH, 'explicit'))).toBe(join(SCRATCH, 'explicit'));
	});

	/** requestOutstanding() with the production default, in a child whose private dir is `privateRoot`. */
	function childSeesRequest(privateRoot: string, seamDir: string | undefined): boolean {
		// The seam key is left OUT (never `undefined`, which a spawn env may stringify).
		const { DEDALO_IMAGE_UPDATE_DIR: _inherited, ...inherited } = process.env;
		const env: Record<string, string | undefined> = {
			...inherited,
			DEDALO_PRIVATE_DIR: privateRoot,
			...(seamDir === undefined ? {} : { DEDALO_IMAGE_UPDATE_DIR: seamDir }),
		};
		const run = Bun.spawnSync(
			[
				process.execPath,
				'-e',
				`const { requestOutstanding } = await import(${JSON.stringify(CHANNEL)}); console.log(requestOutstanding() ? 'seen' : 'none');`,
			],
			{ env, stdout: 'pipe', stderr: 'pipe' },
		);
		expect(run.exitCode, run.stderr.toString()).toBe(0);
		return run.stdout.toString().trim() === 'seen';
	}

	test('(b) a request planted in a private dir is invisible through the seam; the control reads it', () => {
		const privateRoot = join(SCRATCH, 'private');
		mkdirSync(join(privateRoot, 'image_update'), { recursive: true });
		writeFileSync(join(privateRoot, 'image_update', REQUEST_FILE), '{}');
		const seamDir = join(SCRATCH, 'suite_image_update');
		expect(childSeesRequest(privateRoot, seamDir)).toBe(false);
		// control: without the seam the SAME production default reads the planted request
		expect(childSeesRequest(privateRoot, undefined)).toBe(true);
		// an EMPTY seam is unset: the production default, never '' (cwd-relative files)
		expect(childSeesRequest(privateRoot, '')).toBe(true);
	});
});
