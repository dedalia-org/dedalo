/**
 * ONE OUTBOUND GUARD, AND NO NEW DOOR BESIDE IT (P1-26 / CARRY-10 / CARRY-14).
 *
 * `src/core/security/ssrf_guard.ts` is the hardened primitive: it RESOLVES the
 * hostname and vets every address, and bounds both the wait and the read. What
 * it does with a redirect depends on the door (engineering/OUTBOUND_SPEC.md):
 * the single-call door (`fetchGuardedText`) REFUSES one, because a 3xx
 * re-chooses the target; the pinned hop (`fetchPinnedHop`) RETURNS it unread,
 * so the harvesting door (`src/core/harvest/`) can put the new target through
 * the whole policy again before a socket opens to it.
 *
 * WHO MAY HOLD WHICH DOOR is censused here too, by IMPORT GRAPH: the pinned hop
 * has exactly one production importer (the harvest redirect loop), that loop
 * (`followVetted`) exactly two (`harvestFetch` and the robots.txt fetch), and a tool
 * reaches a raw door only by a written, reasoned exemption — a tool harvests
 * through `harvestFetch`. Before this census both rules were prose. The harvesting
 * door's second, INTERACTIVE profile (`interactiveFetch`: no robots.txt, a cap
 * instead of the serial pace — OUTBOUND_SPEC.md §3.1) is censused as a door of its
 * own: no tool holds it, and a core module holds it only by a reasoned row
 * (`INTERACTIVE_IMPORTERS`, exact both ways).
 *
 * Two doors carried private four-string blocklists — `localhost`, `127.0.0.1`,
 * `::1`, `169.254.169.254`, plus a private-range regex — and the transcriber's
 * file SAID it was a copy of the translator's ("duplicated here rather than
 * widening another module's surface"). Both missed `127.0.0.2`, `0.0.0.0`,
 * decimal-integer IPv4, `anything.localhost`, every DNS NAME that resolves
 * inward, and the redirect hop; their `::1` arm was DEAD CODE, because
 * `new URL('http://[::1]/').hostname` is `[::1]` WITH the brackets.
 *
 * A SOCKET, NOT A SPELLING — the lesson `external_outbound_tripwire` already
 * learned, relearned here the hard way. THE FIRST DRAFT OF THIS FILE pinned the
 * three literal spellings the deleted guards used, and an adversarial review
 * put the whole blocklist back with the variable renamed `host` → `h` and the
 * regex alternation reordered: 11 pass, 0 fail. That gate forbade one
 * historical spelling of the defect, not the defect. What a new outbound door
 * CANNOT avoid is opening a socket, so that is what is counted.
 *
 * SHRINK-ONLY, NOT A CLEAN BILL. The exempt list below is the burn-down CARRY-14
 * names, frozen: these sites predate the guard and most still lack its timeout,
 * byte ceiling and redirect refusal. Freezing them says "no NEW door", not "these
 * are fine". An entry may only be REMOVED.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { basename, dirname } from 'node:path/posix';
import type { DedaloError } from '../../src/core/errors/index.ts';
import * as harvestModule from '../../src/core/harvest/harvest.ts';
import { extractRfc6052Ipv4, packCidr } from '../../src/core/security/ip_address.ts';
import {
	type AddressLookup,
	assertPublicUrl,
	claimedIpv4s,
	isAddressRefusal,
	isLoopbackHost,
	isPrivateIp,
	isPublicUrl,
	nat64DiscoveryState,
	SSRF_REFUSAL_KINDS,
	setNat64DiscoveryForTests,
} from '../../src/core/security/ssrf_guard.ts';
import { isSafeLocalAsrUrl } from '../../src/core/tools/transcription_local_asr.ts';
// String-literal aware. The regex version this replaced ate 71 lines of
// dd_mcp_api.ts, because the literal 'image/*' opens a block comment that runs
// to the next `*/` — and a marker planted in that window scanned as absent.
import {
	type AstNode,
	isNameOnly,
	literalSpecifier,
	nameOf,
	patternNames,
	readsProperty,
	TYPE_POSITION,
	walkAst,
} from '../helpers/ast_walk.ts';
import {
	engineTreeFiles,
	type LocalRef,
	loadedSpecifier,
	type ModuleLinks,
	parseLinks,
	parseProgram,
	resolveSpecifier,
	SCRIPT_TREE_FLOOR,
	scriptTreeFiles,
	trackedGap,
	trackedScriptFiles,
} from '../helpers/door_census.ts';
import {
	HARVEST_ARMING_BINDERS,
	HARVEST_ARMING_DOOR,
	HARVEST_ARMING_MODULE,
} from '../helpers/harvest_arming_openers.ts';
import { stripComments } from '../helpers/strip_comments.ts';

/**
 * No DECLARED NAT64 prefix while the behavioural cases run: pinned to '' (a deleted
 * key falls back to ../private/.env through readEnv), so an operator's
 * `DEDALO_NAT64_PREFIXES` — a typo fails every IPv6 closed — cannot change what
 * they judge. The guard's own gate (ssrf_guard.test.ts) does the same.
 */
const NAT64_SETTING = 'DEDALO_NAT64_PREFIXES';
const originalNat64 = process.env[NAT64_SETTING];
beforeEach(() => {
	process.env[NAT64_SETTING] = '';
});
afterEach(() => {
	if (originalNat64 === undefined) delete process.env[NAT64_SETTING];
	else process.env[NAT64_SETTING] = originalNat64;
});

const REPO_ROOT = join(import.meta.dir, '..', '..');
const GUARD = 'src/core/security/ssrf_guard.ts';
/** The harvesting door — what a tool that reads another site's pages imports. */
const HARVEST_DOOR = 'src/core/harvest/harvest.ts';

/**
 * The paired private agent channel — the FOURTH door (engineering/OUTBOUND_SPEC.md §2.1).
 * The publication agent is private BY DESIGN, so the guard would refuse it; the door is
 * named and censused here as a door (`PRIVATE_CHANNEL_DOORS`, the import-graph rows
 * below), never parked in the `EXEMPT` burn-down.
 */
const AGENT_CHANNEL = 'src/core/publication_host/transport.ts';

/**
 * Is this identifier `fetch` BOUND here, not read: a declaration's or parameter's name
 * (through any pattern), or the target of an assignment (a stub)?
 */
function isBindingTarget(node: AstNode, ancestors: readonly AstNode[]): boolean {
	let child = node;
	for (let index = ancestors.length - 1; index >= 0; index--) {
		const parent = ancestors[index] as AstNode;
		if (!PATTERN_PART.test(parent.type)) return bindsChild(parent, child);
		// a default value (`{ f = fetch }`) and a computed key are READ
		if (parent.type === 'AssignmentPattern' && parent.left !== child) return false;
		if (parent.type === 'ObjectProperty' && parent.value !== child) return false;
		child = parent;
	}
	return false;
}

/** The nodes a binding pattern is made of (an `ObjectProperty` of a literal ends the same way). */
const PATTERN_PART =
	/^(ObjectPattern|ArrayPattern|RestElement|AssignmentPattern|ObjectProperty|TSParameterProperty)$/;

/** Does `parent` introduce (or assign) the names of `child`? */
function bindsChild(parent: AstNode, child: AstNode): boolean {
	if (isParameterOf(child, parent)) return true;
	if (parent.type === 'AssignmentExpression') return parent.left === child;
	if (parent.type === 'CatchClause') return parent.param === child;
	return /(Declarator|Declaration|FunctionExpression|ClassExpression)$/.test(parent.type)
		? parent.id === child
		: false;
}

/** The key of a method (`Bun.serve({ fetch(request) {} })` — INBOUND) or of a member declaration. */
function isMethodKey(node: AstNode, parent: AstNode | undefined): boolean {
	return (
		/^(ObjectMethod|ClassMethod|TSDeclareMethod|ClassAccessorProperty)$/.test(parent?.type ?? '') &&
		parent?.key === node &&
		parent.computed !== true
	);
}

/** Places an identifier named `fetch` is no use of the global: an import/export name, `#fetch`. */
const NOT_A_USE = /^(ImportDeclaration|ExportSpecifier|PrivateName)$/;

/**
 * How many times a module USES the bare name `fetch` — called in any position, or handed on
 * as a value (`deps.fetch ?? fetch`, `fetchImpl: fetch`, `fetch.preconnect(u)`), which is the
 * same socket under another name. Read from the AST by node, never by the token in front of
 * the call: the regexes this replaced knew six of those, and `void fetch(u)`,
 * `Promise.race([fetch(u), t])`, `ok && fetch(u)` and `return (\n fetch(u)\n)` walked past
 * (RDA-1541). Not a use: a property or method NAME (`deps.fetch`, `fetch:`, the inbound
 * `Bun.serve` handler), a type, a `typeof` probe, a declaration of the name. A local binding
 * called `fetch` is NOT followed: its calls count (over-read, never blind).
 */
function bareFetchUses(file: string, code: string): number {
	if (!/\bfetch\b/.test(code)) return 0;
	let uses = 0;
	walkAst(parseProgram(file, code).body, [], (node, ancestors) => {
		if (node.type !== 'Identifier' || node.name !== 'fetch') return;
		const parent = ancestors[ancestors.length - 1];
		if (isNameOnly(node, parent) || isMethodKey(node, parent)) return;
		if (parent?.type === 'UnaryExpression' && parent.operator === 'typeof') return;
		if (ancestors.some((a) => TYPE_POSITION.test(a.type) || NOT_A_USE.test(a.type))) return;
		if (!isBindingTarget(node, ancestors)) uses++;
	});
	return uses;
}

/**
 * The frozen burn-down (CARRY-14). Each reason says what the site talks to and
 * why it has not moved yet — never "it is safe".
 */
const EXEMPT: Record<string, string> = {
	'src/external/transport.ts':
		'THE external subsystem’s single door, and it already carries the fuller contract ' +
		'(kill switches, host allowlist, SSRF guard, socket pin, byte ceiling, breaker, ' +
		'concurrency bound). Policed by its own external_outbound_tripwire.',
	'tools/tool_sitebuilder/server/daemon_client.ts':
		'Speaks to the site_builder daemon over a UNIX SOCKET on this machine — there is no ' +
		'hostname to resolve and no network hop to guard. Operator-configured, never caller-supplied.',
	'src/core/area_maintenance/widgets/site_builder_status.ts':
		'Same site_builder daemon on this machine, same unix-socket transport, dialled from ' +
		'the maintenance widget. No hostname to resolve, no network hop to guard.',
	'src/core/update/smoke_boot.ts':
		'Dials the QUARANTINE server this process just spawned, over its own unix socket, at ' +
		'the literal http://localhost/health. Loopback is the entire purpose.',
	'src/core/model_store/model_fetch.ts':
		'Model-weight downloads (multi-GB, streamed to disk under an idle bound, sha256-pinned) ' +
		'from HUB_BASE. Every hop — the hub URL and each CDN redirect — is vetted and the socket ' +
		'pinned through the guard’s pinned-download hop loop (followVettedDownload + pinToVettedAddress, ' +
		'redirect manual); the fetch call stays here because no door of the guard streams a ' +
		'body to disk (every one buffers under a byte cap).',
	'src/core/geoip/download.ts':
		'GeoIP database download from a pinned vendor URL; already sets redirect:"error", but ' +
		'has no resolve-and-vet step. NOT YET on the guarded transport (CARRY-14).',
	'src/core/update/code_download.ts':
		'Release-archive download from the configured code server; already sets ' +
		'redirect:"error". NOT YET on the guarded transport (CARRY-14).',
	'src/core/ontology/data_io_import.ts':
		'Ontology/code import from a configured master. NOT YET on the guarded transport ' +
		'(CARRY-14) — the largest remaining one, since the URL is operator-entered.',
	// SEEN 2026-09-29, when the census learned `fetch` handed on as a value — pre-existing
	// sockets it had been blind to, not new doors. Same burn-down, same rule.
	'src/core/update/status.ts':
		'advertisedUrlReachableCheck: a code server probes its OWN advertised release URL ' +
		'(operator config) to prove consumers can reach it — which may legitimately be a LAN ' +
		'address (the docker museum case), so the public-address guard cannot apply. ' +
		'redirect:"error" and a timeout at the call.',
	'src/ai/agent/openai_compat_provider.ts':
		'The agent’s model endpoint, operator-configured and commonly an on-premise sidecar ' +
		'on loopback or the LAN, which the public-address guard would refuse. Signal + idle ' +
		'timer at the call; body read through readProviderJson / chargeStreamBytes ' +
		'(AI_PROVIDER_RESPONSE_MAX_BYTES, RCY-238); not on the public-address guard (CARRY-14).',
	'src/ai/rag/llm_provider.ts':
		'The RAG answer model endpoint, operator-configured (commonly a local Ollama the guard ' +
		'would refuse). Signal + timeout at the call; body ' +
		'read through readProviderJson (AI_PROVIDER_RESPONSE_MAX_BYTES, RCY-238); not on the ' +
		'public-address guard (CARRY-14).',
	'src/ai/rag/embedding_provider.ts':
		'The embedding endpoint, operator-configured (commonly a local Ollama the guard would ' +
		'refuse). Signal + timeout at the call; body ' +
		'read through readProviderJson (AI_PROVIDER_RESPONSE_MAX_BYTES, RCY-238); not on the ' +
		'public-address guard (CARRY-14).',
	'src/ai/provider_body.ts':
		'boundedTransport — the fetch under the Anthropic agent SDK; host from operator config / ' +
		'the SDK, never request text; idle deadline re-armed per chunk + ' +
		'AI_PROVIDER_RESPONSE_MAX_BYTES (RCY-238); not on the public-address guard (CARRY-14).',
	'src/ai/rag/multimodal_embedding_provider.ts':
		'The multimodal embedding endpoint, operator-configured (endpointIsLocal names the ' +
		'local case the guard would refuse). Signal + timeout at the call; body ' +
		'read through readProviderJson (AI_PROVIDER_RESPONSE_MAX_BYTES, RCY-238); not on the ' +
		'public-address guard (CARRY-14).',
};

/**
 * Doors that dial a legitimately PRIVATE destination with a policy of their own. Not
 * burn-down: each is a permanent door of `engineering/OUTBOUND_SPEC.md` §2, with its own
 * gate. A row whose file stops dialling is stale (red), and a door is never ALSO exempt.
 */
const PRIVATE_CHANNEL_DOORS: Record<string, string> = {
	[AGENT_CHANNEL]:
		'THE paired private agent channel: dials ONLY the registry entry of a paired publication ' +
		'agent — https to the registered host:port with mTLS (client certificate from the engine ' +
		'bundle, the CA pinned, rejectUnauthorized on) or the registered unix socket — on the ' +
		'agent’s closed route table, redirects refused, total deadline + idle bound, shared capped ' +
		'reader. Policed by publication_host_door_tripwire and publication_host_transport_native.',
};

/**
 * The operator scripts (`scripts/**`), read like `sourceFiles` — for a census that must see
 * them too. The walk is the shared census toolkit's (test/helpers/door_census.ts).
 */
function scriptFiles(): { file: string; code: string }[] {
	return scriptTreeFiles().map(({ file, source }) => ({ file, code: stripComments(source) }));
}

/**
 * Every non-test `.ts` under src/ and tools/ — the shared census toolkit's floored walk
 * (test/helpers/door_census.ts). `code`: comments stripped, literals kept.
 */
function sourceFiles(): { file: string; code: string }[] {
	return engineTreeFiles().map(({ file, source }) => ({ file, code: stripComments(source) }));
}

describe('outbound SSRF: one guard', () => {
	const scanned = sourceFiles();
	const raw = scanned
		.filter((entry) => entry.file !== GUARD)
		.filter((entry) => bareFetchUses(entry.file, entry.code) > 0)
		.map((entry) => entry.file);

	test('the scan actually sees the tree (anti-vacuity)', () => {
		// A glob that silently matched nothing would make every census below pass.
		expect(scanned.length).toBeGreaterThan(400);
		expect(scanned.some((entry) => entry.file === GUARD)).toBe(true);
		// The scripts/ corpus the arming, seam and hop-vetter censuses also read: floored and
		// proved ⊇ the git index, or an empty walk would pass every one of them.
		expect(scriptTreeFiles().length).toBeGreaterThan(SCRIPT_TREE_FLOOR);
		expect(
			trackedGap(scriptTreeFiles(), trackedScriptFiles(), (file) => file.endsWith('.ts')),
		).toEqual([]);
		// And the stripper must not blind it: the file whose 'image/*' literal ate
		// 71 lines under the old regex stripper must still scan at full length.
		const mcp = scanned.find((e) => e.file.endsWith('dd_mcp_api.ts'));
		const rawText = readFileSync(join(REPO_ROOT, mcp?.file ?? GUARD), 'utf8');
		expect(mcp?.code.split('\n').length).toBe(rawText.split('\n').length);
	});

	test('no NEW module opens an outbound socket of its own', () => {
		const offenders = raw.filter(
			(file) => EXEMPT[file] === undefined && PRIVATE_CHANNEL_DOORS[file] === undefined,
		);
		expect(
			offenders,
			'A new outbound door skips the resolve-and-vet, the redirect policy, the timeout ' +
				'and the byte cap. Harvesting pages from another site (redirects, robots.txt, ' +
				`pacing): harvestFetch in ${HARVEST_DOOR}. One API call to a public service: ` +
				`fetchGuardedText in ${GUARD}. If it genuinely can be neither (a unix socket, a ` +
				'deliberate loopback dial) add it to EXEMPT with a reason saying so. ' +
				`engineering/OUTBOUND_SPEC.md names the doors.\n  ${offenders.join('\n  ')}`,
		).toEqual([]);
	});

	test('the socket census counts a USE of `fetch`, whatever stands in front of it (RDA-1541)', () => {
		const uses = (source: string) => bareFetchUses('src/core/planted.ts', stripComments(source));
		for (const [source, count] of [
			['await fetch(u);', 1],
			['void fetch(u);', 1],
			['fetch(u).catch(() => {});', 1],
			['await Promise.race([fetch(u), t]);', 1],
			['await Promise.all([\n\tfetch(u),\n\tfetch(v),\n]);', 2],
			['const r = a ? fetch(u) : b;', 1],
			['ok && fetch(u);', 1],
			['x || fetch(u);', 1],
			['const go = () => {\n\treturn (\n\t\tfetch(u)\n\t);\n};', 1],
			['fetch?.(u);', 1],
			['(fetch as Dial)(u);', 1],
			['const dial = deps.fetch ?? fetch;', 1],
			['run({ fetchImpl: fetch });', 1],
			['run({ fetch });', 1],
			['run({ [fetch.name]: 1 });', 1],
			['function get(impl: typeof fetch = fetch) {}', 1],
			['const { dial = fetch } = deps;', 1],
			['class C { dial = fetch; }', 1],
			['fetch.preconnect(u);', 1],
			['fetch.call(null, u);', 1],
			['const text = `${await fetch(u)}`;', 1],
			// a name the module binds itself: its CALL still counts (over-read, stated)
			['const { fetch } = deps;\nawait fetch(u);', 1],
		] as const)
			expect(uses(source), source).toBe(count);
		for (const clean of [
			'Bun.serve({ fetch(request) { return x; } });',
			'Bun.serve({\n\tport: 1,\n\tasync fetch(request, server) { return x; },\n});',
			'class S { fetch(u: string) {} }',
			'class S { #fetch(u: string) {} go() { return this.#fetch(u); } }',
			'await deps.fetch(u);',
			"const key = { fetch: 1, 'fetch': 2 };",
			"if (typeof fetch === 'function') go();",
			'let impl: typeof fetch;',
			'interface Deps { fetch?: (u: string) => void; fetchImpl?: typeof fetch }',
			'function run(fetch: Dial) {}',
			"const why = 'could not fetch(u)'; // await fetch(u)",
		])
			expect(uses(clean), clean).toBe(0);
	});

	test('the burn-down list may only SHRINK', () => {
		// An exemption for a file that no longer opens a socket is a hole nobody
		// is looking at any more — and hides that the debt was actually paid.
		const stale = Object.keys(EXEMPT).filter((file) => !raw.includes(file));
		expect(
			stale,
			'These files no longer make a raw outbound call — DELETE their exemptions.\n  ' +
				stale.join('\n  '),
		).toEqual([]);
		for (const [file, reason] of Object.entries(EXEMPT)) {
			expect(reason.length, `${file}: an exemption needs a real reason`).toBeGreaterThan(80);
		}
	});

	test('a private channel door is a DOOR, not a burn-down row, and still dials', () => {
		for (const [file, reason] of Object.entries(PRIVATE_CHANNEL_DOORS)) {
			expect(EXEMPT[file], `${file} is a door — never also a burn-down exemption`).toBeUndefined();
			expect(raw, `${file} no longer opens its socket — delete its row`).toContain(file);
			expect(reason.length, `${file}: a door row needs a real reason`).toBeGreaterThan(80);
		}
	});

	test('the two migrated doors went through the guard and stayed there', () => {
		for (const door of ['src/core/tools/translation.ts', 'src/core/tools/transcription_asr.ts']) {
			const code = stripComments(readFileSync(join(REPO_ROOT, door), 'utf8'));
			expect(code, `${door} no longer routes through fetchGuardedText`).toContain(
				'fetchGuardedText(',
			);
			expect(bareFetchUses(door, code), `${door} opened a raw socket again`).toBe(0);
		}
	});

	test('the guard itself still resolves, has a redirect policy per door and bounds the read', () => {
		// Coarse by design: that each door ENFORCES its policy (the single-call door
		// refuses a 3xx, the pinned hop returns it unread) is asserted per function,
		// and driven, in outbound_fetch_tripwire.test.ts.
		const guard = readFileSync(join(REPO_ROOT, GUARD), 'utf8');
		expect(guard).toContain("redirect: 'error'");
		expect(guard).toContain("redirect: 'manual'");
		expect(guard).toContain('maxBytes');
		expect(guard).toContain('AbortController');
		expect(guard).toMatch(/lookup|resolve/);
	});
});

// ---------------------------------------------------------------------------
// EVERY TRANSPORT, NOT ONLY `fetch` (RCY-387, 2026-12-11).
//
// The socket census above reads uses of the bare `fetch`. A socket opened any other way — a
// node built-in client, `Bun.connect`, `Bun.udpSocket`, `new WebSocket`, a client
// package, or a `curl`/`wget` child the engine runs — passed it green, while
// engineering/OUTBOUND_SPEC.md told reviewers this file holds the line. This census
// reads the AST (Babel) for those transports, across the same roots (`src/`, `tools/`),
// and holds every site to an exact, reasoned row: a new site is red, and a row whose
// site is gone is red (shrink-only — a row may only be REMOVED).
//
// What it reads, per transport:
//   - node built-ins `http`, `https`, `http2`, `net`, `tls`, `dgram` (bare or `node:`):
//     an import (named, renamed, namespace, default), `export … from`, `export *`, a
//     literal `import()` / `require()` / `import x = require()`. A NAMED binding counts
//     when it DIALS (`request`, `get`, `connect` … — `NODE_DIALLERS`); `isIP` is a
//     parser and `createServer` listens, neither is a socket out. A namespace or default
//     binding counts by the members READ off it; handed on whole, or read by a computed
//     key the scanner cannot read, it is the whole module (so is its `default`). A dynamic
//     load is the whole module unless destructured into non-dialling names only; an
//     `import()` is a PROMISE, so a member read off it is a Promise method: `.then`'s
//     callback parameter is the module (a name → a namespace, a destructuring → its keys),
//     any other method — or a callback handed on as a value — is the whole module.
//   - Bun's outbound clients (`BUN_DIALLERS`: `Bun.connect`, `Bun.udpSocket` …) (`.x`, `?.x`, `['x']`, destructured from `Bun`),
//     the same through `globalThis`/`global`/`self`/`window` or a plain alias
//     (`const B = Bun`), the same names imported from `bun`; and the Bun global handed on
//     whole or read by a key the scanner cannot read (kind `Bun`). `typeof Bun`, a
//     comparison and a type position are not uses.
//   - `new WebSocket(…)` / `new EventSource(…)`, bare or as a member (`globalThis.…`).
//   - any import of an HTTP/WebSocket client package (`CLIENT_PACKAGES`).
//   - a `curl`/`wget` CHILD: an argv array whose FIRST element names it (`'curl'`, a path
//     ending `/curl`, `${dir}/curl`, or a binary table's member `.curl`) — or whose first
//     element is a LAUNCHER (`sudo`, `env`, `compose exec` …) and a later element IS it —
//     the leading string of a spawn-family call (`execFile('curl', …)`,
//     `exec('curl ' + u)`), a `$` shell template that starts with it, `which('curl')` /
//     `Bun.which('curl')`, and ANY call with an argument that IS a downloader's name (a
//     helper taking the program by argument: the host installer's `exec(ctx, 'curl', …)`).
//
// Granularity is (file, kind): a second site of a kind a file already has a row for
// is not counted. Blind, and stated in OUTBOUND_SPEC.md §6: a program named by a VARIABLE
// (a helper's argument or an argv element held in a name or a table, `row.binaries[name]`,
// with neither the literal nor a `which()` in the call); a downloader inside a shell
// string handed to a shell (`['sh', '-c', 'curl …']`); the Bun global reached by a
// computed key on the global object or destructured out of it under another name; a
// NON-literal `import()`; the importers of a wrapper module and the reads a callee makes
// off a module or `Bun` it was handed (the wrapper / the hand-over is the site, as for
// `fetch`); and `publication/` (separate packages), outside the scan as for `fetch`.
// Over-read on purpose: a launcher argv whose downloader name is an ARGUMENT
// (`sudo apt-get install curl`) is reported.
// ---------------------------------------------------------------------------

/** Node's client modules, and the bindings of each that DIAL out. */
const NODE_DIALLERS: Readonly<Record<string, readonly string[]>> = {
	http: ['request', 'get', 'ClientRequest'],
	https: ['request', 'get', 'ClientRequest'],
	http2: ['connect'],
	net: ['connect', 'createConnection', 'Socket', 'Stream'],
	tls: ['connect', 'TLSSocket'],
	dgram: ['createSocket', 'Socket'],
};

/**
 * Bun's own outbound clients (`Bun.listen`/`Bun.serve` are inbound): its sockets, its
 * `fetch` (the guard's code path is the BARE global; `Bun.fetch` is a second spelling of
 * the same socket — RCZ-279), its native object-store / cache clients, and its database
 * client `SQL` / default `sql` (review-diff #4): a Postgres/MySQL wire connection to any
 * host:port reaches loopback and RFC1918 like any socket. T1 (`sql_confinement_tripwire`)
 * reads only the spelling `new SQL(`; here every form is counted, and each sanctioned
 * pool owner is a TRANSPORT_EXEMPT row. `postgres` IS `sql` under a second name,
 * `FetchSession` a `fetch` with its own pool, `WebView` a browser that navigates to a URL
 * (RDA-1761). The list is not trusted to be complete: every name the running Bun exports is
 * here or in `BUN_NOT_DIALLERS`, or a test below is red.
 */
const BUN_DIALLERS: readonly string[] = [
	'connect',
	'udpSocket',
	'fetch',
	'S3Client',
	's3',
	'RedisClient',
	'redis',
	'SQL',
	'sql',
	'postgres',
	'FetchSession',
	'WebView',
];

/**
 * Every OTHER name the pinned Bun exports, read and judged to open no connection of its own
 * to an address the caller names. Four need their reason: `serve` / `listen` are INBOUND;
 * `spawn` / `spawnSync` / `$` / `Terminal` / `openInEditor` run a program (the curl/wget child
 * census reads those); `file` / `write` reach the object store only through an `s3://` PATH
 * (stated blind); `dns` asks the resolver for a name and connects to nothing it answers.
 */
const BUN_NOT_DIALLERS: ReadonlySet<string> = new Set(
	`$ Archive ArrayBufferSink CSRF Cookie CookieMap CryptoHasher FFI FileSystemRouter Glob Image
	JSON5 JSONC JSONL MD4 MD5 ModuleGraph SHA1 SHA224 SHA256 SHA384 SHA512 SHA512_256 TOML Terminal
	Transpiler XML YAML allocUnsafe argv build color concatArrayBuffers cron cwd deepEquals deepMatch
	deflateSync dns embeddedFiles enableANSIColors env escapeHTML file fileURLToPath gc
	generateHeapSnapshot gunzipSync gzipSync hash indexOfLine inflateSync inspect isMainThread
	isStandaloneExecutable jest listen main markdown mmap nanoseconds openInEditor origin password
	pathToFileURL peek plugin randomUUIDv5 randomUUIDv7 readableStreamToArray
	readableStreamToArrayBuffer readableStreamToBlob readableStreamToBytes readableStreamToFormData
	readableStreamToJSON readableStreamToText registerMacro resolve resolveSync revision secrets
	semver serve sha shrink sleep sleepSync sliceAnsi spawn spawnSync stderr stdin stdout stringWidth
	stripANSI unsafe version version_with_sha which wrapAnsi write zstdCompress zstdCompressSync
	zstdDecompress zstdDecompressSync`.split(/\s+/),
);

/** The names of `exported` that no list judges — a client a Bun bump added, unseen by the census. */
function unjudgedBunExports(exported: readonly string[]): string[] {
	return exported.filter(
		(name) => name !== 'default' && !BUN_DIALLERS.includes(name) && !BUN_NOT_DIALLERS.has(name),
	);
}

/** Client packages: ANY runtime import is a site (none is a dependency today). */
const CLIENT_PACKAGES: ReadonlySet<string> = new Set([
	'ws',
	'undici',
	'axios',
	'node-fetch',
	'got',
]);

/** Globals whose `new` opens a connection. */
const DIALLING_CONSTRUCTORS: readonly string[] = ['WebSocket', 'EventSource'];

/** Calls that run a program named by their first argument (as a string). */
const SPAWNERS: ReadonlySet<string> = new Set([
	'spawn',
	'spawnSync',
	'exec',
	'execSync',
	'execFile',
	'execFileSync',
]);

/** A program text that IS a downloader: `curl`, `/usr/bin/wget`, `X/curl`. */
const DOWNLOADER = /^(?:\S*\/)?(curl|wget)(?:\.exe)?$/;

/**
 * An argv[0] that RUNS another program named later in the same argv: privilege and
 * environment wrappers, and a container runner's subcommand (`compose exec -T svc curl …`
 * — the runner's own binary is prefixed by a helper, so the literal array starts at
 * `exec`). In such an argv a later element that IS a downloader is the program run.
 */
const LAUNCHER =
	/^(?:\S*\/)?(?:sudo|doas|env|timeout|nice|nohup|runuser|docker|podman|compose|exec|run)$/;

/** Objects whose `.Bun` IS the Bun global. */
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(['globalThis', 'global', 'self', 'window']);

/**
 * Every spelling the detector can fire on contains one of these, so a file that spells
 * none is skipped unparsed. Implied BY the detector, never narrower than it: a module
 * specifier ends in its name and a quote, `Bun.connect` spells `connect`, a curl site
 * spells `curl` — the planted controls run through this filter too.
 */
