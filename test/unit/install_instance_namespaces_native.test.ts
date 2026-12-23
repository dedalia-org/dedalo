/**
 * RCX-241, THE CLASS — NO INSTANCE NAME IS A NAME DÉDALO ALREADY USES BESIDE INSTANCES.
 *
 * An instance's places are `<shared root>/<pre><instance><post>`: its run dir in
 * /var/lib/dedalo-install, its socket dir /run/dedalo-<i>, its web root
 * /srv/dedalo/<i>, its ACME root, registry entry, root-run scripts, rule copies,
 * site files, unit drop-ins… Each shared root also holds FIXED names Dédalo ships
 * (/var/lib/dedalo-install/acme, /run/dedalo-sites, /srv/dedalo/media…). An
 * instance whose name spells one of them shares that place: `acme` made the
 * shared HTTP-01 parent 0700 on every run; `sites` would make every site-builder
 * daemon's socket root the instance's RuntimeDirectory, removed when it stops.
 *
 * Derived, never listed (a future layout entry is covered by construction):
 *   - THE NAMESPACES: every place the layout and the host steps' OWN commands
 *     form for a probe instance (instancePaths, the plan's answers, every
 *     mkdir/write/exec of every step of every production variant — fapolicyd
 *     on and off, every certificate mode — and every absolute path in what
 *     they write), plus the `%i` places of the shipped systemd units. A path
 *     segment carrying the probe IS an instance namespace: its root, prefix and
 *     suffix.
 *   - THE FIXED NAMES of each namespace: every other segment directly under
 *     its root — from those same places, the units' `*Directory=` lines, and
 *     every shipped absolute literal (src, deploy, scripts, install.sh,
 *     publication/*: code AND prose, since an operator copies a documented
 *     path).
 * Held: every fixed name that an instance name could spell is refused by
 * INSTANCE_PATTERN, and RESERVED_INSTANCE_NAMESPACES lists exactly those (no
 * reserved name without a place that justifies it). The install.sh children
 * built through variables are install_layout_reserved_names' (its carrier walk).
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { HostCommand, HostPlanCtx } from '../../src/core/install/host/contract.ts';
import { hostTable } from '../../src/core/install/host/host_table.ts';
import { certificatePaths } from '../../src/core/install/host/production/web.ts';
import { siteBuilderBackupPaths } from '../../src/core/install/host/systemd/render.ts';
import { nginxRulesDir } from '../../src/core/install/host/web/nginx.ts';
import {
	INSTANCE_PATTERN,
	RESERVED_INSTANCE_NAMES,
	RESERVED_INSTANCE_NAMESPACES,
} from '../../src/core/install/instance_name.ts';
import {
	BUN_PIN,
	HOST_VARIANTS,
	LOCAL_CA_VARIANTS,
	productionPlanCtx,
	REPO_ROOT,
} from '../helpers/install_host_scratch.ts';

/** The probe instance: a valid name no shipped file spells. */
const PROBE = 'zzprobens';
/** The systemd templates' instance specifier (`%i`) stands for the instance too. */
const SPECIFIERS = [PROBE, '%i'];
/** What an instance name may spell (INSTANCE_PATTERN without its reserved-name lookahead). */
const NAME_GRAMMAR = /^[a-z][a-z0-9_]{0,27}$/;
/** An absolute path inside any text (stops at quotes, spaces and the shell/TS punctuation around it). */
const ABSOLUTE = /(?<![A-Za-z0-9_.~$}-])\/[A-Za-z0-9_.@%-]+(?:\/[A-Za-z0-9_.@%-]+)*/g;

/**
 * Example instances in prose, not places Dédalo uses — each a named exemption with
 * its reason (the CLAUDE.md law: a gate verifies a narrowed scope next to the code),
 * honoured ONLY for a witness from its own files (review round 2 #10: a name-wide
 * skip would hide a real fixed place spelled like an example anywhere else), and
 * staleness-checked (an exemption that skips no witness is red).
 */
