/**
 * THE WORK-PROFILE MEDIA GATE, SERVED BY A REAL nginx AND A REAL Apache (RC remediation C5,
 * 2026-12-11). The tripwire proves the generated regexes; only a live server proves the
 * ENGINES — location precedence, rewrite phase order, per-directory context. Each server
 * runs the rules the engine WROTE (writeRuleFiles over a scratch media root), never a
 * hand-typed copy, against a scratch tree and these outcomes:
 *
 *  - RCX-096: nginx's harness declares an operator static-asset regex location
 *    (`location ~* \.(jpg|…)$ { expires 30d; }`) and `root` over the media tree. A
 *    plain-prefix Rule A lost every media request to it: an anonymous request for a MASTER
 *    answered 200. The outer `^~` keeps it a 404.
 *  - RCX-251: the upload staging tree is not media — 404 even to a logged-in session.
 *  - RCX-254: a `deleted/` directory (the soft-delete and the bulk store) is a 404 to
 *    everyone, though its files keep grammar-valid names of a published record.
 *  - RCY-219: a section's initial_media_path segment between the type folder and the
 *    quality: its published file is served anonymously; its master is not.
 *  - RCX-245: Apache serves the rules as an INCLUDED copy under `AllowOverride None`, so
 *    the instance-writable `<media>/.htaccess` is inert (a planted permissive one changes
 *    nothing) and the generated text is valid in `<Directory>` context.
 *  - the generated rule files and the test marker at the media root are never served;
 *    `Range` still answers 206 (nothing in the byte path).
 *
 * nginx and Apache are REQUIRED on Linux (the CI image ships both): missing → RED, named.
 * Elsewhere a missing server is a skip with its reason.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	apacheBinary,
	apacheMainConf,
	freePort,
	nginxMainConf,
	sh,
	waitUp,
} from '../../scripts/lib/web_server_harness.ts';
import { config } from '../../src/config/config.ts';
import * as protection from '../../src/core/media/protection.ts';
import {
	MEDIA_AUTH_COOKIE,
	overrideMediaProtectionPathsForTests,
	ruleFilePaths,
	writeRuleFiles,
} from '../../src/core/media/protection.ts';
import { markMediaRoot } from '../helpers/media_scratch_root.ts';

const LINUX = process.platform === 'linux';
const NGINX =
	Bun.which('nginx') ?? Bun.which('nginx', { PATH: '/usr/sbin:/usr/local/sbin:/opt/homebrew/bin' });
const APXS =
	Bun.which('apxs') ?? Bun.which('apxs', { PATH: '/usr/bin:/usr/sbin:/opt/homebrew/bin' });

const DIR = mkdtempSync(join(tmpdir(), 'zz-media-served-'));
const WWW = join(DIR, 'www');
const URL_PREFIX = `/dedalo/${config.mediaDir}`;
const MEDIA = join(WWW, 'dedalo', config.mediaDir);
const COOKIE = 'c'.repeat(128);

// The gate under test is the ENGINE's: never this machine's MEDIA_HTACCESS_ADDONS (an
// install's own addons may need modules the harness does not load).
const noAddons = spyOn(protection, 'configuredAddonLines').mockReturnValue([]);

afterAll(() => {
	noAddons.mockRestore();
	overrideMediaProtectionPathsForTests(null);
	rmSync(DIR, { recursive: true, force: true });
});

/** The scratch tree. test3_5 is PUBLISHED, test3_6 is not. */
const FILES: Record<string, string> = {
	'image/1.5MB/0/test94_test3_5.jpg': 'PUBLISHED',
	'image/1.5MB/0/test94_test3_6.jpg': 'UNPUBLISHED',
	'image/original/0/test94_test3_5.jpg': 'MASTER',
	'image/sub/1.5MB/0/test94_test3_5.jpg': 'INITIAL-PUBLISHED',
	'image/6MB/1.5MB/0/test94_test3_5.jpg': 'PRIVATE-TIER-PUBLIC-NAMED-BUCKET',
	'image/svg/1.5MB/test94_test3_5.svg': 'ENVELOPE-PUBLIC-NAMED-BUCKET',
	'av/audio_tr/404/test94_test3_5.wav': 'TRANSCRIPTION-PUBLIC-NAMED-BUCKET',
	'image/sub/original/0/test94_test3_5.jpg': 'INITIAL-MASTER',
	'image/1.5MB/0/deleted/test94_test3_5.jpg': 'SOFT-DELETED',
	'image/1.5MB/0/deleted/41/test94_test3_5.jpg': 'BULK-DELETED',
	'upload/1/key0/test94_test3_5.jpg': 'STAGED',
};