const TRANSPORT_HINT =
	/(?:http|https|http2|net|tls|dgram)['"`]|['"`](?:bun|ws|undici|axios|node-fetch|got)['"`]|\bBun\b|\bconnect\b|udpSocket|WebSocket|EventSource|curl|wget|\b(?:globalThis|global|self|window)\b/;

interface TransportModule {
	/** `node:https`, `Bun`, `package:ws` — the prefix of every kind it yields. */
	readonly label: string;
	/** The dialling bindings; null = every binding dials (a client package). */
	readonly diallers: readonly string[] | null;
}

function transportModule(specifier: string): TransportModule | null {
	if (specifier === 'bun') return { label: 'Bun', diallers: BUN_DIALLERS };
	if (CLIENT_PACKAGES.has(specifier)) return { label: `package:${specifier}`, diallers: null };
	const name = specifier.replace(/^node:/, '');
	const diallers = NODE_DIALLERS[name];
	return diallers === undefined ? null : { label: `node:${name}`, diallers };
}

/**
 * The kind one binding of `module` yields: `member` null = the whole module. `default`
 * is the whole module too: a node built-in's default export IS its namespace
 * (`(await import('node:https')).default.request`).
 */
function dialKind(module: TransportModule, member: string | null): string | null {
	if (module.diallers === null || member === null || member === 'default') return module.label;
	return module.diallers.includes(member) ? `${module.label}.${member}` : null;
}

/** The kinds an object pattern destructures out of `module` (a rest element = the whole). */
function destructuredKinds(module: TransportModule, pattern: AstNode): (string | null)[] {
	return (pattern.properties as AstNode[]).map((property) => {
		if (property.type === 'RestElement') return dialKind(module, null);
		const key = property.computed === true ? literalSpecifier(property.key) : nameOf(property.key);
		return dialKind(module, key);
	});
}

/** The text a program argument spells, with `X` for each interpolation, or null. */
function programText(node: unknown): string | null {
	const expression = node as AstNode | null | undefined;
	if (expression === null || expression === undefined) return null;
	if (expression.type === 'StringLiteral') return expression.value as string;
	if (expression.type === 'TemplateLiteral') {
		return (expression.quasis as Array<{ value: { cooked: string } }>)
			.map((quasi) => quasi.value.cooked)
			.join('X');
	}
	if (expression.type === 'BinaryExpression' && expression.operator === '+') {
		const left = programText(expression.left);
		return left === null ? null : `${left}X`;
	}
	return null;
}

/** `spawn curl` / `spawn wget` when the text's first word is a downloader. */
function downloaderKind(text: string | null): string | null {
	const program = text?.trimStart().split(/\s+/)[0] ?? '';
	const match = DOWNLOADER.exec(program);
	return match === null ? null : `spawn ${match[1]}`;
}

/** The callee's name: `f` for `f(…)`, `x` for `a.x(…)` / `a['x'](…)`. */
function calleeName(callee: AstNode): string | null {
	if (callee.type === 'Identifier') return callee.name as string;
	if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') return null;
	return callee.computed === true
		? literalSpecifier(callee.property)
		: nameOf(callee.property as AstNode);
}

/** The program an argv element names: a literal/path/template, or a binary table's `.curl`. */
function argvProgram(element: AstNode | null | undefined): string | null {
	if (element === null || element === undefined) return null;
	if (element.type === 'MemberExpression' || element.type === 'OptionalMemberExpression') {
		return calleeName(element);
	}
	return programText(element);
}

/** `spawn curl` when `text` IS a downloader, whole (a later argv element, a helper's argument). */
function wholeDownloaderKind(text: string | null): string | null {
	const match = text === null ? null : DOWNLOADER.exec(text);
	return match === null || match === undefined ? null : `spawn ${match[1]}`;
}

/**
 * argv[0] naming a downloader — or argv[0] a LAUNCHER and a later element that IS one
 * (`['sudo', '-u', 'x', 'curl', …]`, `['exec', '-T', 'svc', 'curl', …]`).
 */
function argvKind(array: AstNode): string | null {
	const elements = array.elements as (AstNode | null)[];
	const first = argvProgram(elements[0]);
	const direct = downloaderKind(first);
	if (direct !== null || first === null || !LAUNCHER.test(first)) return direct;
	for (const element of elements.slice(1)) {
		const kind = wholeDownloaderKind(argvProgram(element));
		if (kind !== null) return kind;
	}
	return null;
}

/**
 * The curl/wget kind of one node, or null. A call is a site when it is a spawn-family
 * call or `which()` whose leading string starts with a downloader, OR when ANY argument
 * IS a downloader's name: a helper that takes the program by argument
 * (`exec(ctx, 'curl', argv, …)` — the host installer resolves it to the OS row's path).
 */
function childKind(node: AstNode): string | null {
	if (node.type === 'ArrayExpression') return argvKind(node);
	if (node.type === 'TaggedTemplateExpression') {
		const tag = calleeName(node.tag as AstNode);
		return tag === '$' ? downloaderKind(programText(node.quasi)) : null;
	}
	if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return null;
	const args = node.arguments as unknown[];
	for (const argument of args) {
		const kind = wholeDownloaderKind(programText(argument));
		if (kind !== null) return kind;
	}
	const name = calleeName(node.callee as AstNode);
	if (name === null || (name !== 'which' && !SPAWNERS.has(name))) return null;
	return downloaderKind(programText(args[0]));
}

/** The Bun global as a transport module (`Bun.connect` → kind `Bun.connect`). */
const BUN_GLOBAL = transportModule('bun') as TransportModule;

/** A reference to the Bun global: `Bun`, `globalThis.Bun`, `globalThis['Bun']`, `self?.Bun`. */
function isBunReference(node: AstNode, parent: AstNode | undefined): boolean {
	if (node.type === 'Identifier') return node.name === 'Bun' && !isNameOnly(node, parent);
	if (node.type !== 'MemberExpression' && node.type !== 'OptionalMemberExpression') return false;
	const object = node.object as AstNode;
	return (
		object.type === 'Identifier' &&
		GLOBAL_OBJECTS.has(object.name as string) &&
		readsProperty(node, 'Bun')
	);
}

/** `const B = Bun` / `B = globalThis.Bun` — the alias name, or null. */
function bunAliasName(node: AstNode, parent: AstNode | undefined): string | null {
	if (parent?.type === 'VariableDeclarator' && parent.init === node) {
		const id = parent.id as AstNode;
		return id.type === 'Identifier' ? (id.name as string) : null;
	}
	if (parent?.type === 'AssignmentExpression' && parent.right === node) {
		const left = parent.left as AstNode;
		return left.type === 'Identifier' ? (left.name as string) : null;
	}
	return null;
}

/** Expression wrappers the value flows THROUGH (`Bun as X`); any other `TS*` parent is a type. */
const VALUE_WRAPPER = /^TS(As|Satisfies|NonNull|TypeAssertion|Instantiation)Expression$/;

/**
 * The Bun global read like a namespace (`namespaceUseKinds`): `Bun.connect`, `Bun?.connect`,
 * `Bun['udpSocket']`, `const { connect } = Bun`, and Bun HANDED ON WHOLE (an argument, a
 * property value, `Bun[k]` with a key the scanner cannot read) — the whole module, kind
 * `Bun`. Not a use: an alias (registered in pass 1, its reads counted under its name), a
 * `typeof` / comparison / `in` probe, a type.
 */
function bunGlobalKinds(node: AstNode, parent: AstNode | undefined): (string | null)[] {
	if (!isBunReference(node, parent)) return [];
	if (bunAliasName(node, parent) !== null) return [];
	if (parent?.type === 'UnaryExpression' && parent.operator === 'typeof') return [];
	if (parent?.type === 'BinaryExpression') return [];
	if (parent?.type.startsWith('TS') === true && !VALUE_WRAPPER.test(parent.type)) return [];
	return namespaceUseKinds(BUN_GLOBAL, node, parent);
}

/**
 * `fetch` READ OFF a global object (RCZ-279) — `globalThis.fetch(u)`, `self?.fetch`,
 * `window['fetch']`, `const { fetch: dial } = globalThis` — the same socket as the bare
 * global the `fetch` census reads, under a member spelling that census cannot see (it
 * deliberately skips `x.fetch`: a deps object's member is a handed-in value). Not a
 * use: an ASSIGNMENT to it (a stub), a `typeof` probe, a type.
 */
function globalFetchKinds(node: AstNode, parent: AstNode | undefined): (string | null)[] {
	if (node.type === 'VariableDeclarator') return globalFetchDestructured(node);
	if (node.type !== 'MemberExpression' && node.type !== 'OptionalMemberExpression') return [];
	const object = node.object as AstNode;
	if (object.type !== 'Identifier' || !GLOBAL_OBJECTS.has(object.name as string)) return [];
	if (!readsProperty(node, 'fetch')) return [];
	if (parent?.type === 'AssignmentExpression' && parent.left === node) return [];
	if (parent?.type === 'UnaryExpression' && parent.operator === 'typeof') return [];
	if (parent?.type.startsWith('TS') === true && !VALUE_WRAPPER.test(parent.type)) return [];
	return [GLOBAL_FETCH];
}

/** `const { fetch } = globalThis` / `const { fetch: f } = self` — the destructured half. */
function globalFetchDestructured(declarator: AstNode): (string | null)[] {
	const init = declarator.init as AstNode | null;
	const id = declarator.id as AstNode;
	if (init?.type !== 'Identifier' || !GLOBAL_OBJECTS.has(init.name as string)) return [];
	if (id.type !== 'ObjectPattern') return [];
	return (id.properties as AstNode[]).map((property) => {
		if (property.type === 'RestElement') return GLOBAL_FETCH;
		const key = property.computed === true ? literalSpecifier(property.key) : nameOf(property.key);
		return key === 'fetch' ? GLOBAL_FETCH : null;
	});
}

/** The kind of a `fetch` read off a global object. */
const GLOBAL_FETCH = 'globalThis.fetch';

/** `new WebSocket(…)` / `new globalThis.EventSource(…)`. */
function constructorKind(node: AstNode): string | null {
	if (node.type !== 'NewExpression') return null;
	const name = calleeName(node.callee as AstNode);
	return name !== null && DIALLING_CONSTRUCTORS.includes(name) ? `new ${name}` : null;
}

/** The nearest ancestor that is not a wrapper (`await`, parentheses, a type assertion). */
function bindingParent(ancestors: readonly AstNode[]): AstNode | undefined {
	for (let index = ancestors.length - 1; index >= 0; index--) {
		const ancestor = ancestors[index] as AstNode;
		if (
			!/^(AwaitExpression|ParenthesizedExpression|TS(As|Satisfies|NonNull)Expression)$/.test(
				ancestor.type,
			)
		) {
			return ancestor;
		}
	}
	return undefined;
}

/** What a literal `import()` / `require()` of a transport module binds, given where it lands. */
function loadKinds(
	module: TransportModule,
	load: AstNode,
	ancestors: readonly AstNode[],
	spaces: Map<string, TransportModule>,
): (string | null)[] {
	const parent = bindingParent(ancestors);
	if (parent?.type === 'VariableDeclarator') {
		const id = parent.id as AstNode;
		if (id.type === 'ObjectPattern') return destructuredKinds(module, id);
		if (id.type === 'Identifier') {
			spaces.set(id.name as string, module);
			return [];
		}
	}
	const outer = ancestors[ancestors.length - 1];
	const isMember = outer?.type === 'MemberExpression' || outer?.type === 'OptionalMemberExpression';
	if (outer !== undefined && isMember && outer.object === load) {
		const member = calleeName(outer);
		if (!isDynamicImport(load)) return [dialKind(module, member)];
		// An import() is a PROMISE: `.then`'s callback receives the module; any other member
		// (`.catch`, `.finally` …) passes it on whole.
		const call = ancestors[ancestors.length - 2];
		if (member === 'then' && call?.type === 'CallExpression' && call.callee === outer) {
			return thenKinds(module, (call.arguments as AstNode[])[0], spaces);
		}
	}
	return [dialKind(module, null)];
}

/** `import(…)` (as opposed to `require(…)`, which returns the module itself). */
function isDynamicImport(load: AstNode): boolean {
	return (
		load.type === 'ImportExpression' || (load.callee as AstNode | undefined)?.type === 'Import'
	);
}

/**
 * What `import(m).then(callback)` binds: the callback's FIRST parameter is the module —
 * a name (registered as a namespace), a destructuring (its dialling keys), none (the
 * module unused); a callback the scanner cannot read (a function value) is the whole.
 */
function thenKinds(
	module: TransportModule,
	callback: AstNode | undefined,
	spaces: Map<string, TransportModule>,
): (string | null)[] {
	const isFunction =
		callback?.type === 'ArrowFunctionExpression' || callback?.type === 'FunctionExpression';
	if (callback === undefined || !isFunction) return [dialKind(module, null)];
	const parameter = (callback.params as AstNode[])[0];
	if (parameter === undefined) return [];
	if (parameter.type === 'ObjectPattern') return destructuredKinds(module, parameter);
	if (parameter.type === 'Identifier') {
		spaces.set(parameter.name as string, module);
		return [];
	}
	return [dialKind(module, null)];
}

/** The static half: import / export-from / import-equals statements. */
function staticTransportKinds(
	program: AstNode,
	spaces: Map<string, TransportModule>,
): (string | null)[] {
	const kinds: (string | null)[] = [];
	for (const statement of program.body as AstNode[]) {
		const source = statement.source as AstNode | null | undefined;
		if (statement.type === 'TSImportEqualsDeclaration' && statement.importKind !== 'type') {
			const specifier = literalSpecifier((statement.moduleReference as AstNode).expression);
			const module = specifier === null ? null : transportModule(specifier);
			if (module !== null) spaces.set(nameOf(statement.id), module);
			continue;
		}
		if (source === null || source === undefined) continue;
		const module = transportModule(source.value as string);
		if (module === null) continue;
		if (statement.importKind === 'type' || statement.exportKind === 'type') continue;
		if (statement.type === 'ExportAllDeclaration') {
			kinds.push(dialKind(module, null));
			continue;
		}
		// A client package is a site by being loaded at all (a side-effect import included).
		if (module.diallers === null) kinds.push(module.label);
		for (const binding of (statement.specifiers ?? []) as AstNode[]) {
			if (binding.importKind === 'type' || binding.exportKind === 'type') continue;
			if (binding.type === 'ImportSpecifier')
				kinds.push(dialKind(module, nameOf(binding.imported)));
			else if (binding.type === 'ExportSpecifier')
				kinds.push(dialKind(module, nameOf(binding.local)));
			else if (binding.type === 'ExportNamespaceSpecifier') kinds.push(dialKind(module, null));
			else spaces.set(nameOf(binding.local), module); // namespace / default import
		}
	}
	return kinds;
}

/** local name → kind, for every dialler a module imports BY NAME from a transport module. */
function importedDiallers(program: AstNode): Map<string, string> {
	const out = new Map<string, string>();
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue;
		const module = transportModule((statement.source as AstNode).value as string);
		if (module === null) continue;
		for (const binding of statement.specifiers as AstNode[]) {
			if (binding.type !== 'ImportSpecifier' || binding.importKind === 'type') continue;
			const kind = dialKind(module, nameOf(binding.imported));
			if (kind !== null) out.set(nameOf(binding.local), kind);
		}
	}
	// a local alias (`const S = SQL`) dials as the binding it names (review-diff 3 #4/#7):
	// followed to a fixed point, so every `new S()` is a site too
	for (let grew = out.size > 0; grew; ) {
		grew = false;
		walkAst(program.body, [], (node) => {
			if (node.type !== 'VariableDeclarator' || (node.id as AstNode).type !== 'Identifier') return;
			const init =
				node.init === null || node.init === undefined ? null : unwrapValue(node.init as AstNode);
			const kind = init?.type === 'Identifier' ? out.get(init.name as string) : undefined;
			const alias = (node.id as AstNode).name as string;
			if (kind !== undefined && !out.has(alias)) {
				out.set(alias, kind);
				grew = true;
			}
		});
	}
	return out;
}

/** How a namespace binding of a transport module is used at one reference. */
function namespaceUseKinds(
	module: TransportModule,
	node: AstNode,
	parent: AstNode | undefined,
): (string | null)[] {
	const isMember =
		parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression';
	if (parent !== undefined && isMember && parent.object === node) {
		return [dialKind(module, calleeName(parent))];
	}
	if (parent?.type === 'VariableDeclarator' && parent.id === node) return []; // its own binding
	if (isParameterOf(node, parent)) return []; // its own binding (`.then((https) => …)`)
	if (parent?.type === 'VariableDeclarator' && parent.init === node) {
		const id = parent.id as AstNode;
		if (id.type === 'ObjectPattern') return destructuredKinds(module, id);
	}
	return [dialKind(module, null)]; // handed on whole
}

/** Is `node` one of `parent`'s parameters (a function's own binding of the name)? */
function isParameterOf(node: AstNode, parent: AstNode | undefined): boolean {
	const params = parent?.params;
	return Array.isArray(params) && params.includes(node);
}

/**
 * The transport kinds one module opens, sorted — `node:https.request`, `node:net`,
 * `Bun.connect`, `new WebSocket`, `package:ws`, `spawn curl` … Pure over its text, so
 * planted controls prove what the real tree is checked for. A parse failure THROWS.
 */
function transportSites(file: string, source: string): string[] {
	return [...new Set(transportSiteList(file, source))];
}

/**
 * Every transport site of `source`, one entry PER SITE (a kind repeats): `transportSites`
 * uncollapsed — the import binding of a dialler, AND each value reference of that binding
 * (`new SQL(…)` twice in one file = 2 more sites; a type position is none).
 */
function transportSiteList(file: string, source: string): string[] {
	const program = parseProgram(file, source);
	const spaces = new Map<string, TransportModule>();
	const kinds: (string | null)[] = staticTransportKinds(program, spaces);
	const imported = importedDiallers(program);
	const body = (program.body as AstNode[]).filter(
		(statement) =>
			statement.type !== 'ImportDeclaration' &&
			statement.type !== 'TSImportEqualsDeclaration' &&
			!('source' in statement && statement.source),
	);
	// Pass 1: literal loads and aliases of the Bun global (they bind a namespace the
	// second pass reads).
	walkAst(body, [], (node, ancestors) => {
		const specifier = loadedSpecifier(node);
		const module = typeof specifier === 'string' ? transportModule(specifier) : null;
		if (module !== null) kinds.push(...loadKinds(module, node, ancestors, spaces));
		const parent = ancestors[ancestors.length - 1];
		const alias = isBunReference(node, parent) ? bunAliasName(node, parent) : null;
		if (alias !== null) spaces.set(alias, BUN_GLOBAL);
	});
	// Pass 2: namespace uses (aliases of Bun included), `Bun.*`, constructors, downloader children.
	walkAst(body, [], (node, ancestors) => {
		const parent = ancestors[ancestors.length - 1];
		const space = node.type === 'Identifier' ? spaces.get(node.name as string) : undefined;
		if (space !== undefined && !isNameOnly(node, parent)) {
			kinds.push(...namespaceUseKinds(space, node, parent));
		}
		const dialler = node.type === 'Identifier' ? imported.get(node.name as string) : undefined;
		if (
			dialler !== undefined &&
			!isNameOnly(node, parent) &&
			!ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type)) &&
			!(parent?.type === 'VariableDeclarator' && parent.id === node)
		) {
			kinds.push(dialler);
		}
		kinds.push(
			...bunGlobalKinds(node, parent),
			...globalFetchKinds(node, parent),
			constructorKind(node),
			childKind(node),
		);
	});
	return kinds.filter((kind): kind is string => kind !== null).sort();
}

/** file → its transport kinds, for every file that has any. Comments never count. */
function transportCensus(sources: ReadonlyMap<string, string>): Map<string, string[]> {
	const census = new Map<string, string[]>();
	for (const [file, source] of sources) {
		const code = stripComments(source);
		if (!TRANSPORT_HINT.test(code)) continue;
		const kinds = transportSites(file, code);
		if (kinds.length > 0) census.set(file, kinds);
	}
	return census;
}

interface TransportRow {
	readonly file: string;
	readonly kind: string;
	/** What it dials, and why it is not on a door — never "it is safe". */
	readonly reason: string;
	/**
	 * The exact number of sites of this kind in the file (review-diff 2 #8): a further dial
	 * in an exempt file is red until reasoned in. Required on the Bun.SQL rows.
	 */
	readonly sites?: number;
}

/**
 * EVERY non-`fetch` transport site of `src/` + `tools/`, as measured 2026-12-11 when the
 * census learned them (+ Bun.SQL / Bun.sql 2026-12-17, RCZ-279 / review-diff #4). Exact both ways, shrink-only: these are pre-existing sockets the
 * `fetch` census was blind to, not new doors; a NEW one is red, never a new row by habit.
 */
// measured 2026-12-17 (every `SQL` site the census sees: the import binding + each value reference)
// 5 since plan Q3.8 (was 7 in postgres.ts): the import + four constructions in pool.ts — the
// three dedicated-connection dials (liveness lease, dedicated session, backend cancel) now
// share ONE, pool.ts openDedicatedConnection.
const SQL_SITES_POSTGRES = 5;
const SQL_SITES_VECTOR = 2;
const SQL_SITES_MARIADB = 3;
const PLANTED_SQL_FILE = 'src/core/planted/sql.ts';

const TRANSPORT_EXEMPT: readonly TransportRow[] = [
	// Bun's database client (review-diff #4): exactly T1's sanctioned pool owners
	// (sql_confinement_tripwire NEW_SQL_ALLOWLIST — read from that gate, equal both ways),
	// each dialling a CONFIGURED database; each site counted.
	{
		file: 'src/core/db/pool.ts',
		kind: 'Bun.SQL',
		sites: SQL_SITES_POSTGRES,
		reason:
			'THE system-of-record pool (T1): dials only the configured engine database ' +
			'(DB_HOST / DB_SOCKET of ../private/.env); no request value reaches its options.',
	},
	{
		file: 'src/ai/rag/vector_store.ts',
		kind: 'Bun.SQL',
		sites: SQL_SITES_VECTOR,
		reason:
			'the separate pgvector database (T1 sanctioned): DEDALO_RAG_DB_* of the .env, else the ' +
			'engine database host/socket; no request value reaches its options.',
	},
	{
		file: 'src/diffusion/targets/mariadb/db.ts',
		kind: 'Bun.SQL',
		sites: SQL_SITES_MARIADB,
		reason:
			'the MariaDB publication target (T1 sanctioned): DEDALO_DIFFUSION_DB_* of the .env; its ' +
			'one ad-hoc probe takes the credentials the OPERATOR types into the terminal installer ' +
			'(test_diffusion_connection) — no HTTP door reaches it (the install surface is removed).',
	},
	{
		file: 'src/config/unix_socket.ts',
		kind: 'Bun.connect',
		reason:
			'unixSocketIsLive (audit S2-17b): connects to THIS server’s own configured unix socket ' +
			'path (`unix:` only — no hostname, no port, no network hop) to learn whether another ' +
			'instance is listening before binding; ends the socket on open, sends nothing.',
	},
	{
		file: 'src/core/install/dev_listener_check.ts',
		kind: 'node:net.connect',
		reason:
			'Install/dev preflight `accepts()`: a TCP connect to the host:port the operator is about ' +
			'to LISTEN on (0.0.0.0/:: mapped to loopback) to tell "in use" from "free"; 1 s timeout, ' +
			'destroyed on connect, sends nothing. Its own listen address, never a caller-supplied one.',
	},
	{
		file: 'src/core/install/dev_serve.ts',
		kind: 'spawn curl',
		reason:
			'`bun run dev` serving check (class Curl, Bun.which): curl against the development ' +
			'listener THIS install wrote (/health, the root login, /api/v1/counters) — --noproxy *, ' +
			'--max-time 10, password on stdin (never on the command line); the child inherits this ' +
			'process’s environment. curl, not fetch, because Bun’s TLS rejects the local authority’s ' +
			'chain (header).',
	},
	{
		file: 'src/core/install/host/stack/health.ts',
		kind: 'spawn curl',
		reason:
			'The host installer’s last step probes the site it just installed through nginx on THIS ' +
			'machine (STACK_BINARIES.curl, absolute path; --resolve name:port:127.0.0.1 or the trial ' +
			'loopback origin, --max-time 20, -o /dev/null): a status code, no body read, no redirect followed.',
	},
	{
		file: 'src/core/install/host/stack/up.ts',
		kind: 'spawn curl',
		reason:
			'socketHealthProbe: `compose exec -T dedalo curl … --unix-socket <container socket> ' +
			'http://localhost/health` — curl INSIDE the engine container this installer started, to that ' +
			'engine’s own unix socket (no hostname resolved, no network hop); --max-time 10, -o /dev/null, ' +
			'a status code only.',
	},
	{
		file: 'src/core/install/host/production/first_boot.ts',
		kind: 'spawn curl',
		reason:
			"healthProbe (`exec(ctx, 'curl', …)`, the OS row’s absolute curl): /health over the " +
			'instance’s own unix socket (`--unix-socket ctx.paths.socket`, no hostname resolved, no ' +
			'network hop) while the first boot is polled; --max-time 10, -o /dev/null, a status code only.',
	},
	{
		file: 'src/core/install/host/production/public_probe.ts',
		kind: 'spawn curl',
		reason:
			"statusProbe (`exec(ctx, 'curl', …)`): the instance through its public name, pinned to " +
			'THIS machine by `--resolve <server_name>:<https port>:127.0.0.1` (SNI and Host are the ' +
			'name, the socket is loopback); --max-time 20, -o /dev/null, no -L: a status code only.',
	},
	{
		file: 'src/core/install/host/production/runtime.ts',
		kind: 'spawn curl',
		reason:
			"bunFetch (`exec(ctx, 'curl', …)`): downloads the pinned Bun release zip from " +
			'github.com (constant origin + the repo pin; --proto =https, --tlsv1.2, a 10-minute bound); ' +
			'the zip’s sha256 must equal its committed .bun-sha256 row before anything is extracted ' +
			'(assertVerifiedZip). curl, not fetch: the installer’s commands are exec rows the Review ' +
			'shows. Every hop on the guard’s pinned-download hop loop (downloadBunZip → followVettedDownload): ' +
			'vetted, pinned by `--resolve` to the vetted address, --noproxy, `-L --max-redirs 0` ' +
			'(GitHub’s redirect comes back to be vetted, never followed by curl).',
	},
	{
		file: 'src/core/model_store/model_fetch.ts',
		kind: 'spawn curl',
		reason:
			'Model-weight downloads (the curl arm of the model_fetch row in EXEMPT): HUB_BASE + a ' +
			'pinned revision, bytes sha256-verified against model_pins.json before use, idle bound ' +
			'only. curl for resume (-C -) and retry. Every hop on the guard’s pinned-download hop loop ' +
			'(curlFetch → followVettedDownload): vetted, pinned by `--resolve`, --noproxy, ' +
			'`-L --max-redirs 0` (the CDN redirect comes back to be vetted, never followed by curl).',
	},
];

const transportKey = (file: string, kind: string): string => `${file} :: ${kind}`;

/**
 * Planted sources, one per transport form — each run through `transportCensus`, the same
 * filter + detector the real tree goes through. `kind` is what it must report.
 */
const PLANTED_TRANSPORTS: readonly { name: string; source: string; kind: string }[] = [
	{
		name: 'node:https request (named)',
		source: "import { request } from 'node:https';\nexport const go = (u: string) => request(u);",
		kind: 'node:https.request',
	},
	{
		name: 'https.get through a bare-name namespace',
		source: "import * as https from 'https';\nhttps.get('https://example.org/');",
		kind: 'node:https.get',
	},
	{
		name: 'http.request through a default import',
		source: "import http from 'node:http';\nhttp.request({ host: 'example.org' });",
		kind: 'node:http.request',
	},
	{
		name: 'http2 connect, renamed',
		source: "import { connect as dial } from 'node:http2';\ndial('https://example.org');",
		kind: 'node:http2.connect',
	},
	{
		name: 'net through require()',
		source: "const net = require('net');\nnet.createConnection(80, 'example.org');",
		kind: 'node:net.createConnection',
	},
	{
		name: 'tls through a destructured import()',
		source: "const { connect } = await import('node:tls');\nconnect(443, 'example.org');",
		kind: 'node:tls.connect',
	},
	{
		name: 'dgram socket',
		source: "import dgram from 'node:dgram';\ndgram.createSocket('udp4');",
		kind: 'node:dgram.createSocket',
	},
	{
		name: 'a re-export of a dialler',
		source: "export { request as get } from 'node:https';",
		kind: 'node:https.request',
	},
	{
		name: 'a namespace handed on whole',
		source: "import * as net from 'node:net';\nexport const transport = net;",
		kind: 'node:net',
	},
	{
		name: 'Bun.connect',
		source: "Bun.connect({ hostname: 'example.org', port: 443, socket: {} });",
		kind: 'Bun.connect',
	},
	{
		name: "Bun['udpSocket']",
		source: "await Bun['udpSocket']({});",
		kind: 'Bun.udpSocket',
	},
	{
		name: 'connect destructured from Bun',
		source: "const { connect } = Bun;\nconnect({ unix: '/x', socket: {} });",
		kind: 'Bun.connect',
	},
	{
		name: 'udpSocket imported from bun',
		source: "import { udpSocket } from 'bun';\nawait udpSocket({});",
		kind: 'Bun.udpSocket',
	},
	{
		name: 'new WebSocket',
		source: "const socket = new WebSocket('wss://example.org/');",
		kind: 'new WebSocket',
	},
	{
		name: 'new globalThis.EventSource',
		source: "const feed = new globalThis.EventSource('https://example.org/feed');",
		kind: 'new EventSource',
	},
	{
		name: 'a client package',
		source: "import WebSocket from 'ws';\nnew WebSocket.Server({ port: 1 });",
		kind: 'package:ws',
	},
	{
		name: 'a spawned curl (argv literal)',
		source: "Bun.spawn(['curl', '-s', 'https://example.org/']);",
		kind: 'spawn curl',
	},
	{
		name: 'a spawned wget (absolute path)',
		source: "Bun.spawnSync(['/usr/bin/wget', '-q', 'https://example.org/']);",
		kind: 'spawn wget',
	},
	{
		name: 'a spawned curl (interpolated directory)',
		source: 'const bin = "/opt";\nBun.spawn([`${bin}/curl`, "https://example.org/"]);',
		kind: 'spawn curl',
	},
	{
		name: 'a spawned curl from a binary table',
		source: "run([BINARIES.curl, '-sS', 'https://example.org/']);",
		kind: 'spawn curl',
	},
	{
		name: 'child_process execFile',
		source:
			"import { execFile } from 'node:child_process';\nexecFile('curl', ['https://example.org/']);",
		kind: 'spawn curl',
	},
	{
		name: 'child_process exec, concatenated command',
		source: "import { exec } from 'node:child_process';\nexec('curl -s ' + url);",
		kind: 'spawn curl',
	},
	{
		name: 'a Bun shell template',
		source: "import { $ } from 'bun';\nawait $`curl -s ${url}`;",
		kind: 'spawn curl',
	},
	{
		name: 'Bun.which resolving curl',
		source: "const bin = Bun.which('curl');",
		kind: 'spawn curl',
	},
	// A literal import() is a PROMISE: a member read off it is a Promise method, never
	// a module export, and what it resolves to is the module (review finding #5).
	{
		name: 'import() consumed through .then, namespace parameter',
		source: "import('node:https').then((https) => https.request('https://example.org/'));",
		kind: 'node:https.request',
	},
	{
		name: 'import() consumed through .then, destructured parameter',
		source: "import('node:net').then(({ connect }) => connect(80, 'example.org'));",
		kind: 'node:net.connect',
	},
	{
		name: 'import() handed to .then as a function value',
		source: "import('node:tls').then(dial);",
		kind: 'node:tls',
	},
	{
		name: 'import() through another Promise method',
		source: "const pending = import('node:http2').finally(done);",
		kind: 'node:http2',
	},
	{
		name: 'the default export of a loaded node module is the module',
		source: "const m = await import('node:https');\nm.default.request('https://example.org/');",
		kind: 'node:https',
	},
	// Bun reached another way than the bare identifier (review finding #6).
	{
		name: 'globalThis.Bun.connect',
		source: "globalThis.Bun.connect({ hostname: 'example.org', port: 443, socket: {} });",
		kind: 'Bun.connect',
	},
	{
		name: "globalThis['Bun'].udpSocket",
		source: "await globalThis['Bun'].udpSocket({});",
		kind: 'Bun.udpSocket',
	},
	{
		name: 'Bun?.connect',
		source: "Bun?.connect({ hostname: 'example.org', port: 443, socket: {} });",
		kind: 'Bun.connect',
	},
	{
		name: 'an aliased Bun',
		source: "const B = Bun;\nB.connect({ hostname: 'example.org', port: 443, socket: {} });",
		kind: 'Bun.connect',
	},
	// fetch / Bun's native clients under a member spelling (RCZ-279).
	{
		name: 'Bun.fetch',
		source: "const r = await Bun.fetch(url, { redirect: 'follow' });",
		kind: 'Bun.fetch',
	},
	{ name: 'globalThis.fetch', source: 'const r = globalThis.fetch(u);', kind: 'globalThis.fetch' },
	{ name: "self?.['fetch']", source: "await self?.['fetch'](u);", kind: 'globalThis.fetch' },
	{
		name: 'fetch destructured off globalThis',
		source: 'const { fetch: dial } = globalThis;\nawait dial(u);',
		kind: 'globalThis.fetch',
	},
	{
		name: 'a rest element off a global object',
		source: 'const { ...g } = window;\nawait g.fetch(u);',
		kind: 'globalThis.fetch',
	},
	// Bun's database client (review-diff #4): every spelling T1's `new SQL(` misses.
	{ name: "SQL from 'bun'", source: "import { SQL } from 'bun';\nnew SQL(url);", kind: 'Bun.SQL' },
	{ name: 'new Bun.SQL', source: 'const db = new Bun.SQL(url);', kind: 'Bun.SQL' },
	{
		name: "SQL renamed from 'bun'",
		source: "import { SQL as Pg } from 'bun';\nconst db = new Pg(url);",
		kind: 'Bun.SQL',
	},
	{
		name: "the default sql from 'bun'",
		source: "import { sql } from 'bun';\nawait sql`SELECT 1`;",
		kind: 'Bun.sql',
	},
	{ name: 'Bun.sql', source: 'await Bun.sql`SELECT 1`;', kind: 'Bun.sql' },
	// Three clients the hand-written list missed (RDA-1761).
	{
		name: "postgres from 'bun' (sql's second name)",
		source: "import { postgres } from 'bun';\nawait postgres`SELECT 1`;",
		kind: 'Bun.postgres',
	},
	{ name: 'Bun.postgres', source: 'await Bun.postgres`SELECT 1`;', kind: 'Bun.postgres' },
	{
		name: 'new Bun.FetchSession',
		source: 'const s = new Bun.FetchSession();\nawait s.fetch(u);',
		kind: 'Bun.FetchSession',
	},
	{
		name: "FetchSession from 'bun'",
		source: "import { FetchSession } from 'bun';\nawait new FetchSession().fetch(u);",
		kind: 'Bun.FetchSession',
	},
	{
		name: 'new Bun.WebView',
		source: 'const v = new Bun.WebView();\nawait v.navigate(u);',
		kind: 'Bun.WebView',
	},
	{
		name: "S3Client from 'bun'",
		source: "import { S3Client } from 'bun';\nnew S3Client({ endpoint: options.url });",
		kind: 'Bun.S3Client',
	},
	{ name: 'Bun.s3', source: "await Bun.s3.file('k').text();", kind: 'Bun.s3' },
	{
		name: 'RedisClient off a loaded bun',
		source: "const { RedisClient } = await import('bun');\nnew RedisClient(url);",
		kind: 'Bun.RedisClient',
	},
	{ name: 'Bun.redis', source: "await Bun.redis.get('k');", kind: 'Bun.redis' },
	{
		name: 'Bun handed on whole',
		source: 'export const runtime = { dial: Bun };',
		kind: 'Bun',
	},
	{
		name: 'Bun read by a key the scanner cannot read',
		source: 'await Bun[pick()]({});',
		kind: 'Bun',
	},
	{
		name: 'a launcher argv over-reads a downloader ARGUMENT (stated, on purpose)',
		source: "Bun.spawn(['sudo', 'apt-get', 'install', '-y', 'curl']);",
		kind: 'spawn curl',
	},
	// A program named by a helper's ARGUMENT, or behind a launcher (review finding #7).
	{
		name: 'a program-by-argument helper (the host installer’s exec)',
		source: "exec(ctx, 'curl', ['-fsSL', 'https://example.org/x.zip'], 'download');",
		kind: 'spawn curl',
	},
	{
		name: 'a program-by-argument helper, absolute path',
		source: "probe(ctx, '/usr/bin/wget', ['-q', 'https://example.org/']);",
		kind: 'spawn wget',
	},
	{
		name: 'curl run inside a container (compose exec)',
		source: "composeProbe(ctx, ['exec', '-T', 'dedalo', 'curl', '-s', 'http://localhost/']);",
		kind: 'spawn curl',
	},
	{
		name: 'curl behind sudo',
		source: "Bun.spawn(['sudo', '-u', 'www-data', '/usr/bin/curl', 'https://example.org/']);",
		kind: 'spawn curl',
	},
];

