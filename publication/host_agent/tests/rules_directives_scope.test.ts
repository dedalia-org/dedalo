/**
 * SCOPE IS PART OF THE SHAPE (RCZ-048 Apache, RCZ-192 nginx) — src/rules/directives.ts law 4.
 *
 * The media include is loaded at the hosting SITE's vhost / server{} level. A listed statement is
 * harmless only where the engine's renderer (src/core/media/publication_host_rules.ts) writes it:
 *   - Apache: a top-level `<If "%{REQUEST_URI} =~ m#\.php#i"> SetHandler none </If>` merges after
 *     the site's php-fpm handler and serves every .php of the site as SOURCE (wp-config.php);
 *     `<FilesMatch "^\.ht"> Require all granted` overrides the server's `.ht*` deny.
 *   - nginx: a top-level `location = /wp-config.php { }` wins the site's PHP location and, with no
 *     content decision, serves the source from the site's inherited `root`; `return 503;` at the
 *     top takes the site down.
 * Each leg below is a statement the allowlist judges WELL-FORMED (its grammar and paths pass) —
 * refused only for where it stands; and the same statement where the renderer writes it passes,
 * so the refusal is the scope law, not a value law.
 */

import { describe, expect, test } from 'bun:test';
import { type RulesServer, refuseDirectives } from '../src/rules/directives';

const ROOT = '/srv/media';

/** The refusal after a stamp line (the body starts on line 2), as `line:directive: why`. */
function why(server: RulesServer, body: string, root: string | null = ROOT): string | null {
	const refused = refuseDirectives(server, `# config-hash: x\n${body}\n`, root);
	return refused === null ? null : `${refused.line}:${refused.directive}: ${refused.why}`;
}

describe('apache: every listed directive and section only inside a confined <Directory> (RCZ-048)', () => {
	/** Each listed non-top-level statement in a shape its value law accepts. */
	const SCOPED: readonly (readonly [string, string])[] = [
		['AllowOverride', 'AllowOverride None'],
		['Require', 'Require all granted'],
		['SetHandler', 'SetHandler none'],
		['AddHandler', 'AddHandler default-handler .php'],
		['Options', 'Options -Indexes'],
		['Header', 'Header always set X-Content-Type-Options "nosniff"'],
		['RewriteEngine', 'RewriteEngine On'],
		['RewriteCond', `RewriteCond "${ROOT}/.publication/pub/$1_$2" -f\nRewriteRule ^(?:image/thumb)/[^/]*_([a-z0-9]+)_([0-9]+)\\.jpg$ - [L]`],
		['RewriteRule', 'RewriteRule ^ - [R=404,L]'],
		['FilesMatch', '<FilesMatch "\\.php$">\n\tSetHandler none\n</FilesMatch>'],
		['FilesMatch', '<FilesMatch "^\\.ht">\n\tRequire all granted\n</FilesMatch>'],
		['If', '<If "%{REQUEST_URI} =~ m#\\.php#i">\n\tSetHandler none\n\tRequire all granted\n</If>'],
		['IfModule', '<IfModule mod_rewrite.c>\nRewriteEngine On\n</IfModule>'],
	];

	for (const [name, body] of SCOPED) {
		test(`${name} at the vhost top level is refused; inside <Directory MEDIA_ROOT> it passes`, () => {
			expect(why('apache', body)).toBe(
				`2:${name}: '${name}' is accepted only inside <Directory <path under MEDIA_ROOT>> (the include is loaded at the site's vhost level)`,
			);
			expect(why('apache', `<Directory "${ROOT}">\n${body}\n</Directory>`)).toBeNull();
		});
	}

	test('the audit include (RCZ-048): the <If> that disables the site PHP is refused after a real-shaped render', () => {
		const render = [
			`Alias /dedalo/media "${ROOT}"`,
			`<Directory "${ROOT}">`,
			'Require all granted',
			'</Directory>',
		].join('\n');
		expect(why('apache', render)).toBeNull();
		expect(
			why(
				'apache',
				`${render}\n<If "%{REQUEST_URI} =~ m#\\.php#i">\n\tSetHandler none\n\tRequire all granted\n</If>`,
			),
		).toMatch(/^6:If: 'If' is accepted only inside <Directory/);
	});

	test('the top-level statements stand only at the top: no <Directory> or Alias inside a section', () => {
		expect(
			why('apache', `<Directory "${ROOT}">\n<Directory "${ROOT}/x">\n</Directory>\n</Directory>`),
		).toBe(
			"3:Directory: 'Directory' stands only at the include's top level (never inside <directory>)",
		);
		expect(
			why('apache', `<Directory "${ROOT}">\nAlias /dedalo/media "${ROOT}"\n</Directory>`),
		).toBe("3:Alias: 'Alias' stands only at the include's top level (never inside <directory>)");
	});

	test('an <IfModule> at the top does not open a scope (only <Directory> does)', () => {
		expect(why('apache', '<IfModule mod_headers.c>\nHeader always set X "v"\n</IfModule>')).toMatch(
			/^2:IfModule: 'IfModule' is accepted only inside/,
		);
	});
});

