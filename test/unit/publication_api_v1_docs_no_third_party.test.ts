/**
 * THE v1 DOCS PAGE CALLS NO THIRD PARTY (C9 campaign, measured in a browser on every host: the
 * publication API v1 `docu/ui/` page asked validator.swagger.io for a badge, handing it the
 * site's spec URL — v2 had already switched that off, v1 had not).
 *
 * Measured on the options the page REALLY passes: its inline script is run against a recording
 * stand-in for SwaggerUIBundle, then `window.onload` fires. Whether the vendored bundle READS that
 * option is checked by SPELLING (a minified bundle cannot be run here): its three read sites as
 * this version writes them — the config destructuring, the validator's default address, and the
 * nullable caster that lets null switch it off. An upgrade that rewrites any of them is red and
 * must be looked at again; it is not proof the option is honoured at run time.
 * Plus: the page names no absolute URL in its markup — a census FLOORED by the relative addresses
 * it must have read (the vendored bundle, preset and stylesheet).
 * The v2 twin: publication/server_api/v2/tests/docs-no-third-party.test.ts.
 *
 * RCY-268 — the server the page's "Try it out" calls (and hands the visitor's access code) is
 * the one serving the page, whatever the link said: the page forwarded its query string to
 * json.php wholesale and json.php copied `?host=` into the Swagger 2.0 spec's `host`, so
 * `…/docu/ui/?host=attacker.example` sent every request there. Measured on the OUTCOME: the
 * page's script runs with a hostile query (what json.php is asked for), and json.php itself
 * runs under the PHP CLI (the CI image installs php-cli; without `php` the leg is RED, never
 * skipped) with a hostile `host` and a PATH_INFO-carrying PHP_SELF (what spec it serves).
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const UI = join(import.meta.dir, '../../publication/server_api/v1/docu/ui');
const page = readFileSync(join(UI, 'index.html'), 'utf-8');

/** Every href/src/action value of `html`, quoted ("…", '…') or not. */
const addressesOf = (html: string): string[] =>
	[...html.matchAll(/\b(?:href|src|action)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)].map(
		(match) => (match[1] ?? match[2] ?? match[3] ?? '').trim(),
	);

/** ONE definition of an inline script: any `<script …>` WITHOUT a src= (type=module included) — its body. */
const INLINE_SCRIPT = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;
const inlineScripts = (html: string): string[] =>
	[...html.matchAll(INLINE_SCRIPT)].map((match) => match[1] as string);

/**
 * Every absolute address in `text` — markup, CSS url()/@import, text AND executed script bodies:
 * `scheme://…`, or a protocol-relative `//host.name` after a quote or backtick, `(`, `[`, `=`, `,`, `+`, `^`, `}` (a template's `${…}//host`) or a space (so a
 * JavaScript `// comment` is not one unless its first word is a dotted host name).
 */
