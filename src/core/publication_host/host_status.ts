/**
 * PUBLICATION-HOST PANEL STATUS, PURE. Turns what the engine knows about ONE host into
 * the fixed check list and the panel row the `publication_hosts` widget serves:
 * the registry record, which secret files exist, the outcome of `hostStatus`, the
 * expected rule hash (rules.ts), the engine version and the work system's Bun pin. No I/O, no clock, no config:
 * the widget gathers, this file decides. Spec: engineering/PUBLICATION_HOST_SPEC.md
 * §2.3 (pairing), §3 (API lockstep), §5 (media modes), §6 (status).
 *
 * THE CONTRACT WITH THE WIDGET. HostStatusInput is defined here and the widget builds it
 * exactly; buildHostPanelRow is the ONLY row builder. The widget never derives
 * `pairing_proved`, `apis` or `rules.reported` itself: a status body whose fingerprint is
 * not the registry's would then read as proved.
 *
 * VOCABULARY is update_code's StatusCheck (src/core/update/status.ts): ok / warn /
 * blocked / unknown, and `detail` is a FACT (a code, a version, a count), never a
 * sentence. The client owns the wording.
 *
 * (!) SECRETS NEVER ENTER. The input carries presence booleans and a refusal REASON
 * (secretPresenceOutcome), not tokens or PEM; a
 * failed `hostStatus` contributes its error CODE only (statusOutcomeFromError), and the
 * agent's prose (`media.problems`) is never copied into a check or a row. The agent's
 * free strings that DO surface (agent_version, bun_version, API release ids, the rules hash) cross only
 * when they match their shape; otherwise the check reads `malformed` and the row null.
 * Even so the client renders every `detail` as text, never HTML.
 *
 * (!) AN UNPROVED AGENT SAYS NOTHING. When the pairing fails (`pairing_mismatch`,
 * `auth`) or the status body's fingerprint is not the registry's, the pairing check is
 * BLOCKED and every agent-derived check reads `unknown`: a body from an unproved peer
 * is not evidence. The row's reported hash and API versions are null for the same reason.
 */

import { DedaloError } from '../errors/dedalo_error.ts';
import type { ErrorCode } from '../errors/registry.ts';
import type { StatusCheck } from '../update/status.ts';
import { AGENT_RELEASE_ID, type AgentStatus, type MediaProbe } from './agent_client.ts';
import { publicationHostFingerprintMatches } from './pairing.ts';
import type { PublicationHostRecord, RegistryError } from './registry.ts';
import { releaseKindOfId } from './release_id.ts';
import type { ExpectedRulesOutcome, NginxMapPanel } from './rules.ts';
import type { HostRuntime } from './runtime.ts';
import type { SecretPresenceOutcome } from './secrets.ts';
import { AGENT_ANSWER_CODES, LOCAL_STAGE } from './wire.ts';

/** ONE state vocabulary with update_code's readiness lines. */
export type CheckState = StatusCheck['state'];

/** Every row carries exactly these checks, in this order (the client renders by id). */
export const HOST_CHECK_IDS = Object.freeze([
	'registry',
	'secrets',
	'reachable',
	'pairing',
	'agent_version',
	'bun_version',
	'media_mode',
	'media_mount',
	'media_read_only',
	'media_web_traversable',
	'rules_hash',
	'api_v1',
	'api_v2',
] as const);

export type HostCheckId = (typeof HOST_CHECK_IDS)[number];

/**
 * Checks a widget DECORATOR appends after the fixed list — never part of buildHostChecks:
 * `nginx_map` (withNginxMapCheck below, on a row whose proved status names an nginx host
 * serving media: the map's expected hash is the engine's config, which this pure file never
 * reads — the widget computes the panel with rules.ts nginxMapPanel and hands it here),
 * `media_copy` (media_copy_status.ts withMediaCopyCheck, phase 5, not on every row) and
 * `public_gate` (attachProbe below, phase 6, on every row) — the last two from the runtime file.
 */
export const DECORATOR_CHECK_IDS = Object.freeze([
	'nginx_map',
	'media_copy',
	'public_gate',
] as const);

export type DecoratorCheckId = (typeof DECORATOR_CHECK_IDS)[number];

export interface HostCheck {
	id: HostCheckId | DecoratorCheckId;
	state: CheckState;
	detail?: string;
}

