/**
 * ONE POLICY, EVERY NGINX SITE THE PROJECT SHIPS OR RENDERS (C7a, 2026-12-11).
 *
 * The installer's renderer (web/nginx.ts) and the shipped reference files
 * (deploy/nginx*.conf*) drifted apart finding after finding: a policy fixed in
 * one stayed open in the others. This gate parses EVERY nginx site — each
 * deploy/ file (the lister owns the set, the TLS template included), the
 * production render for every nginx host variant, the docker stack's render, the
 * hand-written sample docs/install/reverse_proxy.md prints —
 * into its directive tree and judges the same outcomes on each:
 *
 *  (a) RCY-427 — every location that proxies the engine's API (or its upload
 *      door) limits the request by a zone KEYED BY THE SOURCE ADDRESS, and no
 *      zone is keyed by a value the client chooses (a `map` of a request header:
 *      a `Content-Range` key let any API request out of the API zone).
 *  (a2) the upload door admits the client's own burst: every zone it counts in
 *      takes DEDALO_UPLOAD_SERVICE_MAX_CONCURRENT chunks at once, or parts of a
 *      large upload are refused with 503 (44ef2289f9; undone by SEC7-014/208,
 *      restored 2026-12-22).
 *  (a3) map tiles have their OWN ceiling (owner 2026-12-26): one exact location
 *      of the engine's tile path, 100r/s burst 400 nodelay in a zone no other
 *      location counts in, and every other directive the API location's (nginx
 *      inherits none of them between siblings).
 *  (b) RCY-197 — those locations stream the body to the engine
 *      (`proxy_request_buffering off`): buffered, nginx stores up to the body
 *      limit before the engine can refuse it on its headers.
 *  (c) RCY-188 — nginx does not inherit a server-level `add_header` into a
 *      location that declares its own: every location (nested ones included)
 *      that declares any header repeats the server's security set.
 *  (d) RCY-057 — a server that serves the client tree from disk sends the app
 *      page and every HTML document to the engine (its CSP): a regex location
 *      of exactly site.ts `enginePagePattern`, proxied, and no `^~` prefix that
 *      would shadow it.
 *  (e) Q4.3 (2026-12-20) — ONE header policy across the chain engine ↔ renderer
 *      ↔ deploy/: `ENGINE_RESPONSE_HEADERS` (core/api/static_asset.ts) and
 *      site.ts `PROXY_SITE_HEADERS` carry the same value for every header both
 *      name (floored to the three shared), and every shipped nginx `add_header`
 *      of a proxy-site header carries the renderer's value.
 *  (f) RDA-067 — EVERY location that proxies to the engine writes the client's address
 *      over the client's own header (`X-Forwarded-For $proxy_add_x_forwarded_for`), its
 *      own line or the server's (nginx inherits only into a location that sets none): on
 *      the artifact route the client chose the address of the DOWNLOAD audit row.
 *
 *  (g) VM check of RC1, D1 — a shared memory zone's NAME keeps its key and size for good:
 *      nginx refuses a reload that changes the key and goes on with the whole old
 *      configuration, while `nginx -t` passes. Every zone a site defines is the one
 *      recorded under its name in engineering/nginx_shared_zones.json, and none is a
 *      retired one. The hand-install page's templates are judged too.
 *
 * The RCX-085 symlink policy keeps its own leg (install_host_render_tripwire,
 * over the same lister). What the real servers DO with a render is measured
 * by web_site_gate_drill (real nginx/Apache).
 *
 * Proven red in-file: each policy, removed from one site, is reported.
 *
 * DB-FREE, pure parses (the hermetic tier runs it).
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { catalogEntry } from '../../src/config/catalog/index.ts';
import { ENGINE_RESPONSE_HEADERS } from '../../src/core/api/static_asset.ts';
import { EDGE_ROUTES, edgeRouteMatches } from '../../src/core/edge/routes.ts';
import { siteText } from '../../src/core/install/host/production/web.ts';
import { renderStackNginx } from '../../src/core/install/host/stack/files.ts';
import { NGINX_UPLOAD_LOCATION } from '../../src/core/install/host/web/body_limits.ts';
import { instanceHttpNames } from '../../src/core/install/host/web/clash.ts';
import { NGINX_RATE_ZONES, RETIRED_NGINX_ZONES } from '../../src/core/install/host/web/nginx.ts';
import { enginePagePattern, PROXY_SITE_HEADERS } from '../../src/core/install/host/web/site.ts';
import { nginxConfFiles } from '../helpers/deploy_artifact_corpus.ts';
import { HOST_VARIANTS, productionPlanCtx, stackPlanCtx } from '../helpers/install_host_scratch.ts';
import { PINNED_IDENTITY, pinInstallerIdentity } from '../helpers/installer_identity.ts';

/** The engine's tile door (src/core/edge/routes.ts map_tile). */
const MAP_TILE_LOCATION = '/dedalo/core/api/v1/map_tile';