function buildTree(): void {
	markMediaRoot(MEDIA);
	for (const [path, body] of Object.entries(FILES)) {
		mkdirSync(dirname(join(MEDIA, path)), { recursive: true });
		writeFileSync(join(MEDIA, path), body);
	}
	mkdirSync(join(MEDIA, '.publication', 'pub'), { recursive: true });
	writeFileSync(join(MEDIA, '.publication', 'pub', 'test3_5'), '');
	mkdirSync(join(MEDIA, '.publication', 'auth'), { recursive: true });
	writeFileSync(join(MEDIA, '.publication', 'auth', COOKIE), '');
	overrideMediaProtectionPathsForTests({
		mediaRoot: MEDIA,
		authStorePath: join(DIR, 'private', 'media_auth.json'),
	});
	expect(writeRuleFiles('publication')).toBe(true);
}

buildTree();

async function get(
	port: number,
	path: string,
	headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
	const response = await fetch(`http://127.0.0.1:${port}${URL_PREFIX}/${path}`, { headers });
	return { status: response.status, body: await response.text() };
}

const LOGGED_IN = { Cookie: `${MEDIA_AUTH_COOKIE}=${COOKIE}` };

/** The matrix, against a server up on `port`. */
async function legs(port: number): Promise<void> {
	// Rule B: the published file is served anonymously, the unpublished one is not
	expect(await get(port, 'image/1.5MB/0/test94_test3_5.jpg')).toEqual({
		status: 200,
		body: 'PUBLISHED',
	});
	expect((await get(port, 'image/1.5MB/0/test94_test3_6.jpg')).status).toBe(404);
	// RCX-096: the master never reaches the operator's static-asset regex location
	expect((await get(port, 'image/original/0/test94_test3_5.jpg')).status).toBe(404);
	// RCY-219: the initial_media_path segment — published served, its master not
	expect(await get(port, 'image/sub/1.5MB/0/test94_test3_5.jpg')).toEqual({
		status: 200,
		body: 'INITIAL-PUBLISHED',
	});
	expect((await get(port, 'image/sub/original/0/test94_test3_5.jpg')).status).toBe(404);
	// C5 review: a private tier holding a bucket named like the public one is NOT public
	expect((await get(port, 'image/6MB/1.5MB/0/test94_test3_5.jpg')).status).toBe(404);
	// RCZ-149: the envelope folder and the transcription tier sit at the quality position
	expect((await get(port, 'image/svg/1.5MB/test94_test3_5.svg')).status).toBe(404);
	expect((await get(port, 'av/audio_tr/404/test94_test3_5.wav')).status).toBe(404);
	for (const headers of [{}, LOGGED_IN]) {
		const who = Object.keys(headers).length === 0 ? 'anonymous' : 'logged-in';
		// RCX-254: soft-deleted files of a published record, to anyone
		for (const path of [
			'image/1.5MB/0/deleted/test94_test3_5.jpg',
			'image/1.5MB/0/DELETED/test94_test3_5.jpg',
			'image/1.5MB/0/deleted/41/test94_test3_5.jpg',
		]) {
			expect((await get(port, path, headers)).status, `${who} ${path}`).toBe(404);
		}
		// RCX-251: the upload staging tree and the media root's own files are not media
		for (const path of [
			'upload/1/key0/test94_test3_5.jpg',
			'.htaccess',
			'dedalo_media_protection.nginx.conf',
			'.dedalo_test_media',
			'.publication/pub/test3_5',
		]) {
			expect((await get(port, path, headers)).status, `${who} ${path}`).toBe(404);
		}
	}
	// Rule A: a live session reads the masters, and Range still answers 206
	expect(await get(port, 'image/original/0/test94_test3_5.jpg', LOGGED_IN)).toEqual({
		status: 200,
		body: 'MASTER',
	});
	const ranged = await get(port, 'image/original/0/test94_test3_5.jpg', {
		...LOGGED_IN,
		Range: 'bytes=0-1',
	});
	expect(ranged).toEqual({ status: 206, body: 'MA' });
	// a cookie value with no marker is anonymous
	expect(
		(
			await get(port, 'image/original/0/test94_test3_5.jpg', {
				Cookie: `${MEDIA_AUTH_COOKIE}=${'d'.repeat(128)}`,
			})
		).status,
	).toBe(404);
}