/**
 * What `hostStatus(name)` produced: the body, or the typed code it failed with. `local`:
 * the failure was minted before anything was dialled (wire.ts LOCAL_STAGE) — it says
 * nothing about the agent, so it never reads reachable ok or pairing ok.
 */
export type StatusOutcome =
	| { ok: true; status: AgentStatus }
	| {
			ok: false;
			code: ErrorCode;
			local?: true;
			/**
			 * The ENGINE's own finding about why nothing answered (engine_group.ts: this process
			 * lacks the group of the agent's socket) — a sentence of ours, never the agent's.
			 */
			cause?: string;
	  };

export interface HostStatusInput {
	record: PublicationHostRecord;
	/** secretPresenceOutcome(name): presence of a USABLE secret plus why one was refused.
	 * A refusal is blocked with its reason, never read as plain absence. */
	secrets: SecretPresenceOutcome;
	status: StatusOutcome;
	/** expectedRulesOutcome(record, body) when `status` is ok; null otherwise. */
	expected: ExpectedRulesOutcome | null;
	/** DEDALO_VERSION (src/core/update/version.ts), NEVER the tagged DEDALO_ENGINE_VERSION:
	 * each API release `<version>_<digest7>` must be the engine release's twin (spec §3). */
	engineVersion: string;
	/**
	 * The WORK system's pinned Bun: its `.bun-version`, which the widget reads through
	 * code_restore.ts `bunPinOf(projectRoot)` (trimmed; null when absent or empty — this
	 * tree pins none). The host's runtime must be this exact version: the engine and
	 * the agent share Bun-coupled behaviour (Bun.sql, Bun.serve), so a drift is red.
	 */
	bunPin: string | null;
	/**
	 * THIS work system's own marker store (core/media/protection.ts markerStoreFacts), read once
	 * per panel: what a SHARED host must be seeing, since it reads this very store through its
	 * mount. Without it "the host sees no marker" cannot be told from "nothing was published".
	 */
	workStore: WorkMarkerStore;
}

/**
 * The work system's `<media>/.publication`: `present` — the directory is there (it is from the
 * first login: the auth markers live in it); `markers` — the regular files of `pub/` (0 when
 * `pub/` is not there yet; null when it is there and could not be listed).
 */
export interface WorkMarkerStore {
	present: boolean;
	markers: number | null;
}

export interface HostPanelRow {
	name: string;
	address_label: string;
	public_url: string | null;
	checks: HostCheck[];
	rules: { expected: string | null; reported: string | null };
	/** Bun side by side: the work system's pin vs the host's running Bun (shaped, else null). */
	bun: { expected: string | null; reported: string | null };
	apis: Record<'v1' | 'v2', { current: string | null; previous: string | null }>;
	/** The proved status's `served_apis` (['v1','v2'] or ['v2']); null when no status was proved. */
	served_apis: ('v1' | 'v2')[] | null;
	token_present: boolean;
	bundle_present: boolean;
	pairing_proved: boolean;
}

/**
 * How each failed `hostStatus` reads on the two transport checks. EVERY
 * `publication_host.*` code is listed (the test enumerates the error registry), so a
 * new code is a decision here, never a silent `unknown`. A code outside the family
 * (an engine bug) reads `unknown` on both.
 *  - unconfigured: nothing was dialled (missing secret), so neither is known;
 *  - registry_invalid: nothing was dialled (the registry could not be read), so neither
 *    is known;
 *  - unreachable / timeout: no answer, pairing never reached;
 *  - pairing_mismatch / auth: the agent answered and the proof FAILED;
 *  - rejected / failed / busy: the bearer request was answered after the proof (the
 *    first two from wire.ts AGENT_ANSWER_CODES: only wire.ts spells them).
 * Those `ok`s hold only for an ANSWER: a failure minted before any dial (`local` — the
 * local token-vs-registry pairing check, the registry lock's `busy`) reads `unknown`
 * instead (failureState), never ok.
 */
export const REACHABLE_ON_FAILURE: ReadonlyMap<string, CheckState> = new Map<string, CheckState>([
	['publication_host.unconfigured', 'unknown'],
	['publication_host.registry_invalid', 'unknown'],
	['publication_host.unreachable', 'blocked'],
	['publication_host.timeout', 'blocked'],
	['publication_host.pairing_mismatch', 'ok'],
	['publication_host.auth', 'ok'],
	...AGENT_ANSWER_CODES.map((code) => [code, 'ok'] as const),
	['publication_host.busy', 'ok'],
]);

