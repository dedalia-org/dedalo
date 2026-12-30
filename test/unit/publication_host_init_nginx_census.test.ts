/**
 * INIT READS EVERY NGINX FILE DÉDALO WRITES (publication-host provision init, C7 S3 F1).
 *
 * `provision init` reads the host's whole nginx configuration (`nginx -T`) with its own lexer
 * (publication/host_agent/src/provision/init/parse/nginx.ts). Measured 2026-11-30 on a one-machine
 * nginx host: it could not read `${dd_s}_${dd_i}` — a line the work system's media rules and the
 * agent's own pushed rules both carry — so the first run died before any question and, after
 * First use, every later run died on the agent's own file.
 *
 * So the lexer is held against WHAT DÉDALO ITSELF WRITES, as a census:
 *   1. THE SOURCE CENSUS. Every source file that holds an nginx directive in a string literal
 *      (SIGNATURE) is either a PRODUCER — it names how to obtain its real output here — or an
 *      EXEMPTION with its reason. A new renderer is red until it is listed, so its output is
 *      parsed from the day it exists; a listed file that no longer writes nginx is red too.
 *   2. Every producer's output parses, and the whole text is accounted for: the words the lexer
 *      returns are found, in order, in the text (a lexer that swallows or invents text is red).
 *   3. THE FILE CENSUS. Every nginx file committed to the repository (`git ls-files`) parses.
 *   4. Under a REAL nginx, when one is installed: each producer's output that is a whole http{}
 *      or server{} fragment is not asked of nginx here (publication_host_nginx_map_syntax and the
 *      installer's own gates do that); what this gate adds is the lexer's edge cases, each with the
 *      verdict nginx itself gives (`nginx -t`), so "as nginx reads it" is measured, not recalled.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	type NginxDirective,
	parseNginx,
	tokenizeNginx,
} from '../../publication/host_agent/src/provision/init/parse/nginx.ts';
import { insertNginxReference } from '../../publication/host_agent/src/provision/init/web_edit.ts';
import { derive } from '../../publication/host_agent/src/provision/layout.ts';
import { RENDERERS as AGENT_RENDERERS } from '../../publication/host_agent/src/provision/plan.ts';
import { PENDING_FACTS } from '../../publication/host_agent/src/provision/render/types.ts';
import {
	contributionOf,
	envelopePcre,
	isMapRefusal,
	parseNginxMap,
} from '../../publication/host_agent/src/rules/directives.ts';
import { renderHostMap } from '../../publication/host_agent/src/rules/host_map.ts';
import { derive as deriveSites } from '../../publication/site_builder/src/provision/layout.ts';
import { nginxRenderer as siteBuilderNginx } from '../../publication/site_builder/src/provision/render/nginx.ts';
import { sh } from '../../scripts/lib/web_server_harness.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { renderStackNginx } from '../../src/core/install/host/stack/files.ts';
import { DEFAULT_BODY_CAPS } from '../../src/core/install/host/web/body_limits.ts';
import { renderNginxCatchAll } from '../../src/core/install/host/web/catch_all.ts';
import {
	mapInclude,
	productionMediaRules,
	renderNginxSite,
} from '../../src/core/install/host/web/nginx.ts';
import type { SiteInput } from '../../src/core/install/host/web/site.ts';
import type { InstallAnswers } from '../../src/core/install/install_plan.ts';
import { buildNginxConf, buildNginxMap } from '../../src/core/media/protection.ts';
import { buildPublicationHostNginxConf } from '../../src/core/media/publication_host_rules.ts';
import { stackPlanCtx } from '../helpers/install_host_scratch.ts';
import { PINNED_IDENTITY, pinInstallerIdentity } from '../helpers/installer_identity.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

// The docker stack's plan is refused on a development identity (it has no image): pin a stable one.
pinInstallerIdentity(PINNED_IDENTITY.stable);

/* ── the fixtures the producers render from ───────────────────────────────────────── */

const QUALITIES = ['image/thumb', 'image/1.5MB', 'av/404'];

