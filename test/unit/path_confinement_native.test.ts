/**
 * THE PATH-CONFINEMENT JUDGE — behavioural truth table (plan Q5.3; register P2-3).
 *
 * `resolveInside(root, target, { realpath, allowRoot })` against a REAL tree on disk
 * (a scratch directory under the OS temp dir, removed after): traversal, an absolute
 * target, a sibling sharing the root's prefix, a still-encoded `%2e%2e`, a NUL byte,
 * the root itself, symlinks escaping (file, directory, dangling — the write-through
 * case), a symlink staying inside, a symlinked ROOT, and a not-yet-existing file under
 * an existing or a missing directory (the writer's question).
 *
 * Then the P2-3 SITES, by outcome, each on a scratch root through its own exported
 * door (the static client server's `clientAssetTarget`, the lib server's `libFileUnder`,
 * the dev media fallback's `mediaFallbackFile`): a symlink that escapes the tree is
 * refused at the FINAL file the server opens (an `index.html` appended to a directory
 * URL; a lib file; a media file), which the old checks never judged, and the honest
 * file beside it still serves. One `handleRequest` probe proves the client door is wired
 * (an honest tracked file); nothing is written into the repository.
 *
 * Hermetic: no DB, no network; every plant lives under the test's own temp dir.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveInside } from '../../src/core/security/path_confinement.ts';

let scratch = '';
let root = '';
let outside = '';
let linkedRoot = '';

beforeAll(() => {
	scratch = realpathSync(mkdtempSync(join(tmpdir(), 'dedalo_confine_')));
	root = join(scratch, 'root');
	outside = join(scratch, 'outside');
	linkedRoot = join(scratch, 'linked_root');
	mkdirSync(join(root, 'sub'), { recursive: true });
	mkdirSync(outside, { recursive: true });
	writeFileSync(join(root, 'sub', 'a.txt'), 'inside');
	writeFileSync(join(outside, 'secret.txt'), 'outside');
	mkdirSync(join(scratch, 'root_sibling'), { recursive: true });
	writeFileSync(join(scratch, 'root_sibling', 'x.txt'), 'sibling');
	// escaping links: a file, a directory, a dangling one (a writer would write THROUGH it)
	symlinkSync(join(outside, 'secret.txt'), join(root, 'file_escape'));
	symlinkSync(outside, join(root, 'dir_escape'));
	symlinkSync(join(outside, 'not_yet.txt'), join(root, 'dangling_escape'));
	// a link that stays inside
	symlinkSync(join(root, 'sub', 'a.txt'), join(root, 'inside_link'));
	// a legitimately symlinked root
	symlinkSync(root, linkedRoot);
});

afterAll(() => {
	if (scratch !== '') rmSync(scratch, { recursive: true, force: true });
});

describe('resolveInside — lexical', () => {
	test('a plain relative file resolves under the root', () => {
		expect(resolveInside(root, 'sub/a.txt')).toBe(join(root, 'sub', 'a.txt'));
	});
	test('`..` traversal out of the root is refused', () => {
		expect(resolveInside(root, '../outside/secret.txt')).toBeNull();
		expect(resolveInside(root, 'sub/../../outside/secret.txt')).toBeNull();
	});
	test('`..` that stays inside is normalised, not refused', () => {
		expect(resolveInside(root, 'sub/../sub/a.txt')).toBe(join(root, 'sub', 'a.txt'));
	});
	test('an absolute target is judged as itself', () => {
		expect(resolveInside(root, join(outside, 'secret.txt'))).toBeNull();
		expect(resolveInside(root, join(root, 'sub', 'a.txt'))).toBe(join(root, 'sub', 'a.txt'));
	});
	test('a sibling sharing the root as a string prefix is outside (separator-bounded)', () => {
		expect(resolveInside(root, '../root_sibling/x.txt')).toBeNull();
		expect(resolveInside(root, `${root}_sibling/x.txt`)).toBeNull();
	});
	test('an ENCODED `%2e%2e` is a literal name (the judge never decodes)', () => {
		expect(resolveInside(root, '%2e%2e/outside/secret.txt')).toBe(
			join(root, '%2e%2e', 'outside', 'secret.txt'),
		);
		// …and the decoded form is the traversal it spells
		expect(resolveInside(root, decodeURIComponent('%2e%2e/outside/secret.txt'))).toBeNull();
	});
	test('a NUL byte is refused', () => {
		expect(resolveInside(root, 'sub/a.txt\0.png')).toBeNull();
	});
	test('the root itself: refused by default, admitted with allowRoot', () => {
		expect(resolveInside(root, '')).toBeNull();
		expect(resolveInside(root, '.')).toBeNull();
		expect(resolveInside(root, 'sub/..')).toBeNull();
		expect(resolveInside(root, '', { allowRoot: true })).toBe(root);
		expect(resolveInside(root, 'sub/..', { allowRoot: true })).toBe(root);
	});
	test('a relative root is a programming error, refused loudly', () => {
		expect(() => resolveInside('relative/root', 'a.txt')).toThrow(/must be absolute/);
	});
	test('lexical mode cannot see a symlink (why realpath exists)', () => {
		expect(resolveInside(root, 'file_escape')).toBe(join(root, 'file_escape'));
	});
});

describe('resolveInside — realpath', () => {
	const real = { realpath: true } as const;
	test('a plain file answers its canonical path', () => {
		expect(resolveInside(root, 'sub/a.txt', real)).toBe(join(root, 'sub', 'a.txt'));
	});
	test('a symlinked FILE escaping the root is refused', () => {
		expect(resolveInside(root, 'file_escape', real)).toBeNull();
	});
	test('a file under a symlinked DIRECTORY escaping the root is refused', () => {
		expect(resolveInside(root, 'dir_escape/secret.txt', real)).toBeNull();
		expect(resolveInside(root, 'dir_escape/not_yet.txt', real)).toBeNull();
	});
	test('a DANGLING symlink is refused (a write would follow it out)', () => {
		expect(resolveInside(root, 'dangling_escape', real)).toBeNull();
	});
	test('a symlink that stays inside answers its canonical target', () => {
		expect(resolveInside(root, 'inside_link', real)).toBe(join(root, 'sub', 'a.txt'));
	});
	test('a symlinked ROOT keeps working; the answer is canonical', () => {
		expect(resolveInside(linkedRoot, 'sub/a.txt', real)).toBe(join(root, 'sub', 'a.txt'));
		expect(resolveInside(linkedRoot, 'file_escape', real)).toBeNull();
	});
	test("a not-yet-existing file (the writer's question) resolves under its existing ancestor", () => {
		expect(resolveInside(root, 'sub/new.txt', real)).toBe(join(root, 'sub', 'new.txt'));
		expect(resolveInside(root, 'new_dir/deeper/new.txt', real)).toBe(
			join(root, 'new_dir', 'deeper', 'new.txt'),
		);
	});
	test('a file used as a directory is refused', () => {
		expect(resolveInside(root, 'sub/a.txt/inner', real)).toBeNull();
	});
	test('a missing root is refused', () => {
		expect(resolveInside(join(scratch, 'no_such_root'), 'a.txt', real)).toBeNull();
	});
	test('the root itself under realpath follows allowRoot', () => {
		expect(resolveInside(root, '', real)).toBeNull();
		expect(resolveInside(linkedRoot, '', { realpath: true, allowRoot: true })).toBe(root);
	});
	test('traversal is refused before the filesystem is consulted', () => {
		expect(resolveInside(root, '../outside/secret.txt', real)).toBeNull();
	});
});

/** The P2-3 sites, by outcome: the FINAL file each server opens is judged. */
describe('P2-3 — the client static server judges the final file', () => {
	test('an appended index.html that links out of the tree is refused; the honest files serve', async () => {
		const { clientAssetTarget } = await import('../../src/server.ts');
		const client = join(scratch, 'client');
		mkdirSync(join(client, 'plant'), { recursive: true });
		mkdirSync(join(client, 'page'), { recursive: true });
		symlinkSync(join(outside, 'secret.txt'), join(client, 'plant', 'index.html'));
		writeFileSync(join(client, 'plant', 'honest.css'), 'body{}');
		writeFileSync(join(client, 'page', 'index.html'), '<html></html>');
		symlinkSync(outside, join(client, 'dir_link')); // a directory link out of the tree

		// the directory's appended index.html is the escaping link: refused (was served)
		expect(await clientAssetTarget(client, '/dedalo/plant/')).toBeNull();
		expect(await clientAssetTarget(client, '/dedalo/plant/index.html')).toBeNull();
		expect(await clientAssetTarget(client, '/dedalo/plant/honest.css')).toBe(
			join(client, 'plant', 'honest.css'),
		);
		expect(await clientAssetTarget(client, '/dedalo/page/')).toBe(
			join(client, 'page', 'index.html'),
		);
		expect(await clientAssetTarget(client, '/dedalo/page')).toBe('redirect');
		// a directory link out of the tree is a 404 BEFORE the stat — never a redirect that
		// would tell whether a directory exists at its target
		expect(await clientAssetTarget(client, '/dedalo/dir_link')).toBeNull();
		expect(await clientAssetTarget(client, '/dedalo/dir_link/secret.txt')).toBeNull();
		expect(await clientAssetTarget(client, '/dedalo/../outside/secret.txt')).toBeNull();
		// a client root reached THROUGH a link (a published tree, a bind) still serves: the
		// final file is judged relative to the root, never as the canonical answer fed back
		symlinkSync(client, join(scratch, 'client_linked'));
		const linked = join(scratch, 'client_linked');
		expect(await clientAssetTarget(linked, '/dedalo/plant/honest.css')).toBe(
			join(client, 'plant', 'honest.css'),
		);
		expect(await clientAssetTarget(linked, '/dedalo/page/')).toBe(
			join(client, 'page', 'index.html'),
		);
		expect(await clientAssetTarget(linked, '/dedalo/plant/')).toBeNull();
	});

	test('wired: the engine serves an honest client file through handleRequest', async () => {
		const { createRequestContext, handleRequest } = await import('../../src/server.ts');
		const response = await handleRequest(
			new Request('http://localhost/dedalo/favicon.ico'),
			createRequestContext(),
		);
		expect(response.status).toBe(200);
	});
});

