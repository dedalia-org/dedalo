/**
 * PER-MODEL IMPORT CONFORM gate (src/core/tools/import_conform.ts) — the parsers
 * that make a HUMAN-authored CSV importable. This is the capability the TS port
 * was missing: before these facets, every one of the cells below was refused and
 * only a Dédalo raw JSON export could be re-imported.
 *
 * Pure models only (no DB): date, email, geolocation, input_text, text_area, json.
 * The ontology-dependent facets (number type, relation targets, select_lang codes)
 * are driven in import_drive.test.ts against the real DB.
 */

import { describe, expect, test } from 'bun:test';
import { conformImportData } from '../../src/core/tools/import_data.ts';
import { REPORT_LINES_MAX } from '../../src/core/tools/run_report.ts';

function conform(
	model: string,
	importValue: string,
	options: { columnName?: string; lang?: string; wrapped?: boolean; decimal?: string } = {},
) {
	return conformImportData({
		model,
		importValue,
		columnName: options.columnName ?? 't1',
		sectionTipo: 'test3',
		sectionId: 7,
		componentTipo: 't1',
		lang: options.lang ?? 'lg-nolan',
		wrapped: options.wrapped ?? false,
		decimal: options.decimal,
	});
}

describe('component_date — the order comes from the column-name suffix', () => {
	test('dmy: 21-05-1998 → day 21, month 5, year 1998', async () => {
		const out = await conform('component_date', '21-05-1998', { columnName: 't1_dmy' });
		expect(out.errors).toHaveLength(0);
		expect(out.result).toEqual([{ start: { day: 21, month: 5, year: 1998 } }]);
	});
	test('ymd is the default when the column carries no suffix', async () => {
		const out = await conform('component_date', '1998/05/21');
		expect(out.result).toEqual([{ start: { year: 1998, month: 5, day: 21 } }]);
	});
	test('mdy: 05/21/1998 → month 5, day 21', async () => {
		const out = await conform('component_date', '05/21/1998', { columnName: 't1_mdy' });
		expect(out.result).toEqual([{ start: { month: 5, day: 21, year: 1998 } }]);
	});
	test('a start<>end range, and several ranges separated by |', async () => {
		const out = await conform('component_date', '1930 | 1999/01/01 <> 2008/09/30');
		expect(out.result).toEqual([
			{ start: { year: 1930 } },
			{ start: { year: 1999, month: 1, day: 1 }, end: { year: 2008, month: 9, day: 30 } },
		]);
	});
	test('a negative (BCE) year survives the separator normalization', async () => {
		const out = await conform('component_date', '-205/05/21');
		expect(out.result).toEqual([{ start: { year: -205, month: 5, day: 21 } }]);
	});
	test('a cell of thousands of bad dates lists a sample of its errors and how many more (RDA-578)', async () => {
		const out = await conform(
			'component_date',
			JSON.stringify(Array(5_000).fill({ start: { year: 1998, month: 13 } })),
		);
		const { errors } = out.errors[0] as unknown as { errors: string[] };
		expect(errors).toHaveLength(REPORT_LINES_MAX + 1);
		expect(errors.at(-1)).toContain(`${5_000 - REPORT_LINES_MAX} more`);
	});
	test('an ambiguous mdy pair is REFUSED (month/day? month/year?)', async () => {
		const out = await conform('component_date', '05/1998', { columnName: 't1_mdy' });
		expect(out.result).toBeNull();
		expect(out.errors[0]?.msg).toContain('Invalid mdy date format');
	});
	test('an out-of-range month is REFUSED, not stored', async () => {
		const out = await conform('component_date', '1998/13/21');
		expect(out.result).toBeNull();
		expect(out.errors).toHaveLength(1);
	});
	// G2-R10-tools-core-maint-1: parseInt read the digits it could and dropped the rest.
	test('a part that is not a whole integer REFUSES the cell, never a shortened date', async () => {
		for (const cell of [
			'200 BC',
			'1890s',
			'1998?',
			'c1998',
			'1990 to 2000',
			'1990–2000',
			'1998/05/21 10:30:00',
			'1998/05/21T10',
			'1998/5a/21',
			'0x10',
			'1998/',
			'1930 | 200 BC',
			'1999/01/01 <> 2008 circa',
		]) {
			const out = await conform('component_date', cell);
			expect(out.result, cell).toBeNull();
			expect(out.errors[0]?.msg, cell).toContain('IGNORED: malformed data');
		}
		for (const columnName of ['t1_dmy', 't1_mdy']) {
			const out = await conform('component_date', '21/05/1998 AD', { columnName });
			expect(out.errors, columnName).toHaveLength(1);
		}
	});
	test('spaces around the separators and a negative year in any position still read', async () => {
		expect((await conform('component_date', '1998 / 05 / 21')).result).toEqual([
			{ start: { year: 1998, month: 5, day: 21 } },
		]);
		expect(
			(await conform('component_date', '21/05/-200', { columnName: 't1_dmy' })).result,
		).toEqual([{ start: { day: 21, month: 5, year: -200 } }]);
	});
	test('empty cell clears', async () => {
		expect((await conform('component_date', '')).result).toBeNull();
	});
});

