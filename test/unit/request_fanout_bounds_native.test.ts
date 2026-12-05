/**
 * REQUEST FAN-OUT BOUNDS — a client list never multiplies server work by its
 * repeats (RCX-002, the G2 class).
 *
 * get_section_elements_context took `ar_section_tipo` as sent and built one full
 * section block per entry, repeats included: ~58k copies of one readable tipo
 * fit the options bag and built millions of structure contexts for ONE request.
 * Now each distinct tipo is built once (first-seen order) and more than
 * MAX_SECTION_ELEMENTS_SECTIONS distinct tipos is refused.
 */

import { describe, expect, test } from 'bun:test';
import { sql } from '../../src/core/db/postgres.ts';
import {
	buildSectionElementsContext,
	MAX_SECTION_ELEMENTS_SECTIONS,
} from '../../src/core/resolve/section_elements_context.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';

const SECTION = 'test3';

describe('get_section_elements_context fan-out', () => {
	test('2000 copies of one section build exactly the one block, at the cost of one', async () => {
		const principal = await resolvePrincipal(-1);
		let started = performance.now();
		const once = await buildSectionElementsContext(principal, { ar_section_tipo: [SECTION] });
		const onceMs = performance.now() - started;
		expect(once.length).toBeGreaterThan(1);
		started = performance.now();
		const repeated = await buildSectionElementsContext(principal, {
			ar_section_tipo: Array.from({ length: 2000 }, () => SECTION),
		});
		const repeatedMs = performance.now() - started;
		expect(repeated).toEqual(once);
		expect(repeatedMs).toBeLessThan(onceMs * 20 + 200);
	});

	test(`more than ${MAX_SECTION_ELEMENTS_SECTIONS} DISTINCT sections is request.invalid_options, before any block is built`, async () => {
		const principal = await resolvePrincipal(-1);
		// REAL sections the principal reads (the installed ontology's own section nodes),
		// so a door that built blocks before counting would pay for every one of them.
		const rows = (await sql`
			SELECT tipo FROM dd_ontology WHERE model = 'section' ORDER BY tipo LIMIT ${MAX_SECTION_ELEMENTS_SECTIONS + 1}
		`) as { tipo: string }[];
		const tipos = rows.map((row) => row.tipo);
		expect(tipos.length).toBe(MAX_SECTION_ELEMENTS_SECTIONS + 1);

		// AT the cap every block is built: the cost a late refusal would pay.
		let started = performance.now();
		const built = await buildSectionElementsContext(principal, {
			ar_section_tipo: tipos.slice(0, -1),
		});
		const atCapMs = performance.now() - started;
		expect(built.length).toBeGreaterThan(MAX_SECTION_ELEMENTS_SECTIONS);

		started = performance.now();
		await expect(
			buildSectionElementsContext(principal, { ar_section_tipo: tipos }),
		).rejects.toMatchObject({
			code: 'request.invalid_options',
		});
		const refusedMs = performance.now() - started;
		// before any block: a fraction of the at-cap build, not the same work again
		expect(refusedMs).toBeLessThan(atCapMs / 10);
	});
});
