/**
 * THE v1 ROUTING CENSUS (C6 campaign 2026-11-30, finding F5): the publication host's web include
 * (publication/host_agent/src/provision/render/web_include.ts) carries EVERY per-directory rule the
 * v1 release ships, because the include sets `AllowOverride None` and nginx reads no `.htaccess`
 * at all — so a rule left in a release `.htaccess` is a rule no web server applies. Measured: the
 * documented `<v1>/json/tables_info?code=…` answered 404 on Apache (Ubuntu 24.04, RHEL 10.2) while
 * `json/index.php?dedalo_get=tables_info` answered 200, and `config_api/` (the v1 configuration)
 * was served to anyone.
 *
 * Held here, against the release tree itself (publication/server_api/v1):
 *   - the `.htaccess` files of the tree are EXACTLY the ones the renderer translates (the router
 *     `V1_JSON_ROUTE.dir` and each of `V1_DENIED_DIRS`): a new one is red until it is translated;
 *   - the router's conditions, substitution and flags are the release's, and its respelled pattern
 *     accepts the same names and captures the same `$1` as the release's own, on a corpus;
 *   - the router's directory holds no entry its pattern names, so nginx's unconditioned `rewrite`
 *     and Apache's `!-f`/`!-d` conditions route the same requests;
 *   - each denied directory's `.htaccess` really denies (`Require all denied`), and both rendered
 *     includes deny it.
 * The live proof (both servers, a real FPM) is recorded in the change fragment; this gate is the
 * law that keeps the translation whole.
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { derive } from '../../publication/host_agent/src/provision/layout.ts';
import {
	apacheWebInclude,
	nginxWebInclude,
	V1_DENIED_DIRS,
	V1_JSON_ROUTE,
} from '../../publication/host_agent/src/provision/render/web_include.ts';

const V1_TREE = join(import.meta.dir, '../../publication/server_api/v1');

function htaccessFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) out.push(...htaccessFiles(path));
		else if (name === '.htaccess') out.push(relative(V1_TREE, path));
	}
	return out.sort();
}

/** The directive lines of an `.htaccess`, comments and blank lines dropped, `<IfModule>` unwrapped. */
function directives(text: string): string[] {
	return text
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '' && !line.startsWith('#') && !/^<\/?IfModule\b/.test(line));
}

const BASE = {
	instance: 'census',
	listen: { kind: 'unix' },
	agent_user: 'census_agent',
	engine_group: 'dedalo',
	agent_dir: '/opt/dedalo_publication_host/host_agent',
	site: { domain: 'museum.example.org', fpm: { flavor: 'debian', version: '8.4' } },
	v1: { user: 'census_v1' },
	state_root: '/srv/dedalo_publication_host/census',
	media: { mode: 'shared', root: '/mnt/dedalo_media' },
	php_bin: '/usr/bin/php8.4',
	bun_bin: '/opt/dedalo_publication_host/bun/bin/bun',
	v2: {
		unit: 'dedalo-publication-api-v2-census',
		user: 'census_v2',
		group: 'census_v2',
		port: 3100,
		health_url: 'http://127.0.0.1:3100/health',
	},
} as const;
const APACHE = derive({ ...BASE, web: { server: 'apache', unit: 'apache2' } } as never);
const NGINX = derive({ ...BASE, web: { server: 'nginx', unit: 'nginx' } } as never);
const CURRENT = APACHE.v1?.dirs.current as string;
const V1_PATH = APACHE.site?.v1?.apiPath as string;
const apacheLines = apacheWebInclude(APACHE)
	.split('\n')
	.map((line) => line.trim());
const nginxLines = nginxWebInclude(NGINX)
	.split('\n')
	.map((line) => line.trim());

