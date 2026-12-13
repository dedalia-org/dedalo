/**
 * THE ARCHIVE RESTORE: STRUCTURAL SECTIONS BY TABLE + THE STEM RULES PER ROW
 * (src/core/archive/restore.ts — RCY-098, RCY-309, RCY-353; the RCX-185 class).
 *
 * The manifest is untrusted input. Before: the only section refusal was a
 * literal list (dd128, dd234), so an archive overwrote Activity rows (dd542, the
 * audit trail) and planted ontology SOURCE records (`dd0`, `test0`, `ontology35` →
 * matrix_ontology by the `<tld>0` rule); and the verbatim row write skipped the
 * image_id stem rules (record_write §3i), so an archived record claimed a live
 * record's media stem — the very stem the media ownership check derives paths
 * from.
 *
 * Legs:
 *   S1 a restored BIRTH whose stem another live record holds →
 *      media.stem_in_use, the row absent, no history row;
 *   S2 an OVERWRITE moving to that stem → media.stem_in_use, the row unchanged;
 *   S3 control: the same record under its own stem lands;
 *   S4 an archive naming dd542 (matrix_activity), overwrite consent given →
 *      archive.refused at PLAN time ("Nothing was written"), the row unchanged;
 *   S5 an archive naming `dd0` / `test0` / `ontology35` (matrix_ontology / _main) →
 *      archive.refused at plan time, nothing written;
 *   S6 a section the archive BRINGS (a virtual of dd542 — resolves only after
 *      the ontology commit) → archive.refused after the ontology, no row.
 *
 * Mutants (each red): judgeRestoredStems dropped (S1, S2); the plan-time
 * structural call dropped (S4, S5 — the later refusal says the ontology was
 * committed); the after-ontology call dropped (S6); matrix_ontology off the
 * never-restored tables (S5).
 *
 * Situation: TLD `zzasr` (one image section with an image_id sibling, in
 * matrix_test), records created at runtime; archives are an extract of that
 * section, CRAFTED per leg (digests rewritten so they verify). Swept.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractArchive } from '../../src/core/archive/extract.ts';
import {
	type ArchiveManifest,
	type ArchiveOntology,
	type ArchiveRecordLine,
	MANIFEST_FILE,
	ontologyDigest,
	sha256File,
} from '../../src/core/archive/manifest.ts';
import { restoreArchive } from '../../src/core/archive/restore.ts';
import { readDdOntologyRow } from '../../src/core/db/dd_ontology.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { ensureRecordGenerationTable } from '../../src/core/db/record_generation.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { mustGet } from '../helpers/assert.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const SECTION = 'zzasr1';
const STEM_SIBLING = 'zzasr4';
const BROUGHT = 'zzasr9';
const TABLE = 'matrix_test';
const USER_ID = -1;
const RUN = `zzasr${String(process.pid)}`;
const SCRATCH = scratchDir('archive_structural');
const FULL = join(SCRATCH, 'full');

const SITUATION = situation({
	tld: 'zzasr',
	name: 'archive restore: structural sections + stem rules',
	nodes: [
		{ tipo: SECTION, parent: 'test1', model: 'section', relations: [{ tipo: 'test24' }] },
		{ tipo: 'zzasr2', parent: SECTION, model: 'section_group', order_number: 1 },
		{
			tipo: 'zzasr3',
			parent: 'zzasr2',
			model: 'component_image',
			order_number: 1,
			properties: { max_items_folder: 1000, image_id: STEM_SIBLING },
		},
		{ tipo: STEM_SIBLING, parent: 'zzasr2', model: 'component_input_text', order_number: 2 },
	],
});

let mediaRoot = '';
let crafted = 0;
let holder = 0; // live record holding stem A
let subject = 0; // the archived record
const stemA = `${RUN}_a`;
const stemB = `${RUN}_b`;

async function setStem(sectionId: number, stem: string): Promise<void> {
	const result = await saveComponentData({
		componentTipo: STEM_SIBLING,
		sectionTipo: SECTION,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [{ value: stem, lang: 'lg-nolan' }] }],
		userId: USER_ID,
	});
	expect(result.ok, result.message).toBe(true);
}

/** The stored row's `string` column as text (null = no row). */
async function storedString(sectionId: number): Promise<string | null> {
	const rows = (await sql.unsafe(
		`SELECT string::text AS v FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
		[SECTION, sectionId],
	)) as { v: string | null }[];
	return rows.length === 0 ? null : (rows[0]?.v ?? 'NULL');
}

async function deleteRow(sectionId: number): Promise<void> {
	await sql.unsafe(`DELETE FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`, [
		SECTION,
		sectionId,
	]);
}

async function tmRows(sectionTipo: string, sectionId: number): Promise<number> {
	const rows = (await sql.unsafe(
		'SELECT count(*)::int AS n FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
		[sectionTipo, sectionId],
	)) as { n: number }[];
	return Number(rows[0]?.n ?? -1);
}

interface Craft {
	manifest: ArchiveManifest;
	ontology: ArchiveOntology;
	lines: ArchiveRecordLine[];
}

/** A copy of the extract, edited by `edit`, every digest rewritten so it verifies. */
function craftArchive(edit: (craft: Craft) => void): string {
	crafted += 1;
	const dir = join(SCRATCH, `craft_${crafted}`);
	cpSync(FULL, dir, { recursive: true });
	const manifest = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8')) as ArchiveManifest;
	const section = mustGet(manifest.sections[0], 'the extract section');
	const ontologyFile = join(dir, manifest.ontology.file);
	const ontology = JSON.parse(readFileSync(ontologyFile, 'utf8')) as ArchiveOntology;
	const recordsFile = join(dir, section.file);
	const lines = readFileSync(recordsFile, 'utf8')
		.split('\n')
		.filter((raw) => raw !== '')
		.map((raw) => JSON.parse(raw) as ArchiveRecordLine);
	const craft: Craft = { manifest, ontology, lines };
	edit(craft);
	writeFileSync(recordsFile, `${craft.lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
	section.record_count = craft.lines.length;
	section.sha256 = sha256File(recordsFile);
	writeFileSync(ontologyFile, JSON.stringify(craft.ontology));
	manifest.ontology.sha256 = sha256File(ontologyFile);
	manifest.ontology.digest = ontologyDigest(craft.ontology.subtree);
	manifest.ontology.subtree_count = craft.ontology.subtree.length;
	manifest.media = { file_count: 0, files: [] };
	manifest.references = { internal: 0, external: [] };
	writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, '\t'));
	return dir;
}

/** The subject's archived line, its stem set to `stem`. */
function subjectLine(lines: ArchiveRecordLine[], stem: string): ArchiveRecordLine {
	const line = mustGet(
		lines.find((entry) => entry.section_id === subject),
		'the subject line',
	);
	const string = JSON.parse(line.columns.string ?? '{}') as Record<string, unknown>;
	string[STEM_SIBLING] = [{ id: 1, lang: 'lg-nolan', value: stem }];
	return { ...line, columns: { ...line.columns, string: JSON.stringify(string) } };
}

/** An archive of the subject alone, under `stem`. */
const stemArchive = (stem: string) =>
	craftArchive((craft) => {
		craft.lines = [subjectLine(craft.lines, stem)];
	});

/** An archive whose one section is renamed `sectionTipo` (+ extra subtree rows), one line at `sectionId`. */
async function sectionArchive(
	sectionTipo: string,
	sectionId: number,
	extraRows: unknown[] = [],
): Promise<string> {
	const node = await readDdOntologyRow(sectionTipo);
	return craftArchive((craft) => {
		const section = mustGet(craft.manifest.sections[0], 'the extract section');
		section.section_tipo = sectionTipo;
		section.real_section_tipo = null;
		craft.ontology.subtree = [
			...craft.ontology.subtree,
			...(node === null ? [] : [node]),
			...(extraRows as never[]),
		];
		const line = mustGet(craft.lines[0], 'a line');
		craft.lines = [{ ...line, section_id: sectionId }];
	});
}

async function refusal(run: () => Promise<unknown>): Promise<{ code: string; message: string }> {
	try {
		await run();
	} catch (error) {
		if (isDedaloError(error)) return { code: error.code, message: error.message };
		throw error;
	}
	throw new Error('expected a refusal, but the restore resolved');
}

const restore = (archiveDir: string, onExistingRecord: 'refuse' | 'overwrite' = 'refuse') =>
	restoreArchive({ archiveDir, userId: USER_ID, mediaRoot, onExistingRecord });

beforeAll(async () => {
	await assertTestDatabase('archive_structural_sections_native');
	rmSync(SCRATCH, { recursive: true, force: true });
	mediaRoot = resetMediaRoot(join(SCRATCH, 'media_root'));
	await ensureSituation(SITUATION);
	holder = await createSectionRecord(SECTION, USER_ID);
	await setStem(holder, stemA);
	subject = await createSectionRecord(SECTION, USER_ID);
	await setStem(subject, stemB);
	await extractArchive({ sectionTipos: [SECTION], outDir: FULL, mediaRoot });
}, 60_000);

afterAll(async () => {
	await ensureRecordGenerationTable();
	await sql.unsafe('DELETE FROM dedalo_ts_record_generation WHERE section_tipo = ANY($1::text[])', [
		[SECTION, BROUGHT],
	]);
	await sql.unsafe('DELETE FROM matrix_time_machine WHERE section_tipo = $1', [BROUGHT]);
	await sql.unsafe('DELETE FROM matrix_activity WHERE section_tipo = $1', [BROUGHT]);
	const residue = await dropSituation(SITUATION);
	rmSync(SCRATCH, { recursive: true, force: true });
	if (residue !== 0) throw new Error(`zzasr teardown left ${residue} rows`);
});

describe('RCY-098: an archived row passes the image_id stem rules', () => {
	test('S1 a restored BIRTH claiming a live record’s stem is refused, nothing written', async () => {
		const archive = stemArchive(stemA);
		const before = await storedString(subject);
		await deleteRow(subject);
		const tmBefore = await tmRows(SECTION, subject);
		expect((await refusal(() => restore(archive))).code).toBe('media.stem_in_use');
		expect(await storedString(subject)).toBeNull();
		expect(await tmRows(SECTION, subject)).toBe(tmBefore);
		// S3 control: its own stem lands (and puts the subject back for S2).
		const outcome = await restore(stemArchive(stemB));
		expect(outcome.records.inserted).toBe(1);
		expect(await storedString(subject)).toBe(before);
	}, 60_000);

	test('S2 an OVERWRITE moving to a live record’s stem is refused, the row unchanged', async () => {
		const before = await storedString(subject);
		expect(before).toContain(stemB);
		const result = await refusal(() => restore(stemArchive(stemA), 'overwrite'));
		expect(result.code).toBe('media.stem_in_use');
		expect(await storedString(subject)).toBe(before);
	}, 60_000);
});

describe('RCY-309 / RCY-353: structural sections are judged by their TABLE', () => {
	test('S4 Activity (dd542) is never restored — refused at plan time, even with overwrite consent', async () => {
		const rows = (await sql.unsafe(
			"SELECT section_id, data::text AS d FROM matrix_activity WHERE section_tipo = 'dd542' ORDER BY section_id LIMIT 1",
		)) as { section_id: number; d: string }[];
		const row = mustGet(rows[0], 'an activity row (the suite DB logs every run)');
		const result = await refusal(async () =>
			restore(await sectionArchive('dd542', Number(row.section_id)), 'overwrite'),
		);
		expect(result.code).toBe('archive.refused');
		expect(result.message).toContain('matrix_activity');
		expect(result.message).toContain('Nothing was written');
		const after = (await sql.unsafe(
			"SELECT data::text AS d FROM matrix_activity WHERE section_tipo = 'dd542' AND section_id = $1",
			[row.section_id],
		)) as { d: string }[];
		expect(after[0]?.d).toBe(row.d);
	}, 60_000);

	test('S5 ontology source records (dd0, test0, ontology35 — matrix_ontology / _main) are never restored', async () => {
		for (const [tipo, table] of [
			['dd0', 'matrix_ontology'],
			['test0', 'matrix_ontology'],
			['ontology35', 'matrix_ontology_main'],
		] as const) {
			const result = await refusal(async () =>
				restore(await sectionArchive(tipo, 999_999), 'overwrite'),
			);
			expect(result.code, `${tipo}: ${result.message}`).toBe('archive.refused');
			expect(result.message, tipo).toContain(table);
			expect(result.message, tipo).toContain('Nothing was written');
			const rows = (await sql.unsafe(
				`SELECT count(*)::int AS n FROM "${table}" WHERE section_tipo = $1 AND section_id = 999999`,
				[tipo],
			)) as { n: number }[];
			expect(rows[0]?.n, tipo).toBe(0);
		}
	}, 60_000);

	test('S6 a section the archive BRINGS that resolves to a log table is refused after the ontology', async () => {
		const sectionRow = mustGet(await readDdOntologyRow(SECTION), 'the section node');
		const brought = { ...sectionRow, tipo: BROUGHT, relations: [{ tipo: 'dd542' }] };
		const archive = await sectionArchive(BROUGHT, 1, [brought]);
		const result = await refusal(() => restore(archive, 'overwrite'));
		expect(result.code).toBe('archive.refused');
		expect(result.message).toContain('matrix_activity');
		const rows = (await sql.unsafe(
			'SELECT count(*)::int AS n FROM matrix_activity WHERE section_tipo = $1',
			[BROUGHT],
		)) as { n: number }[];
		expect(rows[0]?.n).toBe(0);
	}, 60_000);
});