// G2-R10-tools-core-maint-1: every character but digits was dropped and the rest joined.
describe('component_number — a cell holds ONE number or is refused', () => {
	const read = async (cell: string, decimal?: string) =>
		conform('component_number', cell, decimal === undefined ? {} : { decimal });

	test('two numbers, a cut number or a misplaced separator REFUSE the cell', async () => {
		const point = ['12 x 15', '3 de 4', '12-15', '1.5.3', '3/4', '1|2', '1e3', '12½', '5-', '± 5'];
		const grouping = [
			'3,5',
			'1,23,4',
			'1,2345',
			'0,500',
			'1,234 567',
			'1 234,567',
			'Rs.5',
			'--5',
			'kg',
		];
		for (const cell of [...point, ...grouping, '12 m2', '1998?', '< 12']) {
			const out = await read(cell);
			expect(out.result, cell).toBeNull();
			expect(out.errors[0]?.msg, cell).toContain('IGNORED: malformed data');
		}
		for (const cell of ['12.5', '1,5,3', '1,234.5']) {
			expect((await read(cell, ',')).errors, cell).toHaveLength(1);
		}
	});

	test('one number, with its sign, thousands and a currency or unit, is read as it says', async () => {
		const cells: [string, number, string?][] = [
			['0', 0],
			['12', 12],
			['007', 7],
			['-5', -5],
			['- 5', -5],
			['.5', 0.5],
			['-.5', -0.5],
			['12.50', 12.5],
			['1,234.56', 1234.56],
			['1,234,567', 1234567],
			['1 234', 1234],
			['1\u00a0234\u00a0567', 1234567],
			['€ 1,234.56', 1234.56],
			['-€5', -5],
			['€ -5', -5],
			['12.5 cm²', 12.5],
			['approx. 12 kg.', 12],
			['50%', 50],
			['1.234,56 €', 1234.56, ','],
			['3,5', 3.5, ','],
			['1.234', 1234, ','],
		];
		for (const [cell, expected, decimal] of cells) {
			const out = await read(cell, decimal);
			expect(out.errors, cell).toEqual([]);
			expect((out.result as { value: number }[])[0]?.value, cell).toBeCloseTo(expected, 9);
		}
	});
});

