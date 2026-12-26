/**
 * Gate: MCP field-level write tools + media source gating (Phase 3 of the
 * work-system MCP foundation).
 *
 * - set_field append/replace literal semantics on the scratch section (test2 →
 *   matrix_test), including translation-preserving replace;
 * - portal link/unlink on a scratch host record (test3 rows created and removed
 *   here — same pattern as dataframe_cascade_removal);
 * - find_or_create: create → find (idempotent) → ambiguous_match with
 *   candidates;
 * - the write gate chain: a denied user is denied on EVERY new write tool;
 * - media source gating (pure): path source disabled without the import dir,
 *   traversal/symlink escapes rejected, base64 caps enforced.
 */
// Migrated to the generic `test` TLD 2026-08-19: the portal host is now the `test3`
// playground section (its own portal `test80`, storing in matrix_test) and the literal
// under test is `test52` — no install's records are read or written.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { getToolSpec, runTool, TOOL_REGISTRY } from '../../src/ai/mcp/registry.ts';
import { describeSection, resolveFieldReference } from '../../src/ai/mcp/tools/discovery.ts';
import {
	findOrCreate,
	portalLink,
	portalUnlink,
	setField,
} from '../../src/ai/mcp/tools/fields_write.ts';
import { loadMediaSource } from '../../src/ai/mcp/tools/media.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';
import { mustGet } from '../helpers/assert.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
const NO_ACCESS: Principal = { userId: 999999, isGlobalAdmin: false, isDeveloper: false };

const SCRATCH_SECTION = 'test2';
const SCRATCH_TABLE = 'matrix_test';
const TEXT_FIELD = 'test52'; // component_input_text (proven write fixture)

/** Scratch host for the portal round-trip (same fixture family as the
 *  dataframe cascade gate — rows created here, removed in afterAll). */
const HOST_SECTION = 'test3';
const HOST_TABLE = 'matrix_test';
const PORTAL_FIELD = 'test80';

const createdScratch: number[] = [];
const createdHosts: number[] = [];

afterAll(async () => {
	for (const id of createdScratch) {
		await cleanScratchRecord(SCRATCH_SECTION, id, SCRATCH_TABLE);
	}
	for (const id of createdHosts) {
		await cleanScratchRecord(HOST_SECTION, id, HOST_TABLE);
	}
});

async function createScratchRecord(): Promise<number> {
	const { createSectionRecord } = await import('../../src/core/section/record/create_record.ts');
	const id = await createSectionRecord(SCRATCH_SECTION, SUPERUSER.userId);
	createdScratch.push(id);
	return id;
}

/** A record of `section`, swept with the host records. */
async function createScratchRecordOf(section: string): Promise<number> {
	const { createSectionRecord } = await import('../../src/core/section/record/create_record.ts');
	const id = await createSectionRecord(section, SUPERUSER.userId);
	createdHosts.push(id);
	return id;
}

async function storedItems(
	table: string,
	sectionTipo: string,
	sectionId: number,
	column: string,
	tipo: string,
): Promise<{ id?: number; lang?: string; value?: unknown }[]> {
	const rows = (await sql.unsafe(
		`SELECT ${column}->'${tipo}' AS items FROM ${table} WHERE section_tipo = $1 AND section_id = $2`,
		[sectionTipo, sectionId],
	)) as { items: { id?: number; lang?: string; value?: unknown }[] | null }[];
	return rows[0]?.items ?? [];
}

