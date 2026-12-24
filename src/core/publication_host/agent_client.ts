/**
 * THE PUBLICATION-HOST AGENT CLIENT (PUBLICATION_HOST_SPEC §2; phase-3 E6/E7).
 *
 * Every command the engine sends a paired publication agent is built here, and every byte
 * leaves through transport.ts (E5, the one door) — this file never dials and never spells
 * the agent's base path: paths are AGENT_PATHS entries, relative to it. The shape mirrors
 * tools/tool_sitebuilder/server/daemon_client.ts.
 *
 * ── THE PAIRING ORDER ─────────────────────────────────────────────────────────────────
 *  1. LOCAL: the host's token file must imply the registry fingerprint
 *     (publicationHostFingerprint(instance, token)) — refused before anything is dialled.
 *  2. LIVE: the unauthenticated GET /health must publish that fingerprint
 *     (publicationHostFingerprintMatches, constant time). Only then is the bearer sent.
 *  3. MUTATIONS (rules.apply, rules.map, release.install, release.rollback, and copy mode's media.put,
 *     media.delete, media.mark) prove LIVE on EVERY call:
 *     a re-provisioned agent receives the anonymous /health and nothing else — no bearer,
 *     no actor, no body (Review Focus 1).
 *  4. READS (status, media.probe, media.manifest, media.markers) may ride a cached proof (E6). The cache key is host name
 *     → registry fingerprint + registry address, so a re-pair from ANOTHER process (the pair
 *     CLI) changes the key and the next read re-proves; a removed host is `unconfigured`.
 *     ONLY SUCCESS is cached; it is dropped on any transport failure, on a 401 (followed by
 *     exactly one anonymous re-probe: mismatch → pairing_mismatch, match → auth), and on a
 *     status body naming another fingerprint. NAMED RESIDUAL: one read under a cached proof
 *     may carry the old bearer to an agent re-provisioned since the proof, before the 401
 *     re-probe catches it.
 *
 * WHAT THE FINGERPRINT PROVES — and what it does not. It is published on an
 * unauthenticated route, so anyone who reaches the real agent learns it. Its check detects
 * DRIFT and MISROUTING (a re-provisioned agent, another instance, a wrong address); it does
 * not keep an impostor out. Impostor resistance is the CHANNEL's: mTLS with the pinned CA
 * (a TCP host), the socket's filesystem permissions (a unix host — the door refuses a
 * socket that is a symlink or sits in a group/other-writable directory).
 *
 * THE REFUSAL IS ONE REFUSAL: wrong instance and wrong token are indistinguishable to the
 * caller. Log lines name the HOST only — never the token, a key, a fingerprint or the
 * address. The agent's problem `detail` is log-only (wire.ts, the only minter of
 * rejected/failed): an input this engine will not send is `engineRefusal(input_invalid)`
 * (`rejected`), a 2xx it cannot read is `engineFailure(unreadable_body)` (`failed`). A
 * token file the secrets store refuses (mode, owner, shape) is `unconfigured`.
 *
 * The install body stream is the CALLER's: a refusal before the bearer request (input,
 * registry, secrets, the live proof) leaves it unread.
 */

import { config } from '../../config/config.ts';
import { isJsonObject } from '../concepts/guards.ts';
import type { DedaloError } from '../errors/index.ts';
import type { PublicationHostServer } from '../media/publication_host_rules.ts';
import { NAME_GRAMMARS } from '../security/name_grammar.ts';
import { pairCommand } from './pair_command.ts';
import { publicationHostFingerprint, publicationHostFingerprintMatches } from './pairing.ts';
import {
	getHost,
	HOST_NAME,
	type PublicationHostRecord,
	RESERVED_HOST_PREFIX,
	RegistryError,
} from './registry.ts';
import { ANY_RELEASE_ID } from './release_id.ts';
import { pairingKey } from './same_pairing.ts';
import { readHostToken, SecretError } from './secrets.ts';
import {
	AGENT_QUERY_GRAMMAR,
	type AgentRequest,
	type AgentResponse,
	agentRequest,
	MAX_PUT_TIMEOUT_MS,
	mediaPutDeadlineMs,
} from './transport.ts';
import {
	agentResponseError,
	engineFailure,
	engineRefusal,
	hostError,
	LOCAL_STAGE,
	registryError,
} from './wire.ts';

/** The /health field the pairing travels in (the agent's health route). */
export const AGENT_PAIRING_FIELD = 'instance_fingerprint';
/** The agent's actor convention on mutations. */
export const AGENT_ACTOR_HEADER = 'x-dedalo-actor';

export const AGENT_TIMEOUTS_MS = Object.freeze({
	health: 5_000,
	read: 10_000,
	// Each above what the agent may wait on root's oneshot (host_agent exec.ts
	// ROOT_UNIT_START_WAIT_MS; the map renderer is started up to twice), so the engine never
	// gives up on an apply that is still running. Gate: publication_host_timeout_nesting.
	rules: 730_000,
	rules_map: 1_430_000,
	// The target is tried on the side first, then up to two restarts are proved healthy
	// (host_agent releases/install.ts INSTALL_TIMING_MS). Gate: the same.
	rollback: 600_000,
	// The bundle's whole upload (host_agent util/body.ts BUNDLE_BODY_MS, 15 min), then the work of a
	// rollback: a deadline equal to the upload's failed a push that then went live (RDA-1603). Gate: the same.
	install: 1_500_000,
	media: 60_000,
});

/**
 * A put streams one public derivative (an AV file may be gigabytes): its deadline is sized
 * to the file (transport.ts mediaPutDeadlineMs — 30 min of slack plus the file at the
 * slowest sized link), up to the door's PUT ceiling. A put that still times out is
 * deferred by the copy round (media_copy_apply.ts), never the end of it.
 */
export const MEDIA_PUT_TIMEOUT_MS = MAX_PUT_TIMEOUT_MS;
/** Paths per media.delete request (the agent takes at most 1000). */
export const MEDIA_DELETE_BATCH = 500;
const HEALTH_MAX_BYTES = 4_096;

export type AgentApi = 'v1' | 'v2';

/** The agent's MediaProbe (GET /v1/media/probe, and `media` in status). */
export interface MediaProbe {
	mode: 'shared' | 'copy' | 'none';
	root: string | null;
	present: boolean;
	read_only: boolean | null;
	pub_readable: boolean | null;
	/**
	 * The web server's account (`web_account`) may SEARCH every directory from `/` down to
	 * `.publication/pub`, so it can stat a marker (Rule B) and traverse to a file — the kernel's
	 * discretionary answer computed by the agent from each level's owner, group, mode and access
	 * list and the account's groups (host_agent `src/media/web_access.ts`; C10). `false`: a level
	 * refuses it and EVERY published file 404s (the agent adds a problems[] line naming the level
	 * and the setfacl that grants it); `null`: not measured (mode `none`, root absent, or a fact
	 * could not be read — said in problems[]). Required: no compat with an agent that predates it
	 * (PUBLICATION_HOST_SPEC §6, the `served_apis` precedent).
	 */
	web_traversable: boolean | null;
	/** The account `web_traversable` was judged for (www-data, apache, nginx); `null`: not measured. Required. */
	web_account: string | null;
	pub_markers: number | null;
	/**
	 * `<root>/.publication` is a directory, and the root is on another device than its parent
	 * directory (a filesystem is mounted there). The two facts host_status.ts tells "nothing was
	 * published yet" from "the shared export is not mounted / media.root is wrong" by: zero
	 * markers is what both answer, and only the work system knows whether it has published
	 * (WC-2026-11-30-publication-host-markers-expected). `null`: not measured. Required, as
	 * `web_traversable` is: no compat with an agent that predates them.
	 */
	publication_dir: boolean | null;
	own_filesystem: boolean | null;
	problems: string[];
}