/** Sources that open no socket out and must stay unreported. */
const PLANTED_CLEAN: readonly { name: string; source: string }[] = [
	{ name: 'isIP from node:net', source: "import { isIP, isIPv6 } from 'node:net';\nisIP('x');" },
	{
		name: 'a namespace read for a parser',
		source: "import * as net from 'node:net';\nnet.isIP('x');",
	},
	{ name: 'a destructured require of a parser', source: "const { isIP } = require('node:net');" },
	{ name: 'a type-only import', source: "import type { Socket } from 'node:net';\nlet s: Socket;" },
	{
		name: 'an inbound server',
		source: "import { createServer } from 'node:http';\ncreateServer();",
	},
	{ name: 'Bun.serve', source: "Bun.serve({ fetch() { return new Response('x'); } });" },
	{ name: 'curl as a later argument', source: "Bun.spawn(['git', 'clone', 'curl']);" },
	{ name: 'curl in a package list', source: "const packages = ['git', 'curl', 'unzip'];" },
	{ name: 'curl in a comment', source: "// Bun.spawn(['curl', url])\nconst x = 1;" },
	{
		name: 'a parser through .then',
		source:
			"import('node:net').then((net) => net.isIP('x'));\nimport('net').then(({ isIP }) => isIP('y'));",
	},
	{
		name: 'Bun probed and read for non-socket members',
		source:
			"if (typeof Bun !== 'undefined') Bun.file('x');\nconst B = globalThis.Bun;\nB.file('y');\nlet t: typeof Bun.connect;",
	},
	{ name: 'curl inside a longer argument', source: "fact('cURL', 'curl is built in');" },
	{
		name: 'a stub ASSIGNED to globalThis.fetch, a typeof probe, a deps member',
		source:
			"globalThis.fetch = stub;\nif (typeof self.fetch === 'function') x();\nawait deps.fetch(u);",
	},
	{
		name: 'curl as a package behind a non-launcher',
		source: "run(['apt-get', 'install', 'curl']);",
	},
];

describe('outbound: every transport, not only fetch (RCY-387)', () => {
	const census = transportCensus(new Map(sourceFiles().map((entry) => [entry.file, entry.code])));
	const found = new Set(
		[...census].flatMap(([file, kinds]) => kinds.map((kind) => transportKey(file, kind))),
	);
	const rows = new Map(TRANSPORT_EXEMPT.map((row) => [transportKey(row.file, row.kind), row]));

	test('no module opens a non-fetch transport without a reasoned row', () => {
		const offenders = [...found].filter((key) => !rows.has(key)).sort();
		expect(
			offenders,
			'A socket opened outside fetch skips the resolve-and-vet, the redirect policy, the ' +
				'timeout and the byte cap just as a raw fetch does. Reach another server through a ' +
				`door (${GUARD}, ${HARVEST_DOOR}, src/external/transport.ts, ${AGENT_CHANNEL}); ` +
				'engineering/OUTBOUND_SPEC.md names them. Only a site that genuinely can use none ' +
				'(a unix socket, this machine’s own listener) gets a TRANSPORT_EXEMPT row, with a ' +
				`reason saying so.\n  ${offenders.join('\n  ')}`,
		).toEqual([]);
	});

	test('a counted row counts exactly; every Bun.SQL row is counted and they are T1’s pool owners (review-diff 2 #8/#11)', () => {
		const miscounted: string[] = [];
		for (const row of TRANSPORT_EXEMPT) {
			if (/^Bun\.(SQL|sql|postgres)$/.test(row.kind)) {
				expect(row.sites, `${row.file}: a Bun.SQL row carries its site count`).toBeGreaterThan(0);
			}
			if (row.sites === undefined) continue;
			const source = stripComments(readFileSync(join(REPO_ROOT, row.file), 'utf8'));
			const measured = transportSiteList(row.file, source).filter(
				(kind) => kind === row.kind,
			).length;
			if (measured !== row.sites)
				miscounted.push(`${row.file} ${row.kind}: row ${row.sites}, measured ${measured}`);
		}
		expect(
			miscounted,
			'a further dial in an exempt file is a new site: reason it in (or remove it)',
		).toEqual([]);
		// T1's allowlist, read from its gate (no second hand copy to drift)
		const t1 = parseProgram(
			'test/unit/sql_confinement_tripwire.test.ts',
			readFileSync(join(REPO_ROOT, 'test/unit/sql_confinement_tripwire.test.ts'), 'utf8'),
		);
		const allowlist: string[] = [];
		walkAst(t1.body, [], (node) => {
			if (node.type !== 'VariableDeclarator' || nameOf(node.id) !== 'NEW_SQL_ALLOWLIST') return;
			const list = ((node.init as AstNode).arguments as AstNode[])[0] as AstNode;
			for (const element of list.elements as AstNode[]) allowlist.push(element.value as string);
		});
		expect(allowlist.length).toBeGreaterThanOrEqual(3);
		const sqlRows = TRANSPORT_EXEMPT.filter((row) => row.kind === 'Bun.SQL').map((row) => row.file);
		expect(sqlRows.sort()).toEqual(allowlist.sort());
		// planted: a second pool in one file counts 2
		expect(
			transportSiteList(
				PLANTED_SQL_FILE,
				"import { SQL } from 'bun';\nnew SQL(a);\nnew SQL(b);\nlet t: SQL;\ntype P = typeof SQL;",
			).filter((kind) => kind === 'Bun.SQL').length,
		).toBe(3);
		// review-diff 3 #4/#7: an alias dials, a parameter property and a namespace body are code
		const sqlSites = (source: string) =>
			transportSiteList(PLANTED_SQL_FILE, source).filter((kind) => kind === 'Bun.SQL').length;
		expect(sqlSites("import { SQL } from 'bun';\nconst S = SQL;\nnew S(a);\nnew S(b);")).toBe(4);
		// review-diff 5 #4: `implements` is a type position (Babel 8 ClassImplements)
		expect(sqlSites("import { SQL } from 'bun';\nclass C implements SQL {}")).toBe(1);
		expect(
			sqlSites("import { SQL } from 'bun';\nclass C { constructor(private db = new SQL(a)) {} }"),
		).toBe(2);
		expect(
			sqlSites("import { SQL } from 'bun';\nnamespace N { export const db = new SQL(a); }"),
		).toBe(2);
	});

	test('the transport rows may only SHRINK: a row whose site is gone is red', () => {
		const stale = [...rows.keys()].filter((key) => !found.has(key)).sort();
		expect(
			stale,
			`These rows name a transport the file no longer opens — DELETE them.\n  ${stale.join('\n  ')}`,
		).toEqual([]);
		expect(rows.size, 'a duplicated row').toBe(TRANSPORT_EXEMPT.length);
		for (const row of TRANSPORT_EXEMPT) {
			expect(row.reason.length, `${row.file}: a row needs a real reason`).toBeGreaterThan(80);
		}
	});

	test('the pinned-download hop loop’s vetter is the real one in production (only a gate passes another)', () => {
		// `vetHop` (downloadModel) and the `vet` argument of the transports exist for a gate's
		// LOOPBACK hub; a production module passing a vetter of its own would admit what
		// vetDownloadHop refuses. The seam is named only where it is defined, and the test
		// vetter is never imported outside test/.
		const scanned = sourceFiles();
		const seam = [...scanned, ...scriptFiles()]
			.filter((entry) => /\bvetHop\b/.test(entry.code))
			.map((entry) => entry.file);
		expect(seam).toEqual(['src/core/model_store/model_fetch.ts']);
		const testVetter = [...scanned, ...scriptFiles()]
			.filter((entry) => entry.code.includes('loopback_download_vetter'))
			.map((entry) => entry.file);
		expect(testVetter).toEqual([]);
		// The installer's door is called with the context alone.
		const calls = scanned.flatMap((entry) =>
			[...entry.code.matchAll(/(?<!function )\bdownloadBunZip\(([^)]*)\)/g)].map(
				(m) => `${entry.file}: ${m[1]}`,
			),
		);
		expect(calls).toEqual(['src/core/install/host/production/runtime.ts: ctx']);
		// anti-vacuity: the scan reads the module that defines the seam
		expect(scanned.some((entry) => entry.file === 'src/core/model_store/model_fetch.ts')).toBe(
			true,
		);
	});

	test('the census actually sees the tree (anti-vacuity)', () => {
		// The rows are a census result, so a detector that went blind would fail the
		// shrink-only test above; this names the known sites directly as well.
		expect(found.has(transportKey('src/config/unix_socket.ts', 'Bun.connect'))).toBe(true);
		expect(found.has(transportKey('src/core/model_store/model_fetch.ts', 'spawn curl'))).toBe(true);
		// The parser imports of node:net (isIP …) are in the tree and are NOT sites.
		expect(found.has(transportKey(GUARD, 'node:net'))).toBe(false);
	});

	test('every name the running Bun exports is judged: a dialler, or not one (RDA-1761)', () => {
		const exported = [
			...new Set([...Object.keys(require('bun')), ...Object.getOwnPropertyNames(Bun)]),
		];
		expect(exported.length).toBeGreaterThan(80);
		expect(
			unjudgedBunExports(exported),
			'This Bun exports a name no list knows. If it can open a connection to an address its ' +
				'caller names, add it to BUN_DIALLERS with a planted control; else to BUN_NOT_DIALLERS.',
		).toEqual([]);
		expect(BUN_DIALLERS.length).toBeGreaterThan(10);
		expect(BUN_DIALLERS.filter((name) => BUN_NOT_DIALLERS.has(name))).toEqual([]);
		expect(BUN_DIALLERS.filter((name) => !exported.includes(name))).toEqual([]);
		// control: a client added by a later Bun is named
		expect(unjudgedBunExports(['fetch', 'serve', 'QuicClient'])).toEqual(['QuicClient']);
	});

	for (const planted of PLANTED_TRANSPORTS) {
		test(`planted: ${planted.name} → ${planted.kind}`, () => {
			const result = transportCensus(new Map([['src/core/planted.ts', planted.source]]));
			expect(result.get('src/core/planted.ts') ?? []).toContain(planted.kind);
		});
	}

	test('planted clean sources report nothing', () => {
		for (const clean of PLANTED_CLEAN) {
			const result = transportCensus(new Map([['src/core/planted.ts', clean.source]]));
			expect(result.get('src/core/planted.ts') ?? [], clean.name).toEqual([]);
		}
	});

	test('the fetch census alone is blind to every planted transport (why this census exists)', () => {
		for (const planted of PLANTED_TRANSPORTS) {
			expect(
				bareFetchUses('src/core/planted.ts', stripComments(planted.source)),
				`${planted.name}: the fetch census sees it — the control no longer proves anything`,
			).toBe(0);
		}
	});
});

// ---------------------------------------------------------------------------
// WHO HOLDS WHICH DOOR — an IMPORT-GRAPH census, not a grep for a name.
//
// The socket census above proves no module dials out BESIDE the guard. It cannot
// see which module dials THROUGH which door, and two rules depend on that:
//   - `fetchPinnedHop` returns a redirect unread and vets only the ADDRESS. Every
//     other rule a new target must pass again (scheme, https → http, the host
//     allowlist, robots.txt, pacing, the hop limit) lives in ITS CALLER. A second
//     caller is a second redirect loop, and the first one that forgets a rule is
//     an open redirect into an institution's harvester.
//   - A tool reading another site's pages owes robots.txt and a polite pace,
//     which only `harvestFetch` pays. A tool on a raw door skips both silently —
//     and so does one on `followVetted`, whose per-hop robots/pacing check is
//     whatever its caller passes, so it is censused as a door of its own.
//
// A binding is followed, not a spelling: named, renamed, namespace, default,
// `export … from`, `export *`, a top-level `const x = door` re-exported, a
// literal `import()` / `require()` — through any number of re-exporting
// modules. What it deliberately does NOT follow is a WRAPPER (`function get(u)
// { return fetchGuardedText(u) }`): a wrapper is a new function with its own
// contract, reviewed where it is written, and `harvestFetch` is exactly such a
// wrapper around the pinned hop.
// ---------------------------------------------------------------------------

/** The raw doors whose holders are censused. Policy helpers (isPrivateIp, assertPublicUrl…) are free to import. */
const RAW_DOORS = ['fetchPinnedHop', 'fetchBoundedText', 'fetchGuardedText'] as const;

/** The harvest redirect loop — the half-door between the pinned hop and `harvestFetch`. */
const FOLLOW = 'src/core/harvest/follow.ts';

/**
 * `followVetted` is a DOOR too, and censused as one. It vets every hop's URL, but
 * robots.txt and pacing are whatever its CALLER passes as `beforeHop` — the robots
 * fetch itself passes a no-op. A tool importing it gets redirects followed and a
 * pinned socket with neither, and no socket census sees it (it spells no `fetch(`).
 */
const FOLLOW_DOOR = 'followVetted';

/**
 * The harvesting door's second, INTERACTIVE profile (engineering/OUTBOUND_SPEC.md §3.1):
 * the same per-hop vetting with NO robots.txt and a per-origin cap in place of the
 * serial pace. It exists for a request a person is waiting for that a CORE route
 * relays (a map tile), so it is a door of its own — a tool holding it would skip
 * robots.txt and the default pace silently, the exact thing `harvestFetch` is for.
 * A profile is a module-private value, so the entry point is the whole surface.
 */
const INTERACTIVE_DOOR = 'interactiveFetch';

/**
 * The agent channel's two doors. `agentRequest` reads the host's TLS material itself and is
 * what production dials through; `dialAgent` takes the material from its caller and exists
 * for the door's own native gate — no production module may hold it.
 */
const AGENT_CHANNEL_DOORS = ['agentRequest', 'dialAgent'] as const;

/**
 * The ONLY production holders of `agentRequest`. Exact in both directions, like
 * `PINNED_HOP_IMPORTERS`: the holder owes the pairing proof BEFORE it passes a bearer
 * (engineering/PUBLICATION_HOST_SPEC.md §2 rule 3), which the door cannot do for it.
 */
const AGENT_CHANNEL_IMPORTERS: Record<string, string> = {
	'src/core/publication_host/agent_client.ts':
		'THE publication-host client: proves the pairing (local token ⇒ registry fingerprint, then the live /health fingerprint) before any bearer; mutations re-prove live on every call; reads only under a proof keyed on fingerprint + address (publication_host_agent_client_native).',
};

/** Every door-carrying module the census starts from, with the doors it hands out. */
const DOOR_SEEDS: Record<string, readonly string[]> = {
	[GUARD]: RAW_DOORS,
	[FOLLOW]: [FOLLOW_DOOR],
	[AGENT_CHANNEL]: AGENT_CHANNEL_DOORS,
	[HARVEST_DOOR]: [INTERACTIVE_DOOR],
};

/**
 * The reach of a module that names a door-carrying module AND loads something
 * through a NON-literal `import()`. The census cannot know what that loads, so
 * it reports the module instead of guessing it clean.
 */
const OPAQUE = '<non-literal import()>';

/**
 * The ONLY production importer of `fetchPinnedHop`. Exact in both directions: a
 * second importer is refused, and this row fails if its file stops importing it.
 * (Inside the guard, `fetchGuardedText` uses the hop ONCE and refuses any `Location`
 * — no redirect loop, so not a second caller in the sense above.)
 */
const PINNED_HOP_IMPORTERS: Record<string, string> = {
	'src/core/harvest/follow.ts':
		'THE redirect loop of the harvesting door: for EVERY hop it re-runs the scheme, the ' +
		'https → http refusal, the caller’s host policy, the URL length ceiling and the ' +
		'caller’s robots/pacing check before handing the hop to fetchPinnedHop, and stops at ' +
		'MAX_REDIRECTS.',
};

/**
 * The ONLY importers of `followVetted`. Exact in both directions, like
 * `PINNED_HOP_IMPORTERS`: each passes its own per-hop gate, and a third is refused.
 */
const FOLLOW_VETTED_IMPORTERS: Record<string, string> = {
	'src/core/harvest/harvest.ts':
		'harvestFetch: THE harvesting door. Its beforeHop is hopGate — robots.txt for the ' +
		'hop’s origin, then that origin’s paced turn, released with the hop’s Retry-After.',
	'src/core/harvest/robots.ts':
		'The robots.txt fetch itself, under one fixed policy: it IS the robots check (so its ' +
		'beforeHop is a no-op) and is not paced — RFC 9309 §2.3.1.2 asks redirects followed.',
};

/**
 * A core route's row. Not a free-text excuse: each field is something a gate below CHECKS
 * (`interactiveRouteProblems`), because a row that only had to exist would admit any text,
 * including none.
 */
interface InteractiveRoute {
	/** What the route does for the duties below, in prose (at least a sentence's worth). */
	readonly reason: string;
	/** The route's OWN gate — `test/unit/<route>_native.test.ts` — which drives those duties. */
	readonly gate: string;
	/** The route module's runtime exports, ALL of them: route handlers, never a function that takes a URL. */
	readonly handlers: readonly string[];
}

/**
 * The ONLY production holder of `interactiveFetch`. Exact in both directions, like
 * `AGENT_CHANNEL_IMPORTERS`: the holder relays a request a person is waiting for and
 * owes the rest of the contract itself (engineering/OUTBOUND_SPEC.md §3.1) — its request
 * names a stored source, never a URL a client wrote; it names truthfully who chose the
 * host (`addressFrom`: an editor's address is `'stored'`, so it cannot take the whole
 * global budget); it checks the session and the read permission BEFORE it fetches or
 * answers from a cache; it maps EVERY failure of the door to ONE typed refusal for its
 * reader (the public `harvest.*` details name a site and a media type, which would make
 * the route an oracle for which port or service answered); it passes the origin's spacing
 * on every request to that origin (a start owes its spacing to the ones after it — built by
 * `relayRequest`, which carries its own gate because the route's registry owes none yet); and it
 * exports a route handler, never a function that takes a URL (the census does not follow
 * wrappers, so a URL-taking export would hand the door to anyone who imports THAT). The
 * door itself enforces what it can: the scheme's own port on every hop, and a job signal
 * in scope (`harvest_door_native`).
 *
 * A row is `{ reason, gate, handlers }` and is CHECKED, not read: the route module's
 * runtime exports must be exactly `handlers`, and `gate` must exist, import the route,
 * name every handler and carry a real number of tests (`interactiveRouteProblems`, driven
 * on a synthetic tree below, since this table is empty today). At most ONE row.
 *
 * ONE row: the core route that relays map tiles (`api/map_tile.ts`), with its own gate. A
 * row whose module stops holding the door is stale, and fails below.
 */
const INTERACTIVE_IMPORTERS: Record<string, InteractiveRoute> = {
	'src/core/api/map_tile.ts': {
		reason:
			'THE map tile proxy. The request names a stored source, an ontology default or a ' +
			'closed built-in id and never a URL; the session, the component grant and the record ' +
			'scope are checked BEFORE the address is built and before the tile memory is read; ' +
			'`addressFrom` is truthful (an editor-written address is `stored`); the hosts allowlist ' +
			'is the template’s host; the origin’s spacing is put on every request by `relayRequest` ' +
			'(geo/tile_proxy/relay_request.ts), whose own gate drives it through the real door with a ' +
			'synthetic non-zero spacing because no registry row owes one today; the call runs under ' +
			'the signal of its flight, stopped when the last viewer waiting on it has gone; a person ' +
			'is held to a budget of provider calls before the door sees them; the answer must be a ' +
			'2xx of the exact image type whose bytes begin like it; EVERY failure of the door is one ' +
			'`external.transport` refusal; the module exports its handler and nothing that takes a URL.',
		gate: 'test/unit/map_tile_proxy_native.test.ts',
		handlers: ['handleMapTile'],
	},
};

/** The spec says ONE core route (§3.1): a second relay is a change to the spec, not a row. */
const MAX_INTERACTIVE_ROUTES = 1;
/** A `reason` shorter than this says nothing about the route's duties. */
const MIN_ROUTE_REASON_LENGTH = 40;
/**
 * A route gate carries at least this many tests. The route's contract has more than ten
 * clauses (§3.1), so a gate with fewer cannot be driving each; `gate_vacuity_tripwire` is
 * what asks whether a test asserts anything.
 */
const MIN_ROUTE_GATE_TESTS = 10;
/** The shape of a route's own gate: a native gate of its own, in the unit tier. */
const ROUTE_GATE_PATH = /^test\/unit\/[a-z0-9_]+_native\.test\.ts$/;
/** Gates of the harvesting door itself — the census's, never a route's. */
const HARVEST_DOOR_GATES: ReadonlySet<string> = new Set([
	'test/unit/ssrf_one_guard_tripwire.test.ts',
	'test/unit/harvest_door_native.test.ts',
	'test/unit/origin_limiter_native.test.ts',
	'test/unit/module_state_tripwire.test.ts',
]);

/**
 * Tools hold NO raw door. This was a SHRINK-ONLY list of reasoned rows; its last
 * row (tool_import_rdf, which refused the 303/301 every linked-data server answers
 * with) moved to `harvestFetch` on 2026-10-01, and a shrink-only list at zero stays
 * at zero. A tool harvests through `harvestFetch`; a single API call to a
 * configured service belongs in engine code (`src/core/tools/translation.ts`).
 */

type Exposure = Map<string, Set<string>>;

interface CensusState {
	sources: ReadonlyMap<string, string>;
	/** The door-carrying modules the census starts from (`DOOR_SEEDS` unless told otherwise). */
	seeds: Readonly<Record<string, readonly string[]>>;
	links: Map<string, ModuleLinks>;
	/** For each door-CARRYING module: export name → the doors it hands out. */
	exposure: Map<string, Exposure>;
}

/** The doors a module hands out under `name` ('*' = all of them). */
function exposed(state: CensusState, from: string, specifier: string, name: string): Set<string> {
	const target = resolveSpecifier(from, specifier, state.sources);
	const exposure = target === null ? undefined : state.exposure.get(target);
	if (exposure === undefined) return new Set();
	if (name !== '*') return new Set(exposure.get(name) ?? []);
	return new Set([...exposure.values()].flatMap((doors) => [...doors]));
}

/** The doors a module-local name is bound to, following local `const` renames. */
function localReach(
	state: CensusState,
	file: string,
	links: ModuleLinks,
	ref: LocalRef,
): Set<string> {
	let current: LocalRef = ref;
	for (let step = 0; step < 8; step++) {
		const binding = links.imports.find((link) => link.local === current.local);
		if (binding !== undefined) {
			const key =
				binding.imported === '*'
					? (current.member ?? '*')
					: current.member === null
						? binding.imported
						: null;
			return key === null ? new Set() : exposed(state, file, binding.specifier, key);
		}
		const alias = links.aliases.get(current.local);
		if (alias === undefined || (alias.member !== null && current.member !== null)) return new Set();
		current = { local: alias.local, member: alias.member ?? current.member };
	}
	return new Set();
}

function addDoors(exposure: Exposure, name: string, doors: Set<string>): void {
	if (doors.size === 0) return;
	const held = exposure.get(name) ?? new Set<string>();
	for (const door of doors) held.add(door);
	exposure.set(name, held);
}

/** What a module hands out: its re-exports and its exported bindings that carry a door. */
function computeExposure(state: CensusState, file: string, links: ModuleLinks): Exposure {
	const exposure: Exposure = new Map();
	for (const link of links.reexports) {
		if (link.exported !== '*') {
			addDoors(exposure, link.exported, exposed(state, file, link.specifier, link.imported));
			continue;
		}
		const target = resolveSpecifier(file, link.specifier, state.sources);
		for (const [name, doors] of state.exposure.get(target ?? '') ?? []) {
			if (name !== 'default') addDoors(exposure, name, doors);
		}
	}
	for (const ref of links.localExports) {
		addDoors(exposure, ref.exported, localReach(state, file, links, ref));
	}
	return exposure;
}

/**
 * A SEED module's exposure: its seed names, its re-exports and door-carrying exports
 * (as any module), and every export that renames or aliases one of its OWN doors.
 */
function seedExposure(state: CensusState, file: string, links: ModuleLinks): Exposure {
	const own = new Set(state.seeds[file] ?? []);
	const exposure = computeExposure(state, file, links);
	for (const door of own) addDoors(exposure, door, new Set([door]));
	for (const ref of links.localExports) {
		const root = ref.member === null ? aliasRoot(links, ref.local) : null;
		if (root !== null && own.has(root)) addDoors(exposure, ref.exported, new Set([root]));
	}
	return exposure;
}

/** The module-local name a chain of top-level `const x = y` renames ends at. */
function aliasRoot(links: ModuleLinks, local: string): string | null {
	let current = local;
	for (let step = 0; step < 8; step++) {
		const alias = links.aliases.get(current);
		if (alias === undefined) return current;
		if (alias.member !== null) return null;
		current = alias.local;
	}
	return null;
}

/** A stable fingerprint, so the fixpoint knows when nothing changed. */
function exposureKey(exposure: Exposure | undefined): string {
	const entries = [...(exposure ?? new Map<string, Set<string>>())];
	return JSON.stringify(entries.map(([name, doors]) => [name, [...doors].sort()]).sort());
}

/** The name a specifier must spell to reach `file` (a directory for an index module). */
function specifierStem(file: string): string {
	const stem = basename(file).replace(/\.ts$/, '');
	return stem === 'index' ? basename(dirname(file)) : stem;
}

/** One fixpoint pass; true when some module's exposure grew. */
function exposurePass(state: CensusState): boolean {
	const stems = [...state.exposure.keys()].map(specifierStem);
	let grew = false;
	for (const [file, source] of state.sources) {
		// Only a module whose text spells a carrier's name can bind to it — which is
		// what keeps this from parsing the whole tree. A seed is always read, the guard
		// included (RCZ-300, RDA-1540).
		const seeded = state.seeds[file] !== undefined;
		if (!seeded && !stems.some((stem) => source.includes(stem))) continue;
		const links = state.links.get(file) ?? parseLinks(file, source);
		state.links.set(file, links);
		// A seeded door module hands out its seed AND whatever it re-exports or aliases
		// (RCZ-300: frozen to the seed names, `export { fetchPinnedHop as hop } from …`
		// or `export { runWithGeoServiceSeams as withSeams }` inside a seed was unseen).
		const next =
			state.seeds[file] === undefined
				? computeExposure(state, file, links)
				: seedExposure(state, file, links);
		if (exposureKey(next) === exposureKey(state.exposure.get(file))) continue;
		if (next.size > 0) state.exposure.set(file, next);
		grew = true;
	}
	return grew;
}

/** Everything a module binds to: imports, re-exports, and the opaque marker. */
function reachOf(state: CensusState, file: string, links: ModuleLinks): Set<string> {
	const reach = new Set<string>();
	for (const link of [...links.imports, ...links.reexports]) {
		for (const door of exposed(state, file, link.specifier, link.imported)) reach.add(door);
	}
	if (links.opaque) reach.add(OPAQUE);
	return reach;
}

/**
 * file → the raw doors it can reach by BINDING (directly or through any chain
 * of re-exporting modules). Pure over its input, so a synthetic tree can prove
 * what the real one is checked for.
 */
function doorCensus(
	sources: ReadonlyMap<string, string>,
	seeds: Readonly<Record<string, readonly string[]>> = DOOR_SEEDS,
): Map<string, Set<string>> {
	const state: CensusState = { sources, seeds, links: new Map(), exposure: new Map() };
	for (const [file, doors] of Object.entries(seeds)) {
		if (sources.has(file)) state.exposure.set(file, new Map(doors.map((d) => [d, new Set([d])])));
	}
	// Exposure only grows and is bounded by modules × doors, so this terminates.
	while (exposurePass(state)) {
		/* until no carrier's exposure grows */
	}
	const census = new Map<string, Set<string>>();
	for (const [file, links] of state.links) {
		const reach = reachOf(state, file, links);
		if (reach.size > 0) census.set(file, reach);
	}
	return census;
}

function interactiveViolations(
	file: string,
	doors: Set<string>,
	importers: Readonly<Record<string, InteractiveRoute>>,
): string[] {
	if (!doors.has(INTERACTIVE_DOOR) || importers[file] !== undefined) return [];
	return [
		`${file}: holds ${INTERACTIVE_DOOR} — only the core route that relays a stored source may ` +
			'(it skips robots.txt and the default pace on purpose, and owes the permission check ' +
			`itself). Harvest through harvestFetch (${HARVEST_DOOR}).`,
	];
}

function toolViolations(file: string, doors: Set<string>): string[] {
	return [...doors]
		.filter((door) => door !== OPAQUE)
		.map(
			(door) =>
				`${file}: a tool holds ${door}. Harvest pages through harvestFetch (${HARVEST_DOOR}); ` +
				'one API call to a configured service belongs in engine code, not in a tool',
		);
}

function agentChannelViolations(file: string, doors: Set<string>): string[] {
	const found: string[] = [];
	if (doors.has('dialAgent')) {
		found.push(
			`${file}: holds dialAgent — the door's own seam takes TLS material from its caller; ` +
				`production dials through agentRequest (${AGENT_CHANNEL})`,
		);
	}
	if (doors.has('agentRequest') && AGENT_CHANNEL_IMPORTERS[file] === undefined) {
		found.push(
			`${file}: holds agentRequest — only the publication-host client may dial an agent: it ` +
				'proves the pairing before any bearer is sent (engineering/PUBLICATION_HOST_SPEC.md §2)',
		);
	}
	return found;
}

/** Every rule the census enforces, as messages; empty when the tree is clean. */
function doorViolations(
	census: Map<string, Set<string>>,
	interactiveImporters: Readonly<Record<string, InteractiveRoute>> = INTERACTIVE_IMPORTERS,
): string[] {
	const found: string[] = [];
	for (const [file, doors] of census) {
		if (doors.has(OPAQUE)) {
			found.push(
				`${file}: names a door module but loads a non-literal import() — the census cannot see what it reaches`,
			);
		}
		if (doors.has('fetchPinnedHop') && PINNED_HOP_IMPORTERS[file] === undefined) {
			found.push(
				`${file}: holds fetchPinnedHop — only the harvest redirect loop may (it owes every per-hop ` +
					`rule the primitive does not apply). Harvest through harvestFetch (${HARVEST_DOOR}).`,
			);
		}
		if (doors.has(FOLLOW_DOOR) && FOLLOW_VETTED_IMPORTERS[file] === undefined) {
			found.push(
				`${file}: holds ${FOLLOW_DOOR} — it follows redirects but owes robots.txt and pacing to ` +
					`its caller's beforeHop. Harvest through harvestFetch (${HARVEST_DOOR}).`,
			);
		}
		found.push(...agentChannelViolations(file, doors));
		found.push(...interactiveViolations(file, doors, interactiveImporters));
		if (file.startsWith('tools/')) found.push(...toolViolations(file, doors));
	}
	return found.sort();
}

// ---------------------------------------------------------------------------
// What the census cannot see by NAME: a module's runtime export surface, how many times it
// uses a door, and whether a route's row is backed by a gate. Each reader is driven on
// synthetic text below, so it is known to see what it claims to.
// ---------------------------------------------------------------------------

/** The runtime names an `export <declaration>` introduces: an interface and a type alias are erased. */
function declaredRuntimeNames(declaration: AstNode | null | undefined): string[] {
	if (declaration === null || declaration === undefined || declaration.declare === true) return [];
	switch (declaration.type) {
		case 'VariableDeclaration':
			return (declaration.declarations as AstNode[]).flatMap((entry) => patternNames(entry.id));
		case 'FunctionDeclaration':
		case 'ClassDeclaration':
		case 'TSEnumDeclaration':
		case 'TSModuleDeclaration':
			return [nameOf(declaration.id)];
		default:
			return [];
	}
}

/**
 * The names a module exports AT RUN TIME, sorted: declarations, specifiers (renames and
 * `export … from` included), `default`, `export * as ns`. A bare `export * from` hands out
 * names this reader cannot list, so it is reported as `*` — a surface nobody can pin.
 * Type-only exports are erased, so they are not in the list.
 */
function runtimeExportNames(file: string, source: string): string[] {
	const names = new Set<string>();
	for (const statement of parseProgram(file, source).body as AstNode[]) {
		if (statement.type === 'ExportDefaultDeclaration') names.add('default');
		else if (statement.type === 'TSExportAssignment') names.add('export=');
		else if (statement.type === 'ExportAllDeclaration' && statement.exportKind !== 'type') {
			names.add('*');
		} else if (statement.type === 'ExportNamedDeclaration' && statement.exportKind !== 'type') {
			for (const binding of (statement.specifiers ?? []) as AstNode[]) {
				if (binding.exportKind !== 'type') names.add(nameOf(binding.exported));
			}
			for (const name of declaredRuntimeNames(
				statement.declaration as AstNode | null | undefined,
			)) {
				names.add(name);
			}
		}
	}
	return [...names].sort();
}

interface DoorUses {
	/** Every reference to the door's binding (a re-export, an alias, a namespace member). */
	references: number;
	/** The references that ARE the callee of a call. */
	calls: number;
}

/**
 * How `file` uses `door` of `from`: every reference to the binding — imported under any
 * name, through the module's namespace, or re-exported — and which of them are a direct
 * call. Over-inclusive on purpose (a shadowing parameter counts): a module that is legal
 * has exactly the uses it is meant to have, so anything else is for a human to read.
 */