export const PAIRING_ON_FAILURE: ReadonlyMap<string, CheckState> = new Map<string, CheckState>([
	['publication_host.unconfigured', 'unknown'],
	['publication_host.registry_invalid', 'unknown'],
	['publication_host.unreachable', 'unknown'],
	['publication_host.timeout', 'unknown'],
	['publication_host.pairing_mismatch', 'blocked'],
	['publication_host.auth', 'blocked'],
	...AGENT_ANSWER_CODES.map((code) => [code, 'ok'] as const),
	['publication_host.busy', 'ok'],
]);

type MediaMode = MediaProbe['mode'];

/** `shared` must be mounted read-only (it is the WORK host's tree); `copy` must be
 * writable (the agent is its only writer). `none` is decided before this is read. */
const WANT_READ_ONLY: ReadonlyMap<MediaMode, boolean> = new Map<MediaMode, boolean>([
	['shared', true],
	['copy', false],
]);

const UNAVAILABLE = 'status_unavailable';

/** An agent-supplied string that is not the expected shape: the check names this, and the
 * value itself never reaches a check or the row (agent text is not a fact until shaped). */
const MALFORMED = 'malformed';
/** Bounded semver-like: digits, dots, an optional short pre-release/build tail. */
const AGENT_VERSION = /^\d{1,6}(\.\d{1,6}){1,3}([-+][0-9A-Za-z.-]{1,32})?$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
/** A Bun.version: `x.y.z` plus an optional bounded tail (`-canary.20+abc1234`). */
const BUN_VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}([-+][0-9A-Za-z.+-]{1,64})?$/;

/** A release id only when it is one, of either kind (release_id.ts); null otherwise. */
function releaseId(value: string | null): string | null {
	return value !== null && AGENT_RELEASE_ID.test(value) ? value : null;
}

function check(id: HostCheckId, state: CheckState, detail?: string): HostCheck {
	return detail === undefined ? { id, state } : { id, state, detail };
}

function unavailable(id: HostCheckId): HostCheck {
	return check(id, 'unknown', UNAVAILABLE);
}

/** The panel's loud line for a registry file that cannot be trusted (never "no hosts"). */
export function registryInvalidCheck(reason: RegistryError['reason']): HostCheck {
	return check('registry', 'blocked', reason);
}

/** A failed `hostStatus` as a code. Only the code crosses: an error MESSAGE may carry
 * agent prose, and agent prose is log-only. */
export function statusOutcomeFromError(thrown: unknown): StatusOutcome {
	if (!(thrown instanceof DedaloError)) return { ok: false, code: 'internal.unexpected' };
	return thrown.coordinates?.stage === LOCAL_STAGE
		? { ok: false, code: thrown.code, local: true }
		: { ok: false, code: thrown.code };
}

/** A failure minted before any dial can never read `ok` on an agent check. */
function failureState(
	table: ReadonlyMap<string, CheckState>,
	code: string,
	local: boolean,
): CheckState {
	const state = table.get(code) ?? 'unknown';
	return local && state === 'ok' ? 'unknown' : state;
}

/** The status body, only when its fingerprint is the registry's. */
function trustedStatus(record: PublicationHostRecord, outcome: StatusOutcome): AgentStatus | null {
	if (!outcome.ok) return null;
	return publicationHostFingerprintMatches(record.fingerprint, outcome.status.instance_fingerprint)
		? outcome.status
		: null;
}

function missingSecrets(
	record: PublicationHostRecord,
	secrets: HostStatusInput['secrets'],
): string[] {
	const missing: string[] = [];
	if (!secrets.token_present) missing.push('token');
	if (record.address.kind === 'tls' && !secrets.bundle_present) missing.push('engine_bundle');
	return missing;
}

function secretsCheck(
	record: PublicationHostRecord,
	secrets: HostStatusInput['secrets'],
): HostCheck {
	if (secrets.refused !== null) return check('secrets', 'blocked', secrets.refused);
	const missing = missingSecrets(record, secrets);
	return missing.length === 0
		? check('secrets', 'ok')
		: check('secrets', 'blocked', missing.join(','));
}