describe('RDA-061: what a cell holds and the component cannot store is refused or said', () => {
	const REFUSED: [string, string, string][] = [
		['a number past 2^53', 'component_number', '9007199254740993'],
		['a year past 2^53', 'component_date', '9007199254740993'],
		['a range with three bounds', 'component_date', '1990 <> 1995 <> 2000'],
		[
			'two languages in a number',
			'component_number',
			'{"lg-eng":[{"value":1}],"lg-spa":[{"value":2}]}',
		],
		[
			'two languages in an email',
			'component_email',
			'{"lg-eng":[{"value":"a@b.test"}],"lg-spa":[{"value":"c@d.test"}]}',
		],
		[
			'two languages in a date',
			'component_date',
			'{"lg-eng":[{"start":{"year":1}}],"lg-spa":[{"start":{"year":2}}]}',
		],
		['a zoom that is no number', 'component_geolocation', '[{"lat":1,"lon":2,"zoom":"far"}]'],
		[
			'a GeoJSON point with no longitude',
			'component_geolocation',
			'{"type":"FeatureCollection","features":[{"type":"Feature","geometry":{"type":"Point","coordinates":[null,41]}}]}',
		],
		['a list entry that is no text', 'component_text_area', '["one",true]'],
		// RDA-899: an item that says something in no field the component reads
		['a date under an unknown key', 'component_date', '[{"value":"1990"}]'],
		['a date with a misspelt bound', 'component_date', '[{"strat":{"year":1990}}]'],
		['a date with misspelt parts', 'component_date', '[{"start":{"yaer":1990}}]'],
		['a date bound that is a text', 'component_date', '[{"start":"1990"}]'],
		['a date of bare parts', 'component_date', '{"year":1990}'],
		['a number under an unknown key', 'component_number', '[{"number":5}]'],
		['a number item among good ones', 'component_number', '[{"value":1},{"number":5}]'],
		['a number language with no value', 'component_number', '{"lg-spa":[{"number":5}]}'],
		['a number among the iris', 'component_iri', '[{"iri":"https://a.test/1"},7]'],
	];
	test.each(REFUSED)('%s refuses the cell', async (_what, model, cell) => {
		const out = await conform(model, cell);
		expect(out.result).toBeNull();
		expect(out.errors).toHaveLength(1);
	});

	test('an item with its value field, or with nothing but its identity, is still read (RDA-899)', async () => {
		const cells: [string, string][] = [
			['component_date', '[{"id":2,"start":null}]'],
			['component_date', '[{"id":2}]'],
			['component_date', '[{"end":{"year":1990}}]'],
			['component_date', '[{"period":{"year":3}}]'],
			['component_date', '[{"hour":10,"minute":5}]'],
			['component_number', '[{"id":2,"value":null}]'],
			['component_number', '[{"id":2}]'],
		];
		for (const [model, cell] of cells) {
			const out = await conform(model, cell);
			expect(out.errors, cell).toEqual([]);
			expect(out.result, cell).toEqual(JSON.parse(cell));
		}
	});

	const TEXT_MODELS = [
		['component_input_text', (text: string) => text],
		['component_text_area', (text: string) => `<p>${text}</p>`],
	] as const;

	test('bare numbers in brackets are the text itself, brackets kept (RDA-907)', async () => {
		for (const [model, stored] of TEXT_MODELS) {
			for (const cell of ['[1987]', '[12, 14]', '[1.50]', '[1987?]']) {
				const out = await conform(model, cell);
				expect(out, `${model} ${cell}`).toMatchObject({ errors: [], warnings: [] });
				expect(out.result, `${model} ${cell}`).toEqual([{ value: stored(cell) }]);
			}
			// quoted texts, a mixed list and a Dédalo export are lists, and an empty one clears
			const lists: [string, { wrapped?: boolean }, string[]][] = [
				['["1987"]', {}, ['1987']],
				['["one", 12]', {}, ['one', '12']],
				['[12, 14]', { wrapped: true }, ['12', '14']],
				['[]', {}, []],
			];
			for (const [cell, options, texts] of lists) {
				const out = await conform(model, cell, options);
				expect(out.result ?? [], `${model} ${cell}`).toEqual(
					texts.map((text) => ({ value: stored(text) })),
				);
			}
		}
		// text components only: a number stays a number
		expect((await conform('component_number', '[1987]')).result).toEqual([{ value: 1987 }]);
	});

	test('a text cell of broken Dédalo data is refused, never stored as its source (RDA-1346)', async () => {
		for (const [model, stored] of TEXT_MODELS) {
			for (const cell of [
				'{"dedalo_data":[{"value":"x","lang":"lg-spa"}]',
				'[{"value":"x"}',
				'{"lg-spa":["mi dato"],"lg-eng":["my "data""]}',
				'["a","b',
				'[ { "value": "x"',
			]) {
				const out = await conform(model, cell);
				expect(out.result, `${model} ${cell}`).toBeNull();
				expect(out.errors[0]?.msg, `${model} ${cell}`).toStartWith('IGNORED: malformed data');
			}
			for (const text of ['[Ac]', '{sic}', '[ca. 1987]', 'see {"a"}']) {
				const out = await conform(model, text);
				expect(out.errors, `${model} ${text}`).toEqual([]);
				expect(out.result, `${model} ${text}`).toEqual([{ value: stored(text) }]);
			}
		}
	});

	test('one filled language of a model that has none is read, whichever it is', async () => {
		const out = await conform('component_number', '{"lg-eng":[],"lg-spa":[{"value":2}]}');
		expect(out.errors).toEqual([]);
		expect(out.result).toEqual([{ value: 2 }]);
	});

	test('what a v6 export writes for these models is not refused: blanks, and one value said twice', async () => {
		const cells: [string, string, unknown][] = [
			['component_number', '{"lg-spa":[""],"lg-nolan":[{"value":2}]}', [{ value: 2 }]],
			['component_number', '{"lg-spa":[2],"lg-nolan":[2]}', [{ value: 2 }]],
			['component_email', '{"lg-nolan":[null],"lg-spa":["a@b.test"]}', [{ value: 'a@b.test' }]],
			[
				'component_date',
				'{"lg-nolan":[{"start":{"year":1}}],"lg-spa":[null]}',
				[{ start: { year: 1 } }],
			],
			['component_geolocation', '{"lg-nolan":[{"lat":"","lon":"","zoom":"","alt":""}]}', null],
		];
		for (const [model, cell, expected] of cells) {
			const out = await conform(model, cell);
			expect(out.errors, cell).toEqual([]);
			expect(out.result, cell).toEqual(expected as never);
		}
	});
});

