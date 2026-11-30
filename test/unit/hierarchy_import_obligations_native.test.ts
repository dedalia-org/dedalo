/**
 * A THESAURUS IMPORT / RESET OWES THE RECORD-DATA FAN-OUT (cross-ops:r2 S2).
 *
 * THE DEFECT. `importHierarchyRows` (the installer's hierarchy step and the
 * add_hierarchy widget — "Install" and the confirmed "Reset to seed") writes
 * matrix_hierarchy through ONE out-of-band psql session: on reset a scoped
 * `DELETE … WHERE section_tipo ~ '^<tld>[0-9]+$'`, then the `\copy` of the listed
 * files. Nothing fired the save/delete event channel (save_event.ts fireSaveEvent),
 * so every data-derived cache keyed on `<tld>1` / `<tld>2` (datalists, browse counts,
 * select_lang, …) kept serving the pre-reset terms until the process restarted —
 * deleted operator terms still offered, edited labels still shown. And the import
 * stored the files' PHP-era STRING record addresses verbatim (a writer minting the
 * repealed form — WC-2026-10-21-seed-and-thesaurus-int-clean).
 *
 * THE LAW (measured through the REAL psql path on scratch tld `zzhio`, the lane
 * SUITE database, a section-data listener standing for every data cache):
 *  (a) an import fires the channel for every LISTED section once it COMMITTED;
 *  (b) a reset fires it too for every `<tld>N` section its DELETE emptied — one the
 *      files do not list included;
 *  (c) an import that rolled back fires nothing (nothing changed);
 *  (d) the imported rows carry their record addresses in the INT form, every other
 *      value as the file had it.
 *  (e) STREAMED, STILL VERIFIED BEFORE COMMITTED: a file whose bytes no longer hash to
 *      the digest verified before the load (changed under it) fails the unit before its
 *      COMMIT — a reset's DELETE, already sent, rolls back with it: the operator's rows
 *      are intact.
 * The obligations an import deliberately does NOT run (RAG, observer mirrors,
 * diffusion, Time Machine) are declared next to the code
 * (hierarchy_import.ts HIERARCHY_IMPORT_SKIPPED_OBLIGATIONS) and censused by
 * psql_matrix_write_obligations_tripwire.
 *
 * SURFACES. assertTestDatabase first; `zzhio1/2/3` rows of matrix_hierarchy and their
 * matrix_counter rows, swept before and after; the seed files in a mkdtemp dir.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { encodeCopyField } from '../../src/core/db/copy_text.ts';
import { deleteTldNodes, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { MATRIX_COPY_COLUMNS } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { ensureRecordGenerationTable, recordEpoch } from '../../src/core/db/record_generation.ts';
import { readTimeMachineHistory } from '../../src/core/db/time_machine.ts';
import { importHierarchyRows, runImportUnit } from '../../src/core/install/hierarchy_import.ts';
import { connFromConfig } from '../../src/core/install/pg_exec.ts';
import { clearOntologyDerivedCaches } from '../../src/core/ontology/cache_invalidation.ts';
import {
	type HierarchyDataFile,
	sha256Hex,
} from '../../src/core/ontology/hierarchy_manifest_format.ts';
import { countTimeMachineData, readTimeMachineData } from '../../src/core/resolve/read_tm.ts';
import { deleteSectionRecord } from '../../src/core/section/record/delete_record.ts';
import {
	registerSectionDataListener,
	unregisterSectionDataListener,
} from '../../src/core/section_record/save_event.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';

const TLD = 'zzhio';
const conn = connFromConfig();
let importDir = '';

/** The sections the channel was told about, in order (a data cache's view of the world). */
const notified: string[] = [];
const listener = (sectionTipo: string): void => {
	if (sectionTipo.startsWith(TLD)) notified.push(sectionTipo);
};

async function sweep(): Promise<void> {
	await sql.unsafe(`DELETE FROM matrix_hierarchy WHERE section_tipo ~ '^${TLD}[0-9]+$'`, []);
	await sql.unsafe(`DELETE FROM matrix_counter WHERE tipo ~ '^${TLD}[0-9]+$'`, []);
	await sql.unsafe(`DELETE FROM matrix_time_machine WHERE section_tipo ~ '^${TLD}[0-9]+$'`, []);
	await sql.unsafe(
		`DELETE FROM dedalo_ts_record_generation WHERE section_tipo ~ '^${TLD}[0-9]+$'`,
		[],
	);
	// (i)'s scratch section node (zzhio1 → matrix_hierarchy), so the delete door can route it.
	await deleteTldNodes(TLD);
	await clearOntologyDerivedCaches();
}