function reachableCheck(outcome: StatusOutcome): HostCheck {
	if (outcome.ok) return check('reachable', 'ok');
	return check(
		'reachable',
		failureState(REACHABLE_ON_FAILURE, outcome.code, outcome.local === true),
		outcome.cause === undefined ? outcome.code : `${outcome.code}: ${outcome.cause}`,
	);
}

function pairingCheck(record: PublicationHostRecord, outcome: StatusOutcome): HostCheck {
	if (!outcome.ok) {
		return check(
			'pairing',
			failureState(PAIRING_ON_FAILURE, outcome.code, outcome.local === true),
			outcome.code,
		);
	}
	return trustedStatus(record, outcome) === null
		? check('pairing', 'blocked', 'status_fingerprint')
		: check('pairing', 'ok');
}

function agentVersionCheck(status: AgentStatus | null): HostCheck {
	return status === null
		? unavailable('agent_version')
		: AGENT_VERSION.test(status.agent_version)
			? check('agent_version', 'ok', status.agent_version)
			: check('agent_version', 'warn', MALFORMED);
}

/**
 * The host's running Bun vs the work system's pin. EXACT equality (the work system's
 * own boot warns on any drift from its pin — server.ts echoRuntimeVersion): equal → ok,
 * different → blocked (red) with `<reported> != <pin>`. Unknown when the agent is
 * unproved/unreachable, reported nothing, or this tree pins no Bun (nothing to compare).
 */
function bunVersionCheck(status: AgentStatus | null, pin: string | null): HostCheck {
	if (status === null) return unavailable('bun_version');
	const reported = status.bun_version;
	if (reported === '') return check('bun_version', 'unknown', 'not_reported');
	if (!BUN_VERSION.test(reported)) return check('bun_version', 'blocked', MALFORMED);
	if (pin === null) return check('bun_version', 'unknown', 'unpinned');
	return reported === pin
		? check('bun_version', 'ok', reported)
		: check('bun_version', 'blocked', `${reported} != ${pin}`);
}

/** `shared` and `copy` both serve media (phase 5 built the copy target: the media_copy
 * reconcile keeps a copy host converged); `none` serves none — a warning. */
function mediaModeCheck(status: AgentStatus | null): HostCheck {
	if (status === null) return unavailable('media_mode');
	const { mode } = status.media;
	return check('media_mode', mode === 'none' ? 'warn' : 'ok', mode);
}

/** The Media mount detail of a shared host that reads its marker store and finds no marker — and the work system has none either. */
export const NOTHING_PUBLISHED_YET = 'nothing_published_yet';

/**
 * WHY a shared host that must be seeing the work system's store does not (the suffix of the
 * blocked detail), from the agent's `own_filesystem`: the media root is on its parent's device —
 * NOTHING IS MOUNTED there (the export is not mounted and the agent reads the empty mountpoint,
 * or, on one machine, `media.root` is not the work system's media directory); it is a filesystem
 * of its own — something IS mounted, and it is not this work system's media (another export);
 * or the agent could not tell.
 */
export const MOUNT_CAUSES = Object.freeze({
	notMounted: 'root_not_a_mount',
	otherMount: 'mount_without_the_store',
	unknown: 'mount_unknown',
} as const);

function mountCause(media: MediaProbe): string {
	if (media.own_filesystem === null) return MOUNT_CAUSES.unknown;
	return media.own_filesystem ? MOUNT_CAUSES.otherMount : MOUNT_CAUSES.notMounted;
}

/**
 * What the host fails to see of the work system's store, or null: `no_markers_of_<n>` — the
 * work system has published n records and the host counts none; `store_not_seen` — nothing is
 * published yet, but the work system's `.publication` is there and the host's root has none.
 */
function unseenStore(media: MediaProbe, work: WorkMarkerStore): string | null {
	if (work.markers !== null && work.markers > 0) return `no_markers_of_${work.markers}`;
	return work.present && media.publication_dir === false ? 'store_not_seen' : null;
}

/**
 * A shared host that lists its store and counts NO marker (review febefad040 F3). That is what
 * a host nothing was published to answers — and exactly what an unmounted export answers (the
 * mountpoint directory stays there, empty: `pub/` ENOENT, zero markers), and a wrong
 * `media.root`. The agent cannot tell which; the work system can, because the store is its own:
 *   - it sees what the host must be seeing and the host does not → BLOCKED, with what is missing
 *     and why (`no_markers_of_12:root_not_a_mount`): every published file answers 404;
 *   - its own `pub/` could not be listed → UNKNOWN (`work_store_unreadable`): "nothing
 *     published" is not something this work system can say;
 *   - it has published nothing AND the host sees nothing → OK `nothing_published_yet`. Only that.
 */