// The docker plan's image decisions follow the installer's release kind: a stable one.
pinInstallerIdentity(PINNED_IDENTITY.stable);

/** The chunks the shipped client sends at once. */
const UPLOAD_CHUNKS_AT_ONCE = Number(catalogEntry('DEDALO_UPLOAD_SERVICE_MAX_CONCURRENT').default);

// ── a small nginx parser: directives and blocks, quotes and comments honoured ──

interface Directive {
	name: string;
	args: string[];
	children: Directive[] | null;
}

function tokens(text: string): string[] {
	const out: string[] = [];
	let at = 0;
	while (at < text.length) {
		const char = text[at] as string;
		if (/\s/.test(char)) {
			at += 1;
		} else if (char === '#') {
			while (at < text.length && text[at] !== '\n') at += 1;
		} else if (char === '{' || char === '}' || char === ';') {
			out.push(char);
			at += 1;
		} else if (char === '"' || char === "'") {
			let end = at + 1;
			while (end < text.length && text[end] !== char) end += text[end] === '\\' ? 2 : 1;
			out.push(text.slice(at + 1, end));
			at = end + 1;
		} else {
			let end = at;
			while (end < text.length && !/[\s{};]/.test(text[end] as string)) end += 1;
			out.push(text.slice(at, end));
			at = end;
		}
	}
	return out;
}

function parse(text: string): Directive[] {
	const list = tokens(text);
	let at = 0;
	const block = (): Directive[] => {
		const out: Directive[] = [];
		while (at < list.length && list[at] !== '}') {
			const words: string[] = [];
			while (at < list.length && list[at] !== ';' && list[at] !== '{' && list[at] !== '}')
				words.push(list[at++] as string);
			const [name = '', ...args] = words;
			if (list[at] === '{') {
				at += 1;
				const children = block();
				at += 1; // the closing brace
				out.push({ name, args, children });
			} else {
				at += 1; // ';'
				if (name !== '') out.push({ name, args, children: null });
			}
		}
		return out;
	};
	return block();
}

function walk(list: Directive[], name: string): Directive[] {
	return list.flatMap((d) => [
		...(d.name === name ? [d] : []),
		...(d.children === null ? [] : walk(d.children, name)),
	]);
}

const own = (d: Directive, name: string): Directive[] =>
	(d.children ?? []).filter((c) => c.name === name);

// ── the policies ────────────────────────────────────────────────────────────

const ENGINE_API = /api\/v1|__dedalo_upload/;

/** (f) the client-address headers every request to the engine must carry, name → value. */
const CLIENT_ADDRESS_HEADERS = {
	'X-Forwarded-For': '$proxy_add_x_forwarded_for',
	'X-Forwarded-Proto': '$scheme',
};

/** (f) the proxied locations of `server` that leave a client-address header to the client. */
function addressProblems(server: Directive, locations: Directive[]): string[] {
	const inherited = own(server, 'proxy_set_header');
	return locations
		.filter((location) => own(location, 'proxy_pass').length > 0)
		.flatMap((location) => {
			const declared = own(location, 'proxy_set_header');
			const sent = declared.length > 0 ? declared : inherited;
			return Object.entries(CLIENT_ADDRESS_HEADERS)
				.filter(([name, value]) => !sent.some((d) => d.args[0] === name && d.args[1] === value))
				.map(([name]) => `(f) location ${location.args.join(' ')} does not write ${name}`);
		});
}

const limitOf = (location: Directive): string =>
	own(location, 'limit_req')
		.map((d) => d.args.join(' '))
		.join(' + ');

/** Everything a location says but its rate limit, order aside. */
const besidesLimit = (location: Directive): string[] =>
	(location.children ?? [])
		.filter((d) => d.name !== 'limit_req')
		.map((d) => [d.name, ...d.args].join(' '))
		.sort();