describe('component_email', () => {
	test('single address', async () => {
		expect((await conform('component_email', 'a@b.com')).result).toEqual([{ value: 'a@b.com' }]);
	});
	test("multiple addresses split on ' | ' (space-pipe-space, not a bare pipe)", async () => {
		const out = await conform('component_email', 'a@b.com | c@d.org');
		expect(out.result).toEqual([{ value: 'a@b.com' }, { value: 'c@d.org' }]);
	});
	test('broken Dédalo data is refused, never stored as an address (RDA-1346)', async () => {
		for (const cell of [
			'{"dedalo_data":[{"value":"a@b.com"}]',
			'[{"value":"a@b.com"}',
			'["a@b.com',
		]) {
			const out = await conform('component_email', cell);
			expect(out.result, cell).toBeNull();
			expect(out.errors[0]?.msg, cell).toStartWith('IGNORED: malformed data');
		}
	});
});

describe('component_geolocation', () => {
	test("the flat human form is 'lat, lon' — LAT first (the opposite of GeoJSON)", async () => {
		const out = await conform('component_geolocation', '41.3874, 2.1686');
		expect(out.errors).toHaveLength(0);
		expect(out.result).toEqual([{ lat: 41.3874, lon: 2.1686, zoom: 16, alt: 0 }]);
	});
	test('zoom and alt are optional and default to 16 / 0', async () => {
		const out = await conform('component_geolocation', '41.3874, 2.1686, 12, 30');
		expect(out.result).toEqual([{ lat: 41.3874, lon: 2.1686, zoom: 12, alt: 30 }]);
	});
	test('an out-of-range latitude is REFUSED', async () => {
		const out = await conform('component_geolocation', '191.0, 2.1');
		expect(out.result).toBeNull();
		expect(out.errors[0]?.msg).toContain('out of range');
	});
	test('a non-numeric coordinate is REFUSED', async () => {
		const out = await conform('component_geolocation', 'north, 2.1');
		expect(out.result).toBeNull();
		expect(out.errors[0]?.msg).toContain('Non numeric value');
	});
	test('a bare GeoJSON FeatureCollection takes its centre from the first Point', async () => {
		const fc = JSON.stringify({
			type: 'FeatureCollection',
			features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [2.1686, 41.3874] } }],
		});
		const out = await conform('component_geolocation', fc);
		expect(out.errors).toHaveLength(0);
		const item = (out.result as Record<string, unknown>[])[0] as Record<string, unknown>;
		// GeoJSON is [lon, lat]; the stored dato is lat/lon. The swap must happen.
		expect(item.lat).toBe(41.3874);
		expect(item.lon).toBe(2.1686);
		expect(Array.isArray(item.lib_data)).toBe(true);
	});
	test('a FeatureCollection with no Point has no centre and is REFUSED', async () => {
		const fc = JSON.stringify({ type: 'FeatureCollection', features: [] });
		const out = await conform('component_geolocation', fc);
		expect(out.result).toBeNull();
		expect(out.errors[0]?.msg).toContain('without any Point feature');
	});
});

/**
 * THE GEO LAW at the import door (src/core/concepts/geo_coordinate.ts).
 *
 * Absence is structural and NEVER fabricated — but "nothing to store" is only
 * silent when the SOURCE SAID SO. A conform result of `null` with NO errors is
 * the import's explicit CLEAR: the executor saves `set_data []` for it and the
 * record's stored coordinate is deleted. So every shape that is merely
 * unreadable must carry an `error` instead — an error both reaches the run
 * report and (since the executor's refusal fix) keeps the stored value.
 * conform.warnings reach no report today; that is why the malformed shapes
 * below are errors, not warnings.
 *
 * The write side of that distinction is gated in
 * test/unit/import_execute_refusal.test.ts, which drives import_execute against
 * a scratch record. This file only pins which outcome each source shape gets.
 */
