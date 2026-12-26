/**
 * DIFF-C for every record the publication WALK reaches without queueing it
 * (RCY-242 class, review-diff S2/S3 2026-12-11). A reached record's content
 * lands in the OWNER's public value, so one the run's principal may not read
 * must contribute NOTHING and must not even be read.
 *
 *   1. add_parents ANCESTORS (buildAncestorChain — the builder ancestorChainOf
 *      wires): a refused ancestor is dropped before its node (term, typology)
 *      is read; the allowed control keeps it.
 *   2. iri LABEL FRAMES (iriFrameLabelReader — iriTitlesByItemId wires it): a
 *      refused frame target yields no title and is never loaded.
 *   3. THE PRODUCER CENSUS (FN_PRODUCER_FRONTIER): every component ddo fn the
 *      resolver dispatches, every ported hop fn and the component_info door is
 *      classified; the set read from the SOURCE must equal the map's keys (a
 *      new producer cannot ship unclassified), and the `ungated` carve-outs are
 *      PINNED (shrink-only: adding one is red here; closing one edits the pin).
 *      Each `frontier` entry names its end-to-end gate (the file + test must
 *      exist). Each `own` producer of the component-fn dispatch is VERIFIED
 *      own (4): run on an in-memory owner record with an env that exposes
 *      only its pure seams (the two seams that reach other records throw on
 *      touch; every seam consulted must be a pure one), it emits a value, the
 *      value is unchanged when a foreign locator is planted WHERE THE FN READS
 *      (its own slot, the paired geolocation items), and no cross-record reader
 *      (term reads, matrix record reads — spied) is called. `map_locator_to_section_label`
 *      (a hop fn, reads the target SECTION's ontology label) is argued, not
 *      run here.
 *
 * The iconography hop is gated end to end on the zzdif domain under a scoped
 * principal: diffusion_frontier_scope_native LAW 5.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createSvgTagPathMemo } from '../../src/core/components/component_text_area/tag_html.ts';
import type { MatrixRecord } from '../../src/core/db/matrix.ts';
import * as matrix from '../../src/core/db/matrix.ts';
import * as tagLocator from '../../src/core/media/tag_locator.ts';
import * as ontologyResolver from '../../src/core/ontology/resolver.ts';
import * as termResolver from '../../src/core/ts_object/term_resolver.ts';
import type { ResolveStep } from '../../src/diffusion/plan/types.ts';
import {
	defaultPublicationValue,
	publicPublicationValue,
} from '../../src/diffusion/resolve/default_value.ts';
import { recordKey } from '../../src/diffusion/resolve/frontier_ledger.ts';
import type { ResolvedLink } from '../../src/diffusion/resolve/record_ir.ts';
import {
	buildAncestorChain,
	type ComponentFnEnv,
	componentFnEnvOf,
	FN_PRODUCER_FRONTIER,
	inlineReferenceLocators,
	iriFrameLabelReader,
	resolveComponentFnAtoms,
} from '../../src/diffusion/resolve/resolver.ts';
import * as selection from '../../src/diffusion/resolve/selection.ts';

const RESOLVER_SOURCE = readFileSync(
	new URL('../../src/diffusion/resolve/resolver.ts', import.meta.url),
	'utf8',
);

/**
 * The carve-outs — SHRINK-ONLY (see the header). 2026-12-13: parse_tag_to_html
 * and get_diffusion_v5_references_html closed (frontier, gated above).
 */
const UNGATED_PIN = ['component_info', 'map_parent_to_norder'];

/** A scalar atom's text ('' for none or another kind). */
const atomText = (atom: unknown): string =>
	String((atom as { value?: unknown } | undefined)?.value ?? '');

/** The component fns that throw on a bare text_area in the census env (they publish nothing). */
const FN_CENSUS_THROWERS: string[] = [];

const TXT = 'zzrtf23';
const REF = 'zzrtf24';
const SVG_TAG =
	"[svg-n-1--data:{'section_tipo':'zzrtf20','section_id':'7','component_tipo':'zzrtf21'}:data]";

