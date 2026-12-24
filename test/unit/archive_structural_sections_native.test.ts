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
 * RCY-308 / RCX-182 (owner ruling 2026-12-10 (b)) — the restore STREAMS and
 * commits per chunk, resumably:
 *   C1 a refusal in the THIRD row of chunks of 2 → rows 1–2 committed, 3–5
 *      absent, the resume marker records 2 lines; the cause fixed, the SAME
 *      archive resumes after them (rows 1–2 not rewritten: one history row
 *      each), the marker deleted;
 *   C2 a marker whose writing process is ALIVE refuses a second run; once that
 *      process is gone, the run takes the marker over and resumes;
 *   C3 verify / restore read a records file a line at a time: verifying an
 *      archive with a ~100 MB records file holds a small fraction of it;
 *   C4 (RCZ-260) a run that stops after a committed chunk dropped a tool grant
 *      LOGS that drop beside its stop; the resumed run (which never re-reads
 *      that chunk) lists it in its outcome, from the marker's carried tally;
 *   C5 (RCZ-245) the archived id range is reserved before the first chunk: a
 *      create while the run is stopped is born above it; a record planted at a
 *      pending id since the plan is refused on resume even with overwrite
 *      consent, untouched; moved away, the resume completes.
 *   C7 (RDA-1744) a committed record deleted before the resume is written again.
 *   O1 (RDA-1708) an overwrite records the row it replaces before the restored one.
 *   C6 (RDA-945) the same, born in the window before the counter is raised with
 *      NOTHING committed yet: the marker stays, so every later run refuses it.
 *   M1 (RDA-900) two records under one image_id stem own the same files: the
 *      extraction copies each file once and lists it once per owner, and the
 *      restore counts it once.
 * Mutants (each red): the marker deleted by a run that committed nothing (C6),
 * the shared file copied per owner (M1), one transaction for all rows (C1), the marker ignored
 * (C1, C2), the live-owner refusal dropped (C2), the records file read whole
 * (C3), the stop-path log dropped / the resume not seeded from the marker (C4),
 * the counter raise dropped / the resume's born-since check dropped (C5).
 *
 * The TOOLS REGISTRY is never restored (owner ruling 2026-12-13, "never restore
 * them"; SKIPPED_TABLES):
 *   T1 an archive carrying a zzasr record AND a dd1324 (matrix_tools) section,
 *      overwrite consent given, by root → the zzasr record lands, the dd1324 row
 *      is byte-identical, the outcome names the skipped section (table, count,
 *      reason); the zzasr record's locators into dd1324 are RE-POINTED by tool
 *      name (archived id X naming tool B → this installation's id of B) or
 *      DROPPED (a tool not installed here), counted on the outcome — never
 *      written by the archive's id (review fold: profile tool grants); a media
 *      file the skipped section owns is left out of the plan with it.
 *   T1 (owner ruling 2026-12-14 "keep: map by name, drop + report") the
 *      dropped tool is LISTED on the outcome — its archived id, its archived
 *      tool name, how many locators named it, the first holder — never only
 *      counted;
 *   T1b the list is bounded by weight: past DROPPED_TARGETS_LISTED distinct
 *      targets a drop is still counted (dropped, dropped_unlisted), not named;
 *      a repeated target is one entry with its count;
 *   T2 the skip set is ASKED AGAIN after the ontology commit: an archive whose
 *      ontology (conflict overwrite) MOVES a scratch section from matrix_test
 *      into matrix_tools refuses before any row, naming the section;
 *   T3 the reverse move (matrix_tools → matrix_test, planned skipped) refuses
 *      the same way;
 *   T4 (RCZ-067) a skipped reference is keyed on its TARGET's table here, not on
 *      the archive's sections: a record pointing into dd1324 archived WITHOUT
 *      dd1324 (an id this registry holds) is refused at plan time naming the fix
 *      — no row, no history row, no marker;
 *   T4b the same into dd996 (no identity) under allowExternal: dropped and
 *      listed, never resolved / written dangling by id.
 * Mutants (each red): the skip set empty (T1 — the registry row overwritten);
 * the writers not skipping by tipo (T1); the reference rewrite off (T1 — the
 * locator keeps the archive's id); the remap ignored (T1 — both dropped); the
 * plan keeping a skipped section's media (T1 — an unowned claim refuses); the
 * drop listed without its name / not listed (T1); the bound off (T1b); the
 * re-ask after the ontology dropped (T2, T3 — rows land in the moved table);
 * the census keyed on the manifest's sections (T4, T4b); the plan refusal of
 * an uncarried identity section dropped (T4).
 *
 * Situation: TLD `zzasr` (one image section with an image_id sibling, in
 * matrix_test), records created at runtime; archives are an extract of that
 * section, CRAFTED per leg (digests rewritten so they verify). Swept.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { extractArchive } from '../../src/core/archive/extract.ts';
import {
	type ArchiveManifest,
	type ArchiveOntology,
	type ArchiveRecordLine,
	MANIFEST_FILE,
	mediaArchivePath,
	ontologyDigest,
	sha256File,
} from '../../src/core/archive/manifest.ts';
import {
	ARCHIVE_RESTORE_KIND,
	restoreArchive,
	verifyArchive,
} from '../../src/core/archive/restore.ts';
import {
	DROPPED_TARGETS_LISTED,
	emptySkippedReferenceTally,
	rewriteReferenceColumn,
	type SkippedReferences,
	skippedReferenceLedger,
} from '../../src/core/archive/skipped_references.ts';
import type { SectionId } from '../../src/core/concepts/section_id.ts';
import { readDdOntologyRow } from '../../src/core/db/dd_ontology.ts';
import * as matrixWrite from '../../src/core/db/matrix_write.ts';
import {
	counterTableFor,
	insertMatrixRecordWithExplicitId,
} from '../../src/core/db/matrix_write.ts';
import { PROCESS_LIVENESS_LOCK_CLASS, sql } from '../../src/core/db/postgres.ts';
import { ensureRecordGenerationTable } from '../../src/core/db/record_generation.ts';
import { isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { deriveSectionMediaPaths } from '../../src/core/media/file_ops.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { saveComponentData } from '../../src/core/section/record/save_component.ts';
import {
	deletePendingTask,
	listPendingTasksOfKind,
} from '../../src/core/section_record/pending_task_store.ts';
import {
	dropSituation,
	ensureSituation,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { restoreSectionRow } from '../../tools/tool_time_machine/server/tool_time_machine.ts';
import { mustGet } from '../helpers/assert.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const SECTION = 'zzasr1';
const IMAGE = 'zzasr3';
const STEM_SIBLING = 'zzasr4';
const BROUGHT = 'zzasr9';
const GRANTS = 'zzasr10';
const MOVED_IN = 'zzasr11'; // T2: matrix_test → matrix_tools by the archive's ontology
const MOVED_OUT = 'zzasr12'; // T3: matrix_tools → matrix_test
const TOOLS_TABLE_NODE = 'dd73'; // the matrix_table node of matrix_tools
const TEST_TABLE_NODE = 'test24'; // the matrix_table node of matrix_test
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
			tipo: IMAGE,
			parent: 'zzasr2',
			model: 'component_image',
			order_number: 1,
			properties: { max_items_folder: 1000, image_id: STEM_SIBLING },
		},
		{ tipo: STEM_SIBLING, parent: 'zzasr2', model: 'component_input_text', order_number: 2 },
		// T1: a relation holding locators into the skipped tools registry
		{ tipo: GRANTS, parent: 'zzasr2', model: 'component_portal', order_number: 3 },
		// T2 / T3: sections whose table the archive's ontology moves
		{ tipo: MOVED_IN, parent: 'test1', model: 'section', relations: [{ tipo: TEST_TABLE_NODE }] },
		{ tipo: MOVED_OUT, parent: 'test1', model: 'section', relations: [{ tipo: TOOLS_TABLE_NODE }] },
	],
});

let mediaRoot = '';
let crafted = 0;
let holder = 0; // live record holding stem A
let subject = 0; // the archived record
const chunked: number[] = []; // RCY-308: five records restored in chunks of 2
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

const restore = (
	archiveDir: string,
	onExistingRecord: 'refuse' | 'overwrite' = 'refuse',
	chunkRows?: number,
) => restoreArchive({ archiveDir, userId: USER_ID, mediaRoot, onExistingRecord, chunkRows });

/** The resume markers this database holds (dd1604, kind archive_restore). */
const markers = () => listPendingTasksOfKind(ARCHIVE_RESTORE_KIND);

/** An archive of the five chunked records (their lines in id order), `edit` applied per line. */
const chunkedArchive = (edit: (line: ArchiveRecordLine) => ArchiveRecordLine = (line) => line) =>
	craftArchive((craft) => {
		craft.lines = chunked.map((id) =>
			edit(
				mustGet(
					craft.lines.find((line) => line.section_id === id),
					`line ${id}`,
				),
			),
		);
	});

/** A line with its stem replaced. */
function withStem(line: ArchiveRecordLine, stem: string): ArchiveRecordLine {
	const string = JSON.parse(line.columns.string ?? '{}') as Record<string, unknown>;
	string[STEM_SIBLING] = [{ id: 1, lang: 'lg-nolan', value: stem }];
	return { ...line, columns: { ...line.columns, string: JSON.stringify(string) } };
}

/** The section counter as stored. */
async function counterValue(): Promise<number> {
	const rows = (await sql.unsafe(`SELECT value FROM ${counterTableFor(TABLE)} WHERE tipo = $1`, [
		SECTION,
	])) as { value: number }[];
	return Number(mustGet(rows[0], 'the section counter').value);
}

/** An archive of records `ids`, each under its own stem `<RUN>_<name>_<n>`. */
const archiveOfIds = (ids: readonly number[], name: string) =>
	craftArchive((craft) => {
		const template = mustGet(craft.lines[0], 'a line');
		craft.lines = ids.map((id, index) => ({
			...withStem(template, `${RUN}_${name}_${index}`),
			section_id: id,
		}));
	});

beforeAll(async () => {
	await assertTestDatabase('archive_structural_sections_native');
	rmSync(SCRATCH, { recursive: true, force: true });
	mediaRoot = resetMediaRoot(join(SCRATCH, 'media_root'));
	await ensureSituation(SITUATION);
	holder = await createSectionRecord(SECTION, USER_ID);
	await setStem(holder, stemA);
	subject = await createSectionRecord(SECTION, USER_ID);
	await setStem(subject, stemB);
	for (let index = 1; index <= 5; index++) {
		const id = await createSectionRecord(SECTION, USER_ID);
		await setStem(id, `${RUN}_c${index}`);
		chunked.push(id);
	}
	await extractArchive({ sectionTipos: [SECTION], outDir: FULL, mediaRoot });
}, 60_000);

afterAll(async () => {
	for (const marker of await markers()) await deletePendingTask(marker.sectionId);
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

describe('RDA-900: two records that own one media file (a PHP-era shared stem)', () => {
	test('M1 the extraction completes: one copy, one entry per owner; the restore counts one file', async () => {
		const stem = `${RUN}_shared`;
		const base = await counterValue();
		const owners = [base + 1, base + 2];
		const string = { [STEM_SIBLING]: [{ id: 1, lang: 'lg-nolan', value: stem }] };
		const media = { [IMAGE]: [{ id: 1, lang: 'lg-nolan', files_info: [] }] };
		const outDir = join(SCRATCH, 'shared');
		try {
			// planted raw: no door of this engine stores a second record under a held stem
			for (const id of owners) {
				await insertMatrixRecordWithExplicitId(TABLE, SECTION, id, {});
				await sql.unsafe(
					`UPDATE "${TABLE}" SET string = $3::text::jsonb, media = $4::text::jsonb WHERE section_tipo = $1 AND section_id = $2`,
					[SECTION, id, JSON.stringify(string), JSON.stringify(media)],
				);
			}
			const derived = await deriveSectionMediaPaths(SECTION, owners[0] as number, media, {
				mediaRoot,
				snapshot: { string, media },
			});
			const file = mustGet(
				derived.files.find((path) => path.includes(stem)),
				'a path under the shared stem',
			);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, 'shared bytes');
			const { manifest } = await extractArchive({ sectionTipos: [SECTION], outDir, mediaRoot });
			expect(manifest.media.files.map((entry) => entry.section_id)).toEqual(owners);
			expect(new Set(manifest.media.files.map((entry) => entry.path)).size).toBe(1);
			expect(new Set(manifest.media.files.map((entry) => entry.sha256)).size).toBe(1);
			const verified = await verifyArchive(outDir);
			expect(verified.media.file_count).toBe(2);
			// both owners restored over themselves: the one file is asked for once
			const again = await restore(outDir, 'overwrite');
			expect(again.media).toEqual({ copied: 0, unchanged: 1, overwritten: 0 });
			// the file gone, the same restore copies it once
			rmSync(file);
			const copied = await restore(outDir, 'overwrite');
			expect(copied.media).toEqual({ copied: 1, unchanged: 0, overwritten: 0 });
			expect(readFileSync(file, 'utf8')).toBe('shared bytes');
		} finally {
			for (const id of owners) await deleteRow(id);
			for (const marker of await markers()) await deletePendingTask(marker.sectionId);
		}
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

/** `dir` (a crafted archive) given a second section `tipo` of `lines`, its digest and its node. */
async function withSecondSection(
	dir: string,
	tipo: string,
	table: string,
	lines: ArchiveRecordLine[],
): Promise<void> {
	const manifestFile = join(dir, MANIFEST_FILE);
	const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as ArchiveManifest;
	const first = mustGet(manifest.sections[0], 'the extract section');
	const file = first.file.replace(/[^/]+$/, `${tipo}.ndjson`);
	writeFileSync(join(dir, file), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
	manifest.sections.push({
		section_tipo: tipo,
		real_section_tipo: null,
		matrix_table: table,
		record_count: lines.length,
		file,
		sha256: sha256File(join(dir, file)),
	});
	const ontologyFile = join(dir, manifest.ontology.file);
	const ontology = JSON.parse(readFileSync(ontologyFile, 'utf8')) as ArchiveOntology;
	ontology.subtree.push(mustGet(await readDdOntologyRow(tipo), `the ${tipo} node`) as never);
	writeFileSync(ontologyFile, JSON.stringify(ontology));
	manifest.ontology.sha256 = sha256File(ontologyFile);
	manifest.ontology.digest = ontologyDigest(ontology.subtree);
	manifest.ontology.subtree_count = ontology.subtree.length;
	writeFileSync(manifestFile, JSON.stringify(manifest, null, '\t'));
}

describe('owner ruling 2026-12-13: the tools registry is never restored', () => {
	test('T1 a dd1324 (matrix_tools) section is SKIPPED and reported; the rest lands', async () => {
		const tools = (await sql.unsafe(
			"SELECT section_id, data::text AS d, string::text AS s, string->'dd1326'->0->>'value' AS name FROM matrix_tools WHERE section_tipo = 'dd1324' ORDER BY section_id LIMIT 2",
		)) as { section_id: number; d: string | null; s: string | null; name: string }[];
		const registry = mustGet(tools[0], 'a tools registry row (the suite DB registers its tools)');
		const other = mustGet(tools[1], 'a second registry row');
		const born = 888_000 + (process.pid % 1000);
		const absentTool = 900_000 + (process.pid % 1000);
		const toolLocator = (id: number) => ({
			id: 1,
			type: 'dd151',
			section_id: id,
			section_tipo: 'dd1324',
			from_component_tipo: GRANTS,
		});
		let planted: ArchiveRecordLine | null = null;
		const archive = craftArchive((craft) => {
			const line = mustGet(craft.lines[0], 'a line');
			const relation = JSON.stringify({
				[GRANTS]: [toolLocator(Number(registry.section_id)), toolLocator(absentTool)],
			});
			planted = {
				...withStem(line, `${RUN}_t1`),
				section_id: born,
			};
			planted.columns = { ...planted.columns, relation };
			craft.lines = [planted];
		});
		// The ARCHIVE installation's registry: at THIS installation's id of tool A it
		// names tool B (registries number independently); one more tool not
		// installed here. Every other column NULL — any write would show.
		const image = mustGet(planted as ArchiveRecordLine | null, 'the planted line');
		const registryLine = (sectionId: number, name: string): ArchiveRecordLine => ({
			section_id: sectionId,
			columns: {
				...(Object.fromEntries(
					Object.keys(image.columns).map((column) => [column, null]),
				) as ArchiveRecordLine['columns']),
				string: JSON.stringify({ dd1326: [{ id: 1, lang: 'lg-nolan', value: name }] }),
			},
		});
		await withSecondSection(archive, 'dd1324', 'matrix_tools', [
			registryLine(Number(registry.section_id), other.name),
			registryLine(absentTool, `zzasr_tool_absent_${RUN}`),
		]);
		// A media file the skipped section owns: left out of the plan with it (an
		// owner the plan no longer holds would otherwise refuse the restore).
		const toolMedia = `/image/${RUN}_t1/registry_icon.svg`;
		const toolBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
		mkdirSync(dirname(join(archive, mediaArchivePath(toolMedia))), { recursive: true });
		writeFileSync(join(archive, mediaArchivePath(toolMedia)), toolBytes);
		const manifestFile = join(archive, MANIFEST_FILE);
		const withMedia = JSON.parse(readFileSync(manifestFile, 'utf8')) as ArchiveManifest;
		withMedia.media = {
			file_count: 1,
			files: [
				{
					path: toolMedia,
					sha256: createHash('sha256').update(toolBytes).digest('hex'),
					bytes: toolBytes.length,
					section_tipo: 'dd1324',
					section_id: Number(registry.section_id),
				},
			],
		};
		writeFileSync(manifestFile, JSON.stringify(withMedia, null, '\t'));
		const outcome = await restore(archive, 'overwrite');
		expect(outcome.skipped).toEqual([
			{
				section_tipo: 'dd1324',
				table: 'matrix_tools',
				records: 2,
				reason: expect.stringContaining('Register tools'),
			},
		]);
		expect(outcome.records.inserted).toBe(1);
		// THE REFERENCES: tool B's archived id re-pointed to B here; the absent tool dropped.
		const relation = (await sql.unsafe(
			`SELECT relation->$3::text AS grants FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
			[SECTION, born, GRANTS],
		)) as { grants: { section_id: unknown }[] | null }[];
		expect((relation[0]?.grants ?? []).map((item) => Number(item.section_id))).toEqual([
			Number(other.section_id),
		]);
		expect(outcome.skipped_references).toEqual({
			remapped: 1,
			dropped: 1,
			dropped_targets: [
				{
					section_tipo: 'dd1324',
					section_id: absentTool as SectionId,
					name: `zzasr_tool_absent_${RUN}`,
					locators: 1,
					first_holder: `${SECTION}/${born}`,
				},
			],
			dropped_unlisted: 0,
		});
		expect(outcome.locators.dangling).toEqual([]);
		expect(outcome.media.copied).toBe(0);
		expect(await storedString(born)).not.toBeNull();
		const after = (await sql.unsafe(
			"SELECT data::text AS d, string::text AS s FROM matrix_tools WHERE section_tipo = 'dd1324' AND section_id = $1",
			[registry.section_id],
		)) as { d: string | null; s: string | null }[];
		expect(after[0]).toEqual({ d: registry.d, s: registry.s });
		await deleteRow(born);
	}, 60_000);

	test('T1b the dropped list is bounded by weight; a repeated target is one entry', () => {
		const refs: SkippedReferences = {
			sections: new Set(['dd1324']),
			remap: new Map([['dd1324', new Map()]]),
			archivedNames: new Map([['dd1324', new Map([[1, 'tool_one']])]]),
		};
		const ledger = skippedReferenceLedger(emptySkippedReferenceTally());
		const locators = (ids: number[]) =>
			JSON.stringify({
				[GRANTS]: ids.map((id) => ({ type: 'dd151', section_tipo: 'dd1324', section_id: id })),
			});
		// target 1 three times, then DROPPED_TARGETS_LISTED + 5 distinct others
		const others = Array.from({ length: DROPPED_TARGETS_LISTED + 5 }, (_, i) => i + 2);
		const out = rewriteReferenceColumn(locators([1, 1, 1, ...others]), refs, 'zzasr1/7', ledger);
		expect(JSON.parse(out ?? '{}')).toEqual({});
		const tally = ledger.tally;
		expect(tally.dropped).toBe(DROPPED_TARGETS_LISTED + 8);
		expect(tally.dropped_targets.length).toBe(DROPPED_TARGETS_LISTED);
		expect(tally.dropped_unlisted).toBe(6);
		expect(tally.dropped_targets[0]).toEqual({
			section_tipo: 'dd1324',
			section_id: 1 as SectionId,
			name: 'tool_one',
			locators: 3,
			first_holder: 'zzasr1/7',
		});
		expect(tally.dropped_targets[1]?.name).toBeNull();
	});

	test('T1c a dropped target is reported by its record ADDRESS: a numeric string reads as the number, a non-address as null (never a string id)', () => {
		const refs: SkippedReferences = {
			sections: new Set(['dd1324']),
			remap: new Map([['dd1324', new Map()]]),
			archivedNames: new Map([['dd1324', new Map([[4, 'tool_four']])]]),
		};
		const ledger = skippedReferenceLedger(emptySkippedReferenceTally());
		const column = JSON.stringify({
			[GRANTS]: [
				{ type: 'dd151', section_tipo: 'dd1324', section_id: '4' },
				{ type: 'dd151', section_tipo: 'dd1324', section_id: 'not-an-id' },
			],
		});
		rewriteReferenceColumn(column, refs, 'zzasr1/8', ledger);
		expect(ledger.tally.dropped_targets.map((entry) => [entry.section_id, entry.name])).toEqual([
			[4 as SectionId, 'tool_four'],
			[null, null],
		]);
	});

	test('T1d a CARRIED target (resumed run) and a live drop of the same target are ONE entry — a non-address id too', () => {
		const refs: SkippedReferences = {
			sections: new Set(['dd1324']),
			remap: new Map([['dd1324', new Map()]]),
			archivedNames: new Map([['dd1324', new Map()]]),
		};
		const carried = emptySkippedReferenceTally();
		carried.dropped = 2;
		carried.dropped_targets.push(
			{
				section_tipo: 'dd1324',
				section_id: null,
				name: null,
				locators: 1,
				first_holder: 'zzasr1/1',
			},
			{
				section_tipo: 'dd1324',
				section_id: 5 as SectionId,
				name: null,
				locators: 1,
				first_holder: 'zzasr1/1',
			},
		);
		const ledger = skippedReferenceLedger(carried);
		const column = JSON.stringify({
			[GRANTS]: [
				{ type: 'dd151', section_tipo: 'dd1324', section_id: 'abc' },
				{ type: 'dd151', section_tipo: 'dd1324', section_id: '5' },
			],
		});
		rewriteReferenceColumn(column, refs, 'zzasr1/2', ledger);
		expect(ledger.tally.dropped_targets.map((entry) => [entry.section_id, entry.locators])).toEqual(
			[
				[null, 2],
				[5 as SectionId, 2],
			],
		);
	});

	test('T4 a record pointing into dd1324 archived WITHOUT dd1324 is refused at plan time, naming the fix (RCZ-067)', async () => {
		const tools = (await sql.unsafe(
			"SELECT section_id FROM matrix_tools WHERE section_tipo = 'dd1324' ORDER BY section_id LIMIT 1",
		)) as { section_id: number }[];
		// an id THIS installation's registry holds: keyed on the archive's sections,
		// it counted resolved_in_destination and bound to whatever tool is here
		const registryId = Number(mustGet(tools[0], 'a tools registry row').section_id);
		const born = 886_000 + (process.pid % 1000);
		const archive = craftArchive((craft) => {
			const line = withStem(mustGet(craft.lines[0], 'a line'), `${RUN}_t4`);
			const relation = JSON.stringify({
				[GRANTS]: [{ id: 1, type: 'dd151', section_tipo: 'dd1324', section_id: registryId }],
			});
			craft.lines = [{ section_id: born, columns: { ...line.columns, relation } }];
		});
		const tmBefore = await tmRows(SECTION, born);
		const result = await refusal(() => restore(archive));
		expect(result.code).toBe('archive.refused');
		expect(result.message).toContain("'dd1324'");
		expect(result.message).toContain('extract');
		expect(result.message).toContain('Nothing was written');
		expect(await storedString(born)).toBeNull();
		expect(await tmRows(SECTION, born)).toBe(tmBefore);
		expect(await markers()).toEqual([]);
	}, 60_000);

	test('T4b a record pointing into dd996 (no identity) archived without it: the locator is DROPPED and listed, never bound by id (RCZ-067)', async () => {
		// any id: allowExternal on, keyed on the archive's sections the locator was
		// written by that id (resolved here or dangling) — now it is dropped first
		const configId = 1;
		const born = 885_000 + (process.pid % 1000);
		const archive = craftArchive((craft) => {
			const line = withStem(mustGet(craft.lines[0], 'a line'), `${RUN}_t4b`);
			const relation = JSON.stringify({
				[GRANTS]: [{ id: 1, type: 'dd151', section_tipo: 'dd996', section_id: configId }],
			});
			craft.lines = [{ section_id: born, columns: { ...line.columns, relation } }];
		});
		try {
			const outcome = await restoreArchive({
				archiveDir: archive,
				userId: USER_ID,
				mediaRoot,
				allowExternal: true,
			});
			expect(outcome.locators.resolved_in_destination).toBe(0);
			expect(outcome.locators.dangling).toEqual([]);
			expect(outcome.skipped_references.dropped).toBe(1);
			expect(outcome.skipped_references.dropped_targets).toEqual([
				{
					section_tipo: 'dd996',
					section_id: configId as SectionId,
					name: null,
					locators: 1,
					first_holder: `${SECTION}/${born}`,
				},
			]);
			const relation = (await sql.unsafe(
				`SELECT relation->$3::text AS grants FROM "${TABLE}" WHERE section_tipo = $1 AND section_id = $2`,
				[SECTION, born, GRANTS],
			)) as { grants: unknown }[];
			expect(relation[0]?.grants ?? null).toBeNull();
		} finally {
			await deleteRow(born);
		}
	}, 60_000);

	for (const [leg, tipo, from, to, archivedTable] of [
		['T2', MOVED_IN, TEST_TABLE_NODE, TOOLS_TABLE_NODE, TABLE],
		['T3', MOVED_OUT, TOOLS_TABLE_NODE, TEST_TABLE_NODE, 'matrix_tools'],
	] as const) {
		test(`${leg} the archive's ontology moves ${tipo} (${from} → ${to}) — refused after the ontology, no row`, async () => {
			const born = 887_000 + (process.pid % 1000);
			const node = mustGet(await readDdOntologyRow(tipo), `the ${tipo} node`);
			const archive = craftArchive((craft) => {
				const section = mustGet(craft.manifest.sections[0], 'the extract section');
				section.section_tipo = tipo;
				section.real_section_tipo = null;
				section.matrix_table = archivedTable;
				craft.ontology.subtree = [
					...craft.ontology.subtree,
					{ ...node, relations: [{ tipo: to }] } as never,
				];
				const line = mustGet(craft.lines[0], 'a line');
				craft.lines = [{ ...withStem(line, `${RUN}_${leg}`), section_id: born }];
			});
			try {
				const result = await refusal(() =>
					restoreArchive({
						archiveDir: archive,
						userId: USER_ID,
						mediaRoot,
						onExistingRecord: 'refuse',
						onOntologyConflict: 'overwrite',
					}),
				);
				expect(result.code).toBe('archive.refused');
				expect(result.message).toContain(tipo);
				expect(result.message).toContain('into or out of');
				for (const table of [TABLE, 'matrix_tools']) {
					const rows = (await sql.unsafe(
						`SELECT count(*)::int AS n FROM "${table}" WHERE section_tipo = $1`,
						[tipo],
					)) as { n: number }[];
					expect(rows[0]?.n, `${table} rows of ${tipo}`).toBe(0);
				}
				// the move itself DID commit (the ontology goes first, by design)
				expect((await readDdOntologyRow(tipo))?.relations).toEqual([{ tipo: to }]);
			} finally {
				for (const table of [TABLE, 'matrix_tools']) {
					await sql.unsafe(`DELETE FROM "${table}" WHERE section_tipo = $1`, [tipo]);
				}
				await ensureSituation(SITUATION); // the node back to its own table
			}
		}, 60_000);
	}
});

describe('RCY-308 / RCX-182: streamed, chunked, resumable', () => {
	test('C1 a refusal mid-archive keeps the committed chunks; the same archive resumes after them', async () => {
		const [c1, c2, c3, c4, c5] = chunked as [number, number, number, number, number];
		// c3 (the first row of the SECOND chunk) claims the holder's stem.
		const archive = chunkedArchive((line) =>
			line.section_id === c3 ? withStem(line, stemA) : line,
		);
		for (const id of chunked) await deleteRow(id);
		const tmBefore = await tmRows(SECTION, c1);
		expect((await refusal(() => restore(archive, 'refuse', 2))).code).toBe('media.stem_in_use');
		expect(await storedString(c1)).not.toBeNull();
		expect(await storedString(c2)).not.toBeNull();
		for (const id of [c3, c4, c5]) expect(await storedString(id), `row ${id}`).toBeNull();
		const [marker] = await markers();
		expect(marker?.payload).toMatchObject({ section_index: 0, lines_done: 2 });
		// the cause fixed: the holder moves off the stem; the SAME archive again
		await setStem(holder, `${RUN}_moved`);
		try {
			const outcome = await restore(archive, 'refuse', 2);
			expect(outcome.resumed).toEqual({ section_index: 0, lines_done: 2 });
			expect(outcome.records.inserted).toBe(3);
			for (const id of chunked) expect(await storedString(id), `row ${id}`).not.toBeNull();
			// rows 1–2 were not written again: one restore audit row each
			expect(await tmRows(SECTION, c1)).toBe(tmBefore + 1);
			expect(await markers()).toEqual([]);
		} finally {
			// c3 gives the stem back before the holder takes it again (S1/S2's state)
			if ((await storedString(c3)) !== null) await setStem(c3, `${RUN}_c3`);
			await setStem(holder, stemA);
		}
	}, 120_000);

	test('C2 a marker whose process is ALIVE refuses; once it is gone the run takes it over', async () => {
		const archive = chunkedArchive();
		const [c1] = chunked as [number];
		const ghost = `c4-ghost-${RUN}`;
		// a stopped run that committed the first line, owned by a LIVE process
		const reserved = await sql.reserve();
		try {
			await reserved.unsafe('SELECT pg_advisory_lock($1::int, hashtext($2))', [
				PROCESS_LIVENESS_LOCK_CLASS,
				ghost,
			]);
			const planted = await plantMarker(archive, ghost, 1);
			const result = await refusal(() => restore(archive, 'overwrite'));
			expect(result.code).toBe('archive.refused');
			expect(result.message).toContain('running in another process');
			expect((await markers()).map((m) => m.sectionId)).toEqual([planted]);
			await reserved.unsafe('SELECT pg_advisory_unlock($1::int, hashtext($2))', [
				PROCESS_LIVENESS_LOCK_CLASS,
				ghost,
			]);
			const outcome = await restore(archive, 'overwrite');
			expect(outcome.resumed).toEqual({ section_index: 0, lines_done: 1 });
			expect(outcome.records.overwritten).toBe(chunked.length - 1);
			expect(await markers()).toEqual([]);
			expect(await storedString(c1)).not.toBeNull();
		} finally {
			reserved.release();
		}
	}, 120_000);

	test('C4 a stopped run reports the drops its committed rows made, and the resumed run reports them again (RCZ-260)', async () => {
		const [c1, c2] = chunked as [number, number];
		const absentTool = 899_000 + (process.pid % 1000);
		const toolName = `zzasr_tool_c4_${RUN}`;
		// c1 (chunk 1 of chunks of 1) holds a grant to a tool this installation lacks;
		// c2 (chunk 2) claims the holder's stem and stops the run
		const archive = chunkedArchive((line) => {
			if (line.section_id === c2) return withStem(line, stemA);
			if (line.section_id !== c1) return line;
			const relation = JSON.stringify({
				[GRANTS]: [{ id: 1, type: 'dd151', section_tipo: 'dd1324', section_id: absentTool }],
			});
			return { ...line, columns: { ...line.columns, relation } };
		});
		const nulls = Object.fromEntries(
			Object.keys(
				mustGet(readArchiveLines(join(archive, 'records', `${SECTION}.ndjson`))[0], 'a line')
					.columns,
			).map((column) => [column, null]),
		) as ArchiveRecordLine['columns'];
		await withSecondSection(archive, 'dd1324', 'matrix_tools', [
			{
				section_id: absentTool,
				columns: {
					...nulls,
					string: JSON.stringify({ dd1326: [{ id: 1, lang: 'lg-nolan', value: toolName }] }),
				},
			},
		]);
		for (const id of chunked) await deleteRow(id);
		const logged: string[] = [];
		const info = console.info;
		console.info = (...args: unknown[]) => {
			logged.push(args.map(String).join(' '));
		};
		try {
			expect((await refusal(() => restore(archive, 'refuse', 1))).code).toBe('media.stem_in_use');
		} finally {
			console.info = info;
		}
		expect(await storedString(c1)).not.toBeNull();
		// the STOPPED run said what its committed rows dropped
		expect(
			logged.filter((line) => line.includes(`dd1324/${absentTool}`) && line.includes(toolName)),
		).toHaveLength(1);
		await setStem(holder, `${RUN}_moved_c4`);
		try {
			const outcome = await restore(archive, 'refuse', 1);
			expect(outcome.resumed).toEqual({ section_index: 0, lines_done: 1 });
			// the RESUMED run's report carries the stopped run's drop (its rows were not re-read)
			expect(outcome.skipped_references.dropped).toBe(1);
			expect(outcome.skipped_references.dropped_targets).toEqual([
				{
					section_tipo: 'dd1324',
					section_id: absentTool as SectionId,
					name: toolName,
					locators: 1,
					first_holder: `${SECTION}/${c1}`,
				},
			]);
			expect(await markers()).toEqual([]);
		} finally {
			if ((await storedString(c2)) !== null) await setStem(c2, `${RUN}_c2`);
			await setStem(holder, stemA);
		}
	}, 120_000);

	test('C5 a create during a chunked restore is born ABOVE the archived range; a record born at a pending id since the plan is refused on resume, even with overwrite (RCZ-245)', async () => {
		// archived ids ABOVE the section's counter: the chunks are what would raise it
		const base = (await counterValue()) + 10;
		const ids = [1, 2, 3, 4, 5].map((offset) => base + offset);
		const template = mustGet(
			readArchiveLines(join(FULL, 'records', `${SECTION}.ndjson`))[0],
			'a line',
		);
		// chunks of 2: chunk 1 commits ids[0..1]; ids[2] claims the holder's stem and stops the run
		const archive = craftArchive((craft) => {
			craft.lines = ids.map((id, index) => ({
				...withStem(template, index === 2 ? stemA : `${RUN}_c5_${index}`),
				section_id: id,
			}));
		});
		let userRecord = 0;
		try {
			expect((await refusal(() => restore(archive, 'overwrite', 2))).code).toBe(
				'media.stem_in_use',
			);
			expect(await storedString(ids[1] as number)).not.toBeNull();
			// a cataloguer creates a record while the restore is stopped
			userRecord = await createSectionRecord(SECTION, USER_ID);
			expect(userRecord, 'born above the archived range').toBeGreaterThan(base + 5);
			// an explicit-id door plants a record at a pending archived id meanwhile
			await insertMatrixRecordWithExplicitId(TABLE, SECTION, ids[3] as number, {});
			const planted = await storedString(ids[3] as number);
			await setStem(holder, `${RUN}_moved_c5`);
			const refused = await refusal(() => restore(archive, 'overwrite', 2));
			expect(refused.code).toBe('archive.refused');
			expect(refused.message).toContain(`${SECTION}/${ids[3]}`);
			expect(await storedString(ids[3] as number)).toBe(planted);
			// moved away, the SAME restore resumes and completes; the user's record untouched
			await deleteRow(ids[3] as number);
			const userBefore = await storedString(userRecord);
			const outcome = await restore(archive, 'overwrite', 2);
			expect(outcome.resumed).toEqual({ section_index: 0, lines_done: 2 });
			expect(outcome.records).toEqual({ inserted: 3, overwritten: 0 });
			expect(await storedString(userRecord)).toBe(userBefore);
			expect(await markers()).toEqual([]);
		} finally {
			for (const marker of await markers()) await deletePendingTask(marker.sectionId);
			for (const id of [...ids, userRecord]) if (id !== 0) await deleteRow(id);
			await setStem(holder, stemA);
		}
	}, 120_000);

	test('C6 a record born between the plan and the reservation, NOTHING committed: every later run refuses it too, and moved away the restore completes (RDA-945)', async () => {
		const base = await counterValue();
		const ids = [1, 2].map((offset) => base + 10 + offset);
		const archive = archiveOfIds(ids, 'c6');
		const born = ids[0] as number;
		// the window: the marker is claimed after the plan and before the counter is raised
		const raise = matrixWrite.raiseSectionCounterTo;
		const window = spyOn(matrixWrite, 'raiseSectionCounterTo').mockImplementation(
			async (...args) => {
				await insertMatrixRecordWithExplicitId(TABLE, SECTION, born, {});
				window.mockRestore();
				return raise(...args);
			},
		);
		try {
			for (const run of ['first', 'second', 'third']) {
				const refused = await refusal(() => restore(archive, 'overwrite'));
				expect(refused.code, run).toBe('archive.refused');
				expect(refused.message, run).toContain(`${SECTION}/${born}`);
				expect(await storedString(born), run).toBe('NULL');
			}
			await deleteRow(born);
			const outcome = await restore(archive, 'overwrite');
			expect(outcome.records).toEqual({ inserted: 2, overwritten: 0 });
			expect(await markers()).toEqual([]);
		} finally {
			window.mockRestore();
			for (const marker of await markers()) await deletePendingTask(marker.sectionId);
			for (const id of ids) await deleteRow(id);
		}
	}, 120_000);

	test('C7 a committed record deleted before the resume is written again, never counted as done (RDA-1744)', async () => {
		const [c1, c2, c3, c4] = chunked as [number, number, number, number];
		const archive = chunkedArchive((line) =>
			line.section_id === c4 ? withStem(line, stemA) : line,
		);
		for (const id of chunked) await deleteRow(id);
		expect((await refusal(() => restore(archive, 'refuse', 1))).code).toBe('media.stem_in_use');
		await deleteRow(c1);
		await deleteRow(c3);
		const kept = await tmRows(SECTION, c2);
		// stopped again on the same row: the lost ones are back, the marker did not move
		expect((await refusal(() => restore(archive, 'refuse', 1))).code).toBe('media.stem_in_use');
		for (const id of [c1, c2, c3]) expect(await storedString(id), `row ${id}`).not.toBeNull();
		expect((await markers())[0]?.payload).toMatchObject({ section_index: 0, lines_done: 3 });
		await deleteRow(c1);
		await setStem(holder, `${RUN}_moved_c7`);
		try {
			const outcome = await restore(archive, 'refuse', 1);
			expect(outcome.resumed).toEqual({ section_index: 0, lines_done: 3 });
			// c1 again, then the pending c4 and c5
			expect(outcome.records).toEqual({ inserted: 3, overwritten: 0 });
			for (const id of chunked) expect(await storedString(id), `row ${id}`).not.toBeNull();
			expect(await tmRows(SECTION, c2), 'a present committed row is not written again').toBe(kept);
			expect(await markers()).toEqual([]);
		} finally {
			for (const marker of await markers()) await deletePendingTask(marker.sectionId);
			if ((await storedString(c4)) !== null) await setStem(c4, `${RUN}_c4`);
			await setStem(holder, stemA);
		}
	}, 120_000);

	test('O1 an overwrite records the row it replaces first, and that row can be put back (RDA-1708)', async () => {
		const [c1] = chunked as [number];
		const archive = chunkedArchive();
		await setStem(c1, `${RUN}_only_here`);
		await sql.unsafe(
			'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
			[SECTION, c1],
		); // = a value an import left, with no history
		const live = await storedString(c1);
		await restore(archive, 'overwrite');
		expect(await storedString(c1)).not.toBe(live);
		const rows = (await sql.unsafe(
			`SELECT id, tipo, data, (data->'string')::text AS string FROM matrix_time_machine
			  WHERE section_tipo = $1 AND section_id = $2 ORDER BY id`,
			[SECTION, c1],
		)) as { id: number; tipo: string; data: unknown; string: string }[];
		expect(rows.map((row) => [row.tipo, row.string])).toEqual([
			[SECTION, live],
			[SECTION, await storedString(c1)],
		] as never);
		const before = mustGet(rows[0], 'the replaced row');
		await restoreSectionRow(before.data, Number(before.id), SECTION, c1, USER_ID);
		expect(await storedString(c1)).toBe(live);
	}, 60_000);

	test('C3 verify streams the records file: a ~100 MB file is never held whole', async () => {
		const archive = chunkedArchive();
		const manifestPath = join(archive, MANIFEST_FILE);
		const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ArchiveManifest;
		const section = mustGet(manifest.sections[0], 'the section');
		const recordsFile = join(archive, section.file);
		const template = withStem(
			mustGet(readArchiveLines(recordsFile)[0], 'a line'),
			'x'.repeat(2_000),
		);
		const LINES = 32_000;
		const body: string[] = [];
		for (let index = 1; index <= LINES; index++)
			body.push(JSON.stringify({ ...template, section_id: index }));
		writeFileSync(recordsFile, `${body.join('\n')}\n`);
		body.length = 0;
		section.record_count = LINES;
		section.sha256 = sha256File(recordsFile);
		writeFileSync(manifestPath, JSON.stringify(manifest, null, '\t'));
		const bytes = Bun.file(recordsFile).size;
		expect(bytes, 'FLOOR: the file is large').toBeGreaterThan(60_000_000);
		Bun.gc(true);
		const base = process.memoryUsage().heapUsed;
		let peak = base;
		const sampler = setInterval(() => {
			peak = Math.max(peak, process.memoryUsage().heapUsed);
		}, 1);
		try {
			expect((await verifyArchive(archive)).sections[0]?.record_count).toBe(LINES);
		} finally {
			clearInterval(sampler);
		}
		peak = Math.max(peak, process.memoryUsage().heapUsed);
		expect(peak - base, `peak heap growth ${peak - base} for a ${bytes}-byte file`).toBeLessThan(
			bytes / 4,
		);
	}, 120_000);
});

/** A records file's lines, parsed (small files only). */
function readArchiveLines(file: string): ArchiveRecordLine[] {
	return readFileSync(file, 'utf8')
		.split('\n')
		.filter((raw) => raw !== '')
		.map((raw) => JSON.parse(raw) as ArchiveRecordLine);
}

/** A resume marker for `archive` at `linesDone` of its section, stamped as owned by `owner`. */
async function plantMarker(archive: string, owner: string, linesDone: number): Promise<number> {
	const { insertPendingTask } = await import('../../src/core/section_record/pending_task_store.ts');
	const id = await insertPendingTask({
		kind: ARCHIVE_RESTORE_KIND,
		target: { sectionTipo: SECTION, sectionId: 0 },
		payload: {
			v: 1,
			manifest_sha256: sha256File(join(archive, MANIFEST_FILE)),
			section_index: 0,
			lines_done: linesDone,
			// what the stopped run's plan found existing (its overwrite consent): the chunked rows
			existing: { [SECTION]: chunked.map((id) => [id, id]) },
		},
		actor: USER_ID,
		now: new Date(),
	});
	await sql.unsafe(
		`UPDATE matrix_pending_task SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{owner_boot}', to_jsonb($2::text))
		  WHERE section_tipo = 'dd1604' AND section_id = $1`,
		[id, owner],
	);
	return id;
}
