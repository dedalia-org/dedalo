/**
 * import_files_field_letter — ONE filename grammar on both sides of tool_import_files
 * (RC deep audit RCX-170, lane W12).
 *
 * 'Suffix indicates field' routes each queued file to the portal whose ddo_map
 * `map_name` equals the filename's trailing letter. The server parses names with
 * filename_grammar.ts (`-<letter>` at the end, the dash MANDATORY, as documented);
 * the client used `/^(.*?)-(.*?)-?([a-zA-Z]{1,2})\.([a-zA-Z]{3,4})$/` — dash optional —
 * and so routed '15-img_b.jpg', '15-foto1a.jpg', '123-2_b.tif' to the B/A field and
 * '15-interview.jpg' to 'EW'. The client's choice is what the server imports into
 * (files_data[i].component_option), so the looser grammar linked files into the
 * wrong portal.
 *
 * The gate: the client's filename_field_letter (dependency-free module, imported
 * here directly) equals the server's parseFilename(...).letter over a corpus, and the
 * audit's names route as documented. Mutant: the old client regex fails both legs.
 *
 * DB-less → hermetic tier.
 */
import { describe, expect, test } from 'bun:test';
import { filename_field_letter } from '../../tools/tool_import_files/js/filename_field_letter.js';
import { parseFilename } from '../../tools/tool_import_files/server/filename_grammar.ts';

const AUDIT_CASES: ReadonlyArray<readonly [string, string]> = [
	['15-img_b.jpg', ''],
	['15-foto1a.jpg', ''],
	['15-scan 2b.jpg', ''],
	['123-2_b.tif', ''],
	['15-interview.jpg', ''],
	['15-img-B.jpg', 'B'],
	['15-b.jpg', 'b'],
	['123 85-456 fd-a.jpg', 'a'],
	['15-img-AB.jpeg', 'AB'],
	['15-img-ABC.jpg', ''],
	['img-B.jpg', 'B'],
	['noext', ''],
	['15.jpg', ''],
];

const CORPUS: string[] = (() => {
	const stems = [
		'15',
		'15-img',
		'15-img_',
		'15-foto1',
		'123-2_',
		'img',
		'',
		'15 -',
		'0-x-',
		'15--',
		'a-b-c-',
	];
	const tails = [
		'',
		'a',
		'B',
		'ab',
		'abc',
		'-a',
		'-AB',
		'-abc',
		'_b',
		'1a',
		' 2b',
		'-1',
		'--a',
		'-a-',
	];
	const exts = ['.jpg', '.JPEG', '.tif', '.mp4x', '.j', ''];
	const out: string[] = [];
	for (const s of stems) for (const t of tails) for (const e of exts) out.push(`${s}${t}${e}`);
	return out;
})();

describe('tool_import_files filename field letter (RCX-170)', () => {
	test('the audit names route as documented', () => {
		for (const [name, letter] of AUDIT_CASES) {
			expect({ name, letter: filename_field_letter(name) }).toEqual({ name, letter });
		}
	});

	test('the client letter equals the server parse on every corpus name', () => {
		const diverging = CORPUS.filter(
			(name) => filename_field_letter(name) !== (parseFilename(name).letter ?? ''),
		);
		expect(diverging).toEqual([]);
		expect(CORPUS.length).toBeGreaterThan(900);
	});

	test('control: the retired client regex diverges from the server (the gate can see it)', () => {
		const old = (name: string) =>
			/^(.*?)-(.*?)-?([a-zA-Z]{1,2})\.([a-zA-Z]{3,4})$/m.exec(name)?.[3] ?? '';
		expect(
			CORPUS.filter((name) => old(name) !== (parseFilename(name).letter ?? '')).length,
		).toBeGreaterThan(0);
	});
});