describe('reached targets pass the frontier (RCY-242 class)', () => {
	test('add_parents: a refused ancestor is dropped before it is read; the control keeps it', async () => {
		const self: ResolvedLink = { sectionTipo: 'zzrtf1', sectionId: 7 };
		const ancestors = [
			{ section_tipo: 'zzrtf1', section_id: 3 },
			{ section_tipo: 'zzrtf2', section_id: 9 }, // the unreadable one
			{ section_tipo: 'zzrtf1', section_id: 1 },
		];
		const run = async (refuse: string | null) => {
			const read: string[] = [];
			const chain = await buildAncestorChain(self, {
				parentsOf: async () => ancestors,
				nodeOf: async (sectionTipo, sectionId) => {
					read.push(`${sectionTipo}/${sectionId}`);
					return { sectionTipo, sectionId, term: { 'lg-eng': `t${sectionId}` } };
				},
				allowed: async (sectionTipo, sectionId) => `${sectionTipo}/${sectionId}` !== refuse,
			});
			return { chain: chain.map((node) => `${node.sectionTipo}/${node.sectionId}`), read };
		};
		const admitted = await run(null);
		expect(admitted.chain).toEqual(['zzrtf1/7', 'zzrtf1/3', 'zzrtf2/9', 'zzrtf1/1']);
		const refused = await run('zzrtf2/9');
		expect(refused.chain).toEqual(['zzrtf1/7', 'zzrtf1/3', 'zzrtf1/1']);
		expect(refused.read).not.toContain('zzrtf2/9');
	});

	test('iri label frame: a refused target yields no title and is never loaded', async () => {
		const frame = { sectionTipo: 'zzrtf3', sectionId: 9, frameTipo: 'dd560', labelTipos: [] };
		const loads: string[] = [];
		const loadRecord = async (sectionTipo: string, sectionId: number | string) => {
			loads.push(`${sectionTipo}/${sectionId}`);
			return null as MatrixRecord | null;
		};
		const refused = iriFrameLabelReader({
			allowed: async () => false,
			textAllowed: async () => true,
			loadRecord,
		});
		expect(await refused(frame)).toBeNull();
		expect(loads).toEqual([]);
		// Control: an admitted frame IS loaded (the guard, not the fixture, decides).
		const admitted = iriFrameLabelReader({
			allowed: async () => true,
			textAllowed: async () => true,
			loadRecord,
		});
		await admitted(frame);
		expect(loads).toEqual(['zzrtf3/9']);
	});

	test('parse_tag_to_html + v5 references: a refused svg glyph record is never read (src=""), a refused reference target is published with NO data; the allowed control resolves both', async () => {
		// The reference tag as a LEGACY text stores it: its target inline in the tag data.
		const legacy = "[{'section_tipo':'zzrtf22','section_id':'3'}]";
		// person / note payloads are record addresses too (owner 2026-12-13: blanked in both producers).
		const person =
			"[person-a-1-Ana-data:{'section_tipo':'zzrtf26','section_id':'4','component_tipo':'zzrtf27'}:data]";
		const note = "[note-a-2-n-data:{'section_tipo':'zzrtf28','section_id':'5'}:data]";
		const text = `<p>${SVG_TAG}[reference-n-1-r1-data:${legacy}:data]cita[/reference-n-1-r1-data:${legacy}:data]${person}${note}</p>`;
		const record = ownRecord({
			string: { [TXT]: [{ id: 1, lang: 'lg-eng', value: text }] },
			relation: {
				[REF]: [
					{
						id: 1,
						type: 'dd151',
						section_tipo: 'zzrtf22',
						section_id: 3,
						tag_id: '1',
						tag_type: 'reference',
					},
				],
			},
		});
		const properties = spyOn(ontologyResolver, 'getPropertiesByTipo').mockImplementation((async (
			tipo: string,
		) => (tipo === TXT ? { tags_reference: { tipo: REF } } : null)) as never);
		const model = spyOn(ontologyResolver, 'getModelByTipo').mockImplementation((async (
			tipo: string,
		) => (tipo === REF ? 'component_portal' : 'component_svg')) as never);
		const resolveSvg = spyOn(tagLocator, 'resolveTagLocatorMediaPath').mockImplementation(
			(async () => '/svg/web/zzrtfglyph.svg') as never,
		);
		try {
			const run = async (allowed: boolean) => {
				const asked: string[] = [];
				const env: ComponentFnEnv = {
					langs: ['lg-eng'],
					pairedGeolocationTipo: async () => null,
					targetSectionTableOf: () => null,
					svgTagPathMemo: createSvgTagPathMemo(),
					targetAllowed: async (sectionTipo, sectionId) => {
						asked.push(`${sectionTipo}/${sectionId}`);
						return allowed;
					},
				};
				const tags = await resolveComponentFnAtoms(
					env,
					record,
					fnStep('parse_tag_to_html', TXT, 'component_text_area'),
				);
				const v5 = await resolveComponentFnAtoms(
					env,
					record,
					fnStep('get_diffusion_v5_references_html', TXT, 'component_text_area'),
				);
				return {
					tags: atomText(tags[0]),
					v5: atomText(v5[0]),
					asked,
					memo: env.svgTagPathMemo,
				};
			};
			resolveSvg.mockClear();
			const refused = await run(false);
			expect(resolveSvg).not.toHaveBeenCalled();
			expect(refused.asked).toContain('zzrtf20/7');
			expect(refused.asked).toContain('zzrtf22/3');
			expect(refused.memo.paths.size).toBe(0);
			for (const value of [refused.tags, refused.v5]) {
				expect(value).toContain('src=""');
				expect(value).not.toContain('zzrtfglyph');
				// No refused target's ADDRESS reaches either producer's text; every tag is kept.
				for (const address of ['zzrtf20', 'zzrtf22', 'zzrtf26', 'zzrtf28'])
					expect(value, `${address} leaked`).not.toContain(address);
				expect(value).toContain('data-type="svg"');
				expect(value).toContain('data-type="person"');
				expect(value).toContain('data-type="note"');
			}
			expect(refused.tags).toContain('data-type="reference"');
			expect(refused.v5).toContain('reference 1');
			expect(refused.asked).toContain('zzrtf26/4');
			expect(refused.asked).toContain('zzrtf28/5');

			const allowed = await run(true);
			expect(resolveSvg).toHaveBeenCalled();
			for (const value of [allowed.tags, allowed.v5]) {
				expect(value).toContain('zzrtfglyph.svg');
				for (const address of ['zzrtf20', 'zzrtf22', 'zzrtf26', 'zzrtf28'])
					expect(value, `${address} missing from the allowed control`).toContain(address);
			}
		} finally {
			properties.mockRestore();
			model.mockRestore();
			resolveSvg.mockRestore();
		}
	});

	test('every public text sink (owner 2026-12-13 "Yes, every public sink"): a text_area value with no tag fn publishes no refused address either — the ONE door publicPublicationValue', async () => {
		const legacy = "[{'section_tipo':'zzrtf22','section_id':'3'}]";
		const marks = [
			SVG_TAG,
			`[reference-n-1-r1-data:${legacy}:data]`,
			`[/reference-n-1-r1-data:${legacy}:data]`,
			"[person-a-1-Ana-data:{'section_tipo':'zzrtf26','section_id':'4','component_tipo':'zzrtf27'}:data]",
			"[note-a-2-n-data:{'section_tipo':'zzrtf28','section_id':'5'}:data]",
		];
		const text = `<p>${marks[0]}${marks[1]}cita${marks[2]}${marks[3]}${marks[4]}[TC_00:00:01.000_TC]</p>`;
		const record = ownRecord({ string: { [TXT]: [{ id: 1, lang: 'lg-eng', value: text }] } });
		const provenance = { tipo: TXT };
		const asked: string[] = [];
		const verdict = (allowed: boolean) => async (sectionTipo: string, sectionId: number) => {
			asked.push(`${sectionTipo}/${sectionId}`);
			return allowed;
		};
		const refused = atomText(
			(
				await publicPublicationValue(record, TXT, 'component_text_area', provenance, verdict(false))
			)[0],
		);
		for (const address of ['zzrtf20', 'zzrtf22', 'zzrtf26', 'zzrtf28'])
			expect(refused, `${address} leaked`).not.toContain(address);
		// Every mark kept, its data emptied; every other byte as stored.
		expect(refused).toBe(
			'<p>[svg-n-1--data::data][reference-n-1-r1-data::data]cita[/reference-n-1-r1-data::data]' +
				'[person-a-1-Ana-data::data][note-a-2-n-data::data][TC_00:00:01.000_TC]</p>',
		);
		for (const target of ['zzrtf20/7', 'zzrtf22/3', 'zzrtf26/4', 'zzrtf28/5'])
			expect(asked).toContain(target);
		// Control: allowed → exactly the ungated value; another model is never touched.
		const plain = defaultPublicationValue(record, TXT, 'component_text_area', provenance);
		expect(
			await publicPublicationValue(record, TXT, 'component_text_area', provenance, verdict(true)),
		).toEqual(plain);
		expect(atomText(plain[0])).toContain('zzrtf26');
		// Review round 2 F2: a text_area ALIAS model is a text_area — gated the same
		// (today an alias descriptor stores no column, so it publishes nothing at all).
		for (const alias of ['component_html_text', 'component_input_text_large']) {
			const gated = JSON.stringify(
				await publicPublicationValue(record, TXT, alias, provenance, verdict(false)),
			);
			for (const address of ['zzrtf20', 'zzrtf22', 'zzrtf26', 'zzrtf28'])
				expect(gated, `${alias}: ${address} leaked`).not.toContain(address);
		}
		// Review round 2 F3: an item whose value is NOT a string publishes none of its strings' addresses.
		const legacyObject = ownRecord({
			string: { [TXT]: [{ id: 1, lang: 'lg-eng', value: { text: marks[3], more: [marks[4]] } }] },
		});
		const objectValue = JSON.stringify(
			await publicPublicationValue(
				legacyObject,
				TXT,
				'component_text_area',
				provenance,
				verdict(false),
			),
		);
		expect(objectValue).not.toContain('zzrtf26');
		expect(objectValue).not.toContain('zzrtf28');
		expect(objectValue).toContain('[note-a-2-n-data::data]');
		const input = ownRecord({ string: { [TXT]: [{ id: 1, lang: 'lg-eng', value: marks[3] }] } });
		expect(
			await publicPublicationValue(input, TXT, 'component_input_text', provenance, verdict(false)),
		).toEqual(defaultPublicationValue(input, TXT, 'component_input_text', provenance));
	});

	test('owner 2026-12-13 "match PHP: only \\n ends": a payload holding \\r / U+2028 / U+2029 is a LIVE mark (a PHP reader renders it) — the door and parse_tag_to_html blank it when refused', async () => {
		const breaks = ['\r', '\u2028', '\u2029', '\r\u2028\u2029'];
		const marks = breaks.flatMap((gap, at) => [
			`[person-a-${at + 1}-Ana-data:{'section_tipo':'zzrtf26',${gap}'section_id':'4'}:data]`,
			`[note-a-${at + 1}-n-data:{'section_tipo':'zzrtf28','section_id':'5'${gap}}:data]`,
			`[reference-n-${at + 1}-r1-data:[{'section_tipo':'zzrtf22',${gap}'section_id':'3'}]:data]`,
		]);
		const text = `<p>${marks.join(' ')}</p>`;
		const record = ownRecord({ string: { [TXT]: [{ id: 1, lang: 'lg-eng', value: text }] } });
		const provenance = { tipo: TXT };
		const verdict = (allowed: boolean) => async () => allowed;
		const refused = atomText(
			(
				await publicPublicationValue(record, TXT, 'component_text_area', provenance, verdict(false))
			)[0],
		);
		for (const address of ['zzrtf22', 'zzrtf26', 'zzrtf28'])
			expect(refused, `${address} leaked`).not.toContain(address);
		// every mark kept with its data emptied — the line breaks went with the payload
		expect(refused).toBe(
			`<p>${breaks
				.flatMap((_, at) => [
					`[person-a-${at + 1}-Ana-data::data]`,
					`[note-a-${at + 1}-n-data::data]`,
					`[reference-n-${at + 1}-r1-data::data]`,
				])
				.join(' ')}</p>`,
		);
		// allowed control: a `\r` payload is a locator (JSON whitespace) and publishes
		// as stored; U+2028 / U+2029 BETWEEN tokens are not JSON whitespace — the locator cannot be
		// read, the target cannot be checked, so the door withholds it even then
		const allowed = atomText(
			(
				await publicPublicationValue(record, TXT, 'component_text_area', provenance, verdict(true))
			)[0],
		);
		expect(allowed).toBe(
			`<p>${[
				...marks.slice(0, 3),
				...breaks
					.slice(1)
					.flatMap((_, at) => [
						`[person-a-${at + 2}-Ana-data::data]`,
						`[note-a-${at + 2}-n-data::data]`,
						`[reference-n-${at + 2}-r1-data::data]`,
					]),
			].join(' ')}</p>`,
		);
		// parse_tag_to_html blanks the same marks
		const html = async (allowed: boolean) =>
			atomText(
				(
					await resolveComponentFnAtoms(
						{
							langs: ['lg-eng'],
							pairedGeolocationTipo: async () => null,
							targetSectionTableOf: () => null,
							svgTagPathMemo: createSvgTagPathMemo(),
							targetAllowed: async () => allowed,
						},
						record,
						fnStep('parse_tag_to_html', TXT, 'component_text_area'),
					)
				)[0],
			);
		const refusedHtml = await html(false);
		for (const address of ['zzrtf22', 'zzrtf26', 'zzrtf28'])
			expect(refusedHtml, `parse_tag_to_html: ${address} leaked`).not.toContain(address);
		expect(await html(true)).toContain('zzrtf26'); // control
		// U+2028 / U+2029 INSIDE a JSON string: a readable locator — asked, blanked when
		// refused, published as stored when allowed
		const inString = ownRecord({
			string: {
				[TXT]: [
					{
						id: 1,
						lang: 'lg-eng',
						value:
							"[note-a-8-n-data:{'section_tipo':'zzrtf28','section_id':'5','label':'a\u2028b\u2029c'}:data]",
					},
				],
			},
		});
		const askedInString: string[] = [];
		const inStringRun = async (allowed: boolean) =>
			atomText(
				(
					await publicPublicationValue(
						inString,
						TXT,
						'component_text_area',
						provenance,
						async (sectionTipo: string, sectionId: number) => {
							askedInString.push(`${sectionTipo}/${sectionId}`);
							return allowed;
						},
					)
				)[0],
			);
		expect(await inStringRun(false)).toBe('[note-a-8-n-data::data]');
		expect(await inStringRun(true)).toContain('zzrtf28');
		expect(askedInString).toEqual(['zzrtf28/5', 'zzrtf28/5']);
		// `\n` still ends a payload (PHP PCRE `.`): no mark, no reader renders one
		const split = ownRecord({
			string: {
				[TXT]: [
					{
						id: 1,
						lang: 'lg-eng',
						value: "[note-a-9-n-data:{'section_tipo':'zzrtf28',\n'section_id':'5'}:data]",
					},
				],
			},
		});
		expect(
			await publicPublicationValue(split, TXT, 'component_text_area', provenance, verdict(false)),
		).toEqual(defaultPublicationValue(split, TXT, 'component_text_area', provenance));
	});

	test('review round 2 F4: a mark the entity decode makes LIVE (stored encoded) is gated in parse_tag_to_html too', async () => {
		const encoded =
			"&#91;person-a-1-Ana-data:{'section_tipo':'zzrtf26','section_id':'4'}:data&#93;";
		const record = ownRecord({
			string: { [TXT]: [{ id: 1, lang: 'lg-eng', value: `<p>${encoded}</p>` }] },
		});
		const run = async (allowed: boolean) =>
			atomText(
				(
					await resolveComponentFnAtoms(
						{
							langs: ['lg-eng'],
							pairedGeolocationTipo: async () => null,
							targetSectionTableOf: () => null,
							svgTagPathMemo: createSvgTagPathMemo(),
							targetAllowed: async () => allowed,
						},
						record,
						fnStep('parse_tag_to_html', TXT, 'component_text_area'),
					)
				)[0],
			);
		const refused = await run(false);
		expect(refused).not.toContain('zzrtf26');
		expect(refused).toContain('[person-a-1-Ana-data::data]');
		expect(await run(true)).toContain('zzrtf26'); // control
	});

	test('every public text sink — census: defaultPublicationValue is called in src/ only by the door, and every component fn run on a refused text_area publishes no address', async () => {
		// (1) STATIC: a value sink that bypassed the door would publish the stored text raw.
		const root = new URL('../../src/', import.meta.url).pathname;
		const files: string[] = [];
		const walk = (dir: string): void => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				if (statSync(path).isDirectory()) walk(path);
				else if (path.endsWith('.ts')) files.push(path);
			}
		};
		walk(root);
		const callers: string[] = [];
		for (const file of files) {
			const code = readFileSync(file, 'utf8')
				.split('\n')
				.filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
				.join('\n');
			// ANY reference (a call, an import — aliased or not —, a value alias, a
			// callback, a re-export): only the door may name it (review round 2 F7).
			const references = [...code.matchAll(/\bdefaultPublicationValue\b/g)].length;
			if (references > 0) callers.push(`${file.slice(root.length)}:${references}`);
		}
		// default_value.ts: the declaration, its own refusal message, the door's one call.
		expect(callers).toEqual(['diffusion/resolve/default_value.ts:3']);

		// (2) OUTCOME: every fn of the dispatch over a text_area holding every address mark.
		const fnBody = RESOLVER_SOURCE.slice(
			RESOLVER_SOURCE.indexOf('export async function resolveComponentFnAtoms('),
		);
		const componentFns = [
			...fnBody.slice(0, fnBody.indexOf('\n}\n')).matchAll(/\bcase '([a-z0-9_]+)':/g),
		].map((match) => match[1] as string);
		expect(componentFns.length).toBeGreaterThanOrEqual(8);
		const legacy = "[{'section_tipo':'zzrtf22','section_id':'3'}]";
		const text =
			`${SVG_TAG}[reference-n-1-r1-data:${legacy}:data]c[/reference-n-1-r1-data:${legacy}:data]` +
			"[person-a-1-Ana-data:{'section_tipo':'zzrtf26','section_id':'4'}:data]" +
			"[note-a-2-n-data:{'section_tipo':'zzrtf28','section_id':'5'}:data]";
		const record = ownRecord({ string: { [TXT]: [{ id: 1, lang: 'lg-eng', value: text }] } });
		const properties = spyOn(ontologyResolver, 'getPropertiesByTipo').mockImplementation((async (
			tipo: string,
		) => (tipo === TXT ? { tags_reference: { tipo: REF } } : null)) as never);
		const model = spyOn(ontologyResolver, 'getModelByTipo').mockImplementation(
			(async () => 'component_portal') as never,
		);
		const resolveSvg = spyOn(tagLocator, 'resolveTagLocatorMediaPath').mockImplementation(
			(async () => '/svg/web/zzrtfglyph.svg') as never,
		);
		const emitted: string[] = [];
		const threw: string[] = [];
		try {
			for (const fn of componentFns) {
				const env: ComponentFnEnv = {
					langs: ['lg-eng'],
					pairedGeolocationTipo: async () => null,
					targetSectionTableOf: () => null,
					svgTagPathMemo: createSvgTagPathMemo(),
					targetAllowed: async () => false,
				};
				let published: unknown;
				try {
					published = await resolveComponentFnAtoms(
						env,
						record,
						fnStep(fn, TXT, 'component_text_area'),
					);
				} catch {
					threw.push(fn); // a fn that refuses this input publishes nothing — PINNED below
					continue;
				}
				const json = JSON.stringify(published);
				for (const address of ['zzrtf20', 'zzrtf22', 'zzrtf26', 'zzrtf28'])
					expect(json, `${fn}: ${address} leaked`).not.toContain(address);
				if (json.includes('data-type=')) emitted.push(fn);
			}
		} finally {
			properties.mockRestore();
			model.mockRestore();
			resolveSvg.mockRestore();
		}
		// The fns that refuse this input, PINNED (review round 2 F7): a new fn that throws
		// in this env would otherwise skip the census silently.
		expect(threw).toEqual(FN_CENSUS_THROWERS);
		// Non-degenerate: the tag producers did render the text.
		expect(emitted).toEqual(
			expect.arrayContaining(['parse_tag_to_html', 'get_diffusion_v5_references_html']),
		);
	});

	test('v5 references (review): a withheld target is blanked at EVERY mark — overlapping references put its open mark at an odd index the pairing never visits', () => {
		const legacy = (id: number) => `[{'section_tipo':'zzrtf22','section_id':'${id}'}]`;
		const mark = (close: boolean, id: number) =>
			`[${close ? '/' : ''}reference-n-${id}-r${id}-data:${legacy(id)}:data]`;
		// in-1, in-2, out-1, out-2: tag 2's open mark sits at index 1.
		const raw = `${mark(false, 1)}a${mark(false, 2)}b${mark(true, 1)}c${mark(true, 2)}`;
		const allowed = [
			{ tag_id: '1', tag_type: 'reference', section_tipo: 'zzrtf25', section_id: 1 },
		];
		const out = inlineReferenceLocators(raw, allowed, new Set([2]));
		expect(out).not.toContain("'section_id':'2'");
		expect(out).toContain('[reference-n-2-reference 2-data::data]');
		expect(out).toContain('zzrtf25'); // the allowed tag still carries its target
		expect(out).toContain('a');
		// Control: nothing withheld → tag 2's mark keeps what the text stored (PHP pairing).
		expect(inlineReferenceLocators(raw, allowed)).toContain("'section_id':'2'");
	});

	test('componentFnEnvOf binds targetAllowed to the run frontier (a scoped principal, a refused verdict)', async () => {
		// The run's verdict memo already holds a REFUSAL for zzrtf20/7 and a grant for
		// zzrtf22/3: the env's hook must answer from it (no database is asked).
		const frontierTargetMemo = new Map<string, boolean>([
			[recordKey('zzrtf20', 7), false],
			[recordKey('zzrtf22', 3), true],
		]);
		const env = componentFnEnvOf({
			plan: { langPolicy: { langs: ['lg-eng'] } },
			options: { principal: { isGlobalAdmin: false } },
			frontierTargetMemo,
			// the linked records exist (a missing one is never published, RDA-835)
			recordCache: new Map([
				[recordKey('zzrtf20', 7), {}],
				[recordKey('zzrtf22', 3), {}],
			]),
			// both sections publishable by override: the frontier alone decides here
			// (the publication half — RCY-063 — is diffusion_text_link_published)
			sectionPublishableOverride: new Map([
				['zzrtf20', true],
				['zzrtf22', true],
			]),
		} as never);
		expect(await env.targetAllowed?.('zzrtf20', 7)).toBe(false);
		expect(await env.targetAllowed?.('zzrtf22', 3)).toBe(true);
	});

	test('every value producer is classified; the ungated carve-outs are pinned', () => {
		const fnBody = RESOLVER_SOURCE.slice(
			RESOLVER_SOURCE.indexOf('export async function resolveComponentFnAtoms('),
		);
		const switchBody = fnBody.slice(0, fnBody.indexOf('\n}\n'));
		const componentFns = [...switchBody.matchAll(/\bcase '([a-z0-9_]+)':/g)].map(
			(match) => match[1] as string,
		);
		const hopSet = /const PORTED_HOP_FNS = new Set\(\[([^\]]*)\]\)/.exec(RESOLVER_SOURCE);
		expect(hopSet).not.toBeNull();
		const hopFns = [...(hopSet?.[1] ?? '').matchAll(/'([a-z0-9_]+)'/g)].map(
			(match) => match[1] as string,
		);
		// Non-degenerate: the census found the dispatch it claims to read.
		expect(componentFns.length).toBeGreaterThanOrEqual(8);
		expect(hopFns).toContain('get_diffusion_iconography');
		const producers = new Set([...componentFns, ...hopFns, 'component_info']);
		expect(Object.keys(FN_PRODUCER_FRONTIER).sort()).toEqual([...producers].sort());

		const ungated = Object.entries(FN_PRODUCER_FRONTIER)
			.filter(([, entry]) => entry.reach === 'ungated')
			.map(([fn]) => fn)
			.sort();
		expect(ungated, 'a NEW ungated producer — gate it, or argue the carve-out').toEqual(
			UNGATED_PIN,
		);
		// The publication axis (RDA-117): reading another record implies answering it.
		const unchecked = Object.entries(FN_PRODUCER_FRONTIER)
			.filter(([, entry]) => entry.publication === 'unchecked')
			.map(([fn]) => fn)
			.sort();
		expect(unchecked, 'a NEW producer that ignores the publication flag').toEqual(UNGATED_PIN);
		for (const [fn, entry] of Object.entries(FN_PRODUCER_FRONTIER)) {
			expect(entry.publication === 'own', fn).toBe(entry.reach === 'own');
		}
		for (const [fn, entry] of Object.entries(FN_PRODUCER_FRONTIER)) {
			expect(entry.reason.length, `${fn}: a classification needs its reason`).toBeGreaterThan(10);
		}
		expect(FN_PRODUCER_FRONTIER.get_diffusion_iconography?.reach).toBe('frontier');

		// Every `frontier` producer names its end-to-end gate, and the gate exists.
		for (const [fn, entry] of Object.entries(FN_PRODUCER_FRONTIER)) {
			if (entry.reach !== 'frontier') continue;
			const [file, title] = (entry.gate ?? '').split(' › ');
			expect(
				file && title,
				`${fn}: a frontier producer names its gate ('file › test')`,
			).toBeTruthy();
			const gate = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
			expect(gate.includes(`test('${title}`), `${fn}: gate '${entry.gate}' not found`).toBe(true);
		}
		// Every `own` producer of the component-fn dispatch has an outcome case below.
		const ownDispatched = componentFns.filter((fn) => FN_PRODUCER_FRONTIER[fn]?.reach === 'own');
		expect(ownDispatched.sort()).toEqual(Object.keys(OWN_CASES).sort());
	});

	test("every 'own' component fn is computed from the owner record alone", async () => {
		const reads = spyCrossRecordReads();
		try {
			for (const [fn, build] of Object.entries(OWN_CASES)) {
				const { step, record } = build();
				const touched: string[] = [];
				const atoms = await resolveComponentFnAtoms(ownEnv(touched), record, step);
				expect(atoms.length, `${fn}: the case must emit (non-degenerate)`).toBeGreaterThan(0);
				// The owner ALSO stores a locator to a foreign record WHERE THE FN READS:
				// in its own slot (every column) and, for the geo fns, among the paired
				// geolocation items — after the real item.
				const withForeign = plantForeign(record, step.tipo);
				const again = await resolveComponentFnAtoms(ownEnv(touched), withForeign, step);
				expect(reads.calls(), `${fn}: read another record`).toEqual([]);
				expect(JSON.stringify(again), `${fn}: a foreign locator changed the value`).toBe(
					JSON.stringify(atoms),
				);
				expect(JSON.stringify(again)).not.toContain(FOREIGN.section_tipo);
				// Only the env's PURE seams were consulted.
				for (const key of touched) {
					expect(PURE_SEAMS.has(key), `${fn}: consulted the env seam '${key}'`).toBe(true);
				}
			}
		} finally {
			reads.restore();
		}
	});
});