/**
 * The agent's `rules.map` status (PUBLICATION_HOST_SPEC §9.7 / provision init §13.4): the
 * host-wide nginx http{} map. `null` on an Apache host; `{managed: false}` when the operator
 * places the map by hand; otherwise this instance's contribution as root's renderer loaded it.
 */
export type AgentRulesMap =
	| null
	| { managed: false }
	| {
			managed: true;
			/** This instance's contribution hash when it is part of the LOADED host file, else null. */
			hash: string | null;
			/** The `# config-hash:` of the loaded host file (shared by every instance), or null. */
			host_hash: string | null;
			contributions: number;
			invalid: number;
			/** The agent reason root's last render recorded for this instance, or null. */
			refused: string | null;
	  };

/** The agent's AgentStatus (GET /v1/status). */
export interface AgentStatus {
	agent_version: string;
	bun_version: string;
	platform: string;
	instance_fingerprint: string;
	apis: Record<AgentApi, { current: string | null; previous: string | null }>;
	/**
	 * The APIs this host SERVES, in report order: `['v1', 'v2']`, or `['v2']` on a v2-only site
	 * (the declaration has no `v1` block, so the host runs no Publication API v1 at all). An
	 * unserved api's `apis` slot is `{current: null, previous: null}`; the agent refuses its
	 * releases (`api_not_served`). Required: no compat with an agent that predates it
	 * (WC-2026-10-09-publication-host-v2-only-site).
	 */
	served_apis: readonly AgentApi[];
	/**
	 * `map` is ABSENT on an agent that predates the host-wide nginx map (the shape check
	 * accepts that; apply_rules refuses on nginx until the agent is updated).
	 */
	rules: { server: string; hash: string | null; map?: AgentRulesMap };
	media: MediaProbe;
	disk: { state_root_free_bytes: number };
}

/** The agent's InstallResult (POST /v1/releases/<api>). */
export interface InstallResult {
	api: AgentApi;
	from: string | null;
	to: string;
	reused: boolean;
	health: 'ok';
}

export interface RulesApplyInput {
	server: PublicationHostServer;
	text: string;
	hash: string;
}

/** POST /v1/rules/map: buildNginxMap() and nginxMapConfigHash() (rules.ts expectedNginxMap). */
export interface RulesMapInput {
	text: string;
	hash: string;
}

/** The agent's answer to rules.map: this contribution is in the host file nginx has loaded. */
export interface RulesMapApplied {
	hash: string;
	host_hash: string;
	contributions: number;
	reloaded: true;
}

/**
 * A release id of EITHER kind (release_id.ts: a verified `<version>_<digest7>`, or the marked
 * `<version>_<digest7>-unreleased`); host_status shapes agent-reported ids by it.
 */
export const AGENT_RELEASE_ID = ANY_RELEASE_ID;
const SHA256_HEX = NAME_GRAMMARS.sha256Hex;
/**
 * The agent's actor rule (1-200, no control characters) narrowed to what an HTTP header
 * value can carry as-is: printable Latin-1. A wider name would make fetch throw an untyped
 * TypeError at the door; it is refused here, typed, before anything is dialled.
 */
const ACTOR = /^[\x20-\x7e\xa0-\xff]{1,200}$/;
const APIS: ReadonlySet<string> = new Set(['v1', 'v2']);
const SERVERS: ReadonlySet<string> = new Set(['apache', 'nginx']);
const MEDIA_MODES: ReadonlySet<string> = new Set(['shared', 'copy', 'none']);

/**
 * READ PROOFS: host name → pairingKey (registry fingerprint + address) its /health proved.
 * Process state about a fixed registry entry — no user, session or language. Success only;
 * deleted on transport failure, 401, status-fingerprint mismatch, any failed proof, and
 * forgetPairing. Mutations never consult it.
 */
const provenPairings = new Map<string, string>();

interface Command {
	name: string;
	request: AgentRequest;
}

interface Answer {
	status: number;
	body: unknown;
}

function command(
	name: string,
	method: AgentRequest['method'],
	path: string,
	extra: Partial<AgentRequest> = {},
): Command {
	return { name, request: { method, path, timeoutMs: AGENT_TIMEOUTS_MS.read, ...extra } };
}

// ── input refusals (engine-authored, before any dial) ────────────────────────────────

/**
 * wire.ts's engine refusal (`rejected`, reason input_invalid): the WHY is log-only. The
 * name is shown only once it matches HOST_NAME (the input checks may run before
 * requireHost), and the refusal is LOCAL_STAGE: minted before any dial, it is never an
 * agent answer (host_status must not read it as reachable ok).
 */
function refuse(name: string, commandName: string, why: string): DedaloError {
	const shown = vettedName(name);
	return engineRefusal(shown, 'input_invalid', {
		message: `publication host '${shown}': ${commandName} refused before dialling: ${why}`,
		coordinates: { command: commandName, stage: LOCAL_STAGE },
	});
}

function assertActor(name: string, commandName: string, actor: string): void {
	if (!ACTOR.test(actor)) {
		throw refuse(name, commandName, 'the actor must be 1-200 printable Latin-1 characters');
	}
}

function assertApi(name: string, commandName: string, api: string): void {
	if (!APIS.has(api)) throw refuse(name, commandName, 'the api must be v1 or v2');
}

function assertRulesRequest(name: string, req: RulesApplyInput, actor: string): void {
	assertActor(name, 'rules.apply', actor);
	if (!SERVERS.has(req.server))
		throw refuse(name, 'rules.apply', 'the server must be apache or nginx');
	if (!SHA256_HEX.test(req.hash))
		throw refuse(name, 'rules.apply', 'the hash must be 64 lowercase hex');
	if (req.text.length === 0) throw refuse(name, 'rules.apply', 'the include text is empty');
}

function assertMapRequest(name: string, req: RulesMapInput, actor: string): void {
	assertActor(name, 'rules.map', actor);
	if (!SHA256_HEX.test(req.hash))
		throw refuse(name, 'rules.map', 'the hash must be 64 lowercase hex');
	if (req.text.length === 0) throw refuse(name, 'rules.map', 'the map text is empty');
}

function assertReleaseId(name: string, command: string, releaseId: string): void {
	if (AGENT_RELEASE_ID.test(releaseId)) return;
	throw refuse(
		name,
		command,
		'the release id must be <version>_<digest7> or <version>_<digest7>-unreleased',
	);
}