interface ExampleInstance {
	reason: string;
	/** The witness files (repo-relative) the exemption applies to. */
	files: RegExp;
}
const EXAMPLE_INSTANCES: Readonly<Record<string, ExampleInstance>> = Object.freeze({
	foo: {
		reason:
			'install_validation.ts reservedPlaces: "a folder at /srv/dedalo/foo never blocks a future instance named foo" — the example of an instance name',
		files: /^src\/core\/install\/install_validation\.ts$/,
	},
	example: {
		reason:
			"publication/site_builder/deploy/examples/rendered*: the site builder's units RENDERED for the Dédalo instance named `example` (/srv/dedalo/example is that instance's web root)",
		files: /^publication\/site_builder\/deploy\/examples\/rendered(-apache)?\//,
	},
	dedalo: {
		reason:
			"deploy/apache.conf + deploy/apache-backend.conf (scripts/reference_apache_site.ts) and deploy/nginx.conf: the reference sites RENDERED for the single-instance layout, its instance named `dedalo` — its root rule copies (/etc/<server>/dedalo/dedalo), the backend's config and runtime dir (/etc/apache2/dedalo/dedalo/backend.conf, /run/dedalo-web-dedalo), log names and bin dir; an operator substitutes the name (RCY-193)",
		files: /^(deploy\/(apache|apache-backend|nginx)\.conf|scripts\/reference_apache_site\.ts)$/,
	},
	docker: {
		reason:
			"the docker stack's nginx site, RENDERED for its one instance named `docker` (scripts/reference_docker_site.ts): /etc/nginx/dedalo/docker (the nginx-only `nginx_rules` volume, SEC7-009) and the dedalo-docker logs are places INSIDE the stack's nginx container — a host instance named `docker` has its own, on another filesystem",
		files:
			/^(deploy\/(nginx\.docker\.conf|dedalo-image-update\.sh)|scripts\/reference_docker_site\.ts|src\/core\/install\/host\/stack\/(layout|files)\.ts)$/,
	},
});

/** Exemption name → how many witnesses it skipped (the staleness check reads it). */
const exemptionUse = new Map<string, number>();

/** Whether `name` seen at `where` is an example instance (and record the use). */
function isExample(name: string, where: string): boolean {
	const example = EXAMPLE_INSTANCES[name];
	if (example === undefined || !example.files.test(where)) return false;
	exemptionUse.set(name, (exemptionUse.get(name) ?? 0) + 1);
	return true;
}

// ── the places the layout and the host steps form ────────────────────────────

/** Every absolute path a command names: its path, its argv, and what it writes. */
function commandPlaces(command: HostCommand): string[] {
	const texts: string[] = [];
	if ('path' in command && typeof command.path === 'string') texts.push(command.path);
	if (command.kind === 'exec') texts.push(...command.argv);
	if (command.kind === 'write') texts.push(command.content);
	return texts.flatMap((text) => text.match(ABSOLUTE) ?? []);
}

/** Every step's commands of one plan context (a step whose commands throw is a red gate, not a gap). */
function planPlaces(ctx: HostPlanCtx): string[] {
	const table = hostTable(() => ({ ...ctx, bunPin: BUN_PIN }));
	const places = (ctx.plan.steps as (keyof typeof table)[]).flatMap((step) =>
		table[step].commands(ctx).flatMap(commandPlaces),
	);
	const values = [...Object.values(ctx.paths), ...Object.values(ctx.answers)];
	for (const value of values)
		if (typeof value === 'string') places.push(...(value.match(ABSOLUTE) ?? []));
	const certificate = certificatePaths(ctx);
	places.push(certificate.fullchain, certificate.key);
	return places;
}

/** The production variants' contexts for the probe instance, fapolicyd off and on. */
function probeContexts(): HostPlanCtx[] {
	return [...HOST_VARIANTS, ...LOCAL_CA_VARIANTS].flatMap((variant) => {
		const ctx = productionPlanCtx(variant, REPO_ROOT, { instance: PROBE });
		const packages = [...ctx.facts.packages, 'fapolicyd'];
		return [ctx, { ...ctx, facts: { ...ctx.facts, packages } }];
	});
}

// ── the shipped corpus ───────────────────────────────────────────────────────