const nginxMissing = NGINX === null;
describe.skipIf(nginxMissing && !LINUX)('the work media gate under a real nginx', () => {
	test('nginx is present (required on Linux)', () => {
		expect(nginxMissing ? 'nginx missing on PATH' : 'present').toBe('present');
	});

	test('the generated rules, behind a HOSTILE static-asset regex location', async () => {
		const paths = ruleFilePaths();
		if (paths === null) throw new Error('media root not configured');
		const root = join(DIR, 'nginx');
		mkdirSync(join(root, 'nginx_tmp'), { recursive: true });
		const port = freePort();
		const main = join(root, 'nginx.conf');
		writeFileSync(main, nginxMainConf(root, port, paths.nginx, paths.nginxMap));
		// the harness serves `root <root>/www`: the media tree lives under it
		mkdirSync(join(root, 'www', 'dedalo'), { recursive: true });
		sh(['ln', '-s', MEDIA, join(root, 'www', 'dedalo', config.mediaDir)]);
		const checked = sh([NGINX as string, '-t', '-p', root, '-c', main]);
		expect(checked.code, checked.out).toBe(0);
		const server = Bun.spawn([NGINX as string, '-p', root, '-c', main], {
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'pipe',
		});
		try {
			await waitUp(`http://127.0.0.1:${port}/`);
			await legs(port);
		} finally {
			server.kill('SIGQUIT');
			await server.exited;
		}
	}, 30_000);
});

const apacheMissing = APXS === null;
describe.skipIf(apacheMissing && !LINUX)('the work media gate under a real Apache', () => {
	test('apxs (Apache) is present (required on Linux)', () => {
		expect(apacheMissing ? 'apxs missing on PATH' : 'present').toBe('present');
	});

	test('the generated rules as an INCLUDED copy under AllowOverride None (RCX-245)', async () => {
		const paths = ruleFilePaths();
		if (paths === null) throw new Error('media root not configured');
		const root = join(DIR, 'apache');
		mkdirSync(root, { recursive: true });
		// the root-owned copy (here: a copy) is what Apache includes
		const copy = join(root, 'media_protection.conf');
		copyFileSync(paths.htaccess, copy);
		// the instance-writable file is INERT: a permissive one planted there changes nothing
		writeFileSync(paths.htaccess, 'RewriteEngine Off\nRequire all granted\n');
		const site = join(root, 'site.conf');
		writeFileSync(
			site,
			[
				`Alias ${URL_PREFIX} "${MEDIA}"`,
				`<Directory "${MEDIA}">`,
				'\tAllowOverride None',
				'\tOptions -Indexes -ExecCGI',
				'\tRequire all granted',
				`\tInclude "${copy}"`,
				'</Directory>',
				'',
			].join('\n'),
		);
		mkdirSync(join(root, 'www'), { recursive: true });
		const port = freePort();
		const main = join(root, 'httpd.conf');
		writeFileSync(main, apacheMainConf(root, port, site, true));
		const httpd = apacheBinary();
		const checked = sh([httpd, '-t', '-f', main]);
		expect(checked.code, checked.out).toBe(0);
		const server = Bun.spawn([httpd, '-DFOREGROUND', '-f', main], {
			stdout: 'ignore',
			stderr: 'pipe',
		});
		try {
			await waitUp(`http://127.0.0.1:${port}/`);
			await legs(port);
		} finally {
			server.kill('SIGTERM');
			await server.exited;
			// restore the engine's file (the drill's planted one is not the gate)
			copyFileSync(copy, paths.htaccess);
		}
	}, 30_000);
});