function assertInstallRequest(
	name: string,
	api: string,
	releaseId: string,
	sha256: string,
	actor: string,
): void {
	assertApi(name, 'release.install', api);
	assertActor(name, 'release.install', actor);
	assertReleaseId(name, 'release.install', releaseId);
	if (!SHA256_HEX.test(sha256))
		throw refuse(name, 'release.install', 'the bundle sha256 must be 64 lowercase hex');
}

// ── host + secrets ───────────────────────────────────────────────────────────────────

/** A registry that cannot be read is registry_invalid (Review Focus 2), never "no host". */
function loadHost(name: string): PublicationHostRecord | null {
	try {
		return getHost(name);
	} catch (error) {
		if (error instanceof RegistryError) throw registryError(error.reason);
		throw error;
	}
}

/** What a caller-supplied name that fails HOST_NAME is logged and coordinated as: never the raw text. */
const UNVETTED_NAME = '<invalid host name>';

function vettedName(name: string): string {
	return HOST_NAME.test(name) ? name : UNVETTED_NAME;
}

/**
 * The host the registry vouches for. A caller-supplied name is checked against the
 * registry's own grammar FIRST: one outside it is refused input_invalid and never echoed
 * (a CR/LF in it would forge `[publication_host]` log lines operators act on).
 */
function requireHost(name: string): PublicationHostRecord {
	if (!HOST_NAME.test(name)) {
		console.error(`[publication_host] refused a host name outside the registry grammar`);
		throw engineRefusal(UNVETTED_NAME, 'input_invalid', {
			message: `publication host name refused before any lookup: it must match ${HOST_NAME.source}`,
			coordinates: { stage: LOCAL_STAGE },
		});
	}
	const host = loadHost(name);
	if (host === null) {
		console.error(`[publication_host] no publication host named '${name}' in the registry`);
		throw hostError('publication_host.unconfigured', name, {
			message: `no publication host named '${name}'`,
		});
	}
	return host;
}

/** The token, or `unconfigured` — a token file the secrets store refuses is typed, never raw. */
function readToken(host: PublicationHostRecord): string | null {
	try {
		return readHostToken(host.name);
	} catch (error) {
		if (!(error instanceof SecretError)) throw error;
		console.error(
			`[publication_host] host '${host.name}': its token file is refused (${error.reason})`,
		);
		throw hostError('publication_host.unconfigured', host.name, {
			message: `publication host '${host.name}': token refused (${error.reason})`,
			coordinates: { reason: 'token', secret_reason: error.reason },
		});
	}
}

function requireToken(host: PublicationHostRecord): string {
	const token = readToken(host);
	if (token === null) {
		console.error(
			`[publication_host] host '${host.name}' has no token file; re-pair it, as the user that runs Dédalo (never root): ${pairCommand()} replace ${host.name} …`,
		);
		throw hostError('publication_host.unconfigured', host.name, {
			message: `publication host '${host.name}' has no token`,
		});
	}
	return token;
}

// ── the pairing ──────────────────────────────────────────────────────────────────────

/** `local`: refused before anything was dialled (stage coordinate LOCAL_STAGE). */
function pairingRefused(host: PublicationHostRecord, why: string, local = false): DedaloError {
	provenPairings.delete(host.name);
	// A pairing's own live proof runs under a throwaway staging name (pair_flow.ts): there is no
	// registered host to `replace`, so the line says what to do with the artifacts instead.
	const repair = host.name.startsWith(RESERVED_HOST_PREFIX)
		? "This was the proof of a NEW pairing (nothing was registered): carry the agent's current artifacts (or a new sealed package) and pair again."
		: `Re-pair the host from the agent artifacts, as the user that runs Dédalo (never root): ${pairCommand()} replace ${host.name} …`;
	console.error(
		`[publication_host] PAIRING REFUSED for host '${host.name}': ${why}. Nothing carrying the bearer was sent on this proof. ${repair}`,
	);
	return hostError('publication_host.pairing_mismatch', host.name, {
		message: `publication host '${host.name}' did not prove the pairing: ${why}`,
		...(local ? { coordinates: { stage: LOCAL_STAGE } } : {}),
	});
}

function assertLocalPairing(host: PublicationHostRecord, token: string): void {
	const implied = publicationHostFingerprint(host.instance, token);
	if (!publicationHostFingerprintMatches(host.fingerprint, implied)) {
		throw pairingRefused(host, 'its token file does not imply the registry fingerprint', true);
	}
}

/** A probe parse: `undefined` IS the answer for a non-JSON body (callers refuse it). */
function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

async function publishedFingerprint(host: PublicationHostRecord): Promise<unknown> {
	const res = await agentRequest(
		host,
		{
			method: 'GET',
			path: '/health',
			timeoutMs: AGENT_TIMEOUTS_MS.health,
			maxResponseBytes: HEALTH_MAX_BYTES,
		},
		null,
	);
	if (res.status !== 200) {
		console.error(
			`[publication_host] host '${host.name}': the pairing probe got HTTP ${res.status} from /health`,
		);
		throw hostError('publication_host.unreachable', host.name, {
			message: `publication host '${host.name}' answered its health route with HTTP ${res.status}`,
		});
	}
	const body = parseJson(res.text);
	return isJsonObject(body) ? body[AGENT_PAIRING_FIELD] : undefined;
}

/** A LIVE proof; returns the token it proved. Records success, forgets on any failure. */
async function provePairing(host: PublicationHostRecord): Promise<string> {
	provenPairings.delete(host.name);
	const token = requireToken(host);
	assertLocalPairing(host, token);
	const published = await publishedFingerprint(host);
	if (!publicationHostFingerprintMatches(host.fingerprint, published)) {
		throw pairingRefused(
			host,
			'the agent at its address published another fingerprint (another instance, another token, or no proof)',
		);
	}
	provenPairings.set(host.name, pairingKey(host));
	return token;
}

/** THE EXPLICIT PROOF (the panel's, the pair CLI's): always live. */
export async function proveHostPairing(host: PublicationHostRecord): Promise<void> {
	await provePairing(host);
}

/** Whether THIS process holds a read proof for the host's CURRENT fingerprint + address. */
export function pairingProved(host: PublicationHostRecord): boolean {
	return provenPairings.get(host.name) === pairingKey(host);
}

/** Make the next read of `name` re-prove (correctness never depends on calling it). */
export function forgetPairing(name: string): void {
	provenPairings.delete(name);
}

/** Reads: the cached proof when its key still matches the registry entry, else a live one. */
async function tokenForRead(host: PublicationHostRecord): Promise<string> {
	if (!pairingProved(host)) return provePairing(host);
	const token = requireToken(host);
	assertLocalPairing(host, token); // a token file replaced since the proof
	return token;
}

// ── the bearer call ──────────────────────────────────────────────────────────────────

async function sendWithBearer(
	host: PublicationHostRecord,
	cmd: Command,
	token: string,
): Promise<AgentResponse> {
	try {
		return await agentRequest(host, cmd.request, token);
	} catch (error) {
		// A transport failure says nothing about who answers next time: re-prove first.
		provenPairings.delete(host.name);
		throw error;
	}
}