/** The foreign record the own cases plant (never readable, never read). */
const FOREIGN = { type: 'dd151', section_tipo: 'zzrtf8', section_id: 5 };
const PURE_SEAMS = new Set(['langs', 'pairedGeolocationTipo', 'targetSectionTableOf']);

/** `record` with FOREIGN planted in `tipo`'s slot of every column and in the GEO items. */
function plantForeign(record: MatrixRecord, tipo: string): MatrixRecord {
	const planted = structuredClone(record);
	const columns = planted.columns as Record<string, Record<string, unknown[]> | undefined>;
	for (const column of ['relation', 'string', 'number', 'misc', 'media', 'iri', 'geo']) {
		const slots = columns[column] ?? {};
		slots[tipo] = [...((slots[tipo] as unknown[] | undefined) ?? []), { ...FOREIGN }];
		columns[column] = slots;
	}
	const geo = columns.geo as Record<string, unknown[]>;
	if (geo[GEO] !== undefined) geo[GEO] = [...geo[GEO], { ...FOREIGN }];
	return planted;
}

/**
 * Spies on the engine's cross-record readers (term reads, matrix record
 * reads): any call is recorded and answers nothing — an `own` fn calls none.
 */
function spyCrossRecordReads(): { calls: () => string[]; restore: () => void } {
	const calls: string[] = [];
	const spies = [
		...(
			[
				'getTermByLocator',
				'getTermTextByLocator',
				'getTermDataByLocator',
				'getDdoValueByLocator',
			] as const
		).map((name) =>
			spyOn(termResolver, name).mockImplementation((async (...args: unknown[]) => {
				calls.push(`${name}(${JSON.stringify(args[0])})`);
				return null;
			}) as never),
		),
		...(['readMatrixRecord', 'readMatrixRecordBatch'] as const).map((name) =>
			spyOn(matrix, name).mockImplementation((async (...args: unknown[]) => {
				calls.push(`${name}(${JSON.stringify(args.slice(0, 3))})`);
				return null;
			}) as never),
		),
		spyOn(selection, 'readMatrixRecords').mockImplementation((async (...args: unknown[]) => {
			calls.push(`readMatrixRecords(${JSON.stringify(args.slice(0, 3))})`);
			return [];
		}) as never),
	];
	return {
		calls: () => [...calls],
		restore: () => {
			for (const spy of spies) spy.mockRestore();
		},
	};
}

