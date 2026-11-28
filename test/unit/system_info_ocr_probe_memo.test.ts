/**
 * RCD-39 gate: the `tesseract --list-langs` probe behind get_system_info (and the
 * upload OCR door) is SINGLE-FLIGHT + TTL-memoized per binary path. Before the
 * fix every authenticated get_system_info call forked its own un-niced tesseract:
 * N parallel calls = N processes. Each scratch binary appends one line to its own
 * counter file per spawn, so the gate counts real forks, not calls.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSystemInfo } from '../../src/core/api/handlers/system_info.ts';
import {
	installedTesseractModels,
	TESSERACT_LIST_LANGS_TTL_MS,
} from '../../src/core/media/engine/ocr_langs.ts';

const scratch = mkdtempSync(join(tmpdir(), 'dd-ocr-probe-memo-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A counting stand-in: each spawn appends a line to `<name>.count`, sleeps, prints `stdout`, exits `code`. */
function countingTesseract(
	name: string,
	stdout: string,
	code = 0,
): { path: string; spawns: () => number } {
	const path = join(scratch, name);
	const counter = join(scratch, `${name}.count`);
	writeFileSync(
		path,
		`#!/bin/sh\necho x >> '${counter}'\nsleep 0.2\nprintf '%s' '${stdout}'\nexit ${code}\n`,
	);
	chmodSync(path, 0o755);
	const spawns = () =>
		existsSync(counter) ? readFileSync(counter, 'utf8').split('\n').filter(Boolean).length : 0;
	return { path, spawns };
}

function scratchOcrmypdf(): string {
	const path = join(scratch, 'ocrmypdf');
	writeFileSync(path, '#!/bin/sh\nexit 0\n');
	chmodSync(path, 0o755);
	return path;
}

const LIST = 'List of available languages (3):\neng\nosd\nspa\n';

describe('RCD-39: tesseract --list-langs probe is single-flight + TTL-memoized', () => {
	const ocrmypdfPath = scratchOcrmypdf();

	test('50 parallel get_system_info builds fork ONE tesseract, all answer the same langs', async () => {
		const bin = countingTesseract('tess_parallel', LIST);
		const sources = {
			ocrmypdfPath,
			tesseractPath: bin.path,
			applicationLangs: ['lg-spa', 'lg-eng', 'lg-cat'],
		};
		const answers = await Promise.all(Array.from({ length: 50 }, () => buildSystemInfo(sources)));
		expect(bin.spawns()).toBe(1);
		for (const info of answers) expect(info.pdf_ocr_langs).toEqual(['lg-spa', 'lg-eng']);
	});

	test('a later call inside the TTL reuses the answer; past the TTL it re-probes once', async () => {
		const bin = countingTesseract('tess_ttl', LIST);
		const t0 = 1_000_000;
		expect([...(await installedTesseractModels(bin.path, t0))].sort()).toEqual([
			'eng',
			'osd',
			'spa',
		]);
		await installedTesseractModels(bin.path, t0 + TESSERACT_LIST_LANGS_TTL_MS - 1);
		expect(bin.spawns()).toBe(1);
		const after = await Promise.all([
			installedTesseractModels(bin.path, t0 + TESSERACT_LIST_LANGS_TTL_MS + 1),
			installedTesseractModels(bin.path, t0 + TESSERACT_LIST_LANGS_TTL_MS + 2),
		]);
		expect(bin.spawns()).toBe(2);
		for (const models of after) expect(models.has('spa')).toBe(true);
	});

	test('the TTL is bounded (a language pack installed later is seen within a minute)', () => {
		expect(TESSERACT_LIST_LANGS_TTL_MS).toBeGreaterThan(0);
		expect(TESSERACT_LIST_LANGS_TTL_MS).toBeLessThanOrEqual(60_000);
	});

	test('a failing binary is coalesced too (a broken install cannot fork per call)', async () => {
		const bin = countingTesseract('tess_fail', '', 1);
		const answers = await Promise.all(
			Array.from({ length: 20 }, () => installedTesseractModels(bin.path)),
		);
		expect(bin.spawns()).toBe(1);
		for (const models of answers) expect(models.size).toBe(0);
		// and a LATER call inside the TTL reuses the failed answer (no per-call fork after settle)
		expect((await installedTesseractModels(bin.path)).size).toBe(0);
		expect(bin.spawns()).toBe(1);
	});

	test('the memo is keyed by binary path: another binary is never answered from it', async () => {
		// ONE slot (the path is config, one value per process): a different path
		// replaces it, so returning to the first path re-probes rather than lying.
		const a = countingTesseract('tess_key_a', 'eng\n');
		const b = countingTesseract('tess_key_b', 'spa\n');
		expect([...(await installedTesseractModels(a.path))]).toEqual(['eng']);
		expect([...(await installedTesseractModels(b.path))]).toEqual(['spa']);
		expect([...(await installedTesseractModels(a.path))]).toEqual(['eng']);
		expect(b.spawns()).toBe(1);
		expect(a.spawns()).toBe(2);
	});

	test('each caller gets its own Set: mutating one answer never poisons the memo', async () => {
		const bin = countingTesseract('tess_copy', LIST);
		const first = await installedTesseractModels(bin.path);
		first.delete('spa');
		first.add('poison');
		const second = await installedTesseractModels(bin.path);
		expect([...second].sort()).toEqual(['eng', 'osd', 'spa']);
		expect(bin.spawns()).toBe(1);
	});

	test('a REJECTED spawn answers the empty set, never a memoized rejection', async () => {
		// Executable mode bit, missing interpreter: Bun.spawn throws ENOENT (posix_spawn),
		// the shape of a binary replaced mid package-upgrade. Before the fix the memo held
		// the rejected promise and every caller inside the TTL threw.
		const path = join(scratch, 'tess_reject');
		writeFileSync(path, '#!/nonexistent/zz_ocr_probe_interp\n');
		chmodSync(path, 0o755);
		const answers = await Promise.all(
			Array.from({ length: 5 }, () =>
				buildSystemInfo({ ocrmypdfPath, tesseractPath: path, applicationLangs: ['lg-spa'] }),
			),
		);
		for (const info of answers) expect(info.pdf_ocr_langs).toEqual([]);
		expect((await installedTesseractModels(path)).size).toBe(0);
	});

	test('a clock that steps BACK expires the memo (the bound is never stretched)', async () => {
		const bin = countingTesseract('tess_clock_back', LIST);
		const t0 = 5_000_000;
		await installedTesseractModels(bin.path, t0);
		expect(bin.spawns()).toBe(1);
		await installedTesseractModels(bin.path, t0 - 1_000);
		expect(bin.spawns()).toBe(2);
	});

	test('the default clock is monotonic, not the wall clock', async () => {
		// A probe stamped at wall-clock time, then a default-clock call: on the wall clock
		// that is ~0 ms later (reused); on performance.now it is "before" (re-probed).
		const bin = countingTesseract('tess_clock_default', LIST);
		await installedTesseractModels(bin.path, Date.now());
		await installedTesseractModels(bin.path);
		expect(bin.spawns()).toBe(2);
	});
});
