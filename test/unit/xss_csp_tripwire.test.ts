/**
 * TRIPWIRE: the app Content-Security-Policy stays XSS-safe and boot-consistent
 * (XSS-02, 2026-07-28 audit).
 *
 * (1) SECURITY-CRITICAL: `script-src` carries NEITHER `'unsafe-inline'` NOR
 *     `'unsafe-hashes'`. That absence is what makes an injected inline handler
 *     (`<img onerror=…>`), inline `<script>` or `javascript:` URL non-executing
 *     — the whole compensating control for stored XSS through CKEditor
 *     rich-text (component_text_area). A future "just add 'unsafe-inline' to fix
 *     a widget" edit re-opens the class; it fails here first.
 * (2) BOOT-CONSISTENT: the `'sha256-…'` in `script-src` equals a fresh hash of
 *     the ONE inline script the page ships (index.html's importmap). If that
 *     block is edited without updating the hash, the browser refuses the
 *     importmap and the app does not boot — caught here, not in production.
 * (3) The CSP is actually applied (present in ENGINE_RESPONSE_HEADERS).
 * (4) FEATURE-CONSISTENT (2026-08-08, WC-2026-08-08-csp-connect-src-update-masters):
 *     `connect-src` carries every update master this install is configured to
 *     pull from, and `script-src`/`object-src` carry none of them. Both update
 *     panels interrogate a master FROM THE BROWSER, so a missing origin refuses
 *     the fetch before it leaves and the panel reports a network failure while
 *     the server-to-server probe beside it still says READY. The derivation is
 *     also pinned on SYNTHETIC entries, because a master is configured on a
 *     CLIENT box and not on a MASTER box — i.e. the config-derived half goes
 *     vacuous exactly where this engine is developed.
 * (5) TILES COME FROM THE SERVER (map tile proxy): `img-src` admits no OpenStreetMap
 *     wildcard or Carto host (only the ONE exact `tile.openstreetmap.org`, which the browser of
 *     an installation without a public origin loads directly) and is pinned as an EXACT list (`'self'`, `data:`, `blob:`, the media origin,
 *     `DIRECT_TILE_HOSTS`: a scheme-wide `https:`, a wildcard or any other host fails, and the
 *     check that says so is itself driven on synthetic lists), and the tile hosts it still
 *     names (`DIRECT_TILE_HOSTS`, now the ONE OpenStreetMap host: the core names no
 *     third-party provider) are EXACTLY the
 *     hosts the client still draws from directly — so a host leaves the policy in the
 *     change that moves its last direct use, and a direct use cannot appear without a
 *     host the policy was never given. Read from the client source, not from a list, and
 *     from EVERY non-library script of `client/` and `tools/` (a tool lands its own client
 *     code under `tools/<tool>/js`): the AST of each file that builds a Leaflet tile, WMS or
 *     image layer, whatever the quote style, template literal, concatenation or variable
 *     that spells the address. The scope is the constructor, not the file: an address a layer
 *     is handed that the scan cannot read — a call, a member, a variable it cannot resolve — is
 *     a failure, because the policy cannot be proved for it, and a layer built on the proxy
 *     (`get_tile_url`) is the one form that needs no host — beside `get_direct_tile_url`, the
 *     template of an ontology default declared `delivery: 'direct'` (ONE site), whose exact host
 *     the served policy carries at run time: the CONFIGURED half of img-src
 *     (geo/direct_tile_hosts.ts), pinned by the configured-host tests (static policy + exactly
 *     those hosts, img-src only, plain DNS names only).
 * (6) EXACT, NEVER DENIED BY LIST (RCY-397): EVERY directive of the static policy — `script-src`
 *     and `connect-src` above all — equals an allowlist whose every non-keyword source names
 *     where it comes from (index.html's importmap hash, DEDALO_MEDIA_WEB_BASE, ONTOLOGY_SERVERS +
 *     CODE_SERVERS, DIRECT_TILE_HOSTS), read from config here rather than from the builder. A
 *     `'unsafe-inline'`/`://` denylist passed `https:`, `*`, `data:` and a bare host — each of
 *     which re-opens stored XSS (script-src) or exfiltration (connect-src). The check itself is
 *     driven on synthetic widened lists.
 */

import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { config } from '../../src/config/config.ts';
import {
	APP_CSP,
	appCsp,
	buildEmbedDirectives,
	DIRECT_TILE_HOSTS,
	deriveUpdateMasterOrigins,
	ENGINE_RESPONSE_HEADERS,
	MEDIA_CSP_EMBED_SOURCE,
	MEDIA_CSP_ORIGIN,
	UPDATE_MASTER_CSP_ORIGINS,
} from '../../src/core/api/static_asset.ts';
import {
	configuredDirectTileHosts,
	cspSafeHosts,
	nextDirectTileHostsTicket,
	setConfiguredDirectTileHosts,
} from '../../src/core/geo/direct_tile_hosts.ts';
import { findBuiltinSource } from '../../src/core/geo/tile_proxy/builtin_sources.ts';

import { type AstNode, nameOf, walkAst } from '../helpers/ast_walk.ts';
import { browserSources } from '../helpers/browser_corpus.ts';

const ROOT = join(import.meta.dir, '..', '..');

/** The one directive's source list, e.g. script-src → ["'self'", "blob:", …]. */
function directive(csp: string, name: string): string[] {
	const seg = csp.split(';').find((s) => s.trim().startsWith(`${name} `));
	return seg ? seg.trim().slice(name.length).trim().split(/\s+/) : [];
}

/**
 * What is wrong with an `img-src` source list: every source that is not one the policy is
 * BUILT from, and every tile host it lacks. The allowed set is closed — `'self'` (which admits
 * the same-origin tile proxy), `data:`, `blob:`, the configured media origin and the direct
 * tile hosts — and a scheme-wide source (`https:`, `http:`), a wildcard or any other host is a
 * problem wherever it sits. A source repeated beyond its single place is reported too.
 */
