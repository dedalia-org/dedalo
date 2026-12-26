// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rule). No database:
// this gate feeds a section_map descriptor in and reads the resolved config out, so
// every tipo is an opaque identifier and the migration is a rename.

import { describe, expect, spyOn, test } from 'bun:test';
import type { RagEmbedGroup } from '../../src/ai/rag/config.ts';
import {
	declaredNestedPairs,
	type EmbedSourceDeps,
	RAG_SYSTEM_PRINCIPAL,
	resolveEmbedDocs,
} from '../../src/ai/rag/embed_source.ts';
import type { Ddo } from '../../src/core/concepts/ddo.ts';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { buildDataItem } from '../../src/core/resolve/component_data.ts';
import { currentDataLang } from '../../src/core/resolve/request_lang.ts';
import { currentPrincipal } from '../../src/core/security/request_context.ts';

/**
 * embed_source resolution — the ddo_map → composite-document driver (2026-07-22).
 * A fake emit seam stands in for read.ts emitDdoData, so these run offline and
 * assert the CONTRACT: one doc per (group, lang); deep-resolved relation text
 * (child items from the target section) harvested while locator MAIN entries are
 * skipped; map-order + `## label` headers; contributors carry the target
 * sections; empty entries prune; and — the coherence law — resolution runs under
 * the SYSTEM principal + the EXPLICIT doc lang, whatever ambient scope the
 * caller (a saving user) had.
 */

const SECTION = 'test205'; // "virtual" host — records keyed by this tipo
const RECORD: MatrixRecord = {
	id: 1,
	section_id: 42,
	section_tipo: SECTION,
} as unknown as MatrixRecord;

const TITLE_DDO: Ddo = { tipo: 'test140', section_tipo: 'self', mode: 'list' };
const MINT_DDO: Ddo = { tipo: 'test138', section_tipo: 'self', mode: 'list' };
const MINT_TERM_DDO: Ddo = {
	tipo: 'dd812',
	section_tipo: 'dd810',
	parent: 'test138',
	mode: 'list',
};

const GROUP: RagEmbedGroup = {
	id: 'card',
	ddoMap: [TITLE_DDO, MINT_DDO, MINT_TERM_DDO],
};

/** Values per (tipo, lang) the fake emit resolves. */
const VALUES: Record<string, Record<string, string>> = {
	test140: { 'lg-spa': 'Moneda de plata', 'lg-eng': 'Silver coin' },
	dd812: { 'lg-spa': 'Ceca de Lugdunum', 'lg-eng': 'Mint of Lugdunum' },
};

/**
 * The fake emit seam. Mirrors the real emitDdoData contract shape: the TITLE
 * literal pushes one item with a string value; the MINT relation pushes a MAIN
 * item whose entries are LOCATORS (no string value — must be skipped) plus the
 * deep-resolved dd812 child item attributed to the TARGET section dd810.
 */
const fakeEmit: EmbedSourceDeps['emitDdo'] = async (
	ddo,
	_ddoMap,
	_record,
	row,
	_mode,
	lang,
	_callerTipo,
	emission,
) => {
	if (ddo.tipo === 'test140') {
		const value = VALUES.test140?.[lang];
		emission.items.push(
			buildDataItem('test140', row.section_tipo, row.section_id, 'list', lang, [
				{ value: value ?? '' },
			]),
		);
		return;
	}
	if (ddo.tipo === 'test138') {
		// relation MAIN item: locator entries — no harvestable string value
		emission.items.push(
			buildDataItem('test138', row.section_tipo, row.section_id, 'list', lang, [
				{ section_tipo: 'dd810', section_id: 7 },
			]),
		);
		// deep child: the mint's term, resolved in the TARGET section
		const term = VALUES.dd812?.[lang];
		emission.items.push(buildDataItem('dd812', 'dd810', 7, 'list', lang, [{ value: term ?? '' }]));
		return;
	}
	throw new Error(`fakeEmit: unexpected top-level tipo '${ddo.tipo}'`);
};

function fakeDeps(overrides: Partial<EmbedSourceDeps> = {}): EmbedSourceDeps {
	return {
		emitDdo: fakeEmit,
		readRecord: async () => RECORD,
		resolveMatrixTable: async () => 'matrix',
		isRelation: async (tipo) => tipo === 'test138', // the mint relation
		entryUsesLangs: async () => true,
		labelOf: async (tipo, lang) =>
			tipo === 'test140' ? (lang === 'lg-spa' ? 'Título' : 'Title') : 'Mint',
		...overrides,
	};
}

