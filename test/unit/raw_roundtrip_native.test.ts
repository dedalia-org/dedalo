/**
 * THE ARCHIVE ROUND TRIP — `src/core/archive/` extract → restore is LOSSLESS
 * for every component model of the registry (audit 2026-08-26 P1-10; DATA-10,
 * DATA-13).
 *
 * THE RECONSTRUCTION TEST the audit asked for: a section set is BUILT (the
 * zzarc situation — every registry model holding a stored value, two raw-planted
 * twins the JS value path cannot express, real media files in a marked scratch
 * root), extracted, then DROPPED — rows, ontology nodes, counters, media — so
 * the database and the media tree no longer hold it; then restored from the
 * artifact alone, and the eleven jsonb columns of every record are asserted
 * BYTE-EQUAL to the pre-drop snapshot, the ontology rows structurally equal,
 * the media files digest-identical. The suite database is the destination
 * (the engine pool binds one database); "a database that no longer holds it"
 * is what the drop establishes.
 *
 * CENSUS: TOTAL over `allComponentModels()` — every registry model with a
 * storage column must hold a value in the situation (floor asserted), the
 * models storing nothing are the ENUMERATED shrink-only exemption list with a
 * reason each (`ZZARC_STORAGE_EXEMPT`). The audit found the CSV loss by exactly
 * this sweep; the gate makes the sweep permanent.
 *
 * POSITIVE CONTROLS: the raw `1.10` numeric (a parse/stringify hop makes it
 * `1.1`), the U+2028 / U+2029 line separators (a reader that ends a line there
 * cuts the record in two: RDA-867), the `<br>`/newline text_area value (the CSV door rewrites it), the
 * geolocation item `id` (the CSV door drops it), a sparse record whose NULL
 * columns must come back NULL, and a tampered records file that the restore
 * refuses by digest.
 *
 * VIRTUAL SECTIONS (the commonest section family of a heritage install — every
 * thesaurus hierarchy, every alias): their records store under the REAL
 * section's component tipos, so an archive of the virtual section ALONE must
 * carry the real section's subtree or its column keys are defined nowhere in
 * the artifact. The situation holds one (zzarc30 over zzarc10); the
 * self-description invariant — every column key of every archived record is a
 * row of ontology.json subtree — is asserted over the whole set AND over the
 * virtual-alone extraction, and the virtual section rides the round trip.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as nodeFs from 'node:fs';
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import * as nodeFsPromises from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { extractArchive } from '../../src/core/archive/extract.ts';
import {
	type ArchiveManifest,
	MANIFEST_FILE,
	NOT_ARCHIVED,
	ontologyDigest,
	ontologyRowsEqual,
	readArchiveOntology,
	readArchiveRecords,
	readManifest,
	sha256File,
	sha256Hex,
} from '../../src/core/archive/manifest.ts';
import { restoreArchive, verifyArchive } from '../../src/core/archive/restore.ts';
import { getComponentModel } from '../../src/core/components/registry.ts';
import { readDdOntologyRow } from '../../src/core/db/dd_ontology.ts';
import {
	MATRIX_JSONB_COLUMNS,
	type MatrixRecord,
	readMatrixRecordBatch,
} from '../../src/core/db/matrix.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { DedaloError, isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import { tempSibling } from '../../src/core/media/atomic.ts';
import * as mountedTree from '../../src/core/media/mounted_tree.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import {
	type RagRecordEvent,
	registerRagRecordHook,
} from '../../src/core/section_record/save_event.ts';
import { DEDALO_ENGINE_VERSION } from '../../src/core/update/build_stamp.ts';
import { DEDALO_DATA_VERSION, formatVersion } from '../../src/core/update/version.ts';
import { childDriver, repoModule } from '../helpers/child_driver.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';
import { scratchRunEntries } from '../helpers/scratch_run_entries.ts';
import { markProcessesDir } from '../helpers/test_media_root.ts';
import {
	dropSituation,
	ensureZzarc,
	plantZzarcMedia,
	storageModelsOfRegistry,
	VALUE_BY_MODEL,
	ZZARC_ARCHIVED_IDS,
	ZZARC_ARCHIVED_SECTIONS,
	ZZARC_EXTERNAL_DANGLING,
	ZZARC_EXTERNAL_EXISTING,
	ZZARC_MAIN,
	ZZARC_MAIN_IDS,
	ZZARC_RAW_NUMBER,
	ZZARC_STORAGE_EXEMPT,
	ZZARC_TARGET,
	ZZARC_TARGET_CHILD,
	ZZARC_TARGET_IDS,
	ZZARC_VIRTUAL,
	ZZARC_VIRTUAL_IDS,
	zzarcSituation,
} from '../helpers/zzarc_archive_situation.ts';
import { zzarcMediaDigests } from '../helpers/zzarc_media_digests.ts';

const SCRATCH = scratchDir('archive_roundtrip');
const MEDIA_ROOT = join(SCRATCH, 'media_root');
const ARCHIVE = join(SCRATCH, 'archive');
const VIRTUAL_ALONE = join(SCRATCH, 'archive_virtual_alone');
const s = zzarcSituation();
/** plantZzarcMedia: an image quality, its thumb, the av posterframe, the image's SVG envelope. */
const ZZARC_MEDIA_FILES = 4;
const RECORD_COUNT = ZZARC_ARCHIVED_IDS.reduce((n, [, ids]) => n + ids.length, 0);