function emptyStoreCheck(media: MediaProbe, work: WorkMarkerStore): HostCheck {
	const unseen = unseenStore(media, work);
	if (unseen !== null) return check('media_mount', 'blocked', `${unseen}:${mountCause(media)}`);
	if (work.markers === null) return check('media_mount', 'unknown', 'work_store_unreadable');
	return check('media_mount', 'ok', NOTHING_PUBLISHED_YET);
}

/**
 * A shared host's marker store (`.publication/pub`, written by this work system's diffusion and
 * by nothing else: engineering/MEDIA_PROTECTION.md). Markers counted: OK with the count. None:
 * emptyStoreCheck — never a bare `0`, and never OK on the host's word alone. Blocked
 * `pub_unreadable` is a store that IS there and the agent cannot list (C7 campaign 2026-11-30:
 * every fresh host showed it for a `pub/` that did not exist yet).
 */
function publishedMarkersCheck(media: MediaProbe, work: WorkMarkerStore): HostCheck {
	if (media.mode !== 'shared') return check('media_mount', 'ok', 'present');
	if (media.pub_readable !== true) return check('media_mount', 'blocked', 'pub_unreadable');
	if (media.pub_markers === 0) return emptyStoreCheck(media, work);
	return check('media_mount', 'ok', String(media.pub_markers));
}

function mediaMountCheck(status: AgentStatus | null, work: WorkMarkerStore): HostCheck {
	if (status === null) return unavailable('media_mount');
	const { media } = status;
	if (media.mode === 'none') return check('media_mount', 'ok', 'none');
	return media.present
		? publishedMarkersCheck(media, work)
		: check('media_mount', 'blocked', 'absent');
}

function mediaReadOnlyCheck(status: AgentStatus | null): HostCheck {
	if (status === null) return unavailable('media_read_only');
	const { media } = status;
	if (media.mode === 'none') return check('media_read_only', 'ok', 'none');
	if (media.read_only === null) return check('media_read_only', 'unknown', 'unmeasured');
	const state = media.read_only === WANT_READ_ONLY.get(media.mode) ? 'ok' : 'blocked';
	return check('media_read_only', state, media.read_only ? 'read_only' : 'writable');
}

/**
 * Can the WEB SERVER traverse the tree (agent `web_traversable`, T0-6: every dir root →
 * `.publication/pub` grants o+x)? COPY mode: the agent mints and owns those levels, so a dark
 * one (no o+x) means the Rule B `-f` marker stat fails for the web user and EVERY published
 * file 404s while the agent itself reads fine — blocked, never healthy. SHARED mode: the
 * export is the work host's, read-only, and the web user may legitimately reach it as its
 * owner or group, or by an access list (mode bits for others are not the whole story, and the
 * unprivileged agent can read nothing else) — unknown `unverified_owner_group`, never a hard
 * block; attachProbe turns it ok once the public gate proves it (provenByPublicGate). Unmeasured (root absent: media_mount already
 * blocks) is unknown, never assumed.
 */
function mediaWebTraversableCheck(status: AgentStatus | null): HostCheck {
	const id = 'media_web_traversable';
	if (status === null) return unavailable(id);
	const { mode, web_traversable: traversable } = status.media;
	if (mode === 'none') return check(id, 'ok', 'none');
	if (traversable === null) return check(id, 'unknown', 'unmeasured');
	if (traversable) return check(id, 'ok', 'traversable');
	return mode === 'copy'
		? check(id, 'blocked', 'not_web_traversable')
		: check(id, 'unknown', 'unverified_owner_group');
}

function compareRuleHashes(
	reported: string | null,
	expected: Extract<ExpectedRulesOutcome, { ok: true }>,
): HostCheck {
	if (reported === null) return check('rules_hash', 'blocked', 'none');
	if (!SHA256_HEX.test(reported)) return check('rules_hash', 'blocked', MALFORMED);
	if (reported !== expected.hash) return check('rules_hash', 'blocked', 'drift');
	return expected.dropped.length > 0
		? check('rules_hash', 'warn', `dropped:${expected.dropped.join(',')}`)
		: check('rules_hash', 'ok', expected.hash.slice(0, 12));
}

