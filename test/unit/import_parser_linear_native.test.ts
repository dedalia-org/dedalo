/**
 * IMPORT PARSERS ARE LINEAR — the G2 class at the request-reachable import
 * parsers (RC deep audit 2026-11-29: RCX-006 / RCX-008 / RCX-083).
 *
 *  - RCX-006 MARC21: the DECODE is bounded by the record. Directory entries
 *    that overlap / repeat one data range are refused once they ask for more
 *    bytes than the record's data area holds; subfields per record are capped;
 *    a negative entry length cannot refund the budget. Out-of-order (but
 *    disjoint) data still parses — the cap, not a sort requirement. The
 *    trailing ` \t,:.` strip is a linear scan, differential against the retired
 *    regex.
 *  - RCX-008 RDF/XML: the attribute reader is a linear scanner — timed on a
 *    long name run without '=', and differential against the retired global
 *    regex (kept verbatim below as the oracle) on seeded hostile inputs.
 *  - RCX-083 RDF graph: K in-scope prefixes × N declaring children costs
 *    O(K + N), not O(K × N); namespace resolution is unchanged.
 *
 * Pure parsers — no database, no media.
 */

import { describe, expect, test } from 'bun:test';
import { isReportIssue } from '../../src/core/errors/report_issue.ts';
import {
	MARC_MAX_SUBFIELDS_PER_RECORD,
	parseMarc,
	parseMarcRecord,
	transformMarcValue,
} from '../../src/core/tools/marc21.ts';
import { parseRdfGraph } from '../../src/core/tools/rdf_graph.ts';
import { parseXml, parseXmlAttributes } from '../../src/core/tools/rdf_xml.ts';
import { assertLinear } from '../helpers/linear_timing.ts';

/** JSON replacer: the wire minus the converter's `debug` block (DEDALO_DEBUG_API_ERRORS: a developer's opt-in ladder, never production). */
const withoutDebug = (key: string, value: unknown): unknown =>
	key === 'debug' ? undefined : value;

const FT = '\x1e';
const SD = '\x1f';
const RT = '\x1d';
const encoder = new TextEncoder();

/** Deterministic PRNG (mulberry32) so a failure replays. */
function prng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function hostile(random: () => number, alphabet: readonly string[], length: number): string {
	let out = '';
	for (let index = 0; index < length; index += 1) {
		out += alphabet[Math.floor(random() * alphabet.length)];
	}
	return out;
}

// --- MARC21 builders ---------------------------------------------------------

const pad = (value: number, width: number) => String(value).padStart(width, '0');

/** A record from raw directory entries [tag, length, start] over a raw (ASCII) data area. */
function rawRecord(
	entries: readonly (readonly [string, string, string])[],
	data: string,
): Uint8Array {
	const directory = `${entries.map(([tag, length, start]) => tag + length + start).join('')}${FT}`;
	const baseAddress = 24 + directory.length;
	const body = `${data}${RT}`;
	// The parser splits on the record terminator and never reads leader 00-04;
	// an oversized record states the 5-digit maximum, as real exporters do.
	const recordLength = Math.min(baseAddress + body.length, 99_999);
	const leader = `${pad(recordLength, 5)}nam a22${pad(baseAddress, 5)}n a4500`;
	return encoder.encode(leader + directory + body);
}

/** A data field body of `length` bytes (FT included): indicators + `\x1fa` + 6 x's, repeated. */
function subfieldField(length: number): string {
	const unit = `${SD}axxxxxx`;
	const inner = `  ${unit.repeat(Math.ceil(length / unit.length))}`.slice(0, length - 1);
	return inner + FT;
}

/** RCX-006's attack: `entries` directory entries all addressing ONE field of `fieldLength` bytes. */
function overlappingRecord(entries: number, fieldLength: number): Uint8Array {
	const entry = ['245', pad(fieldLength, 4), '00000'] as const;
	return rawRecord(
		Array.from({ length: entries }, () => entry),
		subfieldField(fieldLength),
	);
}