/** rawText of every record of the archived sections, keyed `tipo/id`. */
async function snapshotRows(): Promise<Map<string, MatrixRecord['rawText']>> {
	const out = new Map<string, MatrixRecord['rawText']>();
	for (const [tipo, ids] of ZZARC_ARCHIVED_IDS) {
		const table = await getMatrixTableFromTipo(tipo);
		if (table === null) continue;
		const rows = await readMatrixRecordBatch(table, tipo, [...ids]);
		for (const [id, row] of rows) out.set(`${tipo}/${id}`, row.rawText);
	}
	return out;
}

/**
 * The self-description invariant of an artifact: every column key of every
 * archived record (a component tipo) is a row of ontology.json `subtree`.
 * Returns the undefined keys, `tipo/id.column:key`, so a failure names them.
 */
async function undefinedColumnKeys(archiveDir: string, m: ArchiveManifest): Promise<string[]> {
	const defined = new Set(readArchiveOntology(archiveDir, m).subtree.map((row) => row.tipo));
	const undefinedKeys: string[] = [];
	for (const section of m.sections) {
		for (const line of await readArchiveRecords(archiveDir, section)) {
			for (const [column, text] of Object.entries(line.columns)) {
				if (text === null || column === 'data' || column === 'meta') continue;
				for (const key of Object.keys(JSON.parse(text) as Record<string, unknown>)) {
					if (!defined.has(key)) {
						undefinedKeys.push(`${section.section_tipo}/${line.section_id}.${column}:${key}`);
					}
				}
			}
		}
	}
	return undefinedKeys;
}

let before: Map<string, MatrixRecord['rawText']>;
let beforeOntology: Map<string, Awaited<ReturnType<typeof readDdOntologyRow>>>;
let beforeMedia: Map<string, string>;
let manifest: ArchiveManifest;

beforeAll(async () => {
	if (!DB_READY) return;
	rmSync(SCRATCH, { recursive: true, force: true });
	resetMediaRoot(MEDIA_ROOT);
	await dropSituation(s);
	await ensureZzarc(s);
	plantZzarcMedia(MEDIA_ROOT);
	before = await snapshotRows();
	beforeOntology = new Map();
	for (const node of s.nodes) beforeOntology.set(node.tipo, await readDdOntologyRow(node.tipo));
	beforeMedia = zzarcMediaDigests(MEDIA_ROOT);
	manifest = (
		await extractArchive({
			sectionTipos: [...ZZARC_ARCHIVED_SECTIONS],
			outDir: ARCHIVE,
			mediaRoot: MEDIA_ROOT,
		})
	).manifest;
});

afterAll(async () => {
	if (DB_READY) expect(await dropSituation(s)).toBe(0);
	rmSync(SCRATCH, { recursive: true, force: true });
});

describe.if(DB_READY)('census — every registry model stores a value in the situation', () => {
	test('TOTAL over allComponentModels(): every storage model has a stored value; exemptions enumerated with reasons', () => {
		const models = storageModelsOfRegistry();
		expect(models.length).toBeGreaterThan(35);
		const missing = models.filter((m) => !(m in VALUE_BY_MODEL));
		expect(missing).toEqual([]);
		// The exemption list is PINNED (set equality), not merely reasoned: an
		// exempt model with a substantive-looking reason would otherwise narrow the
		// TOTAL sweep silently for any model that shares a jsonb column. And the
		// stated reason is asserted MECHANICALLY: the one exempt model is the one
		// whose descriptor column is the structural `section_id`, never a jsonb one.
		expect(Object.keys(ZZARC_STORAGE_EXEMPT)).toEqual(['component_section_id']);
		for (const [model, reason] of Object.entries(ZZARC_STORAGE_EXEMPT)) {
			expect(reason.length).toBeGreaterThan(20);
			expect(model in VALUE_BY_MODEL).toBe(false);
			expect(getComponentModel(model)?.column).toBe('section_id');
			expect(MATRIX_JSONB_COLUMNS as readonly string[]).not.toContain('section_id');
		}
		// Positive control of the pin: a model that SHARES a jsonb column with
		// others (component_info stores in `misc`, as its alias component_state
		// does) is NOT exempt — added to the list, it would fail the set equality
		// above even though no column of zzarc1/1 would go NULL.
		expect(getComponentModel('component_info')?.column).toBe('misc');
		expect('component_info' in VALUE_BY_MODEL).toBe(true);
		expect('component_state' in VALUE_BY_MODEL).toBe(true);
		// Every planted value really landed in its column of zzarc1/1.
		const row = before.get(`${ZZARC_MAIN}/1`) as MatrixRecord['rawText'];
		for (const { tipo, column } of Object.values(VALUE_BY_MODEL)) {
			expect(row[column as keyof typeof row], `${tipo} in ${column}`).toContain(`"${tipo}"`);
		}
		// All eleven columns are non-null on the full record (the byte check covers them all).
		for (const column of MATRIX_JSONB_COLUMNS) expect(row[column], column).not.toBeNull();
	});
});

