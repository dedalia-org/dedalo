/**
 * P3-28 — an unpublish whose files are gone but whose DIRECTORY FSYNC failed has its own
 * outcome, never "unlink failed" (diffusion_delete.ts unlinkPublishedFiles).
 *
 * Before the fix the fsync ran inside the same catch as the unlink: an EIO from the
 * directory fsync answered `pending: 'published-file unlink failed (see log)'` — the
 * operator was told the file was still there when it was gone — and the retry, finding
 * nothing left to unlink, answered 'unpublished' WITHOUT fsyncing, so the earlier unlink was
 * never made durable.
 *
 * SITUATION. The element identity is injected (spyOn the diffusion_map door the delete side
 * reads); one published file in a MARKED scratch media root; the directory fsync is made to
 * throw EIO (spyOn core/files/durable.ts fsyncDirectory — the real call, not a stub of the
 * door under test).
 *
 * ASSERTED: (1) with the fsync failing, the file is gone and the outcome is pending with
 * DIRECTORY_FSYNC_FAILED; (2) the retry (fsync healthy) finds nothing to unlink, FSYNCS THE
 * DIRECTORY anyway, and only then answers 'unpublished'.
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	__test as diffusionDeleteTest,
	unlinkPublishedFiles,
} from '../../src/core/diffusion_bridge/diffusion_delete.ts';
import * as diffusionMap from '../../src/core/diffusion_bridge/diffusion_map.ts';
import * as durable from '../../src/core/files/durable.ts';
import { scratchMediaRoot } from '../helpers/media_scratch_root.ts';

const SECTION = 'zzfsyncdir1';
const ELEMENT = 'zzfsyncdir9';

describe('P3-28: a failed directory fsync is its own outcome', () => {
	const ROOT = scratchMediaRoot('ts_unlink_fsync');
	const dir = join(ROOT, 'xml', 'testsvc');
	const published = join(dir, `${SECTION}_7.xml`);
	const spies: ReturnType<typeof spyOn>[] = [];

	beforeAll(() => {
		spies.push(
			spyOn(diffusionMap, 'getElementIdentity').mockResolvedValue({
				tipo: ELEMENT,
				realTipo: null,
				properties: { diffusion: { type: 'xml', service_name: 'testsvc' } },
			}),
			spyOn(console, 'error').mockImplementation(() => {}),
		);
		mkdirSync(dir, { recursive: true });
		writeFileSync(published, 'x');
	});
	afterEach(() => {
		while (spies.length > 2) spies.pop()?.mockRestore();
	});
	afterAll(() => {
		for (const spy of spies) spy.mockRestore();
		rmSync(ROOT, { recursive: true, force: true });
	});

	test('the fsync fails after the unlink: pending with its own reason', async () => {
		const fsync = spyOn(durable, 'fsyncDirectory').mockImplementation(() => {
			throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
		});
		spies.push(fsync);
		const outcome = await unlinkPublishedFiles(ELEMENT, 'xml', SECTION, 7, ROOT);
		expect(fsync).toHaveBeenCalledWith(dir);
		expect(existsSync(published)).toBe(false);
		expect(outcome).toEqual({
			kind: 'pending',
			reason: diffusionDeleteTest.DIRECTORY_FSYNC_FAILED,
		});
	});

	test('the retry fsyncs the directory before it confirms', async () => {
		// Its own situation: the file is already gone (an earlier unlink whose fsync failed),
		// the directory stays — whatever the previous leg left behind.
		rmSync(published, { force: true });
		mkdirSync(dir, { recursive: true });
		expect(existsSync(published)).toBe(false);
		const fsync = spyOn(durable, 'fsyncDirectory');
		spies.push(fsync);
		const outcome = await unlinkPublishedFiles(ELEMENT, 'xml', SECTION, 7, ROOT);
		expect(fsync).toHaveBeenCalledWith(dir);
		expect(outcome).toEqual({ kind: 'unpublished' });
	});
});
