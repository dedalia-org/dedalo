/**
 * A strict-mode MariaDB value refusal (1406 too long / 1264 out of range / 1366
 * incorrect) must reach the operator NAMED — table, column, section_id, lang and
 * the ontology's declared type — not as an untyped `diffusion.run_failed`. The
 * driver messages below are the real Bun mariadb adapter's (probed 2026-11-24).
 * Plan fabricated in full on the generic `test` TLD (no DB, no ontology read).
 */
import { describe, expect, test } from 'bun:test';
import type { FieldPlan, SectionPlan } from '../../src/diffusion/plan/types.ts';
import type { ProjectedRow } from '../../src/diffusion/project/lang_ladder.ts';
import { valueRejection } from '../../src/diffusion/targets/mariadb/db.ts';
import { rejectedValueError } from '../../src/diffusion/writers/mariadb_sql.ts';

function field(columnName: string, fieldModel: string, varcharLength?: number): FieldPlan {
	return {
		id: `test_${columnName}`,
		columnName,
		sourceChain: [],
		transform: [],
		column: { fieldModel, ...(varcharLength ? { varcharLength } : {}) },
		policy: {} as FieldPlan['policy'],
		outputFormat: 'string',
	};
}

const section: SectionPlan = {
	sectionTipo: 'test6099',
	tableName: 'zz_values',
	tableTipo: 'testT',
	fields: [field('short', 'field_varchar', 4), field('long', 'field_text')],
};
const batch: ProjectedRow[] = [
	{ sectionId: 7, lang: 'lg-spa', columns: { short: 'ok', long: 'x' } },
	{ sectionId: 8, lang: 'lg-eng', columns: { short: 'too long', long: 'y'.repeat(300) } },
];
const driverError = (errno: number, message: string) =>
	Object.assign(new Error(message), { errno });

describe('diffusion: MariaDB value refusals are named', () => {
	test('parses both driver message shapes; ignores other errors', () => {
		expect(valueRejection(driverError(1406, "Data too long for column 'v' at row 2"))).toEqual({
			errno: 1406,
			column: 'v',
			row: 2,
		});
		expect(
			valueRejection(
				driverError(1366, "Incorrect integer value: 'x' for column `db`.`zz_probe`.`id` at row 1"),
			),
		).toEqual({ errno: 1366, column: 'id', row: 1 });
		expect(valueRejection(driverError(1146, "Table 'db.t' doesn't exist"))).toBeNull();
		expect(rejectedValueError(section, batch, new Error('boom'))).toBeNull();
	});

	test('too long for the declared type → names the record, says widen the ontology field', () => {
		const error = rejectedValueError(
			section,
			batch,
			driverError(1406, "Data too long for column 'short' at row 2"),
		);
		expect(error?.code).toBe('diffusion.value_rejected');
		expect(error?.message).toContain('zz_values.short, section_id 8, lang lg-eng (8 chars)');
		expect(error?.message).toContain(
			'declares VARCHAR(4), which holds 4 characters; this value has 8: widen the field there, then ALTER',
		);
	});

	test('declared TEXT but refused → the live column drifted; names the ALTER', () => {
		const error = rejectedValueError(
			section,
			batch,
			driverError(1406, "Data too long for column 'long' at row 2"),
		);
		expect(error?.message).toContain('declares TEXT, so the live column is older and narrower');
		expect(error?.coordinates).toMatchObject({
			table: 'zz_values',
			column: 'long',
			section_id: 8,
			errno: 1406,
		});
	});

	// RDA-849: over the declared type's own limit, dropping the live column brings the same
	// refusal back. The limit is in BYTES: 30,000 three-byte characters do not fit a TEXT.
	for (const [name, value, bytes] of [
		['one byte over', 'a'.repeat(65_536), 65_536],
		['multibyte', '漢'.repeat(30_000), 90_000],
	] as const) {
		test(`longer than TEXT stores (${name}) → the bytes, the limit, the wider type; never a drop`, () => {
			const error = rejectedValueError(
				section,
				[{ sectionId: 9, lang: 'lg-spa', columns: { long: value } }],
				driverError(1406, "Data too long for column 'long' at row 1"),
			);
			expect(error?.message).toContain(`this value has ${bytes}`);
			expect(error?.message).toContain('holds 65535 bytes');
			expect(error?.message).toContain('field_mediumtext');
			expect(error?.message).not.toContain('drop');
			expect(error?.message).not.toContain('older and narrower');
		});
	}

	test.each([
		// 40 000 chars but 80 000 bytes: the limit is bytes, not characters
		['field_text', 'é'.repeat(40_000), 'holds 65535 bytes; this value has 80000: widen the field'],
		[
			'field_mediumtext',
			'y'.repeat(16_777_216),
			'holds 16777215 bytes; this value has 16777216: the ontology has no wider text field',
		],
	])(
		'%s value past its declared limit → the ontology is too narrow, not the live column',
		(model, value, expected) => {
			const error = rejectedValueError(
				{ ...section, fields: [field('long', model)] },
				[{ sectionId: 9, lang: 'lg-eng', columns: { long: value } }],
				driverError(1406, "Data too long for column 'long' at row 1"),
			);
			expect(error?.message).toContain(expected);
			expect(error?.message).not.toContain('older and narrower');
		},
	);

	test('a value exactly at the TEXT limit still fits → live column drift', () => {
		const error = rejectedValueError(
			section,
			[{ sectionId: 9, lang: 'lg-eng', columns: { long: 'y'.repeat(65_535) } }],
			driverError(1406, "Data too long for column 'long' at row 1"),
		);
		expect(error?.message).toContain('older and narrower');
	});

	test('a VARCHAR value its declared width holds (characters, not bytes) → live column drift', () => {
		const error = rejectedValueError(
			section,
			[{ sectionId: 9, lang: 'lg-eng', columns: { short: '😀😀😀😀' } }],
			driverError(1406, "Data too long for column 'short' at row 1"),
		);
		expect(error?.message).toContain(
			'declares VARCHAR(4), so the live column is older and narrower',
		);
	});

	test.each([
		[1264, 'field_int', '99999999999', "Out of range value for column 'long' at row 1"],
		[1366, 'field_int', 'abc', "Incorrect integer value: 'abc' for column `d`.`t`.`long` at row 1"],
		// past the TEXT limit too: size is not what this errno refused
		[
			1366,
			'field_text',
			'😀'.repeat(20_000),
			"Incorrect string value: 'x' for column `d`.`t`.`long` at row 1",
		],
	])('errno %i on %s is a mismatch, never a width remedy', (errno, model, value, message) => {
		const error = rejectedValueError(
			{ ...section, fields: [field('long', model)] },
			[{ sectionId: 9, lang: 'lg-eng', columns: { long: value } }],
			driverError(errno, message),
		);
		expect(error?.message).toContain("does not match the column's type, range or charset");
		expect(error?.message).not.toMatch(/widen|narrower/);
	});
});