interface TmRow {
	section_id: number;
	section_tipo: string;
	tipo: string;
	lang: string;
	user_id: string;
	has_stamp: boolean;
	data: Record<string, unknown>;
	tm_role: number | null;
}

/** Every Time Machine row of the scratch tld, oldest first. */
async function tmRows(): Promise<TmRow[]> {
	return (await sql.unsafe(
		`SELECT section_id, section_tipo, tipo, lang, user_id, timestamp IS NOT NULL AS has_stamp, data, tm_role
		   FROM matrix_time_machine WHERE section_tipo ~ '^${TLD}[0-9]+$' ORDER BY section_tipo, section_id`,
		[],
	)) as TmRow[];
}

/** One COPY row (MATRIX_COPY_COLUMNS order). */
function copyRow(sectionTipo: string, sectionId: number, columns: Record<string, unknown>): string {
	return MATRIX_COPY_COLUMNS.map((column) => {
		if (column === 'section_id') return String(sectionId);
		if (column === 'section_tipo') return sectionTipo;
		const value = columns[column];
		return encodeCopyField(value === undefined ? null : JSON.stringify(value));
	}).join('\t');
}

/** Write one listed data file; answers its manifest `data_files` item. */
function writeListed(section: string, rows: string[]): HierarchyDataFile {
	const bytes = gzipSync(Buffer.from(`${rows.join('\n')}\n`));
	writeFileSync(join(importDir, `${section}.copy.gz`), bytes);
	return { file: `${section}.copy.gz`, sha256: sha256Hex(bytes) };
}

/** The PHP-era shape: string record addresses, a float the jsonb keeps as written. */
const TERMS = [
	copyRow(`${TLD}1`, 1, {
		data: { label: 'term one' },
		relation: {
			hierarchy36: [{ type: 'dd47', section_id: '2', section_tipo: `${TLD}1` }],
			dd197: [{ type: 'dd151', section_id: '-1', section_tipo: 'dd128' }],
		},
	}),
	copyRow(`${TLD}1`, 2, {
		data: { label: 'term two' },
		relation: { hierarchy36: [{ section_id: '001338683', section_tipo: 'zzhiox1' }] },
	}),
];
const MODELS = [copyRow(`${TLD}2`, 1, { data: { label: 'model' } })];

beforeAll(async () => {
	await assertTestDatabase('hierarchy_import_obligations_native');
	const [db] = (await sql.unsafe('SELECT current_database() AS name', [])) as { name: string }[];
	expect(conn.database).toBe(db?.name ?? '');
	await ensureRecordGenerationTable();
	importDir = mkdtempSync(join(tmpdir(), 'dedalo-hierarchy-obligations-'));
	registerSectionDataListener(listener);
});

afterAll(async () => {
	unregisterSectionDataListener(listener);
	await sweep();
	rmSync(importDir, { recursive: true, force: true });
});

beforeEach(async () => {
	await sweep();
	notified.length = 0;
});

describe('importHierarchyRows fires the record-data channel for what it changed', () => {
	test('(a) an import notifies every LISTED section once it committed', async () => {
		const dataFiles = [writeListed(`${TLD}1`, TERMS), writeListed(`${TLD}2`, MODELS)];
		const result = await importHierarchyRows(conn, TLD, { importDir, dataFiles });
		expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
		// Non-vacuity: the listener really sees the channel (the "nothing" legs below lean on it).
		expect(notified.length).toBeGreaterThan(0);
		expect([...new Set(notified)].sort()).toEqual([`${TLD}1`, `${TLD}2`]);
	});

	test('(b) a reset notifies every section its DELETE emptied — one the files do not list included', async () => {
		await sql.unsafe(
			`INSERT INTO matrix_hierarchy (section_id, section_tipo, data) VALUES (1, '${TLD}1', '{}'), (5, '${TLD}3', '{}')`,
			[],
		);
		const dataFiles = [writeListed(`${TLD}1`, TERMS)];
		const result = await importHierarchyRows(conn, TLD, {
			replace: true,
			actorId: -1,
			importDir,
			dataFiles,
		});
		expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
		expect([...new Set(notified)].sort()).toEqual([`${TLD}1`, `${TLD}3`]);
		const left = (await sql.unsafe(
			`SELECT section_tipo FROM matrix_hierarchy WHERE section_tipo = '${TLD}3'`,
			[],
		)) as unknown[];
		expect(left).toHaveLength(0);
	});

	test('(c) an import that rolled back notifies nothing', async () => {
		const dataFiles = [writeListed(`${TLD}1`, [...TERMS, 'not-an-integer\tzzhio1'])];
		const result = await importHierarchyRows(conn, TLD, {
			replace: true,
			actorId: -1,
			importDir,
			dataFiles,
		});
		expect(result.ok).toBe(false);
		expect(notified).toEqual([]);
	});
});

