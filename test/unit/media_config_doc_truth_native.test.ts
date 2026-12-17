/**
 * Media config keys whose prose promised what the engine does not do (Phase C, C12):
 *
 *  RCY-312  DEDALO_TOOL_EXPORT_FOLDER_PATH was documented — and migrated from v6 as SAME —
 *           as where export bundles go. Nothing writes there: tool_export writes to
 *           DEDALO_EXPORT_ARTIFACTS_DIR. Held: the only code naming the key is the media
 *           tree that reserves the folder; the migration DROPS it naming the real key.
 *  RCY-313  component_3d accepted obj/fbx/dae/gltf/zip by default and byte-copied them
 *           into web/<id>.glb. There is no converter, so the default admits glb only,
 *           and the doc's sentence on an EXTRA type follows the engine's own
 *           derivative-source verdict (isDerivativeSourceExtension), not a hope.
 *  RCY-320  `DEDALO_UPLOAD_SERVICE_CHUNK_FILES=false` (the documented off switch) is not
 *           a number and kept 4 MB chunks; the off switch is 0. Held: v6 `false` migrates
 *           to 0, and 0 reads as 0.
 *  RCZ-214  its sibling DEDALO_UPLOAD_SERVICE_MAX_CONCURRENT documented `false` (no limit)
 *           and read it as the default 50. Held per key, and as a CLASS: no number key of
 *           the catalog labels or documents `false` as a value.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Glob } from 'bun';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { MEDIA_KEYS } from '../../src/config/catalog/media.ts';
import { classifyLegacyKey } from '../../src/config/migration_map.ts';
import { isDerivativeSourceExtension, mediaTypeOf } from '../../src/core/concepts/media.ts';
import { mediaTreeEntries } from '../../src/core/install/media_tree.ts';

const REPO = join(import.meta.dir, '..', '..');

describe('RCY-312 — DEDALO_TOOL_EXPORT_FOLDER_PATH has no writer', () => {
	test("the media tree names NO consumer for the folder (the engine's own record of who writes it)", () => {
		const entry = mediaTreeEntries('/nonexistent-c12-root').find((e) =>
			e.reason.includes('tool_export output bundles'),
		);
		expect(entry).toBeDefined();
		expect(entry?.consumer).toBeNull();
		expect(MEDIA_KEYS.DEDALO_TOOL_EXPORT_FOLDER_PATH.doc).toContain('Nothing writes to it');
		expect(MEDIA_KEYS.DEDALO_TOOL_EXPORT_FOLDER_PATH.doc).toContain('DEDALO_EXPORT_ARTIFACTS_DIR');
	});

	test('no engine or tool code names the key beyond the files that reserve or retire it', () => {
		// Any spelling in CODE (quotes, template, bare identifier) — comments stripped, so
		// prose mentioning the old key does not count and a rename/wrapper cannot hide.
		const KEY = /\bDEDALO_TOOL_EXPORT_FOLDER_PATH\b/;
		const stripComments = (source: string): string =>
			source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
		const readers: string[] = [];
		let scanned = 0;
		for (const root of ['src', 'tools']) {
			for (const file of new Glob('**/*.{ts,js}').scanSync({ cwd: join(REPO, root) })) {
				scanned++;
				const path = join(REPO, root, file);
				if (KEY.test(stripComments(readFileSync(path, 'utf8')))) readers.push(relative(REPO, path));
			}
		}
		// Each file that may name the key, and why it is not a writer. A new reader (e.g.
		// tool_export writing here) means the doc's "nothing writes to it", the media tree's
		// consumer:null and the DROPPED migration are wrong: rewrite all three with it.
		const KNOWN_NON_WRITERS: Readonly<Record<string, string>> = {
			'src/config/catalog/media.ts':
				'the catalog declares the key and documents that nothing writes there',
			'src/config/migration_map.ts':
				'the v6 migration classes the key DROPPED (reported, never carried)',
			'src/core/install/media_tree.ts':
				'the media tree reserves (MKDIRs) the folder; it writes no file into it',
			'src/core/install/runtime_paths.ts':
				'the runtime path census lists the folder the media tree creates',
		};
		// anti-vacuity: the walk read the trees, and sees the files that always name it
		expect(scanned).toBeGreaterThan(500);
		expect(readers.filter((file) => KNOWN_NON_WRITERS[file] === undefined)).toEqual([]);
		expect(readers).toContain('src/config/catalog/media.ts');
		expect(readers).toContain('src/config/migration_map.ts');
		expect(readers).toContain('src/core/install/media_tree.ts');
	});

	test('the v6 value is reported, not carried, and the report names the real key', () => {
		const rule = classifyLegacyKey('DEDALO_TOOL_EXPORT_FOLDER_PATH');
		expect(rule?.cls).toBe('DROPPED');
		expect(rule?.reason).toContain('DEDALO_EXPORT_ARTIFACTS_DIR');
	});
});