function imgSrcProblems(
	sources: readonly string[],
	mediaOrigin: string,
	tileHosts: readonly string[],
): string[] {
	const allowed = new Set<string>([
		"'self'",
		'data:',
		'blob:',
		...(mediaOrigin === '' ? [] : [mediaOrigin]),
		...tileHosts,
	]);
	const seen = new Set<string>();
	const problems: string[] = [];
	for (const source of sources) {
		if (!allowed.has(source) || seen.has(source)) problems.push(source);
		seen.add(source);
	}
	for (const host of tileHosts) {
		if (!seen.has(host)) problems.push(`missing ${host}`);
	}
	return problems;
}

/**
 * What is wrong with a directive's source list against its EXACT allowlist: every source the
 * allowlist does not name, every source repeated beyond its one place, and every allowed source
 * that is absent. An allowlist, never a denylist (RCY-397): a scheme-wide source (`https:`), a
 * wildcard, `data:`, a bare host (`cdn.example.org`) or a duplicated `blob:` spells nothing a
 * denylist of `'unsafe-inline'` / `://` looks for, and each one re-opens stored XSS in
 * `script-src` (or exfiltration in `connect-src`).
 */
function exactListProblems(sources: readonly string[], allowed: readonly string[]): string[] {
	const allowedSet = new Set(allowed);
	const seen = new Set<string>();
	const problems: string[] = [];
	for (const source of sources) {
		if (!allowedSet.has(source) || seen.has(source)) problems.push(source);
		seen.add(source);
	}
	for (const source of allowed) {
		if (!seen.has(source)) problems.push(`missing ${source}`);
	}
	return problems;
}

/** The fresh sha256 source of the ONE inline script the page ships (index.html's importmap). */
function importmapHashSource(): string {
	const html = readFileSync(join(ROOT, 'client/dedalo/core/page/index.html'), 'utf8');
	const importmap = html.match(/<script type="importmap">([\s\S]*?)<\/script>/)?.[1] ?? '';
	return `'sha256-${createHash('sha256').update(importmap).digest('base64')}'`;
}

/**
 * The media origin read from its CONFIG source (`DEDALO_MEDIA_WEB_BASE` → config.media.webBase),
 * not from the builder's own constant: an absolute base on another origin is the one media host
 * a directive may name; a relative base is same-origin and `'self'` covers it.
 */
function configuredMediaOrigin(): string {
	const base = config.media.webBase;
	return /^https?:\/\//.test(base) ? (URL.parse(base)?.origin ?? '') : '';
}

/** The configured update masters (ONTOLOGY_SERVERS / CODE_SERVERS), by the rule pinned on synthetic entries below. */
function configuredUpdateMasterOrigins(): readonly string[] {
	return deriveUpdateMasterOrigins([...config.ontologyIo.servers, ...config.update.codeServers]);
}

/** The envelope prefix (object-src + frame-src): the configured media base + the image folder. */
function configuredEmbedSource(): string {
	return configuredMediaOrigin() === ''
		? ''
		: `${config.media.webBase}${config.media.image.folder}/`;
}

/**
 * The WHOLE static page policy (no configured direct tile host), directive by directive, each an
 * EXACT allowlist whose every non-keyword value names where it comes from: the importmap hash
 * from index.html, the media origin / envelope prefix from DEDALO_MEDIA_WEB_BASE, the update
 * masters from ONTOLOGY_SERVERS + CODE_SERVERS, the tile hosts from DIRECT_TILE_HOSTS. Nothing
 * else — no scheme-wide source, wildcard or literal host — is in any list.
 */
function expectedStaticPolicy(): [string, string[]][] {
	const media = configuredMediaOrigin();
	const withMediaOrigin = (sources: string[]): string[] =>
		media === '' ? sources : [...sources, media];
	const embed = configuredEmbedSource();
	const withEmbed = (sources: string[]): string[] => (embed === '' ? sources : [...sources, embed]);
	return [
		['default-src', ["'self'"]],
		// 'unsafe-eval': ledgered residue (third-party libs build functions from strings — see the
		// static_asset.ts header census); it does not weaken the no-unsafe-inline control
		['script-src', ["'self'", "'unsafe-eval'", 'blob:', importmapHashSource()]],
		['worker-src', ["'self'", 'blob:']],
		['style-src', ["'self'", "'unsafe-inline'"]],
		['img-src', [...withMediaOrigin(["'self'", 'data:', 'blob:']), ...DIRECT_TILE_HOSTS]],
		['media-src', withMediaOrigin(["'self'", 'blob:'])],
		['font-src', ["'self'", 'data:']],
		['connect-src', [...withMediaOrigin(["'self'", 'blob:']), ...configuredUpdateMasterOrigins()]],
		['frame-src', withEmbed(["'self'", 'blob:'])],
		['frame-ancestors', ["'self'"]],
		['object-src', withEmbed(["'self'"])],
		['base-uri', ["'self'"]],
		['form-action', ["'self'"]],
	];
}

/** A policy as ordered [directive, sources] pairs — every directive, a repeated one included. */
function parsePolicy(csp: string): [string, string[]][] {
	return csp
		.split(';')
		.map((segment) => segment.trim())
		.filter((segment) => segment !== '')
		.map((segment) => {
			const [name = '', ...sources] = segment.split(/\s+/);
			return [name, sources];
		});
}

/** The exact allowlist of one directive of the static policy. */
function allowedFor(name: string): string[] {
	return expectedStaticPolicy().find(([directiveName]) => directiveName === name)?.[1] ?? [];
}

