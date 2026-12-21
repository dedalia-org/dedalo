/**
 * RCD-49 gate: a Zotero import run reads a BOUNDED number of bytes.
 *
 * Before: each staged CSL-JSON export was capped at CSV_INGEST_MAX_BYTES (C51),
 * but the batch was not — every export of `files_data` was read, parsed and its
 * items held in ONE `batch.mapped` before the first write (the whole-batch key
 * lookup needs the set), so N exports of 60 MB held N × 60 MB.
 *
 * The law now: one run reads at most ZOTERO_BATCH_MAX_BYTES (the CSV ceiling)
 * IN TOTAL, counted in bytes on disk over every `.json` export the run would
 * read (an entry listed twice is read twice, so it counts twice; a non-`.json`
 * entry — an attachment — is never buffered as an export, so it never counts;
 * an export over the ceiling ON ITS OWN stays the C51 per-file error and is
 * never read, so it never counts). A batch over it is REFUSED before a byte is
 * read or a record written; the read itself goes through the bounded ingest door
 * with the batch's remaining budget.
 *
 * The oversized fixtures are SPARSE files of NULs (no disk cost). A door that
 * READ one would answer a per-file parse error in an ok report — so a refusal
 * that carries the batch sentence proves the stat came first, and the
 * at-the-limit control proves exports under the bound are still read.
 *
 * Scratch surfaces only: a disposable user's staging dir under the suite media
 * root and the scratch dd996 config (tool_config_fixture), both swept. No record
 * is written: NUL files parse to no items.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolResponse } from '../../src/core/tools/module.ts';
import { readZoteroConfig } from '../../src/core/tools/zotero_map.ts';
import {
	readStagedExports,
	ZOTERO_BATCH_MAX_BYTES,
} from '../../tools/tool_import_zotero/server/index.ts';
import { mustGet } from '../helpers/assert.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { installScratchToolConfig } from '../helpers/tool_config_fixture.ts';

const SCRATCH_USER = 987684;
const KEY_DIR = 'zotero_ceiling';
const LIMIT = ZOTERO_BATCH_MAX_BYTES;
const HALF = Math.floor(LIMIT / 2);
const LIMIT_MB = `${Math.round(LIMIT / 1024 / 1024)} MB`;
const stagingRoot = resolve(
	config.media.rootPath ?? '',
	config.media.upload.tmpSubdir,
	String(SCRATCH_USER),
);
const stagedDir = resolve(stagingRoot, KEY_DIR);

/** A minimal test3 map: the key into test162, the title into test52. */
const SERVER_CONFIG = {
	map: [
		{ name: 'id', ddo_map: [{ tipo: 'test162', section_tipo: 'test3' }] },
		{ name: 'title', ddo_map: [{ tipo: 'test52', section_tipo: 'test3' }] },
	],
	main: [
		{ name: 'section', tipo: 'test3' },
		{ name: 'field_to_section_id', value: 'call-number' },
	],
};

interface Report {
	created: number;
	updated: number;
	errors: string[];
}

/** A sparse file of `size` NUL bytes. */
function sparse(name: string, size: number): void {
	const path = resolve(stagedDir, name);
	writeFileSync(path, '');
	truncateSync(path, size);
}

async function run(names: string[]): Promise<ToolResponse> {
	const loaded = await getLoadedTool('tool_import_zotero');
	return mustGet(loaded?.module.apiActions.import_files, 'import_files').handler({
		principal: await resolvePrincipal(-1),
		userId: SCRATCH_USER,
		background: false,
		options: {
			section_tipo: 'test3',
			tool_config: { ddo_map: [] },
			files_data: names.map((name) => ({ name, tmp_name: name })),
			key_dir: KEY_DIR,
		},
	});
}

async function report(names: string[]): Promise<Report> {
	const res = (await run(names)) as { ok: boolean; data: Report };
	expect(res.ok).toBe(true);
	return res.data;
}

/** The export was READ: its per-file line is a parse/decode error, never the size sentence. */
/** A batch's report lines that are SENTENCES (an issue entry is an object — P2-23). */
function sentences(errors: readonly unknown[]): string[] {
	return errors.filter((e): e is string => typeof e === 'string');
}

function wasRead(errors: readonly unknown[], name: string): boolean {
	return sentences(errors).some((e) => e.startsWith(`${name}: `) && !e.includes('too large'));
}

let teardownConfig: () => Promise<void> = async () => {};

beforeAll(async () => {
	teardownConfig = await installScratchToolConfig('tool_import_zotero', SERVER_CONFIG);
	rmSync(stagingRoot, { recursive: true, force: true });
	mkdirSync(stagedDir, { recursive: true });
	sparse('big.json', LIMIT + 1);
	// An attachment under the ceiling on its own: only the export filter keeps it out of the sum.
	sparse('half.pdf', HALF);
	sparse('half_a.json', HALF);
	sparse('half_b.json', LIMIT - HALF);
	sparse('half_plus.json', LIMIT - HALF + 1);
	sparse('small.json', 64);
});

afterAll(async () => {
	await teardownConfig();
	rmSync(stagingRoot, { recursive: true, force: true });
});