function siteInput(overrides: Partial<InstallAnswers> = {}): SiteInput {
	const answers = {
		instance: 'museo',
		install_dir: '/home/ded_museo',
		service_user: 'ded_museo',
		service_group: 'ded_museo',
		media_path: '/srv/dedalo/museo/dedalo/media',
		unix_socket: '/run/dedalo-museo/dedalo_ts.sock',
		backup_dir: '/var/backups/dedalo/museo',
		backup_site_builder: false,
		server_name: 'dedalo.museum.test',
		http_port: '80',
		https_port: '443',
		media_access_mode: 'publication',
		tls_mode: 'letsencrypt',
		tls_extra_names: '',
		...overrides,
	} as InstallAnswers;
	return {
		paths: instancePaths(answers, '1.4.5', 'ded_museo'),
		answers,
		stamp: '# dedalo-install museo census',
		cert: { fullchain: '/etc/ssl/dedalo/fullchain.pem', key: '/etc/ssl/dedalo/privkey.pem' },
		acme: true,
		logDir: '/var/log/nginx',
		mediaRules: productionMediaRules('museo'),
		bodyCaps: DEFAULT_BODY_CAPS,
	};
}

function agentLayout(apis: 'both' | 'v2') {
	return derive({
		instance: 'census',
		listen: { kind: 'tls', host: '10.8.0.2', port: 7443 },
		agent_user: 'dedalo-pubhost',
		agent_dir: '/opt/dedalo_publication_host/host_agent',
		web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' },
		...(apis === 'both'
			? { v1: { user: 'dedalo-api-v1' }, php_bin: '/usr/bin/php', fpm: { version: '8.4' } }
			: {}),
		state_root: '/srv/dedalo_publication_host/census',
		media: { mode: 'shared', root: '/srv/dedalo/museo/dedalo/media' },
		bun_bin: '/usr/local/bin/bun',
		v2: {
			unit: 'dedalo-publication-api-v2-census',
			user: 'dedalo-api-v2',
			group: 'dedalo-api-v2',
			health_url: 'http://localhost/health',
		},
	} as never);
}

/** Every nginx file the agent's provisioner renders for a layout: its registry, not a list of names. */
function agentNginxArtifacts(apis: 'both' | 'v2'): string[] {
	const layout = agentLayout(apis);
	return AGENT_RENDERERS.filter((renderer) => renderer.appliesTo?.(layout) ?? true)
		.flatMap((renderer) => renderer.render(layout, PENDING_FACTS))
		.filter((artifact) => /nginx/.test(artifact.kind) || /nginx/.test(artifact.path))
		.map((artifact) => artifact.body);
}

function hostMaps(): string[] {
	const one = (instance: string, mediaDir?: string) => {
		let text = buildNginxMap();
		const parsed = parseNginxMap(text);
		if (isMapRefusal(parsed)) throw new Error(parsed.why);
		if (mediaDir !== undefined)
			text = text.replaceAll(parsed.envelopes[0] as string, envelopePcre(mediaDir, 'image'));
		const again = parseNginxMap(text);
		if (isMapRefusal(again)) throw new Error(again.why);
		const made = contributionOf(again, instance);
		if (typeof made === 'string') throw new Error(made);
		return made;
	};
	return [
		renderHostMap([one('alpha')]).text,
		renderHostMap([one('alpha'), one('beta', 'media_beta')]).text,
	];
}

function siteBuilderVhosts(): string[] {
	const manifest = {
		instance: 'gate',
		description: 'The gate instance',
		engine: {
			private_dir: '/srv/dedalo/gate/private',
			group: 'dedalo-gate',
			checkout_dir: '/srv/dedalo/gate/master_dedalo',
			bun_bin: '/srv/dedalo/gate/.bun/bin/bun',
		},
		web: { server: 'nginx', group: 'www-data' },
		publication_api: {
			url: 'http://127.0.0.1:3100/publication/server_api/v2',
			// the pages' own address: the loopback `url` is refused for a visitor (public_api_url.ts)
			public_url: 'http://data.example.org/publication/server_api/v2',
		},
		sites: [
			{ slug: 'one', domain: 'one.example.org' },
			{ slug: 'two', domain: 'two.example.net' },
		],
		serving: {
			preprod: { enabled: true, auth: { mode: 'htpasswd', realm: 'Gate preprod' } },
			prod: { tls: { mode: 'none' } },
		},
		agent: { driver: 'claude_code' },
	} as never;
	return siteBuilderNginx.render(deriveSites(manifest), manifest).map((artifact) => artifact.body);
}

const VHOST = 'server {\n\tlisten 443 ssl;\n\tserver_name museum.test;\n\troot /srv/www;\n}\n';

/**
 * THE PRODUCERS: source file → the nginx texts it writes, obtained from its own code.
 * (A file that only passes another producer's text on is an exemption, below.)
 */