/** The widenings no code- or data-carrying directive may gain, whatever the denylist would say. */
const WIDENINGS: readonly string[] = [
	'https:',
	'http:',
	'ws:',
	'wss:',
	'*',
	'data:',
	'filesystem:',
	'cdn.example.org',
	'*.example.org',
	'https://cdn.example.org',
	"'unsafe-inline'",
	"'unsafe-hashes'",
	"'strict-dynamic'",
	"'nonce-abc'",
];

describe('XSS-02 — enforcing app CSP', () => {
	test('script-src forbids unsafe-inline / unsafe-hashes (the stored-XSS control)', () => {
		const scriptSrc = directive(APP_CSP, 'script-src');
		expect(scriptSrc.length).toBeGreaterThan(0);
		expect(scriptSrc).not.toContain("'unsafe-inline'");
		expect(scriptSrc).not.toContain("'unsafe-hashes'");
	});

	test("script-src is EXACTLY 'self', 'unsafe-eval', blob: and the importmap hash (no-remote-code, RC-01)", () => {
		// ABSOLUTE: code loads from this app origin only, ever. An exact list, not a '://' denylist
		// (RCY-397): `https:`, `*`, `data:` or a bare `cdn.example.org` carry no '://' and would let
		// a stored `<script src=…>` run in a curator's session.
		const scriptSrc = directive(APP_CSP, 'script-src');
		expect(exactListProblems(scriptSrc, allowedFor('script-src'))).toEqual([]);
		expect(scriptSrc).toEqual(["'self'", "'unsafe-eval'", 'blob:', importmapHashSource()]);
	});

	test('connect-src is EXACTLY self, blob:, the configured media origin and the configured update masters', () => {
		// Two CONFIG-DERIVED classes, never a hardcoded one: the install's OWN media host
		// (DEDALO_MEDIA_WEB_BASE — split-origin installs fetch the transcription WAV from it) and the
		// update masters it is configured to pull from (ONTOLOGY_SERVERS / CODE_SERVERS — both panels
		// interrogate them FROM THE BROWSER). Read from config here, not from the builder's constants,
		// so the builder cannot both widen and agree with itself. Anything else — a scheme-wide source,
		// a wildcard, data:, a bare or scheme-qualified host — is an exfiltration channel and fails.
		const connectSrc = directive(APP_CSP, 'connect-src');
		expect(exactListProblems(connectSrc, allowedFor('connect-src'))).toEqual([]);
		expect(connectSrc).toEqual(allowedFor('connect-src'));
		// the builder's config-derived constants ARE the config (no second source of a host)
		expect(MEDIA_CSP_ORIGIN).toBe(configuredMediaOrigin());
		expect([...UPDATE_MASTER_CSP_ORIGINS]).toEqual([...configuredUpdateMasterOrigins()]);
	});

	test('EVERY directive of the static policy is EXACTLY its allowlist — none added, dropped, repeated or widened', () => {
		// The whole policy, so no directive is left on a denylist: a second `script-src` segment, a
		// new directive, or a widened worker-src/style-src/media-src/font-src/default-src goes red.
		expect(parsePolicy(APP_CSP)).toEqual(expectedStaticPolicy());
	});

	test('the exact-list check refuses every widening of script-src and connect-src (SYNTHETIC, box-independent)', () => {
		// Driven on synthetic lists so the check itself is proved, not only today's policy: a
		// widening wherever it sits in the list, a repeated allowed source, a missing one.
		for (const name of ['script-src', 'connect-src']) {
			const sound = allowedFor(name);
			expect(sound.length, name).toBeGreaterThan(0);
			expect(exactListProblems(sound, sound), name).toEqual([]);
			for (const wide of WIDENINGS) {
				expect(exactListProblems([...sound, wide], sound), `${name} + ${wide}`).toEqual([wide]);
				expect(exactListProblems([wide, ...sound], sound), `${wide} + ${name}`).toEqual([wide]);
			}
			// blob: is allowed once; a second one (or any repeat) is still a problem
			expect(exactListProblems([...sound, 'blob:'], sound), `${name} blob: twice`).toEqual([
				'blob:',
			]);
			expect(exactListProblems(sound.slice(1), sound), `${name} missing`).toEqual([
				`missing ${sound[0]}`,
			]);
		}
		// a master is admitted only when configured: an unconfigured one is a stray host
		const master = 'https://master.example.org';
		expect(
			exactListProblems([...allowedFor('connect-src'), master], allowedFor('connect-src')),
		).toEqual([master]);
		expect(exactListProblems(["'self'", 'blob:', master], ["'self'", 'blob:', master])).toEqual([]);
		// …and the whole-policy comparison sees a repeated directive the per-directive reader skips
		const doubled = `${APP_CSP}; script-src https:`;
		expect(directive(doubled, 'script-src')).toEqual(directive(APP_CSP, 'script-src'));
		expect(parsePolicy(doubled)).not.toEqual(expectedStaticPolicy());
	});

	test('every configured update master reaches connect-src — and never script-src', () => {
		// The failure this pins is silent and total: without the master's origin
		// in connect-src the browser refuses the fetch before it leaves, and the
		// update panel dies with `Max retries reached, request failed` while the
		// server-to-server reachability probe beside it still reports the master
		// READY (observed live 2026-08-08). Deriving the list is what keeps a
		// configured master and a reachable master the same set.
		const configured = [...config.ontologyIo.servers, ...config.update.codeServers].filter(
			(entry) => /^https?:\/\//.test(entry.url),
		);
		expect(UPDATE_MASTER_CSP_ORIGINS.length).toBe(
			new Set(configured.map((entry) => new URL(entry.url).origin)).size,
		);
		const connectSrc = directive(APP_CSP, 'connect-src');
		const scriptSrc = directive(APP_CSP, 'script-src');
		for (const origin of UPDATE_MASTER_CSP_ORIGINS) {
			expect(connectSrc, `connect-src must carry the configured master ${origin}`).toContain(
				origin,
			);
			// A master hands us ONTOLOGY DATA. It must never be able to hand us code.
			expect(scriptSrc).not.toContain(origin);
			expect(directive(APP_CSP, 'object-src')).not.toContain(origin);
		}
	});

	test('the master-origin derivation holds on SYNTHETIC entries (box-independent)', () => {
		// A master IS configured on a client box and NOT on a master box, so the
		// assertions above go vacuous exactly where this engine is developed.
		// These pin the rules themselves.
		expect(
			deriveUpdateMasterOrigins([
				{ url: 'https://master.dedalo.dev/dedalo/core/api/v1/json/' },
				{ url: 'http://192.168.1.7:4000/dedalo/core/api/v1/json/' },
			]),
		).toEqual(['https://master.dedalo.dev', 'http://192.168.1.7:4000']);

		// The PATH is dropped: a source carrying one would narrow the policy to
		// that single endpoint and break every other call to the same master.
		expect(deriveUpdateMasterOrigins([{ url: 'https://m.example/a/b/c' }])).toEqual([
			'https://m.example',
		]);

		// Two entries on one host (ontology + code master) collapse to one source.
		expect(
			deriveUpdateMasterOrigins([
				{ url: 'https://m.example/dedalo/core/api/v1/json/' },
				{ url: 'https://m.example/core/api/v1/json/' },
			]),
		).toEqual(['https://m.example']);

		// The port is part of the origin — a master on :4000 does not admit :80.
		expect(deriveUpdateMasterOrigins([{ url: 'http://m.example:4000/x' }])).toEqual([
			'http://m.example:4000',
		]);

		// Nothing unreachable, non-network or malformed widens the policy.
		expect(
			deriveUpdateMasterOrigins([
				{ url: '/relative/path' },
				{ url: '' },
				{ url: 'file:///etc/passwd' },
				{ url: 'javascript:alert(1)' },
				{ url: 'data:text/html,x' },
				{ url: 'not a url at all' },
				{ url: 'https://' },
			]),
		).toEqual([]);
	});

	test('object-src is EXACTLY self + the path-scoped envelope prefix (MEDIA-03)', () => {
		// component_image's default edit view hosts the server-generated SVG
		// envelope as <object type="image/svg+xml"> (client
		// component_image/js/view_default_edit_image.js render_image_node), so
		// `object-src 'none'` rendered every edit-view image blank. What replaces
		// it must stay EXACT, not merely "not obviously bad": <object> opens a
		// nested browsing context, so any source added here is a place an SVG's
		// script can execute. An allowlist, deliberately — a denylist here passed
		// `data:`, `blob:`, `https:` and `*.host.example` unmoved (each is one
		// whitespace-split token containing neither '*' alone nor '://'), i.e. it
		// would have been green for exactly the widenings it advertised guarding.
		// The header selection this leans on is gated corpus-independently by
		// media_serving.test.ts::svgSafetyHeaders (the MEDIA-03 route cases there
		// need an .svg on disk and SKIP without one).
		const objectSrc = directive(APP_CSP, 'object-src');
		expect(objectSrc).toEqual(
			MEDIA_CSP_EMBED_SOURCE === '' ? ["'self'"] : ["'self'", MEDIA_CSP_EMBED_SOURCE],
		);
		if (MEDIA_CSP_EMBED_SOURCE !== '') {
			// Path-scoped to the envelope folder — never the bare media host, which
			// also serves uploader-supplied svg/ files. A trailing '/' is what makes
			// CSP treat it as a prefix rather than one exact file. (Since MEDIA-03
			// those uploader files are served `attachment` + sandboxed by the
			// generated rules too, but the scoping is the control that does not
			// depend on the web server being configured correctly.)
			expect(MEDIA_CSP_EMBED_SOURCE.startsWith(`${MEDIA_CSP_ORIGIN}/`)).toBe(true);
			expect(MEDIA_CSP_EMBED_SOURCE.endsWith(`${config.media.image.folder}/`)).toBe(true);
			expect(objectSrc).not.toContain(MEDIA_CSP_ORIGIN);
		}
	});

	test('the embed directives agree on a SYNTHETIC split-origin media host', () => {
		// BOX-INDEPENDENT, and that is the whole point of this case: under `bun test`
		// media is same-origin, so MEDIA_CSP_EMBED_SOURCE is '' and every assertion
		// about the split-origin shape below is vacuous on this machine. The
		// pre-existing object-src gate had the same blind spot, which is exactly how
		// frame-src and object-src came to disagree without anything going red.
		const synthetic = 'https://media.example/dedalo/media/image/';
		const built = buildEmbedDirectives(synthetic);
		expect(built.frameSrc).toBe(`frame-src 'self' blob: ${synthetic}`);
		expect(built.objectSrc).toBe(`object-src 'self' ${synthetic}`);
		// THE INVARIANT: whatever off-origin source one embed directive admits, the
		// other admits too. An <object> loading a document opens a nested browsing
		// context, which Chrome checks against BOTH — so a source in one and not the
		// other is a policy that contradicts itself, and the symptom is a blank image
		// in every component_image edit view on a split-origin install.
		const offOrigin = (directiveText: string): string[] =>
			directiveText.split(' ').filter((source) => source.includes('://'));
		expect(offOrigin(built.frameSrc)).toEqual([synthetic]);
		expect(offOrigin(built.frameSrc)).toEqual(offOrigin(built.objectSrc));
		// And never the bare host: the uploader-supplied population lives under svg/,
		// which this prefix excludes.
		expect(built.frameSrc).not.toContain(' https://media.example ');
		// Same-origin install: no off-origin source anywhere, and no dangling space.
		const empty = buildEmbedDirectives('');
		expect(empty.frameSrc).toBe("frame-src 'self' blob:");
		expect(empty.objectSrc).toBe("object-src 'self'");
	});

	test('frame-src carries the SAME envelope source as object-src (2026-08-24)', () => {
		// MEASURED IN CHROME, not reasoned: an `<object>` that loads a document opens
		// a nested browsing context, and Chrome checks it against `frame-src` as well
		// as `object-src`. With the prefix in object-src ONLY, a split-origin install
		// reported
		//   Framing 'http://<media host>/' violates … "frame-src 'self' blob:"
		// and every image in the component_image edit view rendered blank — the exact
		// symptom `object-src 'none'` used to produce. A policy whose two embed
		// directives disagree is a policy that contradicts itself, and the
		// contradiction is invisible until a split-origin install opens an image.
		const frameSrc = directive(APP_CSP, 'frame-src');
		const objectSrc = directive(APP_CSP, 'object-src');
		expect(frameSrc).toEqual(
			MEDIA_CSP_EMBED_SOURCE === ''
				? ["'self'", 'blob:']
				: ["'self'", 'blob:', MEDIA_CSP_EMBED_SOURCE],
		);
		// The invariant, stated as such: whatever media source either one admits,
		// both admit — and it is never the bare host.
		const mediaOf = (sources: string[]): string[] =>
			sources.filter((source) => source.includes('://'));
		expect(mediaOf(frameSrc)).toEqual(mediaOf(objectSrc));
		if (MEDIA_CSP_EMBED_SOURCE !== '') {
			expect(frameSrc).not.toContain(MEDIA_CSP_ORIGIN);
		}
	});

	test('the configured media origin reaches media/img/connect — and never script', () => {
		if (MEDIA_CSP_ORIGIN === '') {
			// Same-origin install: 'self' covers media; nothing to add anywhere.
			// Any absolute origin still in the policy must then be an update
			// master — the only other config-derived source (asserted above).
			for (const name of ['media-src', 'img-src', 'script-src', 'object-src']) {
				for (const src of directive(APP_CSP, name)) {
					expect(src.includes('://'), `${name} must carry no absolute origin: ${src}`).toBe(false);
				}
			}
			return;
		}
		for (const name of ['media-src', 'img-src', 'connect-src']) {
			expect(
				directive(APP_CSP, name),
				`${name} must carry the configured media origin (split-origin installs play no media without it)`,
			).toContain(MEDIA_CSP_ORIGIN);
		}
		expect(directive(APP_CSP, 'script-src')).not.toContain(MEDIA_CSP_ORIGIN);
	});

	test('the importmap hash matches index.html (edit without rehash = no boot)', () => {
		const html = readFileSync(join(ROOT, 'client/dedalo/core/page/index.html'), 'utf8');
		const match = html.match(/<script type="importmap">([\s\S]*?)<\/script>/);
		const importmap = match?.[1];
		expect(importmap, 'index.html must ship exactly one importmap').toBeString();
		const fresh = `sha256-${createHash('sha256')
			.update(importmap ?? '')
			.digest('base64')}`;
		expect(
			APP_CSP.includes(`'${fresh}'`),
			`APP_CSP script-src must carry the importmap hash '${fresh}'`,
		).toBe(true);
	});

	test('the CSP is actually served', () => {
		// with no configured direct host, exactly the static policy (an earlier file in the same
		// process may have loaded some: this leg pins the empty case itself, then restores)
		const before = configuredDirectTileHosts();
		try {
			setConfiguredDirectTileHosts([], nextDirectTileHostsTicket());
			expect(ENGINE_RESPONSE_HEADERS['Content-Security-Policy']).toBe(APP_CSP);
		} finally {
			setConfiguredDirectTileHosts(before, nextDirectTileHostsTicket());
		}
	});

	test('the direct-host holder is a LEAF: it imports nothing (static_asset reads it on every response)', () => {
		const text = readFileSync(join(ROOT, 'src/core/geo/direct_tile_hosts.ts'), 'utf8');
		expect(text.match(/^\s*(?:import|export\s+[^;\n]*\sfrom)\b.*$/gm) ?? []).toEqual([]);
		expect(text).not.toMatch(/\bimport\s*\(/);
	});

	test('CONFIGURED direct hosts: the served img-src is the static policy plus EXACTLY the hosts of the direct map-source defaults, read per response', () => {
		const before = configuredDirectTileHosts();
		try {
			const older = nextDirectTileHostsTicket();
			expect(
				setConfiguredDirectTileHosts(
					['tiles.example.org', 'Other.Example.NET'],
					nextDirectTileHostsTicket(),
				),
			).toBe(true);
			const served = ENGINE_RESPONSE_HEADERS['Content-Security-Policy'] ?? '';
			expect(served).toBe(appCsp(['other.example.net', 'tiles.example.org']));
			expect(directive(served, 'img-src')).toEqual([
				...directive(APP_CSP, 'img-src'),
				'other.example.net',
				'tiles.example.org',
			]);
			// img-src ONLY: a configured host never reaches a directive that runs code
			for (const name of ['script-src', 'worker-src', 'connect-src', 'frame-src', 'object-src']) {
				expect(directive(served, name), name).toEqual(directive(APP_CSP, name));
			}
			// the spread every response does evaluates the getter (not a value frozen at import)
			expect({ ...ENGINE_RESPONSE_HEADERS }['Content-Security-Policy']).toBe(served);
			// an older load never overwrites a newer one
			expect(setConfiguredDirectTileHosts(['stale.example.org'], older)).toBe(false);
			expect(configuredDirectTileHosts()).toEqual(['other.example.net', 'tiles.example.org']);
			// a static host is not repeated
			expect(directive(appCsp(['tile.openstreetmap.org']), 'img-src')).toEqual(
				directive(APP_CSP, 'img-src'),
			);
		} finally {
			// restored with a fresh ticket: a later real load (a newer ticket) still wins
			setConfiguredDirectTileHosts(before, nextDirectTileHostsTicket());
		}
		expect(ENGINE_RESPONSE_HEADERS['Content-Security-Policy']).toBe(appCsp(before));
	});

	test('CONFIGURED direct hosts: only plain DNS names reach the header — a scheme, port, wildcard, path or separator is dropped', () => {
		expect(
			cspSafeHosts([
				'ok.example.org',
				'https://a.example.org',
				'b.example.org:8443',
				'*.example.org',
				'c.example.org/x',
				"d.example.org; script-src 'unsafe-inline'",
				'e.example.org other.example.org',
				'localhost',
				'',
			]),
		).toEqual(['ok.example.org']);
	});

	test('img-src admits no OpenStreetMap wildcard or Carto host — only the ONE exact OSM host an unidentified installation’s browsers load directly', () => {
		const imgSrc = directive(APP_CSP, 'img-src');
		for (const migrated of [
			'*.tile.openstreetmap.org',
			'*.tile.osm.org',
			'*.basemaps.cartocdn.com',
		]) {
			expect(imgSrc, migrated).not.toContain(migrated);
		}
		expect(imgSrc.filter((src) => /openstreetmap|osm\.org|cartocdn/.test(src))).toEqual([
			'tile.openstreetmap.org',
		]);
		expect(imgSrc, "'self' is what admits the proxy's same-origin tiles").toContain("'self'");
	});

	test('img-src is EXACTLY self, data:, blob:, the media origin and DIRECT_TILE_HOSTS — no scheme-wide source, wildcard or other host rides along', () => {
		const imgSrc = directive(APP_CSP, 'img-src');
		expect(imgSrcProblems(imgSrc, MEDIA_CSP_ORIGIN, DIRECT_TILE_HOSTS)).toEqual([]);
		expect(imgSrc).toEqual([
			"'self'",
			'data:',
			'blob:',
			...(MEDIA_CSP_ORIGIN === '' ? [] : [MEDIA_CSP_ORIGIN]),
			...DIRECT_TILE_HOSTS,
		]);
		// the core names no third-party provider (WC-2026-12-07-map-sources-delivery): ArcGIS and
		// DARE left with the client's provider branches; only the OSM direct path remains
		expect([...DIRECT_TILE_HOSTS]).toEqual(['tile.openstreetmap.org']);
		for (const host of DIRECT_TILE_HOSTS) expect(host.includes('*'), host).toBe(false);
		expect(Object.isFrozen(DIRECT_TILE_HOSTS)).toBe(true);
		// …and none of them reaches a directive that runs code
		for (const name of ['script-src', 'worker-src', 'connect-src', 'frame-src', 'object-src']) {
			for (const host of DIRECT_TILE_HOSTS)
				expect(directive(APP_CSP, name), name).not.toContain(host);
		}
	});

	test('the img-src check refuses what the proxy removed: a scheme-wide source, a wildcard, a scheme-qualified or stray host', () => {
		const sound = ["'self'", 'data:', 'blob:', ...DIRECT_TILE_HOSTS];
		expect(imgSrcProblems(sound, '', DIRECT_TILE_HOSTS)).toEqual([]);
		// the page loading images from anywhere: the exact thing the proxy took out of the policy
		for (const wide of ['https:', 'http:', 'ws:', '*', '*.example.org', 'https://example.org']) {
			const widened = [...sound, wide];
			expect(imgSrcProblems(widened, '', DIRECT_TILE_HOSTS), wide).toEqual([wide]);
			// …wherever in the list it sits
			expect(imgSrcProblems([wide, ...sound], '', DIRECT_TILE_HOSTS), `${wide} first`).toEqual([
				wide,
			]);
		}
		// a host the client no longer draws from, a missing one, and a repeated one
		expect(imgSrcProblems([...sound, 'a.tile.openstreetmap.org'], '', DIRECT_TILE_HOSTS)).toEqual([
			'a.tile.openstreetmap.org',
		]);
		expect(imgSrcProblems(sound.slice(0, -1), '', DIRECT_TILE_HOSTS)).toEqual([
			'missing tile.openstreetmap.org',
		]);
		expect(imgSrcProblems([...sound, 'dh.gu.se'], '', DIRECT_TILE_HOSTS)).toEqual(['dh.gu.se']);
		// the media origin is admitted only where it is configured
		expect(
			imgSrcProblems(
				["'self'", 'data:', 'blob:', 'https://media.example.org', ...DIRECT_TILE_HOSTS],
				'https://media.example.org',
				DIRECT_TILE_HOSTS,
			),
		).toEqual([]);
		expect(
			imgSrcProblems(
				["'self'", 'data:', 'blob:', 'https://media.example.org', ...DIRECT_TILE_HOSTS],
				'',
				DIRECT_TILE_HOSTS,
			),
		).toEqual(['https://media.example.org']);
	});

	test('the hosts EVERY client script draws map layers from directly are exactly DIRECT_TILE_HOSTS, and no layer’s address is beyond proof', () => {
		const direct = new Set<string>();
		const unprovable: string[] = [];
		let filesWithLayers = 0;
		let configuredSites = 0;
		const scripts = clientScriptFiles();
		// the walk itself floors: an empty corpus would prove nothing below
		expect(scripts.length).toBeGreaterThan(100);
		for (const file of scripts) {
			const text = readFileSync(join(ROOT, file), 'utf8');
			if (!LAYER_WORDS.test(text)) continue;
			const found = layerAddresses(text);
			if (found.layers > 0) filesWithLayers++;
			for (const host of found.hosts) direct.add(host);
			for (const where of found.unprovable) unprovable.push(`${file}:${where}`);
			configuredSites += found.configured;
		}
		// the configured-direct form is component_geolocation's get_source_layer, ONE site
		expect(configuredSites, 'layers built on get_direct_tile_url').toBe(1);
		expect(unprovable, 'an address a layer is built on that this gate cannot read').toEqual([]);
		expect([...direct].sort()).toEqual([...DIRECT_TILE_HOSTS].sort());
		// Anti-vacuity: the scan does find the layers it is about…
		expect(filesWithLayers).toBeGreaterThan(0);
		expect(direct.size).toBeGreaterThan(0);
		// …and the provider literals that left are gone from the client for good
		for (const gone of ['server.arcgisonline.com', 'dh.gu.se', 'L.Google']) {
			for (const file of scripts) {
				expect(readFileSync(join(ROOT, file), 'utf8').includes(gone), `${file}: ${gone}`).toBe(
					false,
				);
			}
		}
		// …and a proxied layer is not a literal address at all. OpenStreetMap is drawn directly from
		// ONE place only: the server registry's exact template, once — the direct path of an
		// installation the proxy may not relay it for (geo/tile_proxy/direct_tiles.ts) — so the two
		// copies are equal by outcome, and no subdomain, `{s}` mirror or other OSM spelling exists.
		const source = readFileSync(
			join(ROOT, 'client/dedalo/core/component_geolocation/js/component_geolocation.js'),
			'utf8',
		)
			.split('\n')
			.filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
			.join('\n');
		const osmTemplate = findBuiltinSource('osm')?.source.url ?? '';
		expect(osmTemplate.startsWith('https://tile.openstreetmap.org/')).toBe(true);
		expect(source.split(`'${osmTemplate}'`).length - 1, 'the registry template, once').toBe(1);
		expect(source.replace(`'${osmTemplate}'`, '')).not.toMatch(
			/\{s\}\.tile|tile\.openstreetmap\.org|tile\.osm\.org|cartocdn/,
		);
		expect(source).toContain("'/api/v1/map_tile'");
	});

	test('the layer scan reads every spelling of an address, and refuses the ones it cannot prove', () => {
		const hostsOf = (code: string) => layerAddresses(code).hosts.sort();
		// any quote style, a template literal, a concatenation, a protocol-relative address
		expect(hostsOf('L.tileLayer("https://a.example.org/{z}/{x}/{y}.png")')).toEqual([
			'a.example.org',
		]);
		expect(hostsOf('L.tileLayer(`https://b.example.org/${z}/{x}/{y}.png`)')).toEqual([
			'b.example.org',
		]);
		expect(hostsOf("new L.TileLayer.WMS('https://c.example.org/wms', {})")).toEqual([
			'c.example.org',
		]);
		expect(hostsOf('L.tileLayer.wms("//d.example.org/wms")')).toEqual(['d.example.org']);
		expect(hostsOf("L.imageOverlay('https://e.example.org/i.png', bounds)")).toEqual([
			'e.example.org',
		]);
		expect(hostsOf("new L.tileLayer('https://f.example.org/' + 'x/{z}')")).toEqual([
			'f.example.org',
		]);
		// a variable, a conditional, and a variable declared later than its use
		expect(
			hostsOf(
				"const u = ready ? 'https://g.example.org/{z}' : self.get_tile_url({builtin:'osm'}); L.tileLayer(u)",
			),
		).toEqual(['g.example.org']);
		expect(hostsOf("L.tileLayer(late); const late = 'https://h.example.org/{z}'")).toEqual([
			'h.example.org',
		]);
		// the proxy is the one form that needs no host, and neither does a comment, a string
		// that merely mentions a layer, or something that is not a layer
		expect(layerAddresses("L.tileLayer(self.get_tile_url({builtin:'osm'}))")).toEqual({
			layers: 1,
			hosts: [],
			unprovable: [],
			configured: 0,
		});
		// a configured direct default needs no literal host either: its host is the one the
		// server admits for it (the configured-host tests above)
		expect(
			layerAddresses(
				"const u = d ? self.get_direct_tile_url(s) : self.get_tile_url({default_id:'x'}); L.tileLayer(u)",
			),
		).toEqual({ layers: 1, hosts: [], unprovable: [], configured: 1 });
		expect(
			layerAddresses(
				"// L.tileLayer('https://i.example.org/{z}')\nfoo.wms('https://j.example.org')",
			),
		).toEqual({
			layers: 0,
			hosts: [],
			unprovable: [],
			configured: 0,
		});
		// an address the scan cannot read is a failure, not a pass
		for (const code of [
			'L.tileLayer(someUrl)',
			'L.tileLayer(config.url)',
			'L.tileLayer(buildUrl())',
			'L.tileLayer(`${base}/{z}/{x}/{y}.png`)',
			"L.tileLayer(flag ? 'https://k.example.org/{z}' : other)",
			'L.imageOverlay(url_of(record), bounds)',
		]) {
			expect(layerAddresses(code).unprovable.length, code).toBe(1);
		}
	});
});

// ---------------------------------------------------------------------------
// The layer scan
// ---------------------------------------------------------------------------

/** The Leaflet constructors that load an image from an address they are handed. */
const LAYER_CONSTRUCTORS: ReadonlySet<string> = new Set([
	'tileLayer',
	'TileLayer',
	'imageOverlay',
	'ImageOverlay',
	'videoOverlay',
	'VideoOverlay',
]);

/** `tileLayer.wms` / `TileLayer.WMS`: the last name alone says nothing, the chain must include a tile layer. */
const WMS_NAMES: ReadonlySet<string> = new Set(['wms', 'WMS']);

/** A cheap text filter before the parse: a file that never names a layer constructor has none. */
const LAYER_WORDS = /tileLayer|TileLayer|imageOverlay|ImageOverlay|videoOverlay|VideoOverlay/;

/**
 * The scripts the page or a tool loads: the browser corpus (the ONE lister that owns
 * client/ + tools/ — vendored lib/vendor/node_modules and min builds out), minus the
 * client's own test tree, which the page never loads.
 */
function clientScriptFiles(): string[] {
	return browserSources().filter((path) => !path.startsWith('client/dedalo/test/'));
}

/**
 * What one layer's address is: the proxy, a CONFIGURED direct default (`get_direct_tile_url`:
 * the template the server sent for an ontology default declared `delivery: 'direct'`, whose
 * exact host the server's own CSP admits at run time — see the configured-host tests), a host,
 * the page's own origin, or beyond proof.
 */
type AddressKind =
	| { readonly kind: 'proxy' }
	| { readonly kind: 'configured' }
	| { readonly kind: 'self' }
	| { readonly kind: 'host'; readonly host: string }
	| { readonly kind: 'unprovable' };

const PROVEN_PROXY: AddressKind = { kind: 'proxy' };
const PROVEN_CONFIGURED: AddressKind = { kind: 'configured' };
const UNPROVABLE: AddressKind = { kind: 'unprovable' };

/** The names along a callee: `L.tileLayer.wms` → ['L', 'tileLayer', 'wms']. */
function calleeNames(callee: AstNode): string[] {
	if (callee.type === 'Identifier') return [nameOf(callee)];
	if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
		return [...calleeNames(callee.object as AstNode), nameOf(callee.property)];
	}
	return [];
}