/** (a3) what is wrong with the tile door of a server that proxies the API by a regex. */
function tileProblems(locations: Directive[], zones: Directive[]): string[] {
	const api = locations.find((d) => d.args[0] === '~' && /api\/v1/.test(d.args[1] ?? ''));
	if (api === undefined) return [];
	const doors = locations.filter((d) => d.args.join(' ') === `= ${MAP_TILE_LOCATION}`);
	const [door] = doors;
	if (door === undefined || doors.length !== 1) return ['(a3) no single exact map tile location'];
	const zone = /^zone=(\S+) burst=400 nodelay$/.exec(limitOf(door))?.[1];
	const out: string[] = [];
	if (zone === undefined) out.push(`(a3) the tile limit is '${limitOf(door)}'`);
	if (!zones.some((d) => d.args[1]?.startsWith(`zone=${zone}:`) && d.args[2] === 'rate=100r/s'))
		out.push('(a3) the tile zone does not admit 100r/s');
	const sharers = locations.filter((d) => limitOf(d).includes(`zone=${zone} `));
	if (sharers.length !== 1) out.push('(a3) another location counts in the tile zone');
	if (!Bun.deepEquals(besidesLimit(door), besidesLimit(api)))
		out.push('(a3) the tile location differs from the API one beyond its limit');
	return out;
}

function problems(text: string, mediaDir = 'media'): string[] {
	const tree = parse(text);
	const out: string[] = [];
	// zone name → its key
	const zones = new Map<string, string>();
	for (const zone of walk(tree, 'limit_req_zone')) {
		const name =
			zone.args
				.find((arg) => arg.startsWith('zone='))
				?.slice(5)
				.split(':')[0] ?? '';
		zones.set(name, zone.args[0] ?? '');
	}
	const clientMapped = new Set(
		walk(tree, 'map')
			.filter((map) => /^\$(http_|arg_|cookie_)/.test(map.args[0] ?? ''))
			.map((map) => map.args[1] ?? ''),
	);
	for (const [zone, key] of zones) {
		if (clientMapped.has(key))
			out.push(`(a) zone ${zone} is keyed by ${key}, a value the client sets`);
	}
	for (const server of walk(tree, 'server')) {
		const locations = walk(server.children ?? [], 'location');
		out.push(...addressProblems(server, locations));
		out.push(...tileProblems(locations, walk(tree, 'limit_req_zone')));
		// (a) + (b): the engine's API doors
		for (const location of locations) {
			const proxied = own(location, 'proxy_pass').length > 0;
			if (!proxied || !ENGINE_API.test(location.args.join(' '))) continue;
			const where = `location ${location.args.join(' ')}`;
			const limits = own(location, 'limit_req');
			const byAddress =
				limits.length > 0 &&
				limits.every((limit) => {
					const zone = limit.args.find((arg) => arg.startsWith('zone='))?.slice(5) ?? '';
					return zones.get(zone) === '$binary_remote_addr';
				});
			if (!byAddress) out.push(`(a) ${where} is limited by no zone keyed by the source address`);
			for (const limit of location.args.includes(NGINX_UPLOAD_LOCATION) ? limits : []) {
				const burst = Number(limit.args.find((arg) => arg.startsWith('burst='))?.slice(6) ?? 0);
				if (burst < UPLOAD_CHUNKS_AT_ONCE || !limit.args.includes('nodelay'))
					out.push(`(a2) ${where} refuses the client's own burst: ${limit.args.join(' ')}`);
			}
			const buffering = own(location, 'proxy_request_buffering').map((d) => d.args[0]);
			if (!buffering.includes('off')) out.push(`(b) ${where} buffers the request body`);
		}
		// (c): header inheritance
		const security = own(server, 'add_header').map((d) => d.args[0] ?? '');
		if (security.length > 0) {
			for (const location of locations) {
				const names = own(location, 'add_header').map((d) => d.args[0] ?? '');
				if (names.length === 0) continue;
				const lost = security.filter((name) => !names.includes(name));
				if (lost.length > 0)
					out.push(`(c) location ${location.args.join(' ')} drops ${lost.join(', ')}`);
			}
		}
		// (d): the page goes to the engine where the client is served from disk
		const client = locations.find(
			(location) => location.args.at(-1) === '/dedalo/' && own(location, 'alias').length > 0,
		);
		if (client !== undefined) {
			const page = locations.find(
				(location) =>
					location.args[0] === '~' &&
					location.args[1] === enginePagePattern(mediaDir) &&
					own(location, 'proxy_pass').length > 0,
			);
			if (page === undefined)
				out.push('(d) the app page is served from disk, without the engine CSP');
			// A `^~` that itself proxies to the engine shadows nothing: what it takes from the
			// page regex (an `.html` export artifact, RCZ-119) still reaches the engine's CSP.
			// EVERY one is judged (review S2 #0): a first-match search stopped at the trial
			// confs' media `^~` and never saw a later shadow.
			const shadows = locations.filter(
				(location) =>
					location.args[0] === '^~' &&
					(location.args[1] ?? '').startsWith('/dedalo') &&
					!(location.args[1] ?? '').startsWith(`/dedalo/${mediaDir}/`) &&
					own(location, 'proxy_pass').length === 0,
			);
			for (const shadow of shadows) out.push(`(d) ^~ ${shadow.args[1]} shadows the page location`);
		}
	}
	return out;
}

