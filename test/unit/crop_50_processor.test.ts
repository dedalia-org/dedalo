/**
 * Pure-logic gate for `src/core/media/tools/crop_coin_pair.ts`'s
 * `custom_arguments` extraction — the piece that maps a crop's left/right
 * output to the Obverse/Reverse PORTAL tipos declared on the ontology's
 * `button_import` node — and, in the last block, a real split per source format
 * (RDA-301). No DB, credless.
 *
 * The fixtures are generic `test` TLD tipos, never an install's: the mapping
 * under test is a pure object walk over `custom_arguments`, so naming one
 * install's nodes would tie a gate about SHAPE to records only that machine
 * holds (AGENTS.md, generic_tld ratchet).
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { resolveMagick } from '../../src/core/media/engine/binaries.ts';
import { getDimensions } from '../../src/core/media/engine/imagemagick.ts';
import { runBinary } from '../../src/core/media/engine/spawn.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import {
	__test,
	cropCoinPair,
	destinationPortalTipos,
} from '../../src/core/media/tools/crop_coin_pair.ts';
import { magickTestEnv } from '../helpers/magick_test_env.ts';

describe('destinationPortalTipos', () => {
	test('the real production shape: two destinations, insertion order preserved', () => {
		const fileProcessorProperties = [
			{
				name: 'Split image 50%',
				script_file: '/script_files/numisdata/crop_50.php',
				function_name: 'crop_50',
				custom_arguments: { destination_1: 'test164', destination_2: 'test165' },
			},
		];
		const destinations = destinationPortalTipos(fileProcessorProperties);
		// The floor the empty-case assertions below are read against: a mapper that
		// returned nothing would satisfy every `toEqual([])` in this file.
		expect(destinations.length).toBe(2);
		expect(destinations).toEqual(['test164', 'test165']);
	});

	test('other processors in the same array are ignored', () => {
		const fileProcessorProperties = [
			{ function_name: 'some_other_processor', custom_arguments: { x: 'wrong_tipo' } },
			{ function_name: 'crop_50', custom_arguments: { a: 'tipoA', b: 'tipoB' } },
		];
		expect(destinationPortalTipos(fileProcessorProperties)).toEqual(['tipoA', 'tipoB']);
	});

	test('missing/malformed config fails closed to an empty list, never a guess', () => {
		expect(destinationPortalTipos(undefined)).toEqual([]);
		expect(destinationPortalTipos(null)).toEqual([]);
		expect(destinationPortalTipos([])).toEqual([]);
		expect(destinationPortalTipos([{ function_name: 'crop_50' }])).toEqual([]); // no custom_arguments
		expect(destinationPortalTipos([{ function_name: 'crop_50', custom_arguments: null }])).toEqual(
			[],
		);
		expect(
			destinationPortalTipos([{ function_name: 'not_crop_50', custom_arguments: { a: 'x' } }]),
		).toEqual([]);
	});

	test('non-string values are dropped rather than propagated as a bad tipo', () => {
		const fileProcessorProperties = [
			{ function_name: 'crop_50', custom_arguments: { a: 'tipoA', b: 123, c: null } },
		];
		expect(destinationPortalTipos(fileProcessorProperties)).toEqual(['tipoA']);
	});
});

describe('RDA-301 a source is judged by what the image component accepts, not by a list of its own', () => {
	const accepted = ['jpg', 'jpeg', 'png', 'bmp', 'psd', 'tif', 'heic', 'nef'];

	test.each([
		['jpg', 'jpg'],
		['png', 'png'],
		['tif', 'tif'],
		['bmp', 'tif'],
		['psd', 'tif'],
		['heic', 'tif'],
		['nef', 'tif'],
	])('%s is written back as %s', (source, output) => {
		expect(__test.cropOutputExtension(source, accepted)).toBe(output);
	});

	test('a format the installation does not accept is refused; png stands in where tif is not accepted', () => {
		expect(__test.cropOutputExtension('pdf', accepted)).toBeNull();
		expect(__test.cropOutputExtension('', accepted)).toBeNull();
		expect(__test.cropOutputExtension('webp', accepted)).toBeNull();
		expect(__test.cropOutputExtension('psd', ['jpg', 'png', 'psd'])).toBe('png');
	});

	const KEY_DIR = 'kd_rda301';
	test.each(['bmp', 'psd', 'tif'])(
		'a two-coin %s is split into two faces of one image each',
		async (extension) => {
			const dir = stagingDir(-1, KEY_DIR);
			mkdirSync(dir, { recursive: true });
			const source = join(dir, `coins.${extension}`);
			try {
				const drawing = [
					...['-size', '900x450', 'xc:white', '-fill', '#444444'],
					...['-draw', 'circle 220,225 220,75', '-draw', 'circle 680,225 680,75'],
				];
				// The layered kinds: a second image after the photo, which no face may show.
				const second = extension === 'bmp' ? [] : ['(', '-size', '900x450', 'xc:red', ')'];
				await runBinary([resolveMagick(), ...drawing, ...second, source], {
					nice: false,
					env: magickTestEnv(),
				});
				const outcome = await cropCoinPair({
					file_path: source,
					file_name: `coins.${extension}`,
					user_id: -1,
					key_dir: KEY_DIR,
					file_processor_properties: [
						{ function_name: 'crop_50', custom_arguments: { a: 'test1', b: 'test2' } },
					],
				});
				expect(outcome.message).toContain('into 2 faces');
				if (!outcome.ok) throw new Error('unreachable');
				expect(outcome.outputs?.map((o) => o.fileName)).toEqual([
					'coins_crop-0.tif',
					'coins_crop-1.tif',
				]);
				for (const output of outcome.outputs ?? []) {
					const face = join(dir, output.tmpName);
					expect(existsSync(face)).toBe(true);
					const size = await getDimensions(face);
					expect(size.width).toBeGreaterThan(280);
					expect(size.width).toBeLessThan(330);
				}
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
		60_000,
	);
});