/** Every decoded character of a parsed record (control values, indicators, codes, values). */
function decodedLength(record: ReturnType<typeof parseMarcRecord>): number {
	let total = 0;
	for (const field of record.fields) {
		total += field.value?.length ?? 0;
		total += (field.indicator1?.length ?? 0) + (field.indicator2?.length ?? 0);
		for (const sub of field.subfields ?? []) total += sub.code.length + sub.value.length;
	}
	return total;
}

/**
 * A refused MARC record as parseMarc reports it (P2-23): ONE report issue naming
 * the record, under the PUBLIC refusal code; its engine-authored sentence is the
 * issue's message (WC-2026-12-20-import-refusals-public); the throw's stack and cause
 * stay in the server log.
 */
function expectRecordRefusal(issue: unknown, sentence: string): void {
	expect(isReportIssue(issue)).toBe(true);
	expect(issue).toMatchObject({ code: 'request.invalid', subject: 'record 0' });
	// the refusal is PUBLIC (WC-2026-12-20-import-refusals-public): its engine-authored
	// repair sentence is the issue's message; nothing else of the throw rides along
	expect((issue as { message: string }).message).toContain(sentence);
	expect(JSON.stringify(issue, withoutDebug)).not.toContain('stack');
}

describe('RCX-006 MARC21 decode is bounded by the record', () => {
	test('the audit record (8331 entries over one ~10 KB field) is refused, not decoded 8331×', () => {
		// 8331 entries are ~100 KB of directory alone: past ISO 2709's 99 999 bytes,
		// so the record-length law (RCY-051) refuses it before any decode.
		const bytes = overlappingRecord(8331, 9999);
		expect(bytes.length).toBeGreaterThan(99_999);
		const { records, errors } = parseMarc(bytes);
		expect(records).toHaveLength(0);
		expect(errors).toHaveLength(1);
		// P2-23: the refusal is a REPORT ISSUE — the sentence is the parser's throw
		// (and the log's), never the list's.
		expect(() => parseMarcRecord(bytes)).toThrow('longer than the 99999 bytes');
		expectRecordRefusal(errors[0], 'longer than the 99999 bytes');
	});

	test('the same attack WITHIN the record length is refused by the data-area bound', () => {
		const bytes = overlappingRecord(7000, 9999);
		expect(bytes.length).toBeLessThanOrEqual(99_999);
		const { records, errors } = parseMarc(bytes);
		expect(records).toHaveLength(0);
		expect(errors).toHaveLength(1);
		expect(() => parseMarcRecord(bytes)).toThrow('data area');
		expectRecordRefusal(errors[0], 'data area');
	});

	test('overlapping-directory parse is linear in the record size', () => {
		// entries = n, field = n bytes: the unbounded decode is n² bytes. A batch of
		// 32 such records (one upload carries hundreds) keeps the timed run above
		// the timer's noise: ISO 2709 caps one record at ≤ 8331 entries.
		assertLinear(
			'marc overlapping directory',
			(n) => {
				const record = overlappingRecord(n, n);
				const batch = new Uint8Array(record.length * 32);
				for (let copy = 0; copy < 32; copy += 1) batch.set(record, copy * record.length);
				return batch;
			},
			(bytes) => parseMarc(bytes),
			250,
			8000,
		);
	});

	test('decoded output never exceeds the record (seeded random directories)', () => {
		const random = prng(0x6d61);
		for (let round = 0; round < 400; round += 1) {
			const data = subfieldField(20 + Math.floor(random() * 200)).repeat(
				1 + Math.floor(random() * 3),
			);
			const entries = Array.from({ length: 1 + Math.floor(random() * 12) }, () => {
				const start = Math.floor(random() * data.length);
				const length = Math.floor(random() * (data.length - start + 1));
				return ['245', pad(length, 4), pad(start, 5)] as const;
			});
			const bytes = rawRecord(entries, data);
			try {
				expect(decodedLength(parseMarcRecord(bytes))).toBeLessThanOrEqual(bytes.length);
			} catch (error) {
				expect((error as Error).message).toContain('data area');
			}
		}
	});

	test('a negative entry length is skipped — it cannot refund the decode budget', () => {
		const field = subfieldField(1000);
		const refund = ['245', '-999', '00000'] as const;
		const whole = ['245', '1000', '00000'] as const;
		const bytes = rawRecord([whole, refund, refund, refund, refund, whole], field);
		expect(() => parseMarcRecord(bytes)).toThrow('data area');
	});

	test('disjoint fields laid out out of directory order still parse', () => {
		const title = `10${SD}aThe Title${FT}`;
		const control = `12345${FT}`;
		const entries = [
			['001', pad(control.length, 4), pad(title.length, 5)],
			['245', pad(title.length, 4), '00000'],
		] as const;
		const record = parseMarcRecord(rawRecord(entries, title + control));
		expect(record.fields).toEqual([
			{ tag: '001', value: '12345' },
			{
				tag: '245',
				indicator1: '1',
				indicator2: '0',
				subfields: [{ code: 'a', value: 'The Title' }],
			},
		]);
	});

	test(`subfields per record are capped at ${MARC_MAX_SUBFIELDS_PER_RECORD}`, () => {
		const denseField = `  ${`${SD}a`.repeat(4998)}${FT}`; // 9999 bytes, 4998 subfields
		const recordOf = (count: number) =>
			rawRecord(
				Array.from(
					{ length: count },
					(_, index) =>
						['245', pad(denseField.length, 4), pad(index * denseField.length, 5)] as const,
				),
				denseField.repeat(count),
			);
		// 9 disjoint fields = 44,982 subfields: admitted.
		expect(recordOf(9).length).toBeLessThanOrEqual(99_999);
		expect(parseMarcRecord(recordOf(9)).fields).toHaveLength(9);
		// 10 (49,980) and 11 (54,978) are past 99 999 bytes: since RCY-051 the
		// record-length law answers first — a subfield is at least 2 bytes, so a
		// legal record cannot reach the cap's 50 000; the cap stays as the
		// per-record bound should the length law ever move.
		expect(() => parseMarcRecord(recordOf(10))).toThrow('longer than the 99999 bytes');
		expect(() => parseMarcRecord(recordOf(11))).toThrow('longer than the 99999 bytes');
	});
});