describe('Zotero import: the batch byte ceiling (RCD-49)', () => {
	test('A exports each under the ceiling but over it TOGETHER: the run is refused, naming the total; nothing read, nothing consumed', async () => {
		const refusal = await refusalOf(run(['half_a.json', 'half_plus.json']));
		expect(refusal.code).toBe('media.too_large');
		const sentence = refusal.publicMessage ?? '';
		expect(sentence).toContain(`${LIMIT + 1} bytes in 2 exports`);
		expect(sentence).toContain(LIMIT_MB);
		expect(existsSync(resolve(stagedDir, 'half_a.json'))).toBe(true);
		expect(existsSync(resolve(stagedDir, 'half_plus.json'))).toBe(true);
	});

	test('B a batch of exactly the ceiling is read (the bound is inclusive)', async () => {
		const data = await report(['half_a.json', 'half_b.json']);
		expect(wasRead(data.errors, 'half_a.json')).toBe(true);
		expect(wasRead(data.errors, 'half_b.json')).toBe(true);
		expect(data.created + data.updated).toBe(0);
	});

	test('C an entry listed twice is read twice, so it counts twice', async () => {
		const refusal = await refusalOf(run(['half_plus.json', 'half_plus.json']));
		expect(refusal.code).toBe('media.too_large');
		expect(refusal.publicMessage ?? '').toContain(`${2 * (LIMIT - HALF + 1)} bytes in 2 exports`);
	});

	test('D a non-.json entry (an attachment) is never buffered as an export, so it never counts', async () => {
		const data = await report(['half.pdf', 'half_a.json', 'half_b.json']);
		expect(data.errors.some((e) => e.startsWith('half.pdf: '))).toBe(false);
		expect(wasRead(data.errors, 'half_a.json')).toBe(true);
		expect(wasRead(data.errors, 'half_b.json')).toBe(true);
	});

	test('E an export over the ceiling ON ITS OWN stays the C51 per-file error and does not count', async () => {
		const data = await report(['big.json', 'half_a.json', 'half_b.json']);
		expect(data.errors.some((e) => e.startsWith('big.json: the file is too large'))).toBe(true);
		expect(wasRead(data.errors, 'half_a.json')).toBe(true);
		expect(wasRead(data.errors, 'half_b.json')).toBe(true);
	});

	test('F a missing entry is a per-file error and does not count', async () => {
		const data = await report(['absent.json', 'half_a.json', 'half_b.json']);
		expect(data.errors).toContain('absent.json: staged file not found');
		expect(wasRead(data.errors, 'half_b.json')).toBe(true);
	});

	/**
	 * The pre-check measures; the bounded door is the GUARD. An export that grew
	 * between the measure and the read is refused by the door as a per-file
	 * error, never buffered whole — and the door's bound is what the BATCH has
	 * left, not a fresh ceiling per file.
	 */
	test('G an export larger on disk than when measured is refused by the door, within the remaining budget', async () => {
		const at = (name: string): string => resolve(stagedDir, name);
		const cfg = readZoteroConfig(SERVER_CONFIG);
		const grown = await readStagedExports(
			[{ name: 'grown.json', path: at('big.json'), size: 64 }],
			cfg,
			new Map(),
		);
		expect(grown.mapped).toEqual([]);
		expect(grown.consumed).toEqual([]);
		expect(grown.errors).toHaveLength(1);
		expect(grown.errors[0]).toContain('grown.json: the file is too large to import');
		// Alone, the door's bound IS the ceiling: the stated limit is the real one.
		expect(grown.errors[0]).toContain(`the limit is ${LIMIT / 1024 / 1024} MB`);
		// half_a spends HALF; half_plus is LIMIT - HALF + 1 on disk, one byte over
		// what is left, though it was "measured" small.
		const budget = await readStagedExports(
			[
				{ name: 'half_a.json', path: at('half_a.json'), size: HALF },
				{ name: 'half_plus.json', path: at('half_plus.json'), size: 1 },
			],
			cfg,
			new Map(),
		);
		expect(wasRead(budget.errors, 'half_a.json')).toBe(true);
		// The refusal names the BATCH as the problem — the real ceiling and what
		// was left — never the remainder as the file's limit with "split it" advice.
		const overrun = sentences(budget.errors).filter((e) => e.startsWith('half_plus.json: '));
		expect(overrun).toEqual([
			`half_plus.json: the Zotero batch is too large to import (this export is ${LIMIT - HALF + 1} bytes; ` +
				`${LIMIT - HALF} bytes were left of the ${LIMIT / 1024 / 1024} MB limit for one import). ` +
				'Import the exports in smaller batches.',
		]);
		// An export that grew past the ceiling ON ITS OWN, after the batch spent
		// some: the C51 sentence at the real per-file limit.
		const alone = await readStagedExports(
			[
				{ name: 'half_a.json', path: at('half_a.json'), size: HALF },
				{ name: 'grown.json', path: at('big.json'), size: 1 },
			],
			cfg,
			new Map(),
		);
		const grownAlone = sentences(alone.errors).filter((e) => e.startsWith('grown.json: '));
		expect(grownAlone).toHaveLength(1);
		expect(grownAlone[0]).toContain('grown.json: the file is too large to import');
		expect(grownAlone[0]).toContain(`the limit is ${LIMIT / 1024 / 1024} MB`);
		expect(grownAlone[0]).toContain('Split it into smaller files');
	});
});