const PRODUCERS: Readonly<Record<string, () => string[]>> = {
	// The work system's media gate (server scope, every mode) and its http-scope map.
	'src/core/media/protection.ts': () => [
		buildNginxConf('publication', QUALITIES),
		buildNginxConf('private', QUALITIES),
		buildNginxConf('off', QUALITIES),
		buildNginxMap(),
	],
	// What the work system pushes to a publication host (the agent stores it as its rules file).
	'src/core/media/publication_host_rules.ts': () => [
		buildPublicationHostNginxConf({ root: '/srv/dedalo/museo/dedalo/media', qualities: QUALITIES }),
		buildPublicationHostNginxConf({ root: '/mnt/dedalo_media', qualities: ['image/thumb'] }),
	],
	// The Production installer's site (both stages, the gate on and off) and its map include.
	'src/core/install/host/web/nginx.ts': () => [
		renderNginxSite(siteInput()),
		renderNginxSite({ ...siteInput(), cert: null }),
		renderNginxSite(siteInput({ media_access_mode: 'false' } as never)),
		mapInclude('museo'),
	],
	'src/core/install/host/web/catch_all.ts': () => [
		renderNginxCatchAll(),
		renderNginxCatchAll([
			{
				address: '192.0.2.10',
				instance: 'museo',
				fullchain: '/etc/ssl/dedalo/fullchain.pem',
				key: '/etc/ssl/dedalo/privkey.pem',
			},
			{
				address: '2001:db8::10',
				instance: 'otro',
				fullchain: '/etc/ssl/otro/fullchain.pem',
				key: '/etc/ssl/otro/privkey.pem',
			},
		]),
	],
	'src/core/install/host/stack/files.ts': () => [
		renderStackNginx(
			stackPlanCtx({
				route: 'docker',
				entity: 'museo',
				server_name: 'dedalo.example.org',
				tls_mode: 'local_ca',
			}),
		),
	],
	// The agent's provisioner: its web include (v1+v2 and v2 only) and the host map's include.
	'publication/host_agent/src/provision/render/web_include.ts': () => [
		...agentNginxArtifacts('both'),
		...agentNginxArtifacts('v2'),
	],
	'publication/host_agent/src/provision/render/nginx_map_include.ts': () =>
		agentNginxArtifacts('v2'),
	// Root's host-wide map (one contribution, and two with different envelopes).
	'publication/host_agent/src/rules/host_map.ts': hostMaps,
	// The two lines init adds to the site's own server block.
	'publication/host_agent/src/provision/init/web_edit.ts': () => [
		insertNginxReference(VHOST, 'census', '/etc/dedalo_publication_host/census/web.nginx.conf'),
	],
	'publication/site_builder/src/provision/render/nginx.ts': siteBuilderVhosts,
};

/** Files the signature finds that write no nginx file: why. */
const EXEMPT: Readonly<Record<string, string>> = {
	'publication/host_agent/src/provision/render/polkit.ts':
		'a polkit rule is JavaScript: its `return …;` lines are not nginx',
	'publication/site_builder/src/provision/render/agent_authorization.ts':
		'a polkit rule is JavaScript: its `return …;` lines are not nginx',
	'publication/host_agent/src/provision/init/parse/nginx.ts':
		'the lexer itself: nginx lines quoted in its comments',
	'publication/host_agent/src/provision/init/observe.ts':
		'reads nginx; the one line is quoted in a comment',
	'publication/host_agent/src/provision/init/types.ts':
		'reads nginx; the one line is quoted in a comment',
	'publication/host_agent/src/provision/init/compare.ts':
		'prints the include line an operator adds by hand; the same line web_edit.ts writes (a producer)',
	'publication/host_agent/src/rules/directives.ts':
		"the map's grammar and its pinned lines: host_map.ts renders them (a producer)",
	'src/config/php_defines.ts': 'a PHP `define(...)` reader: the literal is PHP, not nginx',
	'src/config/v6_config_migration.ts':
		'reads a v6 PHP configuration: the PHP `include` is quoted in a comment',
	'src/core/install/host/web/body_limits.ts':
		"the body-limit lines' derivation: nginx.ts and stack/files.ts render them (producers)",
};

/* ── 1. the source census ─────────────────────────────────────────────────────────── */