describe('dedalo_set_field (scratch section)', () => {
	test('append inserts; replace overwrites only the requested language', async () => {
		const id = await createScratchRecord();

		await setField(SUPERUSER, {
			section_tipo: SCRATCH_SECTION,
			section_id: id,
			field: TEXT_FIELD,
			value: 'first-es',
			lang: 'lg-spa',
		});
		await setField(SUPERUSER, {
			section_tipo: SCRATCH_SECTION,
			section_id: id,
			field: TEXT_FIELD,
			value: 'first-en',
			lang: 'lg-eng',
		});
		let items = await storedItems(SCRATCH_TABLE, SCRATCH_SECTION, id, 'string', TEXT_FIELD);
		expect(items.some((item) => item.lang === 'lg-spa' && item.value === 'first-es')).toBe(true);
		expect(items.some((item) => item.lang === 'lg-eng' && item.value === 'first-en')).toBe(true);

		// replace lg-spa: the Spanish item is overwritten, English survives.
		await setField(SUPERUSER, {
			section_tipo: SCRATCH_SECTION,
			section_id: id,
			field: TEXT_FIELD,
			value: 'second-es',
			lang: 'lg-spa',
			mode: 'replace',
		});
		items = await storedItems(SCRATCH_TABLE, SCRATCH_SECTION, id, 'string', TEXT_FIELD);
		expect(items.some((item) => item.lang === 'lg-spa' && item.value === 'second-es')).toBe(true);
		expect(items.some((item) => item.lang === 'lg-spa' && item.value === 'first-es')).toBe(false);
		expect(items.some((item) => item.lang === 'lg-eng' && item.value === 'first-en')).toBe(true);
	});
});

describe('dedalo_set_field replace: the whole language, never its first value (RDA-486)', () => {
	test('three English values become one, in ONE Time Machine row; the Spanish one stays', async () => {
		const id = await createScratchRecord();
		const address = { section_tipo: SCRATCH_SECTION, section_id: id, field: TEXT_FIELD };
		for (const value of ['A', 'B', 'C'])
			await setField(SUPERUSER, { ...address, value, lang: 'lg-eng' });
		await setField(SUPERUSER, { ...address, value: 'es', lang: 'lg-spa' });
		const stored = () => storedItems(SCRATCH_TABLE, SCRATCH_SECTION, id, 'string', TEXT_FIELD);
		const history = async () =>
			(
				(await sql.unsafe(
					'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2 AND tipo = $3',
					[SCRATCH_SECTION, id, TEXT_FIELD],
				)) as { n: number }[]
			)[0]?.n ?? 0;
		const firstId = (await stored()).find((item) => item.value === 'A')?.id;
		const before = await history();
		await setField(SUPERUSER, { ...address, value: 'X', lang: 'lg-eng', mode: 'replace' });
		const items = await stored();
		expect(items.filter((item) => item.lang === 'lg-eng')).toEqual([
			{ id: firstId as number, lang: 'lg-eng', value: 'X' },
		]);
		expect(items.filter((item) => item.lang === 'lg-spa').map((item) => item.value)).toEqual([
			'es',
		]);
		expect(await history()).toBe(before + 1);
	});
});