/** How far each policy REACHES into a site (review: a site where a policy finds
 * nothing to judge passes it vacuously). */
interface Reach {
	api: number;
	headered: number;
	client: number;
}

function reach(text: string): Reach {
	const out: Reach = { api: 0, headered: 0, client: 0 };
	for (const server of walk(parse(text), 'server')) {
		const locations = walk(server.children ?? [], 'location');
		const security = own(server, 'add_header').length > 0;
		for (const location of locations) {
			if (own(location, 'proxy_pass').length > 0 && ENGINE_API.test(location.args.join(' ')))
				out.api++;
			if (security && own(location, 'add_header').length > 0) out.headered++;
			if (location.args.at(-1) === '/dedalo/' && own(location, 'alias').length > 0) out.client++;
		}
	}
	return out;
}

// ── the corpus ──────────────────────────────────────────────────────────────

const CERT = { fullchain: '/x/fullchain.pem', key: '/x/privkey.pem' };
const DOCKER_PLANS: readonly Record<string, unknown>[] = [
	{ route: 'docker', entity: 'museo', server_name: 'dedalo.example.org', tls_mode: 'local_ca' },
	{
		route: 'docker',
		entity: 'museo',
		server_name: 'dedalo.example.org',
		tls_mode: 'local_ca',
		media_access_mode: 'false',
	},
];

