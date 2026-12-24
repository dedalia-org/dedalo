/**
 * RCY-249 — get_diffusion_v5_references_html re-inlines each reference tag's
 * stored locator LITERALLY. The retired `value.replace(mark, string)` read the
 * replacement as a pattern: an editor-saved locator value carrying `$'`, `` $` ``
 * or `$&` expanded to text around the match (2^N growth over N tags — an OOM'd
 * runner), and each replace re-searched the running output. The fix splices at
 * the marks' own offsets in ONE pass over the source text.
 */
import { describe, expect, test } from 'bun:test';
import { fieldOutputCharges } from '../../src/diffusion/parsers/field_output_charge.ts';
import { inlineReferenceLocators } from '../../src/diffusion/resolve/resolver.ts';
import { refusalOf } from '../helpers/refusal.ts';

const pair = (id: number, text: string) =>
	`[reference-n-${id}-r${id}-data::data]${text}[/reference-n-${id}-r${id}-data::data]`;

describe('inlineReferenceLocators (RCY-249)', () => {
	test('an in/out pair carries the locator, id dropped, section_id as a string', () => {
		const out = inlineReferenceLocators(`<p>${pair(1, 'cita')}</p>`, [
			{ id: 9, section_tipo: 'test3', section_id: 4, tag_id: '1', tag_type: 'reference' },
		]);
		const data = "[{'section_tipo':'test3','section_id':'4','tag_id':'1','tag_type':'reference'}]";
		expect(out).toBe(
			`<p>[reference-n-1-reference 1-data:${data}:data]cita[/reference-n-1-reference 1-data:${data}:data]</p>`,
		);
	});

	test("replacement special patterns ($' $` $& $$) are inserted literally", () => {
		const out = inlineReferenceLocators(`A${pair(1, 'x')}Z`, [
			{ section_tipo: 'test3', section_id: 1, tag_id: 1, tag_type: 'reference', type: "$'$`$&$$" },
		]);
		expect(out).toContain("'type':'$'$`$&$$'");
		expect(out.startsWith('A[reference-n-1-reference 1-data:')).toBe(true);
		expect(out.endsWith(':data]Z')).toBe(true);
		// exactly one in + one out tag, nothing duplicated
		expect(out.split('[reference-n-1').length - 1).toBe(1);
		expect(out.split('[/reference-n-1').length - 1).toBe(1);
	});

	test('N crafted tags grow the value LINEARLY, never 2^N', () => {
		const n = 24;
		const raw = Array.from({ length: n }, (_, i) => pair(i + 1, `t${i}`)).join(' ');
		const locators = Array.from({ length: n }, (_, i) => ({
			section_tipo: 'test3',
			section_id: i + 1,
			tag_id: i + 1,
			tag_type: 'reference',
			type: "$'",
		}));
		const out = inlineReferenceLocators(raw, locators);
		// each pair gains at most two locator payloads (~120 bytes each)
		expect(out.length).toBeLessThan(raw.length + n * 2 * 200);
		expect(out.split("'type':'$''").length - 1).toBe(n * 2);
	});

	test('a later mark never matches text an earlier rewrite inserted', () => {
		// locator 1's value contains locator 2's raw in-tag text
		const trap = '[reference-n-2-r2-data::data]';
		const out = inlineReferenceLocators(`${pair(1, 'a')} ${pair(2, 'b')}`, [
			{ section_tipo: 'test3', section_id: 1, tag_id: 1, tag_type: 'reference', type: trap },
			{ section_tipo: 'test3', section_id: 2, tag_id: 2, tag_type: 'reference' },
		]);
		// the trap text survives verbatim inside locator 1's payload (twice: in + out)
		expect(out.split(trap).length - 1).toBe(2);
		expect(out).toContain(
			"[reference-n-2-reference 2-data:[{'section_tipo':'test3','section_id':'2','tag_id':2,'tag_type':'reference'}]:data]b",
		);
	});

	test('a tag without a stored locator is left untouched', () => {
		const raw = `x${pair(3, 'c')}y`;
		expect(inlineReferenceLocators(raw, [])).toBe(raw);
	});

	test('RDA-504: only the locator law’s keys are published, whatever else was stored', () => {
		const out = inlineReferenceLocators(pair(1, 'x'), [
			{
				section_tipo: 'test3',
				section_id: 1,
				tag_id: 1,
				tag_type: 'reference',
				section_top_id: '1',
				private_note: 'not for the public site',
			},
		]);
		expect(out).toContain(
			"[{'section_tipo':'test3','section_id':'1','tag_id':1,'tag_type':'reference','section_top_id':'1'}]",
		);
		expect(out).not.toContain('private_note');
	});

	test('RDA-504: one long locator named by many marks is refused at the field ceiling', async () => {
		const locators = [
			{
				section_tipo: 'test3',
				section_id: 1,
				tag_id: 1,
				tag_type: 'reference',
				type: 't'.repeat(100_000),
			},
		];
		const raw = pair(1, 'x').repeat(2_000); // 400 MB inlined
		const inline = (marks: string, maxBytes?: number) =>
			inlineReferenceLocators(
				marks,
				locators,
				new Set(),
				fieldOutputCharges('fn', 'why', maxBytes)(null),
			);
		const refusal = await refusalOf(Promise.resolve().then(() => inline(raw)));
		expect(refusal.code).toBe('diffusion.value_rejected');
		// boundary: one pair carries the payload twice
		const payload = (inline(pair(1, 'x')).split('-data:')[1] as string).split(
			':data]',
		)[0] as string;
		expect(() => inline(pair(1, 'x'), 2 * payload.length)).not.toThrow();
		expect(() => inline(pair(1, 'x'), 2 * payload.length - 1)).toThrow();
	});

	test('RDA-613: each language of the text is charged as its own cell', () => {
		const locators = [{ section_tipo: 'test3', section_id: 1, tag_id: 1, tag_type: 'reference' }];
		const raw = pair(1, 'x');
		const inlined = inlineReferenceLocators(raw, locators);
		const cellBytes =
			2 * ((inlined.split('-data:')[1] as string).split(':data]')[0] as string).length;
		const charges = fieldOutputCharges('fn', 'why', cellBytes);
		const inline = (lang: string | null) =>
			inlineReferenceLocators(raw, locators, new Set(), charges(lang));
		expect(['lg-eng', 'lg-spa', null].map(inline)).toEqual([inlined, inlined, inlined]);
		// a second text of the same language lands in the same cell
		expect(() => inline('lg-nolan')).toThrow();
	});
});