describe('dedalo_set_field stores what the field reads (RDA-1774, 1696, 1715)', () => {
	const host = async () => {
		const id = await createScratchRecordOf(HOST_SECTION);
		return {
			at: (field: string) => ({ section_tipo: HOST_SECTION, section_id: id, field }),
			stored: (column: string, tipo: string) =>
				storedItems(HOST_TABLE, HOST_SECTION, id, column, tipo),
		};
	};

	test('a JSON field keeps the whole document under `value`, whatever its shape', async () => {
		const { at, stored } = await host();
		const JSON_FIELD = 'test18';
		const documents: [unknown, unknown][] = [
			[{ config: { a: 1 } }, { config: { a: 1 } }],
			[['Madrid'], ['Madrid']],
			[
				{ value: 1, unit: 'g' },
				{ value: 1, unit: 'g' },
			], // a document with a `value` of its own
			[{ value: { b: 2 } }, { b: 2 }], // the item dedalo_read_record shows
		];
		for (const [value, document] of documents) {
			for (const mode of ['append', 'replace'] as const) {
				await setField(SUPERUSER, { ...at(JSON_FIELD), value, mode });
				expect((await stored('misc', JSON_FIELD)).map((item) => item.value)).toEqual([document]);
			}
		}
	});

	test('a list, or an object that names no value of the field, is refused; what was stored stays', async () => {
		const { at, stored } = await host();
		const NUMBER = 'test22';
		const DATE = 'test145';
		await setField(SUPERUSER, { ...at(NUMBER), value: 5 });
		await setField(SUPERUSER, { ...at(DATE), value: '1936' });
		const before = [await stored('number', NUMBER), await stored('date', DATE)];
		for (const [field, value] of [
			[NUMBER, [1.28]],
			[NUMBER, { amount: 1 }],
			[DATE, ['1936']],
			[DATE, { year: 1936 }],
			[TEXT_FIELD, ['a']],
			['test100', [41.4, 2.2]], // a map: no law of the save door reads its item
		] as const) {
			for (const mode of ['append', 'replace'] as const) {
				await expect(setField(SUPERUSER, { ...at(field), value, mode })).rejects.toMatchObject({
					code: expect.stringMatching(/^request\.invalid/),
				});
			}
		}
		expect([await stored('number', NUMBER), await stored('date', DATE)]).toEqual(before);
		expect(before.flat()).toHaveLength(2);
	});

	test('a link is made only in a field that stores links: a literal and a computed field refuse it', async () => {
		const { at, stored } = await host();
		const target = { section_tipo: HOST_SECTION, section_id: 1 };
		const INDEX = 'test25';
		await setField(SUPERUSER, { ...at('test18'), value: { kept: true } });
		await setField(SUPERUSER, { ...at('test22'), value: 5 });
		const before = [await stored('misc', 'test18'), await stored('number', 'test22')];
		for (const field of ['test18', 'test22', 'test145', TEXT_FIELD, INDEX, 'test215']) {
			for (const act of [portalLink, portalUnlink]) {
				await expect(act(SUPERUSER, { ...at(field), target })).rejects.toMatchObject({
					code: 'request.invalid',
					publicMessage: expect.stringContaining(field),
				});
			}
		}
		for (const mode of ['append', 'replace'] as const) {
			await expect(
				setField(SUPERUSER, { ...at(INDEX), value: target, mode }),
			).rejects.toMatchObject({ code: 'request.invalid' });
		}
		// a computed literal owns no stored value either
		await expect(setField(SUPERUSER, { ...at('test212'), value: 'x' })).rejects.toMatchObject({
			code: 'request.invalid',
		});
		// ... nor does the raw save tool store one there; it can still empty the field
		const saveTool = mustGet(getToolSpec('dedalo_save_component'), 'dedalo_save_component');
		const save = async (tipo: string, change: Record<string, unknown>) => {
			const { field: _field, ...record } = at(tipo);
			const answer = await runTool(
				saveTool,
				SUPERUSER,
				{ ...record, tipo, ...change },
				{ allowWrite: true },
			);
			return answer.ok ? 'ok' : answer.error.code;
		};
		for (const action of ['insert', 'update']) {
			expect(await save('test212', { action, item_id: 1, value: { value: 'x' } })).toBe(
				'request.invalid',
			);
			expect(await save(INDEX, { action, item_id: 1, value: target })).toBe('request.invalid');
		}
		expect(await save(INDEX, { action: 'clear' })).toBe('ok');
		expect([await stored('misc', 'test18'), await stored('number', 'test22')]).toEqual(before);
		expect(await stored('relation', INDEX)).toEqual([]);
		expect(await stored('misc', 'test212')).toEqual([]);
	});
});

describe('a read names one record, by an integer id (RDA-1587)', () => {
	test('7.9 is no record 7, for every read tool that takes a section_id', async () => {
		const readers = TOOL_REGISTRY.filter((spec) => !spec.write && 'section_id' in spec.inputShape);
		expect(readers.map((spec) => spec.name).sort()).toEqual([
			'dedalo_get_media_info',
			'dedalo_read_record',
		]);
		for (const spec of readers) {
			const ask = async (section_id: number) => {
				const field = 'field' in spec.inputShape ? { field: 'test99' } : {};
				const args = { section_tipo: HOST_SECTION, section_id, ...field };
				const answer = await runTool(spec, SUPERUSER, args);
				return answer.ok ? 'answered' : answer.error.code;
			};
			expect([spec.name, await ask(1), await ask(1.9)]).toEqual([
				spec.name,
				'answered',
				'request.invalid',
			]);
		}
	});
});