function corpus(): [string, string][] {
	const sites: [string, string][] = nginxConfFiles().map((file) => [
		file.slice(file.lastIndexOf('/deploy/') + 1),
		readFileSync(file, 'utf8'),
	]);
	for (const variant of HOST_VARIANTS.filter((entry) => entry.web === 'nginx')) {
		const ctx = productionPlanCtx(variant);
		sites.push([`production ${variant.os} ${variant.tls}`, siteText(ctx, CERT)]);
		sites.push([`production ${variant.os} ${variant.tls} stage 1`, siteText(ctx, null)]);
	}
	// The page's own sample site(s): every ```nginx block that holds a server.
	const page = readFileSync(
		join(import.meta.dir, '..', '..', 'docs/install/reverse_proxy.md'),
		'utf8',
	);
	for (const [index, block] of [...page.matchAll(/^```nginx\n([\s\S]*?)^```$/gm)]
		.map((match) => match[1] as string)
		.filter((block) => /^server \{/m.test(block))
		.entries())
		sites.push([`docs/install/reverse_proxy.md sample ${index + 1}`, block]);
	for (const raw of DOCKER_PLANS)
		sites.push([
			`docker ${String(raw.media_access_mode ?? 'gate')}`,
			renderStackNginx(stackPlanCtx(raw)),
		]);
	return sites;
}

// ── (g) the shared memory zones ─────────────────────────────────────────────

interface SharedZone {
	directive: string;
	name: string;
	key: string;
	size: string;
}

interface RecordedZone extends SharedZone {
	since: string;
	retired?: string;
}

const RECORDED: readonly RecordedZone[] = JSON.parse(
	readFileSync(join(import.meta.dir, '../../engineering/nginx_shared_zones.json'), 'utf8'),
).zones;

/** The value of a `<prefix><name>:<size>` argument, split. */
function namedSize(args: readonly string[], prefix: string): [string, string] {
	const [name = '', size = ''] = (args.find((arg) => arg.startsWith(prefix)) ?? '')
		.slice(prefix.length)
		.split(':');
	return [name, size];
}

/** One directive as the shared zone it defines, or null. */
function sharedZone(d: Directive): SharedZone | null {
	const zone = ([name, size]: [string, string], key: string): SharedZone => ({
		directive: d.name,
		name,
		key,
		size,
	});
	if (/^limit_(req|conn)_zone$/.test(d.name))
		return zone(namedSize(d.args, 'zone='), d.args[0] ?? '');
	if (d.name.endsWith('_cache_path')) return zone(namedSize(d.args, 'keys_zone='), '');
	if (d.name === 'ssl_session_cache' && d.args.some((arg) => arg.startsWith('shared:')))
		return zone(namedSize(d.args, 'shared:'), '');
	// an upstream's `zone <name> <size>`
	if (d.name === 'zone') return zone([d.args[0] ?? '', d.args[1] ?? ''], '');
	return null;
}

/** Every shared zone of a site, whatever the block. */
function sharedZones(list: readonly Directive[]): SharedZone[] {
	return list.flatMap((d) => {
		const zone = sharedZone(d);
		return [...(zone === null ? [] : [zone]), ...sharedZones(d.children ?? [])];
	});
}

/** The names of a recorded entry (`<i>`: an instance's part, or nothing). */
function familyOf(entry: RecordedZone): RegExp {
	const [before = '', after] = entry.name.split('<i>');
	return after === undefined
		? new RegExp(`^${before}$`)
		: new RegExp(`^${before}(_(@@INSTANCE@@|[a-z0-9_]+))?${after}$`);
}

/** (g) what is wrong with a site's shared zones, against the record. */
function zoneRecordProblems(text: string): string[] {
	return sharedZones(parse(text)).flatMap((zone) => {
		const recorded = RECORDED.find((entry) => familyOf(entry).test(zone.name));
		if (recorded === undefined)
			return [`(g) shared zone ${zone.name} is not in engineering/nginx_shared_zones.json`];
		if (recorded.retired !== undefined)
			return [`(g) zone ${zone.name} is retired: running hosts hold it under another key`];
		const same = [zone.directive, zone.key, zone.size].join(' ');
		const want = [recorded.directive, recorded.key, recorded.size].join(' ');
		return same === want ? [] : [`(g) zone ${zone.name} is '${same}', shipped as '${want}'`];
	});
}

/** The hand-install page's nginx templates (the renderer's bytes, unfilled). */
function handInstallSites(): [string, string][] {
	const page = readFileSync(join(import.meta.dir, '../../docs/install/manual_install.md'), 'utf8');
	return [...page.matchAll(/<<'EOF'[^\n]*\n([\s\S]*?)\nEOF\n/g)]
		.map((match) => match[1] as string)
		.filter((block) => block.includes('limit_req_zone '))
		.map((block, index) => [`manual_install.md site ${index + 1}`, block]);
}

describe('(g) a shipped shared memory zone keeps its key and size (nginx refuses the reload otherwise)', () => {
	const judged = [...corpus(), ...handInstallSites()];

	test('every zone of every site is the recorded one, and none is retired', () => {
		expect(handInstallSites().length).toBeGreaterThanOrEqual(2);
		expect(judged.flatMap(([, text]) => sharedZones(parse(text))).length).toBeGreaterThan(20);
		for (const [name, text] of judged) expect(zoneRecordProblems(text), name).toEqual([]);
	});

	test('the names of the clash scan are the record: rendered and retired', () => {
		const recorded = (retired: boolean) =>
			RECORDED.filter((e) => e.name.includes('<i>') && (e.retired !== undefined) === retired)
				.map((e) => e.name.replace('dedalo<i>_', ''))
				.sort();
		expect([...NGINX_RATE_ZONES].map(String).sort()).toEqual(recorded(false));
		expect([...RETIRED_NGINX_ZONES].map(String).sort()).toEqual(recorded(true));
		expect(instanceHttpNames('museo').sort()).toEqual([
			'dedalo_museo',
			'dedalo_museo_api',
			'dedalo_museo_api_ip',
			'dedalo_museo_tiles',
			'dedalo_museo_upload',
			'dedalo_museo_upload_ip',
		]);
	});

	test('red: a released name with another key, size or directive, a retired name, an unrecorded zone', () => {
		const site = (zones: string) => `${zones}\nserver { listen 80; }`;
		const ip = 'limit_req_zone $binary_remote_addr zone=dedalo_museo';
		// beta.10's own zones, and what RC1 first made of them
		for (const zones of [
			'limit_req_zone $dedalo_museo_api_key zone=dedalo_museo_api:10m rate=20r/s;',
			`${ip}_api:10m rate=20r/s;`,
			`${ip}_upload:10m rate=100r/s;`,
		])
			expect(zoneRecordProblems(site(zones)).join()).toContain('is retired');
		for (const zones of [
			'limit_req_zone $dedalo_key zone=dedalo_museo_api_ip:10m rate=20r/s;',
			`${ip}_tiles:20m rate=100r/s;`,
			'limit_conn_zone $binary_remote_addr zone=dedalo_museo_tiles:10m;',
			'ssl_session_cache shared:SSL:20m;',
		])
			expect(zoneRecordProblems(site(zones)).join()).toContain('shipped as');
		for (const zones of [
			'proxy_cache_path /x keys_zone=tiles:10m;',
			'upstream x { zone x 64k; server unix:/x; }',
		])
			expect(zoneRecordProblems(site(zones)).join()).toContain('is not in engineering/');
		// the rate is free to change
		expect(zoneRecordProblems(site(`${ip}_api_ip:10m rate=5r/s;`))).toEqual([]);
	});
});

describe('every nginx site the project ships or renders keeps the one policy (RCY-057/188/197/427)', () => {
	const sites = corpus();

	test('the corpus: the three deploy files, every nginx host variant, the docker stack', () => {
		const names = sites.map(([name]) => name);
		expect(names.filter((name) => name.startsWith('deploy/')).length).toBeGreaterThanOrEqual(3);
		expect(names.filter((name) => name.startsWith('production')).length).toBeGreaterThanOrEqual(2);
		expect(names.filter((name) => name.startsWith('docker')).length).toBe(2);
		expect(names.filter((name) => name.startsWith('docs/')).length).toBe(1);
		// the parse reaches the policy's objects in every site (a parse that read nothing is red)
		for (const [name, text] of sites) {
			const tree = parse(text);
			expect(walk(tree, 'server').length, name).toBeGreaterThan(0);
			if (!name.endsWith('stage 1')) {
				expect(walk(tree, 'limit_req').length, name).toBeGreaterThanOrEqual(3);
				expect(walk(tree, 'location').length, name).toBeGreaterThan(5);
			}
		}
	});

	for (const [name, text] of corpus()) {
		test(name, () => {
			expect(problems(text)).toEqual([]);
		});
	}

	test('each policy reaches every site it must judge (no vacuous pass)', () => {
		const reached = sites.map(([name, text]) => [name, reach(text)] as const);
		for (const [name, counts] of reached) {
			if (name.endsWith('stage 1')) continue;
			expect(counts.api, `${name}: (a)/(b) judged no API location`).toBeGreaterThan(0);
			expect(
				counts.headered,
				`${name}: (c) judged no location with its own headers`,
			).toBeGreaterThan(0);
		}
		// (d) judges the sites that serve the client from disk: at least the deploy files
		// and the production renders (measured 2026-12-11)
		const client = reached.filter(([, counts]) => counts.client > 0).map(([name]) => name);
		expect(client.filter((name) => name.startsWith('deploy/')).length).toBeGreaterThanOrEqual(1);
		expect(client.filter((name) => name.startsWith('production')).length).toBeGreaterThanOrEqual(1);
	});

	describe('red: each policy, broken in one site, is reported', () => {
		const deploy = readFileSync(
			nginxConfFiles().find((file) => file.endsWith('/nginx.conf')) as string,
			'utf8',
		);
		const production = siteText(
			productionPlanCtx(HOST_VARIANTS.find((entry) => entry.web === 'nginx') as never),
			CERT,
		);
		const broken = (text: string, from: string | RegExp, to: string): string => {
			const out = text.replace(from, to);
			expect(out).not.toBe(text);
			return out;
		};

		test('(a) a Content-Range-keyed zone (the pre-fix shape)', () => {
			const text = broken(
				deploy,
				'limit_req_zone $binary_remote_addr zone=dedalo_api_ip:',
				'map $http_content_range $dedalo_api_key { "" $binary_remote_addr; default ""; }\nlimit_req_zone $dedalo_api_key zone=dedalo_api_ip:',
			);
			expect(problems(text).join('\n')).toContain(
				'(a) zone dedalo_api_ip is keyed by $dedalo_api_key',
			);
		});

		test('(a) an API location with no limit / a constant key', () => {
			expect(
				problems(
					broken(production, /\t\tlimit_req zone=\S+_api_ip burst=40 nodelay;\n/, ''),
				).join(),
			).toContain('(a) location ~ ^/(api/v1/|dedalo/core/api/) is limited by no zone');
			expect(
				problems(
					broken(
						deploy,
						'limit_req_zone $binary_remote_addr zone=dedalo_upload_ip',
						'limit_req_zone $server_name zone=dedalo_upload_ip',
					),
				).join(),
			).toContain('(a) location ^~ /__dedalo_upload/ is limited by no zone');
		});

		test('(a2) the upload door in the API zone, or with a small burst (SEC7-014/208 shape)', () => {
			expect(UPLOAD_CHUNKS_AT_ONCE).toBeGreaterThan(40);
			const door = 'limit_req zone=dedalo_upload_ip burst=100 nodelay;';
			for (const shape of [
				`limit_req zone=dedalo_api_ip burst=40 nodelay; ${door}`,
				'limit_req zone=dedalo_upload_ip burst=20 nodelay;',
			])
				expect(problems(broken(deploy, door, shape)).join()).toContain(
					"(a2) location ^~ /__dedalo_upload/ refuses the client's own burst",
				);
		});

		test('(a3) tiles: no door, the API zone, a small burst, a lost header, a shared zone', () => {
			// the path is the engine's own door, matched exactly: the one with a slash is not it
			const door = EDGE_ROUTES.find((route) => route.id === 'map_tile');
			if (door === undefined) throw new Error('no map_tile door');
			expect(edgeRouteMatches(door, 'GET', MAP_TILE_LOCATION)).toBe(true);
			expect(edgeRouteMatches(door, 'GET', `${MAP_TILE_LOCATION}/`)).toBe(false);
			const limit = 'limit_req zone=dedalo_tiles burst=400 nodelay;';
			const at = deploy.indexOf(`location = ${MAP_TILE_LOCATION}`);
			const inDoor = (from: string, to: string): string =>
				deploy.slice(0, at) + broken(deploy.slice(at), from, to);
			for (const [text, said] of [
				[inDoor(MAP_TILE_LOCATION, `${MAP_TILE_LOCATION}/`), 'no single exact'],
				[inDoor(limit, 'limit_req zone=dedalo_api_ip burst=40 nodelay;'), 'the tile limit is'],
				[inDoor(limit, 'limit_req zone=dedalo_tiles burst=400;'), 'the tile limit is'],
				[inDoor(limit, 'limit_req zone=dedalo_api_ip burst=400 nodelay;'), 'does not admit 100r/s'],
				[
					broken(
						deploy,
						'limit_req zone=dedalo_upload_ip burst=100',
						'limit_req zone=dedalo_tiles burst=100',
					),
					'another location counts',
				],
				[inDoor('proxy_read_timeout 300s;', ''), 'differs from the API one'],
			] as const)
				expect(problems(text).join('\n')).toContain(said);
		});

		test('(b) a buffered API body', () => {
			expect(
				problems(
					broken(production, /proxy_request_buffering off;/, 'proxy_request_buffering on;'),
				).join(),
			).toContain('(b) location ~ ^/(api/v1/|dedalo/core/api/) buffers the request body');
		});

		test('(f) one proxied location that leaves the address header to the client', () => {
			const line = 'proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;';
			const artifact = new RegExp(
				`(location \\^~ /dedalo/export/artifact/ \\{[^}]*?)${line.replace(/\$/g, '\\$')}`,
			);
			for (const text of [deploy, production])
				expect(problems(broken(text, artifact, '$1'))).toEqual([
					'(f) location ^~ /dedalo/export/artifact/ does not write X-Forwarded-For',
				]);
		});

		test('(c) a nested location that drops the security set', () => {
			const text = broken(
				deploy,
				/(\t\t\tadd_header X-Frame-Options "SAMEORIGIN" always;\n)(\t\t\tadd_header Referrer-Policy[^\n]*\n\t\t\tadd_header Cache-Control "public)/,
				'$2',
			);
			expect(problems(text).join()).toContain('drops X-Frame-Options');
		});

		test('(d) the page location gone, or shadowed by ^~', () => {
			const page = enginePagePattern('media');
			expect(
				problems(broken(production, `location ~ "${page}"`, 'location ~ "^/nothing$"')).join(),
			).toContain('(d) the app page is served from disk');
			expect(
				problems(broken(production, 'location /dedalo/ {', 'location ^~ /dedalo/ {')).join(),
			).toContain('(d) ^~ /dedalo/ shadows the page location');
			// the artifact prefix served from disk instead of proxied: it shadows
			expect(
				problems(
					broken(
						production,
						/location \^~ \/dedalo\/export\/artifact\/ \{[^}]*\}/,
						'location ^~ /dedalo/export/artifact/ { root /srv; }',
					),
				).join(),
			).toContain('(d) ^~ /dedalo/export/artifact/ shadows the page location');
			// …and in a trial conf, whose media `^~` comes first (review S2 #0)
			const trial = readFileSync(
				nginxConfFiles().find((file) => file.endsWith('/nginx.simple.conf')) as string,
				'utf8',
			);
			expect(problems(trial)).toEqual([]);
			expect(
				problems(
					broken(
						trial,
						/location \^~ \/dedalo\/export\/artifact\/ \{[^}]*\}/,
						'location ^~ /dedalo/export/artifact/ { root /srv; }',
					),
				).join(),
			).toContain('(d) ^~ /dedalo/export/artifact/ shadows the page location');
		});
	});
});