async function bearerRefused(host: PublicationHostRecord): Promise<never> {
	await provePairing(host); // throws pairing_mismatch / unreachable — the bearer is not re-sent
	provenPairings.delete(host.name);
	console.error(
		`[publication_host] host '${host.name}' proved the pairing but rejected the engine bearer (HTTP 401)`,
	);
	throw hostError('publication_host.auth', host.name, {
		message: `publication host '${host.name}' rejected the engine bearer`,
	});
}

/** A 2xx body this engine cannot read → `failed` (unreadable_body), minted by wire.ts. */
function unreadable(host: PublicationHostRecord, commandName: string, status: number): DedaloError {
	console.error(
		`[publication_host] host '${host.name}' answered ${commandName} (HTTP ${status}) with a body this engine cannot read`,
	);
	return engineFailure(host.name, 'unreadable_body', {
		message: `publication host '${host.name}': ${commandName} answered ${status} with a body this engine cannot read`,
		coordinates: { command: commandName, agent_status: status },
	});
}

async function bearerCall(
	host: PublicationHostRecord,
	cmd: Command,
	token: string,
): Promise<Answer> {
	const res = await sendWithBearer(host, cmd, token);
	if (res.status === 401) return await bearerRefused(host);
	if (res.status < 200 || res.status > 299)
		throw agentResponseError(host.name, res.status, res.text);
	return { status: res.status, body: parseJson(res.text) };
}

async function readCall(host: PublicationHostRecord, cmd: Command): Promise<Answer> {
	return bearerCall(host, cmd, await tokenForRead(host));
}

/** Mutations: a live proof on every call, whatever the cache says (Review Focus 1). */
async function mutateCall(host: PublicationHostRecord, cmd: Command): Promise<Answer> {
	return bearerCall(host, cmd, await provePairing(host));
}

function expectShape<T>(
	host: PublicationHostRecord,
	commandName: string,
	answer: Answer,
	guard: (value: unknown) => value is T,
): T {
	if (!guard(answer.body)) throw unreadable(host, commandName, answer.status);
	return answer.body;
}

// ── shape guards (the agent is another deployable: its answers are checked, not trusted) ─

function isNullableString(value: unknown): value is string | null {
	return value === null || typeof value === 'string';
}

function isNullableBoolean(value: unknown): value is boolean | null {
	return value === null || typeof value === 'boolean';
}

function isNullableCount(value: unknown): value is number | null {
	return value === null || Number.isSafeInteger(value);
}

function isStringList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isProbeHead(value: Record<string, unknown>): boolean {
	return (
		MEDIA_MODES.has(String(value.mode)) &&
		isNullableString(value.root) &&
		typeof value.present === 'boolean' &&
		isStringList(value.problems)
	);
}

/** The tree facts: read-only, `pub/` readable, the marker count. */
function isProbeTail(value: Record<string, unknown>): boolean {
	return (
		isNullableBoolean(value.read_only) &&
		isNullableBoolean(value.pub_readable) &&
		isNullableBoolean(value.publication_dir) &&
		isNullableBoolean(value.own_filesystem) &&
		isNullableCount(value.pub_markers)
	);
}

/** The web server's access: whether its account passes, and which account. */
function isProbeWebAccess(value: Record<string, unknown>): boolean {
	return isNullableBoolean(value.web_traversable) && isNullableString(value.web_account);
}

export function isMediaProbe(value: unknown): value is MediaProbe {
	return isJsonObject(value) && isProbeHead(value) && isProbeTail(value) && isProbeWebAccess(value);
}

function isApiSlot(value: unknown): boolean {
	return isJsonObject(value) && isNullableString(value.current) && isNullableString(value.previous);
}

function isApis(value: unknown): boolean {
	return isJsonObject(value) && isApiSlot(value.v1) && isApiSlot(value.v2);
}

/** The two shapes a host can serve, in report order (AgentStatus.served_apis). */
const SERVED_API_SHAPES: readonly (readonly AgentApi[])[] = Object.freeze([
	Object.freeze(['v1', 'v2'] as const),
	Object.freeze(['v2'] as const),
]);

/** `served_apis`: exactly `['v1','v2']` or `['v2']` — v2 is always served, order fixed. */
export function isServedApis(value: unknown): value is readonly AgentApi[] {
	return (
		Array.isArray(value) &&
		SERVED_API_SHAPES.some(
			(shape) => shape.length === value.length && shape.every((api, i) => value[i] === api),
		)
	);
}

function isManagedMap(value: Record<string, unknown>): boolean {
	return (
		isNullableString(value.hash) &&
		isNullableString(value.host_hash) &&
		Number.isSafeInteger(value.contributions) &&
		Number.isSafeInteger(value.invalid) &&
		isNullableString(value.refused)
	);
}

/** `rules.map`: absent (an older agent), null (apache), {managed:false}, or the managed shape. */
export function isRulesMap(value: unknown): value is AgentRulesMap | undefined {
	if (value === undefined || value === null) return true;
	if (!isJsonObject(value)) return false;
	if (value.managed === false) return true;
	return value.managed === true && isManagedMap(value);
}

function isRules(value: unknown): boolean {
	return (
		isJsonObject(value) &&
		typeof value.server === 'string' &&
		isNullableString(value.hash) &&
		isRulesMap(value.map)
	);
}

function isDisk(value: unknown): boolean {
	return isJsonObject(value) && Number.isSafeInteger(value.state_root_free_bytes);
}

function isStatusIdentity(value: Record<string, unknown>): boolean {
	return (
		typeof value.agent_version === 'string' &&
		typeof value.bun_version === 'string' &&
		typeof value.platform === 'string' &&
		typeof value.instance_fingerprint === 'string'
	);
}

function isStatusState(value: Record<string, unknown>): boolean {
	return (
		isApis(value.apis) &&
		isServedApis(value.served_apis) &&
		isRules(value.rules) &&
		isMediaProbe(value.media) &&
		isDisk(value.disk)
	);
}

export function isAgentStatus(value: unknown): value is AgentStatus {
	return isJsonObject(value) && isStatusIdentity(value) && isStatusState(value);
}

function isInstallResult(value: unknown): value is InstallResult {
	return (
		isJsonObject(value) &&
		APIS.has(String(value.api)) &&
		isNullableString(value.from) &&
		typeof value.to === 'string' &&
		typeof value.reused === 'boolean' &&
		value.health === 'ok'
	);
}

function isRulesApplied(value: unknown): value is { hash: string; reloaded: true } {
	return isJsonObject(value) && typeof value.hash === 'string' && value.reloaded === true;
}

function isMapApplied(value: unknown): value is RulesMapApplied {
	return (
		isJsonObject(value) &&
		typeof value.hash === 'string' &&
		isSha256Hex(value.host_hash) &&
		isPositiveCount(value.contributions) &&
		value.reloaded === true
	);
}