describe('dedalo_portal_link / dedalo_portal_unlink (scratch host)', () => {
	test('link writes the canonical locator; unlink removes exactly it', async () => {
		const { createSectionRecord } = await import('../../src/core/section/record/create_record.ts');
		const hostId = await createSectionRecord(HOST_SECTION, SUPERUSER.userId);
		createdHosts.push(hostId);
		// The target MUST be a declared target of the portal — test80 declares
		// test3 — or validateRelationInsert refuses the link (off_target).
		const targetId = await createSectionRecord(HOST_SECTION, SUPERUSER.userId);
		createdHosts.push(targetId);

		await portalLink(SUPERUSER, {
			section_tipo: HOST_SECTION,
			section_id: hostId,
			field: PORTAL_FIELD,
			target: { section_tipo: HOST_SECTION, section_id: targetId },
		});
		let locators = await storedItems(HOST_TABLE, HOST_SECTION, hostId, 'relation', PORTAL_FIELD);
		const written = locators.find(
			(item) =>
				(item as { section_tipo?: string }).section_tipo === HOST_SECTION &&
				Number((item as { section_id?: unknown }).section_id) === targetId,
		) as Record<string, unknown> | undefined;
		expect(written).toBeDefined();
		expect(written?.type).toBe('dd151');
		expect(written?.from_component_tipo).toBe(PORTAL_FIELD);

		const unlinked = await portalUnlink(SUPERUSER, {
			section_tipo: HOST_SECTION,
			section_id: hostId,
			field: PORTAL_FIELD,
			target: { section_tipo: HOST_SECTION, section_id: targetId },
		});
		expect(unlinked.unlinked).toBe(true);
		locators = await storedItems(HOST_TABLE, HOST_SECTION, hostId, 'relation', PORTAL_FIELD);
		expect(
			locators.some((item) => Number((item as { section_id?: unknown }).section_id) === targetId),
		).toBe(false);
	});
});

describe('dedalo_portal_unlink names ONE link (RDA-847)', () => {
	test('several links to one record: refused with the candidates, then removed by item id', async () => {
		const { createSectionRecord } = await import('../../src/core/section/record/create_record.ts');
		const [hostId, targetId] = [
			await createSectionRecord(HOST_SECTION, SUPERUSER.userId),
			await createSectionRecord(HOST_SECTION, SUPERUSER.userId),
		];
		createdHosts.push(hostId, targetId);
		const link = (id: number, tag_id: string) => ({
			id,
			type: 'dd151',
			section_tipo: HOST_SECTION,
			section_id: targetId,
			from_component_tipo: PORTAL_FIELD,
			tag_id,
		});
		await sql.unsafe(
			`UPDATE ${HOST_TABLE} SET relation = $3::text::jsonb WHERE section_tipo = $1 AND section_id = $2`,
			[HOST_SECTION, hostId, JSON.stringify({ [PORTAL_FIELD]: [link(1, '1'), link(2, '2')] })],
		);
		const tags = async () =>
			(await storedItems(HOST_TABLE, HOST_SECTION, hostId, 'relation', PORTAL_FIELD)).map(
				(item) => (item as { tag_id?: string }).tag_id,
			);
		const unlink = (target: object) =>
			portalUnlink(SUPERUSER, {
				section_tipo: HOST_SECTION,
				section_id: hostId,
				field: PORTAL_FIELD,
				target: { section_tipo: HOST_SECTION, section_id: targetId, ...target },
			});
		await expect(unlink({})).rejects.toMatchObject({
			code: 'request.invalid',
			extend: {
				candidates: [
					{ item_id: 1, type: 'dd151', tag_id: '1' },
					{ item_id: 2, type: 'dd151', tag_id: '2' },
				],
			},
		});
		await expect(unlink({ item_id: 9 })).rejects.toMatchObject({ code: 'resource.not_found' });
		// an id is an integer: 7.9 is no record 7
		await expect(unlink({ section_id: targetId + 0.9 })).rejects.toMatchObject({
			code: 'request.invalid',
		});
		expect(await tags()).toEqual(['1', '2']);
		expect(await unlink({ item_id: 2 })).toMatchObject({ unlinked: true, remaining: 1 });
		expect(await tags()).toEqual(['1']);
		expect(await unlink({})).toMatchObject({ unlinked: true, remaining: 0 });
		expect(await tags()).toEqual([]);
		// a repeated call can meet another link: the hint must not promise otherwise
		const spec = TOOL_REGISTRY.find((tool) => tool.name === 'dedalo_portal_unlink');
		expect(spec?.annotations.idempotentHint).toBe(false);
	});
});