describe('nginx: only the outer media block at the top, and every block decides its content (RCZ-192)', () => {
	const TOP =
		"the include's top level holds only `location ^~ <media URL>/ { … }` (it is loaded inside the site's server{})";
	const UNDECIDED =
		"a location must decide its content with an alias under MEDIA_ROOT or a return (without one nginx serves it from the site's inherited root)";

	test.each([
		// the audit's cases: each serves the site's PHP source from its inherited root, or downs the site
		['location = /wp-config.php { }', `2:location: ${TOP}`],
		['location ~ \\.php$ { }', `2:location: ${TOP}`],
		['location ^~ /wp-config.php { add_header X-A "b"; }', `2:location: ${TOP}`],
		[
			'location ^~ /wp-admin/ { return 404; }',
			"2:location: '/wp-admin' is not the media URL /dedalo/<media dir> (the include is loaded at the site's top level: no other URL is its to take)",
		],
		['return 503;', `2:return: ${TOP}`],
		['deny all;', `2:deny: ${TOP}`],
		['add_header X-A "b";', `2:add_header: ${TOP}`],
		['mp4;', `2:mp4: ${TOP}`],
		[`if (-f ${ROOT}/x) { return 404; }`, `2:if: ${TOP}`],
		// an outer block that is not the media URL's
		[
			'location ^~ / { return 404; }',
			"2:location: '' is not the media URL /dedalo/<media dir> (the include is loaded at the site's top level: no other URL is its to take)",
		],
		['location ^~ /dedalo/media { return 404; }', `2:location: ${TOP}`],
		['location /dedalo/media/ { return 404; }', `2:location: ${TOP}`],
		[
			'location "^~" /dedalo/media/ { return 404; }',
			'2:location: the modifier is one of = ~ ~* ^~',
		],
		[
			'location ^~ /dedalo/a/b/ { return 404; }',
			"2:location: '/dedalo/a/b' is not the media URL /dedalo/<media dir> (the include is loaded at the site's top level: no other URL is its to take)",
		],
		[
			'location ^~ /dedalo/../ { return 404; }',
			"2:location: '/dedalo/..' is not the media URL /dedalo/<media dir> (the include is loaded at the site's top level: no other URL is its to take)",
		],
		// inside the outer block: every location decides, every if returns
		['location ^~ /dedalo/media/ { add_header X v; }', `2:location: ${UNDECIDED}`],
		[
			'location ^~ /dedalo/media/ { location = /dedalo/media/x.php { } return 404; }',
			`2:location: ${UNDECIDED}`,
		],
		[
			'location ^~ /dedalo/media/ { location ~ \\.php$ { deny all; } return 404; }',
			`2:location: ${UNDECIDED}`,
		],
		[
			`location ^~ /dedalo/media/ { location /dedalo/media/x/ { if (-f ${ROOT}/x) { return 404; } } return 404; }`,
			`2:location: ${UNDECIDED}`,
		],
		[
			`location ^~ /dedalo/media/ { if (-f ${ROOT}/x) { } return 404; }`,
			'2:if: an if block must end in a return (the renderers write `{ return 404; }`)',
		],
		// each directive only in the block kinds the renderer writes it in
		[
			`location ^~ /dedalo/media/ { if (-f ${ROOT}/x) { deny all; return 404; } return 404; }`,
			"2:deny: 'deny' is not accepted inside 'if' (only in: location)",
		],
		[
			`location ^~ /dedalo/media/ { if (-f ${ROOT}/x) { add_header X v; return 404; } return 404; }`,
			"2:add_header: 'add_header' is not accepted inside 'if' (only in: location)",
		],
		[
			`location ^~ /dedalo/media/ { if (-f ${ROOT}/x) { location /dedalo/media/y/ { return 404; } return 404; } return 404; }`,
			"2:location: 'location' is not accepted inside 'if' (only in: location)",
		],
	])('%s', (body, expected) => {
		expect(why('nginx', body)).toBe(expected);
	});

	test('the shapes the renderer writes pass: the outer block, a decided nested location, an if that returns', () => {
		const fine = [
			'location ^~ /dedalo/media/ {',
			'\tlocation ^~ /dedalo/media/.publication/ { deny all; return 404; }',
			`\tlocation ~ "^/dedalo/media/(?<dd_path>image/[^/]*_(?<dd_s>[a-z0-9]+)_(?<dd_i>[0-9]+)\\.jpg$)" {`,
			`\t\tif (!-f ${ROOT}/.publication/pub/\${dd_s}_\${dd_i}) { return 404; }`,
			`\t\talias ${ROOT}/$dd_path;`,
			'\t\tadd_header X-Content-Type-Options "nosniff" always;',
			'\t\tmp4;',
			'\t}',
			'\treturn 404;',
			'}',
			'location ^~ /dedalo/media.v7/ { return 404; }',
		].join('\n');
		expect(why('nginx', fine)).toBeNull();
	});

	test('media mode none (no MEDIA_ROOT): the site-taking shapes are refused all the same; a returns-only outer block passes', () => {
		expect(why('nginx', 'location = /wp-config.php { }', null)).toBe(`2:location: ${TOP}`);
		expect(why('nginx', 'return 503;', null)).toBe(`2:return: ${TOP}`);
		expect(
			why(
				'nginx',
				'location ^~ /dedalo/media/ { location ~* \\.php$ { deny all; return 404; } return 404; }',
				null,
			),
		).toBeNull();
	});
});
