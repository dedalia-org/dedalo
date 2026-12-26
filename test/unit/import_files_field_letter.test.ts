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
import { config } from '../../src/config/config.ts';
import { filename_field_letter } from '../../tools/tool_import_files/js/filename_field_letter.js';
import { start_added_row } from '../../tools/tool_import_files/js/queue_row_choice.js';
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
	const exts = ['.jpg', '.JPEG', '.mp4', '.7z', '.42', '.pages', '.j', '.toolongext', ''];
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

	test('every supported upload format carries its id, base name and letter (RDA-943)', () => {
		const formats = Object.values(config.media).flatMap(
			(kind) => (kind as { allowedExtensions?: readonly string[] } | null)?.allowedExtensions ?? [],
		);
		expect(formats).toEqual(
			expect.arrayContaining(['jpg', 'mp4', 'mp3', 'pdf', 'pages', 'svg', 'glb']),
		);
		for (const extension of formats) {
			const name = `73-interview-A.${extension}`;
			expect(parseFilename(name)).toEqual({
				full_name: name,
				section_id: '73',
				base_name: 'interview',
				letter: 'A',
				extension,
			});
			expect(filename_field_letter(name), name).toBe('A');
		}
	});

	test('control: the retired client regex diverges from the server (the gate can see it)', () => {
		const old = (name: string) =>
			/^(.*?)-(.*?)-?([a-zA-Z]{1,2})\.([a-zA-Z]{3,4})$/m.exec(name)?.[3] ?? '';
		expect(
			CORPUS.filter((name) => old(name) !== (parseFilename(name).letter ?? '')).length,
		).toBeGreaterThan(0);
	});
});

/** One queue row: only what the module reads — its two selects, by class. */
function queuedRow(name: string, field: string, processor = 'null') {
	const selects: Record<string, { value: string }> = {
		'.option_component_select': { value: field },
		'.file_processor_select': { value: processor },
	};
	return {
		name,
		previewElement: { querySelector: (selector: string) => selects[selector] ?? null },
		field: () => selects['.option_component_select']?.value,
		processor: () => selects['.file_processor_select']?.value,
	};
}

describe('RDA-063: a queued file starts from the choices the operator already made', () => {
	const self = {
		tool_config: {
			ddo_map: [
				{ role: 'component_option', tipo: 'portal_a', map_name: 'A', default: true },
				{ role: 'component_option', tipo: 'portal_b', map_name: 'B' },
			],
		},
	};
	const options = (field: string, processor: string, suffix: boolean) => ({
		select_options: { value: field },
		select_processor: { value: processor },
		control_field_check_box: { checked: suffix },
	});

	test('choose, then drop: the row takes the global Target field and Processor', () => {
		const row = queuedRow('15-img.jpg', 'portal_a');
		start_added_row(self, options('portal_b', 'crop_50', false), row);
		expect(row.field()).toBe('portal_b');
		expect(row.processor()).toBe('crop_50');
	});

	test('the suffix wins over the global field; a name without one keeps the global field', () => {
		const suffixed = queuedRow('15-img-A.jpg', 'portal_a');
		const plain = queuedRow('15-img.jpg', 'portal_a');
		const chosen = options('portal_b', 'null', true);
		start_added_row(self, chosen, suffixed);
		start_added_row(self, chosen, plain);
		expect(suffixed.field()).toBe('portal_a');
		expect(plain.field()).toBe('portal_b');
	});
});
