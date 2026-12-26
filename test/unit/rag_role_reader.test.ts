/**
 * The characterizer's role reader — date handling.
 *
 * REGRESSION (2026-07-28): component_date stores structured `{start, end}`
 * objects in the `date` column, which carry no `.value`. The reader flattened
 * every component through the string-text path first, so a date flattened to ''
 * and the reader returned null BEFORE its own date branch could run — every
 * date role was silently missing from characterize proposals, and the branch
 * itself was dead code.
 *
 * The span logic is tested deterministically over synthetic stored items (the
 * `component_data_null_filter.test.ts` pattern); one DB-backed case asserts the
 * reader actually ROUTES a date model to that logic, which is the part that was
 * broken.
 */

import { describe, expect, test } from 'bun:test';
import {
	defaultEmbedSourceDeps,
	type EmbedDoc,
	resolveEmbedDocs,
} from '../../src/ai/rag/embed_source.ts';
import { buildImageContextSummary } from '../../src/ai/rag/image_source.ts';
import { docSections } from '../../src/ai/rag/indexer.ts';
import { contributorEgressSections, __test as retrievalTest } from '../../src/ai/rag/retrieval.ts';
import { buildRoleReader, spanOfDateItems } from '../../src/ai/rag/role_reader.ts';
import type { Ddo } from '../../src/core/concepts/ddo.ts';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import { ddDateToSeconds } from '../../src/core/media/file_date.ts';

/** A stored component_date item as the matrix holds it. */
const item = (start: object | null, end?: object | null) => ({
	id: 1,
	...(start === null ? {} : { start }),
	...(end === undefined || end === null ? {} : { end }),
});

describe('spanOfDateItems', () => {
	test('a start+end item spans both endpoints and labels the range', () => {
		const span = spanOfDateItems([
			item({ year: 1999, month: 1, day: 1 }, { year: 2008, month: 9, day: 30 }),
		]);
		expect(span).not.toBeNull();
		expect(span?.from).toBe(ddDateToSeconds({ year: 1999, month: 1, day: 1 }));
		expect(span?.to).toBe(ddDateToSeconds({ year: 2008, month: 9, day: 30 }));
		// The bug this file guards: from === to (a zero-width range) would make
		// the characterizer's confidence meaningless.
		expect(span?.from).toBeLessThan(span?.to as number);
		expect(span?.label).toBe('1999/01/01 <> 2008/09/30');
	});

	test('a point date closes on its own start', () => {
		const span = spanOfDateItems([item({ year: -218 })]);
		expect(span?.from).toBe(ddDateToSeconds({ year: -218 }));
		expect(span?.to).toBe(span?.from);
		expect(span?.label).toBe('-218');
	});

	test('multiple items collapse to the widest span', () => {
		const span = spanOfDateItems([
			item({ year: 1950 }, { year: 1960 }),
			item({ year: 1900 }, { year: 1910 }),
			item({ year: 2000 }),
		]);
		expect(span?.from).toBe(ddDateToSeconds({ year: 1900 }));
		expect(span?.to).toBe(ddDateToSeconds({ year: 2000 }));
	});

	test('BCE years order below CE years on one scale', () => {
		const bce = spanOfDateItems([item({ year: -50 })]);
		const ce = spanOfDateItems([item({ year: 50 })]);
		expect(bce?.from).toBeLessThan(ce?.from as number);
	});

	test('yearless items yield null, never a 0-seconds range', () => {
		// {time: 0} with no year is the junk shape a legacy save could persist;
		// treating it as year 0 would drag every span back to the epoch.
		expect(spanOfDateItems([item({ time: 0 })])).toBeNull();
		expect(spanOfDateItems([])).toBeNull();
		expect(spanOfDateItems([null, '', 7])).toBeNull();
	});

	test('a yearless item does not poison a usable sibling', () => {
		const span = spanOfDateItems([item({ time: 0 }), item({ year: 1888 })]);
		expect(span?.from).toBe(ddDateToSeconds({ year: 1888 }));
		expect(span?.to).toBe(ddDateToSeconds({ year: 1888 }));
	});
});

