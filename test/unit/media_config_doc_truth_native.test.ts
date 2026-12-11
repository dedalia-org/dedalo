/**
 * Media config keys whose prose promised what the engine does not do (Phase C, C12):
 *
 *  RCY-312  DEDALO_TOOL_EXPORT_FOLDER_PATH was documented — and migrated from v6 as SAME —
 *           as where export bundles go. Nothing writes there: tool_export writes to
 *           DEDALO_EXPORT_ARTIFACTS_DIR. Held: the only code naming the key is the media
 *           tree that reserves the folder; the migration DROPS it naming the real key.
 *  RCY-313  component_3d accepted obj/fbx/dae/gltf/zip by default and byte-copied them
 *           into web/<id>.glb. There is no converter, so the default admits glb only.
 *  RCY-320  `DEDALO_UPLOAD_SERVICE_CHUNK_FILES=false` (the documented off switch) is not
 *           a number and kept 4 MB chunks; the off switch is 0. Held: v6 `false` migrates
 *           to 0, and 0 reads as 0.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Glob } from 'bun';
import { MEDIA_KEYS } from '../../src/config/catalog/media.ts';
import { classifyLegacyKey } from '../../src/config/migration_map.ts';

const REPO = join(import.meta.dir, '..', '..');

describe('RCY-312 — DEDALO_TOOL_EXPORT_FOLDER_PATH has no writer', () => {
	test('no engine or tool code reads it beyond the media tree that reserves the folder', () => {
		const readers: string[] = [];
		for (const root of ['src', 'tools']) {
			for (const file of new Glob('**/*.ts').scanSync({ cwd: join(REPO, root) })) {
				const path = join(REPO, root, file);
				if (!readFileSync(path, 'utf8').includes("'DEDALO_TOOL_EXPORT_FOLDER_PATH'")) continue;
				readers.push(relative(REPO, path));
			}
		}
		// A new reader (e.g. tool_export writing here) means the doc's "nothing writes to
		// it" and the DROPPED migration are wrong: rewrite both with it.
		// Each file that may name the key, and why it is not a writer.
		const KNOWN_NON_WRITERS: Readonly<Record<string, string>> = {
			'src/config/migration_map.ts': 'the v6 migration classes the key DROPPED (reported, never carried)',
			'src/core/install/media_tree.ts': 'the media tree reserves (MKDIRs) the folder; it writes no file into it',
			'src/core/install/runtime_paths.ts': 'the runtime path census lists the folder the media tree creates',
		};
		const unexplained = readers.filter((file) => KNOWN_NON_WRITERS[file] === undefined);
		expect(unexplained).toEqual([]);
		// anti-vacuity: the scan sees the two files that always name it
		expect(readers).toContain('src/config/migration_map.ts');
		expect(readers).toContain('src/core/install/media_tree.ts');
		expect(MEDIA_KEYS.DEDALO_TOOL_EXPORT_FOLDER_PATH.doc).toContain('Nothing writes to it');
		expect(MEDIA_KEYS.DEDALO_TOOL_EXPORT_FOLDER_PATH.doc).toContain('DEDALO_EXPORT_ARTIFACTS_DIR');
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