function isSha256Hex(value: unknown): value is string {
	return typeof value === 'string' && SHA256_HEX.test(value);
}

function isPositiveCount(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 1;
}

function isSwap(value: unknown): value is { from: string; to: string } {
	return isJsonObject(value) && typeof value.from === 'string' && typeof value.to === 'string';
}

// ── the §6 commands ──────────────────────────────────────────────────────────────────

export async function hostStatus(name: string): Promise<AgentStatus> {
	const host = requireHost(name);
	const answer = await readCall(host, command('status', 'GET', '/v1/status'));
	const status = expectShape(host, 'status', answer, isAgentStatus);
	if (!publicationHostFingerprintMatches(host.fingerprint, status.instance_fingerprint)) {
		throw pairingRefused(
			host,
			'its status body names another fingerprint than the one its /health proved',
		);
	}
	return status;
}

export async function hostMediaProbe(name: string): Promise<MediaProbe> {
	const host = requireHost(name);
	const answer = await readCall(host, command('media.probe', 'GET', '/v1/media/probe'));
	return expectShape(host, 'media.probe', answer, isMediaProbe);
}

export async function hostApplyRules(
	name: string,
	req: RulesApplyInput,
	actor: string,
): Promise<{ hash: string; reloaded: true }> {
	assertRulesRequest(name, req, actor);
	const host = requireHost(name);
	const answer = await mutateCall(
		host,
		command('rules.apply', 'POST', '/v1/rules/apply', {
			headers: { 'content-type': 'application/json', [AGENT_ACTOR_HEADER]: actor },
			body: JSON.stringify({ server: req.server, text: req.text, hash: req.hash }),
			timeoutMs: AGENT_TIMEOUTS_MS.rules,
		}),
	);
	const applied = expectShape(host, 'rules.apply', answer, isRulesApplied);
	if (applied.hash !== req.hash) throw unreadable(host, 'rules.apply', answer.status);
	return { hash: applied.hash, reloaded: true };
}

/**
 * rules.map: THIS instance's contribution to the host-wide nginx http{} map (the agent writes
 * its contribution; root's renderer merges, configtests and reloads). The answer must name the
 * hash that was sent, or it is unreadable — never an OK.
 */
export async function hostApplyRulesMap(
	name: string,
	req: RulesMapInput,
	actor: string,
): Promise<RulesMapApplied> {
	assertMapRequest(name, req, actor);
	const host = requireHost(name);
	const answer = await mutateCall(
		host,
		command('rules.map', 'POST', '/v1/rules/map', {
			headers: { 'content-type': 'application/json', [AGENT_ACTOR_HEADER]: actor },
			body: JSON.stringify({ text: req.text, hash: req.hash }),
			timeoutMs: AGENT_TIMEOUTS_MS.rules_map,
		}),
	);
	const applied = expectShape(host, 'rules.map', answer, isMapApplied);
	if (applied.hash !== req.hash) throw unreadable(host, 'rules.map', answer.status);
	return {
		hash: applied.hash,
		host_hash: applied.host_hash,
		contributions: applied.contributions,
		reloaded: true,
	};
}

export async function hostInstallRelease(
	name: string,
	api: AgentApi,
	releaseId: string,
	sha256: string,
	body: ReadableStream<Uint8Array>,
	actor: string,
): Promise<InstallResult> {
	assertInstallRequest(name, api, releaseId, sha256, actor);
	const host = requireHost(name);
	const answer = await mutateCall(
		host,
		command('release.install', 'POST', `/v1/releases/${api}`, {
			headers: {
				'content-type': 'application/gzip',
				'x-release-id': releaseId,
				'x-bundle-sha256': sha256,
				[AGENT_ACTOR_HEADER]: actor,
			},
			body,
			timeoutMs: AGENT_TIMEOUTS_MS.install,
		}),
	);
	const result = expectShape(host, 'release.install', answer, isInstallResult);
	if (result.api !== api || result.to !== releaseId)
		throw unreadable(host, 'release.install', answer.status);
	return result;
}

export async function hostRollbackRelease(
	name: string,
	api: AgentApi,
	actor: string,
	/** The release the operator saw serving: the agent refuses when another one serves now. */
	from: string | null = null,
): Promise<{ from: string; to: string }> {
	assertApi(name, 'release.rollback', api);
	assertActor(name, 'release.rollback', actor);
	if (from !== null) assertReleaseId(name, 'release.rollback', from);
	const host = requireHost(name);
	const answer = await mutateCall(
		host,
		command('release.rollback', 'POST', `/v1/releases/${api}/rollback`, {
			headers: {
				[AGENT_ACTOR_HEADER]: actor,
				...(from === null ? {} : { 'x-current-release': from }),
			},
			timeoutMs: AGENT_TIMEOUTS_MS.rollback,
		}),
	);
	const swap = expectShape(host, 'release.rollback', answer, isSwap);
	return { from: swap.from, to: swap.to };
}

// ── copy-mode media mutations (spec §6, phase 5): put / delete / mark ─────────────────
// The agent re-checks everything (copy mode, its path grammar + realpath confinement, the
// sha256 and size of the bytes it received, and that `pub/<key>` exists before a put
// lands). These checks only keep a request this engine could not mean off the wire.

export interface MediaPutFile {
	/** Media-root relative ('/'-separated) — the agent's path. */
	path: string;
	sha256: string;
	size: number;
	body: ReadableStream<Uint8Array>;
}

const MEDIA_FILE_PATH = '/v1/media/file';
const MEDIA_PATH_SHAPE = AGENT_QUERY_GRAMMAR[MEDIA_FILE_PATH]?.path;
/** The agent's MARKER_KEY (its grammar.ts): what media.mark takes. */
const MEDIA_MARKER_KEY = /^[a-z0-9]+_[0-9]+$/;

/** A key the agent can hold a `pub/<key>` marker for (media.mark refuses any other). */
export function isAgentMarkerKey(key: string): boolean {
	return MEDIA_MARKER_KEY.test(key);
}

function isMediaPath(path: unknown): path is string {
	return typeof path === 'string' && MEDIA_PATH_SHAPE?.test(path) === true;
}

function assertPutRequest(name: string, file: MediaPutFile, actor: string): void {
	assertActor(name, 'media.put', actor);
	if (!isMediaPath(file.path))
		throw refuse(name, 'media.put', 'the path is not a safe relative media path');
	if (!SHA256_HEX.test(file.sha256))
		throw refuse(name, 'media.put', 'the sha256 must be 64 lowercase hex');
	if (!Number.isSafeInteger(file.size) || file.size < 0)
		throw refuse(name, 'media.put', 'the size must be a non-negative integer');
}

/** The put refused before the bearer request: the caller's stream is cancelled, never left open. */
async function cancelled<T>(body: ReadableStream<Uint8Array>, check: () => T): Promise<T> {
	try {
		return check();
	} catch (error) {
		await body.cancel().catch(() => undefined);
		throw error;
	}
}

function isPutResult(value: unknown): value is { path: string; sha256: string } {
	return isJsonObject(value) && typeof value.path === 'string' && typeof value.sha256 === 'string';
}

