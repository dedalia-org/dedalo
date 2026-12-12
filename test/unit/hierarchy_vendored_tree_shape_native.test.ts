/**
 * THE VENDORED THESAURI ARE TREES (RCY-179) — every `<tld>N.copy.gz` the
 * installer ships, DECODED, row by row.
 *
 * THE DEFECT. beta.10 re-exported es/fr/cu/ge so "each term now has its own
 * single parent" (changelog), yet `es1.copy.gz` still shipped es1/30449,
 * 30450 and 30451 under TWO parents (Polopos es1/5304 and La Mamola
 * es1/706324): those terms showed under two branches of the Spain tree. The
 * manifest gates pin only each file's sha256 — no gate read a single row, so
 * the claim the release note made was never measured.
 *
 * THE LAW, measured on the bytes the importer loads (hierarchy_import.ts
 * streams the same files; nothing is read from a database):
 *  (a) ONE ROOT per file: exactly one row whose parent component
 *      (`relation.hierarchy36`, component_relation_parent of the hierarchy20
 *      family) holds no locator — THE import's own root rule
 *      (hierarchy_state.ts pickRootRecord / parentlessWhere: exactly one
 *      parentless record IS the root; none or several is "root ambiguous" and
 *      nothing is linked).
 *  (b) ONE PARENT per row: no row's hierarchy36 holds more than one locator —
 *      except the files BANKED below with their exact count, each a thesaurus
 *      vendored before the owner's single-parent re-export and not yet reviewed
 *      (polyhierarchy by design, or an export defect: the owner's call). The
 *      bank is EXACT and shrink-only: a corrected file must leave it (its count
 *      drops → red until the entry is lowered/removed), and a file that gains a
 *      multi-parent row is red. SHRINK-ONLY IS MEASURED, not asked: the bank's
 *      total and its file count are pinned to the frozen ceilings
 *      MULTI_PARENT_CEILING / BANK_FILES_CEILING (upper bounds) — raising an
 *      entry or banking a new file is red unless a ceiling is raised too, a
 *      deliberate edit of a named constant with its reason. es1/fr1/cu1/ge1 (the
 *      beta.10 re-export) are not in it: they hold the single-parent claim.
 * Anti-vacuity: the walk decodes at least FILE_FLOOR files and ROW_FLOOR rows,
 * and every file has rows.
 *
 * STREAMED: ~4.5 GB decompressed in all (in1.copy.gz alone ~1 GB) — a pass per file, one
 * chunk plus one partial row held, never the file.
 */