/** True when `callee` builds a Leaflet layer from an address. */
function isLayerConstructor(callee: AstNode): boolean {
	const names = calleeNames(callee);
	const last = names.at(-1) ?? '';
	if (LAYER_CONSTRUCTORS.has(last)) return true;
	return WMS_NAMES.has(last) && names.some((name) => name === 'tileLayer' || name === 'TileLayer');
}

/** The host a literal address starts with, 'self' for a same-origin path, or null for text with no address. */
function literalAddress(text: string): AddressKind {
	if (/^(?:https?:)?\/\//i.test(text)) {
		const host = URL.parse(text.startsWith('//') ? `https:${text}` : text)?.hostname;
		return host === undefined ? UNPROVABLE : { kind: 'host', host };
	}
	return /^[/A-Za-z0-9._-]/.test(text) ? { kind: 'self' } : UNPROVABLE;
}

/** Every `VariableDeclarator` init of `name` in the program. */
function initsOf(program: AstNode, name: string): AstNode[] {
	const inits: AstNode[] = [];
	walkAst(program, [], (node) => {
		const id = node.id as AstNode | undefined;
		if (node.type === 'VariableDeclarator' && id?.type === 'Identifier' && nameOf(id) === name) {
			if (node.init) inits.push(node.init as AstNode);
		}
	});
	return inits;
}