describe('RCY-313 — the 3D upload default admits only what can be served', () => {
	test('DEDALO_3D_EXTENSIONS_SUPPORTED defaults to exactly the served extension', () => {
		expect(MEDIA_KEYS.DEDALO_3D_EXTENSIONS_SUPPORTED.default).toEqual([
			MEDIA_KEYS.DEDALO_3D_EXTENSION.default,
		]);
	});

	test('the doc says what the ENGINE does with an extra 3D type (the derivative-source verdict)', () => {
		// The engine's own decision: may a non-glb master feed the served glb? Today
		// component_3d is 'any_upload', so an allow-listed obj is byte-copied into
		// web/<id>.glb; if that rule changes, this leg demands the other sentence.
		const spec = mediaTypeOf('component_3d');
		if (spec === null) throw new Error('component_3d has no media spec');
		const doc = MEDIA_KEYS.DEDALO_3D_EXTENSIONS_SUPPORTED.doc;
		const copiedUnconverted = ['obj', 'fbx', 'dae', 'gltf', 'zip'].map((ext) =>
			isDerivativeSourceExtension(spec, ext),
		);
		expect(new Set(copiedUnconverted).size).toBe(1); // one verdict for every foreign type
		if (copiedUnconverted[0]) {
			expect(doc).toContain('copied UNCONVERTED into the served');
		} else {
			expect(doc).not.toContain('copied UNCONVERTED');
			expect(doc).toContain('stored as an original');
		}
	});
});

describe('RCY-320 — 0 is the chunking off switch', () => {
	test('a v6 `false` migrates to 0; a number passes unchanged', () => {
		const rule = classifyLegacyKey('DEDALO_UPLOAD_SERVICE_CHUNK_FILES');
		expect(rule?.target).toBe('DEDALO_UPLOAD_SERVICE_CHUNK_FILES');
		expect(rule?.transform?.(false)).toBe(0);
		expect(rule?.transform?.('false')).toBe(0);
		expect(rule?.transform?.(5)).toBe(5);
	});

	test('the doc teaches 0, never `=false`', () => {
		const entry = MEDIA_KEYS.DEDALO_UPLOAD_SERVICE_CHUNK_FILES;
		expect(entry.typeLabel).toBe('int');
		expect(entry.doc).not.toMatch(/CHUNK_FILES=false/);
		expect(entry.doc).toContain('`0` switches chunking off');
	});
});

describe('RCZ-214 — 0 is the no-limit switch of the upload connection cap; no number key documents false', () => {
	test('a v6 `false` migrates to 0; a number passes unchanged', () => {
		const rule = classifyLegacyKey('DEDALO_UPLOAD_SERVICE_MAX_CONCURRENT');
		expect(rule?.target).toBe('DEDALO_UPLOAD_SERVICE_MAX_CONCURRENT');
		expect(rule?.transform?.(false)).toBe(0);
		expect(rule?.transform?.('false')).toBe(0);
		expect(rule?.transform?.(8)).toBe(8);
	});

	test('the CLASS: a number-typed key never labels or exemplifies `false`', () => {
		const offenders = Object.entries(CONFIG_CATALOG)
			.filter(([, entry]) => entry.type === 'number')
			.filter(
				([key, entry]) =>
					/\bfalse\b/.test(entry.typeLabel ?? '') ||
					new RegExp(`${key}=false\\b`).test(entry.doc ?? ''),
			)
			.map(([key]) => key);
		expect(offenders).toEqual([]);
	});
});