describe('component_geolocation — absence, emptiness and the ex-sentinel', () => {
	const geo = (value: unknown) => conform('component_geolocation', JSON.stringify(value));

	test('lat/lon present and BLANK states no location: nothing to store, no error', async () => {
		const out = await geo([{ lat: '', lon: '' }]);
		expect(out.result).toBeNull();
		expect(out.errors).toHaveLength(0);
	});

	test('a geometry-only item (no coordinate, real features) is kept for its layers', async () => {
		const layer = {
			layer_id: 1,
			layer_data: {
				type: 'FeatureCollection',
				features: [
					{ type: 'Feature', geometry: { type: 'Point', coordinates: [3.14754, 41.858199] } },
				],
			},
		};
		const out = await geo([{ lat: '', lon: '', lib_data: [layer] }]);
		expect(out.errors).toHaveLength(0);
		expect(out.result).toEqual([{ lib_data: [layer] }]);
		// No coordinate is invented for it — the import never frames a map.
		const item = (out.result as Record<string, unknown>[])[0] as Record<string, unknown>;
		expect('lat' in item).toBe(false);
		expect('lon' in item).toBe(false);
	});

	test('an EMPTY lib_data is not content: no coordinate-less husk is stored', async () => {
		// The exact shape a record produces after its last drawn layer is removed.
		const out = await geo([{ lat: '', lon: '', lib_data: [] }]);
		expect(out.errors).toHaveLength(0);
		expect(out.result).toBeNull();
	});

	test('a layer list whose layers carry NO feature is not content either', async () => {
		const empty = { layer_id: 1, layer_data: { type: 'FeatureCollection', features: [] } };
		const out = await geo([{ lat: '', lon: '', lib_data: [empty] }]);
		expect(out.errors).toHaveLength(0);
		expect(out.result).toBeNull();
	});

	test("'0, 0' is Null Island, a LEGAL coordinate — never an absence", async () => {
		const out = await conform('component_geolocation', '0, 0');
		expect(out.errors).toHaveLength(0);
		expect(out.result).toEqual([{ lat: 0, lon: 0, zoom: 16, alt: 0 }]);
	});

	test('the ex-sentinel Valencia pair is ORDINARY data, special-cased in NEITHER direction', async () => {
		const flat = await conform('component_geolocation', '39.462571, -0.376295');
		expect(flat.errors).toHaveLength(0);
		expect(flat.result).toEqual([{ lat: 39.462571, lon: -0.376295, zoom: 16, alt: 0 }]);
		// …and it conforms exactly like any other point: same shape, same defaults.
		const other = await conform('component_geolocation', '41.3874, 2.1686');
		const [sentinel] = flat.result as [Record<string, unknown>];
		const [ordinary] = other.result as [Record<string, unknown>];
		expect(Object.keys(sentinel)).toEqual(Object.keys(ordinary));
	});

	test('lat without lon is a malformed PAIR and is REFUSED', async () => {
		const out = await geo([{ lat: 41.3874 }]);
		expect(out.result).toBeNull();
		expect(out.errors[0]?.msg).toContain('lat and lon must be given together');
	});

	test('lon without lat is refused the same way', async () => {
		const out = await geo([{ lat: '', lon: 2.1686 }]);
		expect(out.result).toBeNull();
		expect(out.errors[0]?.msg).toContain('lat and lon must be given together');
	});

	test('a comma decimal is the same coordinate as a dot one (one law, both doors)', async () => {
		// geo_coordinate.ts normalizes ',' -> '.' in the publication path (PHP
		// str_replace parity); the import door must not refuse what publishes.
		const out = await geo([{ lat: '39,5', lon: '-0,25' }]);
		expect(out.errors).toHaveLength(0);
		expect(out.result).toEqual([{ lat: 39.5, lon: -0.25, zoom: 16, alt: 0 }]);
	});

	test('multi-comma text is not a coordinate', async () => {
		const out = await geo([{ lat: '3,1,4', lon: 2 }]);
		expect(out.result).toBeNull();
		expect(out.errors[0]?.msg).toContain('numeric properties are mandatory');
	});

	test('the RANGE law is enforced at this door, loudly', async () => {
		const out = await geo([{ lat: 999, lon: 2.1 }]);
		expect(out.result).toBeNull();
		expect(out.errors[0]?.msg).toContain('out of range');
	});

	// The silent-clear guard. Each of these once conformed to
	// {result:null, errors:[]} — an OK report over a deleted coordinate.
	test.each([
		['a wrong-named pair (latitude/longitude)', { latitude: 41.3, longitude: 2.1 }],
		['a wrong-cased pair (Lat/Lon)', { Lat: 41.3, Lon: 2.1 }],
		['an empty object', {}],
		['framing only, no location', { zoom: 12 }],
	])('%s is REFUSED, never a silent clear', async (_label, source) => {
		const out = await geo([source]);
		expect(out.result).toBeNull();
		expect(out.errors).toHaveLength(1);
		expect(out.errors[0]?.msg).toContain('lat and lon properties are mandatory');
	});

	test('the refusal is a ConformFailure — the row an operator reads in the run report', async () => {
		const out = await geo([{ latitude: 41.3, longitude: 2.1 }]);
		// Shape only. That this row reaches `failed` AND that the stored coordinate
		// survives is asserted against a real write in import_execute_refusal.test.ts.
		expect(out.msg).toBe('Error. Request failed');
		expect(out.errors[0]).toMatchObject({
			section_id: 7,
			component_tipo: 't1',
			msg: expect.stringContaining('IGNORED: malformed data.'),
		});
	});
});

