/**
 * R2 gate: the from-scratch MARC21 / ISO 2709 parser (tool_import_marc21, no
 * 3rd-party lib). A synthetic record (control field 001 + data field 245 with
 * indicators and subfields) is assembled in the transmission format and parsed
 * back; multi-record splitting is checked. The config-driven Dédalo mapping is
 * ledgered.
 */
// NO INSTALL TLD IS BOUND HERE (checked 2026-08-19). The census entry for this
// file is a FALSE POSITIVE: the only token it matches is the MODULE PATH
// `src/core/tools/marc21.ts` — the MARC21 cataloguing standard, not an ontology
// tipo. `marc` is not an install TLD and should leave INSTALL_TLDS; until it
// does, the entry stays frozen.

import { describe, expect, test } from 'bun:test';
import { isReportIssue } from '../../src/core/errors/report_issue.ts';
import { parseMarc, parseMarcRecord, splitMarcRecords } from '../../src/core/tools/marc21.ts';

/** JSON replacer: the wire minus the converter's `debug` block (DEDALO_DEBUG_API_ERRORS: a developer's opt-in ladder, never production). */
const withoutDebug = (key: string, value: unknown): unknown =>
	key === 'debug' ? undefined : value;

const FT = '\x1e'; // field terminator
const SD = '\x1f'; // subfield delimiter
const RT = '\x1d'; // record terminator

interface FieldSpec {
	tag: string;
	value?: string;
	ind1?: string;
	ind2?: string;
	subfields?: [string, string][];
}

/** Assemble a valid ISO 2709 record from field specs. */
function buildMarc(fields: FieldSpec[]): Uint8Array {
	const bodies = fields.map((f) => {
		if (f.value !== undefined) return `${f.value}${FT}`;
		const subs = (f.subfields ?? []).map(([code, val]) => `${SD}${code}${val}`).join('');
		return `${f.ind1 ?? ' '}${f.ind2 ?? ' '}${subs}${FT}`;
	});
	let directory = '';
	let start = 0;
	for (let i = 0; i < fields.length; i++) {
		const len = new TextEncoder().encode(bodies[i]!).length;
		directory += fields[i]!.tag + String(len).padStart(4, '0') + String(start).padStart(5, '0');
		start += len;
	}
	directory += FT;
	const baseAddress = 24 + directory.length;
	const data = bodies.join('') + RT;
	const recordLength = baseAddress + new TextEncoder().encode(data).length;
	const leader = `${String(recordLength).padStart(5, '0')}nam a22${String(baseAddress).padStart(5, '0')}n a4500`;
	return new TextEncoder().encode(leader + directory + data);
}

describe('MARC21 parser', () => {
	test('parses control field + data field with indicators and subfields', () => {
		const bytes = buildMarc([
			{ tag: '001', value: '12345' },
			{
				tag: '245',
				ind1: '1',
				ind2: '0',
				subfields: [
					['a', 'The Title'],
					['c', 'An Author'],
				],
			},
		]);
		const record = parseMarcRecord(bytes);
		expect(record.leader.length).toBe(24);
		const control = record.fields.find((f) => f.tag === '001');
		expect(control?.value).toBe('12345');
		const title = record.fields.find((f) => f.tag === '245');
		expect(title?.indicator1).toBe('1');
		expect(title?.indicator2).toBe('0');
		expect(title?.subfields).toEqual([
			{ code: 'a', value: 'The Title' },
			{ code: 'c', value: 'An Author' },
		]);
	});

	test('splits and parses a multi-record stream', () => {
		const r1 = buildMarc([{ tag: '001', value: 'A1' }]);
		const r2 = buildMarc([{ tag: '001', value: 'B2' }]);
		const stream = new Uint8Array([...r1, ...r2]);
		expect(splitMarcRecords(stream)).toHaveLength(2);
		const { records, errors } = parseMarc(stream);
		expect(errors).toHaveLength(0);
		expect(records.map((r) => r.fields[0]?.value)).toEqual(['A1', 'B2']);
	});

	test('bytes tools put between records are no part of the next one (S3 G2-R8-tools-core-maint-1)', () => {
		const record = (value: string) => [...buildMarc([{ tag: '001', value }])];
		const text = (value: string) => [...new TextEncoder().encode(value)];
		for (const filler of ['\n', '\r\n', '\0\0']) {
			const stream = new Uint8Array([
				...text(filler),
				...record('A1'),
				...text(filler),
				...record('B2'),
				...text(`${filler}\x1a`),
			]);
			const { records, errors } = parseMarc(stream);
			expect(errors).toEqual([]);
			expect(records.map((r) => r.fields[0]?.value)).toEqual(['A1', 'B2']);
		}
	});

	test('a corrupt directory entry is reported; the rest of the record is kept', () => {
		const bytes = buildMarc([
			{ tag: '001', value: 'A1' },
			{ tag: '245', subfields: [['a', 'Lost']] },
			{ tag: 'CAT', subfields: [['a', 'local']] },
		]);
		bytes[24 + 12 + 3] = 'x'.charCodeAt(0); // the 245's length
		const { records, errors } = parseMarc(bytes);
		expect(records[0]?.fields.map((field) => field.tag)).toEqual(['001', 'CAT']);
		expect(errors).toHaveLength(1);
		expect(errors[0]).toMatchObject({ subject: 'record 0', code: 'request.invalid' });
		expect(errors[0]?.message).toStartWith('1 field(s) of this record could not be read');
	});

	test('malformed record → collected error, not a crash', () => {
		// A fragment shorter than a leader is a truncated record: REPORTED (it was filtered unsaid).
		const { records, errors } = parseMarc(new TextEncoder().encode(`garbage${RT}`));
		expect(records).toHaveLength(0);
		expect(errors.map((issue) => issue.message)).toEqual([
			'MARC record shorter than the 24-byte leader. Nothing was read from this record.',
		]);

		// Pinned contract: a >=24-byte garbage record survives the splitter and is
		// REPORTED as exactly one collected leader error (not a throw) — a REPORT
		// ISSUE (P2-23): the record named, the PUBLIC refusal code and its engine-authored
		// repair sentence, the request id (WC-2026-12-20-import-refusals-public).
		const long = parseMarc(new TextEncoder().encode('x'.repeat(30) + RT));
		expect(long.records).toHaveLength(0);
		expect(long.errors).toHaveLength(1);
		const [issue] = long.errors;
		expect(isReportIssue(issue)).toBe(true);
		expect(issue).toMatchObject({
			code: 'request.invalid',
			subject: 'record 0',
			message:
				'MARC leader has an invalid base address of data. Nothing was read from this record.',
		});
		expect(JSON.stringify(issue, withoutDebug)).not.toContain('stack');
	});
});