/** Drift is BLOCKED, not a warning: the host runs a gate this engine did not render
 * (an old quality list may still expose a tier that is no longer public). */
function rulesHashCheck(
	status: AgentStatus | null,
	expected: ExpectedRulesOutcome | null,
): HostCheck {
	if (status === null) return unavailable('rules_hash');
	// ONE gate profile for shared AND copy (rules.ts rulesRootFor): a copy host's markers
	// are what make an unpublish a 404 before its files are deleted — never not_applicable.
	if (status.media.mode === 'none') return check('rules_hash', 'ok', 'not_applicable');
	if (expected === null || !expected.ok) {
		return check('rules_hash', 'blocked', expected?.reason ?? 'not_computed');
	}
	return compareRuleHashes(status.rules.hash, expected);
}

/** The detail of an api check (and the lockstep state) for an API the host does not serve. */
export const NOT_SERVED = 'not_served';

/** Lockstep (spec §3): release id `<version>_<digest7>`, version = DEDALO_VERSION. */
function apiCheck(api: 'v1' | 'v2', status: AgentStatus | null, engineVersion: string): HostCheck {
	const id = `api_${api}` as const;
	if (status === null) return unavailable(id);
	// A v2-only site runs no Publication API v1 at all: a neutral fact, never drift
	// (same vocabulary as rules_hash's not_applicable).
	if (!status.served_apis.includes(api)) return check(id, 'ok', NOT_SERVED);
	const { current } = status.apis[api];
	if (current === null) return check(id, 'warn', 'none');
	return heldReleaseCheck(id, current, engineVersion);
}

/** The check of a release the host HOLDS: its shape, its kind, then its version. */
function heldReleaseCheck(id: HostCheckId, current: string, engineVersion: string): HostCheck {
	if (releaseId(current) === null) return check(id, 'warn', MALFORMED);
	// An unreleased build is never "ok": the host serves code no update verified, and says so.
	if (releaseKindOfId(current) === 'unreleased') {
		return check(id, 'warn', `unreleased build ${current}`);
	}
	return current.split('_')[0] === engineVersion
		? check(id, 'ok', current)
		: check(id, 'warn', `${current} != ${engineVersion}`);
}

export function buildHostChecks(input: HostStatusInput): HostCheck[] {
	const { record, secrets, status, expected, engineVersion, bunPin, workStore } = input;
	const trusted = trustedStatus(record, status);
	return [
		check('registry', 'ok', record.paired_at),
		secretsCheck(record, secrets),
		reachableCheck(status),
		pairingCheck(record, status),
		agentVersionCheck(trusted),
		bunVersionCheck(trusted, bunPin),
		mediaModeCheck(trusted),
		mediaMountCheck(trusted, workStore),
		mediaReadOnlyCheck(trusted),
		mediaWebTraversableCheck(trusted),
		rulesHashCheck(trusted, expected),
		apiCheck('v1', trusted, engineVersion),
		apiCheck('v2', trusted, engineVersion),
	];
}

/** `host:port` (an IPv6 host bracketed, `[fd00::1]:8471`, so the port reads apart), or `unix:<socket>`. */
function addressLabel(address: PublicationHostRecord['address']): string {
	if (address.kind !== 'tls') return `unix:${address.socket}`;
	const host = address.host.includes(':') ? `[${address.host}]` : address.host;
	return `${host}:${address.port}`;
}

function apiVersions(status: AgentStatus | null): HostPanelRow['apis'] {
	const pick = (api: 'v1' | 'v2') => ({
		current: releaseId(status?.apis[api].current ?? null),
		previous: releaseId(status?.apis[api].previous ?? null),
	});
	return { v1: pick('v1'), v2: pick('v2') };
}

function expectedHash(
	status: AgentStatus | null,
	expected: ExpectedRulesOutcome | null,
): string | null {
	return status !== null && expected?.ok === true ? expected.hash : null;
}

function reportedBun(status: AgentStatus | null): string | null {
	const version = status?.bun_version ?? null;
	return version !== null && BUN_VERSION.test(version) ? version : null;
}

function reportedHash(status: AgentStatus | null): string | null {
	const hash = status?.rules.hash ?? null;
	return hash !== null && SHA256_HEX.test(hash) ? hash : null;
}