const absoluteIn = (text: string): string[] =>
	[
		...text.matchAll(
			/(?:\b[a-z][a-z0-9+.-]*:\/\/|(?<=["'`(=,\s[+^}])\/\/(?=[a-z0-9-]+(?:\.[a-z0-9-]+)+))[^\s"'<>()`]*/gi,
		),
	].map((match) => match[0]);

/** The SwaggerUIBundle options the page's inline script passes, run on `search` (its query string). */
function pageOptions(search: string): Array<Record<string, unknown>> {
	const scripts = inlineScripts(page);
	expect(scripts.length).toBe(1);
	const calls: Array<Record<string, unknown>> = [];
	const bundle = Object.assign(
		(options: Record<string, unknown>) => {
			calls.push(options);
			return {};
		},
		{ presets: { apis: 'apis' }, plugins: { DownloadUrl: 'download' } },
	);
	const win: { onload?: () => void; location: Record<string, string> } = {
		location: {
			origin: 'https://archive.example.org',
			pathname: '/api/v1/docu/ui/',
			search,
			host: 'archive.example.org',
		},
	};
	new Function('window', 'SwaggerUIBundle', 'SwaggerUIStandalonePreset', scripts[0]!)(
		win,
		bundle,
		'standalone',
	);
	win.onload?.();
	return calls;
}

describe('publication API v1 docs: "Try it out" calls the host serving the page (RCY-268)', () => {
	test('the page asks json.php for the example defaults only — never a host, never the query wholesale', () => {
		const [options] = pageOptions(
			'?host=attacker.example&code=abc&db_name=web&lang=lg-eng&extra=1',
		);
		const url = new URL(String(options?.url));
		expect(url.origin + url.pathname).toBe(
			'https://archive.example.org/api/v1/docu/ui/json/json.php',
		);
		expect([...url.searchParams.keys()].sort()).toEqual(['code', 'db_name', 'lang']);
		expect(url.searchParams.get('code')).toBe('abc');
		// the defaults still apply when the link names none
		const [plain] = pageOptions('');
		expect(new URL(String(plain?.url)).search).toBe('?code=XXXX&lang=lg-spa');
	});

	test('json.php serves a spec with NO host (Swagger 2.0: the serving host) and a basePath free of PATH_INFO, whatever the request says', () => {
		const run = spawnSync(
			'php',
			[
				'-r',
				[
					"$_REQUEST = ['host' => 'attacker.example', 'code' => 'abc'];",
					"$_SERVER['SCRIPT_NAME'] = '/museum/v1/docu/ui/json/json.php';",
					"$_SERVER['PHP_SELF'] = '/museum/v1/docu/ui/json/json.php/attacker.example';",
					"$_SERVER['SERVER_PORT'] = 443;",
					"include 'json.php';",
				].join(' '),
			],
			{ cwd: join(UI, 'json'), encoding: 'utf-8' },
		);
		expect({ status: run.status, error: run.error?.message ?? null, stderr: run.stderr }).toEqual({
			status: 0,
			error: null,
			stderr: '',
		});
		const spec = JSON.parse(run.stdout) as Record<string, unknown>;
		expect(Object.hasOwn(spec, 'host')).toBe(false);
		expect(spec.basePath).toBe('/museum/v1/json');
		// not vacuous: the request's other input still reached the spec
		expect((spec.parameters as { code: { default: string } }).code.default).toBe('abc');
	});
});

describe('publication API v1 docs: Swagger UI reaches no server of the vendor', () => {
	test('validatorUrl is null in the options the page really passes; the bundle reads that option', () => {
		const scripts = inlineScripts(page);
		expect(scripts.length).toBe(1);
		const calls: Array<Record<string, unknown>> = [];
		const bundle = Object.assign(
			(options: Record<string, unknown>) => {
				calls.push(options);
				return {};
			},
			{ presets: { apis: 'apis' }, plugins: { DownloadUrl: 'download' } },
		);
		const win: { onload?: () => void; ui?: unknown; location: Record<string, string> } = {
			location: {
				origin: 'https://archive.example.org',
				pathname: '/api/v1/docu/ui/',
				search: '',
				host: 'archive.example.org',
			},
		};
		new Function('window', 'SwaggerUIBundle', 'SwaggerUIStandalonePreset', scripts[0]!)(
			win,
			bundle,
			'standalone',
		);
		win.onload?.();
		expect(calls.length).toBe(1);
		expect(Object.hasOwn(calls[0]!, 'validatorUrl')).toBe(true);
		expect(calls[0]!.validatorUrl).toBeNull();
		// the spec is this site's own (not vacuous: the stand-in really ran the page's onload)
		expect(
			String(calls[0]!.url).startsWith('https://archive.example.org/api/v1/docu/ui/json/json.php'),
		).toBe(true);
	});

	test("the vendored bundle's read sites of validatorUrl, by spelling (see the header: a presence check of three sites, not a run)", () => {
		const bundle = readFileSync(join(UI, 'swagger-ui', 'swagger-ui-bundle.js'), 'utf-8');
		// the config read: `{validatorUrl:x}=getConfigs()`
		expect(bundle).toMatch(/\{validatorUrl:\w+\}=\w+\(\)/);
		// what it reaches when not switched off
		expect(bundle).toContain('validatorUrl:"https://validator.swagger.io/validator"');
		// null is a value the option takes
		expect(bundle).toContain('validatorUrl:{typeCaster:nullable_string}');
	});

	test('no absolute URL anywhere in the page, its inline scripts included — and the walk read the page (its vendored addresses are seen)', () => {
		expect(addressesOf(page)).toEqual(
			expect.arrayContaining([
				'./swagger-ui/swagger-ui-bundle.js',
				'./swagger-ui/swagger-ui-standalone-preset.js',
				'./swagger-ui/swagger-ui.css',
			]),
		);
		expect(inlineScripts(page).join('')).toContain('SwaggerUIBundle('); // the executed script is part of the subject
		expect(absoluteIn(page)).toEqual([]);
	});

	test('the scan sees an absolute address in ANY attribute, CSS or inline script, quoted or not (positive controls)', () => {
		const planted = [
			'<script src=https://x.example/a.js></script>',
			'<link rel=stylesheet href=//x.example/b.css>',
			'<a href="https://y.example">y</a>',
			"<form action='//z.example'><button formaction=https://f.example/go>go</button></form>",
			'<img srcset="a.png 1x, https://s.example/b.png 2x">',
			'<style>@import "https://i.example/c.css"; .x { background: url(//u.example/d.png) }</style>',
			'<div style="background-image: url(\'https://v.example/e.png\')"></div>',
		].join('');
		expect(absoluteIn(planted)).toEqual([
			'https://x.example/a.js',
			'//x.example/b.css',
			'https://y.example',
			'//z.example',
			'https://f.example/go',
			'https://s.example/b.png',
			'https://i.example/c.css',
			'//u.example/d.png',
			'https://v.example/e.png',
		]);
		// executed script bodies are scanned too: a module script's import, a classic script's string
		const scripts =
			'<script type="module">import "https://m.example/x.js";</script><script>const u = "//w.example/y";</script>';
		expect(inlineScripts(scripts)).toHaveLength(2);
		expect(absoluteIn(scripts)).toEqual(['https://m.example/x.js', '//w.example/y']);
		// a template literal, an array element, a concatenation (review 11 #2-#4)
		expect(absoluteIn('<script>fetch(`//t.example/z`)</script>')).toEqual(['//t.example/z']);
		// the rest of the set, each in a STRING (an unquoted `[//…` or `x+//…` would be a JS comment):
		// a template's substitution end, a regular-expression class, a concatenated string
		expect(absoluteIn('<script>fetch(`${location.protocol}//cdn.example/x`)</script>')).toEqual([
			'//cdn.example/x',
		]);
		expect(
			absoluteIn(
				'<script>const r = /[//c.example/k ]/; const u = "a"+"b^//h.example/c ";</script>',
			),
		).toEqual(['//c.example/k', '//h.example/c']);
		expect(absoluteIn('<script>const s = "x+//p.example/q ";</script>')).toEqual(['//p.example/q']);
		// a comment line whose first word is no dotted host is not an address
		expect(absoluteIn('<script>const a = [\n//no\n];</script>')).toEqual([]);
		// a JavaScript comment is not an address
		expect(absoluteIn('<script>// Begin region\n//No space\nx = 1; // done</script>')).toEqual([]);
	});
});
