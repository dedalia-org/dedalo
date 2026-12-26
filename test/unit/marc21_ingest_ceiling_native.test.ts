/**
 * RCD-23 gate: a MARC21 import run reads a BOUNDED number of bytes.
 *
 * Before: import_files read every staged `.mrc` whole (`Bun.file().arrayBuffer()`,
 * no stat — a 2 GB upload was buffered as 2 GB) and held the parsed records of
 * EVERY file of the batch in one array before writing anything, with no bound on
 * the file count. The CSV (T1-S18) and Zotero (C51) doors were capped at
 * CSV_INGEST_MAX_BYTES; MARC was not.
 *
 * The law now: one run reads at most MARC21_BATCH_MAX_BYTES (the CSV ceiling)
 * IN TOTAL, counted in bytes on disk over every `.mrc` entry the run would read
 * (an entry listed twice is read twice, so it counts twice; a non-`.mrc` entry
 * is never read, so it never counts). A batch over it is REFUSED before a byte
 * is read or a record written; the read itself goes through the bounded ingest
 * door with the batch's remaining budget.
 *
 * The oversized fixtures are SPARSE files of NULs (no disk cost). A door that
 * READ one would answer a parse error ("record 0: …") in an ok report — so a
 * refusal that carries the size sentence proves the stat came first, and the
 * at-the-limit control proves files under the bound are still read.
 *
 * Scratch surfaces only: a disposable user's staging dir under the suite media
 * root and the scratch dd996 config (tool_config_fixture), both swept. No record
 * is written: NUL files parse to no records.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import type { ToolResponse } from '../../src/core/tools/module.ts';
import {
	MARC21_BATCH_MAX_BYTES,
	readMarcBatch,
} from '../../tools/tool_import_marc21/server/index.ts';
import { mustGet } from '../helpers/assert.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { installScratchToolConfig } from '../helpers/tool_config_fixture.ts';

const SCRATCH_USER = 987682;
const KEY_DIR = 'marc_ceiling';
const LIMIT = MARC21_BATCH_MAX_BYTES;
const HALF = Math.floor(LIMIT / 2);
const LIMIT_MB = `${Math.round(LIMIT / 1024 / 1024)} MB`;
const stagingRoot = resolve(
	config.media.rootPath ?? '',
	config.media.upload.tmpSubdir,
	String(SCRATCH_USER),
);
const stagedDir = resolve(stagingRoot, KEY_DIR);

/** A test3 map (the code component test162, a title into test52). */
const serverConfig = {
	main: [{ name: 'field_to_section_id', value: { field: '907', subfield: 'a' } }],
	map: [
		{ info: 'Title', field: '245', subfield: 'a', tipo: 'test52' },
		{
			info: 'Control number',
			name: 'id',
			field: '907',
			subfield: 'a',
			tipo: 'test162',
			ddo_map: [{ tipo: 'test162', section_tipo: 'test3' }],
		},
	],
};

/**
 * A report line's label: a sentence as written; a REPORT ISSUE (P2-23) by the item it
 * names (a malformed record: `<file>: record <n>`, its refusal sentence beside it).
 */
function entryLabel(entry: unknown): string {
	if (typeof entry === 'string') return entry;
	return String((entry as { subject?: unknown }).subject);
}

/** The line of a file that was read and holds no record (NUL filler only). */
const noRecord = (name: string): string => `${name}: not imported — it holds no MARC21 record`;

/** A sparse file of `size` NUL bytes. */
function sparse(name: string, size: number): void {
	const path = resolve(stagedDir, name);
	writeFileSync(path, '');
	truncateSync(path, size);
}

async function run(names: string[]): Promise<ToolResponse> {
	const loaded = await getLoadedTool('tool_import_marc21');
	return mustGet(loaded?.module.apiActions.import_files, 'import_files').handler({
		principal: await resolvePrincipal(-1),
		userId: SCRATCH_USER,
		background: false,
		options: {
			section_tipo: 'test3',
			tool_config: { ddo_map: [] },
			files_data: names.map((name) => ({ name })),
			key_dir: KEY_DIR,
		},
	});
}

let teardownConfig: () => Promise<void> = async () => {};

beforeAll(async () => {
	teardownConfig = await installScratchToolConfig('tool_import_marc21', serverConfig);
	rmSync(stagingRoot, { recursive: true, force: true });
	mkdirSync(stagedDir, { recursive: true });
	sparse('big.mrc', LIMIT + 1);
	sparse('big.txt', LIMIT + 1);
	sparse('half_a.mrc', HALF);
	sparse('half_b.mrc', LIMIT - HALF);
	sparse('half_plus.mrc', LIMIT - HALF + 1);
	sparse('small.mrc', 64);
});

afterAll(async () => {
	await teardownConfig();
	rmSync(stagingRoot, { recursive: true, force: true });
});

