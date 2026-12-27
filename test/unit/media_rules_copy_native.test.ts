/**
 * THE MEDIA RULES REACH ROOT'S WEB SERVER ONLY AS ROOT'S OWN RENDER
 * (deploy/dedalo-media-rules.sh, EXECUTED — RCY-189/194/205/186, RCX-084/246/248,
 * owner ruling RCX-245 2026-12-10).
 *
 * The engine generates its media gate into MEDIA_PATH (service-user-writable);
 * root's web server parses whatever its site includes as ROOT. The copy root
 * installs is therefore root's render of THIS release's generator templates
 * (generated into the script by scripts/media_rules_templates.ts), and the
 * instance's file must be byte-equal to it, holes aside. This gate:
 *
 *   (1) the template region in the script IS the generator's current render
 *       (a protection.ts change without a re-render is red here, never an
 *       install that refuses every instance's rules);
 *   (2) every artifact the generator writes — nginx server + map, Apache
 *       .htaccess, every mode, qualities, addons, another media dir — is
 *       accepted and copied byte-equal;
 *   (3) at install (before the first boot) an absent file renders the OFF
 *       artifact (the site always includes the copy — RCY-058), never a missing
 *       include; (3b) under --require-source (every refresh of a live instance)
 *       absence is REFUSED and the previous gate stays (absent ⇒ OFF failed open);
 *   (4) every attack is refused with NOTHING installed and none of the file's
 *       bytes echoed: directives the generator never writes, a file-existence
 *       oracle on a request variable (RCY-189), a `location /` (RCY-205), a
 *       prefix outside the root-fact media dir (RCY-194), a tampered map
 *       (RCX-248), addons outside the closed grammar (RCX-245), a symlink, a
 *       FIFO or an oversized source (RCY-186);
 *   (5) `--test`: a failing web-server test puts the previous copies back;
 *   (8) `--container`: the full stack's nginx start and its watcher (RDA-1514).
 *
 * The real-Apache drill (the Include under AllowOverride None, a planted
 * `.htaccess` ignored) is test/unit/web_site_gate_drill.test.ts (c).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	closeSync,
	existsSync,
	constants as fsConstants,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	generatedRegion,
	MEDIA_RULES_SCRIPT,
	TRIAL_NGINX_CONFS,
	trialRegion,
	withRegion,
	withTrialRegions,
} from '../../scripts/media_rules_templates.ts';
import { sameMapRules } from '../../src/core/install/host/web/nginx.ts';
import {
	addonTokens,
	buildHtaccess,
	buildNginxConf,
	buildNginxMap,
	validateHtaccessAddons,
} from '../../src/core/media/protection.ts';
import { type ApacheRead, apacheReads } from '../helpers/apache_readers.ts';
import { fakeNginxMaster } from '../helpers/fake_nginx_master.ts';

const SERVER = 'dedalo_media_protection.nginx.conf';
const MAP = 'dedalo_media_protection_map.nginx.conf';
const HTACCESS = '.htaccess';
const base = mkdtempSync(join(tmpdir(), 'dedalo_media_rules_'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

type Mode = 'off' | 'private' | 'publication';
const QUALITIES = ['1.5MB', 'thumb', 'original'];
const ADDONS = [
	'# a comment the operator wrote',
	'RewriteCond %{HTTP_REFERER} ^https://museum\\.example\\.org/ [NC]',
	'RewriteRule ^image/thumb/ - [L]',
	'AddHandler default-handler .txt .md',
	// the CORS shape (engine grammar): balanced IfModule, a DEDALO_* env, a CORS header on it
	'<IfModule mod_headers.c>',
	'\tSetEnvIf Origin "^https://museum\\.example\\.org$" DEDALO_CORS_ORIGIN=$0',
	'\tHeader always set Access-Control-Allow-Origin "%{DEDALO_CORS_ORIGIN}e" env=DEDALO_CORS_ORIGIN',
	'\tHeader merge Vary Origin',
	'</IfModule>',
];

/** The configured root the generator names in its marker probes. */
const generatorRoot = /if \(!?-f (\S+)\/\.publication\//.exec(buildNginxConf('private'))?.[1] ?? '';
const atSource = (text: string, source: string) => text.split(generatorRoot).join(source);

const nginxServer = (mode: Mode) => buildNginxConf(mode, mode === 'publication' ? QUALITIES : []);
const htaccess = (mode: Mode, addons: string[] = []) =>
	buildHtaccess(mode, mode === 'publication' ? QUALITIES : [], addons);

interface Run {
	code: number | null;
	err: string;
	out: string;
	dest: string;
	source: string;
}

/**
 * One run of the script. `files` maps a file name in the source dir to its text
 * (written with the source dir as the media root) or to a builder; `args` adds flags.
 */
/** How a run is spawned: a wrapper argv before the script, extra PATH dirs first. */
interface Spawn {
	wrap?: string[];
	pathFirst?: string;
	/** A safety net only (a hung script is killed); no assertion reads elapsed time. */
	timeoutMs?: number;
}

function run(
	files: Record<string, string | ((source: string) => void)>,
	args: string[] = [],
	prepare?: (dest: string) => void,
	spawn: Spawn = {},
): Run {
	const dir = mkdtempSync(join(base, 'case_'));
	const source = join(dir, 'source');
	const dest = join(dir, 'dest');
	mkdirSync(source);
	for (const [name, content] of Object.entries(files)) {
		if (typeof content === 'function') content(source);
		else writeFileSync(join(source, name), atSource(content, source));
	}
	prepare?.(dest);
	const proc = Bun.spawnSync(
		[...(spawn.wrap ?? ['sh']), MEDIA_RULES_SCRIPT, '--source', source, '--dest', dest, ...args],
		{
			env: { PATH: `${spawn.pathFirst ? `${spawn.pathFirst}:` : ''}/usr/bin:/bin`, TMPDIR: dir },
			stdout: 'pipe',
			stderr: 'pipe',
			...(spawn.timeoutMs === undefined ? {} : { timeout: spawn.timeoutMs }),
		},
	);
	return {
		code: proc.exitCode,
		err: proc.stderr.toString(),
		out: proc.stdout.toString(),
		dest,
		source,
	};
}

const mustString = (value: string | undefined): string => {
	if (value === undefined) throw new Error('the renamed render is missing a file');
	return value;
};
const copied = (r: Run, name = 'media_protection.conf') => readFileSync(join(r.dest, name), 'utf8');

/** A refusal: exit 1, REFUSED, nothing installed, and the planted marker never echoed. */
function expectRefused(r: Run, marker?: string): void {
	expect(r.code, r.err).toBe(1);
	expect(r.err).toContain('REFUSED');
	expect(existsSync(join(r.dest, 'media_protection.conf'))).toBe(false);
	expect(existsSync(join(r.dest, 'media_protection_map.conf'))).toBe(false);
	if (marker !== undefined) expect(r.err + r.out).not.toContain(marker);
}

// ── (1) the templates are the generator's current render ────────────────────

test('(1) the template region in deploy/dedalo-media-rules.sh is the generator render (bun run scripts/media_rules_templates.ts)', () => {
	const script = readFileSync(MEDIA_RULES_SCRIPT, 'utf8');
	expect(withRegion(script, generatedRegion())).toBe(script);
});

test('(1) positive control: a generator change makes the region stale', () => {
	const script = readFileSync(MEDIA_RULES_SCRIPT, 'utf8');
	const drifted = script.replace('# 3. Default deny:', '# 3. Default deny (edited):');
	expect(drifted).not.toBe(script);
	expect(withRegion(drifted, generatedRegion())).not.toBe(drifted);
});

// RCZ-154: the trial stacks' media hardening is the full stack's OFF artifact (same templates
// root renders from, the trial's layout in the holes) — held equal, so it cannot drift.
test('(1b) RCZ-154: both trial nginx confs carry the OFF hardening render, map and rules', () => {
	expect(TRIAL_NGINX_CONFS).toHaveLength(2);
	for (const path of TRIAL_NGINX_CONFS) {
		const conf = readFileSync(path, 'utf8');
		expect(withTrialRegions(conf), path).toBe(conf);
		const rules = trialRegion('rules', conf);
		expect(conf).toContain(trialRegion('map', conf));
		expect(conf).toContain(rules);
		// the hardening is really in it: the MEDIA-03 headers, the media prefix, no hole left
		expect(rules).toContain('add_header Content-Security-Policy $dedalo_svg_csp always;');
		expect(rules).toContain('location ^~ /dedalo/media/ {');
		expect(rules).not.toMatch(/@[A-Z]+@/);
		// RCY-188: the server's security set repeated in the media location, once each
		expect(rules).toContain('add_header X-Frame-Options');
		expect(rules).toContain('add_header Referrer-Policy');
		expect(rules.split('add_header X-Content-Type-Options').length - 1).toBe(1);
	}
	expect(trialRegion('map', '')).toContain('map $uri $dedalo_svg_disposition {');
});

test('the generated root is known (the marker probes name it)', () => {
	expect(generatorRoot.startsWith('/')).toBe(true);
});

// ── (2) every generator artifact accepted byte-equal ────────────────────────

describe('(2) nginx: every artifact the generator writes is copied byte-equal', () => {
	for (const mode of ['off', 'private', 'publication'] as const) {
		test(`mode ${mode}`, () => {
			const r = run({ [SERVER]: nginxServer(mode), [MAP]: buildNginxMap() });
			expect(r.code, r.err).toBe(0);
			expect(copied(r)).toBe(atSource(nginxServer(mode), r.source));
			expect(copied(r, 'media_protection_map.conf')).toBe(buildNginxMap());
		});
	}
	test('publication with one quality, a dotted one, a sub-folder quality among several', () => {
		for (const q of [['thumb'], ['1.5MB'], ['thumb/web', '1.5MB', 'x_y-z']]) {
			const text = buildNginxConf('publication', q);
			const r = run({ [SERVER]: text, [MAP]: buildNginxMap() });
			expect(r.code, r.err).toBe(0);
			expect(copied(r)).toBe(atSource(text, r.source));
		}
	});
	// TEMPLATE_VERSION 7: rule B's refused-name list grows per folder, so it is judged by
	// GRAMMAR — literal case-classed names only; regex smuggled into it is refused.
	test('v7 refused-name list: literal names accepted, any regex in it refused', () => {
		const text = buildNginxConf('publication', ['thumb/web', '1.5MB']);
		expect(text).toContain('|[wW][eE][bB])/)');
		for (const smuggled of ['|.*)/)', '|[^/]+)/)', '|(?:x))/)', '|)/)']) {
			const r = run({
				[SERVER]: text.replace('|[wW][eE][bB])/)', smuggled),
				[MAP]: buildNginxMap(),
			});
			expect(r.code, smuggled).toBe(1);
			expect(r.err, smuggled).toContain('not literal folder names');
		}
	});
	test('another media dir (a root fact: --media-dir), its prefix under it', () => {
		const server = nginxServer('private').split('/dedalo/media/').join('/dedalo/m2/');
		const map = buildNginxMap().split('/dedalo/media/image/').join('/dedalo/m2/image/');
		const r = run({ [SERVER]: server, [MAP]: map }, ['--media-dir', 'm2']);
		expect(r.code, r.err).toBe(0);
		expect(copied(r)).toBe(atSource(server, r.source));
		expect(copied(r, 'media_protection_map.conf')).toBe(map);
	});
});

describe('(2) Apache (--apache): every .htaccess the generator writes is copied byte-equal', () => {
	for (const mode of ['off', 'private', 'publication'] as const) {
		for (const addons of mode === 'off' ? [[]] : [[], ADDONS]) {
			test(`mode ${mode}${addons.length > 0 ? ' + addons' : ''}`, () => {
				const text = htaccess(mode, addons);
				const r = run({ [HTACCESS]: text }, ['--apache']);
				expect(r.code, r.err).toBe(0);
				expect(copied(r)).toBe(atSource(text, r.source));
				expect(existsSync(join(r.dest, 'media_protection_map.conf'))).toBe(false);
			});
		}
	}
	// Review C7a R3 #8: the Apache twin of the nginx non-default-holes legs — @MEDIADIR@
	// (the type-folder <If>) and @PREFIX@ (the SVG envelope) filled with other values.
	for (const mode of ['private', 'publication'] as const) {
		test(`${mode}: another media dir (--media-dir m2) and envelope prefix (img_2): accepted byte-equal — the real folder rename is (2c)`, () => {
			const text = htaccess(mode)
				.split('/dedalo/media/')
				.join('/dedalo/m2/')
				.split('/dedalo/m2/image/')
				.join('/dedalo/m2/img_2/');
			// non-vacuous: both holes really moved
			expect(text).not.toContain('/dedalo/media/');
			expect(text).toContain('/dedalo/m2/img_2/');
			const r = run({ [HTACCESS]: text }, ['--apache', '--media-dir', 'm2']);
			expect(r.code, r.err).toBe(0);
			expect(copied(r)).toBe(atSource(text, r.source));
		});
	}
	test('control: the m2 text against the default --media-dir is refused', () => {
		const text = htaccess('private').split('/dedalo/media/').join('/dedalo/m2/');
		expectRefused(run({ [HTACCESS]: text }, ['--apache']));
	});
});

/**
 * RCZ-043: the type-folder alternation and Rule B's master list are CONFIG-DERIVED
 * (DEDALO_*_FOLDER, DEDALO_*_QUALITY_ORIGINAL, DEDALO_IMAGE_QUALITY_RETOUCHED), so root
 * reads them as holes judged by grammar. This leg runs the REAL generator under a renamed
 * config (a subprocess: the config is frozen per process) — never a text substitution.
 */
describe('(2c) a renamed type folder and master quality: the real generator, copied byte-equal (RCZ-043)', () => {
	const RENAMED = {
		// a dot: the generator escapes it, and every hole must read it back (RDA-1104)
		DEDALO_IMAGE_FOLDER: '/img_2.v3',
		DEDALO_AV_FOLDER: '/vid',
		DEDALO_IMAGE_QUALITY_ORIGINAL: 'master',
		DEDALO_IMAGE_QUALITY_RETOUCHED: 'retouched',
	};
	const QUALS = ['img_2.v3/1.5MB', 'vid/404', 'thumb'];
	// Rendered once, on first use by a test (never at collection: a failure is then
	// reported against a named test, and a filtered run that skips these never spawns).
	let renderCache: Record<string, string> | null = null;
	const render = (): Record<string, string> => {
		const code = `const p = await import(${JSON.stringify(join(import.meta.dir, '../../src/core/media/protection.ts'))});
const q = ${JSON.stringify(QUALS)};
console.log(JSON.stringify({
	root: /-f (\\S+)\\/\\.publication\\//.exec(p.buildNginxConf('private'))?.[1] ?? '',
	apache_private: p.buildHtaccess('private', []),
	apache_publication: p.buildHtaccess('publication', q),
	nginx_private: p.buildNginxConf('private'),
	nginx_publication: p.buildNginxConf('publication', q),
	map: p.buildNginxMap(),
}));`;
		const proc = Bun.spawnSync([process.execPath, '-e', code], {
			env: { ...process.env, ...RENAMED },
			stdout: 'pipe',
			stderr: 'pipe',
		});
		expect(proc.exitCode, proc.stderr.toString()).toBe(0);
		return JSON.parse(proc.stdout.toString()) as Record<string, string>;
	};
	const rendered = new Proxy({} as Record<string, string>, {
		get: (_target, key: string) => {
			renderCache ??= render();
			return renderCache[key];
		},
	});
	const at = (text: string, source: string) => text.split(rendered.root ?? '').join(source);
	test('non-vacuous: the generator really wrote the renamed names', () => {
		expect(rendered.apache_publication).toContain('(?:3d|vid|img_2\\.v3|pdf|svg)');
		expect(rendered.apache_publication).toContain('[mM][aA][sS][tT][eE][rR]');
		expect(rendered.apache_publication).toContain('[rR][eE][tT][oO][uU][cC][hH][eE][dD]');
	});
	for (const mode of ['private', 'publication'] as const) {
		test(`Apache ${mode}: accepted byte-equal`, () => {
			const text = mustString(rendered[`apache_${mode}`]);
			const r = run(
				{ [HTACCESS]: (source) => writeFileSync(join(source, HTACCESS), at(text, source)) },
				['--apache'],
			);
			expect(r.code, r.err).toBe(0);
			expect(copied(r)).toBe(at(text, r.source));
		});
		test(`nginx ${mode}: accepted byte-equal`, () => {
			const text = mustString(rendered[`nginx_${mode}`]);
			const map = mustString(rendered.map);
			const r = run({
				[SERVER]: (source) => writeFileSync(join(source, SERVER), at(text, source)),
				[MAP]: map,
			});
			expect(r.code, r.err).toBe(0);
			expect(copied(r)).toBe(at(text, r.source));
		});
	}
	test('the SVG envelope prefix: a regex or a hidden folder in it is refused (nginx map, Apache)', () => {
		const name = '/dedalo/media/img_2\\.v3/';
		for (const [to, why] of [
			['/dedalo/media/img_2.v3/', 'not a literal path'],
			['/dedalo/media/.*/', 'not a literal path'],
			['/dedalo/media/\\.git/', 'names a hidden folder'],
			['/dedalo/media/x/\\.\\./', 'names a hidden folder'],
		] as const) {
			const map = mustString(rendered.map);
			expect(map).toContain(name);
			const nginx = run({
				[SERVER]: (source) =>
					writeFileSync(
						join(source, SERVER),
						at(mustString(rendered.nginx_publication), source).split(name).join(to),
					),
				[MAP]: map.split(name).join(to),
			});
			const apache = run({ [HTACCESS]: mustString(rendered.apache_private).split(name).join(to) }, [
				'--apache',
			]);
			for (const r of [nginx, apache]) {
				expect(r.code, to).toBe(1);
				expect(r.err, to).toContain(why);
			}
		}
	});
	test('the holes are judged by grammar: a regex, a hidden folder, a list without deleted — each refused by ITS judge', () => {
		const text = mustString(rendered.apache_publication);
		// The @MASTERS@ hole is the refused-name list BELOW the quality: the one followed
		// by the file-name tail. The same names also sit inside every @QUALITIES@
		// alternative, so a substitution that is not anchored on this tail would be
		// refused by the qualities judge first and prove nothing about masters_of
		// (review of 5057e4fa30). Each leg pins the judge that must refuse it.
		const MASTERS_TAIL = '|[dD][eE][lL][eE][tT][eE][dD])/)[^/.][^/]*/)*[^/]*_';
		for (const [from, to, why] of [
			[
				'(?:3d|vid|img_2\\.v3|pdf|svg)/',
				'(?:3d|vid|.*|pdf|svg)/',
				'the served type folders are not literal folder names',
			],
			[
				'(?:3d|vid|img_2\\.v3|pdf|svg)/',
				'(?:3d|vid|\\.git|pdf|svg)/',
				'a served type folder is a hidden name',
			],
			[MASTERS_TAIL, ')/)[^/.][^/]*/)*[^/]*_', 'rule B no longer refuses deleted/'],
			[
				MASTERS_TAIL,
				'|[dD][eE][lL][eE][tT][eE][dD]|.+)/)[^/.][^/]*/)*[^/]*_',
				"rule B's refused names are not literal folder names",
			],
			[
				MASTERS_TAIL,
				'|[dD][eE][lL][eE][tT][eE][dD])/)/)[^/.][^/]*/)*[^/]*_',
				"rule B's refused names are not literal folder names",
			],
		] as const) {
			expect(text.includes(from), from).toBe(true);
			if (from === MASTERS_TAIL) expect(text.split(from).length - 1, 'one masters hole').toBe(1);
			const r = run({ [HTACCESS]: text.split(from).join(to) }, ['--apache']);
			expect(r.code, `${from} -> ${to}`).toBe(1);
			expect(r.err, `${from} -> ${to}`).toContain(why);
		}
	});
	test('an EMPTIED masters list is refused, not read as "no rule B" (Apache and nginx)', () => {
		// `(?!(?:)/)` refuses nothing below the quality: master tiers and deleted/ would
		// be served to anyone. The hole finder used to see no line at all there.
		const MASTERS_HOLE = /\)\/\(\?:\(\?!\(\?:([^()]*)\)\/\)\[\^\/\.\]\[\^\/\]\*\/\)\*\[\^\/\]\*_/;
		const empty = (text: string): string => {
			const found = MASTERS_HOLE.exec(text);
			if (found === null) throw new Error('no masters hole in the rendered rules');
			return text.replace(found[0], found[0].replace(mustString(found[1]), ''));
		};
		const apache = run({ [HTACCESS]: empty(mustString(rendered.apache_publication)) }, [
			'--apache',
		]);
		expect(apache.code, apache.err).toBe(1);
		expect(apache.err).toContain('rule B no longer refuses deleted/');
		const nginx = run({
			[SERVER]: (source) =>
				writeFileSync(
					join(source, SERVER),
					at(empty(mustString(rendered.nginx_publication)), source),
				),
			[MAP]: mustString(rendered.map),
		});
		expect(nginx.code, nginx.err).toBe(1);
		expect(nginx.err).toContain('rule B no longer refuses deleted/');
	});
});