describe('P2-3 — the lib server judges the file, not only the root', () => {
	test('a symlinked file inside a lib root that escapes it is refused; the honest file is served', async () => {
		const { libFileUnder } = await import('../../src/core/client_libs/serving.ts');
		const lib = join(scratch, 'lib_pkg');
		mkdirSync(join(lib, 'dist'), { recursive: true });
		writeFileSync(join(lib, 'dist', 'lib.js'), 'export {}');
		// the escape's target has a SERVABLE extension: only the canonical confinement refuses it
		writeFileSync(join(outside, 'secret.js'), 'export const secret = 1');
		symlinkSync(join(outside, 'secret.js'), join(lib, 'dist', 'escape.js'));
		symlinkSync(lib, join(scratch, 'lib_linked')); // a bun-linked package root
		expect(libFileUnder(lib, 'dist/escape.js')).toBeNull();
		expect(libFileUnder(lib, '../outside/secret.txt')).toBeNull();
		expect(libFileUnder(lib, 'dist/lib.js')).toBe(join(lib, 'dist', 'lib.js'));
		expect(libFileUnder(join(scratch, 'lib_linked'), 'dist/lib.js')).toBe(
			join(lib, 'dist', 'lib.js'),
		);
		expect(libFileUnder(join(scratch, 'lib_linked'), 'dist/escape.js')).toBeNull();
		// the extension is judged on the request AND on the file opened
		symlinkSync(join(lib, 'dist', 'lib.js'), join(lib, 'dist', 'alias.bin'));
		expect(libFileUnder(lib, 'dist/alias.bin')).toBeNull();
		writeFileSync(join(lib, 'dist', 'secret.pem'), 'key');
		symlinkSync(join(lib, 'dist', 'secret.pem'), join(lib, 'dist', 'evil.js')); // inside, wrong kind
		expect(libFileUnder(lib, 'dist/evil.js')).toBeNull();
		expect(libFileUnder(lib, 'dist/missing.js')).toBeNull();
	});
});