describe('MARC21 import: the batch byte ceiling (RCD-23)', () => {
	test('A one file over the ceiling is refused by its size, before it is read', async () => {
		const refusal = await refusalOf(run(['big.mrc']));
		expect(refusal.code).toBe('media.too_large');
		const sentence = refusal.publicMessage ?? '';
		expect(sentence).toContain('big.mrc');
		expect(sentence).toContain(String(LIMIT + 1));
		expect(sentence).toContain(LIMIT_MB);
		expect(sentence).not.toContain('record 0');
	});

	test('B files each under the ceiling but over it TOGETHER: the batch is refused, naming the total', async () => {
		const refusal = await refusalOf(run(['half_a.mrc', 'half_plus.mrc']));
		expect(refusal.code).toBe('media.too_large');
		const sentence = refusal.publicMessage ?? '';
		expect(sentence).toContain(`${LIMIT + 1} bytes in 2 files`);
		expect(sentence).toContain(LIMIT_MB);
		expect(sentence).not.toContain('record 0');
	});

	test('C a batch of exactly the ceiling is read (the bound is inclusive)', async () => {
		const res = (await run(['half_a.mrc', 'half_b.mrc'])) as {
			ok: boolean;
			data: { errors: unknown[]; created: number; updated: number };
		};
		expect(res.ok).toBe(true);
		// Read and parsed: each NUL file is filler with no record in it, reported per file.
		expect(res.data.errors.some((e) => e === noRecord('half_a.mrc'))).toBe(true);
		expect(res.data.errors.some((e) => e === noRecord('half_b.mrc'))).toBe(true);
		expect(res.data.created + res.data.updated).toBe(0);
	});

	test('D an entry listed twice is read twice, so it counts twice', async () => {
		const refusal = await refusalOf(run(['half_plus.mrc', 'half_plus.mrc']));
		expect(refusal.code).toBe('media.too_large');
		expect(refusal.publicMessage ?? '').toContain(`${2 * (LIMIT - HALF + 1)} bytes in 2 files`);
	});

	test('E a non-.mrc entry is never read, so it never counts', async () => {
		const res = (await run(['big.txt', 'small.mrc'])) as {
			ok: boolean;
			data: { errors: unknown[] };
		};
		expect(res.ok).toBe(true);
		expect(res.data.errors.some((e) => e === noRecord('small.mrc'))).toBe(true);
	});

	test('H more than 64 .mrc files are refused with the count and the remedy; other files do not count (RDA-1114)', async () => {
		const mrc = (count: number) => Array.from({ length: count }, (_, i) => `n${i}.mrc`);
		const refusal = await refusalOf(run(mrc(65)));
		expect(refusal.code).toBe('request.invalid_options');
		expect(refusal.publicMessage).toBe(
			'This import holds 65 .mrc files; one import reads at most 64. Import them in smaller batches',
		);
		const res = (await run([...mrc(64), 'stray_a.pdf', 'stray_b.txt'])) as {
			ok: boolean;
			data: { errors: unknown[] };
		};
		expect(res.ok).toBe(true);
		expect(res.data.errors).toContain('stray_a.pdf: not imported — only .mrc files are read');
	});

	test('F a missing entry is a per-file error and does not count', async () => {
		const res = (await run(['absent.mrc', 'half_a.mrc', 'half_b.mrc'])) as {
			ok: boolean;
			data: { errors: unknown[] };
		};
		expect(res.ok).toBe(true);
		expect(res.data.errors).toContain('absent.mrc: staged file not found');
	});

	/**
	 * The pre-check measures; the bounded door is the GUARD. A file that grew
	 * between the measure and the read (a copy still being written) is refused
	 * by the door as a per-file error, never buffered whole — and the door's
	 * bound is what the BATCH has left, not a fresh ceiling per file.
	 */
	test('G a file larger on disk than when measured is refused by the door, within the remaining budget', async () => {
		const at = (name: string): string => resolve(stagedDir, name);
		const grownErrors: string[] = [];
		const grown = await readMarcBatch(
			[{ name: 'grown.mrc', path: at('big.mrc'), size: 64 }],
			[],
			undefined,
			grownErrors,
		);
		expect(grown).toEqual([]);
		expect(grownErrors).toHaveLength(1);
		expect(grownErrors[0]).toContain('grown.mrc: the file is too large to import');
		// half_a spends HALF; half_plus is LIMIT - HALF + 1 on disk, one byte over
		// what is left, though it was "measured" small.
		const budgetErrors: Parameters<typeof readMarcBatch>[3] = [];
		await readMarcBatch(
			[
				{ name: 'half_a.mrc', path: at('half_a.mrc'), size: HALF },
				{ name: 'half_plus.mrc', path: at('half_plus.mrc'), size: 1 },
			],
			[],
			undefined,
			budgetErrors,
		);
		expect(budgetErrors.some((e) => e === noRecord('half_a.mrc'))).toBe(true);
		expect(
			budgetErrors.some((e) => entryLabel(e).startsWith('half_plus.mrc: the file is too large')),
		).toBe(true);
	});
});