// ── (3) an absent file renders OFF ──────────────────────────────────────────

test('(3) nginx, both files absent: the OFF server rules + the default map', () => {
	const r = run({});
	expect(r.code, r.err).toBe(0);
	const off = copied(r);
	expect(off).toContain(
		'# config-hash: 0000000000000000000000000000000000000000000000000000000000000000',
	);
	expect(off).not.toContain('.publication/auth/');
	expect(off).toContain('/dedalo/media/ {');
	expect(copied(r, 'media_protection_map.conf')).toContain('/dedalo/media/image/');
});

test('(3) Apache, .htaccess absent: the OFF hardening render', () => {
	const r = run({}, ['--apache']);
	expect(r.code, r.err).toBe(0);
	const off = copied(r);
	expect(off).not.toContain('RewriteRule ^ - [R=404,L]');
	expect(off.replace(/# config-hash: \S+/, '')).toBe(
		atSource(htaccess('off'), r.source).replace(/# config-hash: \S+/, ''),
	);
});

// Round 2 #1: a REFRESH of a live instance never renders OFF for an absent file — the
// gate it would replace stays (a booted engine writes its file in every mode).
describe('(3b) --require-source (every refresh): an absent file is refused, the previous gate stays', () => {
	for (const [label, files, extra] of [
		['nginx, server file absent', { [MAP]: buildNginxMap() }, []],
		['nginx, map absent', { [SERVER]: nginxServer('private') }, []],
		['Apache, .htaccess absent', {}, ['--apache']],
	] as [string, Record<string, string>, string[]][]) {
		test(label, () => {
			const reload = join(mkdtempSync(join(base, 'bin_')), 'web');
			writeFileSync(reload, '#!/bin/sh\necho reloaded >&2\nexit 0\n');
			chmodSync(reload, 0o755);
			const r = run(
				files,
				[...extra, '--require-source', '--reload', reload, 'zz-none'],
				(dest) => {
					mkdirSync(dest);
					writeFileSync(join(dest, 'media_protection.conf'), 'the private gate\n');
				},
			);
			expect(r.code).toBe(1);
			expect(r.err).toContain('is absent — a booted engine writes it in every mode');
			expect(copied(r)).toBe('the private gate\n');
			expect(r.err).not.toContain('reloaded');
		});
	}
	test('control: without --require-source (the install, before the first boot) absent renders OFF', () => {
		expect(run({}).code).toBe(0);
	});
});

// ── (4) attacks: refused, nothing installed, nothing echoed ─────────────────

describe('(4) nginx server scope: anything that is not the release text is refused', () => {
	const ATTACKS: [string, string][] = [
		['an include', 'include /etc/nginx/secrets.conf;'],
		['a log written as root', 'access_log /etc/ld.so.preload;'],
		['a log format', "log_format x '$request';"],
		['a second statement after a whitelisted one', 'add_header X "a" always; include /x;'],
		['a server block', 'server { listen 80; server_name other.example.org; }'],
		['an alias', 'location /x { alias /etc/; }'],
		['a location / (breaks nginx -t host-wide — RCY-205)', 'location / { return 200; }'],
		[
			'a marker probe outside this instance',
			'if (-f /srv/dedalo/other/.publication/auth/$x) { set $dd_pass 1; }',
		],
		[
			'a file-existence oracle on a request header (RCY-189)',
			'if (-f /etc/$http_x_probe) { return 204; }',
		],
		['an unterminated quote', 'add_header X "open'],
		[
			"a single quote that spans lines (RCX-084's payload)",
			'location ~ \'a {\nadd_header X "\' { access_log /ANY/PATH; } location /zz { #" always;\n}',
		],
	];
	for (const [name, line] of ATTACKS) {
		test(name, () => {
			const r = run({ [SERVER]: `${nginxServer('private')}${line}\n`, [MAP]: buildNginxMap() });
			expectRefused(r);
		});
	}
	test('the rule-B quality alternation carrying a regex (a capture, a wildcard)', () => {
		for (const q of ['.*', '(?<x>a)', 'a|.+', 'th.mb']) {
			const text = buildNginxConf('publication', ['thumb']).replace('(?:thumb', `(?:${q}`);
			expect(text).not.toBe(buildNginxConf('publication', ['thumb']));
			expectRefused(run({ [SERVER]: text, [MAP]: buildNginxMap() }));
		}
	});
	test('a quality hole holding a newline (the line no longer is the template line)', () => {
		const text = buildNginxConf('publication', ['thumb', 'web']).replace('(?:thumb', '(?:th\numb');
		expect(text).not.toBe(buildNginxConf('publication', ['thumb', 'web']));
		expectRefused(run({ [SERVER]: text, [MAP]: buildNginxMap() }));
	});
	test('--source / : refused before anything is read or installed', () => {
		const dir = mkdtempSync(join(base, 'root_'));
		const dest = join(dir, 'dest');
		const proc = Bun.spawnSync(['sh', MEDIA_RULES_SCRIPT, '--source', '/', '--dest', dest], {
			env: { PATH: '/usr/bin:/bin', TMPDIR: dir },
			stdout: 'pipe',
			stderr: 'pipe',
		});
		expect(proc.exitCode).toBe(1);
		expect(proc.stderr.toString()).toContain('--source must not be /');
		expect(existsSync(dest)).toBe(false);
	});
	test("a refusal never prints the file (control bytes would reach root's terminal — RCX-246)", () => {
		const marker = 'ZZ\u001b]0;owned\u0007ZZ';
		expectRefused(
			run({ [SERVER]: `${nginxServer('private')}# ${marker}\n`, [MAP]: buildNginxMap() }),
			marker,
		);
	});
});

describe('(4) the host-wide map: the release text, holes only for the hash and the prefix (RCX-248)', () => {
	const map = buildNginxMap();
	const insertAfter = (text: string, anchor: string, line: string) =>
		text.replace(anchor, `${anchor}\n\t${line}`);
	const TAMPERED: [string, string][] = [
		['a capture handed to the auth key (a path)', `${map}"~^(?<h>.*)$"  $h;\n`],
		['another map variable', `${map}map $uri $dedalo_other {\n}\n`],
		[
			'a first-match CSP entry that empties every SVG CSP',
			insertAfter(map, 'map $uri $dedalo_svg_csp {', '"~." "";'),
		],
		[
			'a first-match disposition entry that serves every SVG inline',
			insertAfter(map, 'map $uri $dedalo_svg_disposition {', '"~." "";'),
		],
		[
			'an auth-key entry ahead of the sanitizer',
			insertAfter(
				map,
				'map $cookie_dedalo_media_auth $dedalo_auth_key {',
				'"~^[a-f0-9]{128}$" "x";',
			),
		],
		['a weakened CSP value', map.replace("script-src 'none'", "script-src 'self'")],
		['a pathological regex', map.replace('"~*\\.(?:svg|xml|xsl|xslt)$"', '"~*(a+)+$"')],
		['two config-hash lines', map.replace(/(# config-hash: \S+)/, '$1\n$1')],
		['a prefix that is a regex', map.split('/dedalo/media/image/').join('/dedalo/.*/')],
		[
			'a prefix outside the root-fact media dir (RCY-194)',
			map.split('/dedalo/media/image/').join('/dedalo/other/image/'),
		],
	];
	for (const [name, text] of TAMPERED) {
		test(name, () => {
			expect(text).not.toBe(map);
			expectRefused(run({ [SERVER]: nginxServer('private'), [MAP]: text }));
		});
	}
	test('another image folder and hash under the media dir: accepted byte-equal', () => {
		const other = map
			.split('/dedalo/media/image/')
			.join('/dedalo/media/img_2/')
			.replace(/# config-hash: \S+/, `# config-hash: ${'c'.repeat(64)}`);
		const r = run({ [SERVER]: nginxServer('private'), [MAP]: other });
		expect(r.code, r.err).toBe(0);
		expect(copied(r, 'media_protection_map.conf')).toBe(other);
	});
	test('the cross-instance map check compares the rules, never the hash comment alone', () => {
		const forged = TAMPERED[2]?.[1] as string;
		expect(sameMapRules(map, forged)).toBe(false);
		expect(
			sameMapRules(map, map.replace(/# config-hash: \S+/, `# config-hash: ${'d'.repeat(64)}`)),
		).toBe(true);
		expect(sameMapRules(map, null)).toBe(false);
	});
});

describe('(4) Apache: directives the generator never writes and addons outside the closed grammar (RCX-245)', () => {
	const BAD_ADDONS: [string, string][] = [
		["SetHandler server-status (every vhost's live requests)", 'SetHandler server-status'],
		['a CGI handler', 'AddHandler cgi-script .txt'],
		['Options +ExecCGI', 'Options +ExecCGI'],
		['an Include', 'Include /etc/shadow'],
		['php_value', 'php_value auto_prepend_file /etc/passwd'],
		['a RewriteRule with a substitution', 'RewriteRule ^x /etc/passwd [L]'],
		['a RewriteRule proxying', 'RewriteRule ^x http://127.0.0.1:9/ [P]'],
		['a RewriteCond file test (an existence oracle)', 'RewriteCond /etc/%{HTTP:X} -f'],
		['a RewriteCond on a request header', 'RewriteCond %{HTTP:X-Probe} ^a'],
		['a Header with an expansion', 'Header set X "%{HTTP_COOKIE}e"'],
		['ErrorDocument', 'ErrorDocument 404 /etc/passwd'],
		['a <Files> section', '<Files "*">'],
	];
	for (const [name, line] of BAD_ADDONS) {
		test(name, () => {
			expectRefused(run({ [HTACCESS]: htaccess('private', [line]) }, ['--apache']));
		});
	}
	test('a directive appended after the generated rules', () => {
		expectRefused(
			run({ [HTACCESS]: `${htaccess('private')}SetHandler server-status\n` }, ['--apache']),
		);
	});
	test('the marker probe pointed at another instance', () => {
		const text = htaccess('private').replace(
			`"${generatorRoot}/.publication/auth/%1"`,
			'"/srv/other/.publication/auth/%1"',
		);
		expectRefused(run({ [HTACCESS]: text }, ['--apache']));
	});
	test('the SVG envelope prefix outside the media dir', () => {
		const text = htaccess('private').split('m#^/dedalo/media/image/').join('m#^/dedalo/x/image/');
		expectRefused(run({ [HTACCESS]: text }, ['--apache']));
	});
});

// ── (4b) ONE addon grammar, two implementations: the engine's and root's ─────────────
// The engine writes only a set its grammar accepts (protection.ts validateHtaccessAddons);
// root judges the copied set again (the file is the instance user's). A set the engine
// accepts and root refuses blocks the copy; one root accepts and the engine refuses is a
// door the engine never opened — both are red. Each corpus entry is one SET of lines.
// The script's ONE stricter rule: a non-ASCII byte outside a comment (STRICT_ONLY).
describe('(4b) the addon grammar: the script and the engine agree on every set (RCX-245 lockstep)', () => {
	const script = readFileSync(MEDIA_RULES_SCRIPT, 'utf8');
	const grammar = /# BEGIN addon grammar\n([\s\S]*?)# END addon grammar/.exec(script)?.[1] ?? '';
	/** The script's verdict: null (accepted) or its refusal text. */
	const scriptRefusal = (lines: readonly string[]): string | null => {
		const dir = mkdtempSync(join(base, 'grammar_'));
		const file = join(dir, 'addons');
		writeFileSync(file, lines.length === 0 ? '' : `${lines.join('\n')}\n`);
		const proc = Bun.spawnSync(['sh', '-c', `${grammar}\naddon_refusal "$1"`, 'sh', file], {
			env: { PATH: '/usr/bin:/bin' },
			stdout: 'pipe',
			stderr: 'pipe',
		});
		expect(proc.exitCode, proc.stderr.toString()).toBe(0);
		const out = proc.stdout.toString().trim();
		return out === '' ? null : out;
	};
	const ACCEPTED: string[][] = [
		[],
		['', '   ', '# a comment', '\t# indented comment'],
		['RewriteRule ^image/thumb/ - [L]'],
		['RewriteRule "^a b/" - [R=404,L]'],
		['RewriteRule !^x - [L]'],
		['RewriteCond %{HTTP_COOKIE} !^$ [NC]', 'RewriteRule ^x - [L]'],
		[
			'RewriteCond %{REMOTE_ADDR} ^10\\. [OR]',
			'# why',
			'RewriteCond %{QUERY_STRING} ^a',
			'RewriteRule ^ - [L]',
		],
		[
			'<IfModule mod_rewrite.c>',
			'RewriteCond %{QUERY_STRING} ^a',
			'RewriteRule ^ - [L]',
			'</IfModule>',
		],
		['SetEnvIf Request_Method "^OPTIONS$" DEDALO_PREFLIGHT'],
		['SetEnvIf Host ^m DEDALO_X=1'],
		['SetEnvIf Referer ^m !DEDALO_X'],
		['Header unset Cache-Control'],
		['Header always unset Vary env=!DEDALO_X'],
		['Header onsuccess setifempty Cache-Control "max-age=60"'],
		['Header add Timing-Allow-Origin "*"'],
		['<IfModule mod_setenvif.c>', '<IfModule mod_rewrite.c>', '</IfModule>', '</IfModule>'],
		['AddHandler default-handler .txt'],
		ADDONS,
	];
	const REFUSED: string[][] = [
		// RDA-395: a condition with no rule of its own reaches the gate's default deny
		['RewriteCond %{REMOTE_ADDR} ^10\\. [OR]'],
		['RewriteCond %{QUERY_STRING} ^a'],
		['RewriteRule ^x - [L]', 'RewriteCond %{QUERY_STRING} ^a', '', '# a comment'],
		['RewriteCond %{QUERY_STRING} ^a', 'Header unset Vary'],
		[
			'<IfModule mod_rewrite.c>',
			'RewriteCond %{QUERY_STRING} ^a',
			'</IfModule>',
			'RewriteRule ^x - [L]',
		],
		[
			'RewriteCond %{QUERY_STRING} ^a',
			'<IfModule mod_rewrite.c>',
			'RewriteRule ^x - [L]',
			'</IfModule>',
		],
		['SetHandler server-status'],
		['Options +ExecCGI'],
		['Include /etc/shadow'],
		['rewriterule ^x - [L]'],
		['RewriteRule ^x /etc/passwd [L]'],
		['RewriteRule ^x - [P]'],
		['RewriteRule ^x - [L] extra'],
		['RewriteRule ^x -'],
		['RewriteRule -f - [L]'],
		['RewriteRule "" - [L]'],
		['RewriteRule ! - [L]'],
		['RewriteCond /etc/%{HTTP:X} -f'],
		['RewriteCond %{HTTP:X-Probe} ^a'],
		['RewriteCond %{REQUEST_URI} -d'],
		['RewriteCond %{REQUEST_URI} !-f'],
		['RewriteCond %{REQUEST_URI} ^a [NC,L]'],
		['RewriteCond %{REQUEST_URI} ^a [NC] x'],
		['RewriteCond %{REQUEST_URI}'],
		['SetEnvIf Origin ^a no-gzip'],
		['SetEnvIf User-Agent ^a DEDALO_X'],
		['SetEnvIf Origin ^a DEDALO_X DEDALO_Y'],
		['SetEnvIf Origin -f DEDALO_X'],
		['SetEnvIf Origin ^a dedalo_x'],
		['Header always unset Content-Security-Policy'],
		['Header set Content-Disposition inline'],
		['Header set X-Robots-Tag "noindex"'],
		['Header edit Vary a b'],
		['Header set Vary'],
		['Header set Vary "expr=%{REQUEST_URI}"'],
		['Header set Vary expr=x'],
		['Header set Vary a env=OTHER'],
		['Header set Vary a env=!OTHER'],
		['Header set Vary a env=DEDALO_X extra'],
		['Header unset Vary env=DEDALO_X extra'],
		['Header unset Vary notenv'],
		['Header always'],
		['<IfModule mod_headers.c>'],
		['</IfModule>'],
		['</IfModule>', '<IfModule mod_headers.c>'],
		['<IfModule mod_php.c>', '</IfModule>'],
		['<IfModule !mod_headers.c>', '</IfModule>'],
		['<IfModule mod_headers.c', '</IfModule>'],
		['<IfModule mod_headers.c> x', '</IfModule>'],
		['<IfModule mod_headers.c>', '</IfModule> x'],
		['AddHandler cgi-script .txt'],
		['AddHandler default-handler'],
		['AddHandler default-handler txt'],
		['RewriteRule ^${X} - [L]'],
		['# a comment with ${X}'],
		['RewriteRule ^x - [L]\r'],
		['RewriteRule ^x\u0001 - [L]'],
		['RewriteRule ^x\u0000 - [L]'],
		['Header set Vary "a\\" b'],
		// RCZ-044: a final backslash joins the next line (ap_cfg_getline) — a comment too
		['Header set Vary a \\', '# env=OTHER'],
		['SetEnvIf Origin ^a DEDALO_X=\\', '# no-gzip'],
		['RewriteCond %{REQUEST_URI} ^a\\', '# -f'],
		['# a comment \\', 'RewriteRule ^x - [L]'],
		['Header set Vary a \\ '],
		// RCZ-064: Apache reads these words otherwise than a double-quote-only split
		["Header set Vary 'expr=%{file:/etc/passwd}'"],
		["RewriteCond %{REQUEST_URI} '-f'"],
		["RewriteRule '^a b' - [L]"],
		['RewriteRule ^a"b - [L]'],
		['Header set Vary a"b c"'],
		['Header set Vary "abc'],
		['Header set Vary "a"b'],
		['RewriteRule ^a\\ - [L]'],
		['RewriteRule "^a\\" b" - [L]'],
		// RCZ-064: a Header value is literal, or echoes a DEDALO_* env — nothing else
		['Header set Vary EXPR=x'],
		['Header set Vary "Expr=%{X}"'],
		['Header set Vary %{HTTP_HOST}e'],
		['Header set Vary "a %{SSL_CLIENT_S_DN}s"'],
		['Header set Vary "%{DEDALO_X}s"'],
		['Header set Vary %t'],
	];
	/** The script's stricter rule (engine accepts, root refuses): never the reverse. */
	const STRICT_ONLY: string[][] = [
		['RewriteRule ^é - [L]'],
		['\u00a0# a comment behind a no-break space'],
	];
	test('the grammar slice is in the script (anti-vacuity)', () => {
		expect(grammar).toContain('addon_refusal() {');
		expect(scriptRefusal(['SetHandler server-status'])).not.toBeNull();
		expect(scriptRefusal([])).toBeNull();
	});
	for (const set of ACCEPTED) {
		test(`accepted by both: ${JSON.stringify(set).slice(0, 90)}`, () => {
			expect(validateHtaccessAddons(set).refused, 'engine').toBeNull();
			expect(scriptRefusal(set), 'script').toBeNull();
		});
	}
	for (const set of REFUSED) {
		test(`refused by both: ${JSON.stringify(set).slice(0, 90)}`, () => {
			expect(validateHtaccessAddons(set).refused, 'engine').not.toBeNull();
			expect(scriptRefusal(set), 'script').not.toBeNull();
		});
	}
	for (const set of STRICT_ONLY) {
		test(`the script's stricter rule (non-ASCII outside a comment): ${JSON.stringify(set)}`, () => {
			expect(validateHtaccessAddons(set).refused, 'engine').toBeNull();
			expect(scriptRefusal(set), 'script').not.toBeNull();
		});
	}
	/**
	 * THE APACHE DIFFERENTIAL (RCZ-064): every line the engine ACCEPTS — the corpus,
	 * and each corpus line with a separator, quote, backslash, `%` or `#` spliced
	 * in at every position — is read by Apache (test/helpers/apache_readers.ts) as
	 * exactly the directive and words the engine judged. A grammar that drifts
	 * from Apache's split is red here, whatever spelling the drift takes.
	 */
	const engineReads = (lines: readonly string[]): ApacheRead[] =>
		lines
			.map((line) => line.trim())
			.filter((line) => line !== '' && !line.startsWith('#'))
			.map((line) => {
				const tokens = addonTokens(line) ?? [];
				const name = (tokens[0] ?? '').toLowerCase();
				const rewrite = name === 'rewriterule' || name === 'rewritecond';
				const word = (token: string): string => {
					const quoted = token.startsWith('"');
					const inner = quoted ? token.slice(1, -1) : token;
					return rewrite ? inner : inner.replace(/\\([\\"])/g, '$1');
				};
				if (name.startsWith('</')) return { name, args: [] };
				if (name.startsWith('<')) {
					const args = tokens.slice(1).map(word);
					const last = args.length - 1;
					if (last >= 0) args[last] = (args[last] ?? '').replace(/>$/, '');
					return { name: name.replace(/>$/, ''), args: args.filter((arg) => arg !== '') };
				}
				return { name, args: tokens.slice(1).map(word) };
			});
	/** `variant` of `line` inside the set it can be judged in: a module pair, a cond's rule. */
	const framed = (line: string, variant: string): string[] => {
		if (line.startsWith('</IfModule')) return ['<IfModule mod_headers.c>', variant];
		if (line.startsWith('<IfModule')) return [variant, '</IfModule>'];
		if (line.startsWith('RewriteCond')) return [variant, 'RewriteRule ^ - [L]'];
		return [variant];
	};
	const SPLICES = [' ', '\t', '"', "'", '\\', '\\ ', '\\"', '%', '%{DEDALO_X}e', '#', '=', 'expr='];
	test('Apache reads every accepted line as the engine judged it (corpus + spliced variants)', () => {
		const lines = [...new Set(ACCEPTED.flat())].filter((line) => line.trim() !== '');
		let judged = 0;
		for (const line of lines) {
			const variants = [line];
			for (let at = 0; at <= line.length; at++)
				for (const splice of SPLICES) variants.push(line.slice(0, at) + splice + line.slice(at));
			for (const variant of variants) {
				const set = framed(line, variant);
				if (validateHtaccessAddons(set).refused !== null) continue;
				judged++;
				expect(apacheReads(`${set.join('\n')}\n`), JSON.stringify(variant)).toEqual(
					engineReads(set),
				);
			}
		}
		// anti-vacuity: the splices produce accepted variants, not only refusals
		expect(judged).toBeGreaterThan(lines.length * 4);
	});
	/**
	 * ROOT'S JUDGE ON THE SAME SPLICES (review-1 #10): the script's own awk `judge`,
	 * lifted verbatim from the script, run once over every variant SET with a per-set
	 * verdict (depth carried within the set, reset between sets; an unclosed `<IfModule>`
	 * is a refusal, as the script's END says). A spliced `<IfModule …` line is judged in
	 * its balanced frame `[variant, '</IfModule>']`, a spliced `</IfModule…` in
	 * `['<IfModule mod_headers.c>', variant]` — alone, either is an unbalanced refusal on
	 * both sides and nothing is compared (review-6). What the script ACCEPTS must be accepted by the engine —
	 * whose every accepted variant Apache reads as judged (the leg above). A script
	 * acceptance outside that set is a line root installs and Apache may read with
	 * other words: red.
	 */
	const AWK_PROGRAM =
		/LC_ALL=C awk -v sq="'" '\n([\s\S]*?)\n\t\t\{ why = judge\(\$0\);[^\n]*\n\t\tEND [^\n]*' "\$1"\n\}/.exec(
			grammar,
		)?.[1];
	const SET_END = '@@set_end@@';
	const scriptAcceptsEach = (sets: readonly (readonly string[])[]): boolean[] => {
		if (AWK_PROGRAM === undefined) throw new Error("the script's awk judge was not found");
		const dir = mkdtempSync(join(base, 'judge_each_'));
		const file = join(dir, 'variants');
		writeFileSync(file, `${sets.map((set) => [...set, SET_END].join('\n')).join('\n')}\n`);
		const program = `${AWK_PROGRAM}
BEGIN { ok = 1; depth = 0; cond = 0 }
$0 == "${SET_END}" { if (ok && (depth != 0 || cond)) ok = 0; print (ok ? "1" : "0"); ok = 1; depth = 0; cond = 0; next }
{ if (ok && judge($0) != "") ok = 0 }`;
		const proc = Bun.spawnSync(['awk', '-v', "sq='", program, file], {
			env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
			stdout: 'pipe',
			stderr: 'pipe',
		});
		expect(proc.exitCode, proc.stderr.toString()).toBe(0);
		return proc.stdout
			.toString()
			.trimEnd()
			.split('\n')
			.map((verdict) => verdict === '1');
	};
	/**
	 * Two-quote splices: a quoted run inside a word, which one quote alone never makes.
	 * (Measured: dropping tokenize's quote-inside-a-word `-1` stays green even with these —
	 * every such split is refused downstream by the arity / fixed-set checks, so that `-1`
	 * is defense in depth; the backslash and single-quote refusals are red without them.)
	 */
	const QUOTE_PAIR_SPLICES = ['"x"', '"x" ', ' "x"', 'a"b"', '"a b"', '\\"x\\"'];
	test("root's awk judge accepts no spliced variant the engine refuses (script ⊆ engine)", () => {
		const lines = [...new Set(ACCEPTED.flat())].filter((line) => line.trim() !== '');
		const sets = lines.flatMap((line) => {
			const out = [framed(line, line)];
			for (let at = 0; at <= line.length; at++)
				for (const splice of [...SPLICES, ...QUOTE_PAIR_SPLICES])
					out.push(framed(line, line.slice(0, at) + splice + line.slice(at)));
			return out;
		});
		const verdicts = scriptAcceptsEach(sets);
		expect(verdicts.length).toBe(sets.length);
		const opened = sets.filter(
			(set, index) => verdicts[index] && validateHtaccessAddons(set).refused !== null,
		);
		expect(opened).toEqual([]);
		// anti-vacuity: the script judged both ways over the splices
		const accepted = verdicts.filter(Boolean).length;
		expect(accepted).toBeGreaterThan(lines.length * 4);
		expect(sets.length - accepted).toBeGreaterThan(lines.length * 4);
		// …and per family: framed IfModule variants are accepted too, not only refused
		const acceptedFramed = sets.filter((set, index) => verdicts[index] && set.length === 2);
		expect(
			acceptedFramed.some((set) => set[0]?.startsWith('<IfModule') && set[1] === '</IfModule>'),
		).toBe(true);
		expect(acceptedFramed.some((set) => set[0] === '<IfModule mod_headers.c>')).toBe(true);
		// and the per-set runner IS the script's judge: it agrees with addon_refusal on the corpus
		for (const line of lines.slice(0, 12))
			expect(scriptAcceptsEach([[line]])[0], line).toBe(scriptRefusal([line]) === null);
		for (const set of ACCEPTED) expect(scriptAcceptsEach([set])[0], JSON.stringify(set)).toBe(true);
	});
	test('Apache reads every accepted SET as the engine judged it (no line joins another)', () => {
		for (const set of ACCEPTED)
			expect(apacheReads(`${set.join('\n')}\n`), JSON.stringify(set)).toEqual(engineReads(set));
	});
	test('the copy itself: an engine-accepted CORS set is copied; an engine-refused header is refused', () => {
		const ok = run({ [HTACCESS]: htaccess('private', ADDONS) }, ['--apache']);
		expect(ok.code, ok.err).toBe(0);
		expectRefused(
			run({ [HTACCESS]: htaccess('private', ['Header always unset Content-Security-Policy']) }, [
				'--apache',
			]),
		);
	});
});

describe('(4) the source file itself (RCY-186)', () => {
	test('a symbolic link: refused', () => {
		const r = run({
			[SERVER]: (source) => {
				writeFileSync(join(source, '..', 'real'), atSource(nginxServer('private'), source));
				symlinkSync(join(source, '..', 'real'), join(source, SERVER));
			},
			[MAP]: buildNginxMap(),
		});
		expectRefused(r);
		expect(r.err).toContain('is a symbolic link');
	});
	test('a FIFO: refused without blocking', () => {
		const r = run({
			[MAP]: buildNginxMap(),
			[SERVER]: (source) => {
				Bun.spawnSync(['mkfifo', join(source, SERVER)]);
			},
		});
		expectRefused(r);
		expect(r.err).toContain('not a regular file');
	});
	// Round 3 #2: the BOUND is measured, not the size check after it — a 1 GiB sparse
	// source under a 300 KiB file-size limit: a bounded read (cap+1) fits and is
	// refused 'larger than'; an unbounded `cat` hits the limit and that refusal is lost.
	test('a file over the cap (a sparse giant): refused after reading at most cap+1 bytes', () => {
		const r = run(
			{
				[MAP]: buildNginxMap(),
				[SERVER]: (source) => {
					const file = join(source, SERVER);
					writeFileSync(file, atSource(nginxServer('private'), source));
					truncateSync(file, 1 << 30);
				},
			},
			[],
			undefined,
			{ wrap: ['sh', '-c', 'ulimit -f 600; exec sh "$0" "$@"'] },
		);
		expectRefused(r);
		expect(r.err).toContain('larger than');
	});
});

// Review C7a R3 #5: run as ROOT, the instance's files are read as the media root's
// OWNER (runuser), fixed before the read — a link swapped in between the checks and the
// read opens with that account's rights, never root's; a root-owned media root (a swap,
// an unmounted volume) is refused before anything is read. Shims: `id` says root, `stat`
// names the owner, `runuser` records its argv and runs the rest.
describe('(4d) read as the media root owner when run as root (R3 #5)', () => {
	function asRoot(owner: string) {
		const shims = mkdtempSync(join(base, 'shims_'));
		const log = join(shims, 'calls');
		writeFileSync(
			join(shims, 'id'),
			`#!/bin/sh
[ "$1" = -u ] && { echo 0; exit 0; }
exec /usr/bin/id "$@"
`,
		);
		writeFileSync(
			join(shims, 'stat'),
			`#!/bin/sh
echo "stat $*" >> '${log}'
echo '${owner}'
`,
		);
		writeFileSync(
			join(shims, 'runuser'),
			`#!/bin/sh
echo "runuser $*" >> '${log}'
[ "$1" = -u ] && [ "$3" = -- ] || exit 97
shift 3
exec "$@"
`,
		);
		for (const tool of ['id', 'stat', 'runuser']) chmodSync(join(shims, tool), 0o755);
		return { shims, log };
	}
	const files = () => ({ [SERVER]: nginxServer('private'), [MAP]: buildNginxMap() });

	test('every instance file is read through runuser -u <owner>, and accepted', () => {
		const { shims, log } = asRoot('ded_demo');
		const r = run(files(), [], undefined, { pathFirst: shims });
		expect(r.code, r.err).toBe(0);
		const calls = readFileSync(log, 'utf8').trim().split('\n');
		const reads = calls.filter((call) => call.startsWith('runuser '));
		expect(reads.length).toBe(2);
		for (const call of reads)
			expect(call).toMatch(
				/^runuser -u ded_demo -- env -i PATH=\/usr\/bin:\/bin LC_ALL=C head -c \d+ -- \S+/,
			);
		expect(calls.filter((call) => call.startsWith('stat ')).length).toBe(1);
		expect(copied(r)).toBe(atSource(nginxServer('private'), r.source));
	});

	for (const [flavour, refusesWait] of [
		['util-linux', false],
		['BusyBox', true],
	] as const)
		test(`in its own session with ${flavour}'s setsid${refusesWait ? ' (no -w: refused, so never passed)' : ' (-w: waited for)'}`, () => {
			const { shims, log } = asRoot('ded_demo');
			writeFileSync(
				join(shims, 'setsid'),
				`#!/bin/sh
echo "setsid $*" >> '${log}'
if [ "$1" = -w ]; then ${refusesWait ? 'exit 1' : 'shift'}; fi
exec "$@"
`,
			);
			chmodSync(join(shims, 'setsid'), 0o755);
			const r = run(files(), [], undefined, { pathFirst: shims });
			expect(r.code, r.err).toBe(0);
			expect(copied(r)).toBe(atSource(nginxServer('private'), r.source));
			const reads = readFileSync(log, 'utf8')
				.split('\n')
				.filter((call) => /^setsid .*runuser/.test(call));
			expect(reads.length).toBe(2);
			for (const call of reads)
				expect(call.startsWith(`setsid ${refusesWait ? '' : '-w '}runuser -u ded_demo`)).toBe(true);
		});

	test('a media root owned by root: refused, nothing read, nothing installed', () => {
		const { shims, log } = asRoot('root');
		const r = run(files(), [], undefined, { pathFirst: shims });
		expectRefused(r);
		expect(r.err).toContain("is root's — the media root is the service account's");
		expect(readFileSync(log, 'utf8')).not.toContain('runuser');
	});

	test('control: not root — read as it is (no stat, no runuser)', () => {
		const shims = mkdtempSync(join(base, 'shims_'));
		const log = join(shims, 'calls');
		writeFileSync(
			join(shims, 'runuser'),
			`#!/bin/sh
echo "runuser $*" >> '${log}'
exit 97
`,
		);
		chmodSync(join(shims, 'runuser'), 0o755);
		const r = run(files(), [], undefined, { pathFirst: shims });
		expect(r.code, r.err).toBe(0);
		expect(existsSync(log)).toBe(false);
	});
});

// Round 3 #3: every copy reaches $DEST durably — the file fsynced BEFORE the rename,
// the directory after (a crash never leaves a renamed, empty include).
test('(4c) durable install: sync the new file, rename, sync the directory', () => {
	const shims = mkdtempSync(join(base, 'shims_'));
	const log = join(shims, 'calls');
	// a GNU sync (the production hosts'): answers --version, records every other call
	writeFileSync(
		join(shims, 'sync'),
		`#!/bin/sh\n[ "$1" = --version ] && { echo 'sync (GNU coreutils) 9.5'; exit 0; }\necho "sync $*" >> '${log}'\n`,
	);
	writeFileSync(join(shims, 'mv'), `#!/bin/sh\necho "mv $*" >> '${log}'\nexec /bin/mv "$@"\n`);
	for (const tool of ['sync', 'mv']) chmodSync(join(shims, tool), 0o755);
	const r = run({}, [], undefined, { pathFirst: shims });
	expect(r.code, r.err).toBe(0);
	const calls = readFileSync(log, 'utf8').trim().split('\n');
	const fresh = join(r.dest, '.media_protection.conf.new');
	const syncFile = calls.indexOf(`sync ${fresh}`);
	const rename = calls.findIndex((call) => call.startsWith(`mv -f ${fresh} `));
	const syncDir = calls.findIndex((call, index) => index > rename && call === `sync ${r.dest}`);
	expect({ syncFile, rename, syncDir }).toEqual({
		syncFile: expect.any(Number),
		rename: syncFile + 1,
		syncDir: rename + 1,
	});
	expect(syncFile).toBeGreaterThanOrEqual(0);
});

// ── (5) a failing web-server test restores the previous copies ──────────────

describe('(5) --test', () => {
	function fakeBinary(code: number): string {
		const path = join(mkdtempSync(join(base, 'bin_')), 'web');
		writeFileSync(path, `#!/bin/sh\nexit ${code}\n`);
		chmodSync(path, 0o755);
		return path;
	}
	test('a failing test: exit 1, the previous copies back, an absent one removed', () => {
		const r = run(
			{ [SERVER]: nginxServer('private'), [MAP]: buildNginxMap() },
			['--test', fakeBinary(1)],
			(dest) => {
				mkdirSync(dest);
				writeFileSync(join(dest, 'media_protection.conf'), 'previous\n');
			},
		);
		expect(r.code).toBe(1);
		expect(copied(r)).toBe('previous\n');
		expect(existsSync(join(r.dest, 'media_protection_map.conf'))).toBe(false);
	});
	test('a failed SECOND install: both copies as they were, no .new left (review: never a half pair)', () => {
		const r = run({ [SERVER]: nginxServer('private'), [MAP]: buildNginxMap() }, [], (dest) => {
			mkdirSync(dest);
			writeFileSync(join(dest, 'media_protection.conf'), 'previous\n');
			// the map's beside-file is an unwritable dir: its cp fails after the server copy went in
			const blocker = join(dest, '.media_protection_map.conf.new');
			mkdirSync(blocker);
			chmodSync(blocker, 0o555);
		});
		chmodSync(join(r.dest, '.media_protection_map.conf.new'), 0o755);
		expect(r.code).toBe(1);
		expect(r.err).toContain('the previous copies are back');
		expect(copied(r)).toBe('previous\n');
		expect(existsSync(join(r.dest, 'media_protection_map.conf'))).toBe(false);
		expect(existsSync(join(r.dest, '.media_protection.conf.new'))).toBe(false);
	});
	// Review C7a R3 #10: a test that HANGS is ended by the script's own bound, so the
	// previous copies come back before any outer bound kills the whole group. Judged on
	// the OUTCOME, never on elapsed time (a wall-clock bound flakes under load): the
	// "web server" blocks for good on a FIFO no one writes, so only the bound can end it.
	// The shim `timeout` stands in for coreutils': it waits until the command has started,
	// kills it and answers 124, as the real one does when its bound fires. The outer
	// spawn timeout is a safety net for a script WITHOUT the bound (it would block
	// forever); no assertion reads it — a script it ended restores nothing and says nothing.
	test("a test that hangs: ended by the script's bound, the previous copies back", () => {
		const shims = mkdtempSync(join(base, 'shims_'));
		const log = join(shims, 'calls');
		const bin = mkdtempSync(join(base, 'bin_'));
		const started = join(bin, 'started');
		const fifo = join(bin, 'never_written');
		const hang = join(bin, 'web');
		expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
		writeFileSync(
			join(shims, 'timeout'),
			[
				'#!/bin/sh',
				`echo "timeout $*" >> '${log}'`,
				'shift',
				// Every other bounded command (the script reads its sources under `timeout`) runs as is.
				`[ "$1" = '${hang}' ] || exec "$@"`,
				'"$@" &',
				'pid=$!',
				`while [ ! -e '${started}' ]; do sleep 0.05; done`,
				'kill "$pid"',
				'wait "$pid"',
				`echo "bound fired" >> '${log}'`,
				'exit 124',
				'',
			].join('\n'),
		);
		chmodSync(join(shims, 'timeout'), 0o755);
		writeFileSync(hang, `#!/bin/sh\ntouch '${started}'\nexec cat '${fifo}'\n`);
		chmodSync(hang, 0o755);
		try {
			const r = run(
				{ [SERVER]: nginxServer('private'), [MAP]: buildNginxMap() },
				['--test', hang],
				(dest) => {
					mkdirSync(dest);
					writeFileSync(join(dest, 'media_protection.conf'), 'previous\n');
				},
				{ pathFirst: shims, timeoutMs: 30_000 },
			);
			expect(readFileSync(log, 'utf8')).toContain(`timeout 60 ${hang} -t\nbound fired\n`);
			expect(existsSync(started)).toBe(true);
			expect(r.code, r.err).toBe(1);
			expect(r.err).toContain('did not finish');
			expect(copied(r)).toBe('previous\n');
			expect(existsSync(join(r.dest, 'media_protection_map.conf'))).toBe(false);
		} finally {
			// A reader still blocked (a script without the bound) gets EOF and ends; with the
			// bound it was killed, and the open finds no reader (ENXIO).
			try {
				closeSync(openSync(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK));
			} catch {}
		}
	}, 60_000);
	test('a passing test: the new copies stay', () => {
		const r = run({ [SERVER]: nginxServer('private'), [MAP]: buildNginxMap() }, [
			'--test',
			fakeBinary(0),
		]);
		expect(r.code, r.err).toBe(0);
		expect(copied(r)).toBe(atSource(nginxServer('private'), r.source));
	});
});

// Owner ruling E4: on Apache the copy is included by the instance's OWN backend —
// --config makes the test read that backend's configuration (`<bin> -t -f <conf>`);
// without it the test would judge the host's Apache, which includes no copy.
describe('(5b) --config: the test reads the named configuration', () => {
	/** A web binary that records its argv, exiting 0 only for `-t -f <conf>` (the backend's test). */
	function recordingBinary(): { bin: string; argvLog: string } {
		const dir = mkdtempSync(join(base, 'bin_'));
		const bin = join(dir, 'web');
		const argvLog = join(dir, 'argv');
		writeFileSync(
			bin,
			`#!/bin/sh\nprintf '%s\\n' "$*" >> '${argvLog}'\n[ "$1" = -t ] && [ "$2" = -f ] && [ -n "$3" ] && exit 0\nexit 1\n`,
		);
		chmodSync(bin, 0o755);
		return { bin, argvLog };
	}
	test('Apache refresh with --config: the backend configuration is tested, the copy stays', () => {
		const { bin, argvLog } = recordingBinary();
		const r = run({}, [
			'--apache',
			'--test',
			bin,
			'--config',
			'/etc/apache2/dedalo/x/backend.conf',
		]);
		expect(r.code, r.err).toBe(0);
		expect(readFileSync(argvLog, 'utf8')).toBe('-t -f /etc/apache2/dedalo/x/backend.conf\n');
	});
	test('control: without --config the bare test runs (`<bin> -t`) — here a failure, the copy put back', () => {
		const { bin, argvLog } = recordingBinary();
		const r = run({}, ['--apache', '--test', bin], (dest) => {
			mkdirSync(dest);
			writeFileSync(join(dest, 'media_protection.conf'), 'previous\n');
		});
		expect(r.code).toBe(1);
		expect(readFileSync(argvLog, 'utf8')).toBe('-t\n');
		expect(copied(r)).toBe('previous\n');
	});
	/** A `systemctl` shim: `is-active` answers `active` (0) or not (3); every call logged. */
	function systemctlShim(active: boolean): { dir: string; calls: string } {
		const dir = mkdtempSync(join(base, 'systemctl_'));
		const calls = join(dir, 'calls');
		writeFileSync(
			join(dir, 'systemctl'),
			`#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n[ "$1" = is-active ] && exit ${active ? 0 : 3}\nexit 0\n`,
		);
		chmodSync(join(dir, 'systemctl'), 0o755);
		return { dir, calls };
	}
	// RCZ-037: the backend's DefaultRuntimeDir is its unit's RuntimeDirectory, absent while the
	// unit is stopped — a root test then fails on the directory, never on the copies. The binary
	// below answers as httpd does there (exit 1), so a script that tests a stopped backend refuses.
	test('RCZ-037: --reload of a STOPPED backend: not tested, not reloaded, the copies stay (its ExecStartPre tests them)', () => {
		const { bin, argvLog } = recordingBinary();
		writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argvLog}'\nexit 1\n`);
		const shim = systemctlShim(false);
		const r = run(
			{},
			['--apache', '--reload', bin, 'dedalo-web@x.service', '--config', '/etc/b/backend.conf'],
			undefined,
			{ pathFirst: shim.dir },
		);
		expect(r.code, r.err).toBe(0);
		expect(r.err).toContain('dedalo-web@x.service is not running');
		expect(existsSync(argvLog)).toBe(false);
		expect(readFileSync(shim.calls, 'utf8')).toBe('is-active --quiet dedalo-web@x.service\n');
		expect(existsSync(join(r.dest, 'media_protection.conf'))).toBe(true);
	});
	test('RCZ-037 control: --reload of a RUNNING backend: tested on its configuration, then reloaded', () => {
		const { bin, argvLog } = recordingBinary();
		const shim = systemctlShim(true);
		const r = run(
			{},
			['--apache', '--reload', bin, 'dedalo-web@x.service', '--config', '/etc/b/backend.conf'],
			undefined,
			{ pathFirst: shim.dir },
		);
		expect(r.code, r.err).toBe(0);
		expect(readFileSync(argvLog, 'utf8')).toBe('-t -f /etc/b/backend.conf\n');
		expect(readFileSync(shim.calls, 'utf8')).toBe(
			'is-active --quiet dedalo-web@x.service\nreload dedalo-web@x.service\n',
		);
	});
	test('a relative --config is refused before anything is copied', () => {
		const r = run({}, ['--apache', '--config', 'backend.conf']);
		expect(r.code).toBe(1);
		expect(r.err).toContain('--config must be an absolute path');
		expect(existsSync(join(r.dest, 'media_protection.conf'))).toBe(false);
	});
});

// VM check of RC1, D1: nginx can refuse at the reload what its own test passed, and
// `systemctl reload` answers 0 all the same.
describe('(5c) --reload nginx: "reloaded" is said only when nginx took the configuration', () => {
	const reload = async (refuses: boolean) => {
		const dir = mkdtempSync(join(base, 'nginx_'));
		const refuse = join(dir, 'refuses');
		if (refuses) writeFileSync(refuse, '');
		const master = await fakeNginxMaster(refuse);
		writeFileSync(
			join(dir, 'systemctl'),
			`#!/bin/sh\ncase "$1" in show) echo ${master.pid} ;; reload) kill -HUP ${master.pid} ;; esac\n`,
		);
		// the 30 looks of a refusal, shorter
		writeFileSync(join(dir, 'sleep'), '#!/bin/sh\nexec /bin/sleep 0.02\n');
		for (const name of ['systemctl', 'sleep']) chmodSync(join(dir, name), 0o755);
		try {
			return run(
				{ [SERVER]: nginxServer('private'), [MAP]: buildNginxMap() },
				['--reload', '/usr/bin/true', 'nginx'],
				undefined,
				{ pathFirst: dir },
			);
		} finally {
			await master.stop();
		}
	};
	test('a new worker process: reloaded', async () => {
		const r = await reload(false);
		expect(r.code, r.err).toBe(0);
		expect(r.out).toContain('nginx reloaded');
	});
	test('no new worker process: refused and said; the tested copies stay', async () => {
		const r = await reload(true);
		expect(r.code).toBe(1);
		expect(r.err).toContain('nginx KEPT ITS PREVIOUS CONFIGURATION');
		expect(r.out).not.toContain('reloaded');
		expect(copied(r)).toBe(atSource(nginxServer('private'), r.source));
	});
});

// VM check of RC1, el10 F1: root's umask left the placed copy 0600, and an Apache instance's
// backend, which reads it as its own account, never started.
describe('(5d) what the script places is readable by the account that serves it, whatever the umask', () => {
	const modeOf = (path: string) => (statSync(path).mode & 0o777).toString(8);
	/** The script under root's strictest umask, into a destination whose parents are missing too. */
	const placed = (flags: string[], files: Record<string, string> = {}) => {
		const dir = mkdtempSync(join(base, 'umask_'));
		const source = join(dir, 'source');
		mkdirSync(source);
		for (const [name, text] of Object.entries(files))
			writeFileSync(join(source, name), atSource(text, source));
		const parent = join(dir, 'dedalo');
		const dest = join(parent, 'museo');
		const proc = Bun.spawnSync(
			[
				...['sh', '-c', 'umask 077; exec sh "$@"', 'sh', MEDIA_RULES_SCRIPT],
				...['--source', source, '--dest', dest, ...flags],
			],
			{ env: { PATH: '/usr/bin:/bin', TMPDIR: dir }, stdout: 'pipe', stderr: 'pipe' },
		);
		expect(proc.exitCode, proc.stderr.toString()).toBe(0);
		return { parent, dest };
	};

	test('Apache: the copy 0644, its folder and the one above 0755', () => {
		const { parent, dest } = placed(['--apache']);
		expect(modeOf(join(dest, 'media_protection.conf'))).toBe('644');
		expect([modeOf(parent), modeOf(dest)]).toEqual(['755', '755']);
	});

	test('nginx: both copies 0644', () => {
		const { dest } = placed([], { [SERVER]: nginxServer('private'), [MAP]: buildNginxMap() });
		for (const name of ['media_protection.conf', 'media_protection_map.conf'])
			expect(modeOf(join(dest, name)), name).toBe('644');
	});

	test('a failed test puts the previous copy back with the mode it had', () => {
		for (const mode of [0o640, 0o644]) {
			const r = run({}, ['--apache', '--test', '/usr/bin/false'], (dest) => {
				mkdirSync(dest);
				writeFileSync(join(dest, 'media_protection.conf'), 'previous\n');
				chmodSync(join(dest, 'media_protection.conf'), mode);
			});
			expect(r.code).toBe(1);
			expect(copied(r)).toBe('previous\n');
			expect(modeOf(join(r.dest, 'media_protection.conf'))).toBe(mode.toString(8));
		}
	});
});

describe("the image's question to a host-side script (G2 #2-4)", () => {
	const ask = (script: string) =>
		Bun.spawnSync([process.execPath, 'run', 'scripts/ops/media_rules_script_check.ts'], {
			cwd: join(import.meta.dir, '..', '..'),
			stdin: new TextEncoder().encode(script),
			// As the image update asks it: a bare container, none of this run's suite keys (a media
			// root another file declared, and swept, would refuse here).
			env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
		});

	test("this release's script: yes; one whose rules differ by a line, or no script: no", () => {
		const script = readFileSync(
			join(import.meta.dir, '..', '..', 'deploy', 'dedalo-media-rules.sh'),
			'utf8',
		);
		const current = ask(script);
		expect(current.exitCode, current.stderr.toString()).toBe(0);
		const older = script.replace(
			'location ^~ /dedalo/@MEDIADIR@/ {',
			'location /dedalo/@MEDIADIR@/ {',
		);
		expect(older).not.toBe(script);
		const refused = ask(older);
		expect(refused.exitCode).toBe(1);
		expect(refused.stderr.toString()).toContain('another release');
		expect(ask('').exitCode).toBe(1);
	});
});

/**
 * RDA-1514: `--container`, the nginx service's start and its watcher, with no docker. The
 * real script and its real copies; `nginx` is a stub that notes what a reload would serve,
 * `sleep` a short one. What only the pinned image can say (its BusyBox's own applets) is the
 * docker leg of install_stack_nginx_native.
 */
describe('(8) --container: closed until the rules can be copied, then every change reaches nginx (RDA-1514)', () => {
	/** A started container: its media root, its certificates, and what nginx serves now. */
	async function container() {
		const dir = mkdtempSync(join(base, 'container_'));
		const at = (name: string) => join(dir, name);
		for (const name of ['source', 'certs', 'bin']) mkdirSync(at(name));
		const stub = (name: string, body: string) => {
			writeFileSync(join(at('bin'), name), `#!/bin/sh\n${body}\n`);
			chmodSync(join(at('bin'), name), 0o755);
		};
		// nginx's processes (a reload starts a worker, unless `refuses` is there), and the shipped
		// script but for the one path a test cannot write: the container's pid file
		const master = await fakeNginxMaster(at('refuses'));
		writeFileSync(at('nginx.pid'), `${master.pid}\n`);
		const shipped = readFileSync(MEDIA_RULES_SCRIPT, 'utf8');
		const pidFiles = '/run/nginx.pid /var/run/nginx.pid';
		expect(shipped).toContain(pidFiles);
		writeFileSync(at('rules.sh'), shipped.replace(pidFiles, at('nginx.pid')));
		// the shell of the container when this machine has it, else the plainest POSIX one
		const [busybox, dash] = [Bun.which('busybox'), Bun.which('dash')];
		if (busybox !== null) stub('sh', `exec ${busybox} sh "$@"`);
		else if (dash !== null) symlinkSync(dash, join(at('bin'), 'sh'));
		// GNU and BusyBox spell `stat -c`; elsewhere the same five fields, from perl
		if (Bun.spawnSync(['stat', '-L', '-c', '%n', '/']).exitCode !== 0)
			stub(
				'stat',
				`shift 4; exec perl -e 'my $bad = 0; for (@ARGV) { my @s = stat or do { $bad = 1; next }; print join(" ", $_, @s[1, 7, 9, 10]), "\\n" } exit $bad' -- "$@"`,
			);
		if (Bun.which('timeout', { PATH: '/usr/bin:/bin' }) === null)
			stub('timeout', 'shift; exec "$@"');
		// the watcher ends with its case (stop waits for it: a process of this file outlives nothing)
		stub(
			'sleep',
			`[ ! -e '${at('stop')}' ] || { kill $PPID; : > '${at('stopped')}'; }\nexec /bin/sleep 0.05`,
		);
		stub(
			'nginx',
			`[ ! -e '${at('broken')}' ] || exit 1\n[ "$1" = -s ] || exit 0\nkill -HUP ${master.pid}\n[ ! -e '${at('refuses')}' ] || exit 0\ncat '${at('dest')}/media_protection.conf' '${at('certs')}/fullchain.pem' > '${at('served.new')}' && mv '${at('served.new')}' '${at('served')}'`,
		);
		/** Written beside and renamed, as the engine does. */
		const put = (path: string, text: string) => {
			writeFileSync(`${path}.new`, text);
			renameSync(`${path}.new`, path);
		};
		const renew = (certificate: string) => put(join(at('certs'), 'fullchain.pem'), certificate);
		renew('certificate 1');
		const text = (mode: Mode) => atSource(nginxServer(mode), at('source'));
		return {
			at,
			text,
			renew,
			engineWrites: (server: string) => {
				put(join(at('source'), MAP), buildNginxMap());
				put(join(at('source'), SERVER), server);
			},
			/** The service's command, up to its `exec nginx`: exit code and the copy nginx starts on. */
			start: () => {
				const log = openSync(at('log'), 'w');
				const code = Bun.spawnSync(
					[
						'sh',
						at('rules.sh'),
						...['--source', at('source'), '--dest', at('dest'), '--media-dir', 'media'],
						...['--container', at('certs'), at('absent')],
					],
					{
						env: { PATH: `${at('bin')}:/usr/bin:/bin`, TMPDIR: dir },
						stdout: log,
						stderr: log,
					},
				).exitCode;
				closeSync(log);
				return { code, copy: readFileSync(join(at('dest'), 'media_protection.conf'), 'utf8') };
			},
			serves: async (want: string) => {
				const now = () => (existsSync(at('served')) ? readFileSync(at('served'), 'utf8') : '');
				for (let look = 0; look < 200 && now() !== want; look += 1) await Bun.sleep(50);
				expect(now(), readFileSync(at('log'), 'utf8')).toBe(want);
			},
			stop: async () => {
				writeFileSync(at('stop'), '');
				for (let look = 0; look < 100 && !existsSync(at('stopped')); look += 1) await Bun.sleep(50);
				await master.stop();
			},
		};
	}

	test('no rules yet: nginx starts on the PRIVATE gate; the rules, a mode change and a certificate follow; a refused file changes no rule', async () => {
		const c = await container();
		try {
			const started = c.start();
			expect(started.code).toBe(0);
			expect(started.copy).toBe(
				copied(run({}, ['--closed'])).replaceAll(/\/\S+?\/source/g, c.at('source')),
			);
			c.engineWrites(c.text('off'));
			await c.serves(`${c.text('off')}certificate 1`);
			c.engineWrites(c.text('publication'));
			await c.serves(`${c.text('publication')}certificate 1`);
			// not the generator's: refused, and the certificate renewed meanwhile is served
			c.engineWrites(`${c.text('off')}# not the generator's\n`);
			c.renew('certificate 2');
			await c.serves(`${c.text('publication')}certificate 2`);
			c.engineWrites(c.text('private'));
			await c.serves(`${c.text('private')}certificate 2`);
			c.renew('certificate 3');
			await c.serves(`${c.text('private')}certificate 3`);
		} finally {
			await c.stop();
		}
	}, 60_000);

	test('rules present at start are the ones nginx starts on; a configuration nginx refuses is tried again with nothing changed', async () => {
		const c = await container();
		try {
			c.engineWrites(c.text('publication'));
			expect(c.start()).toEqual({ code: 0, copy: c.text('publication') });
			writeFileSync(c.at('broken'), '');
			c.engineWrites(c.text('private'));
			for (
				let look = 0;
				look < 200 && !readFileSync(c.at('log'), 'utf8').includes('trying again');
				look += 1
			)
				await Bun.sleep(50);
			// the copies nginx refused are not the ones left on disk for its next start
			expect(readFileSync(join(c.at('dest'), 'media_protection.conf'), 'utf8')).toBe(
				c.text('publication'),
			);
			rmSync(c.at('broken'));
			await c.serves(`${c.text('private')}certificate 1`);
		} finally {
			await c.stop();
		}
	}, 60_000);

	test('nginx keeps its previous configuration at the reload: said, never "reloaded", and tried again', async () => {
		const c = await container();
		const log = () => readFileSync(c.at('log'), 'utf8');
		try {
			c.engineWrites(c.text('publication'));
			expect(c.start().code).toBe(0);
			writeFileSync(c.at('refuses'), '');
			c.renew('certificate 2');
			for (let look = 0; look < 400 && !log().includes('trying again'); look += 1)
				await Bun.sleep(50);
			expect(log()).toContain('nginx KEPT ITS PREVIOUS CONFIGURATION');
			expect(log()).toContain('trying again');
			expect(log()).not.toContain('nginx reloaded with');
			rmSync(c.at('refuses'));
			await c.serves(`${c.text('publication')}certificate 2`);
			for (let look = 0; look < 100 && !log().includes('nginx reloaded with'); look += 1)
				await Bun.sleep(50);
			expect(log()).toContain('nginx reloaded with');
		} finally {
			await c.stop();
		}
	}, 60_000);
});