describe('buildRoleReader', () => {
	test('routes a component_date to the date reader (not the text path)', async () => {
		// test3/1·test145 is the canonical playground date; the fixture manifest
		// pins it as hole-free. Values are not asserted (other suites edit the
		// record) — only that a date resolves at all, which is the regression.
		const read = buildRoleReader(['lg-spa'], 'lg-nolan');
		const result = await read('period', 'test145', {
			sectionTipo: 'test3',
			sectionId: 1,
			score: 1,
		} as Parameters<typeof read>[2]);

		expect(result).not.toBeNull();
		expect(result?.kind).toBe('date');
		if (result?.kind === 'date') {
			expect(result.to).toBeGreaterThanOrEqual(result.from);
			expect(result.label).not.toBe('');
		}
	});
});

describe('a role held as a LINK reads its term (RDA-518)', () => {
	// test3/1 · test91 is the canonical playground select: one locator, no text of its own.
	const ROLE = 'test91';
	const AT = { sectionTipo: 'test3', sectionId: 1 };

	test('the characterizer reads the term, not nothing', async () => {
		const read = await buildRoleReader(['lg-eng'], 'lg-nolan')('typology', ROLE, AT);
		expect(read?.kind).toBe('categorical');
		if (read?.kind === 'categorical') expect(read.value).toBe('Yes');
	});

	test('the image context carries the term, the record it depends on, and the section egress judges', async () => {
		const context = await buildImageContextSummary({
			...AT,
			metadata: { typology: ROLE },
			dataLang: 'lg-eng',
		});
		expect(context.text).toBe('typology: Yes');
		expect(context.dependsOn).toHaveLength(1);
		const source = context.dependsOn[0]?.sectionTipo as string;
		expect(source).not.toBe(AT.sectionTipo);
		expect(context.contributors.map((c) => c.resolvedFrom)).toEqual([[source]]);
		// The ACL reads the contributing sections, egress also the label's own section.
		const meta = { contributors: context.contributors };
		expect(retrievalTest.contributorSectionTipos(meta)).toEqual([AT.sectionTipo]);
		expect(contributorEgressSections(meta)).toContain(source);
	});

	test('RDA-612: a select on a LINKED record names its section to egress, and its record to staleness', async () => {
		const PORTAL = 'test80';
		const defaults = defaultEmbedSourceDeps();
		const docOf = async (hostId: number, ddoMap: Ddo[]) => {
			const docs = await resolveEmbedDocs(
				{
					sectionTipo: 'test3',
					sectionId: hostId,
					groups: [{ id: 'card', ddoMap }],
					langs: ['lg-eng'],
					nolan: 'lg-nolan',
				},
				{
					...defaults,
					// record 2 of the playground, pointing at the record that holds the select
					readRecord: async (table, sectionTipo, sectionId) => {
						const record = await defaults.readRecord(table, sectionTipo, sectionId);
						if (record === null || sectionId === AT.sectionId) return record;
						const link = {
							id: 1,
							section_tipo: 'test3',
							section_id: AT.sectionId,
							from_component_tipo: PORTAL,
						};
						return {
							...record,
							columns: { ...record.columns, relation: { [PORTAL]: [link] } },
						} as unknown as MatrixRecord;
					},
				},
			);
			expect(docs).toHaveLength(1);
			return docs[0] as EmbedDoc;
		};
		// CONTROL: the select on the host itself
		const own = await docOf(AT.sectionId, [{ tipo: ROLE, section_tipo: 'self', mode: 'list' }]);
		const source = own.contributors[0]?.resolvedFrom?.[0] as string;
		expect(source).not.toBe('test3');

		const linked = await docOf(2, [
			{ tipo: PORTAL, section_tipo: 'self', mode: 'list' },
			{ tipo: ROLE, section_tipo: 'test3', parent: PORTAL }, // no mode: a relation is a 'list'
		]);
		expect(linked.text).toContain('Yes');
		expect([...docSections('test3', linked)].sort()).toEqual([source, 'test3'].sort());
		expect(contributorEgressSections({ contributors: linked.contributors })).toContain(source);
		expect(retrievalTest.contributorSectionTipos({ contributors: linked.contributors })).toEqual([
			'test3',
		]);
		const label = own.dependsOn?.find((target) => target.sectionTipo === source);
		expect(label).toBeDefined();
		expect(linked.dependsOn).toContainEqual(label as NonNullable<typeof label>);
		expect(linked.dependsOn).toContainEqual({ sectionTipo: 'test3', sectionId: AT.sectionId });
	});
});