describe('the security set the renderer repeats is the one this gate asks of deploy/', () => {
	test('site.ts PROXY_SITE_HEADERS ⊆ the reference TLS file server set', () => {
		const deploy = parse(
			readFileSync(nginxConfFiles().find((file) => file.endsWith('/nginx.conf')) as string, 'utf8'),
		);
		const server = walk(deploy, 'server').find((s) => own(s, 'add_header').length > 0);
		const names = own(server as Directive, 'add_header').map((d) => d.args[0]);
		for (const [name] of PROXY_SITE_HEADERS) expect(names).toContain(name);
	});

	// …and SAY what the renderer says: every `add_header` of a PROXY_SITE_HEADERS name, in
	// every shipped nginx file, at every level (server and nested location), carries the
	// renderer's value — the name check above would pass a `DENY` frame policy.
	test('every deploy/ add_header of a proxy-site header carries the renderer value', () => {
		const expected = new Map(
			PROXY_SITE_HEADERS.map(([name, value]) => [name.toLowerCase(), value]),
		);
		const seen: string[] = [];
		for (const file of nginxConfFiles()) {
			for (const directive of walk(parse(readFileSync(file, 'utf8')), 'add_header')) {
				const [name = '', value = ''] = directive.args;
				const want = expected.get(name.toLowerCase());
				if (want === undefined) continue;
				seen.push(name);
				expect(value, `${file}: add_header ${name}`).toBe(want);
			}
		}
		// floored: the reference files do carry the set (an emptied corpus is not a pass)
		expect(new Set(seen.map((name) => name.toLowerCase()))).toEqual(new Set(expected.keys()));
	});

	// Q4.3 (2026-12-20): two header sets, two names — the ENGINE's (on every response it
	// serves, with the page CSP) and the PROXY SITE's (rendered into nginx/Apache, with
	// HSTS). They were both `SECURITY_HEADERS`. Where they name the same header they must
	// say the same thing, or a page served through the proxy carries one policy and the
	// same page served by the engine (dev, a socket probe) another.
	test('the engine set and the proxy site set agree on every header both carry', () => {
		const engine = new Map(
			Object.entries(ENGINE_RESPONSE_HEADERS).map(([name, value]) => [name.toLowerCase(), value]),
		);
		const shared = PROXY_SITE_HEADERS.filter(([name]) => engine.has(name.toLowerCase()));
		// floored: the three this rule exists for — a rename on either side cannot empty it
		expect(shared.map(([name]) => name).sort()).toEqual([
			'Referrer-Policy',
			'X-Content-Type-Options',
			'X-Frame-Options',
		]);
		for (const [name, value] of shared) expect(engine.get(name.toLowerCase())).toBe(value);
	});
});