describe('component_input_text', () => {
	test('a plain cell becomes one value item', async () => {
		expect((await conform('component_input_text', 'hello')).result).toEqual([{ value: 'hello' }]);
	});
	test("'0' is a value, not an absence", async () => {
		expect((await conform('component_input_text', '0')).result).toEqual([{ value: '0' }]);
	});
	test('a cell that LOOKS like a JSON string-array is refused rather than stored as text', async () => {
		const out = await conform('component_input_text', '["foo');
		expect(out.result).toBeNull();
		expect(out.errors[0]?.msg).toContain('malformed data');
	});
	test('a lang-keyed export stays an OBJECT (the executor saves each lang separately)', async () => {
		const out = await conform('component_input_text', '{"lg-eng":["cat"],"lg-spa":["gato"]}');
		expect(out.result).toEqual({ 'lg-eng': [{ value: 'cat' }], 'lg-spa': [{ value: 'gato' }] });
	});
});

describe('component_text_area — stores HTML, so a plain cell is paragraph-wrapped', () => {
	test('a plain cell is wrapped in <p>', async () => {
		expect((await conform('component_text_area', 'hello')).result).toEqual([
			{ value: '<p>hello</p>' },
		]);
	});
	test('line breaks become paragraph breaks', async () => {
		const out = await conform('component_text_area', 'one\ntwo');
		expect(out.result).toEqual([{ value: '<p>one</p><p>two</p>' }]);
	});
	test('already-HTML content is not double-wrapped', async () => {
		const out = await conform('component_text_area', '<p>hello</p>');
		expect(out.result).toEqual([{ value: '<p>hello</p>' }]);
	});
});

describe('component_iri — the json branch', () => {
	// D21 (2026-08-09): the `IGNORED: expected array and get: <type>` arm this
	// branch used to carry was UNREACHABLE — decodeCell only reports isJson for a
	// string that decodes to a non-null object — and was DELETED rather than
	// fake-tested. These pin the two arms that ARE live, so the deletion cannot
	// quietly take a real one with it.
	test('a json ARRAY of iri objects conforms element-wise', async () => {
		const out = await conform('component_iri', '[{"iri":"https://a.test/1"}]');
		expect(out.errors).toHaveLength(0);
		expect(out.result).toEqual([{ iri: 'https://a.test/1' }]);
	});
	test('a single json OBJECT is wrapped into a one-element list', async () => {
		const out = await conform('component_iri', '{"iri":"https://a.test/2"}');
		expect(out.errors).toHaveLength(0);
		expect(out.result).toEqual([{ iri: 'https://a.test/2' }]);
	});
	test('a bare scalar never reaches the json branch (isJson refuses it)', async () => {
		// '42' is NOT json per PHP json_handler::is_json, so it takes the STRING
		// path — the reason the deleted arm could never fire.
		const out = await conform('component_iri', '42');
		expect(out.result).toBeNull();
		expect(out.errors[0]?.msg).toContain('malformed data');
	});
});