describe.if(DB_READY)('the artifact is complete and self-describing', () => {
	test('RCZ-231 the archive is owner-only on disk: every directory 0700, every file 0600 (records carry password hashes and tool secrets verbatim)', () => {
		const dirs: string[] = [];
		const files: string[] = [];
		const walk = (dir: string): void => {
			dirs.push(dir);
			for (const name of scratchRunEntries(dir)) {
				const path = join(dir, name);
				if (lstatSync(path).isDirectory()) walk(path);
				else files.push(path);
			}
		};
		walk(ARCHIVE);
		// FLOOR: the walk saw the whole archive (manifest, ontology, one records file per section, the media)
		expect(dirs.length).toBeGreaterThan(3);
		expect(files.length).toBe(2 + manifest.sections.length + manifest.media.file_count);
		const modeOf = (path: string) => (statSync(path).mode & 0o777).toString(8);
		expect(
			dirs.filter((dir) => modeOf(dir) !== '700').map((dir) => `${dir} ${modeOf(dir)}`),
		).toEqual([]);
		expect(
			files.filter((file) => modeOf(file) !== '600').map((file) => `${file} ${modeOf(file)}`),
		).toEqual([]);
	});

	test('manifest: engine version, sections with table + counts, ontology digest, per-file digests, media, not_archived', async () => {
		// the DATA version, never the release identity (engineering/ARCHIVE_FORMAT.md)
		expect(manifest.engine_version).toBe(formatVersion(DEDALO_DATA_VERSION));
		// RDA-1139: the release beside it, in its own key
		expect(manifest.engine_release).toBe(DEDALO_ENGINE_VERSION);
		expect(readManifest(ARCHIVE).engine_release).toBe(DEDALO_ENGINE_VERSION);
		expect(
			manifest.sections.map((x) => [
				x.section_tipo,
				x.real_section_tipo,
				x.matrix_table,
				x.record_count,
			]),
		).toEqual([
			[ZZARC_MAIN, null, 'matrix_test', ZZARC_MAIN_IDS.length],
			[ZZARC_TARGET, null, 'matrix_test', ZZARC_TARGET_IDS.length],
			[ZZARC_VIRTUAL, ZZARC_TARGET, 'matrix_test', ZZARC_VIRTUAL_IDS.length],
		]);
		expect(manifest.ontology.digest).toMatch(/^[0-9a-f]{64}$/);
		// MAIN + its model children, TARGET + its child, VIRTUAL + its own decoration.
		expect(manifest.ontology.subtree_count).toBe(1 + Object.keys(VALUE_BY_MODEL).length + 2 + 2);
		expect(manifest.ontology.referenced_count).toBeGreaterThan(3); // model nodes, test24, zzarc20
		expect(manifest.media.file_count).toBe(ZZARC_MEDIA_FILES);
		expect(manifest.not_archived).toEqual([...NOT_ARCHIVED]);
		// readManifest re-verifies every digest; verifyArchive parses everything.
		expect(readManifest(ARCHIVE).ontology.sha256).toBe(manifest.ontology.sha256);
		expect((await verifyArchive(ARCHIVE)).sections.length).toBe(ZZARC_ARCHIVED_SECTIONS.length);
		// SELF-DESCRIPTION over the whole set: no record column key without a definition.
		expect(await undefinedColumnKeys(ARCHIVE, manifest)).toEqual([]);
	});

	test('a VIRTUAL section archived ALONE carries its real section: every column key defined, real_section_tipo named, verify refuses an artifact that is not self-describing', async () => {
		// The virtual record's only key is the REAL section's child — the
		// self-description invariant is vacuous unless the walk really sees it.
		const alone = (
			await extractArchive({
				sectionTipos: [ZZARC_VIRTUAL],
				outDir: VIRTUAL_ALONE,
				mediaRoot: MEDIA_ROOT,
			})
		).manifest;
		expect(alone.sections.map((x) => [x.section_tipo, x.real_section_tipo])).toEqual([
			[ZZARC_VIRTUAL, ZZARC_TARGET],
		]);
		const subtree = readArchiveOntology(VIRTUAL_ALONE, alone).subtree.map((row) => row.tipo);
		expect(subtree).toContain(ZZARC_VIRTUAL);
		expect(subtree).toContain('zzarc3001'); // the virtual section's OWN decoration child
		expect(subtree).toContain(ZZARC_TARGET); // the REAL section …
		expect(subtree).toContain(ZZARC_TARGET_CHILD); // … and the child that defines the record's key
		expect(subtree).not.toContain(ZZARC_MAIN); // the walk is the real section's subtree, not the TLD
		const lines = await readArchiveRecords(
			VIRTUAL_ALONE,
			alone.sections[0] as ArchiveManifest['sections'][0],
		);
		expect(lines.map((l) => l.section_id)).toEqual([...ZZARC_VIRTUAL_IDS]);
		expect(lines[0]?.columns.string).toContain(`"${ZZARC_TARGET_CHILD}"`);
		expect(await undefinedColumnKeys(VIRTUAL_ALONE, alone)).toEqual([]);
		// Positive control of the walk: the same artifact with the real section's
		// subtree cut out of ontology.json is the reviewer's refuted shape — the
		// invariant names every orphaned key, and verify refuses the artifact
		// (digest first; with the digest re-stamped, the self-description check).
		const ontologyPath = join(VIRTUAL_ALONE, alone.ontology.file);
		const manifestPath = join(VIRTUAL_ALONE, MANIFEST_FILE);
		const originalOntology = readFileSync(ontologyPath, 'utf8');
		const originalManifest = readFileSync(manifestPath, 'utf8');
		try {
			const cut = JSON.parse(originalOntology) as ReturnType<typeof readArchiveOntology>;
			cut.subtree = cut.subtree.filter(
				(row) => row.tipo !== ZZARC_TARGET && row.tipo !== ZZARC_TARGET_CHILD,
			);
			const cutText = JSON.stringify(cut);
			writeFileSync(ontologyPath, cutText);
			await expect(verifyArchive(VIRTUAL_ALONE)).rejects.toThrow(/sha256 mismatch/);
			const restamped = JSON.parse(originalManifest) as ArchiveManifest;
			restamped.ontology.sha256 = sha256Hex(cutText);
			restamped.ontology.digest = ontologyDigest(cut.subtree);
			writeFileSync(manifestPath, JSON.stringify(restamped));
			expect(await undefinedColumnKeys(VIRTUAL_ALONE, restamped)).toEqual([
				`${ZZARC_VIRTUAL}/1.string:${ZZARC_TARGET_CHILD}`,
			]);
			await expect(verifyArchive(VIRTUAL_ALONE)).rejects.toThrow(/not self-describing.*zzarc10/);
		} finally {
			writeFileSync(ontologyPath, originalOntology);
			writeFileSync(manifestPath, originalManifest);
		}
		expect((await verifyArchive(VIRTUAL_ALONE)).sections.length).toBe(1);
	});

	test('records carry the RAW jsonb text: the 1.10 numeric survives, the <br> markup survives, the geo item id survives', () => {
		const lines = readFileSync(join(ARCHIVE, 'records', `${ZZARC_MAIN}.ndjson`), 'utf8')
			.split('\n')
			.filter((l) => l !== '')
			.map((l) => JSON.parse(l) as { section_id: number; columns: Record<string, string | null> });
		expect(lines.map((l) => l.section_id)).toEqual([...ZZARC_MAIN_IDS]);
		const full = lines[0] as { columns: Record<string, string | null> };
		expect(full.columns.number).toContain('1.10');
		expect(full.columns.string).toContain('<br>second\\nthird');
		expect(full.columns.geo).toContain('"id": 7');
		expect(full.columns.string).toContain('\u2028b\u2029c');
		expect(Object.keys(full.columns).sort()).toEqual([...MATRIX_JSONB_COLUMNS].sort());
		const sparse = lines[1] as { columns: Record<string, string | null> };
		expect(sparse.columns.number).toBeNull();
		expect(sparse.columns.media).toBeNull();
	});

	test('RDA-1139 an archive without the release key reads; a value that is no release is read as absent', async () => {
		const copy = join(SCRATCH, 'archive_no_release');
		cpSync(ARCHIVE, copy, { recursive: true });
		const manifestPath = join(copy, MANIFEST_FILE);
		const { engine_release: written, ...before } = JSON.parse(
			readFileSync(manifestPath, 'utf8'),
		) as ArchiveManifest;
		expect(written).toBeDefined();
		writeFileSync(manifestPath, JSON.stringify(before));
		const read = await verifyArchive(copy);
		expect('engine_release' in read).toBe(false);
		expect(read.engine_version).toBe(before.engine_version);
		for (const engine_release of ['\u001b[31mnot a release', 7, null]) {
			writeFileSync(manifestPath, JSON.stringify({ ...before, engine_release }));
			expect('engine_release' in readManifest(copy)).toBe(false);
		}
	});

	test('RDA-867 a line that is not a record is archive.invalid naming the file and the line', async () => {
		const copy = join(SCRATCH, 'archive_bad_line');
		cpSync(ARCHIVE, copy, { recursive: true });
		const manifestPath = join(copy, MANIFEST_FILE);
		const bad = JSON.parse(readFileSync(manifestPath, 'utf8')) as ArchiveManifest;
		const section = bad.sections[0] as ArchiveManifest['sections'][0];
		const file = join(copy, section.file);
		const lines = readFileSync(file, 'utf8').split('\n');
		lines[1] = (lines[1] as string).slice(0, 20);
		writeFileSync(file, lines.join('\n'));
		section.sha256 = sha256File(file);
		writeFileSync(manifestPath, JSON.stringify(bad));
		const refused = await verifyArchive(copy).catch((error: unknown) => error);
		expect(isDedaloError(refused) && refused.code).toBe('archive.invalid');
		expect((refused as Error).message).toContain(`line 2 in ${section.file}`);
	});

	test('a tampered records file is refused by digest before anything is written', async () => {
		const file = join(ARCHIVE, 'records', `${ZZARC_MAIN}.ndjson`);
		const original = readFileSync(file, 'utf8');
		writeFileSync(file, original.replace('1.10', '1.1'));
		try {
			await expect(restoreArchive({ archiveDir: ARCHIVE, userId: 1 })).rejects.toThrow(
				/sha256 mismatch/,
			);
		} finally {
			writeFileSync(file, original);
		}
		expect(sha256File(file)).toBe((manifest.sections[0] as { sha256: string }).sha256);
	});

	test('a manifest naming a file OUTSIDE the archive is refused before it is read (read-side traversal gate)', async () => {
		// A planted host file with a known digest: a reader without the gate would
		// hash it and report a clean verify over a path it had no business opening.
		const outside = join(SCRATCH, 'outside.ndjson');
		writeFileSync(outside, '');
		const manifestPath = join(ARCHIVE, MANIFEST_FILE);
		const original = readFileSync(manifestPath, 'utf8');
		const edited = JSON.parse(original) as ArchiveManifest;
		const section = edited.sections[0] as { file: string; sha256: string };
		section.file = '../outside.ndjson';
		section.sha256 = sha256File(outside);
		writeFileSync(manifestPath, JSON.stringify(edited));
		try {
			await expect(verifyArchive(ARCHIVE)).rejects.toThrow(/escapes the archive/);
			const media = JSON.parse(original) as ArchiveManifest;
			(media.media.files[0] as { path: string }).path = '/../../outside.ndjson';
			writeFileSync(manifestPath, JSON.stringify(media));
			expect(() => readManifest(ARCHIVE)).toThrow(/escapes the archive/);
		} finally {
			writeFileSync(manifestPath, original);
		}
		expect((await verifyArchive(ARCHIVE)).sections.length).toBe(ZZARC_ARCHIVED_SECTIONS.length);
	});
});