const INPUT = {
	sectionTipo: SECTION,
	sectionId: 42,
	groups: [GROUP],
	langs: ['lg-spa', 'lg-eng'] as const,
	nolan: 'lg-nolan',
};

describe('resolveEmbedDocs', () => {
	test('one doc per (group, lang); deep term harvested; locator MAIN skipped; headers in map order', async () => {
		const docs = await resolveEmbedDocs(INPUT, fakeDeps());
		expect(docs.length).toBe(2); // one per lang

		const spa = docs.find((d) => d.lang === 'lg-spa');
		expect(spa).toBeDefined();
		expect(spa!.group).toBe('card');
		// map order: title first, then the relation's deep-resolved term
		expect(spa!.text).toBe('## Título\nMoneda de plata\n\n## Mint\nCeca de Lugdunum');
		// the raw locator {section_tipo, section_id} never leaked into the text
		expect(spa!.text).not.toContain('dd810');

		const eng = docs.find((d) => d.lang === 'lg-eng');
		expect(eng!.text).toContain('Mint of Lugdunum');
	});

	test('a document with no text yet still names what it was read through (RDA-832)', async () => {
		const linkOnly = { ...INPUT, groups: [{ ...GROUP, ddoMap: GROUP.ddoMap.slice(1) }] };
		const emitEmptyTerm: EmbedSourceDeps['emitDdo'] = async (...args) => {
			await fakeEmit(...args);
			for (const item of args[7].items) {
				if (item.tipo === 'dd812') item.entries = [{ value: '' }];
			}
		};
		const docs = await resolveEmbedDocs(linkOnly, fakeDeps({ emitDdo: emitEmptyTerm }));
		expect(docs.map((doc) => [doc.lang, doc.text, doc.dependsOn])).toEqual([
			['lg-spa', '', [{ sectionTipo: 'dd810', sectionId: 7 }]],
			['lg-eng', '', [{ sectionTipo: 'dd810', sectionId: 7 }]],
		]);
	});

	test('contributors carry the contributing component AND the deep target section', async () => {
		const docs = await resolveEmbedDocs(INPUT, fakeDeps());
		const spa = docs.find((d) => d.lang === 'lg-spa');
		// test140's text came from the host; test138's harvested text came ONLY from
		// the deep target dd810 (its MAIN locator entries contribute no text) —
		// the host itself is egress-checked separately as the passage's section.
		expect(spa!.contributors).toEqual([
			{ componentTipo: 'test140', sectionTipos: [SECTION], gated: [], targetRecords: [] },
			// the DECLARED nested dd812 @ dd810 is recorded for the retrieval ACL (RCY-087)
			{
				componentTipo: 'test138',
				sectionTipos: ['dd810'],
				gated: [{ sectionTipo: 'dd810', componentTipo: 'dd812' }],
				targetRecords: [{ sectionTipo: 'dd810', sectionId: 7 }],
			},
		]);
	});

	test('COHERENCE: resolution runs under the SYSTEM principal + the explicit doc lang', async () => {
		const seen: Array<{ principal: unknown; dataLang: string; emitLang: string }> = [];
		const spyEmit: EmbedSourceDeps['emitDdo'] = async (ddo, m, r, row, mode, lang, c, emission) => {
			seen.push({
				principal: currentPrincipal(),
				dataLang: currentDataLang(),
				emitLang: lang,
			});
			return fakeEmit(ddo, m, r, row, mode, lang, c, emission);
		};
		await resolveEmbedDocs(INPUT, fakeDeps({ emitDdo: spyEmit }));
		expect(seen.length).toBeGreaterThan(0);
		for (const call of seen) {
			// the ambient identity inside resolution is ALWAYS the system principal…
			expect(call.principal).toBe(RAG_SYSTEM_PRINCIPAL);
			// …and the ALS data lang equals the explicit per-doc lang (never a
			// caller's ambient lang, never the install default by accident).
			expect(call.dataLang).toBe(call.emitLang);
		}
		const langsSeen = new Set(seen.map((s) => s.dataLang));
		expect(langsSeen).toEqual(new Set(['lg-spa', 'lg-eng']));
	});

	test('a lang-independent group resolves ONCE under nolan', async () => {
		const docs = await resolveEmbedDocs(
			{ ...INPUT, groups: [{ id: 'plain', ddoMap: [TITLE_DDO] }] },
			fakeDeps({
				entryUsesLangs: async () => false,
				emitDdo: async (_d, _m, _r, row, _mode, lang, _c, emission) => {
					emission.items.push(
						buildDataItem('test140', row.section_tipo, row.section_id, 'list', lang, [
							{ value: 'no-lang value' },
						]),
					);
				},
			}),
		);
		expect(docs.length).toBe(1);
		expect(docs[0]!.lang).toBe('lg-nolan');
	});

	test('empty entries prune; an all-empty group yields no doc', async () => {
		const docs = await resolveEmbedDocs(
			INPUT,
			fakeDeps({
				emitDdo: async (ddo, _m, _r, row, _mode, lang, _c, emission) => {
					if (ddo.tipo !== 'test140') return; // mint resolves to nothing
					emission.items.push(
						buildDataItem('test140', row.section_tipo, row.section_id, 'list', lang, [
							{ value: lang === 'lg-spa' ? 'Solo español' : '' },
						]),
					);
				},
			}),
		);
		// lg-eng resolved fully empty → no doc for it
		expect(docs.map((d) => d.lang)).toEqual(['lg-spa']);
		expect(docs[0]!.text).toBe('## Título\nSolo español');
		expect(docs[0]!.contributors).toEqual([
			{ componentTipo: 'test140', sectionTipos: [SECTION], gated: [], targetRecords: [] },
		]);
	});

	test('a throwing entry is dropped deterministically; the rest of the doc survives', async () => {
		const docs = await resolveEmbedDocs(
			INPUT,
			fakeDeps({
				emitDdo: async (ddo, m, r, row, mode, lang, c, emission) => {
					if (ddo.tipo === 'test138') throw new DedaloError('request.invalid_tipo');
					return fakeEmit(ddo, m, r, row, mode, lang, c, emission);
				},
			}),
		);
		const spa = docs.find((d) => d.lang === 'lg-spa');
		expect(spa!.text).toBe('## Título\nMoneda de plata');
	});

	test('a read that FAILED throws — never a document without that entry (RCZ-175)', async () => {
		// A driver error, an I/O error, a retryable engine refusal: the answer is unknown,
		// and a doc missing the entry would make the indexer prune what it stores.
		for (const failure of [
			new Error('Connection closed'),
			Object.assign(new Error('statement timeout'), { errno: '57014' }),
			new DedaloError('rate.limited'),
		]) {
			const failing: EmbedSourceDeps['emitDdo'] = async (ddo, m, r, row, mode, lang, c, e) => {
				if (ddo.tipo === 'test138') throw failure;
				return fakeEmit(ddo, m, r, row, mode, lang, c, e);
			};
			const logged = spyOn(console, 'error').mockImplementation(() => {});
			await expect(resolveEmbedDocs(INPUT, fakeDeps({ emitDdo: failing }))).rejects.toMatchObject({
				message: "embed group 'card' entry 'test138' could not be read",
				cause: failure,
			});
			expect(logged).toHaveBeenCalledTimes(0); // the indexer logs it, once
			logged.mockRestore();
		}
		// the three lookups beside the emission answer the same way
		const down = async () => {
			throw new Error('Connection closed');
		};
		for (const dep of ['isRelation', 'entryUsesLangs', 'labelOf'] as const) {
			const groups = [{ id: 'g', ddoMap: [{ ...TITLE_DDO, mode: undefined }] }] as never;
			await expect(
				resolveEmbedDocs({ ...INPUT, groups }, fakeDeps({ [dep]: down })),
			).rejects.toMatchObject({ cause: { message: 'Connection closed' } });
		}
	});

	test('one broken entry (a bad alias) costs the document that entry only, at every question', async () => {
		const broken = new DedaloError('ontology.invalid_node');
		const groups = [{ ...GROUP, ddoMap: GROUP.ddoMap.map((ddo) => ({ ...ddo, mode: undefined })) }];
		for (const dep of ['isRelation', 'entryUsesLangs', 'labelOf'] as const) {
			const intact = fakeDeps()[dep] as (tipo: string, lang: string) => Promise<never>;
			const failing = async (tipo: string, lang: string) => {
				if (tipo === 'test138') throw broken;
				return intact(tipo, lang);
			};
			const docs = await resolveEmbedDocs(
				{ ...INPUT, groups } as never,
				fakeDeps({ [dep]: failing }),
			);
			expect([dep, docs.map((doc) => doc.text)]).toEqual([
				dep,
				['## Título\nMoneda de plata', expect.stringMatching(/^## Title\n[^#]+$/)],
			]);
		}
	});

	test('a broken CHILD takes its whole entry: the portal never falls back to its own columns', async () => {
		const child = { tipo: 'dd812', section_tipo: 'dd810', parent: 'test138' };
		const [title, portal] = GROUP.ddoMap.filter((ddo) => ddo.parent !== 'test138');
		const groups = [{ ...GROUP, ddoMap: [title, { ...portal, mode: undefined }, child] }];
		const emitted: string[] = [];
		const docs = await resolveEmbedDocs(
			{ ...INPUT, groups } as never,
			fakeDeps({
				isRelation: async (tipo) => {
					if (tipo === 'dd812') throw new DedaloError('ontology.invalid_node');
					return tipo === 'test138';
				},
				emitDdo: async (ddo, ...rest) => {
					emitted.push(ddo.tipo);
					return fakeEmit(ddo, ...rest);
				},
			}),
		);
		expect(emitted).toEqual(['test140', 'test140']); // one per language, the portal never asked
		expect(docs[0]?.text).toBe('## Título\nMoneda de plata');
	});

	test('a broken GRANDCHILD takes every entry that declares it, and the log names each', async () => {
		const [title, portal] = GROUP.ddoMap.filter((ddo) => ddo.parent !== 'test138');
		const ddoMap = [
			title,
			{ ...portal, mode: undefined }, // test138 > dd812 > test90
			{ tipo: 'dd812', section_tipo: 'dd810', parent: 'test138' },
			{ tipo: 'dd812', section_tipo: 'dd810', parent: 'self' }, // the same relation, placed twice
			{ tipo: 'test90', section_tipo: 'dd810', parent: 'dd812' },
			{ tipo: 'dd812', section_tipo: 'dd810', parent: 'test90' }, // a cycle ends the walk
		];
		const emitted = new Set<string>();
		const logged = spyOn(console, 'error').mockImplementation(() => {});
		try {
			await resolveEmbedDocs(
				{ ...INPUT, groups: [{ ...GROUP, ddoMap }] } as never,
				fakeDeps({
					isRelation: async (tipo) => {
						if (tipo === 'test90') throw new DedaloError('ontology.invalid_node');
						return tipo !== 'test140';
					},
					emitDdo: async (ddo) => {
						emitted.add(ddo.tipo);
					},
				}),
			);
			expect([...emitted]).toEqual(['test140']);
			const lines = logged.mock.calls.map(([line]) => String(line));
			expect(lines).toHaveLength(3); // the refusal, then each entry it costs
			expect(lines[0]).toContain("entry 'test90' failed to resolve");
			expect(lines[1]).toContain("entry 'test138' is left out whole");
			expect(lines[2]).toContain("entry 'dd812' is left out whole");
		} finally {
			logged.mockRestore();
		}
	});

	test('MODE RULE: explicit mode honored verbatim; absent mode defaults literal→edit, relation→list', async () => {
		// The live bug this pins: mode 'list' triggers component_text_area's
		// 130-char list-preview truncation — a 2.1 MB transcription embedded as
		// 154 chars. Absent mode must default literals to edit (full value);
		// an explicitly authored mode is the author's call and passes verbatim.
		const seen: Array<{ tipo: string; mode: string; childModes: string[] }> = [];
		const spyEmit: EmbedSourceDeps['emitDdo'] = async (
			ddo,
			ddoMap,
			r,
			row,
			mode,
			lang,
			c,
			emission,
		) => {
			seen.push({
				tipo: ddo.tipo,
				mode,
				childModes: ddoMap.filter((d) => d.parent === ddo.tipo).map((d) => d.mode ?? '?'),
			});
			return fakeEmit(ddo, ddoMap, r, row, mode, lang, c, emission);
		};
		// No modes authored anywhere → defaults apply (incl. the deep literal child).
		const bare: RagEmbedGroup = {
			id: 'card',
			ddoMap: [
				{ tipo: 'test140', section_tipo: 'self' },
				{ tipo: 'test138', section_tipo: 'self' },
				{ tipo: 'dd812', section_tipo: 'dd810', parent: 'test138' },
			],
		};
		await resolveEmbedDocs(
			{ ...INPUT, groups: [bare], langs: ['lg-spa'] },
			fakeDeps({ emitDdo: spyEmit }),
		);
		expect(seen.find((s) => s.tipo === 'test140')?.mode).toBe('edit'); // literal default
		const mint = seen.find((s) => s.tipo === 'test138');
		expect(mint?.mode).toBe('list'); // relation default
		expect(mint?.childModes).toEqual(['edit']); // deep literal child defaulted too

		// Explicit modes pass verbatim — even 'list' on a literal (author's call).
		seen.length = 0;
		await resolveEmbedDocs({ ...INPUT, langs: ['lg-spa'] }, fakeDeps({ emitDdo: spyEmit }));
		expect(seen.find((s) => s.tipo === 'test140')?.mode).toBe('list'); // INPUT's map authors 'list'
	});

	test('missing record or no groups → []', async () => {
		expect(await resolveEmbedDocs({ ...INPUT, groups: [] }, fakeDeps())).toEqual([]);
		expect(await resolveEmbedDocs(INPUT, fakeDeps({ readRecord: async () => null }))).toEqual([]);
	});

	test('HTML in values is flattened to plain text', async () => {
		const docs = await resolveEmbedDocs(
			{ ...INPUT, langs: ['lg-spa'] },
			fakeDeps({
				emitDdo: async (ddo, _m, _r, row, _mode, lang, _c, emission) => {
					if (ddo.tipo !== 'test140') return;
					emission.items.push(
						buildDataItem('test140', row.section_tipo, row.section_id, 'list', lang, [
							{ value: '<p>Hola <strong>mundo</strong></p>' },
						]),
					);
				},
			}),
		);
		expect(docs[0]!.text).toContain('Hola mundo');
		expect(docs[0]!.text).not.toContain('<strong>');
	});
});

describe('declaredNestedPairs (RCY-087) — what the retrieval ACL judges at its own section', () => {
	const top: Ddo = { tipo: 'test138', section_tipo: 'self' };
	test('every declared descendant, at every plain section; a self/undeclared child is the raised own-config case', () => {
		const map: Ddo[] = [
			top,
			{ tipo: 'dd812', section_tipo: 'dd810', parent: 'test138' },
			{ tipo: 'test90', section_tipo: ['test3', 'self', 'test2'], parent: 'dd812' },
			{ tipo: 'test91', section_tipo: 'self', parent: 'test138' },
			{ tipo: 'test92', parent: 'test138' },
			{ tipo: 'test93', section_tipo: 'test3', parent: 'other' },
		];
		expect(declaredNestedPairs(top, map)).toEqual([
			{ sectionTipo: 'dd810', componentTipo: 'dd812' },
			{ sectionTipo: 'test3', componentTipo: 'test90' },
			{ sectionTipo: 'test2', componentTipo: 'test90' },
		]);
	});

	test('a cyclic map terminates — the nested occurrence of the entry is a ddo of its own, gated', () => {
		const map: Ddo[] = [
			top,
			{ tipo: 'a1', section_tipo: 'test3', parent: 'test138' },
			{ tipo: 'test138', section_tipo: 'test2', parent: 'a1' },
		];
		expect(declaredNestedPairs(top, map)).toEqual([
			{ sectionTipo: 'test3', componentTipo: 'a1' },
			{ sectionTipo: 'test2', componentTipo: 'test138' },
		]);
	});

	test('the same component declared under two parents at two sections: both occurrences are gated', () => {
		const map: Ddo[] = [
			top,
			{ tipo: 'p1', section_tipo: 'test3', parent: 'test138' },
			{ tipo: 'p2', section_tipo: 'test2', parent: 'test138' },
			{ tipo: 'test90', section_tipo: 'test3', parent: 'p1' },
			{ tipo: 'test90', section_tipo: 'test2', parent: 'p2' },
		];
		expect(declaredNestedPairs(top, map)).toEqual([
			{ sectionTipo: 'test3', componentTipo: 'p1' },
			{ sectionTipo: 'test2', componentTipo: 'p2' },
			{ sectionTipo: 'test3', componentTipo: 'test90' },
			{ sectionTipo: 'test2', componentTipo: 'test90' },
		]);
	});
});

describe('every value kind reaches the document as words (RDA-548/563)', () => {
	const only = async (tipo: string, value: unknown) =>
		(
			await resolveEmbedDocs(
				{ ...INPUT, groups: [{ id: 'one', ddoMap: [{ ...TITLE_DDO, tipo }] }], langs: ['lg-spa'] },
				fakeDeps({
					labelOf: async () => 'Field',
					isRelation: async () => false,
					emitDdo: async (_d, _m, _r, row, _mode, lang, _c, emission) => {
						emission.items.push(
							buildDataItem(tipo, row.section_tipo, row.section_id, 'list', lang, [value]),
						);
					},
				}),
			)
		)[0]?.text;

	test('a number, a date and an IRI are embedded', async () => {
		expect(await only('test22', { value: 1931 })).toContain('1931');
		expect(await only('test145', { start: { year: 1931, month: 4, day: 14 } })).toContain('1931');
		expect(await only('test140', { iri: 'https://example.org/coin/7' })).toContain(
			'https://example.org/coin/7',
		);
	});

	test('annotation marks are not words', async () => {
		const text = await only('test17', {
			value: '<p>Before [index-n-1-uno-data::data]coin[/index-n-1-uno-data::data] after</p>',
		});
		expect(text).toContain('coin');
		expect(text).not.toContain('index-n');
	});
});