describe('component_geolocation — a flat cell with decimal commas (RDA-1739)', () => {
	test('is refused, never stored as another place', async () => {
		for (const cell of ['41,38, 2,17', '41,5, 2', '41,38 ,2,17', '-41,38, -2,17, 12']) {
			const out = await conform('component_geolocation', cell);
			expect(out.result, cell).toBeNull();
			expect(out.errors[0]?.msg, cell).toContain('Write the decimals with a point');
		}
	});
	test('the documented form is read whatever its spacing', async () => {
		const read: [string, object][] = [
			['41.38, 2.17', { lat: 41.38, lon: 2.17, zoom: 16, alt: 0 }],
			['41.38,2.17, 12,5', { lat: 41.38, lon: 2.17, zoom: 12, alt: 5 }],
			['41, 2, 12, 5', { lat: 41, lon: 2, zoom: 12, alt: 5 }],
			['41,2,12,5', { lat: 41, lon: 2, zoom: 12, alt: 5 }],
			[' 41,2 ', { lat: 41, lon: 2, zoom: 16, alt: 0 }],
		];
		for (const [cell, item] of read) {
			const out = await conform('component_geolocation', cell);
			expect(out.errors, cell).toHaveLength(0);
			expect(out.result, cell).toEqual([item]);
		}
	});
});

describe('component_json — the wrapper is what disambiguates a dato from a value', () => {
	test('WRAPPED: the cell IS the stored dato and round-trips verbatim', async () => {
		const out = await conform('component_json', '[{"id":1,"value":{"a":2}}]', { wrapped: true });
		expect(out.errors).toHaveLength(0);
		expect(out.result).toEqual([{ id: 1, value: { a: 2 } }]);
	});
	test('UNWRAPPED: the same text is a literal json VALUE, so it nests under {value}', async () => {
		const out = await conform('component_json', '{"open_as":"window"}');
		expect(out.result).toEqual([{ value: { open_as: 'window' } }]);
	});
	test('the legacy one-language form is unwrapped and SAYS so (RDA-1344)', async () => {
		const out = await conform('component_json', '{"lg-spa":["uno","dos"]}');
		expect(out.result).toEqual([{ value: 'uno' }, { value: 'dos' }]);
		expect(out.warnings).toHaveLength(1);
		expect(out.warnings[0]?.msg).toContain("'lg-spa' was dropped");
		expect(out.warnings[0]?.msg).toContain('dedalo_data');
		for (const whole of [
			'{"lg-spa":["uno"],"lg-eng":["one"]}',
			'{"lg-spa":"uno"}',
			'{"lg-spa":[]}',
		]) {
			const kept = await conform('component_json', whole);
			expect(kept.result).toEqual([{ value: JSON.parse(whole) }]);
			expect(kept.warnings).toHaveLength(0);
		}
	});
	test('a wrapped cell whose items lack `value` is REFUSED', async () => {
		const out = await conform('component_json', '[{"id":1}]', { wrapped: true });
		expect(out.result).toBeNull();
		expect(out.errors[0]?.msg).toContain('objects with a value property');
	});
});

/**
 * CSV-cell (owner ruling 2026-11-27): an id above the highest record number —
 * or below the lowest — INSIDE a cell (a relation section_id, scalar or locator)
 * is refused AT CONFORM under its own code, never passed to Postgres to die as
 * "out of range for type integer" (WC-2026-08-27-csv-ingest-refusals, addendum
 * 2026-11-27). DB-reading (the portal's relation type, the target section), no
 * writes. RED before: every one of these conformed.
 */
