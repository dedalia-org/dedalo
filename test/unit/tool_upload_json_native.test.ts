/**
 * tool_upload on a component_json (feature crawl #8; PHP component_json::add_file +
 * process_uploaded_file): the context carries features.allowed_extensions ['json'] (the
 * tool crashed on open without it), and an uploaded .json REPLACES the value — parsed,
 * saved through the write chokepoint, the staged file deleted. Invalid JSON writes nothing.
 *
 * RCD-16: the read is bounded by JSON_UPLOAD_MAX_BYTES, refused (media.too_large)
 * from a path stat before the file is opened — an oversize file is never buffered.
 *
 * Scratch TLD zzjs (section + component_json + one record); the staged file lives in the
 * suite media root's staging dir.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from '../../src/core/db/postgres.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { buildStructureContext } from '../../src/core/resolve/structure_context.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import {
	JSON_UPLOAD_MAX_BYTES,
	readStagedJsonValue,
} from '../../tools/tool_upload/server/staged_json.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const SITUATION = situation({
	name: 'component_json upload target',
	tld: 'zzjs',
	nodes: [
		{ tipo: 'zzjs1', parent: 'test1', model: 'section', term: { 'lg-eng': 'zzjs section' } },
		{ tipo: 'zzjs2', parent: 'zzjs1', model: 'component_json', order_number: 1 },
	],
	records: [{ section_tipo: 'zzjs1', section_id: 1 }],
});
const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const KEY_DIR = 'zzjs_upload';

async function upload(
	fileName: string,
	content: string,
	stage?: (path: string) => void,
	processOptions?: Record<string, unknown>,
) {
	const dir = stagingDir(-1, KEY_DIR);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, fileName), content);
	stage?.(join(dir, fileName));
	const spec = (await getLoadedTool('tool_upload'))?.module.apiActions.process_uploaded_file;
	if (spec === undefined) throw new Error('tool_upload process_uploaded_file not loaded');
	return spec.handler({
		principal: ROOT,
		userId: -1,
		background: false,
		options: {
			tipo: 'zzjs2',
			section_tipo: 'zzjs1',
			section_id: 1,
			file_data: { key_dir: KEY_DIR, tmp_name: fileName, extension: 'json', name: fileName },
			process_options: processOptions,
		},
	});
}

async function storedValue(): Promise<unknown> {
	const table = await getMatrixTableFromTipo('zzjs1');
	const rows = (await sql.unsafe(
		`SELECT misc->'zzjs2' AS v FROM "${table}" WHERE section_tipo = 'zzjs1' AND section_id = 1`,
	)) as { v: unknown }[];
	return rows[0]?.v ?? null;
}

describe.if(DB_READY)('tool_upload into a component_json', () => {
	beforeAll(async () => {
		await assertTestDatabase('tool_upload_json_native');
		await ensureSituation(SITUATION);
	});
	afterAll(async () => {
		rmSync(stagingDir(-1, KEY_DIR), { recursive: true, force: true });
		expect(await dropSituation(SITUATION)).toBe(0);
	});

	test('the context offers the upload descriptor', async () => {
		const entry = await buildStructureContext({
			configFrom: { source: 'own', reason: 'unit-test' },
			tipo: 'zzjs2',
			sectionTipo: 'zzjs1',
			mode: 'edit',
			lang: 'lg-nolan',
			permissions: 2,
		});
		expect(entry?.features).toEqual({ allowed_extensions: ['json'], default_target_quality: null });
	});

	test('an uploaded .json replaces the value; the staged file is consumed', async () => {
		const response = await upload('good.json', '{"a":[1,2],"b":"x"}');
		expect((response as { ok?: boolean }).ok).toBe(true);
		const stored = (await storedValue()) as { value?: unknown }[];
		expect(stored?.[0]?.value).toEqual({ a: [1, 2], b: 'x' });
		expect(existsSync(join(stagingDir(-1, KEY_DIR), 'good.json'))).toBe(false);
	});

	test('process_options it cannot honour are refused, the staged file and the value kept', async () => {
		const before = await storedValue();
		for (const options of [{ ocr: true }, { crop: true }]) {
			const error = await upload('options.json', '{"a":9}', undefined, options).then(
				() => null,
				(e: unknown) => e as { code?: string },
			);
			expect(error?.code, JSON.stringify(options)).toBe('request.invalid_options');
			expect(existsSync(join(stagingDir(-1, KEY_DIR), 'options.json'))).toBe(true);
			expect(await storedValue()).toEqual(before);
		}
		// what the panel sends for every upload: OCR not asked for
		const plain = await upload('plain.json', '{"a":9}', undefined, { ocr: false, ocr_lang: null });
		expect((plain as { data?: unknown }).data).toEqual({
			original_file_name: 'plain.json',
			extension: 'json',
			derivative_errors: [],
		});
	});

	test('invalid JSON is refused and writes nothing', async () => {
		const before = await storedValue();
		const error = await upload('bad.json', '{"a":').then(
			() => null,
			(e: unknown) => e as { code?: string },
		);
		expect(error?.code).toBe('media.upload_rejected');
		expect(await storedValue()).toEqual(before);
	});

	test('RCD-16: a file over the JSON ceiling is refused before it is opened', async () => {
		const before = await storedValue();
		// Sparse (no disk) and WRITE-ONLY: a door that opens or reads it before the
		// size check fails on EACCES (-> upload_rejected), so only a stat-first
		// refusal answers media.too_large.
		const error = await upload('huge.json', '', (path) => {
			truncateSync(path, JSON_UPLOAD_MAX_BYTES + 1);
			chmodSync(path, 0o200);
		}).then(
			() => null,
			(e: unknown) => e as { code?: string; coordinates?: Record<string, unknown> },
		);
		expect(error?.code).toBe('media.too_large');
		expect(error?.coordinates).toEqual({
			size: JSON_UPLOAD_MAX_BYTES + 1,
			max: JSON_UPLOAD_MAX_BYTES,
		});
		expect(await storedValue()).toEqual(before);
	});
});

describe('readStagedJsonValue — the bounded read (RCD-16)', () => {
	const dir = join(stagingDir(-1, KEY_DIR), 'bounded');
	const file = (name: string, content: string) => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, name), content);
		return join(dir, name);
	};
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const code = (p: Promise<unknown>) =>
		p.then(
			() => null,
			(e: unknown) => (e as { code?: string }).code,
		);

	test('the ceiling is 64 MB', () => {
		expect(JSON_UPLOAD_MAX_BYTES).toBe(64 * 1024 * 1024);
	});

	test('exactly the bound is read; one byte over is refused', async () => {
		const content = '{"k":"vvvv"}';
		const path = file('edge.json', content);
		expect(await readStagedJsonValue(path, 'edge.json', content.length)).toEqual({ k: 'vvvv' });
		expect(await code(readStagedJsonValue(path, 'edge.json', content.length - 1))).toBe(
			'media.too_large',
		);
	});

	test('values are weighed before the parse: one past the bound refused, at it parsed', async () => {
		// 4 values: the array, two objects, one number
		const content = '[{},{"k":1}]';
		const path = file('values.json', content);
		expect(await readStagedJsonValue(path, 'values.json', content.length, 4)).toEqual([
			{},
			{ k: 1 },
		]);
		const refusal = (await readStagedJsonValue(path, 'values.json', content.length, 3).catch(
			(error: unknown) => error,
		)) as { code?: string; publicMessage?: string } | undefined;
		// public, so the operator reads the sentence (WC-2026-12-20-import-refusals-public)
		expect(refusal?.code).toBe('request.invalid');
		expect(refusal?.publicMessage).toContain('DEDALO_IMPORT_MAX_UNITS');
	});

	test('the whole file is read (multi-byte UTF-8, no truncation)', async () => {
		const value = { s: 'ñ€𝄞'.repeat(5000) };
		const path = file('wide.json', JSON.stringify(value));
		expect(await readStagedJsonValue(path, 'wide.json')).toEqual(value);
	});

	test('non-UTF-8 and malformed JSON are upload_rejected', async () => {
		const latin1 = join(dir, 'latin1.json');
		mkdirSync(dir, { recursive: true });
		writeFileSync(latin1, Buffer.from([0x22, 0xf1, 0x22]));
		expect(await code(readStagedJsonValue(latin1, 'latin1.json'))).toBe('media.upload_rejected');
		expect(await code(readStagedJsonValue(file('m.json', '[1,'), 'm.json'))).toBe(
			'media.upload_rejected',
		);
	});

	test('the refusal sentence names the file, size and limit — never the path', async () => {
		const path = file('s.json', '[1,2,3]');
		const error = (await readStagedJsonValue(path, 's.json', 3).catch((e: unknown) => e)) as {
			publicMessage?: string;
		};
		expect(error.publicMessage).toBe(
			's.json: the file is too large for this field (7 bytes; the limit is 3 bytes).',
		);
		expect(error.publicMessage).not.toContain(dir);
	});
});