const OWN = 'zzrtfown';
const GEO = 'zzrtfgeo';
const ownRecord = (columns: Record<string, unknown>): MatrixRecord => ({
	id: 1,
	section_id: 4,
	section_tipo: OWN,
	columns: columns as MatrixRecord['columns'],
	rawText: {},
});
const fnStep = (fn: string, tipo: string, model: string) =>
	({ kind: 'component', tipo, model, sectionTipo: OWN, fn }) as Extract<
		ResolveStep,
		{ kind: 'component' }
	>;
const GEO_ITEMS = [
	{
		lib_data: [
			{
				layer_id: 1,
				layer_data: {
					type: 'FeatureCollection',
					features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [2.17, 41.38] } }],
				},
			},
		],
		lat: 41.38,
		lon: 2.17,
	},
];

/** One outcome case per `own` component fn (the census requires the set). */
const OWN_CASES: Record<
	string,
	() => { step: Extract<ResolveStep, { kind: 'component' }>; record: MatrixRecord }
> = {
	get_diffusion_data_info: () => ({
		step: fnStep('get_diffusion_data_info', 'zzrtf10', 'component_section_id'),
		record: ownRecord({}),
	}),
	map_target_section_tipo: () => ({
		step: fnStep('map_target_section_tipo', 'zzrtf11', 'component_input_text'),
		record: ownRecord({ string: { zzrtf11: [{ id: 1, lang: 'lg-nolan', value: 'zzrtftarget' }] } }),
	}),
	map_section_id_to_subtitles_url: () => ({
		step: fnStep('map_section_id_to_subtitles_url', 'zzrtf12', 'component_av'),
		record: ownRecord({}),
	}),
	get_plain_text: () => ({
		step: fnStep('get_plain_text', 'zzrtf15', 'component_text_area'),
		record: ownRecord({ string: { zzrtf15: [{ id: 1, lang: 'lg-spa', value: '<p>own</p>' }] } }),
	}),
	get_geojson_data: () => ({
		step: fnStep('get_geojson_data', 'zzrtf13', 'component_text_area'),
		record: ownRecord({ geo: { [GEO]: GEO_ITEMS } }),
	}),
	get_geolocation_data: () => ({
		step: fnStep('get_geolocation_data', 'zzrtf14', 'component_text_area'),
		record: ownRecord({ geo: { [GEO]: GEO_ITEMS } }),
	}),
};

/**
 * The env an `own` producer may consult: its PURE seams only. The two seams
 * that reach other records (the svg path memo reads svg records, the sibling
 * memo reads the parent's children) throw when touched.
 */
function ownEnv(touched: string[]): ComponentFnEnv {
	const pure: Partial<ComponentFnEnv> = {
		langs: ['lg-eng'],
		pairedGeolocationTipo: async () => GEO,
		targetSectionTableOf: (sectionTipo) => (sectionTipo === 'zzrtftarget' ? 'zzrtf_table' : null),
	};
	return new Proxy(pure, {
		get(target, key) {
			touched.push(String(key));
			if (key === 'svgTagPathMemo' || key === 'siblingOrderMemo') {
				throw new Error(`an 'own' producer touched the record-reaching seam ${String(key)}`);
			}
			return target[key as keyof ComponentFnEnv];
		},
	}) as ComponentFnEnv;
}