/** One path the agent could not delete (its copy.ts noteDeleteFailure): an errno code or `escapes_root`. */
export interface MediaDeleteFailure {
	path: string;
	error: string;
}

/** What every media.delete batch answered, merged: per-path failures are DATA, never a throw. */
export interface MediaDeleteResult {
	deleted: string[];
	absent: string[];
	failed: MediaDeleteFailure[];
}

function isDeleteFailure(value: unknown): value is MediaDeleteFailure {
	return isJsonObject(value) && typeof value.path === 'string' && typeof value.error === 'string';
}

function isDeleteResult(value: unknown): value is MediaDeleteResult {
	return (
		isJsonObject(value) &&
		isStringList(value.deleted) &&
		isStringList(value.absent) &&
		Array.isArray(value.failed) &&
		value.failed.every(isDeleteFailure)
	);
}

function isMarkResult(value: unknown): value is { key: string; published: boolean } {
	return (
		isJsonObject(value) && typeof value.key === 'string' && typeof value.published === 'boolean'
	);
}

/** media.put: the file lands on the agent only while its `pub/<key>` marker exists there. */
export async function hostMediaPut(name: string, file: MediaPutFile, actor: string): Promise<void> {
	const host = await cancelled(file.body, () => {
		assertPutRequest(name, file, actor);
		return requireHost(name);
	});
	// A call that fails before (or while) sending — the live /health proof of an unreachable
	// agent above all — must not leave the caller's stream (an open file) to the GC.
	const answer = await mutateCall(
		host,
		command('media.put', 'PUT', MEDIA_FILE_PATH, {
			query: { path: file.path },
			headers: {
				'content-type': 'application/octet-stream',
				'x-sha256': file.sha256,
				'x-size': String(file.size),
				[AGENT_ACTOR_HEADER]: actor,
			},
			body: file.body,
			timeoutMs: mediaPutDeadlineMs(file.size),
		}),
	).catch(async (error: unknown) => {
		await file.body.cancel().catch(() => undefined);
		throw error;
	});
	const landed = expectShape(host, 'media.put', answer, isPutResult);
	if (landed.path !== file.path || landed.sha256 !== file.sha256)
		throw unreadable(host, 'media.put', answer.status);
}

function mediaPost(commandName: string, path: string, body: unknown, actor: string): Command {
	return command(commandName, 'POST', path, {
		headers: { 'content-type': 'application/json', [AGENT_ACTOR_HEADER]: actor },
		body: JSON.stringify(body),
		timeoutMs: AGENT_TIMEOUTS_MS.media,
	});
}

/**
 * media.delete, MEDIA_DELETE_BATCH paths per request. Absent paths are not an error
 * (idempotent). A path the agent could not delete (EACCES, a read-only subtree, an
 * escapes_root refusal) is DATA in `failed`, never a throw: every later batch is still
 * sent, and the caller keeps those paths pending (verified deletion never trusts this).
 */
export async function hostMediaDelete(
	name: string,
	paths: readonly string[],
	actor: string,
): Promise<MediaDeleteResult> {
	assertActor(name, 'media.delete', actor);
	if (!paths.every(isMediaPath))
		throw refuse(name, 'media.delete', 'a path is not a safe relative media path');
	const merged: MediaDeleteResult = { deleted: [], absent: [], failed: [] };
	if (paths.length === 0) return merged;
	const host = requireHost(name);
	for (let start = 0; start < paths.length; start += MEDIA_DELETE_BATCH) {
		const batch = paths.slice(start, start + MEDIA_DELETE_BATCH);
		const answer = await mutateCall(
			host,
			mediaPost('media.delete', '/v1/media/delete', { paths: batch }, actor),
		);
		const result = expectShape(host, 'media.delete', answer, isDeleteResult);
		merged.deleted.push(...result.deleted);
		merged.absent.push(...result.absent);
		merged.failed.push(...result.failed);
	}
	return merged;
}

/** media.mark: writes (true) or removes (false) the agent's `pub/<key>` marker. */
export async function hostMediaMark(
	name: string,
	key: string,
	published: boolean,
	actor: string,
): Promise<void> {
	assertActor(name, 'media.mark', actor);
	if (!MEDIA_MARKER_KEY.test(key)) throw refuse(name, 'media.mark', 'the key is not a marker key');
	if (typeof published !== 'boolean')
		throw refuse(name, 'media.mark', 'published must be a boolean');
	const host = requireHost(name);
	const answer = await mutateCall(
		host,
		mediaPost('media.mark', '/v1/media/mark', { key, published }, actor),
	);
	const marked = expectShape(host, 'media.mark', answer, isMarkResult);
	if (marked.key !== key || marked.published !== published)
		throw unreadable(host, 'media.mark', answer.status);
}

// ── media.manifest (copy mode): GET /v1/media/manifest?cursor=<c>&limit=<n>&markers=0 ────
// → {entries:{path,size,sha256}[], irregular:string[] (every page), markers:[], next}. ALWAYS
// asked with `markers=0`: the `pub/` markers are never on a manifest page — a first page that
// carried every marker outgrew the 16 MiB response cap past ~0.8–1M published records, and the
// host never converged again (RCX-210, RCY-355). They page through media.markers below. Any
// `markers` key a page carries is ignored. SHAPE validation here; the semantic checks (safe
// relpaths, sha256 hex, marker grammar, irregular disjoint from entries) live in media_copy.ts
// toManifestView, beside the grammar. `irregular` is REQUIRED on every page: a parser that
// dropped it would hide a planted link or dotfile from reconcile and from deletion
// verification.

export interface MediaManifestEntry {
	path: string;
	size: number;
	sha256: string;
}
export interface MediaManifestPage {
	entries: MediaManifestEntry[];
	irregular: string[];
	next: string | null;
}
/** One media.markers page: `pub/` keys, sorted; `next` = the last key when more follow. */
export interface MediaMarkersPage {
	markers: string[];
	next: string | null;
}
/** The files of a manifest walk (the markers walk is separate: collectMediaMarkers). */
export interface MediaFileManifest {
	entries: MediaManifestEntry[];
	irregular: string[];
}
export interface MediaManifest {
	entries: MediaManifestEntry[];
	irregular: string[];
	markers: string[];
}

export const MEDIA_MANIFEST_PAGE_LIMIT = 1000;
/**
 * One manifest page, worst case: MEDIA_MANIFEST_PAGE_LIMIT entries + irregular paths together
 * (the agent's `limit` counts both), each path ≤ 1024 bytes JSON-escaped to ≤ 6 bytes a byte
 * (≈ 6.2 KB an entry with its sha and size), plus the unaddressable sample (≤ 100 such names):
 * ≈ 7 MB. Never a marker — they page through media.markers.
 */