/** THE row builder: the widget serves this row as-is (see header). */
export function buildHostPanelRow(input: HostStatusInput): HostPanelRow {
	const trusted = trustedStatus(input.record, input.status);
	const checks = buildHostChecks(input);
	return {
		name: input.record.name,
		address_label: addressLabel(input.record.address),
		public_url: input.record.public_url,
		checks,
		rules: {
			expected: expectedHash(trusted, input.expected),
			reported: reportedHash(trusted),
		},
		bun: { expected: input.bunPin, reported: reportedBun(trusted) },
		apis: apiVersions(trusted),
		served_apis: trusted === null ? null : [...trusted.served_apis],
		token_present: input.secrets.token_present,
		bundle_present: input.secrets.bundle_present,
		pairing_proved: checks.some((entry) => entry.id === 'pairing' && entry.state === 'ok'),
	};
}

// ── the host-wide nginx media map (provision init §13.4) ────────────────────

export const NGINX_MAP_CHECK_ID = 'nginx_map';

/**
 * The map panel (rules.ts nginxMapPanel) as a check, so a host whose map is not loaded is
 * counted like any red line, never only painted red. Same vocabulary as `rules_hash`:
 *  - the agent predates the host map → blocked `agent_outdated`;
 *  - root recorded a refusal for this instance → blocked, the reason (already shaped by
 *    nginxMapPanel: a `map_*` agent reason, else `malformed`);
 *  - a hand-placed map (`managed: false`) → ok `unmanaged` (the operator owns it: not drift);
 *  - nothing of ours loaded → blocked `none`; another hash loaded → blocked `drift`;
 *  - ours loaded → ok, the hash's first 12 characters.
 */
export function nginxMapCheck(map: NginxMapPanel): HostCheck {
	const [state, detail] = nginxMapVerdict(map);
	return { id: NGINX_MAP_CHECK_ID, state, detail };
}

/** nginxMapCheck's state + detail, in the order the list above gives them. */
function nginxMapVerdict(map: NginxMapPanel): [HostCheck['state'], string] {
	if (map.agent_outdated) return ['blocked', 'agent_outdated'];
	if (map.refused !== null) return ['blocked', map.refused];
	if (!map.managed) return ['ok', 'unmanaged'];
	return managedMapVerdict(map);
}

/** A map of ours: none loaded, another one loaded, or ours (its hash's first 12 characters). */
function managedMapVerdict(map: NginxMapPanel): [HostCheck['state'], string] {
	if (map.applied === null) return ['blocked', 'none'];
	if (map.drift || map.expected === null) return ['blocked', 'drift'];
	return ['ok', map.expected.slice(0, 12)];
}

/**
 * The row plus ONE nginx_map check (a previous one replaced) when the map applies (`map`
 * non-null: an nginx host serving media whose pairing was proved); the row as it is otherwise.
 * Pure. Appended right after the fixed list, before the runtime decorators.
 */
export function withNginxMapCheck<R extends Pick<HostPanelRow, 'checks'>>(
	row: R,
	map: NginxMapPanel | null,
): R {
	const checks = row.checks.filter((entry) => entry.id !== NGINX_MAP_CHECK_ID);
	return map === null ? { ...row, checks } : { ...row, checks: [...checks, nginxMapCheck(map)] };
}

// ── phase 6: the public-URL probe (probe.ts) ────────────────────────────────

export const PUBLIC_GATE_CHECK_ID = 'public_gate';

type GateProbe = HostRuntime['probe'];

function statusFact(status: number | null): string {
	return status === null ? 'none' : String(status);
}

/** The two answers as a FACT (`published:200 unpublished:404`); the sentence stays in probe.detail. */
function answersFact(probe: GateProbe): string {
	return `published:${statusFact(probe.published_status)} unpublished:${statusFact(probe.unpublished_status)}`;
}

/**
 * What an unconfigured host answers (C7/C8, every OS: First use on a fresh host ended "Warning …
 * probe paths are not set" — two words for a check nobody had explained, on a host where nothing
 * was published and so nothing COULD be named). Not a fault and not a warning: the check is
 * optional, and this says what it does and how to set it up. Defined HERE (pure) and written by
 * probe.ts validateProbePaths: the panel check and the widget's sentence read this exact text to
 * say "not set up" instead of "unproven" / "Warning".
 */