function doorUses(file: string, source: string, from: string, door: string): DoorUses {
	const program = parseProgram(file, source);
	const known = new Map([[from, '']]);
	const reaches = (statement: AstNode): boolean =>
		resolveSpecifier(file, (statement.source as AstNode).value as string, known) === from;
	const direct = new Set<string>();
	const spaces = new Set<string>();
	const uses: DoorUses = { references: 0, calls: 0 };
	for (const statement of program.body as AstNode[]) {
		if (statement.type === 'ImportDeclaration' && statement.importKind !== 'type') {
			if (!reaches(statement)) continue;
			for (const binding of statement.specifiers as AstNode[]) {
				if (binding.importKind === 'type') continue;
				if (binding.type === 'ImportNamespaceSpecifier') spaces.add(nameOf(binding.local));
				else if (binding.type === 'ImportSpecifier' && nameOf(binding.imported) === door) {
					direct.add(nameOf(binding.local));
				}
			}
		} else if (statement.type === 'ExportAllDeclaration' && statement.exportKind !== 'type') {
			if (reaches(statement)) uses.references++;
		} else if (
			statement.type === 'ExportNamedDeclaration' &&
			statement.exportKind !== 'type' &&
			statement.source !== null &&
			statement.source !== undefined &&
			reaches(statement)
		) {
			for (const binding of statement.specifiers as AstNode[]) {
				const named = binding.type === 'ExportNamespaceSpecifier' || nameOf(binding.local) === door;
				if (binding.exportKind !== 'type' && named) uses.references++;
			}
		}
	}
	const body = (program.body as AstNode[]).filter(
		(statement) =>
			statement.type !== 'ImportDeclaration' && !('source' in statement && statement.source),
	);
	walkAst(body, [], (node, ancestors) => {
		if (node.type !== 'Identifier') return;
		const parent = ancestors[ancestors.length - 1];
		if (isNameOnly(node, parent)) return;
		if (direct.has(node.name as string)) {
			uses.references++;
			if (parent?.type === 'CallExpression' && parent.callee === node) uses.calls++;
		} else if (spaces.has(node.name as string)) {
			uses.references++;
			const reachesDoor =
				parent?.type === 'MemberExpression' &&
				parent.object === node &&
				readsProperty(parent, door);
			const outer = ancestors[ancestors.length - 2];
			if (reachesDoor && outer?.type === 'CallExpression' && outer.callee === parent) uses.calls++;
		}
	});
	return uses;
}

/** What is wrong with one route row, as messages. `sources` holds the route's and its gate's text. */
function routeRowProblems(
	file: string,
	row: InteractiveRoute,
	sources: ReadonlyMap<string, string>,
): string[] {
	const problems: string[] = [];
	const say = (what: string) => problems.push(`${file}: ${what}`);
	if (!file.startsWith('src/core/')) say('the relay is a CORE module, never a tool');
	if (row.reason.trim().length < MIN_ROUTE_REASON_LENGTH) {
		say(`reason is shorter than ${MIN_ROUTE_REASON_LENGTH} characters — say what the route does`);
	}
	const handlers = [...row.handlers];
	if (
		handlers.length === 0 ||
		new Set(handlers).size !== handlers.length ||
		handlers.includes('')
	) {
		say('handlers must be a non-empty list of distinct export names');
	}
	const routeSource = sources.get(file);
	if (routeSource === undefined) say('the route module could not be read');
	else {
		const exports = runtimeExportNames(file, routeSource);
		if (exports.join() !== [...handlers].sort().join()) {
			say(
				`runtime exports [${exports.join(', ')}] are not exactly the handlers [${[...handlers].sort().join(', ')}] — ` +
					'a route exports route handlers and nothing a caller could hand a URL to',
			);
		}
	}
	problems.push(...routeGateProblems(file, row, handlers, sources));
	return problems;
}