describe('RCX-006 MARC21 trailing-punctuation strip', () => {
	const retiredStrip = (text: string) => text.replace(/[ \t,:.]+$/, '');
	const entry = { field: '245', component_tipo: 'test1' };

	test('linear on a long ` ,` run followed by another character', () => {
		assertLinear(
			'marc trailing strip',
			(n) => `${' ,'.repeat(n)}x`,
			(text) => transformMarcValue(text, entry),
			2_000,
			4_000_000,
		);
	});

	test('same answer as the retired regex (seeded differential)', () => {
		const random = prng(0x7374);
		const alphabet = [' ', '\t', ',', ':', '.', 'a', 'é', '\n', ';', '0'];
		for (let round = 0; round < 3000; round += 1) {
			const text = hostile(random, alphabet, Math.floor(random() * 24));
			const transformed = transformMarcValue(text, entry);
			expect(transformed).toEqual({ kind: 'literal', text: retiredStrip(text.trim()) });
		}
	});
});

// --- RDF/XML attributes --------------------------------------------------------

/** The retired attribute loop, verbatim minus the shared (unchanged) entity decode — the oracle. */
function retiredAttributes(attrText: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	const re = /([\w:.-]+)\s*=\s*"([^"]*)"|([\w:.-]+)\s*=\s*'([^']*)'/g;
	let m: RegExpExecArray | null;
	// biome-ignore lint/suspicious/noAssignInExpressions: the retired loop, verbatim.
	while ((m = re.exec(attrText)) !== null) {
		const key = m[1] ?? m[3];
		const value = m[2] ?? m[4] ?? '';
		if (key !== undefined) attrs[key] = value;
	}
	return attrs;
}

/**
 * No '&' in the alphabet: entity decoding is the shared, unchanged decoder, so
 * without one a value's decoded text IS its raw text and the lists compare whole.
 */