/** An nginx directive line, or a `map` opener, inside a string literal of a TypeScript source. */
const SIGNATURE =
	/['"`](?:\\t|[\t ])*(?:(?:add_header|proxy_pass|proxy_set_header|include|return|listen|server_name|fastcgi_pass|try_files|alias|rewrite|set|error_page|internal|deny|root|expires|open_file_cache|default_type)\b[^'"`\n]*;['"`]|map [^'"`\n]*\{['"`])/;

/** Where Dédalo's shipped code lives (tests, drills and docs are not what a host is written from). */
const SOURCE_ROOTS = ['src', 'publication', 'tools', 'install', 'deploy'];

function tracked(...pathspecs: string[]): string[] {
	const result = Bun.spawnSync(['git', '-C', REPO_ROOT, 'ls-files', '-z', '--', ...pathspecs]);
	if (result.exitCode !== 0) throw new Error(`git ls-files failed: ${result.stderr.toString()}`);
	return result.stdout.toString().split('\0').filter(Boolean);
}

function signatureFiles(): string[] {
	return tracked(...SOURCE_ROOTS.map((root) => `${root}/**/*.ts`))
		.filter((file) => !/(^|\/)tests?\//.test(file) && !file.endsWith('.test.ts'))
		.filter((file) => SIGNATURE.test(readFileSync(join(REPO_ROOT, file), 'utf8')))
		.sort();
}

/* ── 2. what "parses" means ───────────────────────────────────────────────────────── */

/**
 * The file reads as nginx would: a directive tree (balanced, every directive ended), and every
 * plain word the lexer returns stands, verbatim, on the line the lexer reports — so nothing was
 * swallowed into a neighbour, cut in two or moved. Returns the number of directives.
 */
function parsesWhole(text: string, name: string): number {
	const tree = parseNginx(text, name);
	const lines = text.split('\n');
	for (const token of tokenizeNginx(text)) {
		// A quoted or escaped word is not verbatim in the text; a multi-line one has no single line.
		if (token.kind !== 'word' || /["'\\\s]/.test(token.value)) continue;
		if (!(lines[token.line - 1] ?? '').includes(token.value))
			throw new Error(`${name}:${token.line}: the word '${token.value}' is not on that line`);
	}
	const count = (directives: readonly NginxDirective[]): number =>
		directives.reduce((sum, directive) => sum + 1 + count(directive.block ?? []), 0);
	return count(tree);
}

describe('the source census: every file that writes nginx is parsed here', () => {
	test('the files holding an nginx directive literal are exactly the producers and the exemptions', () => {
		const found = signatureFiles();
		const listed = [...Object.keys(PRODUCERS), ...Object.keys(EXEMPT)].sort();
		// A new renderer: add it to PRODUCERS with how to obtain its output (or to EXEMPT, with why).
		expect(found.filter((file) => !listed.includes(file))).toEqual([]);
		// A listed file that no longer writes nginx: remove it.
		expect(listed.filter((file) => !found.includes(file))).toEqual([]);
		expect(Object.keys(PRODUCERS).filter((file) => file in EXEMPT)).toEqual([]);
	});

	for (const [file, produce] of Object.entries(PRODUCERS)) {
		test(`${file}: every text it writes reads as nginx reads it`, () => {
			const texts = produce();
			expect(texts.length).toBeGreaterThan(0);
			for (const [index, text] of texts.entries()) {
				expect(text.length).toBeGreaterThan(0);
				expect(parsesWhole(text, `${file}#${index}`)).toBeGreaterThan(0);
			}
		});
	}

	test('the line init died on is among them: `${dd_s}_${dd_i}` in the work rules AND the pushed rules', () => {
		const braces = (text: string) =>
			tokenizeNginx(text)
				.filter((token) => token.kind === 'word' && token.value.includes('${dd_s}_${dd_i}'))
				.map((token) => token.value);
		const work = braces(buildNginxConf('publication', QUALITIES));
		const pushed = braces(
			buildPublicationHostNginxConf({
				root: '/srv/dedalo/museo/dedalo/media',
				qualities: QUALITIES,
			}),
		);
		expect(work.length).toBeGreaterThan(0);
		expect(pushed.length).toBeGreaterThan(0);
		for (const word of [...work, ...pushed])
			expect(word).toMatch(/\/pub\/\$\{dd_s\}_\$\{dd_i\}\)?$/);
	});
});

describe('the file census: every nginx file in the repository parses', () => {
	/** nginx's own files: named for it, or below a directory named `nginx` (never a test fixture). */
	const files = tracked('*.conf', '*.conf.tpl').filter(
		(file) =>
			(/nginx[^/]*$/.test(file) || /(^|\/)nginx\//.test(file)) &&
			!file.startsWith('test/') &&
			!/\/tests\/fixtures\//.test(file),
	);

	test('there are such files (the pathspec still finds them)', () => {
		expect(files).toContain('deploy/nginx.conf');
		expect(files.length).toBeGreaterThanOrEqual(5);
	});

	for (const file of files) {
		test(file, () => {
			expect(parsesWhole(readFileSync(join(REPO_ROOT, file), 'utf8'), file)).toBeGreaterThan(0);
		});
	}
});

/* ── 4. the lexer's rules, each with nginx's own verdict ──────────────────────────── */

const NGINX =
	Bun.which('nginx') ??
	(Bun.which('nginx', { PATH: '/usr/sbin:/usr/local/sbin:/opt/homebrew/bin' }) as string | null);

/** `body` inside one server block; what init's lexer must say when nginx accepts / refuses it. */
const EDGE_CASES: readonly (readonly [string, 'accepted' | 'refused'])[] = [
	['if (-f /srv/x/${host}_${uri}) { return 204; }', 'accepted'],
	['set $a ${host}x${uri}; return 200 "${a}";', 'accepted'],
	['set $a b}c; return 200 $a;', 'accepted'],
	['set $a d#e;', 'accepted'],
	["set $a it's;", 'accepted'],
	['set $a x\\{y\\;z;', 'accepted'],
	['if ($host = "b") { }', 'accepted'],
	['location ~ "^/x{2}/(?<h>[a-f0-9]{128})$" { }', 'accepted'],
	['location ~* \\.(png|jpe?g)$ { }', 'accepted'],
	['set $a "two\nlines";', 'accepted'],
	// Refused by nginx: the lexer says so at the same place (a throw) or hands the parser the
	// same broken shape (a block where a `;` was due).
	['set $a "b"c;', 'refused'],
	['location ~ ^/x{2} { }', 'refused'],
	['set $a $b{ }', 'refused'],
	['set $a \\${ }', 'refused'],
];

describe("the lexer's rules against nginx itself", () => {
	const dir = mkdtempSync(join(tmpdir(), 'zz-init-nginx-lexer-'));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	// A non-root `nginx -t` (the CI image's uid 1001) still creates the compiled-in temp dirs
	// (/var/lib/nginx/body …) and fails on EACCES before any verdict on the body: every case read
	// "refused". Each temp path in the scratch dir keeps the verdict about the body alone.
	const TEMP_PATHS = (root: string): string =>
		['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi']
			.map((kind) => `\t${kind}_temp_path ${root}/${kind}_temp;\n`)
			.join('');
	const nginxSays = (body: string): 'accepted' | 'refused' => {
		const path = join(dir, 'case.conf');
		writeFileSync(
			path,
			`pid ${dir}/nginx.pid;\nerror_log ${dir}/error.log;\nevents {}\nhttp {\n\taccess_log off;\n${TEMP_PATHS(dir)}\tserver {\n\t\tlisten 127.0.0.1:18990;\n\t\t${body}\n\t}\n}\n`,
		);
		return sh([NGINX as string, '-t', '-p', dir, '-c', path]).code === 0 ? 'accepted' : 'refused';
	};
	/** init's reading: a tree whose directives are all nginx's shape (a block only where nginx allows one). */
	const initSays = (body: string): 'accepted' | 'refused' => {
		try {
			const tree = parseNginx(`server {\n${body}\n}\n`, '/case');
			const inner = tree[0]?.block ?? [];
			// `set` never takes a block, and no directive is named by a quantifier's tail.
			const broken = inner.some(
				(directive) =>
					(directive.name === 'set' && directive.block !== null) ||
					(directive.block ?? []).some((child) => /[{}]/.test(child.name)),
			);
			return broken ? 'refused' : 'accepted';
		} catch {
			return 'refused';
		}
	};

	test('nginx is present (RED on Linux when missing)', () => {
		if (NGINX === null && process.platform === 'linux')
			throw new Error('nginx is not installed: the lexer cannot be held against it');
		if (NGINX === null)
			console.warn('[init_nginx_census] nginx not installed here: only the recorded verdicts run');
	});

	for (const [body, verdict] of EDGE_CASES) {
		test(`${verdict}: ${JSON.stringify(body)}`, () => {
			expect(initSays(body)).toBe(verdict);
			if (NGINX !== null) expect(nginxSays(body)).toBe(verdict);
		});
	}
});