describe.if(DB_READY)(
	'reconstruction — restore into a database and media tree that no longer hold it',
	() => {
		test('after drop + restore: eleven columns byte-equal per record, ontology rows equal, media digests identical, TM stamped', async () => {
			expect(before.size).toBe(RECORD_COUNT);
			expect(before.has(`${ZZARC_VIRTUAL}/1`)).toBe(true);
			expect(beforeMedia.size).toBe(ZZARC_MEDIA_FILES);
			// DROP: rows, TM, counters, every zzarc node, every media file.
			expect(await dropSituation(s)).toBe(0);
			resetMediaRoot(MEDIA_ROOT);
			expect(await getMatrixTableFromTipo(ZZARC_MAIN)).toBeNull();
			expect(await getMatrixTableFromTipo(ZZARC_VIRTUAL)).toBeNull();
			expect(zzarcMediaDigests(MEDIA_ROOT).size).toBe(0);

			// zzarc20 went with the TLD and is NOT in the archive, so its two addresses
			// resolve nowhere here: the restore REFUSES them (the locator gate's law,
			// asserted in conform_locator_existence_native) and, told to, writes them
			// dangling and REPORTS them — the round trip is about bytes.
			await expect(
				restoreArchive({ archiveDir: ARCHIVE, userId: 1, mediaRoot: MEDIA_ROOT }),
			).rejects.toThrow(/resolve neither/);
			expect(await getMatrixTableFromTipo(ZZARC_MAIN)).toBeNull(); // nothing was written
			// The write obligations are DECLARED by the restore (write_obligations
			// tripwire pins the static reach; this records the RAG seam firing): one
			// 'index' event per restored record, delivered after the commit.
			const ragEvents: RagRecordEvent[] = [];
			registerRagRecordHook(async (event) => {
				ragEvents.push(event);
			});
			let outcome: Awaited<ReturnType<typeof restoreArchive>>;
			try {
				outcome = await restoreArchive({
					archiveDir: ARCHIVE,
					userId: 1,
					mediaRoot: MEDIA_ROOT,
					allowExternal: true,
				});
			} finally {
				registerRagRecordHook(null); // never leak the recorder into other suites
			}
			expect(outcome.records).toEqual({ inserted: before.size, overwritten: 0 });
			expect(ragEvents.map((e) => `${e.kind}:${e.sectionTipo}/${e.sectionId}`).sort()).toEqual(
				[...before.keys()].map((key) => `index:${key}`).sort(),
			);
			expect(outcome.ontology.inserted).toBe(manifest.ontology.subtree_count);
			expect(outcome.media).toEqual({ copied: ZZARC_MEDIA_FILES, unchanged: 0, overwritten: 0 });
			expect(outcome.locators.dangling).toEqual([ZZARC_EXTERNAL_EXISTING, ZZARC_EXTERNAL_DANGLING]);
			expect(outcome.locators.internal).toBeGreaterThan(10);

			const after = await snapshotRows();
			expect(after.size).toBe(before.size);
			for (const [key, rawBefore] of before) {
				const rawAfter = after.get(key);
				expect(rawAfter, key).toBeDefined();
				for (const column of MATRIX_JSONB_COLUMNS) {
					expect(rawAfter?.[column], `${key}.${column}`).toBe(rawBefore[column] ?? null);
				}
			}
			expect(after.get(`${ZZARC_MAIN}/1`)?.number).toContain('1.10');
			expect(after.get(`${ZZARC_MAIN}/2`)?.number).toBeNull();
			// The virtual section resolves its table through the restored REAL section again.
			expect<unknown>(await getMatrixTableFromTipo(ZZARC_VIRTUAL)).toBe('matrix_test');
			expect(after.get(`${ZZARC_VIRTUAL}/1`)?.string).toContain(`"${ZZARC_TARGET_CHILD}"`);

			for (const [tipo, rowBefore] of beforeOntology) {
				if (tipo.startsWith('zzarc20')) continue; // OUTSIDE — restored by the situation, not the archive
				const rowAfter = await readDdOntologyRow(tipo);
				expect(rowAfter, tipo).not.toBeNull();
				expect(
					ontologyRowsEqual(
						rowBefore as NonNullable<typeof rowBefore>,
						rowAfter as NonNullable<typeof rowAfter>,
					),
					tipo,
				).toBe(true);
			}

			// The fingerprint walk found the planted tree — an empty walk would make
			// "media digests identical" a comparison of nothing with nothing.
			const afterMedia = zzarcMediaDigests(MEDIA_ROOT);
			expect(afterMedia.size).toBeGreaterThanOrEqual(3);
			expect(afterMedia).toEqual(beforeMedia);

			const tm = (await sql`
			SELECT count(*)::int AS n FROM matrix_time_machine
			 WHERE section_tipo IN (${ZZARC_MAIN}, ${ZZARC_TARGET}, ${ZZARC_VIRTUAL}) AND tipo = section_tipo AND lang = 'lg-nolan'
		`) as { n: number }[];
			expect(tm[0]?.n).toBe(before.size);
		});

		test('a second restore over the same records is refused (records exist), and idempotent with overwrite', async () => {
			await expect(
				restoreArchive({
					archiveDir: ARCHIVE,
					userId: 1,
					mediaRoot: MEDIA_ROOT,
					allowExternal: true,
				}),
			).rejects.toThrow(/already exist/);
			const again = await restoreArchive({
				archiveDir: ARCHIVE,
				userId: 1,
				mediaRoot: MEDIA_ROOT,
				allowExternal: true,
				onExistingRecord: 'overwrite',
			});
			expect(again.records).toEqual({ inserted: 0, overwritten: before.size });
			expect(again.ontology).toEqual({
				inserted: 0,
				unchanged: manifest.ontology.subtree_count,
				overwritten: 0,
			});
			expect(again.media).toEqual({ copied: 0, unchanged: ZZARC_MEDIA_FILES, overwritten: 0 });
			const after = await snapshotRows();
			expect(after.get(`${ZZARC_MAIN}/1`)?.number).toBe(
				before.get(`${ZZARC_MAIN}/1`)?.number as string,
			);
		});

		test('an unmounted media volume refuses the restore before a row is written (sibling of RCZ-175)', async () => {
			// A child: the judge reads the CONFIGURED root, frozen at the first config import.
			const bare = resetMediaRoot(join(SCRATCH, 'unmounted_root'));
			markProcessesDir(`${bare}.processes`);
			const child = childDriver('restore_unmounted');
			const tmRows = async () =>
				Number(
					(
						(await sql`SELECT count(*) AS n FROM matrix_time_machine WHERE section_tipo = ${ZZARC_MAIN}`) as {
							n: string;
						}[]
					)[0]?.n,
				);
			const before = await tmRows();
			expect(before).toBeGreaterThan(0); // FLOOR: a restored row does stamp the Time Machine
			const entries = scratchRunEntries(bare);
			try {
				const run = await child.run(
					'restore.ts',
					`import { restoreArchive } from ${repoModule('src/core/archive/restore.ts')};
					const answer = await restoreArchive({ archiveDir: ${JSON.stringify(ARCHIVE)}, userId: 1, allowExternal: true, onExistingRecord: 'overwrite' })
						.then(() => 'restored', (error) => error.code ?? String(error));
					console.log(answer);
					process.exit(0);`,
					{ DEDALO_TEST_MEDIA_ROOT: bare },
				);
				expect(run.exitCode, run.stderr).toBe(0);
				expect(run.stdout.trim().split('\n').at(-1)).toBe('media.not_configured');
			} finally {
				child.dispose();
			}
			expect(await tmRows()).toBe(before);
			expect(scratchRunEntries(bare)).toEqual(entries);
		}, 60_000);

		test('a volume that goes AFTER the rows: nothing is copied onto the mount point, and the same restore resumes', async () => {
			resetMediaRoot(MEDIA_ROOT); // the rows stay; every media file goes
			const options = {
				archiveDir: ARCHIVE,
				userId: 1,
				mediaRoot: MEDIA_ROOT,
				allowExternal: true,
				onExistingRecord: 'overwrite' as const,
			};
			const entries = scratchRunEntries(MEDIA_ROOT);
			// The creating call of the copy is the one that meets the bare mount point.
			const gone = spyOn(mountedTree, 'createMediaDir').mockImplementation(() => {
				throw new DedaloError('media.not_configured');
			});
			try {
				await expect(restoreArchive(options)).rejects.toMatchObject({
					code: 'media.not_configured',
				});
				expect(gone).toHaveBeenCalledTimes(1);
			} finally {
				gone.mockRestore();
			}
			expect(scratchRunEntries(MEDIA_ROOT)).toEqual(entries);
			const resumed = await restoreArchive(options);
			expect(resumed.resumed).not.toBeNull(); // the marker waited for the media
			expect(zzarcMediaDigests(MEDIA_ROOT)).toEqual(beforeMedia);
		});

		test('RCZ-212 a media copy that stops part-way leaves no torn file at the live path; the SAME restore re-run completes without media overwrite consent', async () => {
			resetMediaRoot(MEDIA_ROOT); // the rows stay; every media file goes
			const options = {
				archiveDir: ARCHIVE,
				userId: 1,
				mediaRoot: MEDIA_ROOT,
				allowExternal: true,
				onExistingRecord: 'overwrite' as const,
			};
			// Whatever copy primitive the restore uses: half the bytes reach the
			// destination it names, then the disk is full.
			const tear = (source: unknown, destination: unknown): never => {
				const bytes = readFileSync(String(source));
				writeFileSync(String(destination), bytes.subarray(0, Math.floor(bytes.length / 2)));
				throw Object.assign(new Error('ENOSPC: no space left on device (simulated)'), {
					code: 'ENOSPC',
				});
			};
			const realOpen = nodeFsPromises.open.bind(nodeFsPromises);
			const spies = [
				spyOn(nodeFs, 'copyFileSync').mockImplementation(tear),
				spyOn(nodeFsPromises, 'copyFile').mockImplementation(async (a, b) => tear(a, b)),
				// SEC7-012 copies via O_NOFOLLOW open() + write() instead of copyFile().
				spyOn(nodeFsPromises, 'open').mockImplementation(async (...args) => {
					const handle = await realOpen(...args);
					if (String(args[0]).includes('.tmp.')) {
						const realWrite = handle.write.bind(handle);
						const tornWrite: typeof handle.write = async (
							buffer: Uint8Array | string,
							offsetOrOptions?: unknown,
							lengthOrEncoding?: number | BufferEncoding | null,
							position?: number | null,
						) => {
							if (
								buffer instanceof Uint8Array &&
								typeof lengthOrEncoding === 'number' &&
								lengthOrEncoding > 1
							) {
								const offset = typeof offsetOrOptions === 'number' ? offsetOrOptions : 0;
								await realWrite(buffer, offset, Math.floor(lengthOrEncoding / 2), position);
							}
							throw Object.assign(new Error('ENOSPC: no space left on device (simulated)'), {
								code: 'ENOSPC',
							});
						};
						handle.write = tornWrite;
					}
					return handle;
				}),
			];
			let attempted = 0;
			try {
				await expect(restoreArchive(options)).rejects.toThrow(/ENOSPC/);
			} finally {
				attempted = spies.reduce((n, spy) => n + spy.mock.calls.length, 0);
				for (const spy of spies) spy.mockRestore();
			}
			// FLOOR: the copy was really attempted (a spied primitive ran)
			expect(attempted).toBeGreaterThan(0);
			for (const file of manifest.media.files) {
				const target = join(MEDIA_ROOT, ...file.path.split('/').filter((p) => p !== ''));
				if (existsSync(target)) expect(sha256File(target), file.path).toBe(file.sha256);
				const dir = dirname(target);
				const leftovers = existsSync(dir)
					? scratchRunEntries(dir).filter((name) => name.includes('.tmp.'))
					: [];
				expect(leftovers, `temp siblings in ${dirname(target)}`).toEqual([]);
			}
			// the SAME restore again (the stop's instruction), no --on-existing-media
			const resumed = await restoreArchive(options);
			expect(resumed.resumed).not.toBeNull();
			expect(resumed.media.copied + resumed.media.unchanged).toBe(ZZARC_MEDIA_FILES);
			expect(zzarcMediaDigests(MEDIA_ROOT)).toEqual(beforeMedia);
		});

		test('SEC7-012 / RDA-1532 the media copy follows no link: not out of the media root, not from the archive', async () => {
			resetMediaRoot(MEDIA_ROOT);
			const options = {
				archiveDir: ARCHIVE,
				userId: 1,
				mediaRoot: MEDIA_ROOT,
				allowExternal: true,
				onExistingRecord: 'overwrite' as const,
			};
			const pathsOf = manifest.media.files.map((entry) => entry.path.split('/').filter(Boolean));
			const parts = pathsOf[0] as string[];
			// a file copied later, in another quality folder
			const later = pathsOf.find((p) => p.slice(0, 2).join() !== parts.slice(0, 2).join());
			if (later === undefined) throw new Error('the archive has media in one folder only');
			const source = join(ARCHIVE, 'media', ...parts);
			const outside = join(SCRATCH, 'outside_media');
			mkdirSync(outside, { recursive: true });
			const realOpen = nodeFsPromises.open.bind(nodeFsPromises);
			/** The restore, with `act` run once, as the copy opens the first file's source. */
			const refusedAfter = async (act: () => void): Promise<string> => {
				let acted = false;
				const spy = spyOn(nodeFsPromises, 'open').mockImplementation(async (...args) => {
					if (!acted && args[0] === source) {
						acted = true;
						act();
					}
					return await realOpen(...args);
				});
				try {
					return await restoreArchive(options).then(
						() => 'restored',
						(error: { code?: string }) => String(error.code),
					);
				} finally {
					spy.mockRestore();
					expect(acted).toBe(true);
				}
			};
			// TARGET: a quality folder becomes a link that leaves the root while the copy runs
			const folder = join(MEDIA_ROOT, ...later.slice(0, 2));
			const planted = await refusedAfter(() => {
				mkdirSync(dirname(folder), { recursive: true });
				symlinkSync(outside, folder);
			});
			expect(planted).toBe('media.invalid_path');
			expect(scratchRunEntries(outside)).toEqual([]);
			resetMediaRoot(MEDIA_ROOT);
			// SOURCE: swapped for a link to a file outside once the archive has been verified
			const secret = join(outside, 'secret.txt');
			writeFileSync(secret, 'zz secret bytes');
			const kept = `${source}.kept`;
			try {
				const swapped = await refusedAfter(() => {
					renameSync(source, kept);
					symlinkSync(secret, source);
				});
				expect(swapped).toBe('archive.invalid');
			} finally {
				if (existsSync(kept)) renameSync(kept, source);
			}
			expect(existsSync(join(MEDIA_ROOT, ...parts))).toBe(false);
			await restoreArchive(options); // the same call again completes
			expect(zzarcMediaDigests(MEDIA_ROOT)).toEqual(beforeMedia);
		});

		test('RCZ-212 review: a KILLED copy’s temp sibling (dead writer pid, no write for the age floor) is swept before the re-copy; a fresh one and a live writer’s are kept', async () => {
			resetMediaRoot(MEDIA_ROOT);
			const file = manifest.media.files[0] as ArchiveManifest['media']['files'][number];
			const target = join(MEDIA_ROOT, ...file.path.split('/').filter((p) => p !== ''));
			mkdirSync(dirname(target), { recursive: true });
			// a pid no process holds on this host
			let deadPid = 4_000_000;
			const alive = (pid: number) => {
				try {
					process.kill(pid, 0);
					return true;
				} catch (error) {
					return (error as { code?: string }).code === 'EPERM';
				}
			};
			while (alive(deadPid)) deadPid -= 1;
			// Names come from the media tree's OWN temp rule (tempSibling): a change to
			// its grammar the sweep does not follow leaves the aged temp → red here.
			const ownPid = `.${process.pid}.`;
			const asDead = (name: string) => {
				expect(name, 'tempSibling carries the writer pid').toContain(ownPid);
				return name.replace(ownPid, `.${deadPid}.`);
			};
			const aged = asDead(tempSibling(target));
			const fresh = asDead(tempSibling(target));
			const live = tempSibling(target);
			writeFileSync(aged, 'partial master of a killed restore');
			writeFileSync(fresh, 'a writer in another pid namespace, in flight');
			writeFileSync(live, 'another writer, in flight');
			const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
			utimesSync(aged, hourAgo, hourAgo);
			// the live writer's temp is AGED too: only the pid guard can keep it
			utimesSync(live, hourAgo, hourAgo);
			try {
				await restoreArchive({
					archiveDir: ARCHIVE,
					userId: 1,
					mediaRoot: MEDIA_ROOT,
					allowExternal: true,
					onExistingRecord: 'overwrite' as const,
				});
				expect(existsSync(aged), 'the killed copy’s aged temp is still in the media tree').toBe(
					false,
				);
				expect(existsSync(fresh), 'a recently written temp was removed').toBe(true);
				expect(existsSync(live), 'a live writer’s temp was removed').toBe(true);
				expect(sha256File(target)).toBe(file.sha256);
			} finally {
				for (const path of [aged, fresh, live]) rmSync(path, { force: true });
			}
		});

		/**
		 * RCX-185 — a manifest's media list is untrusted input: a copy of ARCHIVE whose
		 * manifest carries ONE extra media entry (its bytes planted in the archive and
		 * digested, so verify passes), restored with every override that could let it
		 * through. Refused, and nothing written: no planted file, rows byte-equal, no
		 * new Time Machine row. The positive control is the overwrite restore above
		 * (every REAL media path passes the derivation).
		 */
		function craftedArchive(name: string, entry: { path: string; section_id?: number }): string {
			const dir = join(SCRATCH, `crafted_${name}`);
			rmSync(dir, { recursive: true, force: true });
			cpSync(ARCHIVE, dir, { recursive: true });
			const manifestPath = join(dir, MANIFEST_FILE);
			const edited = JSON.parse(readFileSync(manifestPath, 'utf8')) as ArchiveManifest;
			const owner = edited.media.files[0] as ArchiveManifest['media']['files'][number];
			const planted = join(dir, 'media', ...entry.path.split('/').filter((p) => p !== ''));
			mkdirSync(dirname(planted), { recursive: true });
			writeFileSync(planted, 'planted');
			edited.media.files.push({
				path: entry.path,
				sha256: sha256File(planted),
				bytes: 7,
				section_tipo: owner.section_tipo,
				section_id: entry.section_id ?? owner.section_id,
			});
			edited.media.file_count = edited.media.files.length;
			writeFileSync(manifestPath, JSON.stringify(edited, null, '\t'));
			return dir;
		}

		async function zzarcTmCount(): Promise<number> {
			const rows = (await sql`
				SELECT count(*)::int AS n FROM matrix_time_machine
				 WHERE section_tipo IN (${ZZARC_MAIN}, ${ZZARC_TARGET}, ${ZZARC_VIRTUAL})
			`) as { n: number }[];
			return Number(rows[0]?.n ?? -1);
		}

		const CRAFTED: { name: string; path: string; section_id?: number; reason: RegExp }[] = [
			{
				name: 'marker_store',
				path: `/.publication/dbs/zzdb/zztable/${ZZARC_MAIN}_1`,
				reason: /dot segment/,
			},
			{ name: 'auth_marker', path: `/.publication/auth/${'a'.repeat(128)}`, reason: /dot segment/ },
			{ name: 'rule_file', path: '/dedalo_media_protection.nginx.conf', reason: /media root/ },
			{
				name: 'foreign_owner',
				path: '/image/original/0/zz_foreign.jpg',
				section_id: 987_654_321,
				reason: /not a record of this archive/,
			},
			{
				name: 'underived',
				path: '/image/original/0/zz_not_this_records_file.jpg',
				reason: /not a path the media grammar derives/,
			},
		];

		for (const crafted of CRAFTED) {
			test(`RCX-185 a crafted media entry (${crafted.name}) is refused: no file, no row, no TM row`, async () => {
				const dir = craftedArchive(crafted.name, crafted);
				const rowsBefore = await snapshotRows();
				const tmBefore = await zzarcTmCount();
				const target = join(MEDIA_ROOT, ...crafted.path.split('/').filter((p) => p !== ''));
				expect(existsSync(target)).toBe(false);
				let caught: unknown = null;
				try {
					await restoreArchive({
						archiveDir: dir,
						userId: 1,
						mediaRoot: MEDIA_ROOT,
						allowExternal: true,
						onExistingRecord: 'overwrite',
						onExistingMedia: 'overwrite',
						onOntologyConflict: 'overwrite',
					});
				} catch (error) {
					caught = error;
				}
				expect(isDedaloError(caught) ? caught.code : String(caught)).toBe('archive.refused');
				expect((caught as Error).message).toMatch(crafted.reason);
				expect(existsSync(target)).toBe(false);
				expect(await zzarcTmCount()).toBe(tmBefore);
				expect(await snapshotRows()).toEqual(rowsBefore);
			});
		}

		test('control: the raw number twin really is the shape a parse/stringify hop would lose', () => {
			expect(JSON.stringify(JSON.parse(ZZARC_RAW_NUMBER))).not.toContain('1.10');
			expect(existsSync(join(ARCHIVE, MANIFEST_FILE))).toBe(true);
		});
	},
);