describe('P2-3 — the dev media fallback confines under the canonical TYPE FOLDER', () => {
	test('a type folder pointed at external storage serves; a link below it that leaves does not', async () => {
		const { mediaFallbackFile } = await import('../../src/server.ts');
		const { mediaTypeOf } = await import('../../src/core/concepts/media.ts');
		const imageFolder = (mediaTypeOf('component_image')?.folder ?? '').replace(/^\//, '');
		expect(imageFolder).not.toBe('');
		const media = join(scratch, 'media');
		const external = join(scratch, 'external_image');
		mkdirSync(join(external, 'original'), { recursive: true });
		mkdirSync(join(media, 'upload'), { recursive: true });
		writeFileSync(join(external, 'original', 'x.jpg'), 'jpg');
		writeFileSync(join(media, 'upload', 'staged.csv'), 'csv');
		symlinkSync(external, join(media, imageFolder)); // the operator's external volume
		// the escape keeps the requested kind (.jpg): only the canonical confinement refuses it
		writeFileSync(join(outside, 'secret.jpg'), 'jpg');
		symlinkSync(join(outside, 'secret.jpg'), join(external, 'original', 'escape.jpg'));
		mkdirSync(join(external, '.publication'), { recursive: true });
		writeFileSync(join(external, '.publication', 'marker'), '');
		// a link whose REQUESTED path avoids .publication but whose canonical file is a marker
		// (marker names are media-auth credentials): refused on the opened file
		symlinkSync(join(external, '.publication', 'marker'), join(external, 'original', 'alias'));

		expect(mediaFallbackFile(media, `${imageFolder}/original/x.jpg`)?.file).toBe(
			join(external, 'original', 'x.jpg'),
		);
		expect(mediaFallbackFile(media, `${imageFolder}/original/escape.jpg`)).toBeNull();
		expect(mediaFallbackFile(media, `${imageFolder}/../outside/secret.txt`)).toBeNull();
		expect(mediaFallbackFile(media, 'upload/staged.csv')).toBeNull(); // not a type folder
		expect(mediaFallbackFile(media, `${imageFolder}/.publication/marker`)).toBeNull();
		expect(mediaFallbackFile(media, `${imageFolder}/original/alias`)).toBeNull();
		expect(mediaFallbackFile(media, imageFolder)).toBeNull(); // the folder itself
		// the canonical file must keep the requested kind: a .png link to an .svg would be
		// served as an SVG document under the requested path's (image envelope) headers
		mkdirSync(join(external, 'svg'), { recursive: true });
		writeFileSync(join(external, 'svg', 'real.svg'), '<svg/>');
		symlinkSync(join(external, 'svg', 'real.svg'), join(external, 'svg', 'x.png'));
		expect(mediaFallbackFile(media, `${imageFolder}/svg/x.png`)).toBeNull();
		expect(mediaFallbackFile(media, `${imageFolder}/svg/real.svg`)?.file).toBe(
			join(external, 'svg', 'real.svg'),
		);
		// a QUALITY folder linked to another volume is not followed on the dev route (pinned)
		mkdirSync(join(scratch, 'archive_volume'), { recursive: true });
		writeFileSync(join(scratch, 'archive_volume', 'y.jpg'), 'jpg');
		symlinkSync(join(scratch, 'archive_volume'), join(external, '1.5MB'));
		expect(mediaFallbackFile(media, `${imageFolder}/1.5MB/y.jpg`)).toBeNull();
	});
});