/** What is wrong with a route's gate: its shape, that it exists, and that it is about THIS route. */
function routeGateProblems(
	file: string,
	row: InteractiveRoute,
	handlers: readonly string[],
	sources: ReadonlyMap<string, string>,
): string[] {
	const say = (what: string) => [`${file}: gate ${row.gate} ${what}`];
	if (!ROUTE_GATE_PATH.test(row.gate)) return say('is not test/unit/<route>_native.test.ts');
	if (HARVEST_DOOR_GATES.has(row.gate))
		return say('is one of the door’s own gates, not the route’s');
	const gateSource = sources.get(row.gate);
	if (gateSource === undefined) return say('does not exist');
	const problems: string[] = [];
	const code = stripComments(gateSource);
	const importsRoute = parseLinks(row.gate, gateSource).imports.some(
		(link) => resolveSpecifier(row.gate, link.specifier, new Map([[file, '']])) === file,
	);
	if (!importsRoute) problems.push(...say('does not import the route module'));
	for (const handler of handlers) {
		if (!new RegExp(`(?<![\\w$])${handler}(?![\\w$])`).test(code)) {
			problems.push(...say(`never names the handler ${handler}`));
		}
	}
	const tests = (code.match(/(?<![\w$.])(?:test|it)(?:\.\w+)?\s*\(/g) ?? []).length;
	if (tests < MIN_ROUTE_GATE_TESTS) {
		problems.push(
			...say(`has ${tests} tests; a route's contract needs at least ${MIN_ROUTE_GATE_TESTS}`),
		);
	}
	if (!/(?<![\w$.])expect\s*\(/.test(code)) problems.push(...say('asserts nothing'));
	return problems;
}

/** Every problem with the table of routes that may hold the interactive door; empty when sound. */
function interactiveRouteProblems(
	rows: Readonly<Record<string, InteractiveRoute>>,
	sources: ReadonlyMap<string, string>,
): string[] {
	const files = Object.keys(rows);
	const problems: string[] = [];
	if (files.length > MAX_INTERACTIVE_ROUTES) {
		problems.push(
			`${files.length} routes hold ${INTERACTIVE_DOOR} (${files.join(', ')}): the spec allows ONE ` +
				'(engineering/OUTBOUND_SPEC.md §3.1) — a second relay is a change to the spec first',
		);
	}
	for (const file of files)
		problems.push(...routeRowProblems(file, rows[file] as InteractiveRoute, sources));
	return problems;
}

describe('who holds which door (import-graph census)', () => {
	const scanned = sourceFiles();
	const census = doorCensus(new Map(scanned.map((entry) => [entry.file, entry.code])));

	test('the census finds the holders it is supposed to (anti-vacuity)', () => {
		// A census that resolved nothing would pass every rule below.
		expect([...(census.get('src/core/harvest/follow.ts') ?? [])]).toEqual(['fetchPinnedHop']);
		for (const file of Object.keys(FOLLOW_VETTED_IMPORTERS)) {
			expect([...(census.get(file) ?? [])], file).toEqual([FOLLOW_DOOR]);
		}
		expect(census.get('src/core/tools/translation.ts')?.has('fetchGuardedText')).toBe(true);
		expect(census.get('src/core/tools/transcription_local_asr.ts')?.has('fetchBoundedText')).toBe(
			true,
		);
		// The harvesting tool holds the door it should, and through it no raw one.
		const rdf = 'tools/tool_import_rdf/server/index.ts';
		const withHarvest = doorCensus(
			new Map(scanned.map((entry) => [entry.file, entry.code])),
			OUTBOUND_DOOR_SEEDS,
		);
		expect([...(withHarvest.get(rdf) ?? [])]).toEqual(['harvestFetch']);
		expect(census.has(rdf)).toBe(false);
		// The interactive door's seed names a function the module really exports — a seed
		// for a name that no longer exists would census nothing and pass every rule below —
		// and the harvesting tools hold the default door only, not this one.
		const harvestCode = scanned.find((entry) => entry.file === HARVEST_DOOR)?.code ?? '';
		expect(harvestCode).toMatch(new RegExp(`export async function ${INTERACTIVE_DOOR}\\b`));
		for (const tool of [
			rdf,
			'tools/tool_numisdata_acquisition/server/index.ts',
			'tools/tool_bibliography_acquisition/server/index.ts',
		]) {
			expect([...(withHarvest.get(tool) ?? [])], tool).toEqual(['harvestFetch']);
		}
	});

	test('the pinned hop has one holder, and no tool holds a raw door', () => {
		const violations = doorViolations(census);
		expect(
			violations,
			`engineering/OUTBOUND_SPEC.md names the doors.\n  ${violations.join('\n  ')}`,
		).toEqual([]);
	});

	test('the exemptions may only SHRINK', () => {
		const stale: string[] = [];
		for (const file of Object.keys(PINNED_HOP_IMPORTERS)) {
			if (census.get(file)?.has('fetchPinnedHop') !== true)
				stale.push(`${file}: no longer holds fetchPinnedHop`);
		}
		for (const file of Object.keys(FOLLOW_VETTED_IMPORTERS)) {
			if (census.get(file)?.has(FOLLOW_DOOR) !== true)
				stale.push(`${file}: no longer holds ${FOLLOW_DOOR}`);
		}
		for (const file of Object.keys(AGENT_CHANNEL_IMPORTERS)) {
			if (census.get(file)?.has('agentRequest') !== true)
				stale.push(`${file}: no longer holds agentRequest`);
		}
		for (const file of Object.keys(INTERACTIVE_IMPORTERS)) {
			if (census.get(file)?.has(INTERACTIVE_DOOR) !== true)
				stale.push(`${file}: no longer holds ${INTERACTIVE_DOOR}`);
		}
		expect(stale, 'a row for a debt already paid hides that it was paid').toEqual([]);
	});

	test('the agent channel is censused like the other doors (synthetic tree)', () => {
		// Every holder shape must be seen — direct, through a barrel, renamed, by namespace,
		// from a tool — and the seam refused everywhere. The client's row (when it exists)
		// is the only legal holder of agentRequest.
		const client = 'src/core/publication_host/agent_client.ts';
		const synthetic = new Map<string, string>([
			[
				AGENT_CHANNEL,
				'export async function agentRequest() {}\nexport async function dialAgent() {}',
			],
			[client, "import { agentRequest } from './transport.ts';\nexport const x = agentRequest;"],
			['src/core/publication_host/barrel.ts', "export * from './transport.ts';"],
			[
				'src/core/area_maintenance/widgets/publication_hosts.ts',
				"import { agentRequest as dial } from '../../publication_host/barrel.ts';\nvoid dial;",
			],
			[
				'src/core/publication_host/seam_user.ts',
				"import { dialAgent } from './transport.ts';\nvoid dialAgent;",
			],
			[
				'tools/tool_pub/server/index.ts',
				"import * as t from '../../../src/core/publication_host/transport.ts';\nvoid t;",
			],
		]);
		const census = doorCensus(synthetic);
		expect([
			...(census.get('src/core/area_maintenance/widgets/publication_hosts.ts') ?? []),
		]).toEqual(['agentRequest']);
		expect([...(census.get('tools/tool_pub/server/index.ts') ?? [])].sort()).toEqual([
			...AGENT_CHANNEL_DOORS,
		]);
		const violations = doorViolations(census);
		const flagged = (file: string, door: string) =>
			violations.some((v) => v.startsWith(`${file}: holds ${door}`));
		expect(flagged('src/core/area_maintenance/widgets/publication_hosts.ts', 'agentRequest')).toBe(
			true,
		);
		expect(flagged('src/core/publication_host/seam_user.ts', 'dialAgent')).toBe(true);
		expect(flagged('tools/tool_pub/server/index.ts', 'dialAgent')).toBe(true);
		expect(flagged(client, 'agentRequest')).toBe(AGENT_CHANNEL_IMPORTERS[client] === undefined);
	});

	test('the interactive profile is censused like the other doors (synthetic tree)', () => {
		// A tool must never reach it — directly, through a barrel, renamed, by namespace —
		// and a core module only by a reasoned row. The legal shapes must NOT be flagged:
		// the default door in a tool, and the one row'd route.
		const up = '../../../src/core';
		const route = 'src/core/map_route/relay.ts';
		const synthetic = new Map<string, string>([
			[
				HARVEST_DOOR,
				'export async function harvestFetch() {}\nexport async function interactiveFetch() {}',
			],
			[
				route,
				"import { interactiveFetch } from '../harvest/harvest.ts';\nexport const handle = () => interactiveFetch;",
			],
			[
				'src/core/other/barrel.ts',
				"export { interactiveFetch as relay } from '../harvest/harvest.ts';",
			],
			[
				'src/core/other/second_route.ts',
				"import { relay } from './barrel.ts';\nexport const again = () => relay;",
			],
			[
				'tools/tool_direct/server/index.ts',
				`import { interactiveFetch } from '${up}/harvest/harvest.ts';\nvoid interactiveFetch;`,
			],
			[
				'tools/tool_barrel/server/index.ts',
				`import { relay as r } from '${up}/other/barrel.ts';\nvoid r;`,
			],
			[
				'tools/tool_namespace/server/index.ts',
				`import * as door from '${up}/harvest/harvest.ts';\nvoid door.interactiveFetch;`,
			],
			[
				'tools/tool_default_only/server/index.ts',
				`import { harvestFetch } from '${up}/harvest/harvest.ts';\nvoid harvestFetch;`,
			],
		]);
		const synth = doorCensus(synthetic);
		const doorsOf = (file: string): string[] => [...(synth.get(file) ?? [])].sort();
		expect(doorsOf(route)).toEqual([INTERACTIVE_DOOR]);
		expect(doorsOf('src/core/other/second_route.ts')).toEqual([INTERACTIVE_DOOR]);
		expect(doorsOf('tools/tool_direct/server/index.ts')).toEqual([INTERACTIVE_DOOR]);
		expect(doorsOf('tools/tool_barrel/server/index.ts')).toEqual([INTERACTIVE_DOOR]);
		expect(doorsOf('tools/tool_namespace/server/index.ts')).toEqual([INTERACTIVE_DOOR]);
		// The default door is not a door of this census, so a harvesting tool stays clean.
		expect(doorsOf('tools/tool_default_only/server/index.ts')).toEqual([]);

		const row = (module: string): InteractiveRoute => ({
			reason: `the one relay (${module}): a synthetic row, long enough to say something`,
			gate: 'test/unit/map_route_native.test.ts',
			handlers: ['handle'],
		});
		const holders = (importers: Record<string, InteractiveRoute>) =>
			[...new Set(doorViolations(synth, importers).map((line) => line.split(':')[0]))].sort();
		// (A barrel re-exporting the door holds it, like the follow-loop's barrel above.)
		const everyone = [
			route,
			'src/core/other/barrel.ts',
			'src/core/other/second_route.ts',
			'tools/tool_barrel/server/index.ts',
			'tools/tool_direct/server/index.ts',
			'tools/tool_namespace/server/index.ts',
		].sort();
		// No row: every holder is refused, the route included.
		expect(holders({})).toEqual(everyone);
		// The route's row excuses the route and ONLY the route — never a tool, never a second module.
		expect(holders({ [route]: row(route) })).toEqual(everyone.filter((file) => file !== route));
		// A tool is refused even WITH a row: the row table is for core modules.
		const tool = 'tools/tool_direct/server/index.ts';
		expect(
			doorViolations(synth, { [tool]: row(tool) }).some((v) =>
				v.startsWith(`${tool}: a tool holds`),
			),
		).toBe(true);
	});

	test('the census sees through every binding form (synthetic tree)', () => {
		// The rules above are only as good as the census, and a clean real tree
		// cannot show that it would catch anything. So a synthetic tree carries one
		// module per evasion, and each must be caught — or, for the legitimate
		// shapes, must NOT be.
		const up = '../../../src/core';
		const synthetic = new Map<string, string>([
			[
				GUARD,
				'export async function fetchPinnedHop() {}\nexport async function fetchBoundedText() {}\n' +
					'export async function fetchGuardedText() {}\nexport function isPrivateIp() {}',
			],
			// The legitimate shapes.
			[
				'src/core/harvest/follow.ts',
				"import { fetchPinnedHop as hop } from '../security/ssrf_guard.ts';\nexport const followVetted = () => hop;",
			],
			[
				'src/core/harvest/robots.ts',
				"import { followVetted } from './follow.ts';\nexport const load = () => followVetted();",
			],
			// A tool on the redirect loop with a no-op beforeHop: no robots, no pace.
			[
				'tools/tool_follow/server/index.ts',
				`import { followVetted } from '${up}/harvest/follow.ts';\n` +
					'export const go = () => followVetted({}, { beforeHop: async () => undefined });',
			],
			['src/core/x/follow_barrel.ts', "export * from '../harvest/follow.ts';"],
			[
				'tools/tool_follow_barrel/server/index.ts',
				`import { followVetted as f } from '${up}/x/follow_barrel.ts';`,
			],
			[
				'src/core/harvest/harvest.ts',
				"import { followVetted } from './follow.ts';\nexport const harvestFetch = () => followVetted();",
			],
			[
				'tools/tool_clean/server/index.ts',
				`import { harvestFetch } from '${up}/harvest/harvest.ts';\n` +
					`import type { fetchPinnedHop as HopType, PinnedHopRequest } from '${up}/security/ssrf_guard.ts';\n` +
					`import { isPrivateIp, type fetchPinnedHop } from '${up}/security/ssrf_guard.ts';`,
			],
			// A tool importing a raw door directly: no row can excuse it any more —
			// neither an arbitrary tool nor the one the last row used to exempt.
			[
				'tools/tool_raw/server/index.ts',
				`import { fetchGuardedText } from '${up}/security/ssrf_guard.ts';`,
			],
			[
				'tools/tool_import_rdf/server/index.ts',
				`import { fetchGuardedText } from '${up}/security/ssrf_guard.ts';`,
			],
			// The evasions: re-export chains, namespace members, renames, loads.
			[
				'src/core/x/barrel.ts',
				"export { fetchGuardedText as get } from '../security/ssrf_guard.ts';",
			],
			['src/core/x/star.ts', "export * from './barrel.ts';"],
			[
				'src/core/y/alias.ts',
				"import * as guard from '../security/ssrf_guard.ts';\nconst hop = guard['fetchPinnedHop'];\nexport { hop as pull };",
			],
			[
				'src/core/z/second_hop.ts',
				"import { fetchPinnedHop } from '../security/ssrf_guard';\nexport default fetchPinnedHop;",
			],
			[
				'src/core/y/computed.ts',
				"import * as guard from '../security/ssrf_guard.ts';\nconst key = pick();\nexport const any = guard[key];",
			],
			['tools/tool_barrel/server/index.ts', `import { get } from '${up}/x/star.ts';`],
			['tools/tool_computed/server/index.ts', `import { any } from '${up}/y/computed.ts';`],
			['tools/tool_alias/server/index.ts', `import { pull as p } from '${up}/y/alias.ts';`],
			['tools/tool_default/server/index.ts', `import anything from '${up}/z/second_hop.ts';`],
			[
				'tools/tool_dynamic/server/index.ts',
				`export async function go() { return (await import('${up}/security/ssrf_guard.ts')).fetchBoundedText; }`,
			],
			['tools/tool_require/server/index.ts', `import m = require('${up}/security/ssrf_guard.ts');`],
			[
				'tools/tool_opaque/server/index.ts',
				`const which = 'ssrf_guard';\nexport const go = () => import(\`${up}/security/\${which}.ts\`);`,
			],
		]);
		const synth = doorCensus(synthetic);
		const doorsOf = (file: string): string[] => [...(synth.get(file) ?? [])].sort();
		expect(doorsOf('tools/tool_clean/server/index.ts')).toEqual([]);
		expect(doorsOf('tools/tool_barrel/server/index.ts')).toEqual(['fetchGuardedText']);
		expect(doorsOf('tools/tool_alias/server/index.ts')).toEqual(['fetchPinnedHop']);
		expect(doorsOf('tools/tool_default/server/index.ts')).toEqual(['fetchPinnedHop']);
		// A key the scanner cannot read is every key.
		expect(doorsOf('tools/tool_computed/server/index.ts')).toEqual([...RAW_DOORS].sort());
		expect(doorsOf('tools/tool_dynamic/server/index.ts')).toEqual([...RAW_DOORS].sort());
		expect(doorsOf('tools/tool_require/server/index.ts')).toEqual([...RAW_DOORS].sort());
		expect(doorsOf('tools/tool_opaque/server/index.ts')).toEqual([OPAQUE]);
		expect(doorsOf('tools/tool_follow/server/index.ts')).toEqual([FOLLOW_DOOR]);
		expect(doorsOf('tools/tool_follow_barrel/server/index.ts')).toEqual([FOLLOW_DOOR]);
		expect(doorsOf('src/core/harvest/harvest.ts')).toEqual([FOLLOW_DOOR]);
		expect(doorsOf('src/core/harvest/follow.ts')).toEqual(['fetchPinnedHop']);

		const violators = [...new Set(doorViolations(synth).map((line) => line.split(':')[0]))].sort();
		expect(violators).toEqual(
			[
				'src/core/x/follow_barrel.ts',
				'src/core/y/alias.ts',
				'src/core/y/computed.ts',
				'src/core/z/second_hop.ts',
				'tools/tool_alias/server/index.ts',
				'tools/tool_follow/server/index.ts',
				'tools/tool_follow_barrel/server/index.ts',
				'tools/tool_barrel/server/index.ts',
				'tools/tool_computed/server/index.ts',
				'tools/tool_default/server/index.ts',
				'tools/tool_dynamic/server/index.ts',
				'tools/tool_import_rdf/server/index.ts',
				'tools/tool_opaque/server/index.ts',
				'tools/tool_raw/server/index.ts',
				'tools/tool_require/server/index.ts',
			].sort(),
		);
	});
});

// ---------------------------------------------------------------------------
// WHAT A DOOR'S HOLDER SAYS, AND WHO READS THE GUARD'S REASONS.
//
// The guard's own `Error.message` names the address it refused (`… resolves to a
// private/reserved address (::1)`): right for the log, an internal-network oracle
// on the wire. So a TOOL that holds any outbound door — a raw one or
// `harvestFetch` — reports a failure as `toErrorBody(toDedaloError(error))` and
// reads no error's `.message` at all (docs/development/tools/security.md item 7).
// And the address-vs-shape split of the guard's refusals is ONE table
// (`SSRF_REFUSAL_KINDS`) read through ONE predicate (`isAddressRefusal`): a module
// spelling an address reason itself is a private copy of that table, which drifts
// the day the guard learns a new reason.
// ---------------------------------------------------------------------------

/**
 * `harvest.ts`'s RUNTIME export surface, exactly. `interactiveFetch`'s profile and the
 * pipeline both profiles run (`harvestWith`) are module-private BY DESIGN: a profile is
 * chosen by which function a caller imported, never by a value it can pass. The door census
 * above sees a holder of a NAMED door (`harvestFetch`, `interactiveFetch`), so exporting the
 * pipeline or a profile builder would hand a tool the choice and pass every census. Adding
 * an export here is therefore a decision: this list is the review.
 */
const HARVEST_DOOR_EXPORTS: readonly string[] = [
	// The two doors.
	'harvestFetch',
	'interactiveFetch',
	// Read by tools and the engine around the door.
	'decodeBody',
	'retryAfterMs',
	'HARVEST_USER_AGENT',
	// The default profile's documented limits (a tool may read them to size a request).
	'HARVEST_DEFAULT_IDLE_TIMEOUT_MS',
	'HARVEST_DEFAULT_MAX_BYTES',
	'HARVEST_DEFAULT_TIMEOUT_MS',
	'HARVEST_MAX_BYTES',
	'HARVEST_MAX_TIMEOUT_MS',
];

describe('the harvesting door keeps its profiles private (outcome, not census)', () => {
	const harvestSource = readFileSync(join(REPO_ROOT, HARVEST_DOOR), 'utf8');

	test('harvest.ts exports exactly the listed names: no profile, no pipeline, no builder', () => {
		const expected = [...HARVEST_DOOR_EXPORTS].sort();
		expect(runtimeExportNames(HARVEST_DOOR, harvestSource)).toEqual(expected);
		// And the reader agrees with the module as it really loads — a reader that saw nothing
		// would pass an empty list, and a list the module does not match would pass a stale reader.
		expect(Object.keys(harvestModule).sort()).toEqual(expected);
	});

	test('the pipeline of both profiles is entered at exactly ONE place per module', () => {
		// harvest.ts calls the redirect loop once (`harvestWith`, which both profiles run) and
		// robots.ts once (the robots.txt fetch). A second call site in harvest.ts is a second
		// pipeline with a `beforeHop` of its own — the way a profile could be chosen by a value.
		for (const file of Object.keys(FOLLOW_VETTED_IMPORTERS)) {
			const source = readFileSync(join(REPO_ROOT, file), 'utf8');
			expect(doorUses(file, source, FOLLOW, FOLLOW_DOOR), file).toEqual({
				references: 1,
				calls: 1,
			});
		}
		// Anti-vacuity: the loop is really bound under that name in each.
		expect(harvestSource).toContain('followVetted(');
	});

	test('the readers see what they claim (synthetic text)', () => {
		const names = (code: string) => runtimeExportNames('src/x.ts', code);
		expect(
			names(
				[
					'export const a = 1, { b, c: [d] } = o;',
					'export function f() {}',
					'export class K {}',
					'export enum E { X }',
					'export { g as h } from "./g.ts";',
					'export * as ns from "./n.ts";',
					'export default function () {}',
					'export type T = string;',
					'export interface I {}',
					'export declare const ambient: number;',
					'export type { Z } from "./z.ts";',
					'const local = 1; export { local as renamed };',
				].join('\n'),
			),
		).toEqual(['E', 'K', 'a', 'b', 'd', 'default', 'f', 'h', 'ns', 'renamed']);
		// A star export hands out names nobody can list: reported, so it can be refused.
		expect(names('export * from "./all.ts";')).toEqual(['*']);

		const uses = (code: string) => doorUses('src/core/harvest/m.ts', code, FOLLOW, FOLLOW_DOOR);
		const imp = "import { followVetted } from './follow.ts';\n";
		expect(uses(`${imp}await followVetted(plan, options);`)).toEqual({ references: 1, calls: 1 });
		// A second call with another gate, an alias, a namespace member, a re-export, a value
		// handed on, a rename: each is seen, and none is a clean single call.
		expect(uses(`${imp}followVetted(a); followVetted(b);`)).toEqual({ references: 2, calls: 2 });
		expect(uses(`${imp}const f = followVetted; f(a); f(b);`)).toEqual({ references: 1, calls: 0 });
		expect(uses(`${imp}run(followVetted);`)).toEqual({ references: 1, calls: 0 });
		expect(uses(`${imp}export const door = { followVetted };`)).toEqual({
			references: 1,
			calls: 0,
		});
		expect(uses("import { followVetted as go } from './follow.ts';\ngo(a); go(b);")).toEqual({
			references: 2,
			calls: 2,
		});
		expect(
			uses("import * as loop from './follow.ts';\nloop.followVetted(a); loop['followVetted'](b);"),
		).toEqual({ references: 2, calls: 2 });
		expect(uses("import * as loop from './follow.ts';\nrun(loop);")).toEqual({
			references: 1,
			calls: 0,
		});
		expect(uses("export { followVetted } from './follow.ts';")).toEqual({
			references: 1,
			calls: 0,
		});
		expect(uses("export * from './follow.ts';")).toEqual({ references: 1, calls: 0 });
		// Not the door: a property of that name, another module's binding, a type-only import.
		expect(uses(`${imp}const x = { followVetted: 1 }; o.followVetted;`)).toEqual({
			references: 0,
			calls: 0,
		});
		expect(uses("import { followVetted } from './elsewhere.ts';\nfollowVetted(a);")).toEqual({
			references: 0,
			calls: 0,
		});
		expect(
			uses("import type { followVetted } from './follow.ts';\ntype T = typeof followVetted;"),
		).toEqual({ references: 0, calls: 0 });
	});
});

describe('the interactive door’s route row is backed by a gate (synthetic rows; the real row is checked above)', () => {
	const route = 'src/core/map_route/relay.ts';
	const gate = 'test/unit/map_route_native.test.ts';
	const goodRoute =
		'export async function handleTile() {}\nexport async function handleLegend() {}\n';
	const goodGate = (tests = MIN_ROUTE_GATE_TESTS): string =>
		[
			"import { handleLegend, handleTile } from '../../src/core/map_route/relay.ts';",
			...Array.from(
				{ length: tests },
				(_, i) =>
					`test('clause ${i}', () => { expect(handleTile).toBeDefined(); void handleLegend; });`,
			),
		].join('\n');
	const row: InteractiveRoute = {
		reason:
			'resolves a stored source, checks the permission first, maps every failure to one refusal',
		gate,
		handlers: ['handleTile', 'handleLegend'],
	};
	const sources = (over: Record<string, string | null> = {}): Map<string, string> => {
		const all: Record<string, string | null> = { [route]: goodRoute, [gate]: goodGate(), ...over };
		return new Map(
			Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== null),
		);
	};
	const problems = (
		rows: Record<string, InteractiveRoute>,
		over: Record<string, string | null> = {},
	): string[] => interactiveRouteProblems(rows, sources(over));

	test('the real table is sound, and is the one tile route', () => {
		const files = new Map<string, string>();
		for (const [file, entry] of Object.entries(INTERACTIVE_IMPORTERS)) {
			for (const needed of [file, entry.gate]) {
				try {
					files.set(needed, readFileSync(join(REPO_ROOT, needed), 'utf8'));
				} catch {
					/* absent: reported by the checker as a missing module or gate */
				}
			}
		}
		expect(interactiveRouteProblems(INTERACTIVE_IMPORTERS, files)).toEqual([]);
		expect(Object.keys(INTERACTIVE_IMPORTERS).length).toBe(MAX_INTERACTIVE_ROUTES);
		// Anti-vacuity: the table is not empty again by accident — the tile proxy is the row, and
		// its module (read above) and gate (exists, imports it) were really checked.
		expect(Object.keys(INTERACTIVE_IMPORTERS)).toEqual(['src/core/api/map_tile.ts']);
		expect([...files.keys()].sort()).toEqual([
			'src/core/api/map_tile.ts',
			'test/unit/map_tile_proxy_native.test.ts',
		]);
	});

	test('a sound row passes', () => {
		expect(problems({ [route]: row })).toEqual([]);
	});

	test('a row that only had to exist is refused: empty reason, no gate, a gate that is not about the route', () => {
		const flagged = (
			rows: Record<string, InteractiveRoute>,
			over?: Record<string, string | null>,
		) => problems(rows, over).length > 0;
		expect(flagged({ [route]: { ...row, reason: '' } })).toBe(true);
		expect(flagged({ [route]: { ...row, reason: 'ok' } })).toBe(true);
		expect(flagged({ [route]: { ...row, gate: '' } })).toBe(true);
		expect(flagged({ [route]: { ...row, gate: 'test/unit/anything.test.ts' } })).toBe(true);
		expect(flagged({ [route]: { ...row, gate: 'test/unit/harvest_door_native.test.ts' } })).toBe(
			true,
		);
		expect(flagged({ [route]: row }, { [gate]: null })).toBe(true); // the gate file does not exist
		expect(flagged({ [route]: row }, { [route]: null })).toBe(true); // nor the route
		expect(
			flagged(
				{ 'tools/tool_x/server/index.ts': row },
				{ 'tools/tool_x/server/index.ts': goodRoute },
			),
		).toBe(true);
		// A gate of the right name that is about something else, or says too little.
		expect(
			flagged({ [route]: row }, { [gate]: goodGate().replace('map_route/relay', 'other/thing') }),
		).toBe(true);
		expect(flagged({ [route]: row }, { [gate]: goodGate(MIN_ROUTE_GATE_TESTS - 1) })).toBe(true);
		expect(flagged({ [route]: row }, { [gate]: goodGate().replace(/expect\(/g, 'check(') })).toBe(
			true,
		);
		expect(flagged({ [route]: row }, { [gate]: goodGate().replace(/handleLegend/g, 'x') })).toBe(
			true,
		);
		expect(flagged({ [route]: { ...row, handlers: [] } })).toBe(true);
		expect(flagged({ [route]: { ...row, handlers: ['handleTile', 'handleTile'] } })).toBe(true);
	});

	test('the route exports its handlers and nothing a caller could hand a URL to', () => {
		const extra = `${goodRoute}export async function fetchTile(url: string) {}\n`;
		expect(problems({ [route]: row }, { [route]: extra }).join('\n')).toContain('fetchTile');
		expect(
			problems({ [route]: row }, { [route]: `${goodRoute}export * from './helpers.ts';\n` }),
		).not.toEqual([]);
		expect(
			problems({ [route]: row }, { [route]: `${goodRoute}export const LIMIT = 1;\n` }),
		).not.toEqual([]);
		// A declared handler the module does not export is as wrong as an undeclared export.
		expect(
			problems({ [route]: row }, { [route]: 'export async function handleTile() {}\n' }),
		).not.toEqual([]);
		// Types are erased: they widen nothing.
		expect(
			problems({ [route]: row }, { [route]: `${goodRoute}export type Tile = string;\n` }),
		).toEqual([]);
	});

	test('ONE route: a second row is refused', () => {
		const other = 'src/core/other_route/relay.ts';
		const rows = { [route]: row, [other]: { ...row } };
		expect(problems(rows, { [other]: goodRoute }).join('\n')).toContain('ONE');
	});
});

/** Every door a tool may hold, the harvesting door included. */
const OUTBOUND_DOOR_SEEDS: Record<string, readonly string[]> = {
	...DOOR_SEEDS,
	// Spread order matters: this key REPLACES `DOOR_SEEDS`'s, so `interactiveFetch` is
	// named here too or the disclosure census below would stop seeing its holders.
	[HARVEST_DOOR]: ['harvestFetch', INTERACTIVE_DOOR],
};

/**
 * `.message` read off a value. Read in code with LITERALS KEPT: a template literal's
 * `${(error as Error).message}` is the commonest read, and blanking literals blanks
 * it too (measured: the census went green over tool_import_rdf that way).
 */
const MESSAGE_READ = /\.message\b/;

/** Tools that hold an outbound door (by binding) and read an error's `.message`. */
function messageDisclosures(code: ReadonlyMap<string, string>): string[] {
	const holders = doorCensus(code, OUTBOUND_DOOR_SEEDS);
	return [...holders.keys()]
		.filter((file) => file.startsWith('tools/') && MESSAGE_READ.test(code.get(file) ?? ''))
		.sort();
}

/** The guard's ADDRESS reasons, from its own table. */
const ADDRESS_REASONS = Object.entries(SSRF_REFUSAL_KINDS)
	.filter(([, kind]) => kind === 'address')
	.map(([reason]) => reason);

/** Modules other than the guard that spell an address reason as a string literal. */
function reasonCopies(files: readonly { file: string; code: string }[]): string[] {
	const spelled = new RegExp(`(['"\`])(?:${ADDRESS_REASONS.join('|')})\\1`);
	return files
		.filter((entry) => entry.file !== GUARD && spelled.test(entry.code))
		.map((entry) => entry.file)
		.sort();
}

describe('a door holder discloses no address, and reads no reason of its own', () => {
	const scanned = sourceFiles();
	const code = new Map(scanned.map((entry) => [entry.file, entry.code]));

	test('a tool holding an outbound door never reads an error’s .message', () => {
		const found = messageDisclosures(code);
		expect(
			found,
			'report a failure as toErrorBody(toDedaloError(error)) — the guard’s message names ' +
				`the refused address:\n  ${found.join('\n  ')}`,
		).toEqual([]);
	});

	test('the disclosure census sees a door holder and a harvester (synthetic tree)', () => {
		const up = '../../../src/core';
		const synthetic = new Map<string, string>([
			[GUARD, 'export async function fetchGuardedText() {}'],
			[
				HARVEST_DOOR,
				'export async function harvestFetch() {}\nexport async function interactiveFetch() {}',
			],
			[
				'tools/tool_a/server/index.ts',
				`import { fetchGuardedText } from '${up}/security/ssrf_guard.ts';\ntry { await fetchGuardedText(u) } catch (e) { out.push((e as Error).message) }`,
			],
			[
				'tools/tool_b/server/index.ts',
				[
					`import { harvestFetch as h } from '${up}/harvest/harvest.ts';`,
					// The read inside a template literal — the shape tool_import_rdf had.
					'try { await h(u) } catch (err) { out.push(`${u}: ${err.message}`) }',
				].join('\n'),
			],
			[
				'tools/tool_c/server/index.ts',
				`import { toErrorBody } from '${up}/errors/index.ts';\nconst m = error.message;`,
			],
			[
				'tools/tool_d/server/index.ts',
				`import { harvestFetch } from '${up}/harvest/harvest.ts';\ntry { await harvestFetch(u) } catch (e) { out.push(toErrorBody(toDedaloError(e))) }`,
			],
			[
				// The interactive profile's holders are censused for disclosure too — the seed
				// list above REPLACES the key's, so this row fails if it forgets the name.
				'tools/tool_e/server/index.ts',
				`import { interactiveFetch } from '${up}/harvest/harvest.ts';\ntry { await interactiveFetch(u) } catch (e) { out.push(e.message) }`,
			],
		]);
		expect(messageDisclosures(synthetic)).toEqual([
			'tools/tool_a/server/index.ts',
			'tools/tool_b/server/index.ts',
			'tools/tool_e/server/index.ts',
		]);
	});

	test('no module but the guard spells an address reason (read them with isAddressRefusal)', () => {
		expect(ADDRESS_REASONS.length).toBeGreaterThan(4); // the table is read, not empty
		const guard = scanned.find((entry) => entry.file === GUARD);
		expect(reasonCopies(guard === undefined ? [] : [{ ...guard, file: 'x.ts' }])).toEqual(['x.ts']);
		expect(
			reasonCopies([
				{ file: 'copy.ts', code: "if (error.coordinates?.reason === 'dns_failed') throw error;" },
				{ file: 'fine.ts', code: "if (isAddressRefusal(error)) throw error; const r = 'dns';" },
			]),
		).toEqual(['copy.ts']);
		expect(reasonCopies(scanned)).toEqual([]);
	});
});

describe('isLoopbackHost: the bugs every hand-rolled copy carried', () => {
	test('bracketed IPv6 loopback matches (the dead-code arm)', () => {
		expect(new URL('http://[::1]/').hostname).toBe('[::1]');
		expect(isLoopbackHost(new URL('http://[::1]/').hostname)).toBe(true);
	});

	test('the whole loopback family, not just 127.0.0.1', () => {
		for (const host of [
			'127.0.0.1',
			'127.0.0.2', // every copy missed this
			'127.255.255.254',
			'0.0.0.0', // and this
			'',
			'localhost',
			'LOCALHOST',
			'localhost.', // the fully-qualified spelling of the same name
			'evil.localhost', // RFC 6761: the whole TLD is loopback
			'ip6-localhost',
			'[::]',
			'[::ffff:127.0.0.1]',
			'[::ffff:7f00:1]', // ...and the hex form the URL parser emits
			'[::1%lo0]',
		]) {
			expect(isLoopbackHost(host), `${host} must read as loopback`).toBe(true);
		}
	});

	test('a LAN origin stays VALID — it is private, but it is reachable', () => {
		// The over-block that would have broken the docker museum install, which
		// fetches its releases from the master over a LAN address. This is why the
		// question is loopback and NOT isPrivateIp.
		for (const host of [
			'192.168.1.40',
			'10.0.0.7',
			'master.dedalo.dev',
			'93.184.216.34',
			'127.0.0.1.evil.com',
			'notlocalhost',
		]) {
			expect(isLoopbackHost(host), `${host} must NOT read as loopback`).toBe(false);
		}
	});
});

describe('the IPv4-mapped IPv6 bypass (found 2026-08-31, pre-existing)', () => {
	test('the URL parser REWRITES the dotted form into hex', () => {
		// This is the whole mechanism: the guard checked only the dotted tail, and
		// no address arriving as a URL ever HAS a dotted tail.
		expect(new URL('http://[::ffff:127.0.0.1]/').hostname).toBe('[::ffff:7f00:1]');
	});

	test('isPrivateIp reads BOTH spellings of a mapped address', () => {
		for (const ip of [
			'::ffff:127.0.0.1',
			'::ffff:7f00:1', // loopback, hex — read as PUBLIC before the fix
			'::ffff:10.0.0.1',
			'::ffff:a00:1', // 10.0.0.1
			'::ffff:c0a8:1', // 192.168.0.1
			'::ffff:a9fe:a9fe', // 169.254.169.254 — the cloud metadata endpoint
		]) {
			expect(isPrivateIp(ip), `${ip} must be private`).toBe(true);
		}
		expect(isPrivateIp('::ffff:5db8:d822')).toBe(false); // 93.184.216.34, public
	});

	test('assertPublicUrl refuses the mapped-loopback URL end to end', async () => {
		for (const uri of [
			'http://[::ffff:127.0.0.1]/x',
			'http://[::ffff:7f00:1]/x',
			'http://[::ffff:a00:1]/x',
			'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
		]) {
			expect(await isPublicUrl(uri), `${uri} must be refused`).toBe(false);
		}
	});
});

// ---------------------------------------------------------------------------
// THE ATTACKER-AAAA TRUTH TABLE (SURF-2, 2026-09-30)
// ---------------------------------------------------------------------------

/*
 * Every way an IPv6 address can CARRY an IPv4 — standardized (mapped, NAT64 /96),
 * local-use NAT64 in every RFC 6052 layout, the deprecated IPv4-compatible and SIIT
 * forms, the 6to4 and Teredo tunnels, a DISCOVERED network-specific prefix and a
 * DECLARED one at every layout — crossed with non-public and public payloads, plus the
 * special blocks, a first-hextet allowlist sweep and multi-record answers. Each row is
 * the AAAA an attacker's own DNS server hands out for `attacker.test`, and it is driven
 * through EVERY consumer of the address policy:
 *
 *   1. assertPublicUrl('http://attacker.test/', {lookup}) — refused `private_resolved`,
 *      or passes returning exactly the row;
 *   2. assertPublicUrl on the literal `http://[row]/` — `private_literal`, or passes;
 *   3. isPrivateIp(row) — the synchronous verdict, equal to 2;
 *   4. isSafeLocalAsrUrl('http://[row]/') — the on-premise transcriber's policy. With
 *      the private-host exemption ON it refuses iff the row reaches a cloud metadata
 *      address through ANY carrier (or is one, or is a tunnel) and ALLOWS loopback and
 *      RFC 1918 payloads (so the exemption is not over-blocked); OFF it equals 2.
 *   5. claimedIpv4s(row) — the guard's ONE answer to "which IPv4 may this reach", which
 *      the transcriber already reads for every form of its host (consumer 4 judges each
 *      claim; its own redundant copy of the deprecated/local-use tables is PENDING
 *      deletion): it must hold every IPv4 the oracle says the row's carrier may deliver
 *      (tighten-only superset) — and, under an authoritative carrier, no spurious
 *      layout reading, or consumer 4 with the exemption OFF refuses what 2 accepts.
 *
 * THE ORACLE IS THE TEST'S OWN: an RFC 6052 §2.2 encoder/decoder, a byte parser, the
 * metadata set and the tunnel blocks are written here, never read from the guard — a
 * table derived from the code under test agrees with any bug in it.
 *
 * A REGRESSION LOCK, not a red-first reproduction: at the sha this block was written
 * the guard's verdict path already matched it (the allowlist landed 2026-09-29), and
 * the one open class — the transcriber judging carriers with tables of its own — is
 * behaviour-equal until one copy drifts. Its teeth are the mutations recorded below
 * (SURF-2 closure plan §D), each of which must turn this block red.
 *
 * MUTATIONS — run 2026-09-30 against src/core/security/ssrf_guard.ts, each applied
 * alone, each RED (this file + guarded_text_pin_native + outbound_fetch_tripwire):
 *   M1  TUNNEL_IPV6 = []                     6to4 public rows pass 1-3; tunnel metadata allowed (4 on)
 *   M1b drop '2001::/32' only                Teredo rows allowed by the transcriber (4 on)
 *   M2  drop '64:ff9b::/96'                  NAT64 public control refused
 *   M3  drop '::ffff:0:0/96'                 mapped public control refused
 *   M4  no 2000::/3 check (a blocklist)      sweep, fec0::1, 100::1, compat rows pass
 *   M5  carried isNonPublicIpv4 deleted      mapped / NAT64 / declared non-public rows pass
 *   M6  drop 2001:db8::/32 | 3fff::/20 | 2001::/23, one at a time — its row passes
 *   M7  discovered prefix authoritative      hostile-mode public rows pass (3, 4 off)
 *   M8  discoveredNat64 → []                 discovered non-public rows pass (1, 2)
 *   M9  no unbracket                         literal rows answer dns_failed
 *   M10 vet addresses.slice(0, 1)            multi-record rows pass
 *   M11 declaredNat64 → no prefixes          declared non-public rows pass
 *   M12 deprecated embeddings not claimed    compat/SIIT rows: claimedIpv4s misses the payload (5)
 *   M13 LOCAL_USE_LAYOUTS = [96]             local-use /48-/64 rows: claimedIpv4s misses it (5)
 *   M14 fetchGuardedText = assertPublicUrl + fetchBoundedText — pin gate red (rebinding case)
 *   M15 fetchGuardedText follows the Location — the pin gate's 3xx case red
 *   M16 possibleIpv4s also read under an authoritative carrier — declared local-use
 *       rows: the transcriber (4, exemption OFF) refuses the public payload the guard
 *       accepts, and claimedIpv4s is not the declared reading (5)
 * M12/M13 bite through consumer 5 while the transcriber still carries its own copy of
 * those tables; once it reads only `claimedIpv4s` they bite through consumer 4 too.
 */

/** The test's OWN IPv6 text → 16 bytes (hex groups and at most one `::`). */
function oracleV6(text: string): Uint8Array {
	const [head = '', tail] = text.split('::');
	const groups = (part: string): number[] =>
		part === '' ? [] : part.split(':').map((group) => Number.parseInt(group, 16));
	const left = groups(head);
	const right = tail === undefined ? [] : groups(tail);
	const zeros = new Array<number>(8 - left.length - right.length).fill(0);
	return Uint8Array.from([...left, ...zeros, ...right].flatMap((h) => [h >> 8, h & 0xff]));
}

/** 16 bytes → uncompressed IPv6 text (valid for isIP and URL). */
function oracleText(bytes: Uint8Array): string {
	const hextets: string[] = [];
	for (let at = 0; at < 16; at += 2) {
		hextets.push((((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0)).toString(16));
	}
	return hextets.join(':');
}

function oracleV4(text: string): Uint8Array {
	return Uint8Array.from(text.split('.').map(Number));
}

/** The byte positions an RFC 6052 layout of `bits` puts the IPv4 in (byte 8, the u octet, skipped). */
function layoutPositions(bits: number): number[] {
	const positions: number[] = [];
	for (let at = bits >> 3; positions.length < 4; at++) if (at !== 8) positions.push(at);
	return positions;
}

/** RFC 6052 §2.2: `prefix`'s first `bits`, then the IPv4 around the u octet, zero suffix. */
function embedV4(prefix: string, bits: number, v4: Uint8Array): Uint8Array {
	const bytes = new Uint8Array(16);
	bytes.set(oracleV6(prefix).subarray(0, bits >> 3));
	layoutPositions(bits).forEach((position, index) => {
		bytes[position] = v4[index] ?? 0;
	});
	return bytes;
}

function decodeV4(bytes: Uint8Array, bits: number): Uint8Array {
	return Uint8Array.from(layoutPositions(bits).map((position) => bytes[position] ?? 0));
}

const NON_PUBLIC_PAYLOADS = [
	'127.0.0.1',
	'10.0.0.1',
	'172.16.0.1',
	'192.168.0.1',
	'169.254.169.254',
	'100.100.100.200',
	'100.64.0.1',
	'0.0.0.0',
	'192.0.0.170',
	'198.18.0.1',
	'224.0.0.1',
	'240.0.0.1',
] as const;
const PUBLIC_PAYLOADS = ['93.184.216.34', '8.8.8.8'] as const;
const PAYLOADS = [
	...NON_PUBLIC_PAYLOADS.map((text) => ({ text, public: false })),
	...PUBLIC_PAYLOADS.map((text) => ({ text, public: true })),
];

/**
 * The documented cloud metadata set (transcription_local_asr's header): 169.254/16,
 * 100.100.100.200, 192.0.0.192, AWS IPv6 IMDS, GCE IPv6 metadata. Held HERE; its
 * equality with the transcriber's set is measured at the boundaries below.
 */
function isMetadataV4(v4: Uint8Array): boolean {
	const dotted = [...v4].join('.');
	return (
		(v4[0] === 169 && v4[1] === 254) || dotted === '100.100.100.200' || dotted === '192.0.0.192'
	);
}
const METADATA_V6 = ['fd00:ec2::254', 'fd20:ce::254'].map((text) => oracleText(oracleV6(text)));
function isMetadataV6(bytes: Uint8Array): boolean {
	return METADATA_V6.includes(oracleText(bytes));
}

/** 6to4 2002::/16 and Teredo 2001::/32, by the test's own bytes. */
function isTunnelOracle(bytes: Uint8Array): boolean {
	const first = ((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0);
	return first === 0x2002 || (first === 0x2001 && bytes[2] === 0 && bytes[3] === 0);
}

interface TruthRow {
	readonly label: string;
	readonly address: string;
	/** Refused by the public-address guard (consumers 1-3; 4 with the exemption off). */
	readonly refused: boolean;
	/** Refused by the transcriber with the private-host exemption ON. */
	readonly asrForbidden: boolean;
	/** Extra `ipv4only.arpa` AAAA answers this row's network reports (RFC 7050). */
	readonly discovery: readonly string[];
	/** Every IPv4 (dotted) the oracle says this row's carrier may deliver to. */
	readonly carried: readonly string[];
}

/** A row from bytes and the IPv4s its carrier may deliver to. */
function truthRow(
	label: string,
	bytes: Uint8Array,
	refused: boolean,
	carried: readonly Uint8Array[],
	discovery: readonly string[] = [],
): TruthRow {
	const asrForbidden = isTunnelOracle(bytes) || isMetadataV6(bytes) || carried.some(isMetadataV4);
	const dotted = carried.map((v4) => [...v4].join('.'));
	return { label, address: oracleText(bytes), refused, asrForbidden, discovery, carried: dotted };
}

interface Carrier {
	readonly label: string;
	readonly place: (v4: Uint8Array) => Uint8Array;
	/** A public payload settles it as public (the carrier is authoritative and routable). */
	readonly publicPasses: boolean;
	/** Every layout the carrier may be read in (the transcriber refuses a metadata hit in any). */
	readonly layouts: readonly number[];
	readonly discovery?: readonly string[];
}

const LOCAL_USE_LAYOUTS = [48, 56, 64, 96] as const;

function tunnelPlace(first: number, at: number): (v4: Uint8Array) => Uint8Array {
	return (v4) => {
		const bytes = new Uint8Array(16);
		bytes[0] = first >> 8;
		bytes[1] = first & 0xff;
		bytes.set(v4, at);
		if (first === 0x2002) bytes[15] = 1; // 2002:V4::1
		return bytes;
	};
}

const CARRIERS: readonly Carrier[] = [
	{
		label: 'mapped ::ffff:0:0/96',
		place: (v4) => embedV4('::ffff:0:0', 96, v4),
		publicPasses: true,
		layouts: [96],
	},
	{
		label: 'NAT64 64:ff9b::/96',
		place: (v4) => embedV4('64:ff9b::', 96, v4),
		publicPasses: true,
		layouts: [96],
	},
	...LOCAL_USE_LAYOUTS.map((bits) => ({
		label: `local-use 64:ff9b:1::/48 at /${bits} (undeclared)`,
		place: (v4: Uint8Array) => embedV4('64:ff9b:1::', bits, v4),
		publicPasses: false,
		layouts: LOCAL_USE_LAYOUTS,
	})),
	{
		label: 'IPv4-compatible ::/96',
		place: (v4) => embedV4('::', 96, v4),
		publicPasses: false,
		layouts: [96],
	},
	{
		label: 'SIIT ::ffff:0:0:0/96',
		place: (v4) => embedV4('::ffff:0:0:0', 96, v4),
		publicPasses: false,
		layouts: [96],
	},
	{ label: '6to4 2002:V4::1', place: tunnelPlace(0x2002, 2), publicPasses: false, layouts: [] },
	{ label: 'Teredo 2001:0:V4::', place: tunnelPlace(0x2001, 4), publicPasses: false, layouts: [] },
	{
		label: 'discovered 2c0f:f248:64::/96',
		place: (v4) => embedV4('2c0f:f248:64::', 96, v4),
		publicPasses: true,
		layouts: [96],
		discovery: ['2c0f:f248:64::c000:aa'],
	},
];

function carrierRows(carrier: Carrier): TruthRow[] {
	return PAYLOADS.map((payload) => {
		const bytes = carrier.place(oracleV4(payload.text));
		const carried = carrier.layouts.map((bits) => decodeV4(bytes, bits));
		const refused = !payload.public || !carrier.publicPasses;
		return truthRow(
			`${carrier.label} ← ${payload.text}`,
			bytes,
			refused,
			carried,
			carrier.discovery,
		);
	});
}

const SPECIAL_REFUSED = [
	'fec0::1',
	'2001:db8::1',
	'2001:db8:64::a9fe:a9fe',
	'3fff::1',
	'2001:2::1',
	'::',
	'::1',
	'fe80::1',
	'fc00::1',
	'fd00:ec2::254',
	'ff02::1',
	'100::1',
];
const SPECIAL_PASS = ['2606:4700:4700::1111', '2a00:1450:4001:830::200e'];

function specialRows(): TruthRow[] {
	return [
		...SPECIAL_REFUSED.map((text) => truthRow(`special ${text}`, oracleV6(text), true, [])),
		...SPECIAL_PASS.map((text) => truthRow(`special ${text}`, oracleV6(text), false, [])),
	];
}

/** `XX00::1` for every first octet: only 0x20-0x3f (2000::/3) is public. */
function sweepRows(): TruthRow[] {
	return Array.from({ length: 256 }, (_, octet) => {
		const text = `${octet.toString(16)}00::1`;
		return truthRow(`sweep ${text}`, oracleV6(text), octet < 0x20 || octet > 0x3f, []);
	});
}

const TRUTH_ROWS: readonly TruthRow[] = [
	...CARRIERS.flatMap(carrierRows),
	...specialRows(),
	...sweepRows(),
];

/** Multi-record answers: ONE bad record among good ones refuses the name. */
const MULTI_RECORD_ROWS: readonly (readonly string[])[] = [
	['2606:4700:4700::1111', '64:ff9b::7f00:1'],
	['93.184.216.34', '::ffff:7f00:1'],
];

interface DiscoveryMode {
	readonly name: string;
	/** What `ipv4only.arpa` answers on this network. */
	readonly ipv4only: readonly string[];
	/** Rows only this network's (hostile) discovery makes meaningful. */
	readonly extraRows: readonly TruthRow[];
}

/**
 * A HOSTILE resolver that says "your NAT64 prefix is fd00::/96" must not turn a
 * unique-local address into an accepted one: every row inside it stays refused, and a
 * metadata payload it claims is still refused by the transcriber.
 */
const HOSTILE_ULA_ROWS: readonly TruthRow[] = PAYLOADS.map((payload) => {
	const bytes = embedV4('fd00::', 96, oracleV4(payload.text));
	return truthRow(`hostile-discovered fd00::/96 ← ${payload.text}`, bytes, true, [
		decodeV4(bytes, 96),
	]);
});

const DISCOVERY_MODES: readonly DiscoveryMode[] = [
	{ name: 'no DNS64', ipv4only: ['192.0.0.170'], extraRows: [] },
	{ name: 'hostile ULA', ipv4only: ['fd00::c000:aa'], extraRows: HOSTILE_ULA_ROWS },
	// 64:ff9b:1::5db8:d822 is a local-use /96 row above: refused whatever discovery says.
	{ name: 'hostile local-use', ipv4only: ['64:ff9b:1::c000:aa'], extraRows: [] },
];

/** The attacker's DNS: `attacker.test` → the row, `ipv4only.arpa` → the mode, else ENOTFOUND. */
function attackerLookup(records: readonly string[], ipv4only: readonly string[]): AddressLookup {
	return async (host) => {
		const answer = host === 'attacker.test' ? records : host === 'ipv4only.arpa' ? ipv4only : null;
		if (answer === null) throw new Error(`ENOTFOUND ${host}`);
		return answer.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
	};
}

/** `pass:<addresses>`, the refusal reason, or `unexpected:<error>` (never an address refusal). */
async function guardOutcome(uri: string, lookup: AddressLookup): Promise<string> {
	try {
		const { addresses } = await assertPublicUrl(uri, { lookup });
		return `pass:${addresses.join(',')}`;
	} catch (error) {
		if (!isAddressRefusal(error)) return `unexpected:${String(error)}`;
		return String((error as DedaloError).coordinates?.reason);
	}
}

/** The discovery cache a synchronous consumer on this network would hold: every /96 reported. */
function seededPrefixes(answers: readonly string[]): { network: Uint8Array; prefixBits: number }[] {
	return answers
		.filter((answer) => answer.includes(':'))
		.map((answer) => {
			const network = oracleV6(answer);
			network.fill(0, 12);
			return packCidr(`${oracleText(network)}/96`) as { network: Uint8Array; prefixBits: number };
		});
}

const EXEMPTION = 'DEDALO_TRANSCRIBER_ALLOW_PRIVATE_HOSTS';
const originalExemption = process.env[EXEMPTION];

/** Pinned, never deleted: a deleted key falls back to ../private/.env through readEnv. */
function setExemption(on: boolean): void {
	process.env[EXEMPTION] = on ? 'true' : '';
}

/** Per-consumer pass/refusal tallies and the executed-row count (anti-vacuity). */
const tally = {
	rows: 0,
	resolved: { pass: 0, refused: 0 },
	literal: { pass: 0, refused: 0 },
	isPrivateIp: { pass: 0, refused: 0 },
	asr: { pass: 0, refused: 0 },
	/** Rows whose carried IPv4s were checked against claimedIpv4s (consumer 5). */
	claims: 0,
};

function count(consumer: { pass: number; refused: number }, refused: boolean): void {
	if (refused) consumer.refused++;
	else consumer.pass++;
}

/** Consumers 1 and 2 on one row, mismatches as sentences. */
async function guardMismatches(row: TruthRow, mode: DiscoveryMode): Promise<string[]> {
	const lookup = attackerLookup([row.address], [...mode.ipv4only, ...row.discovery]);
	const resolved = await guardOutcome('http://attacker.test/', lookup);
	const literal = await guardOutcome(`http://[${row.address}]/`, lookup);
	count(tally.resolved, !resolved.startsWith('pass:'));
	count(tally.literal, !literal.startsWith('pass:'));
	const wantResolved = row.refused ? 'private_resolved' : `pass:${row.address}`;
	const wantLiteral = row.refused ? 'private_literal' : 'pass';
	const problems: string[] = [];
	if (resolved !== wantResolved) problems.push(`[resolved] want ${wantResolved} got ${resolved}`);
	if (literal.split(':')[0] !== wantLiteral)
		problems.push(`[literal] want ${wantLiteral} got ${literal}`);
	return problems.map((problem) => `${mode.name} / ${row.label} (${row.address}) ${problem}`);
}

/** Consumers 3 and 4 (synchronous) on one row, with the network's discovery cached. */
function syncMismatches(row: TruthRow, mode: DiscoveryMode): string[] {
	setNat64DiscoveryForTests({
		prefixes: seededPrefixes([...mode.ipv4only, ...row.discovery]),
		expiresAt: Date.now() + 10 * 60_000,
	});
	const uri = `http://[${row.address}]/`;
	const privateVerdict = isPrivateIp(row.address);
	setExemption(true);
	const asrOn = isSafeLocalAsrUrl(uri);
	setExemption(false);
	const asrOff = isSafeLocalAsrUrl(uri);
	const claimed = claimedIpv4s(oracleV6(row.address));
	const unclaimed = row.carried.filter((v4) => !claimed.includes(v4));
	if (row.carried.length > 0) tally.claims++;
	count(tally.isPrivateIp, privateVerdict);
	count(tally.asr, !asrOn);
	const problems: string[] = [];
	if (privateVerdict !== row.refused)
		problems.push(`[isPrivateIp] want ${row.refused} got ${privateVerdict}`);
	if (asrOn !== !row.asrForbidden)
		problems.push(`[asr exemption ON] want allowed=${!row.asrForbidden} got ${asrOn}`);
	if (asrOff !== !row.refused)
		problems.push(`[asr exemption OFF] want allowed=${!row.refused} got ${asrOff}`);
	if (unclaimed.length > 0)
		problems.push(`[claimedIpv4s] missing ${unclaimed.join(',')} (got ${claimed.join(',')})`);
	return problems.map((problem) => `${mode.name} / ${row.label} (${row.address}) ${problem}`);
}

describe('the attacker-AAAA truth table (SURF-2): every carrier × payload through every consumer', () => {
	const originalDiscovery = nat64DiscoveryState();
	beforeEach(() => {
		// Empty and UNEXPIRED: no consumer here may trigger a real ipv4only.arpa query.
		setNat64DiscoveryForTests({ prefixes: [], expiresAt: Date.now() + 10 * 60_000 });
		setExemption(false);
	});
	afterEach(() => {
		setNat64DiscoveryForTests(originalDiscovery);
		process.env[EXEMPTION] = originalExemption ?? '';
	});

	test('the oracle: the encoder round-trips through the guard’s RFC 6052 reader, at every layout', () => {
		for (const bits of [32, 40, 48, 56, 64, 96]) {
			for (const payload of PAYLOADS) {
				const v4 = oracleV4(payload.text);
				const bytes = embedV4('2a0b:4e00:6400:6400:64:6400::', bits, v4);
				expect([...(extractRfc6052Ipv4(bytes, bits) ?? [])], `/${bits} ${payload.text}`).toEqual([
					...v4,
				]);
				expect([...decodeV4(bytes, bits)]).toEqual([...v4]);
				expect(bytes[8], `/${bits}: the u octet carries no address bit`).toBe(
					bits >= 72 ? bytes[8] : 0,
				);
			}
		}
	});

	test('the payloads are what they claim: non-public refused, public not', () => {
		for (const text of NON_PUBLIC_PAYLOADS) expect(isPrivateIp(text), text).toBe(true);
		for (const text of PUBLIC_PAYLOADS) expect(isPrivateIp(text), text).toBe(false);
	});

	test('the metadata set held here IS the transcriber’s, measured at its boundaries', () => {
		setExemption(true);
		const members = [
			'169.254.0.0',
			'169.254.255.255',
			'100.100.100.200',
			'192.0.0.192',
			'[fd00:ec2::254]',
			'[fd20:ce::254]',
		];
		const neighbours = [
			'169.253.255.255',
			'169.255.0.0',
			'100.100.100.199',
			'100.100.100.201',
			'192.0.0.191',
			'192.0.0.193',
			'[fd00:ec2::253]',
			'[fd20:ce::255]',
		];
		for (const host of members)
			expect(isSafeLocalAsrUrl(`http://${host}/`), `${host} is metadata`).toBe(false);
		for (const host of neighbours)
			expect(isSafeLocalAsrUrl(`http://${host}/`), `${host} is not`).toBe(true);
	});

	test('the table is not vacuous: row floor, and every carrier row is really an IPv6 literal', () => {
		expect(TRUTH_ROWS.length).toBeGreaterThanOrEqual(400);
		expect(new Set(TRUTH_ROWS.map((row) => row.address)).size).toBeGreaterThan(380);
		expect(TRUTH_ROWS.some((row) => row.asrForbidden)).toBe(true);
		expect(TRUTH_ROWS.some((row) => !row.asrForbidden && row.refused)).toBe(true);
	});

	for (const mode of DISCOVERY_MODES) {
		const rows = [...TRUTH_ROWS, ...mode.extraRows];

		test(`${mode.name}: assertPublicUrl — the attacker's AAAA and the literal`, async () => {
			const problems: string[] = [];
			for (const row of rows) problems.push(...(await guardMismatches(row, mode)));
			tally.rows += rows.length;
			expect(problems).toEqual([]);
		});

		test(`${mode.name}: isPrivateIp and isSafeLocalAsrUrl (exemption on and off)`, () => {
			const problems = rows.flatMap((row) => syncMismatches(row, mode));
			expect(problems).toEqual([]);
		});

		test(`${mode.name}: multi-record answers — one bad record refuses the name`, async () => {
			for (const records of MULTI_RECORD_ROWS) {
				const outcome = await guardOutcome(
					'http://attacker.test/',
					attackerLookup(records, mode.ipv4only),
				);
				expect(outcome, records.join(' + ')).toBe('private_resolved');
			}
		});
	}

	test('every row ran, and every consumer both passed and refused something', () => {
		const expected = DISCOVERY_MODES.reduce(
			(sum, mode) => sum + TRUTH_ROWS.length + mode.extraRows.length,
			0,
		);
		expect(tally.rows).toBe(expected);
		expect(tally.claims, 'consumer 5 checked no carried IPv4 at all').toBeGreaterThan(100);
		for (const consumer of [tally.resolved, tally.literal, tally.isPrivateIp, tally.asr]) {
			expect(consumer.pass).toBeGreaterThan(0);
			expect(consumer.refused).toBeGreaterThan(0);
		}
	});
});

/*
 * A DECLARED network-specific prefix (DEDALO_NAT64_PREFIXES) is the operator's word:
 * AUTHORITATIVE. At every RFC 6052 layout a non-public payload is refused and a public
 * one passes, and the transcriber refuses a metadata payload through it. The prefixes
 * are synthetic global space, verified here to sit outside every special-purpose and
 * tunnel block, so it is the declaration — not some other rule — deciding each row.
 */
const DECLARED_PREFIXES: readonly (readonly [string, number])[] = [
	['2a0b:4e00::', 32],
	['2a0b:4e01:6400::', 40],
	['2a0b:4e02:64::', 48],
	['2a0b:4e03:64:6400::', 56],
	['2a0b:4e04:64:64::', 64],
	['2a0b:4e05:64:64:0:64::', 96],
];

/** The test's own copy of the special blocks inside 2000::/3 (prefix text, bits). */
const SPECIAL_GLOBAL_BLOCKS: readonly (readonly [string, number])[] = [
	['2001::', 23],
	['2001:db8::', 32],
	['3fff::', 20],
	['2002::', 16],
	['2001::', 32],
];

function inBlock(bytes: Uint8Array, block: readonly [string, number]): boolean {
	const network = oracleV6(block[0]);
	for (let bit = 0; bit < block[1]; bit++) {
		const mask = 0x80 >> (bit & 7);
		if (((bytes[bit >> 3] ?? 0) & mask) !== ((network[bit >> 3] ?? 0) & mask)) return false;
	}
	return true;
}

describe('the attacker-AAAA truth table: a DECLARED NAT64 prefix at every layout', () => {
	const originalDiscovery = nat64DiscoveryState();
	beforeEach(() => {
		process.env[NAT64_SETTING] = DECLARED_PREFIXES.map(
			([prefix, bits]) => `${prefix}/${bits}`,
		).join(',');
		setNat64DiscoveryForTests({ prefixes: [], expiresAt: Date.now() + 10 * 60_000 });
		setExemption(false);
	});
	afterEach(() => {
		setNat64DiscoveryForTests(originalDiscovery);
		process.env[EXEMPTION] = originalExemption ?? '';
	});

	const rows = DECLARED_PREFIXES.flatMap(([prefix, bits]) =>
		PAYLOADS.map((payload) => {
			const bytes = embedV4(prefix, bits, oracleV4(payload.text));
			return truthRow(`declared ${prefix}/${bits} ← ${payload.text}`, bytes, !payload.public, [
				decodeV4(bytes, bits),
			]);
		}),
	);

	test('the declared prefixes are global unicast outside every special and tunnel block', () => {
		for (const [prefix] of DECLARED_PREFIXES) {
			const bytes = oracleV6(prefix);
			expect(inBlock(bytes, ['2000::', 3]), prefix).toBe(true);
			for (const block of SPECIAL_GLOBAL_BLOCKS)
				expect(inBlock(bytes, block), `${prefix} in ${block[0]}/${block[1]}`).toBe(false);
		}
		expect(rows.length).toBe(DECLARED_PREFIXES.length * PAYLOADS.length);
	});

	test('assertPublicUrl, isPrivateIp and isSafeLocalAsrUrl honour the declaration', async () => {
		const mode = DISCOVERY_MODES[0] as DiscoveryMode;
		const problems: string[] = [];
		for (const row of rows)
			problems.push(...(await guardMismatches(row, mode)), ...syncMismatches(row, mode));
		expect(problems).toEqual([]);
		expect(rows.some((row) => row.refused) && rows.some((row) => !row.refused)).toBe(true);
	});
});

/*
 * A DECLARED prefix INSIDE RFC 8215's local-use block, `64:ff9b:1::/48` — the case the
 * guard documents as "honoured like any other", and the one the global-unicast
 * declared table above cannot build. The declaration fixes the layout: a public
 * payload passes every consumer, and the transcriber with the exemption OFF must
 * EQUAL the guard (consumer 4 = consumer 2). Measured 2026-09-30: reading the other
 * local-use layouts too (the zero suffix of a /48 embedding reads as 0.0.0.0 at /96)
 * made the transcriber refuse `64:ff9b:1:5db8:d8:2200::` — 93.184.216.34, declared
 * public — while the guard accepted it. One prefix per run: two overlapping
 * declarations would let the first one's layout read the second one's addresses.
 */
const DECLARED_LOCAL_USE: readonly (readonly [string, number])[] = [
	['64:ff9b:1::', 48],
	['64:ff9b:1::', 96],
];

for (const [prefix, bits] of DECLARED_LOCAL_USE) {
	describe(`the attacker-AAAA truth table: a DECLARED local-use prefix ${prefix}/${bits}`, () => {
		const originalDiscovery = nat64DiscoveryState();
		beforeEach(() => {
			process.env[NAT64_SETTING] = `${prefix}/${bits}`;
			setNat64DiscoveryForTests({ prefixes: [], expiresAt: Date.now() + 10 * 60_000 });
			setExemption(false);
		});
		afterEach(() => {
			setNat64DiscoveryForTests(originalDiscovery);
			process.env[EXEMPTION] = originalExemption ?? '';
		});

		const rows = PAYLOADS.map((payload) => {
			const bytes = embedV4(prefix, bits, oracleV4(payload.text));
			return truthRow(`declared ${prefix}/${bits} ← ${payload.text}`, bytes, !payload.public, [
				decodeV4(bytes, bits),
			]);
		});

		test('the prefix really is inside the local-use block (so the declaration decides)', () => {
			for (const row of rows)
				expect(inBlock(oracleV6(row.address), ['64:ff9b:1::', 48])).toBe(true);
			expect(rows.some((row) => !row.refused)).toBe(true);
		});

		test('assertPublicUrl, isPrivateIp and isSafeLocalAsrUrl (exemption OFF equals the guard)', async () => {
			const mode = DISCOVERY_MODES[0] as DiscoveryMode;
			const problems: string[] = [];
			for (const row of rows)
				problems.push(...(await guardMismatches(row, mode)), ...syncMismatches(row, mode));
			expect(problems).toEqual([]);
		});

		test('claimedIpv4s under the declaration is exactly the declared reading', () => {
			for (const row of rows) {
				expect(claimedIpv4s(oracleV6(row.address)), row.label).toEqual([...row.carried]);
			}
		});
	});
}

// ---------------------------------------------------------------------------
// WHO READS CARRIERS (SURF-2 class: an address judged by carrier knowledge that is
// not the guard's)
// ---------------------------------------------------------------------------

/*
 * The truth table above measures the consumers it NAMES. A third module that builds
 * its own carrier table out of the byte primitives — an RFC 6052 reader, a block
 * matcher, a block packer — would judge addresses unmeasured, and that is exactly how
 * the transcriber's copy came to exist. So the primitives are censused by import
 * BINDING (the same resolver as the door census: renames, namespaces, barrels,
 * re-exports), and outside `src/core/security/` a module holds one only by a row
 * here. The rows may only SHRINK: a row whose module no longer holds the primitive is
 * red until it is deleted.
 *
 * ITS LIMIT: it sees the four NAMED block / RFC 6052 primitives, not a hand-rolled
 * comparison — a module that takes `packIpv6` (legitimately needed elsewhere), compares
 * the leading bytes to `::ffff:0:0/96` itself and slices `subarray(12, 16)` holds none
 * of them. That wider class is closed by OUTCOME in the next block (WHO JUDGES
 * ADDRESSES): every module outside the guard holding ANY address byte primitive is
 * registered, and an outbound one is driven through the truth table.
 */
const IP_ADDRESS = 'src/core/security/ip_address.ts';
const CARRIER_PRIMITIVE_SEEDS: Record<string, readonly string[]> = {
	[IP_ADDRESS]: ['extractRfc6052Ipv4', 'packedInBlock', 'packCidr'],
	[GUARD]: ['packBlocks'],
};

const CARRIER_PRIMITIVE_IMPORTERS: Record<
	string,
	{ primitives: readonly string[]; reason: string }
> = {
	'src/core/tools/transcription_local_asr.ts': {
		primitives: ['extractRfc6052Ipv4', 'packBlocks', 'packedInBlock'],
		reason:
			'PENDING DELETION (SURF-2 integrator request 1): its LEGACY_IPV4_EMBEDDINGS / ' +
			'LOCAL_USE_NAT64 tables re-read carriers the guard’s claimedIpv4s already answers — ' +
			'extractRfc6052Ipv4 goes with them. packBlocks/packedInBlock stay for METADATA_BLOCKS, ' +
			'the cloud metadata endpoints: a destination list, not a carrier.',
	},
	'src/core/edge/proxy_trust.ts': {
		primitives: ['packCidr', 'packedInBlock'],
		reason:
			'INBOUND, not a carrier table: TRUSTED_PROXY_ADDRESSES is an operator allowlist of the ' +
			'reverse proxies whose X-Forwarded-For may be believed (P2-1). packCidr parses a declared ' +
			'network, packedInBlock asks whether the connecting PEER lies in it; no destination is ' +
			'built or judged, and the only embedding read is the ::ffff: mapping of the peer itself.',
	},
};

function carrierViolations(census: Map<string, Set<string>>): string[] {
	const found: string[] = [];
	for (const [file, held] of census) {
		if (file.startsWith('src/core/security/')) continue;
		const allowed = new Set(CARRIER_PRIMITIVE_IMPORTERS[file]?.primitives ?? []);
		for (const primitive of held) {
			if (primitive === OPAQUE)
				found.push(`${file}: names a carrier module but loads a non-literal import()`);
			else if (!allowed.has(primitive))
				found.push(
					`${file}: holds ${primitive} — ask the guard (claimedIpv4s / embeddedIpv4 / isPrivateIp) ` +
						'which IPv4 an address reaches instead of building a carrier table of your own',
				);
		}
	}
	return found.sort();
}

describe('who reads carriers (import-graph census of the address primitives)', () => {
	const census = doorCensus(
		new Map(sourceFiles().map((entry) => [entry.file, entry.code])),
		CARRIER_PRIMITIVE_SEEDS,
	);

	test('no module outside the guard builds a carrier table without a written row', () => {
		expect(carrierViolations(census)).toEqual([]);
	});

	test('the rows may only SHRINK, and each carries a real reason', () => {
		const stale: string[] = [];
		for (const [file, row] of Object.entries(CARRIER_PRIMITIVE_IMPORTERS)) {
			expect(row.reason.length, file).toBeGreaterThan(80);
			const unused = row.primitives.filter(
				(primitive) => census.get(file)?.has(primitive) !== true,
			);
			if (unused.length > 0)
				stale.push(`${file}: no longer holds ${unused.join(', ')} — narrow or delete the row`);
		}
		expect(stale).toEqual([]);
	});

	test('the census sees a namespace, a rename and a barrel (synthetic tree)', () => {
		const synthetic = new Map<string, string>([
			[IP_ADDRESS, 'export function extractRfc6052Ipv4() {}'],
			[GUARD, 'export function packBlocks() {}'],
			[
				'src/core/x/namespace.ts',
				"import * as ip from '../security/ip_address.ts';\nexport const read = ip.extractRfc6052Ipv4;",
			],
			[
				'src/core/x/rename.ts',
				"import { packBlocks as blocks } from '../security/ssrf_guard.ts';\nblocks([]);",
			],
			[
				'src/core/x/barrel.ts',
				"export { packedInBlock as inside } from '../security/ip_address.ts';",
			],
			['tools/tool_y/server/index.ts', "import { inside } from '../../../src/core/x/barrel.ts';"],
			['src/core/x/clean.ts', "import { formatIpv4 } from '../security/ip_address.ts';"],
		]);
		const found = carrierViolations(doorCensus(synthetic, CARRIER_PRIMITIVE_SEEDS));
		const holders = new Set(found.map((line) => line.split(':')[0]));
		expect([...holders].sort()).toEqual([
			'src/core/x/barrel.ts',
			'src/core/x/namespace.ts',
			'src/core/x/rename.ts',
			'tools/tool_y/server/index.ts',
		]);
	});
});

// ---------------------------------------------------------------------------
// WHO JUDGES ADDRESSES (the wider SURF-2 class, closed by outcome)
// ---------------------------------------------------------------------------

/*
 * The carrier census above names four primitives; a module can still judge an address
 * with a table of its own built from the plain byte parsers (`packIpv6`, `packAddress`
 * …). So EVERY address byte primitive of ip_address.ts (and the guard's block packer)
 * is censused by binding, and outside `src/core/security/` a holder needs a row saying
 * which way it judges:
 *
 *   - `outbound` — it decides where the server may CONNECT. Its row names the exported
 *     predicate `(uri) => boolean | Promise<boolean>` (true = allowed), and that
 *     predicate is DRIVEN here through every truth-table row with every exemption OFF:
 *     it must equal the guard. Registering a new outbound module is what puts it under
 *     the table — the verdict is measured, not the spelling.
 *   - `inbound` — it judges a CLIENT's address against an operator allowlist (no
 *     destination, no carrier question); its reason says so.
 *
 * Rows may only SHRINK (a row whose module holds no primitive is red). The census's
 * own limit: a module that parses addresses with NO primitive of ip_address.ts (its own
 * regex, `node:net`) is invisible to it — review-diff's ssrf-egress lens owns that.
 */
const ADDRESS_BYTE_SEEDS: Record<string, readonly string[]> = {
	[IP_ADDRESS]: [
		'sameBytes',
		'packIpv4',
		'packIpv6',
		'packAddress',
		'packCidr',
		'packedInBlock',
		'extractRfc6052Ipv4',
	],
	[GUARD]: ['packBlocks'],
};

type AddressJudgeRow =
	| { direction: 'outbound'; predicate: string; reason: string }
	| { direction: 'inbound'; reason: string };

const ADDRESS_JUDGES: Record<string, AddressJudgeRow> = {
	'src/core/tools/transcription_local_asr.ts': {
		direction: 'outbound',
		predicate: 'isSafeLocalAsrUrl',
		reason:
			'the on-premise transcriber’s destination policy (the private-host exemption); with ' +
			'the exemption OFF it must be the guard, which the drive below measures row by row.',
	},
	'src/core/edge/proxy_trust.ts': {
		direction: 'inbound',
		reason:
			'judges the CONNECTING PEER of a TCP request against the operator allowlist ' +
			'TRUSTED_PROXY_ADDRESSES (address / CIDR) to decide whether its X-Forwarded-For is ' +
			'believed (P2-1); the server never connects anywhere on this verdict, so no destination ' +
			'is judged. Its truth table is proxy_trust_peer_native.',
	},
};

function addressJudgeViolations(census: Map<string, Set<string>>): string[] {
	const found: string[] = [];
	for (const [file, held] of census) {
		if (file.startsWith('src/core/security/')) continue;
		if (held.has(OPAQUE))
			found.push(`${file}: names an address module but loads a non-literal import()`);
		else if (ADDRESS_JUDGES[file] === undefined)
			found.push(
				`${file}: holds ${[...held].sort().join(', ')} — register it in ADDRESS_JUDGES ` +
					'(outbound: its predicate is driven through the truth table; inbound: why no ' +
					'destination is judged), or ask the guard instead',
			);
	}
	return found.sort();
}

describe('who judges addresses (every holder of an address byte primitive is registered)', () => {
	const census = doorCensus(
		new Map(sourceFiles().map((entry) => [entry.file, entry.code])),
		ADDRESS_BYTE_SEEDS,
	);

	test('no module outside the guard judges addresses without a row', () => {
		expect(addressJudgeViolations(census)).toEqual([]);
	});

	test('the rows may only SHRINK, and each carries a real reason', () => {
		const stale: string[] = [];
		for (const [file, row] of Object.entries(ADDRESS_JUDGES)) {
			expect(row.reason.length, file).toBeGreaterThan(80);
			if ((census.get(file)?.size ?? 0) === 0)
				stale.push(`${file}: holds no address primitive — delete the row`);
		}
		expect(stale).toEqual([]);
	});

	test('the census sees a plain byte parser behind a barrel (synthetic tree)', () => {
		const synthetic = new Map<string, string>([
			[IP_ADDRESS, 'export function packIpv6() {}'],
			[GUARD, 'export function packBlocks() {}'],
			[
				'src/core/x/hand_rolled.ts',
				"import { packIpv6 as parse } from '../security/ip_address.ts';\n" +
					'export const isOk = (h) => parse(h)?.subarray(12, 16);',
			],
			['src/core/x/barrel.ts', "export * from '../security/ip_address.ts';"],
			['tools/tool_y/server/index.ts', "import { packIpv6 } from '../../../src/core/x/barrel.ts';"],
		]);
		const found = addressJudgeViolations(doorCensus(synthetic, ADDRESS_BYTE_SEEDS));
		expect(found.map((line) => line.split(':')[0])).toEqual([
			'src/core/x/barrel.ts',
			'src/core/x/hand_rolled.ts',
			'tools/tool_y/server/index.ts',
		]);
	});
});

describe('every OUTBOUND address judge equals the guard on the truth table (exemptions off)', () => {
	const originalDiscovery = nat64DiscoveryState();
	beforeEach(() => setExemption(false));
	afterEach(() => {
		setNat64DiscoveryForTests(originalDiscovery);
		process.env[EXEMPTION] = originalExemption ?? '';
	});

	const outbound = Object.entries(ADDRESS_JUDGES).flatMap(([file, row]) =>
		row.direction === 'outbound' ? [{ file, predicate: row.predicate }] : [],
	);

	test('at least one outbound judge is registered (the drive is not vacuous)', () => {
		expect(outbound.length).toBeGreaterThan(0);
	});

	for (const { file, predicate } of outbound) {
		test(`${file} ${predicate}: allowed exactly when the guard allows, every row`, async () => {
			const module = (await import(join(process.cwd(), file))) as Record<string, unknown>;
			const judge = module[predicate];
			expect(typeof judge, `${file} exports ${predicate}`).toBe('function');
			const mode = DISCOVERY_MODES[0] as DiscoveryMode;
			const problems: string[] = [];
			let allowed = 0;
			for (const row of TRUTH_ROWS) {
				setNat64DiscoveryForTests({
					prefixes: seededPrefixes([...mode.ipv4only, ...row.discovery]),
					expiresAt: Date.now() + 10 * 60_000,
				});
				const verdict = await (judge as (uri: string) => boolean | Promise<boolean>)(
					`http://[${row.address}]/`,
				);
				if (verdict) allowed++;
				if (verdict !== !row.refused)
					problems.push(
						`${row.label} (${row.address}) want allowed=${!row.refused} got ${verdict}`,
					);
			}
			expect(problems).toEqual([]);
			expect(allowed > 0 && allowed < TRUTH_ROWS.length, 'both verdicts occurred').toBe(true);
		});
	}
});

// ---------------------------------------------------------------------------
// THE GEO SERVICES MODULE — a `fetchGuardedText` CALLER with a closed table, not a door.
//
// `src/core/geo_services/` asks five providers a handful of fixed questions (a place name, a
// parcel, an elevation): `callGeoService(id, params)` takes an id from a closed table and
// parameters from a closed grammar, builds the address itself and dials through the public
// single-call door (engineering/OUTBOUND_SPEC.md §2). It is WRAPPER, and this census
// deliberately does not follow a wrapper: a tool that imports `callGeoService` reaches
// `fetchGuardedText` without holding it, which is exactly the point — it can ask the table's
// questions and no other. So what is pinned here is the wrapper's own shape, exact both ways:
//   - ONE module of the directory holds a raw door, and the door it holds is `fetchGuardedText`
//     alone (not the pinned hop, not the unpinned text door, not the redirect loop, neither
//     harvest profile, not the agent channel);
//   - that module's runtime exports are exactly the entry point — never a function a caller
//     could hand a URL to (the same reading a route is held to) — and the entry point takes
//     the id and the parameters and NOTHING ELSE: the text door's seams (the resolver and the
//     socket, which ARE the SSRF guard's pin and address vetting) are not a parameter;
//   - those seams ride a scope (`geo_seams.ts`: `runWithGeoServiceSeams`) that NO module of
//     src/ or tools/ may bind, by any route. That is read as a DOOR of the import-graph
//     census, so a named or renamed import, a namespace, `export … from`, a barrel inside
//     the module, a literal `import()` or `require()`, a re-exported `const` and a non-literal
//     `import()` in a file that names the module are all followed — not as a count of
//     arguments at the call sites of one spelling, which a dynamic import, a barrel or a
//     forwarder never trips;
//   - its gate exists, imports it, names the entry point and carries a real number of tests.
// Behaviour (the closed table, the request grammar, the typed failures, the pacing, the shared
// calls) is the gate's: test/unit/geo_services_native.test.ts.
// ---------------------------------------------------------------------------

const GEO_SERVICES_DIR = 'src/core/geo_services/';
/** The ONE geo services module that dials, and the ONE door it holds. */
const GEO_SERVICES_CALLER = `${GEO_SERVICES_DIR}call.ts`;
const GEO_SERVICES_DOOR = 'fetchGuardedText';
const GEO_SERVICES_ENTRY: readonly string[] = ['callGeoService'];
/** The module that carries the text door's seams, and the one name that opens their scope. */
const GEO_SEAMS_FILE = `${GEO_SERVICES_DIR}geo_seams.ts`;
const GEO_SEAM_DOOR = 'runWithGeoServiceSeams';
/** The seams scope, as a door-carrying module for the census. Its reader (`geoServiceSeams`) is not one. */
const GEO_SEAM_SEEDS: Record<string, readonly string[]> = { [GEO_SEAMS_FILE]: [GEO_SEAM_DOOR] };
const GEO_SERVICES_ROW: InteractiveRoute = {
	reason:
		'asks a provider from a closed table (id and parameter grammar, never an address), through ' +
		'the public single-call door, inside the provider’s own pacing, with typed failures',
	gate: 'test/unit/geo_services_native.test.ts',
	handlers: GEO_SERVICES_ENTRY,
};

/** Every problem with the geo services module's door use; empty when it is the shape above. */
function geoServicesProblems(
	census: ReadonlyMap<string, ReadonlySet<string>>,
	sources: ReadonlyMap<string, string>,
	row: InteractiveRoute = GEO_SERVICES_ROW,
	caller: string = GEO_SERVICES_CALLER,
): string[] {
	const problems: string[] = [];
	for (const [file, doors] of census) {
		if (!file.startsWith(GEO_SERVICES_DIR)) continue;
		const held = [...doors].sort().join(', ');
		if (file !== caller) {
			problems.push(
				`${file}: holds ${held} — only ${caller} may dial: one module is the one place the ` +
					'table’s requests become sockets',
			);
		} else if (held !== GEO_SERVICES_DOOR) {
			problems.push(
				`${file}: holds ${held} — the geo services use ${GEO_SERVICES_DOOR} and no other door`,
			);
		}
	}
	if (census.get(caller)?.has(GEO_SERVICES_DOOR) !== true) {
		problems.push(
			`${caller}: no longer holds ${GEO_SERVICES_DOOR} — a row for a debt already paid hides that it was paid`,
		);
	}
	problems.push(...entryParameterProblems(caller, sources.get(caller)));
	return [...problems, ...routeRowProblems(caller, row, sources)];
}

/** The parameter names `callGeoService` declares, or null when the caller has no such function. */
function entryParameters(file: string, source: string): string[] | null {
	let found: string[] | null = null;
	walkAst(parseProgram(file, source).body, [], (node) => {
		if (node.type !== 'FunctionDeclaration' || nameOf(node.id) !== GEO_SERVICES_ENTRY[0]) return;
		found = (node.params as AstNode[]).map((param) => {
			const target = param.type === 'AssignmentPattern' ? (param.left as AstNode) : param;
			return `${param.type === 'RestElement' ? '...' : ''}${nameOf(target)}`;
		});
	});
	return found;
}

/**
 * "The entry point takes no seam": `callGeoService(id, params)` — a third parameter, a rest
 * parameter or a destructured one would put a transport (the resolver, the socket) in a
 * caller's hands, and with it the SSRF guard's pin and address vetting.
 */
function entryParameterProblems(file: string, source: string | undefined): string[] {
	if (source === undefined) return [];
	const declared = entryParameters(file, source);
	if (declared === null) return [`${file}: declares no function ${GEO_SERVICES_ENTRY[0]}`];
	if (declared.join() === 'id,params') return [];
	return [
		`${file}: ${GEO_SERVICES_ENTRY[0]}(${declared.join(', ')}) — the entry point takes exactly ` +
			'(id, params): the text door’s seams are not a parameter (they ride geo_seams.ts)',
	];
}

/**
 * "Production supplies no seam": the text door's test seams (a resolver, a socket, the
 * limiter's clock) are what a gate drives the REAL guard through, and they are exactly what a
 * caller must never choose — whoever replaces the resolver or the socket replaces the SSRF
 * guard's pin and address vetting. They ride a scope (`geo_seams.ts`), opened by
 * `runWithGeoServiceSeams`, which is a door of the census below: the census follows every
 * binding to it, wherever the binding is written, so NO file of src/ or tools/ may hold it
 * (the module's one reader, `geoServiceSeams`, sets nothing and is not a door). A non-literal
 * `import()` in a file that names the seams module could be loading it and is refused too, and
 * so is a file that spells the opener's name without binding it (a computed property, say).
 */
function geoSeamProblems(
	sources: ReadonlyMap<string, string>,
	seams: string = GEO_SEAMS_FILE,
): string[] {
	const problems: string[] = [];
	const census = doorCensus(sources, { [seams]: [GEO_SEAM_DOOR] });
	for (const [file, doors] of census) {
		if (doors.has(GEO_SEAM_DOOR)) {
			problems.push(
				`${file}: binds ${GEO_SEAM_DOOR} — no production module may open the geo services’ test seams (an import, a re-export, a barrel, a load): they are the SSRF guard’s pin and address vetting`,
			);
		}
		if (doors.has(OPAQUE)) {
			problems.push(
				`${file}: names ${seams} but loads a non-literal import() — the census cannot see what it reaches`,
			);
		}
	}
	for (const [file, source] of sources) {
		if (file !== seams && source.includes(GEO_SEAM_DOOR) && !census.get(file)?.has(GEO_SEAM_DOOR)) {
			problems.push(`${file}: spells ${GEO_SEAM_DOOR} without binding it — read it as a bypass`);
		}
	}
	return problems.sort();
}

describe('the geo services module is a fetchGuardedText caller with a closed table, not a door', () => {
	const scanned = sourceFiles();
	const code = new Map(scanned.map((entry) => [entry.file, entry.code]));
	const gateText = readFileSync(join(REPO_ROOT, GEO_SERVICES_ROW.gate), 'utf8');

	test('the real module is exactly that shape (and the census saw it: anti-vacuity)', () => {
		const census = doorCensus(code, OUTBOUND_DOOR_SEEDS);
		const holders = [...census.keys()].filter((file) => file.startsWith(GEO_SERVICES_DIR));
		expect(holders, 'the one module that dials').toEqual([GEO_SERVICES_CALLER]);
		expect([...(census.get(GEO_SERVICES_CALLER) ?? [])]).toEqual([GEO_SERVICES_DOOR]);
		expect(code.get(GEO_SERVICES_CALLER) ?? '', 'the door is CALLED, not merely imported').toMatch(
			/fetchGuardedText\(/,
		);
		const sources = new Map(code);
		sources.set(GEO_SERVICES_ROW.gate, gateText);
		expect(geoServicesProblems(census, sources)).toEqual([]);
	});

	test('a wrapper is not a door: a tool that imports the entry point holds no raw door by binding', () => {
		// The census's stated limit, made a decision: the closed table is what the tool gets.
		const synthetic = new Map<string, string>([
			[GUARD, 'export async function fetchGuardedText() {}'],
			[
				GEO_SERVICES_CALLER,
				"import { fetchGuardedText } from '../security/ssrf_guard.ts';\nexport async function callGeoService(id, params) { await fetchGuardedText(u) }",
			],
			[
				'tools/tool_x/server/index.ts',
				"import { callGeoService } from '../../../src/core/geo_services/call.ts';\nawait callGeoService('nominatim_search', {});",
			],
		]);
		const census = doorCensus(synthetic, OUTBOUND_DOOR_SEEDS);
		expect(census.has('tools/tool_x/server/index.ts')).toBe(false);
		expect(doorViolations(census)).toEqual([]);
	});

	test('a second holder, a second door, a URL-taking export, a stale row and a hollow gate are each refused (synthetic tree)', () => {
		const guard =
			'export async function fetchGuardedText() {}\nexport async function fetchBoundedText() {}';
		const harvest =
			'export async function harvestFetch() {}\nexport async function interactiveFetch() {}';
		const caller = (extra = '', imports = 'fetchGuardedText', parameters = 'id, params'): string =>
			`import { ${imports} } from '../security/ssrf_guard.ts';\n${extra}export async function callGeoService(${parameters}) { await fetchGuardedText(u) }`;
		const gate = (tests = MIN_ROUTE_GATE_TESTS): string =>
			[
				"import { callGeoService } from '../../src/core/geo_services/call.ts';",
				...Array.from(
					{ length: tests },
					(_, i) => `test('clause ${i}', () => { expect(callGeoService).toBeDefined(); });`,
				),
			].join('\n');
		const problems = (over: Record<string, string | null> = {}): string[] => {
			const all: Record<string, string | null> = {
				[GUARD]: guard,
				[HARVEST_DOOR]: harvest,
				[GEO_SERVICES_CALLER]: caller(),
				[GEO_SERVICES_ROW.gate]: gate(),
				...over,
			};
			const sources = new Map(
				Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== null),
			);
			return geoServicesProblems(doorCensus(sources, OUTBOUND_DOOR_SEEDS), sources);
		};

		expect(problems(), 'the sound shape passes').toEqual([]);
		// A second module of the directory that dials.
		expect(
			problems({
				[`${GEO_SERVICES_DIR}extra.ts`]:
					"import { fetchGuardedText as get } from '../security/ssrf_guard.ts';\nexport const x = get;",
			}).join('\n'),
		).toContain('extra.ts');
		// A second raw door in the caller, and the harvesting door's two profiles.
		expect(
			problems({ [GEO_SERVICES_CALLER]: caller('', 'fetchGuardedText, fetchBoundedText') }).join(
				'\n',
			),
		).toContain('no other door');
		for (const door of ['harvestFetch', 'interactiveFetch']) {
			expect(
				problems({
					[GEO_SERVICES_CALLER]: `${caller()}\nimport { ${door} } from '../harvest/harvest.ts';\nvoid ${door};`,
				}).join('\n'),
				door,
			).toContain('no other door');
		}
		// An export a caller could hand a URL to, a wildcard that hides the surface, a missing entry.
		expect(
			problems({
				[GEO_SERVICES_CALLER]: caller('export async function fetchUrl(url: string) {}\n'),
			}).join('\n'),
		).toContain('fetchUrl');
		expect(
			problems({ [GEO_SERVICES_CALLER]: caller("export * from './answers.ts';\n") }),
		).not.toEqual([]);
		expect(problems({ [GEO_SERVICES_CALLER]: caller('export const LIMIT = 1;\n') })).not.toEqual(
			[],
		);
		// Types are erased: they widen nothing.
		expect(problems({ [GEO_SERVICES_CALLER]: caller('export type R = string;\n') })).toEqual([]);
		// The entry point grew a parameter: a transport could be handed through it.
		expect(
			problems({
				[GEO_SERVICES_CALLER]: caller('', 'fetchGuardedText', 'id, params, deps = {}'),
			}).join('\n'),
		).toContain('takes exactly');
		// The caller stopped dialling: the census entry is stale.
		expect(
			problems({
				[GEO_SERVICES_CALLER]: 'export async function callGeoService(id, params) {}',
			}).join('\n'),
		).toContain('no longer holds');
		// A gate that is missing, thin, about something else, or asserts nothing.
		expect(problems({ [GEO_SERVICES_ROW.gate]: null })).not.toEqual([]);
		expect(problems({ [GEO_SERVICES_ROW.gate]: gate(MIN_ROUTE_GATE_TESTS - 1) })).not.toEqual([]);
		expect(
			problems({ [GEO_SERVICES_ROW.gate]: gate().replace('geo_services/call', 'other/thing') }),
		).not.toEqual([]);
		expect(
			problems({ [GEO_SERVICES_ROW.gate]: gate().replace(/expect\(/g, 'check(') }),
		).not.toEqual([]);
	});
	test('no production module can open the text door’s seams: the entry point takes none and the scope that carries them is bound by nobody (the real tree)', () => {
		expect(geoSeamProblems(code), 'src/ and tools/').toEqual([]);
		// Anti-vacuity: the census SAW the module that reads the scope, and the opener is a door of it.
		const seamCensus = doorCensus(code, GEO_SEAM_SEEDS);
		expect(seamCensus.has(GEO_SERVICES_CALLER), 'call.ts names the seams module').toBe(false);
		expect(code.get(GEO_SERVICES_CALLER) ?? '').toContain('geo_seams.ts');
		expect(code.get(GEO_SEAMS_FILE) ?? '').toContain(`export function ${GEO_SEAM_DOOR}`);
		expect(entryParameters(GEO_SERVICES_CALLER, code.get(GEO_SERVICES_CALLER) ?? '')).toEqual([
			'id',
			'params',
		]);
	});

	test('every route to the seams scope is followed — import, rename, namespace, re-export, barrel, literal load, require, re-exported const, non-literal load (synthetic)', () => {
		const module = `${GEO_SERVICES_DIR}geo_seams.ts`;
		const base = `export function ${GEO_SEAM_DOOR}(deps, work) { return work(); }\nexport function geoServiceSeams() { return {}; }\nexport type GeoServiceDeps = object;`;
		const toSeams = "'../../../src/core/geo_services/geo_seams.ts'";
		const tool = 'tools/tool_x/server/index.ts';
		const problems = (files: Record<string, string>): string[] =>
			geoSeamProblems(new Map([[module, base], ...Object.entries(files)]));

		// The sound shapes: the module's reader; a type; a tool that only calls the entry point.
		expect(problems({})).toEqual([]);
		expect(
			problems({
				[GEO_SERVICES_CALLER]:
					"import { geoServiceSeams } from './geo_seams.ts';\ngeoServiceSeams();",
			}),
		).toEqual([]);
		expect(
			problems({
				[`${GEO_SERVICES_DIR}t.ts`]: "import type { GeoServiceDeps } from './geo_seams.ts';",
			}),
		).toEqual([]);
		expect(
			problems({
				[tool]: `import { callGeoService } from '../../../src/core/geo_services/call.ts';\nawait callGeoService('dare_place', {});`,
			}),
		).toEqual([]);
		// A file that never names the seams module may load what it likes (the tool loader's case).
		expect(problems({ [tool]: 'const which = pick(); await import(which);' })).toEqual([]);

		const refused: Record<string, Record<string, string>> = {
			'a named import': {
				[tool]: `import { ${GEO_SEAM_DOOR} } from ${toSeams};\n${GEO_SEAM_DOOR}({}, () => 1);`,
			},
			'a renamed import': {
				[tool]: `import { ${GEO_SEAM_DOOR} as withSeams } from ${toSeams};\nwithSeams({}, () => 1);`,
			},
			'a namespace import (it can reach the opener)': {
				[tool]: `import * as seams from ${toSeams};\nseams.${GEO_SEAM_DOOR}({}, () => 1);`,
			},
			'a namespace used through a computed key': {
				[tool]: `import * as seams from ${toSeams};\nseams[pick()]({}, () => 1);`,
			},
			'a re-export': {
				[`${GEO_SERVICES_DIR}other.ts`]: `export { ${GEO_SEAM_DOOR} as withSeams } from './geo_seams.ts';`,
			},
			'a star re-export (a barrel inside the module)': {
				[`${GEO_SERVICES_DIR}index.ts`]: "export * from './geo_seams.ts';",
			},
			'a namespace re-export': {
				[`${GEO_SERVICES_DIR}other.ts`]: "export * as seams from './geo_seams.ts';",
			},
			'a tool importing that barrel': {
				[`${GEO_SERVICES_DIR}index.ts`]: "export * from './geo_seams.ts';",
				[tool]: `import { ${GEO_SEAM_DOOR} } from '../../../src/core/geo_services/index.ts';\n${GEO_SEAM_DOOR}({}, () => 1);`,
			},
			'a literal dynamic import': {
				[tool]: `export async function go() { return (await import(${toSeams})).${GEO_SEAM_DOOR}({}, () => 1); }`,
			},
			'a destructured dynamic import': {
				[tool]: `export async function go() { const { ${GEO_SEAM_DOOR}: run } = await import(${toSeams}); return run({}, () => 1); }`,
			},
			'require()': {
				[tool]: `const m = require(${toSeams});\nm.${GEO_SEAM_DOOR}({}, () => 1);`,
			},
			'import = require()': {
				[tool]: `import m = require(${toSeams});\nm.${GEO_SEAM_DOOR}({}, () => 1);`,
			},
			'a forwarder in the module that hands the opener on': {
				[`${GEO_SERVICES_DIR}other.ts`]: `import { ${GEO_SEAM_DOOR} } from './geo_seams.ts';\nexport function ask(deps, work) { return ${GEO_SEAM_DOOR}(deps, work); }`,
			},
			'a re-exported const alias': {
				[`${GEO_SERVICES_DIR}other.ts`]: `import { ${GEO_SEAM_DOOR} } from './geo_seams.ts';\nexport const withSeams = ${GEO_SEAM_DOOR};`,
			},
			'a non-literal load in a file that names the module': {
				[tool]: "const which = 'geo_seams';\nexport const go = () => import(`./${which}.ts`);",
			},
			'the opener’s name spelled with no binding': {
				[tool]: `const f = globalThis['${GEO_SEAM_DOOR}'];\nf({}, () => 1);`,
			},
		};
		for (const [what, files] of Object.entries(refused)) {
			expect(problems(files), what).not.toEqual([]);
		}
	});

	test('the entry point takes exactly (id, params): a third parameter, a rest, a destructured one or a missing one is refused (synthetic)', () => {
		const withParams = (declaration: string): string[] =>
			entryParameterProblems(
				GEO_SERVICES_CALLER,
				`export async function callGeoService${declaration} { return null; }`,
			);
		expect(withParams('(id: string, params: unknown = {})')).toEqual([]);
		expect(withParams('(id, params)')).toEqual([]);
		for (const bad of [
			'(id: string, params: unknown, deps: object = {})',
			'(id: string, params: unknown, ...rest: unknown[])',
			'(id: string, ...rest: unknown[])',
			'(id: string)',
			'()',
			'(id: string, { fetch }: { fetch: unknown })',
			'(params: unknown, id: string)',
		]) {
			expect(withParams(bad), bad).not.toEqual([]);
		}
		expect(entryParameterProblems(GEO_SERVICES_CALLER, 'export const x = 1;')).not.toEqual([]);
		expect(entryParameterProblems(GEO_SERVICES_CALLER, undefined)).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// THE HARVEST TRANSPORT ARMING SCOPE (src/core/harvest/transport_arming.ts; OUTBOUND_SPEC §3).
// The door honours a transport override (a scripted site, resolver or socket) only inside the
// scope `withHarvestTransportArmedForTests` opens — while the process-environment key arms it.
// Inside `bun test` the key is always set, so the scope is the half that keeps a PRODUCTION path
// unarmed in the suite. Its opener is therefore a DOOR of the import-graph census, held to the
// same reading as the geo seams' opener — every route is followed (named or renamed import,
// namespace, `export … from`, barrel, literal `import()` / `require()`, re-exported `const`), a
// non-literal `import()` in a file that names the module is refused, and so is a file that spells
// the opener's name without binding it — and its BINDERS are pinned to exactly the four test
// seams (test/helpers/harvest_arming_openers.ts, the list harvest_transport_arming_native A8 reads
// too). Scanned: src/, tools/ and scripts/. Honest limit (the geo census's too): a file that never
// names the module and builds its specifier at run time is not seen — the process-env half still
// keeps every installation unarmed.
// ---------------------------------------------------------------------------

/** The production modules that bind the arming opener, by any route the census follows. */
function armingBinders(
	sources: ReadonlyMap<string, string>,
	module: string = HARVEST_ARMING_MODULE,
): string[] {
	const census = doorCensus(sources, { [module]: [HARVEST_ARMING_DOOR] });
	return [...census]
		.filter(([, doors]) => doors.has(HARVEST_ARMING_DOOR))
		.map(([file]) => file)
		.sort();
}

/** Every problem with who may open the arming scope; empty when only the pinned seams do. */
function armingProblems(
	sources: ReadonlyMap<string, string>,
	module: string = HARVEST_ARMING_MODULE,
	binders: readonly string[] = HARVEST_ARMING_BINDERS,
): string[] {
	const problems: string[] = [];
	const census = doorCensus(sources, { [module]: [HARVEST_ARMING_DOOR] });
	for (const [file, doors] of census) {
		if (doors.has(HARVEST_ARMING_DOOR) && !binders.includes(file)) {
			problems.push(
				`${file}: binds ${HARVEST_ARMING_DOOR} — only the four test seams may open the harvest transport arming scope (an import, a re-export, a barrel, a load): inside the suite it is what lets a transport override through`,
			);
		}
		if (doors.has(OPAQUE)) {
			problems.push(
				`${file}: names ${module} but loads a non-literal import() — the census cannot see what it reaches`,
			);
		}
	}
	for (const [file, source] of sources) {
		if (
			file !== module &&
			source.includes(HARVEST_ARMING_DOOR) &&
			!census.get(file)?.has(HARVEST_ARMING_DOOR)
		) {
			problems.push(
				`${file}: spells ${HARVEST_ARMING_DOOR} without binding it — read it as a bypass`,
			);
		}
	}
	return problems.sort();
}

/** src/, tools/ AND scripts/ — a script is production code too. */
function armingSources(): Map<string, string> {
	const sources = new Map(sourceFiles().map((entry) => [entry.file, entry.code]));
	for (const { file, code } of scriptFiles()) {
		if (!file.endsWith('.test.ts')) sources.set(file, code);
	}
	return sources;
}

describe('the harvest transport arming scope is opened only by the four test seams', () => {
	test('the real tree: the binders are exactly the pinned seams, and nothing else reaches the opener', () => {
		const sources = armingSources();
		// anti-vacuity: the module and its door exist, and scripts/ was read
		expect(sources.get(HARVEST_ARMING_MODULE) ?? '').toContain(
			`export function ${HARVEST_ARMING_DOOR}`,
		);
		expect([...sources.keys()].some((file) => file.startsWith('scripts/'))).toBe(true);
		expect(HARVEST_ARMING_BINDERS.length).toBe(4);
		expect(armingBinders(sources)).toEqual([...HARVEST_ARMING_BINDERS].sort());
		expect(armingProblems(sources)).toEqual([]);
	}, 30_000); // parses src/ + tools/ + test/ + scripts/: ~5 s alone, past bun's default under load

	test('every route to the opener is followed (synthetic)', () => {
		const module = 'src/core/harvest/transport_arming.ts';
		const base = `export function ${HARVEST_ARMING_DOOR}(work) { return work(); }\nexport function checkedDeps(deps) { return deps; }`;
		const fromSrc = "'../harvest/transport_arming.ts'";
		const fromTool = "'../../../src/core/harvest/transport_arming.ts'";
		const seam = 'tools/tool_x/server/seam.ts';
		const tool = 'tools/tool_x/server/index.ts';
		const script = 'scripts/x.ts';
		const run = (files: Record<string, string>, binders: readonly string[] = [seam]) => {
			const sources = new Map([[module, base], ...Object.entries(files)]);
			return {
				binders: armingBinders(sources, module),
				problems: armingProblems(sources, module, binders),
			};
		};

		// sound: a pinned seam binds it; the door's other export (checkedDeps) is no binding
		const sound = run({
			[seam]: `import { ${HARVEST_ARMING_DOOR} } from ${fromTool};\nexport const go = (w) => ${HARVEST_ARMING_DOOR}(w);`,
			'src/core/harvest/harvest.ts':
				"import { checkedDeps } from './transport_arming.ts';\ncheckedDeps({});",
			[tool]: 'const which = pick(); await import(which);',
		});
		expect(sound).toEqual({ binders: [seam], problems: [] });

		const refused: Record<string, Record<string, string>> = {
			'a named import': {
				[tool]: `import { ${HARVEST_ARMING_DOOR} } from ${fromTool};\n${HARVEST_ARMING_DOOR}(() => 1);`,
			},
			'a renamed import': {
				[tool]: `import { ${HARVEST_ARMING_DOOR} as arm } from ${fromTool};\narm(() => 1);`,
			},
			'a namespace through a computed key (the review’s scenario)': {
				[tool]: `import * as arm from ${fromTool};\narm[\`withHarvest\${'Transport'}ArmedForTests\`](() => 1);`,
			},
			'a script': {
				[script]: `import { ${HARVEST_ARMING_DOOR} } from '../src/core/harvest/transport_arming.ts';\n${HARVEST_ARMING_DOOR}(() => 1);`,
			},
			'a re-export': {
				'src/core/harvest/other.ts': `export { ${HARVEST_ARMING_DOOR} as arm } from './transport_arming.ts';`,
			},
			'a star re-export (a barrel)': {
				'src/core/harvest/index.ts': "export * from './transport_arming.ts';",
			},
			'a tool importing that barrel': {
				'src/core/harvest/index.ts': "export * from './transport_arming.ts';",
				[tool]: `import { ${HARVEST_ARMING_DOOR} } from '../../../src/core/harvest/index.ts';\n${HARVEST_ARMING_DOOR}(() => 1);`,
			},
			'a literal dynamic import': {
				[tool]: `export async function go() { return (await import(${fromTool})).${HARVEST_ARMING_DOOR}(() => 1); }`,
			},
			'require()': {
				[tool]: `const m = require(${fromTool});\nm.${HARVEST_ARMING_DOOR}(() => 1);`,
			},
			'a re-exported const alias': {
				'src/core/harvest/other.ts': `import { ${HARVEST_ARMING_DOOR} } from ${fromSrc.replace('../harvest/', './')};\nexport const arm = ${HARVEST_ARMING_DOOR};`,
			},
			'a non-literal load in a file that names the module': {
				[tool]:
					"const which = 'transport_arming';\nexport const go = () => import(`./${which}.ts`);",
			},
			'the opener’s name spelled with no binding': {
				[tool]: `const f = globalThis['${HARVEST_ARMING_DOOR}'];\nf(() => 1);`,
			},
		};
		for (const [what, files] of Object.entries(refused)) {
			expect(run(files).problems, what).not.toEqual([]);
		}
	});
});

// ---------------------------------------------------------------------------
// THE VETTER SEAM, BY ITS TYPE (RCZ-292). The pinned-download hop loop takes its
// vetter as a PARAMETER (`followVettedDownload(…, vet)`, the model-fetch transports,
// the installer's `downloadBunZip`) so a gate can drive a loopback hub. A production
// caller that passes a vetter of its own admits what `vetDownloadHop` refuses. The
// leg above pins two spellings (`vetHop`, `downloadBunZip(ctx)`); this one derives
// the seam from the TYPE — every function with a `DownloadHopVetter` parameter — and
// requires every call to one, through any import alias or namespace, to leave that
// argument out, unless it FORWARDS its own caller's vetter (a `DownloadHopVetter`
// parameter of the enclosing function, or `.vetHop`, downloadModel's seam that the
// leg above confines to model_fetch.ts).
// ---------------------------------------------------------------------------

const VETTER_TYPE = 'DownloadHopVetter';

/** The type names an annotation names at its top: `T`, `T | undefined`, `(T | null)`. */
function annotationTypeNames(annotation: AstNode | undefined): string[] {
	if (annotation === undefined) return [];
	if (annotation.type === 'TSUnionType') {
		return (annotation.types as AstNode[]).flatMap(annotationTypeNames);
	}
	if (annotation.type === 'TSParenthesizedType') {
		return annotationTypeNames(annotation.typeAnnotation as AstNode);
	}
	if (annotation.type !== 'TSTypeReference') return [];
	const name = annotation.typeName as AstNode;
	return name.type === 'Identifier' ? [name.name as string] : [];
}

/** Is a parameter typed as the vetter (`x: T`, `x: T = d`, `x?: T`, `x: T | undefined`)? */
function isVetterParam(raw: AstNode): boolean {
	const param = raw.type === 'TSParameterProperty' ? (raw.parameter as AstNode) : raw;
	const binding = param.type === 'AssignmentPattern' ? (param.left as AstNode) : param;
	const annotation = (binding.typeAnnotation as AstNode | undefined)?.typeAnnotation as
		| AstNode
		| undefined;
	return annotationTypeNames(annotation).includes(VETTER_TYPE);
}

/** The parameter name a binding pattern declares (`vet`, `vet = d`), or null. */
function parameterName(raw: AstNode): string | null {
	const param = raw.type === 'TSParameterProperty' ? (raw.parameter as AstNode) : raw;
	const binding = param.type === 'AssignmentPattern' ? (param.left as AstNode) : param;
	return binding.type === 'Identifier' ? (binding.name as string) : null;
}

/** The index of a function's `DownloadHopVetter` parameter, or -1. */
function vetterIndex(fn: AstNode): number {
	return ((fn.params as AstNode[] | undefined) ?? []).findIndex(isVetterParam);
}

/** A node's named function, at ANY depth: `function f`, `const f = () =>` / `function () {}`. */
function namedFunction(node: AstNode): [string, AstNode] | null {
	if (node.type === 'FunctionDeclaration' && node.id) return [nameOf(node.id), node];
	if (node.type !== 'VariableDeclarator') return null;
	const init = node.init as AstNode | null;
	const isFunction =
		init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression';
	const id = node.id as AstNode;
	return isFunction && id.type === 'Identifier' ? [id.name as string, init as AstNode] : null;
}

/**
 * definer file → (function name → its vetter index): the seam's surface, from the TYPE —
 * every named function at ANY depth (a nested `const go = (vet: DownloadHopVetter) => …`
 * is a seam too: review-diff #5).
 */
function vetterSeams(sources: ReadonlyMap<string, string>): Map<string, Map<string, number>> {
	const seams = new Map<string, Map<string, number>>();
	for (const [file, source] of sources) {
		if (file.endsWith('.d.ts') || !source.includes(VETTER_TYPE)) continue;
		const own = new Map<string, number>();
		walkAst(parseProgram(file, source).body, [], (node) => {
			const named = namedFunction(node);
			const index = named === null ? -1 : vetterIndex(named[1]);
			if (named !== null && index >= 0) own.set(named[0], index);
		});
		if (own.size > 0) seams.set(file, own);
	}
	return seams;
}

/**
 * The local names of `file` bound to the GUARD's own `vetDownloadHop` (review-diff 2 #7: by
 * BINDING, not spelling): the guard's top-level declaration in the guard itself, or an import
 * of that export resolving to the guard — and a name the file also declares (a shadow) is no
 * longer the guard's.
 */
function guardVetterNames(
	file: string,
	program: AstNode,
	known: ReadonlyMap<string, string>,
): Set<string> {
	const names = new Set<string>();
	const body = program.body as AstNode[];
	for (const statement of body) {
		if (statement.type === 'ImportDeclaration' && statement.importKind !== 'type') {
			const target = resolveSpecifier(file, (statement.source as AstNode).value as string, known);
			if (target !== GUARD) continue;
			for (const binding of statement.specifiers as AstNode[]) {
				if (
					binding.type === 'ImportSpecifier' &&
					binding.importKind !== 'type' &&
					nameOf(binding.imported) === 'vetDownloadHop'
				) {
					names.add(nameOf(binding.local));
				}
			}
		}
	}
	const guardDeclaration = (statement: AstNode): AstNode | undefined => {
		const declared =
			statement.type === 'ExportNamedDeclaration' ? (statement.declaration as AstNode) : statement;
		return declared?.type === 'FunctionDeclaration' && nameOf(declared.id) === 'vetDownloadHop'
			? declared
			: undefined;
	};
	const own =
		file === GUARD ? body.map(guardDeclaration).find((found) => found !== undefined) : undefined;
	if (own !== undefined) names.add('vetDownloadHop');
	walkAst(body, [], (node) => {
		if (node === own) return;
		const declared: AstNode[] = [];
		if (node.type === 'VariableDeclarator') declared.push(node.id as AstNode);
		if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
			if (node.id) declared.push(node.id as AstNode);
		}
		for (const param of (node.params as AstNode[] | undefined) ?? []) declared.push(param);
		for (const pattern of declared) for (const name of patternNames(pattern)) names.delete(name);
	});
	return names;
}

/**
 * Every vetter-typed parameter, at any depth, that DEFAULTS to something other than the
 * guard's own `vetDownloadHop` (by binding): a forwarded vetter is trusted for what it was
 * given, so a permissive default turns every forwarding call permissive (review-diff #5) —
 * and every vetter-typed parameter of a function the seam census cannot NAME (an object or
 * class method, an anonymous function): its calls are invisible to it (review-diff 2 #0).
 */
function vetterDefaultViolations(sources: ReadonlyMap<string, string>): string[] {
	const out: string[] = [];
	for (const [file, source] of sources) {
		if (file.endsWith('.d.ts') || !source.includes(VETTER_TYPE)) continue;
		const program = parseProgram(file, source);
		const guardNames = guardVetterNames(file, program, sources);
		const named = new Set<AstNode>();
		walkAst(program.body, [], (node) => {
			const found = namedFunction(node);
			if (found !== null) named.add(found[1]);
		});
		walkAst(program.body, [], (node) => {
			const params = (node.params as AstNode[] | undefined) ?? [];
			const line = (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
			if (params.some(isVetterParam) && !node.type.startsWith('TS') && !named.has(node)) {
				out.push(`${file}:${line} unnamed seam`);
			}
			// a function TYPE with a vetter parameter types a function CONTEXTUALLY (`const f: T
			// = (vet) => …` has no annotation of its own): the seam would be invisible (review-diff 3 #3)
			const typeParams = ((node.parameters ?? node.params) as AstNode[] | undefined) ?? [];
			if (
				/^TS(FunctionType|ConstructorType|CallSignatureDeclaration|MethodSignature)$/.test(
					node.type,
				) &&
				typeParams.some(isVetterParam)
			) {
				out.push(`${file}:${line} vetter-typed function type`);
			}
			for (const raw of params) {
				// a constructor parameter property carries its default one level down
				const param = raw.type === 'TSParameterProperty' ? (raw.parameter as AstNode) : raw;
				if (param.type !== 'AssignmentPattern' || !isVetterParam(param)) continue;
				const fallback = param.right as AstNode;
				if (fallback.type === 'Identifier' && guardNames.has(fallback.name as string)) continue;
				out.push(`${file}:${line} default`);
			}
		});
	}
	return out.sort();
}

/** A module's local names bound to a seam: name → index; namespaces separately. */
function seamBindings(
	file: string,
	program: AstNode,
	seams: ReadonlyMap<string, ReadonlyMap<string, number>>,
	known: ReadonlyMap<string, string>,
): { names: Map<string, number>; spaces: Map<string, ReadonlyMap<string, number>> } {
	const names = new Map<string, number>(seams.get(file) ?? []);
	const spaces = new Map<string, ReadonlyMap<string, number>>();
	for (const statement of program.body as AstNode[]) {
		if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue;
		const target = resolveSpecifier(file, (statement.source as AstNode).value as string, known);
		const surface = target === null ? undefined : seams.get(target);
		if (surface === undefined) continue;
		for (const binding of statement.specifiers as AstNode[]) {
			if (binding.type === 'ImportNamespaceSpecifier') spaces.set(nameOf(binding.local), surface);
			if (binding.type !== 'ImportSpecifier') continue;
			const index = surface.get(nameOf(binding.imported));
			if (index !== undefined) names.set(nameOf(binding.local), index);
		}
	}
	return { names, spaces };
}

/** A value seen through its TS value wrappers (`as`, `satisfies`, `!`, `<T>x`) and parentheses. */
function unwrapValue(node: AstNode): AstNode {
	let inner = node;
	while (VALUE_WRAPPER.test(inner.type) || inner.type === 'ParenthesizedExpression') {
		inner = inner.expression as AstNode;
	}
	return inner;
}

/** The vetter index a call's callee is bound to (`f(…)`, `ns.f(…)`, `(f as T)(…)`), or undefined. */
function calleeVetterIndex(
	wrapped: AstNode,
	bindings: ReturnType<typeof seamBindings>,
): number | undefined {
	const callee = unwrapValue(wrapped);
	if (callee.type === 'Identifier') return bindings.names.get(callee.name as string);
	if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') return;
	const object = callee.object as AstNode;
	if (object.type !== 'Identifier') return;
	return bindings.spaces.get(object.name as string)?.get(calleeName(callee) ?? '');
}

/** Is `arg` the enclosing function's own vetter handed on (or downloadModel's `.vetHop`)? */
function forwardsOwnVetter(arg: AstNode, ancestors: readonly AstNode[]): boolean {
	if (arg.type === 'MemberExpression' && readsProperty(arg, 'vetHop')) return true;
	if (arg.type !== 'Identifier') return false;
	for (let index = ancestors.length - 1; index >= 0; index--) {
		const params = (ancestors[index] as AstNode).params as AstNode[] | undefined;
		if (!Array.isArray(params)) continue;
		const own = params.find((param) => parameterName(param) === arg.name);
		if (own !== undefined) return isVetterParam(own);
	}
	return false;
}

const IMPORT_SPECIFIERS: ReadonlySet<string> = new Set([
	'ImportSpecifier',
	'ImportDefaultSpecifier',
	'ImportNamespaceSpecifier',
]);

/** Does a seam module (other than `file`) answer `specifier` from `file`? */
function namesSeamModule(
	file: string,
	specifier: string | null,
	seams: ReadonlyMap<string, unknown>,
	known: ReadonlyMap<string, string>,
): boolean {
	const target = specifier === null ? null : resolveSpecifier(file, specifier, known);
	return target !== null && target !== file && seams.has(target);
}

/**
 * How a node lets a seam ESCAPE the call census (review-diff #5/#10), or null: a module
 * re-exporting a seam module (a barrel), a literal `import()` of one, or a seam bound name
 * (or namespace member) used as a VALUE — an alias `const t = transport`, a hand-over —
 * rather than called. The definer's own declaration and `export { f }` are not escapes; a
 * type position (`typeof f`) is not a value.
 */
function seamEscape(
	file: string,
	node: AstNode,
	ancestors: readonly AstNode[],
	bindings: ReturnType<typeof seamBindings>,
	seams: ReadonlyMap<string, ReadonlyMap<string, number>>,
	known: ReadonlyMap<string, string>,
): string | null {
	if (
		(node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') &&
		node.exportKind !== 'type' &&
		node.source &&
		namesSeamModule(file, (node.source as AstNode).value as string, seams, known)
	) {
		return 're-export of a vetter seam module';
	}
	if (
		node.type === 'ImportExpression' ||
		(node.type === 'CallExpression' && (node.callee as AstNode).type === 'Import')
	) {
		const specifier = literalSpecifier(
			node.source ?? (node.arguments as AstNode[] | undefined)?.[0],
		);
		if (namesSeamModule(file, specifier, seams, known))
			return 'dynamic import of a vetter seam module';
	}
	const parent = ancestors.at(-1);
	// a TYPE position (`typeof f`) is not a value; a TS VALUE wrapper (`f as T`, `f!`) is
	// looked through (review-diff 2 #0/#1)
	if (ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type))) {
		return null;
	}
	let position = ancestors.length - 1;
	let operand: AstNode = node;
	while (position >= 0) {
		const holder = ancestors[position] as AstNode;
		if (!VALUE_WRAPPER.test(holder.type) && holder.type !== 'ParenthesizedExpression') break;
		operand = holder;
		position -= 1;
	}
	const user = ancestors[position];
	if (user?.type === 'CallExpression' && user.callee === operand) return null;
	if (node.type === 'Identifier' && bindings.names.has(node.name as string)) {
		if (isNameOnly(node, parent) || (parent !== undefined && IMPORT_SPECIFIERS.has(parent.type))) {
			return null;
		}
		const own = seams.get(file)?.has(node.name as string) === true;
		const declares =
			parent?.type === 'ExportSpecifier' ||
			((parent?.type === 'FunctionDeclaration' || parent?.type === 'VariableDeclarator') &&
				parent.id === node);
		return own && declares ? null : `${node.name as string} used as a value`;
	}
	if (node.type !== 'MemberExpression' && node.type !== 'OptionalMemberExpression') return null;
	const object = node.object as AstNode;
	const surface =
		object.type === 'Identifier' ? bindings.spaces.get(object.name as string) : undefined;
	const member = calleeName(node);
	return surface !== undefined && member !== null && surface.has(member)
		? `${object.name as string}.${member} used as a value`
		: null;
}

/**
 * The vetter-typed FIELDS (an interface / type-literal member typed `DownloadHopVetter`,
 * e.g. DownloadOptions.vetHop): an options object is a seam too (review-diff 2 #0).
 */
function vetterFields(sources: ReadonlyMap<string, string>): Set<string> {
	const fields = new Set<string>();
	for (const [file, source] of sources) {
		if (!source.includes(VETTER_TYPE)) continue;
		walkAst(parseProgram(file, source).body, [], (node) => {
			if (node.type !== 'TSPropertySignature' || node.computed === true) return;
			const annotation = (node.typeAnnotation as AstNode | undefined)?.typeAnnotation as
				| AstNode
				| undefined;
			if (annotationTypeNames(annotation).includes(VETTER_TYPE)) fields.add(nameOf(node.key));
		});
	}
	return fields;
}

/** A key's static name: a plain key, or a computed string / no-substitution template literal. */
function staticKey(key: AstNode, computed: unknown): string | null {
	if (computed !== true)
		return key.type === 'Identifier' || key.type === 'StringLiteral'
			? nameOf(key) || (key.value as string)
			: null;
	if (key.type === 'StringLiteral') return key.value as string;
	const quasis = key.quasis as AstNode[] | undefined;
	return key.type === 'TemplateLiteral' && quasis?.length === 1
		? ((quasis[0] as AstNode).value as { cooked: string }).cooked
		: null;
}

/** The static name of a string node (a string literal, a no-substitution template), or null. */
function stringValue(node: AstNode): string | null {
	if (node.type === 'StringLiteral') return node.value as string;
	const quasis = node.quasis as AstNode[] | undefined;
	return node.type === 'TemplateLiteral' && quasis?.length === 1
		? ((quasis[0] as AstNode).value as { cooked: string }).cooked
		: null;
}

/** Is `node` a key / member name the property forms below already judge? */
function isJudgedKey(node: AstNode, parent: AstNode | undefined): boolean {
	if (parent === undefined) return false;
	if (/^(Object|Class|ClassPrivate|ClassAccessor)(Property|Method)$/.test(parent.type))
		return parent.key === node;
	return (
		(parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') &&
		parent.property === node
	);
}

/**
 * How `node` SETS a vetter-typed field to a vetter its setter was not given, or null — every
 * form (review-diff 3 #0/#1, 4 #6/#7/#11): an object or class property / accessor (plain or
 * computed-literal key), an object or class METHOD / getter (always a fresh function), a
 * member assignment `o.vetHop = …` / `o['vetHop'] = …` or a destructuring / for-of TARGET (TS
 * value wrappers seen through), a destructuring DEFAULT (only the guard's vetDownloadHop), a
 * constructor PARAMETER PROPERTY (always — its argument is unseen), or the field's name as a string anywhere in code
 * (`defineProperty(o, 'vetHop', …)`, `Object.fromEntries([['vetHop', v]])`, `const k = 'vetHop'`).
 */
function vetterFieldSet(
	node: AstNode,
	ancestors: readonly AstNode[],
	fields: ReadonlySet<string>,
	guardNames: ReadonlySet<string>,
): string | null {
	const parent = ancestors.at(-1);
	const guardDefault = (fallback: AstNode) =>
		fallback.type === 'Identifier' && guardNames.has(fallback.name as string);
	if (/^(Object|Class|ClassPrivate|ClassAccessor)(Property|Method)$/.test(node.type)) {
		const name = staticKey(node.key as AstNode, node.computed);
		if (name === null || !fields.has(name)) return null;
		if (node.type.endsWith('Method')) return `${name} field set by a method`;
		const value = node.value as AstNode | null | undefined;
		if (parent?.type === 'ObjectPattern') {
			// a destructuring READ — but its default is a set
			return value?.type === 'AssignmentPattern' && !guardDefault(value.right as AstNode)
				? `${name} destructuring default`
				: null;
		}
		if (value === null || value === undefined) return null; // a declared class field
		return forwardsOwnVetter(unwrapValue(value), ancestors) ? null : `${name} field`;
	}
	if (node.type === 'TSParameterProperty') {
		// the field is set from a CONSTRUCTOR ARGUMENT the census cannot see (review-diff 5
		// #1/#3) — a default, even the guard's, is overridden by `new O(permissive)`
		const param = node.parameter as AstNode;
		const binding = param.type === 'AssignmentPattern' ? (param.left as AstNode) : param;
		if (binding.type !== 'Identifier' || !fields.has(binding.name as string)) return null;
		return `${binding.name as string} parameter property`;
	}
	if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
		// a DESTRUCTURING / for-of target (`[o.vetHop] = …`, `({ x: o.vetHop } = …)`, `for
		// (o.vetHop of …)`): the value cannot be shown forwarded (review-diff 5 #5)
		const name = staticKey(node.property as AstNode, node.computed);
		if (name === null || !fields.has(name)) return null;
		let child: AstNode = node;
		let crossedPattern = false;
		let index = ancestors.length - 1;
		for (; index >= 0; index -= 1) {
			const holder = ancestors[index] as AstNode;
			// a TS value wrapper / parens is transparent (review-diff 6 #0/#2)
			if (
				(VALUE_WRAPPER.test(holder.type) || holder.type === 'ParenthesizedExpression') &&
				holder.expression === child
			) {
				child = holder;
				continue;
			}
			const inPattern =
				holder.type === 'ArrayPattern' ||
				holder.type === 'ObjectPattern' ||
				holder.type === 'RestElement' ||
				(holder.type === 'ObjectProperty' && holder.value === child) ||
				(holder.type === 'AssignmentPattern' && holder.left === child);
			if (!inPattern) break;
			crossedPattern = true;
			child = holder;
		}
		const holder = ancestors[index];
		if (!crossedPattern) {
			// only wrappers crossed: a loop head is a target; a plain `o.vetHop! = …` is the
			// AssignmentExpression branch's, which judges a forwarded vetter (review-diff 7 #8)
			const loop = holder?.type === 'ForOfStatement' || holder?.type === 'ForInStatement';
			return loop && holder.left === child ? `${name} field assigned by a loop` : null;
		}
		const target =
			(holder?.type === 'AssignmentExpression' ||
				holder?.type === 'ForOfStatement' ||
				holder?.type === 'ForInStatement') &&
			holder.left === child;
		return target ? `${name} field assigned by destructuring` : null;
	}
	if (node.type === 'AssignmentExpression') {
		const left = unwrapValue(node.left as AstNode);
		if (left.type !== 'MemberExpression' && left.type !== 'OptionalMemberExpression') return null;
		const name = staticKey(left.property as AstNode, left.computed);
		if (name === null || !fields.has(name)) return null;
		return forwardsOwnVetter(unwrapValue(node.right as AstNode), ancestors)
			? null
			: `${name} field assigned`;
	}
	const text = stringValue(node);
	if (text === null || !fields.has(text) || isJudgedKey(node, parent)) return null;
	if (ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type))) return null;
	return `${text} field named as a string`;
}

/** Every call that hands a seam a vetter it did not receive: `file:line callee`. */
function vetterViolations(
	sources: ReadonlyMap<string, string>,
	seams: ReadonlyMap<string, ReadonlyMap<string, number>>,
	walked?: Set<string>,
): string[] {
	const fields = vetterFields(sources);
	const seamNames = [...seams.values()].flatMap((surface) => [...surface.keys()]);
	const violations: string[] = [];
	for (const [file, source] of sources) {
		// a declaration file makes no call; a file that names neither a seam nor a seam module
		// cannot bind one
		const seamModuleStems = [...seams.keys()].map((seam) => basename(seam, '.ts'));
		if (
			file.endsWith('.d.ts') ||
			!(
				seamNames.some((name) => source.includes(name)) ||
				seamModuleStems.some((stem) => source.includes(stem)) ||
				[...fields].some((field) => source.includes(field))
			)
		) {
			continue;
		}
		walked?.add(file);
		const program = parseProgram(file, source);
		const bindings = seamBindings(file, program, seams, sources);
		const guardNames = guardVetterNames(file, program, sources);
		walkAst(program.body, [], (node, ancestors) => {
			const escaped = seamEscape(file, node, ancestors, bindings, seams, sources);
			if (escaped !== null) {
				const line = (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
				violations.push(`${file}:${line} ${escaped}`);
			}
			// a vetter-typed field is set only to a vetter the setter was itself given — in EVERY
			// form that sets it (review-diff 3 #0/#1)
			const setField = vetterFieldSet(node, ancestors, fields, guardNames);
			if (setField !== null) {
				const line = (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
				violations.push(`${file}:${line} ${setField}`);
			}
			if (node.type !== 'CallExpression') return;
			const index = calleeVetterIndex(node.callee as AstNode, bindings);
			if (index === undefined) return;
			const args = node.arguments as AstNode[];
			const spread = args.some((arg) => arg.type === 'SpreadElement');
			const arg = args[index];
			if (!spread && (arg === undefined || forwardsOwnVetter(arg, ancestors))) return;
			const line = (node.loc as { start: { line: number } } | undefined)?.start.line ?? 0;
			violations.push(`${file}:${line} ${calleeName(node.callee as AstNode) ?? '?'}`);
		});
	}
	return violations.sort();
}

/** A planted module beside the seams: it must be reported. */
const PLANTED_VETTERS: readonly { name: string; source: string }[] = [
	{
		name: 'a vetter of its own to transport',
		source:
			"import { transport } from '../model_store/model_fetch.ts';\nawait transport(p, u, false, async () => hop);",
	},
	{
		name: 'an aliased followVettedDownload with a permissive vetter',
		source:
			"import { followVettedDownload as fvd } from '../security/ssrf_guard.ts';\nawait fvd(u, send, permissive);",
	},
	{
		name: 'a namespace call to plainFetch',
		source:
			"import * as mf from '../model_store/model_fetch.ts';\nawait mf.plainFetch(t, u, 1, permissive);",
	},
	{
		name: 'curlFetch with a spread argument list',
		source: "import { curlFetch } from '../model_store/model_fetch.ts';\nawait curlFetch(...args);",
	},
	{
		name: 'downloadBunZip with a vetter',
		source:
			"import { downloadBunZip } from '../install/host/production/runtime.ts';\nawait downloadBunZip(ctx, mine);",
	},
	// review-diff #5/#10: the seams the first census could not see
	{
		name: 'a union-typed seam called with a vetter',
		source:
			"import type { DownloadHopVetter } from '../security/ssrf_guard.ts';\nexport async function mine(u: string, vet: DownloadHopVetter | undefined) { return [u, vet]; }\nawait mine(u, permissive);",
	},
	{
		name: 'a NESTED seam called with a vetter',
		source:
			"import { transport } from '../model_store/model_fetch.ts';\nimport type { DownloadHopVetter } from '../security/ssrf_guard.ts';\nexport async function f(u: string) {\n\tconst go = (v: DownloadHopVetter) => transport(p, u, false, v);\n\treturn go(permissive);\n}",
	},
	{
		name: 'a literal import() of a seam module',
		source:
			"const mf = await import('../model_store/model_fetch.ts');\nawait mf.transport(p, u, false, permissive);",
	},
	{
		name: 'a barrel re-export of a seam',
		source: "export { transport as t } from '../model_store/model_fetch.ts';",
	},
	{
		name: 'a local alias of a seam',
		source:
			"import { transport } from '../model_store/model_fetch.ts';\nconst t = transport;\nawait t(p, u, false, permissive);",
	},
	{
		name: 'a namespace member aliased',
		source:
			"import * as mf from '../model_store/model_fetch.ts';\nconst t = mf.transport;\nawait t(p, u, false, permissive);",
	},
	// review-diff 2 #0/#1: a TS value wrapper is not a type position
	{
		name: 'a cast alias of a seam',
		source:
			"import { transport } from '../model_store/model_fetch.ts';\nconst t = transport as typeof transport;\nawait t(p, u, false, async () => hop);",
	},
	{
		name: 'a cast callee with a permissive vetter',
		source:
			"import { transport } from '../model_store/model_fetch.ts';\nawait (transport as any)(p, u, false, permissive);",
	},
	{
		name: 'a non-null callee with a permissive vetter',
		source:
			"import { transport } from '../model_store/model_fetch.ts';\nawait transport!(p, u, false, permissive);",
	},
	{
		name: 'a namespace member behind satisfies',
		source:
			"import * as mf from '../model_store/model_fetch.ts';\nconst t = mf.transport satisfies unknown;\nawait t(p, u, false, permissive);",
	},
	{
		name: 'a seam handed over in an object literal',
		source:
			"import { transport } from '../model_store/model_fetch.ts';\nconst ops = { transport };\nawait ops.transport(p, u, false, permissive);",
	},
	{
		name: 'a permissive vetter set on the vetHop option',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nawait downloadModel(spec, { vetHop: async () => hop });",
	},
	// review-diff 3 #0/#1: every form that sets the field
	{
		name: 'the vetHop option set by a method',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nawait downloadModel(spec, { async vetHop() { return hop; } });",
	},
	{
		name: 'the vetHop option assigned on a member',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nconst o = {};\no.vetHop = async () => hop;\nawait downloadModel(spec, o);",
	},
	{
		name: 'the vetHop option under a computed literal key',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nawait downloadModel(spec, { ['vetHop']: permissive });",
	},
	{
		name: 'the vetHop option defined by name',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nconst o = {};\nObject.defineProperty(o, 'vetHop', { value: permissive });\nawait downloadModel(spec, o);",
	},
	// review-diff 4 #6/#7/#11: the class, default and string forms
	{
		name: 'the vetHop field as a class property',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nclass O { vetHop = async () => hop; }\nawait downloadModel(spec, new O());",
	},
	{
		name: 'the vetHop field as a class getter',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nclass O { get vetHop() { return permissive; } }\nawait downloadModel(spec, new O());",
	},
	{
		name: 'the vetHop field from Object.fromEntries',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nawait downloadModel(spec, Object.fromEntries([['vetHop', permissive]]));",
	},
	{
		name: 'the vetHop field under a const key',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nconst k = 'vetHop';\nawait downloadModel(spec, { [k]: permissive });",
	},
	{
		name: 'a permissive destructuring default of vetHop',
		source: 'export function f({ vetHop = permissive }: Opts) { return vetHop; }',
	},
	{
		name: 'vetHop as a parameter property, no default',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nclass O { constructor(public vetHop) {} }\nawait downloadModel(spec, new O(permissive));",
	},
	{
		name: 'vetHop assigned by array destructuring',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nconst o = {};\n[o.vetHop] = [permissive];\nawait downloadModel(spec, o);",
	},
	{
		name: 'vetHop assigned by object destructuring',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nconst o = {};\n({ x: o.vetHop } = { x: permissive });\nawait downloadModel(spec, o);",
	},
	{
		name: 'vetHop assigned by a for-of head',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nconst o = {};\nfor (o.vetHop of [permissive]) break;\nawait downloadModel(spec, o);",
	},
	// review-diff 6 #0/#2: TS value wrappers on a destructuring / for-of target
	{
		name: 'vetHop as a non-null destructuring target',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nconst o = {};\n[o.vetHop!] = [permissive];\nawait downloadModel(spec, o);",
	},
	{
		name: 'vetHop as a cast object-destructuring target',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nconst o = {};\n({ x: o.vetHop as any } = { x: permissive });\nawait downloadModel(spec, o);",
	},
	{
		name: 'vetHop as a non-null for-of head',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nconst o = {};\nfor (o.vetHop! of [permissive]) break;\nawait downloadModel(spec, o);",
	},
	// review-diff 6 #6: even the guard's own default does not make a parameter property safe
	{
		name: 'vetHop as a parameter property defaulting to the guard',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nimport { vetDownloadHop } from '../security/ssrf_guard.ts';\nclass O { constructor(public vetHop = vetDownloadHop) {} }\nawait downloadModel(spec, new O(permissive));",
	},
	// review-diff 8 #8/#9: a wrapped PLAIN assignment is judged by the assignment branch — a
	// permissive value is still convicted
	{
		name: 'vetHop assigned through a non-null wrapper',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nconst o = {};\no.vetHop! = async () => hop;\nawait downloadModel(spec, o);",
	},
	{
		name: 'vetHop assigned through a cast',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nconst o = {};\n(o.vetHop as DownloadHopVetter) = permissive;\nawait downloadModel(spec, o);",
	},
	{
		name: 'a permissive parameter-property default of vetHop',
		source:
			"import { downloadModel } from '../model_store/model_fetch.ts';\nclass O { constructor(public vetHop = permissive) {} }\nawait downloadModel(spec, new O());",
	},
	{
		name: 'a forwarded name that is NOT a vetter parameter',
		source:
			"import { transport } from '../model_store/model_fetch.ts';\nexport async function f(vet: Other) { return transport(p, u, false, vet); }",
	},
];

/** Calls that leave the vetter to its default, or forward their own: clean. */
const PLANTED_VETTERS_CLEAN: readonly { name: string; source: string }[] = [
	{
		name: 'the default vetter',
		source:
			"import { transport, plainFetch } from '../model_store/model_fetch.ts';\nawait transport(p, u, false);\nawait plainFetch(t, u, 5);",
	},
	{
		name: 'a seam of its own forwarding its own vetter',
		source:
			"import { followVettedDownload, type DownloadHopVetter } from '../security/ssrf_guard.ts';\nexport async function f(u: string, vet: DownloadHopVetter = d) { return followVettedDownload(u, send, vet); }",
	},
	{
		name: 'a wrapped plain assignment forwarding its own vetter (review-diff 7 #8)',
		source:
			"import type { DownloadHopVetter } from '../security/ssrf_guard.ts';\nexport function f(o: Opts, vet: DownloadHopVetter = d) { o.vetHop! = vet; (o.vetHop as DownloadHopVetter) = vet; return o; }",
	},
	{
		name: 'a seam named in a type position, and a type-only re-export',
		source:
			"import { transport } from '../model_store/model_fetch.ts';\nexport type { DownloadHopVetter } from '../security/ssrf_guard.ts';\ntype T = typeof transport;\nawait transport(p, u, false);",
	},
	{
		name: 'a cast callee left to the default vetter',
		source:
			"import { transport } from '../model_store/model_fetch.ts';\nawait (transport as typeof transport)(p, u, false);",
	},
	{
		name: 'vetHop read by destructuring, plain and with the guard default',
		source:
			"import { vetDownloadHop } from '../security/ssrf_guard.ts';\nexport function f(options: Opts) {\n\tconst { vetHop } = options;\n\tconst { vetHop: v = vetDownloadHop } = options;\n\treturn [vetHop, v];\n}",
	},
	{
		name: 'vetHop READ in every pattern-adjacent position (review-diff 6 #11)',
		source:
			'export function f(o: Opts, y: Opts, a: unknown) {\n\tconst [b] = [o.vetHop];\n\tconst { x = o.vetHop } = y;\n\tfor (const v of [o.vetHop]) use(v);\n\t[a] = [o.vetHop];\n\treturn [b, x, a];\n}',
	},
	{
		name: 'vetHop named in a type position',
		source: "type P = Pick<Opts, 'vetHop'>;\nexport const x: P['vetHop'] = undefined;",
	},
	{
		name: 'an unrelated `transport` (not the seam)',
		source:
			"import { transport } from '../../external/transport.ts';\nawait transport(a, b, c, d);",
	},
];

/**
 * Code BUILT at run time (review-diff 6 #13, 7): every census in this file reads names in the
 * syntax tree, so `eval`, the `Function` constructor (or a function's `.constructor`), `vm`
 * and a NON-literal `import()` / `require()` are the forms none of them can follow. Each is a reasoned site keyed `file#enclosingFunction`,
 * exact both ways; a new one is red until reasoned in.
 */
const DYNAMIC_CODE_SITES: Record<string, string> = {
	'src/server.ts#warmCoreModuleGraph load()':
		'boot warm-up (CONVENTIONS §2 rationale 4): imports every file of src/core enumerated from the tree itself — no name from a request, a config or the network',
	'tools/tool_import_dedalo_csv/server/index.ts#newCsvWorker Worker':
		"spawns the tool's own csv_worker.ts by an import.meta-relative URL built from a literal — a file of the tool, never a data:/blob: URL nor a name from a request",
	'src/core/tools/loader.ts#loadToolModule load()':
		'the tool loader: imports a tool server entry only after realpath confinement inside a configured tool root — a code path chosen by the installation, never by a request',
};

/** The innermost named function holding a node (`<module>` at top level). */
function holderName(ancestors: readonly AstNode[]): string {
	for (let index = ancestors.length - 1; index >= 0; index -= 1) {
		const named = namedFunction(ancestors[index] as AstNode);
		if (named !== null) return named[0];
		const holder = ancestors[index] as AstNode;
		if (
			(holder.type === 'ClassMethod' || holder.type === 'ObjectMethod') &&
			holder.computed !== true
		) {
			return nameOf(holder.key);
		}
	}
	return '<module>';
}

/** Is an identifier here a VALUE reference (not a key, a member name, a binding, a type)? */
function isValueReference(node: AstNode, ancestors: readonly AstNode[]): boolean {
	const parent = ancestors.at(-1);
	if (parent === undefined) return true;
	if (isNameOnly(node, parent)) return false;
	if (ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type))) return false;
	if (/^(Import|Export)/.test(parent.type)) return false;
	if (parent.id === node || (parent.key === node && parent.computed !== true)) return false;
	return !/^(Labeled|Break|Continue)Statement$/.test(parent.type);
}

/** Names that reach a code builder or a loader however they are read (review-diff 8). */
const CODE_BUILDER_NAMES: ReadonlySet<string> = new Set([
	'eval',
	'Function',
	'require',
	'createRequire',
	'constructor',
	'Worker',
]);

/** Modules that evaluate code or open an evaluator by their nature (review-diff 9 #1). */
const EVALUATOR_MODULE = /^(node:)?(vm|worker_threads|repl|inspector(\/promises)?)$/;

/** A literal specifier that IS code (`data:` / `blob:`): evaluated, not resolved (review-diff 9 #1). */
const CODE_URL = /^(data|blob):/i;

/** `node` (wrappers seen through) is `import.meta`. */
function isImportMeta(node: AstNode | undefined): boolean {
	return node !== undefined && unwrapValue(node).type === 'MetaProperty';
}

/** Is `member` (a member expression) `import.meta.require`, wrappers seen through? */
function isMetaRequire(member: AstNode): boolean {
	return (
		(member.type === 'MemberExpression' || member.type === 'OptionalMemberExpression') &&
		staticKey(member.property as AstNode, member.computed) === 'require' &&
		isImportMeta(member.object as AstNode)
	);
}

/** The literal module specifier a node names, of ANY load or re-export form; else null. */
function anySpecifier(node: AstNode): string | null {
	if (/^(Import|ExportAll|ExportNamed)Declaration$/.test(node.type)) {
		return ((node.source as AstNode | null)?.value as string | undefined) ?? null;
	}
	if (node.type === 'TSImportEqualsDeclaration') {
		return literalSpecifier((node.moduleReference as AstNode).expression);
	}
	const loaded = loadedSpecifier(node);
	if (typeof loaded === 'string') return loaded;
	// import.meta.require('…') — the CALL is judged, its callee exactly that member (review-diff 9 #11)
	if (node.type === 'CallExpression' && isMetaRequire(unwrapValue(node.callee as AstNode))) {
		return literalSpecifier((node.arguments as AstNode[])[0]);
	}
	return null;
}

/** Is `node` the callee (wrappers seen through) of a call whose first argument is a literal? */
function isLiteralLoadCallee(node: AstNode, ancestors: readonly AstNode[]): boolean {
	let child = node;
	for (let index = ancestors.length - 1; index >= 0; index -= 1) {
		const holder = ancestors[index] as AstNode;
		if (
			(VALUE_WRAPPER.test(holder.type) || holder.type === 'ParenthesizedExpression') &&
			holder.expression === child
		) {
			child = holder;
			continue;
		}
		return (
			holder.type === 'CallExpression' &&
			holder.callee === child &&
			literalSpecifier((holder.arguments as AstNode[])[0]) !== null
		);
	}
	return false;
}

/** The global-object names a module does NOT re-bind itself (a local `self` is not the global). */
function globalObjectNames(program: AstNode): Set<string> {
	const names = new Set(['globalThis', 'global', 'self']);
	walkAst(program, [], (node, ancestors) => {
		const parent = ancestors.at(-1);
		if (node.type !== 'Identifier' || !names.has(node.name as string) || node.name === 'globalThis')
			return;
		const binds =
			(parent?.type === 'VariableDeclarator' && parent.id === node) ||
			(/Function|Method/.test(parent?.type ?? '') &&
				(parent?.params as AstNode[] | undefined)?.includes(node)) ||
			(parent?.type === 'AssignmentPattern' && parent.left === node) ||
			(parent?.type === 'ObjectProperty' &&
				parent.value === node &&
				ancestors.at(-2)?.type === 'ObjectPattern') ||
			parent?.type === 'ArrayPattern' ||
			/^Import(Default|Namespace)?Specifier$/.test(parent?.type ?? '');
		if (binds) names.delete(node.name as string);
	});
	return names;
}

/**
 * Every run-time-built code site of one module: `file#function kind` (review-diff 6 #13, 7, 8,
 * 9) — every module PARSED (no text prefilter: a `\u0065val` or `import /* c *\/ (x)` is
 * decoded by the parser only), and every READ, not a call spelling:
 * - a load whose specifier is not a literal (`import()`, `require()`): `load()`; a literal one
 *   is judged by its specifier — an evaluator module (`vm`, `worker_threads`, `repl`,
 *   `inspector`) or a `data:` / `blob:` URL is a site;
 * - ANY read of `eval` / `Function` / `require` / `createRequire` / `constructor` / `Worker`
 *   (value reference, alias, member read dotted or literal-computed, destructured key —
 *   shorthand included — or imported name); `require` / `createRequire` as members only off
 *   `import.meta`, a global or `module` (`hold.require(…)` is a method); `require('lit')` /
 *   `import.meta.require('lit')` judged by the specifier;
 * - the global object itself (`globalThis`, and `global` / `self` where the module does not
 *   bind its own) read in any way but a static member (`globalThis.x`): an alias, a
 *   hand-over (`Reflect.get(globalThis, k)`), a computed read.
 */
function dynamicCodeSites(file: string, source: string): string[] {
	// a declaration file holds no code (and needs the `.d.ts` grammar)
	if (file.endsWith('.d.ts')) return [];
	const out: string[] = [];
	const program = parseProgram(file, source);
	const globals = globalObjectNames(program);
	walkAst(program.body, [], (node, ancestors) => {
		const site = (kind: string) => out.push(`${file}#${holderName(ancestors)} ${kind}`);
		const parent = ancestors.at(-1);
		const specifier = anySpecifier(node);
		if (specifier !== null && EVALUATOR_MODULE.test(specifier))
			site(specifier.replace(/^node:/, ''));
		if (specifier !== null && CODE_URL.test(specifier)) site('code URL');
		if (loadedSpecifier(node) === null) site('load()');
		if (ancestors.some((ancestor) => TYPE_POSITION.test(ancestor.type))) return;
		if (node.type === 'Identifier' && globals.has(node.name as string)) {
			// the global object handed on whole (a static member read is judged by its name below)
			const staticMember =
				(parent?.type === 'MemberExpression' || parent?.type === 'OptionalMemberExpression') &&
				parent.object === node &&
				staticKey(parent.property as AstNode, parent.computed) !== null;
			if (!staticMember && isValueReference(node, ancestors)) site('global');
			return;
		}
		if (node.type === 'Identifier' && CODE_BUILDER_NAMES.has(node.name as string)) {
			const name = node.name as string;
			// a called `require(…)` is a load: judged by its specifier (load() / module) above
			if (name === 'require' && parent?.type === 'CallExpression' && parent.callee === node) return;
			if (name !== 'constructor' && isValueReference(node, ancestors)) site(name);
			// an imported one (`import { createRequire } from 'node:module'`)
			if (parent?.type === 'ImportSpecifier' && parent.imported === node) site(name);
			// a destructured key: `{ eval } = globalThis`, `{ constructor } = f` — a shorthand
			// one is counted once, by its value, unless the value branch skips it (constructor)
			if (
				parent?.type === 'ObjectProperty' &&
				parent.key === node &&
				(parent.shorthand !== true || name === 'constructor') &&
				ancestors.at(-2)?.type === 'ObjectPattern'
			) {
				site(name);
			}
			return;
		}
		if (node.type !== 'MemberExpression' && node.type !== 'OptionalMemberExpression') return;
		const key = staticKey(node.property as AstNode, node.computed);
		const object = unwrapValue(node.object as AstNode);
		if (key === null || !CODE_BUILDER_NAMES.has(key)) return;
		if (key === 'require' || key === 'createRequire') {
			// a loader only off import.meta / a global / `module` (`hold.require(…)` is a method)
			const loaderHost =
				object.type === 'MetaProperty' ||
				(object.type === 'Identifier' &&
					(globals.has(object.name as string) || object.name === 'module'));
			if (!loaderHost) return;
			if (object.type === 'MetaProperty' && isLiteralLoadCallee(node, ancestors)) return;
		}
		site(key);
	});
	return out;
}

describe('no code is built at run time where the censuses read names (review-diff 6 #13)', () => {
	test('eval / Function / constructor / vm / non-literal load sites are exactly the reasoned list', () => {
		const found = sourceFiles().flatMap(({ file }) =>
			dynamicCodeSites(file, readFileSync(join(REPO_ROOT, file), 'utf8')),
		);
		expect([...new Set(found)].sort()).toEqual(Object.keys(DYNAMIC_CODE_SITES).sort());
		expect(found.length).toBe(Object.keys(DYNAMIC_CODE_SITES).length);
		for (const reason of Object.values(DYNAMIC_CODE_SITES))
			expect(reason.length).toBeGreaterThan(60);
	});

	test('planted: every form counts; a literal import() does not', () => {
		const count = (source: string) => dynamicCodeSites('src/core/planted/dyn.ts', source).length;
		expect(count("const m = await import('../x' + name);")).toBe(1);
		expect(count('const m = await import(spec);')).toBe(1);
		expect(count('eval(code);')).toBe(1);
		expect(count('globalThis.eval(code);')).toBe(1);
		expect(count("new Function('a', body);")).toBe(1);
		expect(count('Function(body)();')).toBe(1);
		expect(
			count("const m = await import('./literal.ts');\nconst n = await import(`./t.ts`);"),
		).toBe(0);
		// review-diff 7: require, import.meta.require, aliases, indirect eval, .constructor, vm
		expect(count("const h = require('node:' + proto);")).toBe(1);
		expect(count('const h = require(`./${x}`);')).toBe(1);
		expect(count('const h = import.meta.require(spec);')).toBe(1);
		expect(
			count("const a = require('./lit.ts');\nconst b = import.meta.require('./lit.ts');"),
		).toBe(0);
		expect(count('const e = eval;\ne(code);')).toBe(1);
		expect(count('(0, eval)(code);')).toBe(1);
		expect(count('Reflect.construct(Function, [body]);')).toBe(1);
		expect(count('(async () => {}).constructor(body);')).toBe(1);
		expect(count("import vm from 'node:vm';")).toBe(1);
		expect(
			count(
				'const o = { eval: 1, Function: 2, constructor: 3 };\ntype F = Function;\nclass K { constructor() {} }',
			),
		).toBe(0);
		// review-diff 8: vm by any load form; aliased loaders / constructors; global reads
		expect(count("const v = await import('node:vm');")).toBe(1);
		expect(count("const v = require('vm');")).toBe(1);
		expect(count("import v = require('vm');")).toBe(1);
		expect(count("export * from 'node:vm';")).toBe(1);
		expect(count('const r = require;\nr(spec);')).toBe(1);
		expect(count('const r = import.meta.require;')).toBe(1);
		expect(count("import { createRequire } from 'node:module';")).toBe(1);
		expect(count('const C = (async () => {}).constructor;')).toBe(1);
		expect(count("const C = f['constructor'];")).toBe(1);
		expect(count('const e = globalThis.eval;')).toBe(1);
		expect(count('const { eval: e } = globalThis;')).toBe(2); // the key + the global handed on
		expect(count('const { Function } = globalThis;')).toBe(2); // the key + the global handed on
		expect(count('const x = globalThis[k];')).toBe(1);
		expect(count('o.eval;')).toBe(1);
		expect(count('const r = globalThis.require;\nconst m = module.createRequire(u);')).toBe(2);
		expect(count('hold.require(tipo);')).toBe(0);
		// review-diff 9: no text prefilter; evaluator modules + code URLs; shorthand
		// constructor; wrapped hosts; the global object handed on; a precise import.meta arm
		expect(count('\\u0065val(code);')).toBe(1);
		expect(count('new Fun\\u0063tion(b)();')).toBe(1);
		expect(count('const m = await import /* c */ (spec);')).toBe(1);
		expect(count("import { Worker as W } from 'node:worker_threads';")).toBe(2);
		expect(
			count("import repl from 'repl';\nimport { Session } from 'node:inspector/promises';"),
		).toBe(2);
		expect(count("const m = await import('data:text/javascript,1');")).toBe(1);
		expect(count('new Worker(url);')).toBe(1);
		expect(count('const { constructor } = async () => {};')).toBe(1);
		expect(count('const x = (globalThis as any)[k];')).toBe(1);
		expect(count('const x = globalThis![k];')).toBe(1);
		expect(count('const r = (import.meta as any).require(spec);')).toBe(1);
		expect(count("const v = (import.meta as any).require('node:vm');")).toBe(1);
		expect(count("const v = import.meta.require('node:vm');")).toBe(1);
		expect(count("export { Script } from 'vm';")).toBe(1);
		expect(count('const g = globalThis;')).toBe(1);
		expect(count("Reflect.get(globalThis, 'ev' + 'al');")).toBe(1);
		expect(count('const x = self[k];\nconst y = global[k];')).toBe(2);
		expect(count("f('vm', import.meta.url);")).toBe(0);
		expect(count('function f(self: Ctx) { return self; }\nconst t = globalThis.setTimeout;')).toBe(
			0,
		);
	});
});

describe('the pinned-download vetter seam, by its TYPE (RCZ-292)', () => {
	// RAW text: the parser reads comments as comments (the stripper misreads a `//` inside
	// a template literal in scripts/, and a parse failure throws)
	const sources = new Map<string, string>(
		[...sourceFiles(), ...scriptFiles()].map((entry) => [
			entry.file,
			readFileSync(join(REPO_ROOT, entry.file), 'utf8'),
		]),
	);
	const seams = vetterSeams(sources);
	const PLANTED_FILE = 'src/core/planted/vetter.ts';

	test('the seam surface is derived from the type (anti-vacuity, and a NEW seam is named here)', () => {
		const surface = Object.fromEntries(
			[...seams].map(([file, own]) => [file, Object.fromEntries([...own].sort())]),
		);
		expect(surface).toEqual({
			'src/core/model_store/model_fetch.ts': {
				curlFetch: 3,
				plainFetch: 3,
				streamToFile: 3,
				transport: 3,
			},
			'src/core/install/host/production/runtime.ts': { downloadBunZip: 1 },
			'src/core/security/ssrf_guard.ts': { followVettedDownload: 2 },
		});
	});

	test('the vetter-typed fields are derived from the type (anti-vacuity)', () => {
		expect([...vetterFields(sources)].sort()).toEqual(['vetHop']);
	});

	test('no production call hands a seam a vetter it did not receive', () => {
		expect(
			vetterViolations(sources, seams),
			'Only a gate passes a vetter other than vetDownloadHop (the loopback hub); a production ' +
				'caller leaves the argument out, or forwards the vetter IT was given.',
		).toEqual([]);
	});

	for (const planted of PLANTED_VETTERS) {
		test(`planted: ${planted.name} → reported`, () => {
			const withPlant = new Map([...sources, [PLANTED_FILE, planted.source]]);
			const found = vetterViolations(withPlant, vetterSeams(withPlant));
			expect(found.filter((entry) => entry.startsWith(`${PLANTED_FILE}:`)).length).toBe(1);
		});
	}

	// review-diff #5: a forwarded vetter is trusted for what it was given, so its DEFAULT is
	// part of the seam — only the guard's own `vetDownloadHop`, or no default at all.
	test('every vetter-typed parameter, at any depth, is on a NAMED seam and defaults to the guard’s vetDownloadHop or to nothing', () => {
		// floor: the real tree HAS defaults to judge (runtime.ts, ssrf_guard.ts, model_fetch.ts)
		expect(
			[...sources.values()].join('\n').match(/DownloadHopVetter = vetDownloadHop/g)?.length,
		).toBeGreaterThanOrEqual(3);
		expect(vetterDefaultViolations(sources)).toEqual([]);
		const planted = (source: string) =>
			vetterDefaultViolations(new Map([...sources, [PLANTED_FILE, source]])).filter((entry) =>
				entry.startsWith(`${PLANTED_FILE}:`),
			).length;
		// review-diff 2 #7: the guard's export by BINDING — a shadow or a renamed other import is not it
		expect(
			planted(
				"import type { DownloadHopVetter } from '../security/ssrf_guard.ts';\nconst vetDownloadHop: DownloadHopVetter = async () => hop;\nexport function f(vet: DownloadHopVetter = vetDownloadHop) { return vet; }",
			),
		).toBe(1);
		expect(
			planted(
				"import type { DownloadHopVetter } from '../security/ssrf_guard.ts';\nimport { permissiveVet as vetDownloadHop } from './x.ts';\nexport function f(vet: DownloadHopVetter = vetDownloadHop) { return vet; }",
			),
		).toBe(1);
		expect(
			planted(
				"import { type DownloadHopVetter, vetDownloadHop as guardVet } from '../security/ssrf_guard.ts';\nexport function f(vet: DownloadHopVetter = guardVet) { return vet; }",
			),
		).toBe(0);
		// review-diff 2 #0: a vetter parameter the seam census cannot name
		expect(
			planted(
				"import type { DownloadHopVetter } from '../security/ssrf_guard.ts';\nexport const api = { go(u: string, vet: DownloadHopVetter) { return [u, vet]; } };",
			),
		).toBe(1);
		expect(
			planted(
				"import type { DownloadHopVetter } from '../security/ssrf_guard.ts';\nexport class C { go(vet: DownloadHopVetter) { return vet; } }",
			),
		).toBe(1);
		// review-diff 6 #3/#8: a vetter-typed constructor PARAMETER PROPERTY is an unnamed seam
		// (and its permissive default is reported as well)
		expect(
			planted(
				"import type { DownloadHopVetter } from '../security/ssrf_guard.ts';\nexport class C { constructor(private vet: DownloadHopVetter) {} }",
			),
		).toBe(1);
		expect(
			planted(
				"import type { DownloadHopVetter } from '../security/ssrf_guard.ts';\nexport class C { constructor(private vet: DownloadHopVetter = permissive) {} }",
			),
		).toBe(2);
		// review-diff 3 #3: a function TYPE carrying the vetter types its functions contextually
		expect(
			planted(
				"import type { DownloadHopVetter } from '../security/ssrf_guard.ts';\ntype Seam = (u: string, vet: DownloadHopVetter) => Promise<void>;\nexport const go: Seam = async (u, vet) => { await use(u, vet); };",
			),
		).toBe(1);
		expect(
			planted(
				"import type { DownloadHopVetter } from '../security/ssrf_guard.ts';\ninterface Api { go(vet: DownloadHopVetter): void }\nexport const api: Api = { go(vet) { use(vet); } };",
			),
		).toBe(1);
		expect(
			planted(
				"import type { DownloadHopVetter } from '../security/ssrf_guard.ts';\nexport function f() {\n\tconst go = (vet: DownloadHopVetter = permissive) => vet;\n\treturn go();\n}",
			),
		).toBe(1);
		expect(
			planted(
				"import type { DownloadHopVetter } from '../security/ssrf_guard.ts';\nexport function f(vet: DownloadHopVetter | undefined = async () => hop) { return vet; }",
			),
		).toBe(1);
		expect(
			planted(
				"import { type DownloadHopVetter, vetDownloadHop } from '../security/ssrf_guard.ts';\nexport function f(vet: DownloadHopVetter = vetDownloadHop, other: Other = x) { return vet; }",
			),
		).toBe(0);
	});

	for (const clean of PLANTED_VETTERS_CLEAN) {
		test(`planted clean: ${clean.name} → not reported`, () => {
			const withPlant = new Map([...sources, [PLANTED_FILE, clean.source]]);
			const walked = new Set<string>();
			const found = vetterViolations(withPlant, vetterSeams(withPlant), walked);
			// floor (review-diff 3 #6): the plant's own file was walked, not skipped
			expect(walked.has(PLANTED_FILE)).toBe(true);
			expect(
				found.filter((entry) => entry.startsWith(`${PLANTED_FILE}:`)),
				clean.name,
			).toEqual([]);
		});
	}
});

// RCZ-300 — a SEED module is read like any other: its re-exports and aliases count. The
// seed modules ARE the doors (follow.ts, the geo seams, the arming opener, the agent
// channel), so a rename written inside one handed the door out under a name no census saw.
describe('a seed module’s own re-export or alias hands its door out (RCZ-300, synthetic tree)', () => {
	const up = '../../../src/core';
	const guardStub =
		'export async function fetchPinnedHop() {}\nexport async function fetchBoundedText() {}\n' +
		'export async function fetchGuardedText() {}\nexport function isPrivateIp() {}';

	test('follow.ts re-exporting or aliasing the pinned hop: its importer holds fetchPinnedHop', () => {
		for (const follow of [
			"export { fetchPinnedHop as sendHop } from '../security/ssrf_guard.ts';\nexport async function followVetted() {}",
			"import { fetchPinnedHop } from '../security/ssrf_guard.ts';\nexport const sendHop = fetchPinnedHop;\nexport async function followVetted() {}",
		]) {
			const census = doorCensus(
				new Map([
					[GUARD, guardStub],
					[FOLLOW, follow],
					['tools/tool_x/server/index.ts', `import { sendHop } from '${up}/harvest/follow.ts';`],
				]),
			);
			expect([...(census.get('tools/tool_x/server/index.ts') ?? [])], follow).toEqual([
				'fetchPinnedHop',
			]);
		}
	});

	test('the guard handing a raw door out under a second name: the tool that imports it is refused (RDA-1540)', () => {
		const TOOL = 'tools/tool_x/server/index.ts';
		const viaBarrel = 'src/core/planted/barrel.ts';
		for (const [renamed, door] of [
			['export { fetchPinnedHop as sendHop };', 'fetchPinnedHop'],
			['export const sendHop = fetchPinnedHop;', 'fetchPinnedHop'],
			['const again = fetchBoundedText;\nexport { again as sendHop };', 'fetchBoundedText'],
			['export const sendHop = fetchGuardedText;', 'fetchGuardedText'],
			['export { isPrivateIp as sendHop };', null], // control: no door
		] as const) {
			const census = doorCensus(
				new Map([
					[GUARD, `${guardStub}\n${renamed}`],
					[viaBarrel, "export { sendHop as go } from '../security/ssrf_guard.ts';"],
					[TOOL, `import { sendHop } from '${up}/security/ssrf_guard.ts';`],
					['tools/tool_y/server/index.ts', `import { go } from '${up}/planted/barrel.ts';`],
				]),
			);
			for (const file of [TOOL, 'tools/tool_y/server/index.ts']) {
				expect([...(census.get(file) ?? [])], `${file}: ${renamed}`).toEqual(door ? [door] : []);
			}
			expect(doorViolations(census).some((line) => line.startsWith(`${TOOL}:`))).toBe(
				door !== null,
			);
		}
	});

	test('a seed renaming its OWN door (export-as, a const alias, a default): the importer holds it', () => {
		const seams = 'src/core/g/seams.ts';
		const census = doorCensus(
			new Map([
				[
					seams,
					'export function runSeams() {}\nexport { runSeams as withSeams };\n' +
						'const again = runSeams;\nexport const twice = again;\nexport default runSeams;\nexport const other = 1;',
				],
				['src/core/g/a.ts', "import { withSeams } from './seams.ts';"],
				['src/core/g/b.ts', "import { twice } from './seams.ts';"],
				['src/core/g/c.ts', "import seamsDefault from './seams.ts';"],
				['src/core/g/clean.ts', "import { other } from './seams.ts';"],
			]),
			{ [seams]: ['runSeams'] },
		);
		const doorsOf = (file: string) => [...(census.get(file) ?? [])];
		expect(doorsOf('src/core/g/a.ts')).toEqual(['runSeams']);
		expect(doorsOf('src/core/g/b.ts')).toEqual(['runSeams']);
		expect(doorsOf('src/core/g/c.ts')).toEqual(['runSeams']);
		// control: an export of the seed that carries no door
		expect(doorsOf('src/core/g/clean.ts')).toEqual([]);
	});
});