describe('dedalo_find_or_create (scratch section)', () => {
	const unique = `mcp-foc-${process.pid}-${Math.floor(Math.random() * 1e9)}`;

	test('create → find (same id, nothing new) → ambiguous with candidates', async () => {
		const first = await findOrCreate(SUPERUSER, {
			section_tipo: SCRATCH_SECTION,
			match: [{ field: TEXT_FIELD, value: unique, lang: 'lg-spa' }],
		});
		expect(first.created).toBe(true);
		createdScratch.push(first.section_id);

		const second = await findOrCreate(SUPERUSER, {
			section_tipo: SCRATCH_SECTION,
			match: [{ field: TEXT_FIELD, value: unique, lang: 'lg-spa' }],
		});
		expect(second.created).toBe(false);
		expect(second.section_id).toBe(first.section_id);

		// Force a duplicate → the third call must refuse with candidates.
		const dupe = await createScratchRecord();
		await setField(SUPERUSER, {
			section_tipo: SCRATCH_SECTION,
			section_id: dupe,
			field: TEXT_FIELD,
			value: unique,
			lang: 'lg-spa',
		});
		try {
			await findOrCreate(SUPERUSER, {
				section_tipo: SCRATCH_SECTION,
				match: [{ field: TEXT_FIELD, value: unique, lang: 'lg-spa' }],
			});
			throw new Error('expected ambiguous_match');
		} catch (error) {
			expect(error).toBeInstanceOf(DedaloError);
			expect((error as DedaloError).code).toBe('mcp.ambiguous_match');
			// the model-facing payload rides as an extension key (top level beside `error`)
			const details = (error as DedaloError).extend as { candidates: unknown[] };
			expect(details.candidates.length).toBeGreaterThanOrEqual(2);
		}
	});
});

describe('write gate chain (denied user is denied everywhere)', () => {
	test('every field-level write tool refuses a user the human API denies', async () => {
		await expect(
			setField(NO_ACCESS, {
				section_tipo: SCRATCH_SECTION,
				section_id: 1,
				field: TEXT_FIELD,
				value: 'nope',
			}),
		).rejects.toMatchObject({ code: 'perm.denied' });
		await expect(
			portalLink(NO_ACCESS, {
				section_tipo: HOST_SECTION,
				section_id: 1,
				field: PORTAL_FIELD,
				target: { section_tipo: SCRATCH_SECTION, section_id: 1 },
			}),
		).rejects.toMatchObject({ code: 'perm.denied' });
		await expect(
			portalUnlink(NO_ACCESS, {
				section_tipo: HOST_SECTION,
				section_id: 1,
				field: PORTAL_FIELD,
				target: { section_tipo: SCRATCH_SECTION, section_id: 1 },
			}),
		).rejects.toMatchObject({ code: 'perm.denied' });
		// find_or_create with no match hit reaches the create gate and dies there.
		await expect(
			findOrCreate(NO_ACCESS, {
				section_tipo: SCRATCH_SECTION,
				match: [{ field: TEXT_FIELD, value: `never-${process.pid}`, lang: 'lg-spa' }],
			}),
		).rejects.toMatchObject({ code: 'perm.denied' });
	});

	test('every tool taking `field` answers an ungranted caller the same, whatever the label matches (RDA-401)', async () => {
		const fields = (await describeSection(SUPERUSER, { section: HOST_SECTION })).fields;
		const matching = fields.find((field) => field.tipo === PORTAL_FIELD)?.label ?? '';
		expect(matching).not.toBe('');
		await expect(resolveFieldReference(SUPERUSER, HOST_SECTION, 'a')).rejects.toMatchObject({
			code: 'mcp.label_ambiguous',
		});
		const tools = TOOL_REGISTRY.filter((spec) => 'field' in spec.inputShape);
		expect(tools.length).toBeGreaterThanOrEqual(5);
		for (const spec of tools) {
			for (const field of [matching, 'a', 'no such label', PORTAL_FIELD]) {
				const args = {
					section_tipo: HOST_SECTION,
					section_id: 1,
					field,
					value: 'x',
					target: { section_tipo: HOST_SECTION, section_id: 1 },
					source: { kind: 'base64', data: 'eA==', filename: 'x.jpg' },
				};
				const taken = Object.entries(args).filter(([key]) => key in spec.inputShape);
				const answer = await runTool(spec, NO_ACCESS, Object.fromEntries(taken), {
					allowWrite: true,
				});
				const code = answer.ok ? 'ok' : answer.error.code;
				expect([spec.name, field, code]).toEqual([spec.name, field, 'perm.denied']);
			}
		}
	});

	test('injection-shaped identifiers die at the chokepoint', async () => {
		await expect(
			setField(SUPERUSER, {
				section_tipo: "test2'; DROP TABLE matrix; --",
				section_id: 1,
				field: TEXT_FIELD,
				value: 'x',
			}),
		).rejects.toThrow(/identifier gate/);
	});
});