const SHIPPED_ROOTS = ['src', 'deploy', 'scripts', 'publication'];
const SHIPPED_FILE = /\.(ts|sh|service|timer|conf|path|tpl|socket)$/;

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === 'node_modules' || name === 'tests' || name === 'test' || name.startsWith('.'))
			continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) walk(path, out);
		else if (SHIPPED_FILE.test(name)) out.push(path);
	}
	return out;
}

/** The reserved table itself: its own prose names the places, and is never its own evidence. */
const DECLARATION = join(REPO_ROOT, 'src/core/install/instance_name.ts');

/** A TS constant naming an absolute place: `const NAME = '/abs/path'` (any quote). */
const ROOT_CONSTANT =
	/\bconst\s+([A-Z][A-Z0-9_]*)\s*(?::\s*string\s*)?=\s*['"`](\/[A-Za-z0-9_.@%/-]*)['"`]/g;

/** Every `NAME → '/abs/path'` constant the shipped TS declares. */
function rootConstants(texts: readonly { text: string }[]): Map<string, string> {
	const constants = new Map<string, string>();
	for (const { text } of texts) {
		for (const match of text.matchAll(ROOT_CONSTANT))
			constants.set(match[1] as string, match[2] as string);
	}
	return constants;
}

/**
 * `${NAME}` over a known root constant resolved to its value, so a place spelled as a
 * template in step code (`${INSTALL_STATE_ROOT}/web_lock`) is a literal the ABSOLUTE
 * scan sees (review: a fixed child created at execute time was invisible).
 */
function resolveRootTemplates(text: string, constants: ReadonlyMap<string, string>): string {
	return text.replace(
		/\$\{([A-Z][A-Z0-9_]*)\}/g,
		(whole, name: string) => constants.get(name) ?? whole,
	);
}

/** Every shipped file's text (the root bootstrap install.sh included; the declaration excluded). */
function shippedTexts(): { file: string; text: string }[] {
	const files = [
		...SHIPPED_ROOTS.flatMap((root) => walk(join(REPO_ROOT, root))),
		join(REPO_ROOT, 'install.sh'),
	].filter((file) => file !== DECLARATION);
	const raw = files.map((file) => ({ file, text: readFileSync(file, 'utf8') }));
	const constants = rootConstants(raw);
	return raw.map(({ file, text }) => ({ file, text: resolveRootTemplates(text, constants) }));
}

/** systemd's `*Directory=` lines name places relative to a fixed root. */
const UNIT_DIRECTORY_ROOTS: Readonly<Record<string, string>> = Object.freeze({
	RuntimeDirectory: '/run',
	StateDirectory: '/var/lib',
	CacheDirectory: '/var/cache',
	LogsDirectory: '/var/log',
	ConfigurationDirectory: '/etc',
});

/** The places a unit file's `*Directory=` lines create (space-separated, `:` = a symlink target). */
function unitDirectoryPlaces(text: string): string[] {
	const places: string[] = [];
	for (const line of text.split('\n')) {
		const match = /^(\w+Directory)=(.*)$/.exec(line.trim());
		const root = match === null ? undefined : UNIT_DIRECTORY_ROOTS[match[1] as string];
		if (root === undefined || match === null) continue;
		for (const word of (match[2] as string).split(/\s+/)) {
			const relative = word.split(':')[0] ?? '';
			if (/^[A-Za-z0-9_.@%/-]+$/.test(relative)) places.push(`${root}/${relative}`);
		}
	}
	return places;
}

// ── namespaces and their fixed names ─────────────────────────────────────────

interface Namespace {
	/** `<root>/<pre><i><post>` — how the reserved table spells it. */
	entry: string;
	root: string;
	pre: string;
	post: string;
}

/** The namespace of a place carrying an instance specifier, or null. */
function namespaceOf(place: string): Namespace | null {
	const segments = place.split('/');
	for (const [index, segment] of segments.entries()) {
		const specifier = SPECIFIERS.find((candidate) => segment.includes(candidate));
		if (specifier === undefined) continue;
		const at = segment.indexOf(specifier);
		const root = segments.slice(0, index).join('/');
		if (root === '') return null;
		const pre = segment.slice(0, at);
		const post = segment.slice(at + specifier.length);
		return { entry: `${root}/${pre}<i>${post}`, root, pre, post };
	}
	return null;
}

/** The instance name `segment` would be in `namespace`, or null when none could spell it. */
function nameIn(namespace: Namespace, segment: string): string | null {
	if (SPECIFIERS.some((specifier) => segment.includes(specifier))) return null;
	if (!segment.startsWith(namespace.pre) || !segment.endsWith(namespace.post)) return null;
	const name = segment.slice(namespace.pre.length, segment.length - namespace.post.length);
	return NAME_GRAMMAR.test(name) ? name : null;
}

/** The segment directly under `root` in `place`, or null. */
function childSegment(root: string, place: string): string | null {
	if (!place.startsWith(`${root}/`)) return null;
	return place.slice(root.length + 1).split('/')[0] ?? null;
}

interface Derivation {
	namespaces: Map<string, Namespace>;
	/** entry → fixed name → where it was seen (one witness). */
	fixed: Map<string, Map<string, string>>;
}

/** A place and where it was seen (the witness a red line names). */
interface Witness {
	place: string;
	where: string;
}

/** Every place the layout, the host steps and the shipped files name. */
function witnessedPlaces(): Witness[] {
	const witnessed: Witness[] = [];
	for (const ctx of probeContexts()) {
		for (const place of planPlaces(ctx))
			witnessed.push({ place, where: 'the host steps / layout' });
	}
	for (const place of [nginxRulesDir(PROBE), ...Object.values(siteBuilderBackupPaths(PROBE))]) {
		witnessed.push({ place, where: 'the layout modules' });
	}
	for (const { file, text } of shippedTexts()) {
		const where = file.slice(REPO_ROOT.length + 1);
		const places = [...(text.match(ABSOLUTE) ?? []), ...unitDirectoryPlaces(text)];
		for (const place of places) witnessed.push({ place, where });
	}
	return witnessed;
}

/** The fixed names of one namespace (name → its first witness); example instances left out. */
function fixedNamesIn(namespace: Namespace, witnessed: readonly Witness[]): Map<string, string> {
	const names = new Map<string, string>();
	for (const { place, where } of witnessed) {
		const segment = childSegment(namespace.root, place);
		const name = segment === null ? null : nameIn(namespace, segment);
		if (name === null || names.has(name) || isExample(name, where)) continue;
		names.set(name, `${place} (${where})`);
	}
	return names;
}

function derive(): Derivation {
	const witnessed = witnessedPlaces();
	const namespaces = new Map<string, Namespace>();
	for (const { place } of witnessed) {
		const namespace = namespaceOf(place);
		if (namespace !== null) namespaces.set(namespace.entry, namespace);
	}
	const fixed = new Map<string, Map<string, string>>();
	for (const namespace of namespaces.values()) {
		const names = fixedNamesIn(namespace, witnessed);
		if (names.size > 0) fixed.set(namespace.entry, names);
	}
	return { namespaces, fixed };
}

const derived = derive();

describe('instance names never collide with a name Dédalo uses beside instances (RCX-241, the class)', () => {
	test('the derivation sees the namespaces it must (anti-vacuity)', () => {
		const entries = [...derived.namespaces.keys()];
		for (const expected of [
			'/var/lib/dedalo-install/<i>',
			'/var/lib/dedalo-install/acme/<i>',
			'/var/lib/dedalo-install/instances/<i>.json',
			'/var/lib/dedalo-install/backup/<i>',
			'/var/backups/dedalo-site-builder/<i>',
			'/opt/dedalo/instances/<i>',
			'/srv/dedalo/<i>',
			'/run/dedalo-<i>',
			'/etc/nginx/dedalo/<i>',
			'/etc/letsencrypt/live/dedalo-<i>',
			'/home/ded_<i>',
		]) {
			expect(entries, expected).toContain(expected);
		}
		// …and fixed names in them (the shared HTTP-01 parent; the site builder's socket root).
		expect(derived.fixed.get('/var/lib/dedalo-install/<i>')?.has('acme')).toBe(true);
		expect(derived.fixed.get('/run/dedalo-<i>')?.has('sites')).toBe(true);
	});

	test('every fixed name an instance could spell is refused, naming where it is used', () => {
		const accepted: string[] = [];
		let judged = 0;
		for (const [entry, names] of derived.fixed) {
			for (const [name, witness] of names) {
				judged++;
				if (INSTANCE_PATTERN.test(name)) accepted.push(`${name} → ${entry}: ${witness}`);
			}
		}
		// Floor: the census judged the fixed names it must (16 measured 2026-12-11).
		expect(judged).toBeGreaterThanOrEqual(15);
		expect(accepted).toEqual([]);
	});

	test('the reserved table is exactly the derived one (nothing reserved without a place)', () => {
		const declared = Object.fromEntries(
			RESERVED_INSTANCE_NAMESPACES.map(({ entry, names }) => [entry, [...names].sort()]),
		);
		const found = Object.fromEntries(
			[...derived.fixed].map(([entry, names]) => [entry, [...names.keys()].sort()]),
		);
		expect(declared).toEqual(found);
		expect([...RESERVED_INSTANCE_NAMES]).toEqual(
			[...new Set(RESERVED_INSTANCE_NAMESPACES.flatMap(({ names }) => names))].sort(),
		);
	});

	test('a reserved name is refused; an ordinary one, and the probe, are not', () => {
		for (const name of RESERVED_INSTANCE_NAMES) expect(INSTANCE_PATTERN.test(name)).toBe(false);
		for (const name of [PROBE, 'museo', 'acme2', 'sites_a', 'media_lab', 'releases']) {
			expect(INSTANCE_PATTERN.test(name)).toBe(true);
		}
	});

	test('every example exemption is live (it skipped a witness from its own files) and reasoned', () => {
		for (const [name, example] of Object.entries(EXAMPLE_INSTANCES)) {
			expect(example.reason.length, name).toBeGreaterThan(40);
			expect(exemptionUse.get(name) ?? 0, `stale example exemption: ${name}`).toBeGreaterThan(0);
		}
	});

	test('planted: an example name from ANOTHER file is a fixed place, not an exemption', () => {
		expect(isExample('dedalo', 'src/core/install/host/production/zz_planted.ts')).toBe(false);
		expect(isExample('dedalo', 'deploy/nginx.conf')).toBe(true);
		expect(isExample('docker', 'src/core/install/host/production/zz_planted.ts')).toBe(false);
	});

	test('planted: a fixed child spelled as a template over a root constant is seen (review #9)', () => {
		const constants = rootConstants([
			{ text: "export const INSTALL_STATE_ROOT = '/var/lib/dedalo-install';" },
		]);
		expect(constants.get('INSTALL_STATE_ROOT')).toBe('/var/lib/dedalo-install');
		const text = resolveRootTemplates('const dir = `${INSTALL_STATE_ROOT}/zzplanted`;', constants);
		expect(text.match(ABSOLUTE)).toEqual(['/var/lib/dedalo-install/zzplanted']);
		// …and the real tree's resolution reaches step code: the host-wide web lock is
		// seen as a place (its name, `web-lock`, is one no instance can spell).
		const places = witnessedPlaces().map(({ place }) => place);
		expect(places).toContain('/var/lib/dedalo-install/web-lock');
	});

	test('planted: a new fixed place beside instances surfaces in its namespace', () => {
		const namespace = namespaceOf(`/run/dedalo-${PROBE}/dedalo_ts.sock`) as Namespace;
		expect(namespace.entry).toBe('/run/dedalo-<i>');
		expect(nameIn(namespace, childSegment('/run', '/run/dedalo-zzplanted/x') ?? '')).toBe(
			'zzplanted',
		);
		expect(nameIn(namespace, 'dedalo-backup-site-builder')).toBeNull(); // no instance spells it
		expect(unitDirectoryPlaces('RuntimeDirectory=dedalo-zz/a dedalo-%i\n')).toEqual([
			'/run/dedalo-zz/a',
			'/run/dedalo-%i',
		]);
	});
});