const MEDIA_MANIFEST_MAX_BYTES = 16 * 1024 * 1024;
/** Keys a media.markers page asks for: the agent's MANIFEST_MAX_LIMIT. */
export const MEDIA_MARKERS_PAGE_LIMIT = 5000;
/** One markers page: 5000 keys of a few tens of bytes (`<tipo>_<section_id>`) — far under this. */
const MEDIA_MARKERS_MAX_BYTES = 4 * 1024 * 1024;
const MARKERS_PATH = '/v1/media/markers';
const MANIFEST_PATH = '/v1/media/manifest';
const MANIFEST_CURSOR = AGENT_QUERY_GRAMMAR[MANIFEST_PATH]?.cursor;
/** What a pure parse (no host in hand: a test, the collector) names in the log coordinates. */
const UNNAMED_HOST = '<media.manifest>';

function manifestFailure(hostName: string, detail: string): DedaloError {
	return engineFailure(hostName, 'unreadable_body', {
		message: `publication host '${hostName}': media.manifest: ${detail}`,
		coordinates: { command: 'media.manifest' },
	});
}

function isManifestEntry(value: unknown): value is MediaManifestEntry {
	return (
		isJsonObject(value) &&
		typeof value.path === 'string' &&
		typeof value.size === 'number' &&
		typeof value.sha256 === 'string'
	);
}

/** null = the last page; undefined = not a cursor this door can send back (a missing key included). */
function manifestNext(next: unknown): string | null | undefined {
	if (next === null) return null;
	return typeof next === 'string' && MANIFEST_CURSOR?.test(next) === true ? next : undefined;
}

function manifestShapeOk(page: Record<string, unknown>): boolean {
	return (
		Array.isArray(page.entries) &&
		page.entries.every(isManifestEntry) &&
		isStringList(page.irregular)
	);
}

/** One wire page → typed page. A `markers` key is ignored: markers come from media.markers only. */
export function parseMediaManifestPage(
	body: unknown,
	hostName: string = UNNAMED_HOST,
): MediaManifestPage {
	const page = isJsonObject(body) && manifestShapeOk(body) ? body : null;
	const next = manifestNext(page?.next);
	if (page === null || next === undefined) {
		throw manifestFailure(hostName, 'the page is not {entries, irregular, next}');
	}
	return {
		entries: page.entries as MediaManifestEntry[],
		irregular: page.irregular as string[],
		next,
	};
}

/**
 * The ceilings of one manifest walk (RCX-077). The manifest is held in the WORK server's
 * heap and an agent is not trusted to end it (PUBLICATION_HOST_SPEC §2.6: a compromised
 * publication host must not compromise the work host) — so the walk stops, typed, past any
 * of: `maxEntries` entries + irregular paths, `maxChars` path + checksum characters in all,
 * or `maxPages` pages (an agent paging empty pages with fresh cursors holds no entries but
 * never ends). An honest agent's non-last page lists exactly the asked limit, so
 * pages ≤ ⌈entries / limit⌉ + 1.
 */
export interface MediaManifestBounds {
	readonly maxEntries: number;
	readonly maxChars: number;
	readonly maxPages: number;
}

/** The operator ceilings a walk's bounds derive from (the `config.ops` keys). */
export interface MediaManifestCeilings {
	readonly mediaManifestMaxEntries: number;
	readonly mediaManifestMaxChars: number;
}

/**
 * The operator's ceilings (DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_ENTRIES / _MAX_CHARS) as
 * walk bounds. `ceilings` defaults to `config.ops`; a gate passes its own so it proves the
 * derivation without reading the host's settings.
 */
export function mediaManifestBounds(
	ceilings: MediaManifestCeilings = config.ops,
): MediaManifestBounds {
	const maxEntries = ceilings.mediaManifestMaxEntries;
	return {
		maxEntries,
		maxChars: ceilings.mediaManifestMaxChars,
		maxPages: Math.ceil(maxEntries / MEDIA_MANIFEST_PAGE_LIMIT) + 1,
	};
}

interface ManifestTally {
	pages: number;
	entries: number;
	chars: number;
}

/** The first ceiling the tally is past, or null. */
function overBound(tally: ManifestTally, bounds: MediaManifestBounds): string | null {
	if (tally.pages > bounds.maxPages) return `more than ${bounds.maxPages} pages`;
	// RCZ-188: the operator key is named — both walks (media.manifest AND media.markers) are bounded by it.
	if (tally.entries > bounds.maxEntries)
		return `more than ${bounds.maxEntries} entries (DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_ENTRIES)`;
	if (tally.chars > bounds.maxChars)
		return `more than ${bounds.maxChars} path characters (DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_CHARS)`;
	return null;
}

/** Count one page in; past a ceiling → publication_host.failed naming the bound. */
function tallyPage(
	tally: ManifestTally,
	page: MediaManifestPage,
	bounds: MediaManifestBounds,
	hostName: string,
): void {
	tally.pages += 1;
	tally.entries += page.entries.length + page.irregular.length;
	for (const entry of page.entries) tally.chars += entry.path.length + entry.sha256.length;
	for (const path of page.irregular) tally.chars += path.length;
	const over = overBound(tally, bounds);
	if (over !== null)
		throw manifestFailure(hostName, `the manifest holds ${over} — not read further`);
}

/**
 * Walks the pages, handing each to `onPage` (true = stop here). A repeated cursor is
 * refused (a looping agent never hangs a reconcile), and so is a walk past its bounds.
 */
export async function walkMediaManifest(
	fetchPage: (cursor: string | null) => Promise<MediaManifestPage>,
	onPage: (page: MediaManifestPage) => boolean,
	hostName: string = UNNAMED_HOST,
	bounds: MediaManifestBounds = mediaManifestBounds(),
): Promise<void> {
	const tally: ManifestTally = { pages: 0, entries: 0, chars: 0 };
	const seen = new Set<string>();
	let page = await fetchPage(null);
	tallyPage(tally, page, bounds, hostName);
	while (!onPage(page) && page.next !== null) {
		if (seen.has(page.next))
			throw manifestFailure(hostName, `cursor ${JSON.stringify(page.next)} repeated`);
		seen.add(page.next);
		page = await fetchPage(page.next);
		tallyPage(tally, page, bounds, hostName);
	}
}

/** Appends `items` to `into` element by element (no spread — see collectMediaManifest). */
function appendAll<T>(into: T[], items: readonly T[]): void {
	for (const item of items) into.push(item);
}

/** Follows `next` to the end, within the walk's bounds: the FILES (markers: collectMediaMarkers). */
export async function collectMediaManifest(
	fetchPage: (cursor: string | null) => Promise<MediaManifestPage>,
	hostName: string = UNNAMED_HOST,
	bounds: MediaManifestBounds = mediaManifestBounds(),
): Promise<MediaFileManifest> {
	const manifest: MediaFileManifest = { entries: [], irregular: [] };
	await walkMediaManifest(
		fetchPage,
		(page) => {
			// a LOOP, never push(...page.x): a spread is one call argument per element,
			// and a page within an operator's raised bounds can pass Bun's argument
			// limit (~1M) — a RangeError instead of the walk's typed refusal
			appendAll(manifest.entries, page.entries);
			appendAll(manifest.irregular, page.irregular);
			return false;
		},
		hostName,
		bounds,
	);
	return manifest;
}