describe('importHierarchyRows stores record addresses in the int form', () => {
	test('(d) convertible strings land as ints; an external id and every other value as written', async () => {
		const dataFiles = [writeListed(`${TLD}1`, TERMS)];
		const result = await importHierarchyRows(conn, TLD, { importDir, dataFiles });
		expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
		const rows = (await sql.unsafe(
			`SELECT section_id, relation::text AS relation, data::text AS data FROM matrix_hierarchy
			  WHERE section_tipo = '${TLD}1' ORDER BY section_id`,
			[],
		)) as { section_id: number; relation: string; data: string }[];
		expect(rows.map((row) => JSON.parse(row.relation))).toEqual([
			{
				dd197: [{ type: 'dd151', section_id: -1, section_tipo: 'dd128' }],
				hierarchy36: [{ type: 'dd47', section_id: 2, section_tipo: `${TLD}1` }],
			},
			{ hierarchy36: [{ section_id: '001338683', section_tipo: 'zzhiox1' }] },
		]);
		expect(rows.map((row) => JSON.parse(row.data))).toEqual([
			{ label: 'term one' },
			{ label: 'term two' },
		]);
	});
});

describe('runImportUnit refuses a file that changed after it was verified', () => {
	test('(e) the digest is re-checked as the bytes stream: nothing commits, the reset DELETE rolls back', async () => {
		await sql.unsafe(
			`INSERT INTO matrix_hierarchy (section_id, section_tipo, data) VALUES (1, '${TLD}1', '{"operator": true}')`,
			[],
		);
		const listed = writeListed(`${TLD}1`, TERMS);
		const path = join(importDir, listed.file);
		// Verified as one file, loaded as another: the digest the unit holds is not these bytes'.
		const verified = {
			file: listed.file,
			path,
			sha256: 'f'.repeat(64),
			section: `${TLD}1`,
			rows: 2,
		};
		const result = await runImportUnit(
			conn,
			TLD,
			true,
			{
				files: [verified],
				dataRows: new Map([[`${TLD}1`, 2]]),
			},
			{ actorId: -1 },
		);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr).toContain(`${TLD}1.copy.gz changed while it was imported`);
		const rows = (await sql.unsafe(
			`SELECT section_id, data::text AS data FROM matrix_hierarchy WHERE section_tipo ~ '^${TLD}[0-9]+$'`,
			[],
		)) as { section_id: number; data: string }[];
		expect(rows.map((row) => `${row.section_id}:${row.data}`)).toEqual(['1:{"operator": true}']);
		expect(notified).toEqual([]);
	});
});