/** What the address expression `node` is: every branch it can take, none of them beyond proof. */
function classifyAddress(node: AstNode, program: AstNode, seen: Set<string>): AddressKind[] {
	switch (node.type) {
		case 'StringLiteral':
			return [literalAddress(node.value as string)];
		case 'TemplateLiteral': {
			const head = (node.quasis as { value: { cooked: string } }[])[0]?.value.cooked ?? '';
			return [head === '' ? UNPROVABLE : literalAddress(head)];
		}
		case 'BinaryExpression':
			return node.operator === '+'
				? classifyAddress(node.left as AstNode, program, seen)
				: [UNPROVABLE];
		case 'ConditionalExpression':
			return [
				...classifyAddress(node.consequent as AstNode, program, seen),
				...classifyAddress(node.alternate as AstNode, program, seen),
			];
		case 'LogicalExpression':
			return [
				...classifyAddress(node.left as AstNode, program, seen),
				...classifyAddress(node.right as AstNode, program, seen),
			];
		case 'CallExpression': {
			const callee = calleeNames(node.callee as AstNode).at(-1);
			if (callee === 'get_tile_url') return [PROVEN_PROXY];
			if (callee === 'get_direct_tile_url') return [PROVEN_CONFIGURED];
			return [UNPROVABLE];
		}
		case 'Identifier':
			return classifyIdentifier(nameOf(node), program, seen);
		default:
			return [UNPROVABLE];
	}
}

