/**
 * DOCS: THE HAND INSTALL CANNOT DISAGREE WITH THE INSTALLER (2026-10-12).
 *
 * `docs/install/manual_install.md` ("Install by hand") is the human version of
 * the Production route's Review screen: one section per host step, in run
 * order, with the commands that step runs and — what the Review shows only as
 * a path and a digest — every file it writes, in full. Its value is that it
 * says exactly what the installer does; the day a host step is added or a
 * render changes and the page does not follow, it becomes a second, wrong
 * install procedure that real operators type into real servers. So:
 *
 *  1. EVERY HOST STEP HAS ITS HAND SECTION, AND BOTH PAGES POINT AT EACH OTHER.
 *     The ids come from `PRODUCTION_HOST_STEP_IDS` (the installer's own run
 *     order — never a list here): each has exactly ONE `{#manual-<id>}` heading
 *     in the manual, that section links its `### \`<id>\`` section of
 *     `docs/install/production.md` by the slug that heading renders to, and
 *     that production section links back to `manual_install.md#manual-<id>`.
 *     The manual's step sections are in the run order, and no section names a
 *     step that no longer exists.
 *  2. EVERY FILE THE PAGE PRINTS IS THE RENDER. The drop-ins, the nginx and
 *     Apache sites (stage 1 and full) and the media map include are produced HERE
 *     by the installer's own renderers (systemd/render.ts, web/nginx.ts,
 *     web/apache.ts) — and nginx's host-wide catch-all site (web/catch_all.ts) — over the page's `@@NAME@@` placeholders and must appear in
 *     the page byte for byte; the template and root-run-script lists, the
 *     per-OS package lists and binary directories equal the code's tables; the
 *     host-registry block carries exactly the registry entry's keys.
 *  3. Every `manual_install.md#…` link in production.md resolves to an anchor
 *     the manual defines (explicit `{#id}` or a heading slug).
 *
 *  4. THE PAGE'S OWN `render` GIVES THE INSTALLER'S BYTES FOR A REAL NAME
 *     (campaign 3 review, 2026-10-13). The `@@…@@` comparison above cannot see a
 *     value transform: the Apache name guard matches `Host` against the name AS
 *     A REGULAR EXPRESSION, escaped by the installer (`dedalo\.example\.org`),
 *     while a plain `@@SERVER_NAME@@` substitution would leave the dots
 *     unescaped (any character). So the page prints the guard with its own
 *     placeholder `@@SERVER_NAME_RE@@`, and this leg runs the page's `render`
 *     function (bash) over its Apache sites with a DOTTED name: the result must
 *     equal the installer's render for that name.
 *
 *  5. THE PAGE'S HOST CHECKS LEAVE ITS VARIABLES ALONE (campaign 3b N5). The page
 *     runs in ONE root shell holding `NAME` (the public address); a host check
 *     that SOURCES `/etc/os-release` there overwrites it with the distribution's
 *     name (`Ubuntu`), and every later render serves the wrong name. Each
 *     os-release line is run in a bash shell holding NAME, over a planted
 *     os-release: it must print the OS and leave NAME (and no ID) behind.
 *
 *  7. THE UNIT LOOP NEVER WRITES AN EMPTY TEMPLATE (campaign 3c D26). The page's
 *     host_units loop, run in bash with its directory pointed into a scratch
 *     dir: without `render` it writes nothing and says STOP; with it every
 *     template equals the installer's `renderTemplate`, and a re-run finds none
 *     that differs.
 *  8. THE `--status --json` SAMPLE has the keys the engine answers (D27).
 *  9. THE CHECKOUT VARIANT names the version a stamp-less tree reports (D25).
 *
 * Proven red in-file: a fake step id, a removed section, a production section
 * without its link, and a drifted render each make the checker report.
 *
 * DB-FREE, pure renders over two fixed files (the hermetic tier runs it).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { ExecCommand, HostPlanCtx } from '../../src/core/install/host/contract.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { OS_ROWS, osRowById } from '../../src/core/install/host/os_support.ts';
import { localCaCertificate } from '../../src/core/install/host/production/address_claims.ts';
import { webServerClash } from '../../src/core/install/host/production/preflight.ts';
import { publicProbes } from '../../src/core/install/host/production/public_probe.ts';
import {
	modulePath,
	selinuxCommands,
	stagedModulePath,
} from '../../src/core/install/host/production/selinux.ts';
import { siteCommands } from '../../src/core/install/host/production/web.ts';
import type { InstanceEntry } from '../../src/core/install/host/registry.ts';
import {
	instanceDropins,
	instanceManifests,
	ROOT_RUN_SCRIPTS,
	renderTemplate,
	tlsRenewDropin,
	UNIT_TEMPLATES,
} from '../../src/core/install/host/systemd/render.ts';
import { apacheMediaRules, renderApacheSite } from '../../src/core/install/host/web/apache.ts';
import {
	type ApacheBackend,
	BACKEND_PORT_FIRST,
	backendFiles,
	renderApacheBackend,
	renderBackendDropin,
	renderBackendSecret,
	renderFrontendSecret,
} from '../../src/core/install/host/web/apache_backend.ts';
import { DEFAULT_BODY_CAPS } from '../../src/core/install/host/web/body_limits.ts';
import { renderNginxCatchAll } from '../../src/core/install/host/web/catch_all.ts';
import {
	mapInclude,
	NGINX_MAP_INCLUDE,
	productionMediaRules,
	renderNginxSite,
} from '../../src/core/install/host/web/nginx.ts';
import type { SiteInput } from '../../src/core/install/host/web/site.ts';
import {
	answersFromCliArgs,
	buildInstallPlan,
	type InstallAnswers,
	PRODUCTION_HOST_STEP_IDS,
} from '../../src/core/install/install_plan.ts';
import { readReleaseIdentityOf } from '../../src/core/update/build_stamp.ts';
import { DEDALO_DATA_VERSION } from '../../src/core/update/version.ts';
import { docsPages } from '../helpers/docs_corpus.ts';
import { INSTANCE, productionPlanCtx } from '../helpers/install_host_scratch.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const MANUAL = readFileSync(join(REPO_ROOT, 'docs/install/manual_install.md'), 'utf8');
const PRODUCTION = readFileSync(join(REPO_ROOT, 'docs/install/production.md'), 'utf8');

// ── 1. step sections and cross-links ─────────────────────────────────────────

/** Python-Markdown's default toc slug (mkdocs.yml configures none): what a heading's anchor is. */
function slugOf(heading: string): string {
	// NFKD, then ASCII only (Python's `.encode('ascii', 'ignore')`).
	const text = [...heading.replace(/`/g, '').normalize('NFKD')]
		.filter((char) => char.charCodeAt(0) < 128)
		.join('');
	return text
		.replace(/[^\w\s-]/g, '')
		.trim()
		.toLowerCase()
		.replace(/[-\s]+/g, '-');
}

interface Section {
	heading: string;
	anchor: string;
	body: string;
}

/** The sections of `level` (`##`, `###`) — each up to the next heading of that level or higher. */
function sectionsOf(text: string, level: number): Section[] {
	const lines = text.split('\n');
	const sections: Section[] = [];
	let fenced = false;
	let current: { heading: string; lines: string[] } | null = null;
	const close = () => {
		if (current === null) return;
		const explicit = /\s*\{#([^}\s]+)\}\s*$/.exec(current.heading);
		const heading = current.heading.replace(/\s*\{#[^}]*\}\s*$/, '');
		sections.push({
			heading,
			anchor: explicit?.[1] ?? slugOf(heading),
			body: current.lines.join('\n'),
		});
		current = null;
	};
	for (const line of lines) {
		if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
		const match = fenced ? null : /^(#{1,6}) (.*)$/.exec(line);
		if (match !== null && (match[1] as string).length <= level) {
			close();
			if ((match[1] as string).length === level)
				current = { heading: match[2] as string, lines: [] };
			continue;
		}
		current?.lines.push(line);
	}
	close();
	return sections;
}

/** Every anchor a page defines (explicit ids and heading slugs, every level). */
function anchorsOf(text: string): Set<string> {
	const levels = [1, 2, 3, 4, 5, 6];
	return new Set(
		levels.flatMap((level) => sectionsOf(text, level).map((section) => section.anchor)),
	);
}

/** The production section of a step: `### \`<id>\` — …`. */
function productionSection(production: string, id: string): Section[] {
	return sectionsOf(production, 3).filter((section) => section.heading.startsWith(`\`${id}\``));
}

/** Every problem of the step cross-links (empty = green). */
function stepProblems(ids: readonly string[], manual: string, production: string): string[] {
	const problems: string[] = [];
	const manualSteps = sectionsOf(manual, 2).filter((section) =>
		section.anchor.startsWith('manual-'),
	);
	for (const id of ids) {
		const mine = manualSteps.filter((section) => section.anchor === `manual-${id}`);
		const theirs = productionSection(production, id);
		if (mine.length !== 1) {
			problems.push(`manual_install.md has ${mine.length} sections {#manual-${id}} (exactly 1)`);
			continue;
		}
		if (theirs.length !== 1) {
			problems.push(`production.md has ${theirs.length} sections \`${id}\` (exactly 1)`);
			continue;
		}
		const target = `production.md#${(theirs[0] as Section).anchor}`;
		if (!(mine[0] as Section).body.includes(`(${target})`))
			problems.push(`manual_install.md#manual-${id} does not link ${target}`);
		if (!(theirs[0] as Section).body.includes(`(manual_install.md#manual-${id})`))
			problems.push(`production.md \`${id}\` does not link manual_install.md#manual-${id}`);
	}
	const order = manualSteps.map((section) => section.anchor.slice('manual-'.length));
	for (const extra of order.filter((id) => !ids.includes(id)))
		problems.push(`manual_install.md#manual-${extra} names no production host step`);
	const known = order.filter((id) => ids.includes(id));
	if (known.join(' ') !== ids.filter((id) => known.includes(id)).join(' '))
		problems.push(`manual_install.md's step sections are not in run order: ${known.join(', ')}`);
	return problems;
}

/** `manual_install.md#x` links in `production` that the manual does not define. */
function deadAnchors(manual: string, production: string): string[] {
	const anchors = anchorsOf(manual);
	return [...production.matchAll(/\(manual_install\.md#([^)\s]+)\)/g)]
		.map((match) => match[1] as string)
		.filter((anchor) => !anchors.has(anchor));
}

// ── 2. the files the page prints ─────────────────────────────────────────────

/** The answers a render needs, as the page's placeholders (the page's defaults: ports, media root). */
function placeholderAnswers(overrides: Partial<InstallAnswers> = {}): InstallAnswers {
	return {
		instance: '@@INSTANCE@@',
		install_dir: '@@DIR@@',
		service_user: '@@USER@@',
		service_group: '@@GROUP@@',
		media_path: '/srv/dedalo/@@INSTANCE@@/dedalo/media',
		unix_socket: '/run/dedalo-@@INSTANCE@@/dedalo_ts.sock',
		backup_dir: '@@BACKUP_DIR@@',
		backup_site_builder: false,
		server_name: '@@SERVER_NAME@@',
		http_port: '80',
		https_port: '443',
		media_access_mode: 'publication',
		tls_mode: 'letsencrypt',
		tls_extra_names: '',
		...overrides,
	} as InstallAnswers;
}

/** THE stamp the page's files carry (the installer's stamp shape: `# dedalo-install <i> `). */
const MANUAL_STAMP = '# dedalo-install @@INSTANCE@@ manual';

/** Every file the page prints, rendered by the installer's own code: name → text (no final newline). */
function renderedBlocks(): Map<string, string> {
	const answers = placeholderAnswers();
	const paths = instancePaths(answers, '@@PIN@@', '@@GROUP@@');
	// The page's @@PG_BIN@@ stands for the row's PostgreSQL 18 binary directory.
	const row = { ...(OS_ROWS[0] as (typeof OS_ROWS)[number]), pgBinDir: '@@PG_BIN@@' };
	const blocks = new Map<string, string>();
	for (const dropin of instanceDropins(paths, row, answers, MANUAL_STAMP, DEFAULT_BODY_CAPS)) {
		const unit = /system\/([a-z-]+)@/.exec(dropin.path)?.[1] ?? dropin.path;
		blocks.set(`drop-in ${unit}`, dropin.content);
	}
	// The writable-roots manifest beside the server drop-in (C32): the page prints it too.
	for (const manifest of instanceManifests(paths, answers, MANUAL_STAMP)) {
		blocks.set('writable-roots manifest', manifest.content);
	}
	// The local CA's renewal drop-in (host_tls writes it, local_ca only); the page fills
	// the web server's unit from $WEBSVC.
	blocks.set('drop-in dedalo-tls-renew', tlsRenewDropin(paths, '@@WEB_SERVICE@@', MANUAL_STAMP));
	const cert = {
		fullchain: '/etc/letsencrypt/live/dedalo-@@INSTANCE@@/fullchain.pem',
		key: '/etc/letsencrypt/live/dedalo-@@INSTANCE@@/privkey.pem',
	};
	const nginxSite = (stage: SiteInput['cert']): SiteInput => ({
		paths,
		answers,
		stamp: MANUAL_STAMP,
		cert: stage,
		acme: true,
		logDir: '@@LOG_DIR@@',
		mediaRules: productionMediaRules('@@INSTANCE@@'),
		bodyCaps: DEFAULT_BODY_CAPS,
	});
	const apacheSite = (stage: SiteInput['cert']): SiteInput => ({
		...nginxSite(stage),
		mediaRules: PAGE_APACHE_RULES,
	});
	blocks.set('nginx stage 1', renderNginxSite(nginxSite(null)));
	blocks.set('nginx full site', renderNginxSite(nginxSite(cert)));
	blocks.set('Apache stage 1', apachePageForm(renderApacheSite(apacheSite(null), PAGE_BACKEND)));
	blocks.set('Apache full site', apachePageForm(renderApacheSite(apacheSite(cert), PAGE_BACKEND)));
	// Owner ruling E4: the instance's own Apache backend, its unit's drop-in, the secret includes.
	blocks.set(
		'Apache backend',
		backendPageForm(renderApacheBackend(apacheSite(cert), PAGE_BACKEND)),
	);
	blocks.set(
		'drop-in dedalo-web',
		renderBackendDropin(MANUAL_STAMP, PAGE_BACKEND, '@@GROUP@@', '@@HTTPD@@').replace(
			`tcp:${PAGE_PORT}\n`,
			'tcp:@@BACKEND_PORT@@\n',
		),
	);
	blocks.set('backend secret, host side', secretPageForm(renderFrontendSecret(PAGE_SECRET)));
	blocks.set('backend secret, backend side', secretPageForm(renderBackendSecret(PAGE_SECRET)));
	blocks.set('nginx media map include', mapInclude('@@INSTANCE@@'));
	// nginx's host-wide catch-all (campaign 3 C3-30).
	blocks.set('nginx catch-all', renderNginxCatchAll());
	return new Map([...blocks].map(([name, text]) => [name, text.replace(/\n$/, '')]));
}

/** The Apache files the page prints name the system's rules dir through `@@RULES_DIR@@` ($RULES). */
const PAGE_APACHE_RULES = apacheMediaRules('@@RULES_DIR@@');

/** The port the page form renders with, then replaced by `@@BACKEND_PORT@@` ($BPORT). */
const PAGE_PORT = BACKEND_PORT_FIRST;

/** The instance's own backend as the page prints it (owner ruling E4): every system value a placeholder. */
const PAGE_BACKEND: ApacheBackend = {
	instance: '@@INSTANCE@@',
	port: PAGE_PORT,
	files: backendFiles('@@RULES_DIR@@'),
	dir: '@@RULES_DIR@@',
	moduleDir: '@@MODULE_DIR@@',
};

/** The page form of a render naming the backend's port: `@@BACKEND_PORT@@` (and nothing else is that number). */
function backendPageForm(text: string): string {
	const out = text.replaceAll(`127.0.0.1:${PAGE_PORT}`, '127.0.0.1:@@BACKEND_PORT@@');
	if (new RegExp(`\\b${PAGE_PORT}\\b`).test(out))
		throw new Error('the backend port appears unplaced');
	return apachePageForm(out);
}

/** A sample secret, and the page's placeholder for it (filled by the page's `secret`, never by `render`). */
const PAGE_SECRET = 'ab'.repeat(32);
function secretPageForm(text: string): string {
	return text.replaceAll(PAGE_SECRET, '@@SECRET@@');
}

/** A production site for both access modes (RCY-058: the mode never changes the site). */
function sitesForModes(render: (input: SiteInput) => string, mediaRules: SiteInput['mediaRules']) {
	return (['publication', 'private', 'false'] as const).map((mode) => {
		const answers = placeholderAnswers({ media_access_mode: mode });
		return render({
			paths: instancePaths(answers, '@@PIN@@', '@@GROUP@@'),
			answers,
			stamp: MANUAL_STAMP,
			cert: null,
			acme: true,
			logDir: '@@LOG_DIR@@',
			mediaRules,
			bodyCaps: DEFAULT_BODY_CAPS,
		});
	});
}

/** The installer's Apache site over the placeholders, for a real `name` (leg 4). */
function renderApacheSiteFor(stage: 'cert' | null, name: string): string {
	const answers = placeholderAnswers({ server_name: name });
	const paths = instancePaths(answers, '@@PIN@@', '@@GROUP@@');
	return renderApacheSite(
		{
			paths,
			answers,
			stamp: MANUAL_STAMP,
			cert:
				stage === null
					? null
					: {
							fullchain: '/etc/letsencrypt/live/dedalo-@@INSTANCE@@/fullchain.pem',
							key: '/etc/letsencrypt/live/dedalo-@@INSTANCE@@/privkey.pem',
						},
			acme: true,
			logDir: '@@LOG_DIR@@',
			mediaRules: PAGE_APACHE_RULES,
			bodyCaps: DEFAULT_BODY_CAPS,
		},
		PAGE_BACKEND,
	).replaceAll(`127.0.0.1:${PAGE_PORT}`, '127.0.0.1:@@BACKEND_PORT@@');
}

/** The installer's Apache backend over the placeholders, for a real `name` (leg 4). */
function renderApacheBackendFor(name: string): string {
	const answers = placeholderAnswers({ server_name: name });
	return renderApacheBackend(
		{
			paths: instancePaths(answers, '@@PIN@@', '@@GROUP@@'),
			answers,
			stamp: MANUAL_STAMP,
			cert: null,
			acme: true,
			logDir: '@@LOG_DIR@@',
			mediaRules: PAGE_APACHE_RULES,
			bodyCaps: DEFAULT_BODY_CAPS,
		},
		PAGE_BACKEND,
	).replaceAll(`127.0.0.1:${PAGE_PORT}`, '127.0.0.1:@@BACKEND_PORT@@');
}

/** One of the page's "Two variations of these files" bullets, by its bold title. */
function variation(title: string): string {
	const bullet = MANUAL.split('\n').find((line) => line.startsWith(`- **${title}**`));
	if (bullet === undefined) throw new Error(`no variation '${title}'`);
	return bullet;
}

/** The two Apache sites for other answers, in the page's form. */
function apachePageSites(overrides: Partial<InstallAnswers>, acme: boolean): string[] {
	const answers = placeholderAnswers(overrides);
	const cert = { fullchain: '<fullchain>', key: '<key>' };
	return [null, cert].map((stage) =>
		apachePageForm(
			renderApacheSite(
				{
					paths: instancePaths(answers, '@@PIN@@', '@@GROUP@@'),
					answers,
					stamp: MANUAL_STAMP,
					cert: stage,
					acme,
					logDir: '@@LOG_DIR@@',
					mediaRules: PAGE_APACHE_RULES,
					bodyCaps: DEFAULT_BODY_CAPS,
				},
				PAGE_BACKEND,
			),
		),
	);
}

/** The page form of an Apache render over the placeholders: the name guard carries `@@SERVER_NAME_RE@@` (leg 4 proves it), the backend port `@@BACKEND_PORT@@`. */
function apachePageForm(text: string): string {
	return text
		.replaceAll(
			'RewriteCond %{HTTP_HOST} !^@@SERVER_NAME@@(',
			'RewriteCond %{HTTP_HOST} !^@@SERVER_NAME_RE@@(',
		)
		.replaceAll(`127.0.0.1:${PAGE_PORT}`, '127.0.0.1:@@BACKEND_PORT@@');
}

/** The page's own `render` shell function, as printed. */
function pageRenderFunction(manual: string): string | null {
	return /^render\(\) \{\n[\s\S]*?\n\}$/m.exec(manual)?.[0] ?? null;
}

/**
 * Run the page's `render` over `text` with every variable set to its OWN
 * placeholder (identity) except NAME, the dotted name.
 */
function pageRender(manual: string, text: string, name: string): string {
	const identity: Record<string, string> = {
		I: '@@INSTANCE@@',
		U: '@@USER@@',
		G: '@@GROUP@@',
		DIR: '@@DIR@@',
		BACKUP_DIR: '@@BACKUP_DIR@@',
		PIN: '@@PIN@@',
		PGBIN: '@@PG_BIN@@',
		PGSVC: '@@PG_SERVICE@@',
		WEBLOG: '@@LOG_DIR@@',
		SELINUX_MODULE: '@@SELINUX_MODULE@@',
		BPORT: '@@BACKEND_PORT@@',
		HTTPD: '@@HTTPD@@',
		MODDIR: '@@MODULE_DIR@@',
		RULES: '@@RULES_DIR@@',
		NAME: name,
	};
	const script = `${pageRenderFunction(manual) ?? 'render() { exit 3; }'}\nrender`;
	const run = Bun.spawnSync(['bash', '-c', script], {
		stdin: new TextEncoder().encode(text),
		env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...identity },
	});
	return run.stdout.toString();
}

/** The blocks of `blocks` the page does not print verbatim. */
function missingBlocks(manual: string, blocks: Map<string, string>): string[] {
	return [...blocks].filter(([, text]) => !manual.includes(text)).map(([name]) => name);
}

/** The literal lines the page must carry for the code's tables. */
function tableLines(): Map<string, string> {
	const lines = new Map<string, string>([
		['the unit templates', `for unit in ${UNIT_TEMPLATES.join(' ')}; do`],
	]);
	for (const row of OS_ROWS) {
		lines.set(`${row.id} base packages`, `  ${row.packages.base.join(' ')} \\`);
		lines.set(
			`${row.id} PostgreSQL`,
			`PGBIN=${row.pgBinDir} PGSVC=${row.pgService} CERTBOT_TIMER=${row.certbotTimer}`,
		);
		if (row.packages.selinuxTools.length > 0)
			lines.set(`${row.id} SELinux tools`, `  ${row.packages.selinuxTools.join(' ')} \\`);
		if (row.packages.optional.length > 0)
			lines.set(`${row.id} optional`, `dnf install -y ${row.packages.optional.join(' ')}`);
		const backend = row.web.apache.backend;
		if (backend !== undefined)
			lines.set(
				`${row.id} Apache backend`,
				`HTTPD=${backend.httpd} MODDIR=${backend.moduleDir} RULES=${row.web.apache.rulesDir.replace('<i>', '$I')}`,
			);
		for (const web of Object.values(row.web)) {
			lines.set(`${row.id} ${web.service} site`, `SITE=${web.sitePath.replace('<i>', '$I')}`);
			lines.set(`${row.id} ${web.service} user`, `WEBUSER=${web.user}`);
			lines.set(`${row.id} ${web.service} logs`, `WEBLOG=${web.logDir}`);
		}
	}
	return lines;
}

/** The registry entry's keys, from a value TYPED as an entry (a new key fails to compile here). */
const REGISTRY_SAMPLE: InstanceEntry = {
	instance: '',
	bun_pin: null,
	templates: false,
	selinux_module: false,
	nginx_map_owner: false,
	catch_all: false,
	web_backend_port: null,
	media: '',
	user: '',
	group: '',
	install_dir: '',
	backup_dir: '',
};

/** The JSON block the manual writes to the host registry. */
function registryBlock(manual: string): Record<string, unknown> | null {
	const match =
		/<<'EOF' \| sudo tee "\/var\/lib\/dedalo-install\/instances\/\$I\.json" >\/dev\/null\n([\s\S]*?)\nEOF/.exec(
			manual,
		);
	if (match === null) return null;
	try {
		// A quoted placeholder is a string; a bare one (`@@SELINUX_MODULE@@`) renders a boolean.
		const text = (match[1] as string)
			.replace(/"@@[A-Z_]+@@"/g, '"x"')
			.replace(/@@[A-Z_]+@@/g, 'false');
		return JSON.parse(text) as Record<string, unknown>;
	} catch {
		return null;
	}
}

// ── the gate ─────────────────────────────────────────────────────────────────

describe('manual_install.md: one section per production host step, cross-linked (1)', () => {
	test('the installer has host steps to cover (anti-vacuity)', () => {
		expect(PRODUCTION_HOST_STEP_IDS.length).toBeGreaterThanOrEqual(15);
	});

	test('every step: one {#manual-<id>} section, linked both ways, in run order', () => {
		expect(stepProblems(PRODUCTION_HOST_STEP_IDS, MANUAL, PRODUCTION)).toEqual([]);
	});

	test('every manual_install.md#… link in production.md resolves', () => {
		const links = [...PRODUCTION.matchAll(/\(manual_install\.md#/g)].length;
		expect(links).toBeGreaterThanOrEqual(PRODUCTION_HOST_STEP_IDS.length);
		expect(deadAnchors(MANUAL, PRODUCTION)).toEqual([]);
	});

	test('red: a step the manual lacks is reported', () => {
		const problems = stepProblems([...PRODUCTION_HOST_STEP_IDS, 'host_fake'], MANUAL, PRODUCTION);
		expect(problems).toContain('manual_install.md has 0 sections {#manual-host_fake} (exactly 1)');
	});

	test('red: a removed manual section is reported', () => {
		const without = MANUAL.replace(/\n## `host_watchdog`[\s\S]*?(?=\n## )/, '\n');
		expect(without).not.toBe(MANUAL);
		expect(stepProblems(PRODUCTION_HOST_STEP_IDS, without, PRODUCTION)).toContain(
			'manual_install.md has 0 sections {#manual-host_watchdog} (exactly 1)',
		);
	});

	test('red: a production section without its link is reported', () => {
		const without = PRODUCTION.replace(
			'(manual_install.md#manual-host_tls)',
			'(manual_install.md)',
		);
		expect(without).not.toBe(PRODUCTION);
		expect(stepProblems(PRODUCTION_HOST_STEP_IDS, MANUAL, without)).toContain(
			'production.md `host_tls` does not link manual_install.md#manual-host_tls',
		);
	});

	test('red: a dead anchor is reported', () => {
		expect(deadAnchors(MANUAL, '(manual_install.md#no-such-section)')).toEqual(['no-such-section']);
	});
});

describe('manual_install.md: every file it prints is the installer render (2)', () => {
	const blocks = renderedBlocks();

	test('every drop-in, site stage and the map include, byte for byte', () => {
		expect(blocks.size).toBeGreaterThanOrEqual(12);
		expect(missingBlocks(MANUAL, blocks)).toEqual([]);
	});

	test('the access mode never changes a production site, so the page prints no gate-off variation (RCY-058)', () => {
		// The root copy carries the mode (the OFF render is the hardening alone): one site
		// for every mode, and a page that told the operator to hand-edit one would be wrong.
		for (const sites of [
			sitesForModes(renderNginxSite, productionMediaRules('@@INSTANCE@@')),
			sitesForModes((input) => renderApacheSite(input, PAGE_BACKEND), PAGE_APACHE_RULES),
			sitesForModes((input) => renderApacheBackend(input, PAGE_BACKEND), PAGE_APACHE_RULES),
		]) {
			expect(new Set(sites).size).toBe(1);
		}
		expect(MANUAL).not.toMatch(/MEDIA ACCESS CONTROL IS OFF|Without the media gate/);
	});

	test('Apache on other ports: the page names every change the render makes (RDA-1494)', () => {
		const said = variation('Ports other than 80 and 443.');
		// [as printed, as the bullet writes it, as the render has it for 8080 and 8443]
		const changes = [
			['*:80>', '`<VirtualHost>` ports', '*:8080>'],
			['*:443>', '`<VirtualHost>` ports', '*:8443>'],
			['(:80)?$', '`(:80)?` becomes `(:8080)?`', '(:8080)?$'],
			['(:443)?$', '`(:443)?` becomes `(:8443)?`', '(:8443)?$'],
			[
				'https://%1%{REQUEST_URI}',
				'`https://%1:8443%{REQUEST_URI}`',
				'https://%1:8443%{REQUEST_URI}',
			],
		] as const;
		const applied = (site: string): string =>
			changes
				.filter(([, words]) => said.includes(words))
				.reduce((text, [printed, , chosen]) => text.replaceAll(printed, chosen), site);
		const printed = apachePageSites({}, true);
		const rendered = apachePageSites({ http_port: '8080', https_port: '8443' }, true);
		// … but for the installer's own comment about the `Listen` lines, which the bullet says.
		expect(said).toContain('`Listen` line');
		expect(printed.map(applied)).toEqual(
			rendered.map((site) => site.replace(/^# Listen 8080 \/ 8443: .*\n/m, '')),
		);
	});

	test("Apache with the institution's certificate: the page names exactly the lines the render drops (RDA-1494)", () => {
		const said = variation("Your institution's certificate.");
		const condition = /`(RewriteCond [^`]*)`/.exec(said)?.[1] ?? '';
		expect(condition).not.toBe('');
		const [printed, rendered] = [true, false].map((acme) => apachePageSites({}, acme)[1] as string);
		const dropped = (printed as string)
			.replace(/^\tAlias \/\.well-known\/.*\n/m, '')
			.replace(/^\t<Directory .*>\n\t\tRequire all granted\n\t<\/Directory>\n/m, '')
			.split('\n')
			.filter((line) => line.trim() !== condition)
			.join('\n');
		expect(dropped).toBe(rendered as string);
	});

	test("with a local CA the page's curl trusts what the installer's probe trusts (RDA-1495)", () => {
		const trustOf = (tls: 'local_ca' | 'letsencrypt'): string[] => {
			const { argv } = (
				publicProbes(productionPlanCtx({ os: 'debian13', web: 'nginx', tls }), null)[0] as {
					command: ExecCommand;
				}
			).command;
			const at = argv.indexOf('--cacert');
			return at === -1 ? [] : argv.slice(at, at + 2);
		};
		const line = /^CACERT=.*$/m.exec(MANUAL)?.[0] ?? '';
		const page = Bun.spawnSync(
			['sh', '-c', `TLS=/opt/dedalo/instances/${INSTANCE}/tls\n${line}\nprintf '%s\\n' $CACERT`],
			{ stdout: 'pipe' },
		);
		expect(page.stdout.toString().trim().split('\n')).toEqual(trustOf('local_ca'));
		// Let's Encrypt and the institution's files: nothing, as the page's empty variable.
		expect(trustOf('letsencrypt')).toEqual([]);
		// every verified request of the page to the site carries it
		const requests = [
			...MANUAL.matchAll(/^.*curl (?:--fail|-sS)[^\n]*(?:\\\n[^\n]*)?https:\/\/\$NAME.*$/gm),
		]
			.map(([text]) => text)
			.filter((text) => !text.includes('from another machine: `curl'));
		expect(requests).toHaveLength(2);
		expect(requests.filter((text) => !text.includes('$CACERT'))).toEqual([]);
	});

	test("4. the page's own render of its Apache sites, for a DOTTED name, is the installer's render", () => {
		const name = 'dedalo.example.org';
		const blocks = renderedBlocks();
		expect(pageRenderFunction(MANUAL)).not.toBeNull();
		for (const stage of ['Apache stage 1', 'Apache full site', 'Apache backend']) {
			const page = blocks.get(stage) ?? '';
			// the page prints this block (leg 2) and it carries the guard placeholder
			expect(MANUAL.includes(page), stage).toBe(true);
			// the sites carry the name guard; the backend (loopback, behind the guard) none
			if (stage !== 'Apache backend') expect(page).toContain('@@SERVER_NAME_RE@@');
			const site =
				stage === 'Apache backend'
					? renderApacheBackendFor(name)
					: renderApacheSiteFor(stage === 'Apache stage 1' ? null : 'cert', name);
			if (stage !== 'Apache backend') expect(site).toContain('dedalo\\.example\\.org');
			expect(pageRender(MANUAL, `${page}\n`, name), stage).toBe(site);
		}
		// red on the drift this leg exists for: a guard substituted with the PLAIN name
		const plain = MANUAL.replaceAll('@@SERVER_NAME_RE@@', '@@SERVER_NAME@@');
		const unescaped = (blocks.get('Apache full site') ?? '').replaceAll(
			'@@SERVER_NAME_RE@@',
			'@@SERVER_NAME@@',
		);
		expect(pageRender(plain, `${unescaped}\n`, name)).not.toBe(renderApacheSiteFor('cert', name));
	});

	test('the template, script, package and per-OS lines equal the code tables', () => {
		const lines = tableLines();
		expect(lines.size).toBeGreaterThanOrEqual(10);
		expect([...lines].filter(([, line]) => !MANUAL.includes(line)).map(([name]) => name)).toEqual(
			[],
		);
	});

	test("the root-run scripts: ONE root install of exactly the installer's scripts, from $SRC into the root bin dir", () => {
		// the page installs them in one `sudo install` (D6: no loop as root); its operands are derived
		const command = /^sudo install -m 0755 -o root -g root \\\n(?:.*\\\n)*.*$/m
			.exec(MANUAL)?.[0]
			?.replace(/\\\n\s*/g, ' ');
		expect(command).toBeDefined();
		const words = (command as string).split(/\s+/);
		expect(words.at(-1)).toBe('"/opt/dedalo/instances/$I/bin/"');
		const scripts = words
			.slice(8, -1)
			.map((word) => /^"\$SRC"\/deploy\/([a-z0-9_.-]+)$/.exec(word)?.[1] ?? `UNEXPECTED ${word}`);
		expect(scripts).toEqual([...ROOT_RUN_SCRIPTS]);
	});

	test('the host-registry block carries exactly the registry entry keys', () => {
		const block = registryBlock(MANUAL);
		expect(block).not.toBeNull();
		expect(Object.keys(block ?? {}).sort()).toEqual(Object.keys(REGISTRY_SAMPLE).sort());
	});

	test('red: a drifted render is reported', () => {
		const drifted = MANUAL.replace(
			'ExecStart=/opt/dedalo/bun/@@PIN@@/bun run src/server.ts',
			'ExecStart=bun',
		);
		expect(drifted).not.toBe(MANUAL);
		expect(missingBlocks(drifted, blocks)).toEqual(['drop-in dedalo-ts']);
	});

	test('red: an Apache site whose media gate is not the root copy is reported', () => {
		const copy = (PAGE_APACHE_RULES?.server ?? '') as string;
		expect(copy).not.toBe('');
		const drifted = MANUAL.replaceAll(`Include ${copy}`, 'AllowOverride All');
		expect(drifted).not.toBe(MANUAL);
		// owner ruling E4: the instance's own backend carries the media gate
		expect(missingBlocks(drifted, blocks)).toEqual(['Apache backend']);
	});
});

// ── 5. the page's host checks leave the page's variables alone ───────────────

/** Every line inside a fenced block of `page` that reads `/etc/os-release`. */
function osReleaseLines(page: string): string[] {
	const lines: string[] = [];
	let fenced = false;
	for (const line of page.split('\n')) {
		if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
		else if (fenced && line.includes('/etc/os-release')) lines.push(line);
	}
	return lines;
}

/**
 * Run `line` in ONE bash shell holding the page's `NAME` (as the page's "one
 * root shell" does), with `/etc/os-release` pointed at a planted file that sets
 * NAME/ID/VERSION_ID as every distribution's does; answers what the line
 * printed and what `$NAME` / `$ID` hold afterwards.
 */
function inPageShell(line: string, osRelease: string): { printed: string; after: string } {
	const script = `${line.replaceAll('/etc/os-release', osRelease)}\necho "AFTER NAME=$NAME ID=$ID"`;
	const run = Bun.spawnSync(['bash', '-c', script], {
		env: { PATH: process.env.PATH ?? '/usr/bin:/bin', NAME: 'dedalo.example.org' },
	});
	const out = run.stdout.toString().trim().split('\n');
	return { printed: out.slice(0, -1).join('\n'), after: out.at(-1) ?? '' };
}

describe("manual_install.md: the host checks never overwrite the page's variables (5, campaign 3b N5)", () => {
	const dir = mkdtempSync(join(tmpdir(), 'dedalo_manual_osrelease_'));
	const osRelease = join(dir, 'os-release');
	writeFileSync(osRelease, 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="26.04"\n');
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	test('every os-release line prints the OS and leaves $NAME (the address) as the page set it', () => {
		const lines = osReleaseLines(MANUAL);
		expect(lines.length).toBeGreaterThanOrEqual(1);
		for (const line of lines) {
			const { printed, after } = inPageShell(line, osRelease);
			expect(printed, line).toContain('ubuntu 26.04');
			expect(after, line).toBe('AFTER NAME=dedalo.example.org ID=');
		}
	});

	test('red: the line sourced in the page shell itself clobbers $NAME', () => {
		const { after } = inPageShell('. /etc/os-release; echo "$ID $VERSION_ID"', osRelease);
		expect(after).toBe('AFTER NAME=Ubuntu ID=ubuntu');
	});
});

/**
 * The page runs every root command with its own `sudo` (D6). A drill runs the page's
 * lines unprivileged into a scratch dir, so `sudo` is a shim on PATH that runs its
 * command as the caller — only a plain `sudo <program> …` (no option), the form the
 * drilled blocks use; anything else fails the drill loudly.
 */
function shimmedPath(dir: string): string {
	const bin = join(dir, '.sudo_shim');
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, 'sudo'),
		'#!/bin/sh\ncase "$1" in -*) echo "sudo shim: option $1 not modelled" >&2; exit 97;; esac\nexec "$@"\n',
		{ mode: 0o755 },
	);
	return `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`;
}

// ── 6. the host record says what this instance wrote (campaign 3b N21) ───────

/**
 * Run, in ONE bash shell as the page does: its `MAP_OWNER` default, its
 * `render`, its host_web_site map block and its host-record render — the two
 * host paths pointed into `dir`. Answers the record's parsed JSON.
 */
function recordAfterMapBlock(manual: string, dir: string): Record<string, unknown> {
	const map = join(dir, 'dedalo-00-media-map.conf');
	const record = join(dir, 'record.json');
	const parts = [
		/^MAP_OWNER=false$/m.exec(manual)?.[0],
		pageRenderFunction(manual),
		/^if ! test -e \/etc\/nginx\/conf\.d\/dedalo-00-media-map\.conf; then\n[\s\S]*?\nfi$/m.exec(
			manual,
		)?.[0],
		/^render <<'EOF' \| sudo tee "\/var\/lib\/dedalo-install\/instances\/\$I\.json" >\/dev\/null\n[\s\S]*?\nEOF$/m.exec(
			manual,
		)?.[0],
	];
	expect(parts.every((part) => part !== undefined && part !== null)).toBe(true);
	const script = parts
		.join('\n')
		.replaceAll('/etc/nginx/conf.d/dedalo-00-media-map.conf', map)
		.replaceAll('"/var/lib/dedalo-install/instances/$I.json"', `"${record}"`);
	const run = Bun.spawnSync(['bash', '-c', script], {
		env: {
			PATH: shimmedPath(dir),
			I: 'prado',
			U: 'ded_prado',
			G: 'ded_prado',
			DIR: '/home/ded_prado',
			BACKUP_DIR: '/home/ded_prado/backups',
			PIN: '1.4.2',
			NAME: 'dedalo.example.org',
			SELINUX_MODULE: 'false',
		},
	});
	expect(run.exitCode, run.stderr.toString()).toBe(0);
	return JSON.parse(readFileSync(record, 'utf8')) as Record<string, unknown>;
}

describe('manual_install.md: the host record is rendered from what the page did (6, campaign 3b N21)', () => {
	test('the first instance writes the map and its record says nginx_map_owner true', () => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo_manual_map_'));
		try {
			const record = recordAfterMapBlock(MANUAL, dir);
			// BPORT unset (nginx): the page's render writes null (E4)
			expect(record.web_backend_port).toBeNull();
			expect(readFileSync(join(dir, 'dedalo-00-media-map.conf'), 'utf8')).toContain(
				'include /etc/nginx/dedalo/prado/media_protection_map.conf;',
			);
			expect(record.nginx_map_owner).toBe(true);
			expect(record.instance).toBe('prado');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('a map another instance wrote is kept, and this record says false', () => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo_manual_map_'));
		try {
			writeFileSync(join(dir, 'dedalo-00-media-map.conf'), 'include other;\n');
			const record = recordAfterMapBlock(MANUAL, dir);
			expect(readFileSync(join(dir, 'dedalo-00-media-map.conf'), 'utf8')).toBe('include other;\n');
			expect(record.nginx_map_owner).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('manual_install.md: the site header names both writers (campaign 3b N22)', () => {
	test("every site render's header names manual_install.md, and the page prints it", () => {
		const sites = [...renderedBlocks()].filter(([name]) => /(stage 1|full site)$/.test(name));
		expect(sites.length).toBe(4);
		for (const [name, text] of sites) {
			expect(text, name).toContain('WRITTEN BY THE INSTALLER');
			expect(text, name).toContain('or by docs/install/manual_install.md');
			expect(text, name).not.toContain('rather than editing this file');
		}
	});
});

describe('manual_install.md: both chain-trust failures openssl prints are named (campaign 3b N20)', () => {
	test('every paragraph naming one openssl verify failure names the other', () => {
		const paragraphs = MANUAL.split('\n\n').filter((p) => p.includes('local issuer certificate'));
		expect(paragraphs.length).toBeGreaterThanOrEqual(2);
		for (const paragraph of paragraphs) {
			expect(paragraph).toContain('self-signed certificate in certificate chain');
		}
	});
});

describe("production.md: a command never enters the 0750 install folder from the operator's shell (C3-68)", () => {
	/** `cd <dir…>` run BEFORE sudo: the operator's shell, not the service user, enters the folder. */
	const entersBeforeSudo = (text: string): string[] =>
		[...text.matchAll(/cd <(?:dir|install folder)>[^`\n]*?&&\s*sudo\b/g)].map((m) => m[0]);

	test('every Verify that runs in the install folder enters it as the service user', () => {
		expect(PRODUCTION).toContain("sudo runuser -u <service user> -- sh -c 'cd <dir>/dedalo && ");
		expect(entersBeforeSudo(PRODUCTION)).toEqual([]);
	});

	test('red: the C3-68 form is reported', () => {
		expect(entersBeforeSudo('`cd <dir>/dedalo && sudo runuser -u x -- bun`')).toHaveLength(1);
	});
});

// ── 7. multi_instance.md's removal list matches what the installer leaves (campaign 3b N10) ──

describe("multi_instance.md › Removing an instance: the hand list matches the installer's leftovers (N10)", () => {
	const MULTI = readFileSync(join(REPO_ROOT, 'docs/install/multi_instance.md'), 'utf8');
	const removal = sectionsOf(MULTI, 2).find(
		(section) => section.heading === 'Removing an instance',
	);

	test('the backup comes BEFORE --abort, with a direct dump for after one', () => {
		const body = removal?.body ?? '';
		const first = /\n1\. ([^\n]*)/.exec(body)?.[1] ?? '';
		expect(first).toContain('BEFORE any `--abort`');
		expect(first).toContain('pg_dump');
		expect(body).toContain('systemctl reset-failed');
	});

	test("every file the installer's render names per instance (logs, drop-in units) and the timer stamps are listed", () => {
		const body = removal?.body ?? '';
		const blocks = renderedBlocks();
		const logs = [
			...(blocks.get('nginx full site') ?? '').matchAll(
				/(?:access_log|error_log)\s+\S+\/([^/\s;]+);/g,
			),
		].map((m) => (m[1] as string).replace('@@INSTANCE@@', '<i>'));
		expect(logs).toEqual(['dedalo-<i>.access.log', 'dedalo-<i>.error.log']);
		for (const log of logs) expect(body).toContain(log);
		const units = [...blocks.keys()]
			.filter((name) => name.startsWith('drop-in '))
			.map((name) => name.slice('drop-in '.length));
		expect(units.length).toBeGreaterThanOrEqual(4);
		for (const unit of units) expect(body).toContain(`\`${unit}\``);
		expect(body).toContain('/var/lib/systemd/timers/stamp-dedalo-*@<i>.timer');
	});

	// RDA-890 / RDA-895: the two files every instance shares. The page's own commands run on
	// what the installer renders for two instances, and must leave its render for the one that stays.
	test("nginx: the page's commands leave the shared files as the installer renders them for the instance that stays", () => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo_manual_removal_'));
		try {
			const claim = (instance: string, address: string) => ({
				address,
				instance,
				...localCaCertificate({ tlsDir: `/opt/dedalo/instances/${instance}/tls` }),
			});
			const [goes, stays] = [claim('zzleaves', '192.0.2.1'), claim('zzkept', '192.0.2.2')];
			const shared = {
				[basename(NGINX_MAP_INCLUDE)]: [mapInclude('zzleaves'), mapInclude('zzkept')],
				'dedalo-00-default.conf': [
					renderNginxCatchAll([goes, stays], '/var/log/nginx'),
					renderNginxCatchAll([stays], '/var/log/nginx'),
				],
			} as const;
			for (const [name, [before]] of Object.entries(shared)) writeFileSync(join(dir, name), before);
			const commands = [...(removal?.body ?? '').matchAll(/^\s+sudo (sed -i .*)$/gm)].map((m) =>
				(m[1] as string)
					// BSD sed wants a suffix; the paths become the scratch copies
					.replace('sed -i', 'sed -i.bak')
					.replaceAll('/etc/nginx/conf.d/', `${dir}/`)
					.replaceAll('<i>', 'zzleaves')
					.replaceAll('<other>', 'zzkept'),
			);
			expect(commands).toHaveLength(2);
			for (const command of commands) {
				const run = Bun.spawnSync(['sh', '-c', command]);
				expect(run.exitCode, run.stderr.toString()).toBe(0);
			}
			for (const [name, [, after]] of Object.entries(shared))
				expect(readFileSync(join(dir, name), 'utf8'), name).toBe(after);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('Apache: both sites are disabled, and the configuration is tested, before the certificates go', () => {
		const body = removal?.body ?? '';
		const certificatesGo = body.indexOf('\n7. ');
		expect(certificatesGo).toBeGreaterThan(-1);
		for (const command of [
			'sudo a2dissite dedalo-<i>',
			'sudo a2dissite dedalo-00-default',
			'sudo nginx -t && sudo systemctl reload nginx',
			'sudo apachectl configtest && sudo systemctl reload apache2',
		]) {
			expect(body, command).toContain(command);
			expect(body.indexOf(command), command).toBeLessThan(certificatesGo);
		}
	});
});

// ── 8. the "One web server" check says what the preflight refuses (campaign 3b review) ──

/**
 * What `webServerClash` answers for a host: chosen web server installed or not, the
 * other one's binary present or not, and who holds 80/443. Pure — no host, no run.
 */
function clashOn(chosenInstalled: boolean, otherPresent: boolean, holder?: string): string[] {
	const ctx = {
		facts: {
			web: { kind: 'nginx', installed: chosenInstalled },
			ports: holder === undefined ? [] : [80, 443].map((port) => ({ port, process: holder })),
		},
		answers: { http_port: 80, https_port: 443 },
		row: OS_ROWS[0],
	} as unknown as HostPlanCtx;
	return webServerClash(ctx, { exists: () => otherPresent });
}

/** The manual's "One web server" bullet. */
const webServerBullet = (page: string): string =>
	page.split('\n').find((line) => line.startsWith('- **One web server.**')) ?? '';

/**
 * The bullet against the code's outcomes: where the code lets a host with BOTH
 * servers installed through, the bullet may not state "the other web server is
 * not installed" as a bare requirement, and must name the case it accepts; where
 * the code refuses installing beside the other, the bullet must name that.
 */
function bulletDisagreements(bullet: string): string[] {
	const out: string[] = [];
	if (bullet === '') return ['no "One web server" bullet'];
	const bothInstalledAccepted = clashOn(true, true).length === 0;
	const besideRefused = clashOn(false, true).length > 0;
	const holderRefused = clashOn(true, false, 'haproxy').length > 0;
	if (bothInstalledAccepted && /The other web server is not installed[,.]/.test(bullet))
		out.push('claims the other web server must be absent, the preflight accepts both installed');
	if (bothInstalledAccepted && !bullet.includes('With both already installed, it goes ahead'))
		out.push('does not name the both-installed case the preflight accepts');
	if (besideRefused && !bullet.includes('install one web server beside the other'))
		out.push('does not name the beside-install refusal');
	if (holderRefused && !bullet.includes('any program other than your web server holding the ports'))
		out.push('does not name the port-holder refusal');
	return out;
}

describe('manual_install.md › One web server: the bullet says what the preflight refuses (campaign 3b review)', () => {
	test('the outcomes the bullet is held to (anti-vacuity)', () => {
		expect(clashOn(true, true)).toEqual([]);
		expect(clashOn(false, true).join('\n')).toContain('beside it');
		expect(clashOn(true, false, 'haproxy').join('\n')).toContain('port 80 is held by haproxy');
		expect(clashOn(true, false, 'nginx')).toEqual([]);
	});

	test('the page agrees with them', () => {
		expect(bulletDisagreements(webServerBullet(MANUAL))).toEqual([]);
	});

	test('red: the pre-review bullet (refuses whenever the other is installed) is reported', () => {
		const old =
			"- **One web server.** The other web server is not installed, and nothing but your web server listens on ports 80 and 443 (`ss -ltnp 'sport = :80 or sport = :443'` names the program). The installer refuses both.";
		expect(bulletDisagreements(old)).toContain(
			'claims the other web server must be absent, the preflight accepts both installed',
		);
	});
});

// ── 7–9. campaign 3c (the by-hand run C3cR3): the page's loop, its samples ───

/**
 * Run the page's host_units template loop in ONE bash shell — the page's
 * `render` defined or not — with the systemd directory pointed into `dir`.
 */
function runUnitLoop(manual: string, dir: string, withRender: boolean): string {
	const loop = /^for unit in dedalo-ts@\.service [\s\S]*?\ndone$/m.exec(manual)?.[0];
	expect(loop).toBeDefined();
	const script = [withRender ? pageRenderFunction(manual) : '', loop as string]
		.join('\n')
		.replaceAll('/etc/systemd/system', dir);
	const run = Bun.spawnSync(['bash', '-c', script], {
		env: {
			PATH: shimmedPath(dir),
			SRC: REPO_ROOT,
			PGSVC: osRowById('ubuntu2604').pgService,
			PIN: '1.4.2',
		},
	});
	return `${run.stdout.toString()}${run.stderr.toString()}`;
}

describe('manual_install.md: the unit loop never writes an empty template (7, campaign 3c D26)', () => {
	test('render not defined: nothing is written, the loop says STOP', () => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo_manual_units_'));
		try {
			expect(runUnitLoop(MANUAL, dir, false)).toContain('STOP: nothing rendered for');
			expect(UNIT_TEMPLATES.filter((name) => existsSync(join(dir, name)))).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("render defined: every template is the installer's bytes, and a second run finds them equal", () => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo_manual_units_'));
		try {
			expect(runUnitLoop(MANUAL, dir, true)).toBe('');
			const row = osRowById('ubuntu2604');
			for (const name of UNIT_TEMPLATES) {
				expect(existsSync(join(dir, name)), name).toBe(true);
				expect(readFileSync(join(dir, name), 'utf8'), name).toBe(
					renderTemplate(name, row, REPO_ROOT),
				);
			}
			expect(runUnitLoop(MANUAL, dir, true)).not.toContain('differs');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("manual_install.md › host_engine: the page's own command names the instance by its address (VM F10)", () => {
	/** The page's `scripts/install.ts` command, its variables filled, as an argv after the script. */
	const pageArgv = (): string[] => {
		const command = /scripts\/install\.ts" \\\n((?:.*\\\n)*.*)\n```/.exec(MANUAL)?.[1] ?? '';
		const run = Bun.spawnSync(
			['bash', '-c', `args() { printf '%s\\0' "$@"; }\nargs \\\n${command}`],
			{
				env: {
					I: 'prado',
					U: 'ded_prado',
					PGBIN: '/usr/lib/postgresql/18/bin',
					BACKUP_DIR: '/home/ded_prado/backups',
					NAME: 'dedalo.example.org',
				},
			},
		);
		return run.stdout.toString().split('\0').slice(0, -1);
	};
	/** What the plan writes in `.env` for `argv`. */
	const envOf = (argv: string[]): Record<string, string> => {
		const invocation = answersFromCliArgs(argv);
		expect(invocation.errors).toEqual([]);
		const plan = buildInstallPlan(invocation.raw);
		expect(plan.errors).toEqual([]);
		return Object.fromEntries(
			plan.env.flatMap((section) => section.entries.map(({ key, value }) => [key, value])),
		);
	};

	test('DEDALO_HOST and DEDALO_PROTOCOL are written, never left to `http://localhost`', () => {
		const argv = pageArgv();
		expect(argv).toContain('--engine-only');
		const env = envOf(argv);
		expect(env.DEDALO_HOST).toBe('dedalo.example.org');
		expect(env.DEDALO_PROTOCOL).toBe('https://');
		expect(envOf([...argv, '--https-port', '8443']).DEDALO_HOST).toBe('dedalo.example.org:8443');
	});
});

describe('manual_install.md: its samples are what the engine prints (8–9, campaign 3c D27/D25)', () => {
	test('the `--status --json` sample has exactly the keys the engine answers', () => {
		const sample = /^# (\{"exists":.*\})$/m.exec(MANUAL)?.[1];
		expect(sample).toBeDefined();
		const live = Bun.spawnSync(
			['bun', 'run', join(REPO_ROOT, 'scripts/install.ts'), '--status', '--json'],
			{ cwd: REPO_ROOT, timeout: 30_000 },
		);
		expect(live.exitCode, live.stderr.toString()).toBe(0);
		const answer = JSON.parse(live.stdout.toString().trim().split('\n').at(-1) ?? '') as object;
		expect(Object.keys(JSON.parse(sample as string) as object)).toEqual(Object.keys(answer));
	});

	test('the checkout variant names the version a tree without the build stamp reports', async () => {
		// A tarred checkout keeps the committed, unexpanded build_info.txt (only `git archive`
		// expands it) and carries no `.git` to ask for a tag: judge exactly that tree.
		const tarred = mkdtempSync(join(tmpdir(), 'dedalo-tarred-checkout-'));
		mkdirSync(join(tarred, 'src/core/update'), { recursive: true });
		copyFileSync(
			join(REPO_ROOT, 'src/core/update/build_info.txt'),
			join(tarred, 'src/core/update/build_info.txt'),
		);
		const identity = await readReleaseIdentityOf(tarred, { triple: DEDALO_DATA_VERSION });
		rmSync(tarred, { recursive: true, force: true });
		// the identity's OWN triple: a developer build names the next one (version.ts)
		const named = identity.triple.join('.');
		expect(identity.version.startsWith(named)).toBe(true);
		const tag = identity.version.slice(named.length);
		expect(tag).not.toBe('');
		const checkout = MANUAL.slice(MANUAL.indexOf('**From a checkout**'));
		expect(checkout.slice(0, 2000)).toContain(`\`<version>${tag}\``);
	});
});

describe('manual_install.md › The release in place: a failed copy is never a success (review of 2042a17127 #8)', () => {
	/** The page's copy pipe (its pipefail subshell) and the whole-tree check after it. */
	const COPY =
		/^\( set -o pipefail\n {2}\$RU \/usr\/bin\/tar -C "\$SRC"[^\n]*\|\n {4}\$RU \/usr\/bin\/tar -xf - [^\n]*\)[^\n]*$/m;
	const DIFF =
		'$RU /usr/bin/diff -rq --exclude=node_modules --exclude=.git "$SRC" "$DIR/dedalo"   # prints nothing — stop otherwise';

	/** The copy block's exit with the copying tar exiting `copy` and the extracting one `extract` ($RU stubbed). */
	function copyExit(block: string, copy: number, extract: number): number {
		const stub = `stub() { case "$*" in *' -cf '*) cat >/dev/null 2>&1; return ${copy};; *' -xf '*) cat >/dev/null; return ${extract};; esac; }`;
		const run = Bun.spawnSync(['bash', '-c', `${stub}\nRU=stub\n${block}`], {
			env: { PATH: '/usr/bin:/bin', SRC: '/nonexistent', DIR: '/nonexistent' },
		});
		return run.exitCode;
	}

	test('the copying tar failing fails the copy; both succeeding is exit 0; the whole-tree diff follows it', () => {
		const block = COPY.exec(MANUAL)?.[0];
		expect(block).toBeDefined();
		expect(copyExit(block as string, 2, 0)).not.toBe(0);
		expect(copyExit(block as string, 0, 2)).not.toBe(0);
		expect(copyExit(block as string, 0, 0)).toBe(0);
		const after = MANUAL.slice(MANUAL.indexOf(block as string) + (block as string).length);
		expect(after.split('\n')[1]).toBe(DIFF);
	});

	test('red: the pipe without pipefail hides the copying tar failing', () => {
		const block = COPY.exec(MANUAL)?.[0] as string;
		expect(copyExit(block.replace('set -o pipefail', ':'), 2, 0)).toBe(0);
	});
});

// ── E4 (RCZ-062/266): the host's Apache account joins NO instance group ──────

/**
 * Owner ruling E4: on Apache every instance runs its own backend (dw_<i>, the
 * instance group its only group) and the host's Apache account is in no instance
 * group — the installer's site step adds a web user to the group on nginx only.
 * A page that tells an Apache operator to `usermod -aG <group> www-data` (or says,
 * unqualified, that "the web server's user joins" the group) undoes that isolation
 * on exactly the hosts it protects. Every install page: a group join of the web
 * account (www-data, apache, $WEBUSER) and a "web server('s user) joins" sentence
 * must sit on a line that names nginx. Grounded in the code: an Apache install's
 * site commands carry no usermod at all.
 */
describe('E4 (RCZ-062/266): no install page puts the host Apache account in an instance group', () => {
	// Every spelling of "add the web account to a group" (review S3 #7): usermod's flag
	// forms, gpasswd -a/--add, Debian's `adduser <account> <group>`.
	const ACCOUNT = String.raw`"?(?:www-data|apache|\$\{?WEBUSER\}?)"?(?:\s|$|\`)`;
	const JOIN = new RegExp(
		[
			String.raw`usermod\s+(?:-a?G|-Ga|-a\s+-G|--append\s+--groups(?:=|\s+))\s*\S+\s+${ACCOUNT}`,
			String.raw`gpasswd\s+(?:-a|--add)\s+${ACCOUNT}`,
			String.raw`adduser\s+${ACCOUNT}\s*\S+`,
		].join('|'),
	);
	const SAYS = /\b(web server's user|web server|its user)\s+joins?\b/i;
	const offences = (page: string, text: string): string[] =>
		text
			.split('\n')
			.map((line, index) => ({ line, at: `${page}:${index + 1}` }))
			.filter(({ line }) => (JOIN.test(line) || SAYS.test(line)) && !/nginx/i.test(line))
			.map(({ at, line }) => `${at}: ${line.trim().slice(0, 120)}`);

	test('every manual page: a web-account group join is nginx-scoped', () => {
		// the generated change log quotes the retired instruction as history (its fragment says so)
		const pages = docsPages().filter((page) => page !== 'docs/change_log.md');
		expect(pages.length).toBeGreaterThan(100);
		const found = pages.flatMap((page) =>
			offences(page, readFileSync(join(REPO_ROOT, page), 'utf8')),
		);
		expect(found).toEqual([]);
	});

	test('positive controls: the retired Apache instructions are caught; an nginx-scoped one passes', () => {
		expect(offences('x.md', 'sudo usermod -aG _dedalo_user www-data')).toHaveLength(1);
		expect(
			offences('x.md', 'sudo usermod -aG <name> www-data && sudo systemctl restart apache2'),
		).toHaveLength(1);
		expect(offences('x.md', "The web server's user joins it, to reach the socket")).toHaveLength(1);
		expect(offences('x.md', 'sudo usermod -aG "$G" "$WEBUSER"   # nginx only')).toEqual([]);
		for (const spelling of [
			'sudo usermod -a -G _dedalo_user www-data',
			'sudo usermod --append --groups _dedalo_user apache',
			'sudo gpasswd -a www-data _dedalo_user',
			'sudo gpasswd --add apache _dedalo_user',
			'sudo adduser www-data _dedalo_user',
		]) {
			expect(offences('x.md', spelling), spelling).toHaveLength(1);
		}
		// removing the account from the group is the undo, never a join
		expect(offences('x.md', 'sudo gpasswd -d www-data _dedalo_user')).toEqual([]);
		expect(offences('x.md', 'sudo gpasswd -d www-data <name>')).toEqual([]);
	});

	test('the ground: an Apache install adds no account to any group; an nginx one adds its web user', () => {
		const usermods = (web: 'nginx' | 'apache') =>
			siteCommands(
				productionPlanCtx({ os: 'debian13', web, tls: 'letsencrypt' }, REPO_ROOT),
			).filter(
				(command) =>
					command.kind === 'exec' && command.argv.some((arg) => arg.endsWith('/usermod')),
			);
		expect(usermods('apache')).toEqual([]);
		expect(usermods('nginx').length).toBe(1);
	});
});

/**
 * Review 2 #8: the manual is a second writer of the SELinux module record that
 * --refresh-units reads (selinux.ts recordedModule). Its block must stage, load the staged
 * render, THEN record it and drop the staged file — the paths and order selinuxCommands
 * runs — or a by-hand host gets the proof-before-load defect the code no longer has.
 */
describe('manual_install.md › the policy module: staged, loaded, then recorded — the paths and order of selinuxCommands', () => {
	const plain = productionPlanCtx({ os: 'el10', web: 'nginx', tls: 'letsencrypt' }, REPO_ROOT);
	const ctx = { ...plain, facts: { ...plain.facts, selinux: 'enforcing' as const } };
	const staged = stagedModulePath(ctx);
	const record = modulePath(ctx);
	/** The ordered steps of a text: [staged write, load of staged, record write, staged removal]. */
	const order = (block: string): number[] => [
		block.indexOf(`tee ${staged}`),
		block.indexOf(`semodule -X 400 -i ${staged}`),
		block.search(new RegExp(`install [^\\n]*${staged} ${record}`)),
		block.indexOf(`rm ${staged}`),
	];
	const block = (): string => {
		const fences = MANUAL.split('```').filter((_, index) => index % 2 === 1);
		const found = fences.filter((fence) => fence.includes('semodule -X 400 -i'));
		expect(found.length).toBe(1);
		return found[0] ?? '';
	};

	test('the code: staged write → load of the staged file → record write → staged removal', () => {
		const steps = selinuxCommands(ctx).map((command) =>
			command.kind === 'exec'
				? `exec ${command.argv.join(' ')}`
				: `${command.kind} ${command.path}`,
		);
		const at = (needle: string) => steps.findIndex((step) => step.endsWith(needle));
		const code = [
			at(`write ${staged}`),
			steps.findIndex((step) => step.includes(`semodule -X 400 -i ${staged}`)),
			at(`write ${record}`),
			at(`remove ${staged}`),
		];
		expect(
			code.every((index) => index >= 0),
			steps.join('\n'),
		).toBe(true);
		expect([...code].sort((a, b) => a - b)).toEqual(code);
	});

	test('the manual: the same paths, in the same order', () => {
		const steps = order(block());
		expect(
			steps.every((index) => index >= 0),
			block(),
		).toBe(true);
		expect([...steps].sort((a, b) => a - b)).toEqual(steps);
	});

	test('control: a block that records before it loads is out of order', () => {
		const backwards = `sudo install -o root -g root -m 0600 ${staged} ${record}\nsed x | sudo tee ${staged}\nsudo semodule -X 400 -i ${staged}\nsudo rm ${staged}\n`;
		const steps = order(backwards);
		expect([...steps].sort((a, b) => a - b)).not.toEqual(steps);
	});
});