describe('component_portal — an id outside the record range INSIDE a cell', () => {
	const portal = (value: string, columnName = 'test80_test3') =>
		conformImportData({
			model: 'component_portal',
			importValue: value,
			columnName,
			sectionTipo: 'test3',
			sectionId: 7,
			componentTipo: 'test80',
			lang: 'lg-nolan',
			wrapped: false,
		});

	test('scalar: 2147483648 is refused with its own code and sentence', async () => {
		const out = await portal('1,2147483648');
		expect(out.result).toBeNull();
		expect(out.errors).toHaveLength(1);
		expect(out.errors[0]?.code).toBe('section_id.out_of_record_range');
		expect(out.errors[0]?.label_key).toBe('error_section_id_out_of_record_range');
		expect(out.errors[0]?.details).toEqual({ value: '2147483648', limit: 2147483647 });
		expect(out.errors[0]?.msg).toBe(
			"IGNORED: the section_id '2147483648' in this cell is above the highest record number (2147483647)",
		);
	});

	test('scalar: -2147483649 is refused as below the lowest', async () => {
		const out = await portal('-2147483649');
		expect(out.errors[0]?.code).toBe('section_id.out_of_record_range');
		expect(out.errors[0]?.details).toEqual({ value: '-2147483649', limit: -2147483648 });
		expect(out.errors[0]?.msg).toContain('below the lowest record number (-2147483648)');
	});

	test('locator form: section_id 2147483648 (number or text) is refused', async () => {
		for (const id of ['2147483648', '"2147483648"']) {
			const out = await portal(`[{"section_tipo":"test3","section_id":${id}}]`, 'test80');
			expect(out.result).toBeNull();
			expect(out.errors[0]?.code).toBe('section_id.out_of_record_range');
			expect(out.errors[0]?.msg).toContain("'2147483648'");
		}
	});

	test('scalar, U08 review: an UNPADDED digit run past the safe-integer range on a matrix target is refused by magnitude, never stored as a dangling verbatim locator', async () => {
		// test1066 (parent test1058, declared target test1037) is a plain matrix section
		// (not external-reference): the locator form refuses the same id as numeric-shaped;
		// the scalar form must refuse it by magnitude too.
		const matrixPortal = (value: string, columnName: string) =>
			conformImportData({
				model: 'component_portal',
				importValue: value,
				columnName,
				sectionTipo: 'test1058',
				sectionId: 7,
				componentTipo: 'test1066',
				lang: 'lg-nolan',
				wrapped: false,
			});
		for (const [cell, digits, limit] of [
			['99999999999999999999', '99999999999999999999', 2147483647],
			['1,9007199254740993', '9007199254740993', 2147483647],
			['-99999999999999999999', '-99999999999999999999', -2147483648],
		] as const) {
			const out = await matrixPortal(cell, 'test1066_test1037');
			expect(out.result).toBeNull();
			expect(out.errors).toHaveLength(1);
			expect(out.errors[0]?.code).toBe('section_id.out_of_record_range');
			expect(out.errors[0]?.details).toEqual({ value: digits, limit });
			expect(out.errors[0]?.msg).toContain(`the section_id '${digits}' in this cell`);
		}
		// On an external-reference target (test3) it is the remote id — verbatim,
		// as the locator form keeps it.
		const remote = await portal('99999999999999999999', 'test80_test3');
		expect(remote.errors).toEqual([]);
		expect((remote.result as { section_id: unknown }[])[0]?.section_id).toBe(
			'99999999999999999999',
		);
		// A padded id is no record number: refused on a matrix target in BOTH forms (RDA-1248),
		// the remote id on an external one.
		for (const cell of ['007', '1,007', '-07', '00']) {
			const padded = await matrixPortal(cell, 'test1066_test1037');
			expect(padded.result).toBeNull();
			expect(padded.errors).toHaveLength(1);
			expect(padded.errors[0]?.msg).toContain('Write it without zeros in front');
		}
		const locator = await matrixPortal(
			'[{"section_tipo":"test1037","section_id":"007"}]',
			'test1066',
		);
		expect(locator.result).toBeNull();
		expect(locator.errors).toHaveLength(1);
		const paddedRemote = await portal('001338683', 'test80_test3');
		expect(paddedRemote.errors).toEqual([]);
		expect((paddedRemote.result as { section_id: unknown }[])[0]?.section_id).toBe('001338683');
	});

	test('a value kept VERBATIM is not a record number and is never bounded (a padded remote id)', async () => {
		// test3 is an external-reference section: a non-convertible numeric text is
		// the remote service's id, stored as written — no record range applies.
		const out = await portal('[{"section_tipo":"test3","section_id":"002147483648"}]', 'test80');
		expect(out.errors).toEqual([]);
		expect((out.result as { section_id: unknown }[])[0]?.section_id).toBe('002147483648');
	});

	test('the EXACT bound: 2147483647 and -2147483648 conform (scalar and locator)', async () => {
		const scalar = await portal('2147483647');
		expect(scalar.errors).toEqual([]);
		expect((scalar.result as { section_id: number }[])[0]?.section_id).toBe(2147483647);
		expect((await portal('-2147483648')).errors).toEqual([]);
		const locator = await portal('[{"section_tipo":"test3","section_id":2147483647}]', 'test80');
		expect(locator.errors).toEqual([]);
	});
});