/** An identifier is what every declaration of it in the file says; none found is beyond proof. */
function classifyIdentifier(name: string, program: AstNode, seen: Set<string>): AddressKind[] {
	if (seen.has(name)) return [UNPROVABLE];
	const inits = initsOf(program, name);
	if (inits.length === 0) return [UNPROVABLE];
	const next = new Set(seen).add(name);
	return inits.flatMap((init) => classifyAddress(init, program, next));
}

/** The layers `code` builds: how many, the hosts it draws from directly, and where an address is beyond proof. */
function layerAddresses(code: string): {
	layers: number;
	hosts: string[];
	unprovable: string[];
	configured: number;
} {
	const program = parse(code, { sourceType: 'module', errorRecovery: false })
		.program as unknown as AstNode;
	const out = { layers: 0, hosts: new Set<string>(), unprovable: [] as string[], configured: 0 };
	walkAst(program, [], (node) => {
		if (node.type !== 'CallExpression' && node.type !== 'NewExpression') return;
		if (!isLayerConstructor(node.callee as AstNode)) return;
		out.layers++;
		const first = (node.arguments as AstNode[])[0];
		const kinds = first === undefined ? [UNPROVABLE] : classifyAddress(first, program, new Set());
		const line = (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
		for (const kind of kinds) {
			if (kind.kind === 'host') out.hosts.add(kind.host);
			if (kind.kind === 'unprovable') out.unprovable.push(String(line));
			if (kind.kind === 'configured') out.configured++;
		}
	});
	return {
		layers: out.layers,
		hosts: [...out.hosts],
		unprovable: out.unprovable,
		configured: out.configured,
	};
}