export const PROBE_NOT_SET_UP =
	'no probe files are chosen for this host yet (this check is optional). It fetches one published and one unpublished media file through the public URL: the web server must serve the first and refuse the second. Once a record with media is published, open Edit settings, press Propose probe files (or name one file of each kind), save, and probe again';

/** never probed / probed with nothing to probe (`not_set_up`) / probed and not proven. */
function unprovenDetail(probe: GateProbe): string {
	if (probe.at === null) return 'never_probed';
	return probe.detail === PROBE_NOT_SET_UP ? 'not_set_up' : 'unproven';
}

function unprovenCheck(probe: GateProbe): HostCheck {
	return { id: PUBLIC_GATE_CHECK_ID, state: 'unknown', detail: unprovenDetail(probe) };
}

/**
 * The panel check for the public-URL probe (phase 6). Failed → blocked; unknown or never
 * probed → unknown; an ok proof older than `maxAgeMs` (or with an unreadable time) → warn.
 * `detail` is a fact (the answers, `stale:<at>`, `never_probed`, `not_set_up`, `unproven`); the probe's
 * own sentence travels in the row's `probe.detail`.
 */
export function publicGateCheck(probe: GateProbe, nowMs: number, maxAgeMs: number): HostCheck {
	if (probe.state === 'failed') {
		return { id: PUBLIC_GATE_CHECK_ID, state: 'blocked', detail: answersFact(probe) };
	}
	if (probe.state === 'unknown' || probe.at === null) return unprovenCheck(probe);
	const age = nowMs - Date.parse(probe.at);
	if (!(age <= maxAgeMs)) {
		return { id: PUBLIC_GATE_CHECK_ID, state: 'warn', detail: `stale:${probe.at}` };
	}
	return { id: PUBLIC_GATE_CHECK_ID, state: 'ok', detail: answersFact(probe) };
}

/**
 * The row plus its last probe verdict as `public_probe` and ONE public_gate check (a
 * previous one is replaced). Pure. NOT `probe`: on a root row that key already carries
 * the registry's probe PATHS for the edit form.
 */
export function attachProbe<R extends Pick<HostPanelRow, 'checks'>>(
	row: R,
	probe: GateProbe,
	nowMs: number,
	maxAgeMs: number,
): R & { public_probe: GateProbe } {
	const gate = publicGateCheck(probe, nowMs, maxAgeMs);
	const checks = row.checks
		.filter((check) => check.id !== PUBLIC_GATE_CHECK_ID)
		.map((check) => provenByPublicGate(check, gate));
	return { ...row, public_probe: probe, checks: [...checks, gate] };
}

/** media_web_traversable's detail once the public gate proved what the mode bits could not show. */
export const PROVEN_BY_PUBLIC_GATE = 'proven_by_public_gate';

/**
 * WHO CAN SAY THE WEB SERVER REACHES A SHARED MEDIA TREE (C8 S1 F1 / C7: the row stayed
 * UNKNOWN `unverified_owner_group` after the access lines the guided install printed for the
 * web server's account were run, while init — asking the kernel AS that account — said it
 * reaches it).
 *
 * The agent cannot: it is an unprivileged, sandboxed account, so it can only read the mode
 * bits for "others" — and an access list (setfacl) or a group membership of the web server's
 * account does not show in them. Two things can: the guided install (root: it asks the kernel
 * as the web server's account, item account.media_web_access, on every run), and the WEB SERVER
 * ITSELF — a published file served through the public URL was stat'ed and opened by it, through
 * every directory of this very tree. So a fresh, ok public-gate proof turns the shared-mode
 * `unknown unverified_owner_group` into `ok proven_by_public_gate`: evidence from the kernel,
 * by the identity in question. Nothing else is touched — a COPY host's `blocked` stays (there
 * the bits are the agent's own and exact), a stale or failed proof proves nothing, and until a
 * record is published the row stays unknown, with a note that says why and what proves it.
 */
function provenByPublicGate(check: HostCheck, gate: HostCheck): HostCheck {
	const unverified =
		check.id === 'media_web_traversable' && check.detail === 'unverified_owner_group';
	return unverified && gate.state === 'ok'
		? { ...check, state: 'ok', detail: PROVEN_BY_PUBLIC_GATE }
		: check;
}
