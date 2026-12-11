/**
 * RCX-038 (rdf_graph.ts secondary site) — a text_format / php_formula template
 * is filled in ONE PASS over the template: a value carrying another
 * placeholder's token is published as written, never re-substituted by a
 * later entry (the retired str_replace chain over the running output did).
 */
import { describe, expect, test } from 'bun:test';
import { fillTemplate } from '../../src/diffusion/resolve/rdf_graph.ts';

describe('rdf fillTemplate (RCX-038)', () => {
	test('a value containing another placeholder token is not re-substituted', () => {
		const out = fillTemplate(
			'${a} / ${b}',
			[
				{ id: 'a', value: 'literal ${b} typed by an editor' },
				{ id: 'b', value: 'B' },
			],
			'',
		);
		expect(out).toBe('literal ${b} typed by an editor / B');
	});

	test('a value containing its OWN token is not re-substituted either', () => {
		expect(fillTemplate('${a}', [{ id: 'a', value: '${a}${a}' }], '')).toBe('${a}${a}');
	});

	test('first value per id wins; repeated placeholders all filled', () => {
		const out = fillTemplate(
			'${a}-${a}',
			[
				{ id: 'a', value: 'one' },
				{ id: 'a', value: 'two' },
			],
			'',
		);
		expect(out).toBe('one-one');
	});

	test('an unnamed placeholder stays; null ids are ignored; nullAs fills a null value', () => {
		expect(
			fillTemplate(
				'${a}|${z}|${n}',
				[
					{ id: null, value: 'x' },
					{ id: 'a', value: 'A' },
					{ id: 'n', value: null },
				],
				'~',
			),
		).toBe('A|${z}|~');
	});

	test("replacement special patterns in a value are literal ($' $& $$)", () => {
		expect(fillTemplate('[${a}]', [{ id: 'a', value: "$'$&$$" }], '')).toBe("[$'$&$$]");
	});
});