describe('every .htaccess of the v1 release is translated into the include', () => {
	test('the census: the files are exactly the router and the denied directories', () => {
		const found = htaccessFiles(V1_TREE);
		expect(found.length).toBeGreaterThan(0);
		expect(found).toEqual(
			[`${V1_JSON_ROUTE.dir}/.htaccess`, ...V1_DENIED_DIRS.map((dir) => `${dir}/.htaccess`)].sort(),
		);
	});

	test("the router: the release's conditions, substitution and flags, rendered for Apache", () => {
		const release = directives(readFileSync(join(V1_TREE, V1_JSON_ROUTE.dir, '.htaccess'), 'utf8'));
		expect(release).toEqual([
			'RewriteEngine On',
			'RewriteCond %{REQUEST_FILENAME} !-d',
			'RewriteCond %{REQUEST_FILENAME} !-f',
			`RewriteRule ${V1_JSON_ROUTE.releasePattern} ${V1_JSON_ROUTE.target} [QSA,L]`,
		]);
		const at = apacheLines.indexOf(`<Directory ${CURRENT}/${V1_JSON_ROUTE.dir}>`);
		expect(at).toBeGreaterThan(-1);
		const block = apacheLines.slice(at + 1, apacheLines.indexOf('</Directory>', at));
		const rendered = block.filter((line) => !line.startsWith('RewriteBase'));
		expect(rendered).toEqual([
			...release.slice(0, 3),
			`RewriteRule ${V1_JSON_ROUTE.pattern} ${V1_JSON_ROUTE.target} [QSA,L]`,
		]);
		// Alias-mapped: the relative substitution is resolved against the API's public path.
		expect(block).toContain(`RewriteBase ${V1_PATH}/${V1_JSON_ROUTE.dir}/`);
	});

	test("the respelled pattern names the same calls and captures the same word as the release's", () => {
		const theirs = new RegExp(V1_JSON_ROUTE.releasePattern);
		const ours = new RegExp(V1_JSON_ROUTE.pattern);
		const corpus = [
			'tables_info',
			'tables_info/',
			'records',
			'a',
			'_',
			'9',
			'thesaurus_root_list',
			'',
			'/',
			'index.php',
			'tables-info',
			'tables_info//',
			'a/b',
			'a b',
			'é',
			'tables_info?x',
			'x'.repeat(200),
		];
		for (const name of corpus) {
			const a = theirs.exec(name);
			const b = ours.exec(name);
			expect(`${JSON.stringify(name)} ${b?.[1] ?? null}`).toBe(
				`${JSON.stringify(name)} ${a?.[1] ?? null}`,
			);
		}
		// No nested quantifier: a long non-matching word fails at once (the release's backtracks).
		expect(V1_JSON_ROUTE.pattern).not.toMatch(/\)\+/);
	});

	test("the router's directory holds nothing its pattern names: nginx's unconditioned rewrite routes the same requests", () => {
		const ours = new RegExp(V1_JSON_ROUTE.pattern);
		const names = readdirSync(join(V1_TREE, V1_JSON_ROUTE.dir)).filter(
			(name) => name !== '.htaccess',
		);
		expect(names).toContain('index.php');
		expect(names.filter((name) => ours.test(name))).toEqual([]);
		expect(nginxLines).toContain(
			`rewrite ^${V1_PATH}/${V1_JSON_ROUTE.dir}/${V1_JSON_ROUTE.pattern.slice(1)} ${V1_PATH}/${V1_JSON_ROUTE.dir}/${V1_JSON_ROUTE.target} last;`,
		);
	});

	test('each denied directory: its .htaccess denies, and both includes deny it', () => {
		for (const dir of V1_DENIED_DIRS) {
			const release = directives(readFileSync(join(V1_TREE, dir, '.htaccess'), 'utf8'));
			expect(release[0]).toBe('Require all denied');
			const at = apacheLines.indexOf(`<Directory ${CURRENT}/${dir}>`);
			expect(apacheLines.slice(at + 1, at + 3)).toEqual(['Require all denied', '</Directory>']);
			const loc = nginxLines.indexOf(`location ^~ ${V1_PATH}/${dir}/ {`);
			expect(loc).toBeGreaterThan(-1);
			expect(nginxLines[loc + 1]).toBe('deny all;');
		}
	});
});