import { describe, expect, test } from 'bun:test';
import { createReadStream, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';
import { HIERARCHY_IMPORT_DIR } from '../../src/core/install/paths.ts';

/** Multi-parent rows per file, EXACT (see (b)). Shrink-only: lower or delete an entry, never raise one. */
const MULTI_PARENT_BANK: Readonly<Record<string, number>> = {
	'at1.copy.gz': 7,
	'bg1.copy.gz': 1401,
	'de1.copy.gz': 243,
	'it1.copy.gz': 12,
	'lv1.copy.gz': 4,
	'no1.copy.gz': 1,
	'ph1.copy.gz': 2,
};

/**
 * FROZEN CEILINGS of the bank (2026-12-11: 1670 rows in 7 files) — upper bounds, so
 * the bank can only shrink. Lower them with the bank; never raise them to admit a
 * new multi-parent row or file (fix the export instead, or record the owner's
 * polyhierarchy ruling here with the raise).
 */
const MULTI_PARENT_CEILING = 1670;
const BANK_FILES_CEILING = 7;

/** Shrink-only floors of the walk (151 files / 2,249,530 rows on 2026-12-11). */
const FILE_FLOOR = 150;
const ROW_FLOOR = 2_000_000;

/** COPY text: tab = field separator, newline = row end. */
const TAB = 0x09;
const NEWLINE = 0x0a;
/** The relation column's index in MATRIX_COPY_COLUMNS (section_id, section_tipo, data, relation, …). */
const RELATION_FIELD = 3;
/** jsonb's text output of the parent key (the dump is Postgres's own `COPY … TO`). */
const PARENT_KEY = Buffer.from('"hierarchy36": [');

interface FileShape {
	file: string;
	rows: number;
	/** section_ids of the rows with no parent locator. */
	parentless: string[];
	/** section_ids of the rows with more than one parent locator. */
	multiParent: string[];
}

/** [start, end) of field `index` of the row buf[from, to), or null when the row is shorter. */
function fieldBounds(
	buf: Buffer,
	from: number,
	to: number,
	index: number,
): [number, number] | null {
	let start = from;
	for (let field = 0; field < index; field++) {
		const tab = buf.indexOf(TAB, start);
		if (tab === -1 || tab >= to) return null;
		start = tab + 1;
	}
	const tab = buf.indexOf(TAB, start);
	return [start, tab === -1 || tab > to ? to : tab];
}

/** How many locators the relation field [start, end) holds under hierarchy36 (0 when the key is absent). */
function parentCount(buf: Buffer, start: number, end: number): number {
	const key = buf.indexOf(PARENT_KEY, start);
	if (key === -1 || key >= end) return 0;
	const open = key + PARENT_KEY.length - 1;
	const close = buf.indexOf(0x5d, open); // `]` — a locator holds no array
	return (JSON.parse(buf.toString('utf8', open, close + 1)) as unknown[]).length;
}

/** Fold one row buf[from, to) into the file's shape. */
function visitRow(shape: FileShape, buf: Buffer, from: number, to: number): void {
	shape.rows++;
	const relation = fieldBounds(buf, from, to, RELATION_FIELD);
	const parents = relation === null ? 0 : parentCount(buf, relation[0], relation[1]);
	if (parents === 1) return;
	const sectionId = buf.toString('utf8', from, buf.indexOf(TAB, from));
	(parents === 0 ? shape.parentless : shape.multiParent).push(sectionId);
}

/** Visit every complete row of `buf`; answers the partial last row (a copy) or null. */
function visitRows(shape: FileShape, buf: Buffer): Buffer | null {
	let start = 0;
	for (let end = buf.indexOf(NEWLINE); end !== -1; end = buf.indexOf(NEWLINE, start)) {
		visitRow(shape, buf, start, end);
		start = end + 1;
	}
	return start < buf.length ? Buffer.from(buf.subarray(start)) : null;
}

/** One vendored file, decoded and walked (streamed). */
async function shapeOf(file: string): Promise<FileShape> {
	const shape: FileShape = { file, rows: 0, parentless: [], multiParent: [] };
	const source = createReadStream(join(HIERARCHY_IMPORT_DIR, file));
	const gunzip = createGunzip();
	source.on('error', (error) => gunzip.destroy(error));
	let carry: Buffer | null = null;
	for await (const chunk of source.pipe(gunzip) as AsyncIterable<Buffer>) {
		carry = visitRows(shape, carry === null ? chunk : Buffer.concat([carry, chunk]));
	}
	if (carry !== null) visitRow(shape, carry, 0, carry.length);
	return shape;
}

const VENDORED = readdirSync(HIERARCHY_IMPORT_DIR)
	.filter((name) => /^[a-z]+[0-9]+\.copy\.gz$/.test(name))
	.sort();

describe('every vendored thesaurus file is a tree (RCY-179)', () => {
	test('controls: the walk reads one root, one parent, two parents and a later column’s key', () => {
		const shape: FileShape = { file: 'control', rows: 0, parentless: [], multiParent: [] };
		const loc = (id: number) =>
			`{"id": 1, "type": "dd47", "section_id": ${id}, "section_tipo": "x1", "from_component_tipo": "hierarchy36"}`;
		const rows = [
			// the root — its META column carries the key's spelling (the item counter), not a parent
			`1\tx1\t{}\t{"dd197": []}\t\\N\t\\N\t\\N\t\\N\t\\N\t\\N\t\\N\t\\N\t{"hierarchy36": [{"count": 2}]}`,
			`2\tx1\t{}\t{"hierarchy36": [${loc(1)}]}\t\\N`,
			`3\tx1\t{}\t{"hierarchy36": [${loc(1)}, ${loc(2)}]}\t\\N`,
			`4\tx1\t{}\t{"hierarchy36": []}\t\\N`,
		];
		const carry = visitRows(shape, Buffer.from(`${rows.join('\n')}\n`));
		expect(carry).toBeNull();
		expect(shape).toEqual({ file: 'control', rows: 4, parentless: ['1', '4'], multiParent: ['3'] });
	});

	test('the bank only shrinks: its total and its file count stay under the frozen ceilings', () => {
		const counts = Object.values(MULTI_PARENT_BANK);
		const total = counts.reduce((sum, count) => sum + count, 0);
		expect(total, 'banked multi-parent rows > MULTI_PARENT_CEILING').toBeLessThanOrEqual(
			MULTI_PARENT_CEILING,
		);
		expect(counts.length, 'banked files > BANK_FILES_CEILING').toBeLessThanOrEqual(
			BANK_FILES_CEILING,
		);
		expect(
			counts.filter((count) => !Number.isInteger(count) || count < 1),
			'a bank entry is a positive count (a cleared file leaves the bank)',
		).toEqual([]);
	});

	test('(a) one parentless root per file and (b) no multi-parent row outside the exact bank', async () => {
		expect(VENDORED.length, 'anti-vacuity: the vendored files').toBeGreaterThanOrEqual(FILE_FLOOR);
		const violations: string[] = [];
		let rows = 0;
		for (const file of VENDORED) {
			const shape = await shapeOf(file);
			rows += shape.rows;
			if (shape.rows === 0) violations.push(`${file}: no rows decoded`);
			if (shape.parentless.length !== 1) {
				violations.push(
					`${file}: ${shape.parentless.length} parentless rows (the import links exactly one root): ${shape.parentless.slice(0, 10).join(', ')}`,
				);
			}
			const banked = MULTI_PARENT_BANK[file] ?? 0;
			if (shape.multiParent.length !== banked) {
				violations.push(
					`${file}: ${shape.multiParent.length} rows with more than one hierarchy36 parent, bank says ${banked}: ${shape.multiParent.slice(0, 10).join(', ')}`,
				);
			}
		}
		for (const file of Object.keys(MULTI_PARENT_BANK)) {
			if (!VENDORED.includes(file))
				violations.push(`${file}: banked but not vendored (stale entry)`);
		}
		expect(rows, 'anti-vacuity: rows decoded').toBeGreaterThanOrEqual(ROW_FLOOR);
		expect(violations, violations.join('\n')).toEqual([]);
	}, 600_000);
});