/** Every manifest page is asked `markers=0`: the markers never ride a manifest page (RCX-210). */
function manifestCommand(cursor: string | null, limit = MEDIA_MANIFEST_PAGE_LIMIT): Command {
	const query: Record<string, string> = { limit: String(limit), markers: '0' };
	if (cursor !== null) query.cursor = cursor;
	return command('media.manifest', 'GET', MANIFEST_PATH, {
		query,
		maxResponseBytes: MEDIA_MANIFEST_MAX_BYTES,
	});
}

function markersCommand(cursor: string | null): Command {
	const query: Record<string, string> = { limit: String(MEDIA_MARKERS_PAGE_LIMIT) };
	if (cursor !== null) query.cursor = cursor;
	return command('media.markers', 'GET', MARKERS_PATH, {
		query,
		maxResponseBytes: MEDIA_MARKERS_MAX_BYTES,
	});
}

// ── media.markers (copy mode): GET /v1/media/markers?cursor=<key>&limit=<n> ──────────────
// → {markers: string[] (sorted keys), next: <the page's last key> | null}. Paged by key, so
// one response stays bounded whatever the published-record count (RCX-210). The walk is held
// to the same operator ceilings as the manifest (a count, characters, pages) and refuses a
// cursor that does not ADVANCE (repeated or earlier: keys are sorted, so an honest agent's
// cursor only grows) — a compromised publication host can neither loop a reconcile nor fill
// the work server's memory. Marker GRAMMAR is media_copy.ts's check (toManifestView).

function markersFailure(hostName: string, detail: string): DedaloError {
	return engineFailure(hostName, 'unreadable_body', {
		message: `publication host '${hostName}': media.markers: ${detail}`,
		coordinates: { command: 'media.markers' },
	});
}

const MARKERS_CURSOR = AGENT_QUERY_GRAMMAR[MARKERS_PATH]?.cursor;

/** null = the last page; undefined = not a key this door can send back (a missing key included). */
function markersNext(next: unknown): string | null | undefined {
	if (next === null) return null;
	return typeof next === 'string' && MARKERS_CURSOR?.test(next) === true ? next : undefined;
}

/** One wire page → typed page: `markers` a string list; `next` null or a key this door can send back. */
export function parseMediaMarkersPage(
	body: unknown,
	hostName: string = UNNAMED_HOST,
): MediaMarkersPage {
	const page = isJsonObject(body) && isStringList(body.markers) ? body : null;
	const next = markersNext(page?.next);
	if (page === null || next === undefined) {
		throw markersFailure(hostName, 'the page is not {markers, next}');
	}
	return { markers: page.markers as string[], next };
}

/**
 * The operator ceilings as the markers walk's bounds: the count, the characters, ⌈count / page⌉ + 1
 * pages. RCZ-188: the SAME two keys as the files walk (one pub/ marker per published record counts
 * against DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_ENTRIES), and hostMediaManifest holds BOTH lists at
 * once — a copy round's memory is markers + files, each up to the ceilings.
 */
export function mediaMarkersBounds(
	ceilings: MediaManifestCeilings = config.ops,
): MediaManifestBounds {
	const maxEntries = ceilings.mediaManifestMaxEntries;
	return {
		maxEntries,
		maxChars: ceilings.mediaManifestMaxChars,
		maxPages: Math.ceil(maxEntries / MEDIA_MARKERS_PAGE_LIMIT) + 1,
	};
}

/** Count one markers page in; past a ceiling → publication_host.failed naming the bound. */
function tallyMarkersPage(
	tally: ManifestTally,
	page: MediaMarkersPage,
	bounds: MediaManifestBounds,
	hostName: string,
): void {
	tally.pages += 1;
	tally.entries += page.markers.length;
	for (const key of page.markers) tally.chars += key.length;
	const over = overBound(tally, bounds);
	if (over !== null) throw markersFailure(hostName, `the markers hold ${over} — not read further`);
}

/** The next cursor must come strictly AFTER the last one (sorted keys): else the walk is refused. */
function assertAdvances(previous: string | null, next: string, hostName: string): void {
	if (previous !== null && next <= previous) {
		throw markersFailure(
			hostName,
			`cursor ${JSON.stringify(next)} does not advance past ${JSON.stringify(previous)} (repeated or earlier)`,
		);
	}
}

/** Every `pub/` marker the agent holds, page by page, within the walk's bounds. */
export async function collectMediaMarkers(
	fetchPage: (cursor: string | null) => Promise<MediaMarkersPage>,
	hostName: string = UNNAMED_HOST,
	bounds: MediaManifestBounds = mediaMarkersBounds(),
): Promise<string[]> {
	const tally: ManifestTally = { pages: 0, entries: 0, chars: 0 };
	const markers: string[] = [];
	let cursor: string | null = null;
	for (;;) {
		const page = await fetchPage(cursor);
		tallyMarkersPage(tally, page, bounds, hostName);
		appendAll(markers, page.markers);
		if (page.next === null) return markers;
		assertAdvances(cursor, page.next, hostName);
		cursor = page.next;
	}
}

function markersPages(host: ReturnType<typeof requireHost>) {
	return async (cursor: string | null): Promise<MediaMarkersPage> => {
		const answer = await readCall(host, markersCommand(cursor));
		return parseMediaMarkersPage(answer.body, host.name);
	};
}

/**
 * The agent's mirrored `pub/` markers ONLY, paged through media.markers — never a manifest
 * page, never the file list. A READ, like hostMediaManifest.
 */
export async function hostMediaMarkers(name: string): Promise<string[]> {
	const host = requireHost(name);
	return collectMediaMarkers(markersPages(host), host.name);
}

function manifestPages(host: ReturnType<typeof requireHost>) {
	return async (cursor: string | null): Promise<MediaManifestPage> => {
		const answer = await readCall(host, manifestCommand(cursor));
		return parseMediaManifestPage(answer.body, host.name);
	};
}

/**
 * The agent's full media manifest (copy mode only — the agent refuses otherwise): its
 * markers (media.markers, paged), then its files (media.manifest, paged, markers=0). A READ:
 * it rides the cached pairing proof like status (E6), every page through the one door.
 */
export async function hostMediaManifest(name: string): Promise<MediaManifest> {
	const host = requireHost(name);
	const markers = await collectMediaMarkers(markersPages(host), host.name);
	const files = await collectMediaManifest(manifestPages(host), host.name);
	return { entries: files.entries, irregular: files.irregular, markers };
}

/**
 * Whether the agent's manifest lists `path` — paged only until it is found (RCX-077: the
 * panel probe asked this of the WHOLE manifest, held in memory, to test one path).
 * `bounds` defaults to the operator's; a gate narrows them to reach a bound in a few pages.
 */
export async function hostMediaManifestHolds(
	name: string,
	path: string,
	bounds: MediaManifestBounds = mediaManifestBounds(),
): Promise<boolean> {
	const host = requireHost(name);
	let held = false;
	await walkMediaManifest(
		manifestPages(host),
		(page) => {
			held = page.entries.some((entry) => entry.path === path);
			return held;
		},
		host.name,
		bounds,
	);
	return held;
}