/** What ai/mcp/server.ts puts in context for a stdio call. */
const STDIO_CONTEXT = {
	session: null,
	requestId: 'mcp-stdio-test',
	clientIp: 'unknown',
	surface: 'mcp_stdio' as const,
};

describe('media source gating (pure — no DB, no ingest)', () => {
	const ROOT = scratchDir('mcp_media');
	const OUTSIDE = scratchDir('mcp_outside');

	function withImportDir<T>(dir: string | undefined, run: () => Promise<T>): Promise<T> {
		const saved = process.env.DEDALO_MCP_MEDIA_IMPORT_DIR;
		if (dir === undefined) process.env.DEDALO_MCP_MEDIA_IMPORT_DIR = '';
		else process.env.DEDALO_MCP_MEDIA_IMPORT_DIR = dir;
		// The drop-box serves the stand-alone stdio surface only (RCX-032).
		return runWithRequestContext(STDIO_CONTEXT, run).finally(() => {
			if (saved === undefined) {
				// undefined assignment leaves the STRING 'undefined'
				delete process.env.DEDALO_MCP_MEDIA_IMPORT_DIR;
			} else {
				process.env.DEDALO_MCP_MEDIA_IMPORT_DIR = saved;
			}
		});
	}

	test('path source is DISABLED without the import dir (fail-closed)', async () => {
		await withImportDir(undefined, async () => {
			await expect(loadMediaSource({ kind: 'path', path: '/etc/hosts' })).rejects.toMatchObject({
				code: 'mcp.media_path_disabled',
			});
		});
	});

	test('RCX-032: the drop-box answers ONLY the stdio surface — the web door is refused like an unset dir', async () => {
		mkdirSync(ROOT, { recursive: true });
		writeFileSync(`${ROOT}/staged.jpg`, 'operator material');
		const saved = process.env.DEDALO_MCP_MEDIA_IMPORT_DIR;
		process.env.DEDALO_MCP_MEDIA_IMPORT_DIR = ROOT;
		try {
			const source = { kind: 'path' as const, path: `${ROOT}/staged.jpg` };
			// No context at all, and a web request (the in-app assistant's
			// mcp_proxy / agent_apply run here): refused, nothing read.
			await expect(loadMediaSource(source)).rejects.toMatchObject({
				code: 'mcp.media_path_disabled',
			});
			const web = { session: null, requestId: 'web', clientIp: '127.0.0.1' };
			await expect(runWithRequestContext(web, () => loadMediaSource(source))).rejects.toMatchObject(
				{ code: 'mcp.media_path_disabled' },
			);
			// A missing name answers the same as a present one off stdio (no oracle).
			await expect(
				runWithRequestContext(web, () =>
					loadMediaSource({ kind: 'path', path: `${ROOT}/absent.jpg` }),
				),
			).rejects.toMatchObject({ code: 'mcp.media_path_disabled' });
			// The stdio surface is served.
			const loaded = await runWithRequestContext(STDIO_CONTEXT, () => loadMediaSource(source));
			expect(new TextDecoder().decode(loaded.bytes)).toBe('operator material');
		} finally {
			if (saved === undefined) delete process.env.DEDALO_MCP_MEDIA_IMPORT_DIR;
			else process.env.DEDALO_MCP_MEDIA_IMPORT_DIR = saved;
			rmSync(ROOT, { recursive: true, force: true });
		}
	});

	test('containment: inside OK; ../ traversal and symlink escapes rejected', async () => {
		mkdirSync(ROOT, { recursive: true });
		mkdirSync(OUTSIDE, { recursive: true });
		writeFileSync(`${ROOT}/ok.jpg`, 'x');
		writeFileSync(`${OUTSIDE}/secret.jpg`, 'y');
		symlinkSync(`${OUTSIDE}/secret.jpg`, `${ROOT}/sneaky.jpg`);
		try {
			await withImportDir(ROOT, async () => {
				const loaded = await loadMediaSource({ kind: 'path', path: `${ROOT}/ok.jpg` });
				expect(loaded.fileName).toBe('ok.jpg');
				await expect(
					loadMediaSource({
						kind: 'path',
						path: `${ROOT}/../${OUTSIDE.split('/').pop()}/secret.jpg`,
					}),
				).rejects.toMatchObject({ code: 'resource.not_found' });
				await expect(
					loadMediaSource({ kind: 'path', path: `${ROOT}/sneaky.jpg` }),
				).rejects.toMatchObject({ code: 'resource.not_found' });
				await expect(
					loadMediaSource({ kind: 'path', path: 'relative/path.jpg' }),
				).rejects.toMatchObject({ code: 'request.invalid' });
			});
		} finally {
			rmSync(ROOT, { recursive: true, force: true });
			rmSync(OUTSIDE, { recursive: true, force: true });
		}
	});

	test('RCD-31: every unreadable path answers ONE refusal — no existence oracle, no echo', async () => {
		// The situation: an import dir holding a file, a subdirectory, a symlinked
		// FILE and a symlinked DIRECTORY that point outside, and an outside dir
		// holding a real file. Each probe pair below differs only in whether the
		// target EXISTS — before RCD-31 the existing outside file answered
		// "escapes" (request.invalid) and the missing one "does not exist:
		// <path>" (resource.not_found), so the tool was a filesystem existence
		// oracle that echoed the probed path.
		const root = scratchDir('mcp_oracle_in');
		const outside = scratchDir('mcp_oracle_out');
		mkdirSync(root, { recursive: true });
		mkdirSync(outside, { recursive: true });
		mkdirSync(`${root}/sub`, { recursive: true });
		writeFileSync(`${root}/ok.jpg`, 'x');
		writeFileSync(`${outside}/secret.jpg`, 'y');
		symlinkSync(`${outside}/secret.jpg`, `${root}/sneaky.jpg`);
		symlinkSync(outside, `${root}/link`);
		// An alias OF the import dir living outside it: lexical containment comes
		// first, so a path that does not NAME the configured dir is refused before
		// any filesystem call — even when its real path would land inside.
		symlinkSync(root, `${outside}/alias`);
		const outsideName = outside.split('/').pop();
		const probes = [
			`${outside}/secret.jpg`, // outside, exists
			`${outside}/nope.jpg`, // outside, missing
			`${root}/../${outsideName}/secret.jpg`, // traversal, exists
			`${root}/../${outsideName}/nope.jpg`, // traversal, missing
			`${root}/nope.jpg`, // inside, missing
			`${root}/sneaky.jpg`, // symlinked file escaping
			`${root}/link/secret.jpg`, // through a symlinked dir, exists
			`${root}/link/nope.jpg`, // through a symlinked dir, missing
			`${root}/sub`, // inside, a directory (not a file)
			'/etc/hosts', // a well-known host file
			`${outside}/alias/ok.jpg`, // outside alias of the dir (lexically outside)
		];
		try {
			await withImportDir(root, async () => {
				// Control: the contained file is served (the door is not just shut).
				const loaded = await loadMediaSource({ kind: 'path', path: `${root}/ok.jpg` });
				expect(new TextDecoder().decode(loaded.bytes)).toBe('x');
				const answers: string[] = [];
				for (const path of probes) {
					const caught = await loadMediaSource({ kind: 'path', path }).then(
						() => undefined,
						(error: unknown) => error,
					);
					expect(caught).toBeInstanceOf(DedaloError);
					const error = caught as DedaloError;
					const sentence = `${error.message} ${error.publicMessage ?? ''}`;
					// No echo: neither the probed path nor any of its segments' roots.
					expect(sentence).not.toContain(path);
					expect(sentence).not.toContain(outside);
					expect(sentence).not.toContain(root);
					answers.push(JSON.stringify([error.code, error.publicMessage, error.message]));
				}
				// Indistinguishable: one answer for every probe.
				expect(new Set(answers).size).toBe(1);
				expect(JSON.parse(answers[0] as string)[0]).toBe('resource.not_found');
			});
			// Containment is by PATH SEGMENT, not string prefix: `<dir>box/…` is a
			// sibling of `<dir>`, never inside it.
			mkdirSync(`${outside}/drop`, { recursive: true });
			mkdirSync(`${outside}/dropbox`, { recursive: true });
			writeFileSync(`${outside}/dropbox/secret.jpg`, 'z');
			await withImportDir(`${outside}/drop`, async () => {
				await expect(
					loadMediaSource({ kind: 'path', path: `${outside}/dropbox/secret.jpg` }),
				).rejects.toMatchObject({ code: 'resource.not_found' });
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test('a NON-NUMERIC cap fails CLOSED to the default, not open (F1)', async () => {
		const saved = process.env.DEDALO_MCP_MEDIA_MAX_BYTES;
		process.env.DEDALO_MCP_MEDIA_MAX_BYTES = '10MB'; // NaN under Number()
		try {
			// A payload under the 10 MiB DEFAULT still loads (cap did not vanish)…
			const small = await loadMediaSource({
				kind: 'base64',
				data: Buffer.from('ok').toString('base64'),
				filename: 'ok.txt',
			});
			expect(small.bytes.byteLength).toBe(2);
			// …and a payload over the default is still rejected (NOT unbounded).
			const huge = Buffer.alloc(11 * 1024 * 1024, 1).toString('base64');
			await expect(
				loadMediaSource({ kind: 'base64', data: huge, filename: 'huge.bin' }),
			).rejects.toMatchObject({ code: 'mcp.media_too_large' });
		} finally {
			if (saved === undefined) {
				// undefined assignment leaves the STRING 'undefined'
				delete process.env.DEDALO_MCP_MEDIA_MAX_BYTES;
			} else {
				process.env.DEDALO_MCP_MEDIA_MAX_BYTES = saved;
			}
		}
	});

	test('base64: caps enforced before decode; invalid/empty payloads rejected', async () => {
		const saved = process.env.DEDALO_MCP_MEDIA_MAX_BYTES;
		process.env.DEDALO_MCP_MEDIA_MAX_BYTES = '16';
		try {
			const small = await loadMediaSource({
				kind: 'base64',
				data: Buffer.from('tiny').toString('base64'),
				filename: 'tiny.txt',
			});
			expect(small.bytes.byteLength).toBe(4);
			await expect(
				loadMediaSource({
					kind: 'base64',
					data: Buffer.from('x'.repeat(64)).toString('base64'),
					filename: 'big.txt',
				}),
			).rejects.toMatchObject({ code: 'mcp.media_too_large' });
			await expect(
				loadMediaSource({ kind: 'base64', data: '', filename: 'empty.txt' }),
			).rejects.toMatchObject({ code: 'request.invalid' });
		} finally {
			if (saved === undefined) {
				// undefined assignment leaves the STRING 'undefined'
				delete process.env.DEDALO_MCP_MEDIA_MAX_BYTES;
			} else {
				process.env.DEDALO_MCP_MEDIA_MAX_BYTES = saved;
			}
		}
	});
});
