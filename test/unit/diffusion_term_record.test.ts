/**
 * THE PUBLISHED TERM of a record (src/diffusion/resolve/term_record.ts,
 * WC-2026-12-24-diffusion-term-parts) — PURE, no database: the records are a map.
 *
 * RED before: one language was chosen for the whole term, so a part held without
 * language vanished beside a translated one ('Cabeza' for '04, Cabeza'); the values
 * of one component joined with ', ' like two components; a term that is a LINK was
 * nothing at all. The end-to-end wiring is in diffusion_ddo_hop_native.
 */

import { describe, expect, test } from 'bun:test';
import {
	resolveTermRecord,
	type TermPart,
	type TermRecordDeps,
	type UntranslatedRule,
} from '../../src/diffusion/resolve/term_record.ts';

const text = (...items: [string, string][]): TermPart => ({
	kind: 'text',
	items: items.map(([lang, value]) => ({ lang, value })),
});
const linkTo = (...ids: number[]): TermPart => ({
	kind: 'targets',
	targets: ids.map((sectionId) => ({ sectionTipo: 'test10', sectionId })),
});

function term(
	records: Record<number, TermPart[]>,
	options: { untranslated?: UntranslatedRule; refused?: number[] } = {},
) {
	const deps: TermRecordDeps = {
		langs: ['lg-spa', 'lg-eng'],
		mainLang: 'lg-spa',
		untranslated: options.untranslated ?? 'all',
		partsOf: async (target) => records[Number(target.sectionId)] ?? null,
		allowed: async (target) => !(options.refused ?? []).includes(Number(target.sectionId)),
	};
	return resolveTermRecord({ sectionTipo: 'test10', sectionId: 1 }, deps);
}

describe('a term is one part per component', () => {
	test('each part picks its own language', async () => {
		const parts = [text(['lg-nolan', '04']), text(['lg-spa', 'Cabeza'], ['lg-eng', 'Head'])];
		expect((await term({ 1: parts }))?.byLang).toEqual({
			'lg-spa': '04, Cabeza',
			'lg-eng': '04, Head',
		});
	});

	test("the values of one component join with ' | ', components with ', '", async () => {
		const parts = [text(['lg-spa', 'Arse'], ['lg-spa', 'Saguntum']), text(['lg-spa', 'Iberia'])];
		expect((await term({ 1: parts }))?.byLang['lg-spa']).toBe('Arse | Saguntum, Iberia');
	});

	test('a component holding only empty items keeps its slot; one holding none does not', async () => {
		expect(
			(await term({ 1: [text(['lg-spa', 'Folguera et al.']), text(['lg-spa', ''])] }))?.byLang[
				'lg-spa'
			],
		).toBe('Folguera et al., ');
		expect(
			(await term({ 1: [text(['lg-spa', 'Folguera et al.']), text()] }))?.byLang['lg-spa'],
		).toBe('Folguera et al.');
	});

	test('a record without a term, or holding nothing, has none', async () => {
		expect(await term({})).toBeUndefined();
		expect(await term({ 1: [text()] })).toBeUndefined();
	});
});

describe('a part of another family (a date), already rendered per language', () => {
	test('takes its slot in the languages it holds text in, and none in the others', async () => {
		const rendered: TermPart = { kind: 'rendered', byLang: { 'lg-spa': '1936', 'lg-eng': '' } };
		expect((await term({ 1: [text(['lg-nolan', 'Guerra']), rendered] }))?.byLang).toEqual({
			'lg-spa': 'Guerra, 1936',
			'lg-eng': 'Guerra',
		});
	});
});

describe('an untranslated part', () => {
	const parts = [text(['lg-spa', 'Arse'], ['lg-spa', 'Saguntum'])];

	test("'all' (default) publishes every value; 'first' only the first, in the OTHER languages", async () => {
		expect((await term({ 1: parts }))?.byLang['lg-eng']).toBe('Arse | Saguntum');
		expect((await term({ 1: parts }, { untranslated: 'first' }))?.byLang).toEqual({
			'lg-spa': 'Arse | Saguntum',
			'lg-eng': 'Arse',
		});
	});

	test("'first' leaves a part held only without language whole", async () => {
		const plain = [text(['lg-nolan', 'a'], ['lg-nolan', 'b'])];
		expect((await term({ 1: plain }, { untranslated: 'first' }))?.byLang['lg-eng']).toBe('a | b');
	});
});

describe('a part that is a link', () => {
	test("reads its targets' terms and names their sections", async () => {
		const resolved = await term({
			1: [linkTo(2, 3)],
			2: [text(['lg-spa', 'Arse'])],
			3: [text(['lg-spa', 'Emporion'])],
		});
		expect(resolved?.byLang['lg-spa']).toBe('Arse | Emporion');
		expect(resolved?.targetSections).toEqual(['test10', 'test10']);
	});

	test('a refused target is never read', async () => {
		const read: number[] = [];
		const records: Record<number, TermPart[]> = {
			1: [linkTo(2, 3)],
			2: [text(['lg-spa', 'private'])],
			3: [text(['lg-spa', 'public'])],
		};
		const watched = new Proxy(records, {
			get: (held, key) => {
				read.push(Number(String(key)));
				return Reflect.get(held, key);
			},
		});
		expect((await term(watched, { refused: [2] }))?.byLang['lg-spa']).toBe('public');
		expect(read).toEqual([1, 3]);
	});

	test('terms quoting each other end', async () => {
		expect(await term({ 1: [linkTo(2)], 2: [linkTo(1)] })).toBeUndefined();
		// the same record twice, side by side, is not a cycle
		expect((await term({ 1: [linkTo(2, 2)], 2: [text(['lg-spa', 'x'])] }))?.byLang['lg-spa']).toBe(
			'x | x',
		);
	});
});