const ATTR_ALPHABET = [
	'a',
	'b',
	'Z',
	'0',
	'_',
	':',
	'.',
	'-',
	' ',
	' ',
	'\t',
	'\n',
	' ',
	' ',
	'﻿',
	'=',
	'=',
	'"',
	'"',
	"'",
	"'",
	'/',
	'>',
	'<',
	';',
	'é',
	'#',
];

describe('RCX-008 RDF/XML attribute scanner', () => {
	test('linear on a long name run without "="', () => {
		assertLinear(
			'rdf attribute run',
			(n) => `<rdf:RDF a${'x'.repeat(n)}></rdf:RDF>`,
			(text) => parseXml(text),
			5_000,
			8_000_000,
		);
	});

	test('a long no-"=" attribute run yields no attribute', () => {
		const root = parseXml(`<rdf:RDF a${'x'.repeat(48_000)}></rdf:RDF>`);
		expect((root.children[0] as { attrs: object }).attrs).toEqual({});
	});

	test('same attribute list, same order, as the retired regex (seeded differential)', () => {
		const random = prng(0x7264);
		for (let round = 0; round < 20_000; round += 1) {
			const text = hostile(random, ATTR_ALPHABET, Math.floor(random() * 32));
			expect(Object.entries(parseXmlAttributes(text))).toEqual(
				Object.entries(retiredAttributes(text)),
			);
		}
	});

	test('well-formed attributes: both quote kinds, spaces around "=", duplicates, entities', () => {
		expect(
			Object.entries(
				parseXmlAttributes(
					` rdf:about = "http://x/1"  xml:lang='es'\n a="1" a='2' b="&amp;&#x41;"`,
				),
			),
		).toEqual([
			['rdf:about', 'http://x/1'],
			['xml:lang', 'es'],
			['a', '2'],
			['b', '&A'],
		]);
	});
});

// --- RDF graph namespace scopes -------------------------------------------------

/** K prefixes on rdf:RDF, one Description with N property children each declaring xmlns:q. */
function prefixFlood(prefixes: number, children: number): string {
	const decls = Array.from({ length: prefixes }, (_, i) => ` xmlns:p${i}="http://p/${i}/"`).join(
		'',
	);
	const props = '<q:v xmlns:q="http://q/">1</q:v>'.repeat(children);
	return `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"${decls}><rdf:Description rdf:about="http://s/">${props}</rdf:Description></rdf:RDF>`;
}

describe('RCX-083 RDF graph namespace scopes are persistent', () => {
	test('K in-scope prefixes × N declaring children is linear', () => {
		assertLinear(
			'rdf xmlns scope',
			(n) => prefixFlood(n, n),
			(text) => parseRdfGraph(text),
			250,
			12_000,
		);
	});

	test('resolution unchanged: inner overrides outer, siblings isolated, default namespace', () => {
		const graph = parseRdfGraph(
			`<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:ex="http://a/" xmlns="http://d/">
				<rdf:Description rdf:about="http://s/">
					<ex:p xmlns:ex="http://b/">inner</ex:p>
					<ex:p>outer</ex:p>
					<plain>default</plain>
					<plain xmlns="http://e/">redefault</plain>
					<ex:q xmlns:other="http://o/"><rdf:Description rdf:about="http://t/"><ex:r>deep</ex:r></rdf:Description></ex:q>
				</rdf:Description>
			</rdf:RDF>`,
		);
		expect(graph.triples.map((t) => t.predicate)).toEqual([
			'http://b/p',
			'http://a/p',
			'http://d/plain',
			'http://e/plain',
			'http://a/r',
			'http://a/q',
		]);
		// The document's first declaration of a prefix wins (unchanged).
		expect(graph.namespaces.ex).toBe('http://a/');
		// An Object.prototype name is no prefix unless declared.
		expect(parseRdfGraph('<constructor:x/>').triples).toEqual([
			{
				subject: '_:#1',
				predicate: `${'http://www.w3.org/1999/02/22-rdf-syntax-ns#'}type`,
				object: { kind: 'iri', value: 'constructor:x' },
			},
		]);
	});
});