describe('a RESET is audited in the Time Machine (RCX-240)', () => {
	/** An actor no seed row names, so the row can only have come from this reset. */
	const ACTOR = 4242;

	test('(f) every record the reset deletes — an operator-ADDED term and an operator-EDITED seed term — gets the delete door’s TM row, actor and time', async () => {
		await sql.unsafe(
			`INSERT INTO matrix_hierarchy (section_id, section_tipo, data, relation)
			 VALUES (1, '${TLD}1', '{"label": "edited by a curator"}', '{}'),
			        (70001, '${TLD}1', '{"label": "added by a curator"}', '{"dd197": []}')`,
			[],
		);
		expect(await tmRows()).toEqual([]);
		const dataFiles = [writeListed(`${TLD}1`, TERMS)];
		const result = await importHierarchyRows(conn, TLD, {
			replace: true,
			actorId: ACTOR,
			importDir,
			dataFiles,
		});
		expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
		const rows = await tmRows();
		expect(rows.map((row) => `${row.section_tipo}/${row.section_id}`)).toEqual([
			`${TLD}1/1`,
			`${TLD}1/70001`,
		]);
		for (const row of rows) {
			// The delete door's shape (delete_record.ts): tipo = section_tipo, lg-nolan, visible.
			expect(row).toMatchObject({
				tipo: `${TLD}1`,
				lang: 'lg-nolan',
				user_id: String(ACTOR),
				has_stamp: true,
				tm_role: null,
			});
		}
		// The WHOLE-record image of what was deleted (SQL NULL columns as json null).
		expect(rows[1]?.data).toMatchObject({
			data: { label: 'added by a curator' },
			relation: { dd197: [] },
			string: null,
		});
		expect(rows[0]?.data).toMatchObject({ data: { label: 'edited by a curator' } });
	});

	test('(g) a reset that rolls back leaves no TM row; a reset naming no actor is refused, nothing deleted', async () => {
		await sql.unsafe(
			`INSERT INTO matrix_hierarchy (section_id, section_tipo, data) VALUES (70001, '${TLD}1', '{"operator": true}')`,
			[],
		);
		const broken = [writeListed(`${TLD}1`, [...TERMS, 'not-an-integer\tzzhio1'])];
		const failed = await importHierarchyRows(conn, TLD, {
			replace: true,
			actorId: ACTOR,
			importDir,
			dataFiles: broken,
		});
		expect(failed.ok).toBe(false);
		expect(await tmRows()).toEqual([]);

		const dataFiles = [writeListed(`${TLD}1`, TERMS)];
		const anonymous = await importHierarchyRows(conn, TLD, { replace: true, importDir, dataFiles });
		expect(anonymous.ok).toBe(false);
		expect(anonymous.msg).toContain('acting user');
		const left = (await sql.unsafe(
			`SELECT section_id FROM matrix_hierarchy WHERE section_tipo ~ '^${TLD}[0-9]+$'`,
			[],
		)) as { section_id: number }[];
		expect(left.map((row) => Number(row.section_id))).toEqual([70001]);
		expect(await tmRows()).toEqual([]);
	});

	/** The deleted-records list of `section` (dd15 record list: tipo filter), matrix ids + count. */
	async function deletedList(section: string): Promise<{ ids: number[]; count: number }> {
		const sqo = { filter: { $and: [{ q: section, column_name: 'tipo' }] } };
		const { data } = await readTimeMachineData({
			sqo: { limit: 50, offset: 0, ...sqo },
			source: { lang: 'lg-nolan' },
		} as never);
		const entries = (data[0] as { entries?: { matrix_id: number }[] }).entries ?? [];
		return {
			ids: entries.map((entry) => Number(entry.matrix_id)),
			count: await countTimeMachineData({ sqo } as never),
		};
	}

	test('(h) a term the reset RE-CREATES is a new generation (W8b #1/#2): its epoch opens past the reset’s delete row, so neither the deleted list nor its restore history shows the live term as deleted; a discarded term keeps its deletion event', async () => {
		await sql.unsafe(
			`INSERT INTO matrix_hierarchy (section_id, section_tipo, data, relation)
			 VALUES (1, '${TLD}1', '{"label": "edited by a curator"}', '{}'),
			        (70001, '${TLD}1', '{"label": "added by a curator"}', '{"dd197": []}')`,
			[],
		);
		const dataFiles = [writeListed(`${TLD}1`, TERMS)];
		const result = await importHierarchyRows(conn, TLD, {
			replace: true,
			actorId: ACTOR,
			importDir,
			dataFiles,
		});
		expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
		const audit = (await sql.unsafe(
			`SELECT id, section_id FROM matrix_time_machine
			  WHERE section_tipo = '${TLD}1' ORDER BY section_id`,
			[],
		)) as { id: number; section_id: number }[];
		// FLOOR: the reset wrote its delete row for both (else every leg below is vacuous).
		expect(audit.map((row) => Number(row.section_id))).toEqual([1, 70001]);
		const [reborn, discarded] = audit.map((row) => Number(row.id)) as [number, number];

		// GENERATION: the re-created vendored term's history starts past the reset's
		// delete row (openEpochIfReborn's MAX(id)+1); a term the files do not re-create,
		// and a re-created one with no history, stay 'all history'.
		expect(await recordEpoch(`${TLD}1`, 1)).toBe(reborn + 1);
		expect(await recordEpoch(`${TLD}1`, 70001)).toBe(0);
		expect(await recordEpoch(`${TLD}1`, 2)).toBe(0);

		// RESTORE view: the whole-record lane of the live term holds no dead snapshot
		// (no pre-reset image to restore or preview as its base); the discarded term's does.
		expect((await readTimeMachineHistory(`${TLD}1`, 1, `${TLD}1`)).map((r) => r.id)).toEqual([]);
		expect((await readTimeMachineHistory(`${TLD}1`, 70001, `${TLD}1`)).map((r) => r.id)).toEqual([
			discarded,
		]);

		// DELETED list: only the discarded term, never the live re-created one.
		expect(await deletedList(`${TLD}1`)).toEqual({ ids: [discarded], count: 1 });

		// A SECOND reset moves the boundary forward, never back (GREATEST).
		const again = await importHierarchyRows(conn, TLD, {
			replace: true,
			actorId: ACTOR,
			importDir,
			dataFiles,
		});
		expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
		const [latest] = (await sql.unsafe(
			`SELECT max(id) AS id FROM matrix_time_machine WHERE section_tipo = '${TLD}1' AND section_id = 1`,
			[],
		)) as { id: number }[];
		expect(Number(latest?.id)).toBeGreaterThan(reborn);
		expect(await recordEpoch(`${TLD}1`, 1)).toBe(Number(latest?.id) + 1);
		expect((await readTimeMachineHistory(`${TLD}1`, 1, `${TLD}1`)).map((r) => r.id)).toEqual([]);
		expect((await deletedList(`${TLD}1`)).ids).toEqual([discarded]);
	});

	test('(i) a PLAIN import (no reset) into a tld whose terms were deleted through the delete door re-creates them as a new generation (W8b r3 #2): epoch past the delete row, not listed as deleted, no dead image in its history; a live record of an unlisted section keeps its whole history', async () => {
		// The delete door routes by the section's matrix_table relation: a scratch
		// zzhio1 section node → dd425 (matrix_hierarchy), swept with the tld.
		await upsertDdOntologyNode({
			tipo: `${TLD}1`,
			model: 'section',
			tld: TLD,
			term: { 'lg-eng': 'Hierarchy import obligations scratch terms' },
			properties: {},
			relations: [{ tipo: 'dd425' }],
		});
		await clearOntologyDerivedCaches();
		const dataFiles = [writeListed(`${TLD}1`, TERMS)];
		const first = await importHierarchyRows(conn, TLD, { importDir, dataFiles });
		expect(first, JSON.stringify(first)).toMatchObject({ ok: true });

		// An operator deletes every term through the REAL delete door (its TM delete row each).
		for (const id of [1, 2]) {
			const deleted = await deleteSectionRecord(`${TLD}1`, id, ACTOR);
			expect(deleted, JSON.stringify(deleted)).toMatchObject({ deleted: [id], removed: true });
		}
		const deletions = (await sql.unsafe(
			`SELECT id, section_id FROM matrix_time_machine
			  WHERE section_tipo = '${TLD}1' ORDER BY section_id`,
			[],
		)) as { id: number; section_id: number }[];
		// FLOOR: the door wrote a delete row per term, and both list as deleted before the import.
		expect(deletions.map((row) => Number(row.section_id))).toEqual([1, 2]);
		expect((await deletedList(`${TLD}1`)).count).toBe(2);

		// A LIVE record of an UNLISTED section of the tld, with history of its own: the
		// plain import leaves it standing, so its history must stay whole (epoch 0).
		await sql.unsafe(
			`INSERT INTO matrix_hierarchy (section_id, section_tipo, data) VALUES (5, '${TLD}3', '{"label": "curated"}')`,
			[],
		);
		await sql.unsafe(
			`INSERT INTO matrix_time_machine (section_id, section_tipo, tipo, lang, timestamp, user_id, data)
			 VALUES (5, '${TLD}3', '${TLD}3', 'lg-nolan', now(), '${ACTOR}', '{"label": "earlier"}')`,
			[],
		);

		// The plain import (replace=false) re-creates both at the SAME addresses.
		const again = await importHierarchyRows(conn, TLD, { importDir, dataFiles });
		expect(again, JSON.stringify(again)).toMatchObject({ ok: true });
		expect(await recordEpoch(`${TLD}3`, 5)).toBe(0);
		for (const row of deletions) {
			const id = Number(row.section_id);
			expect(await recordEpoch(`${TLD}1`, id)).toBe(Number(row.id) + 1);
			expect((await readTimeMachineHistory(`${TLD}1`, id, `${TLD}1`)).map((r) => r.id)).toEqual([]);
		}
		expect(await deletedList(`${TLD}1`)).toEqual({ ids: [], count: 0 });
	});
});
