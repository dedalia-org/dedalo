/**
 * publication_hosts widget — the work engine's view of its publication hosts, and the
 * things the panel may do to one (engineering/PUBLICATION_HOST_SPEC.md §2, §5, §6).
 *
 * WHAT IT READS. The registry (`core/publication_host/registry.ts`) lists the hosts; for
 * each one the panel asks the agent for its `status` through `agent_client.ts`, which
 * proves the pairing on the unauthenticated `/health` BEFORE it sends the bearer. The row
 * itself is built by `host_status.ts` (buildHostPanelRow), never here: that is where a
 * status body whose fingerprint is not the registry's is refused as evidence, so an
 * unproved agent contributes no version, no hash and no expectation to its row.
 *
 * WHAT IT NEVER CARRIES. The token, the client key, the bundle PEM. A row says only
 * `token_present` / `bundle_present` / `pairing_proved`. A failed agent call contributes
 * its registered error CODE (statusOutcomeFromError), never its message, details or cause:
 * those may hold agent prose, and agent prose is log-only (phase-3 decision E7).
 *
 * WHO SEES WHAT. Any global admin may read the panel (E10). Root's rows add the agent
 * address and the edit-form fields (`qualities`, `probe`) and the payload names the
 * registry path; another admin's rows carry none of that topology. A non-root read still
 * asks each agent for its read-only `status` (no actor, no mutation): the panel's checks
 * are the point of the panel (WC-2026-10-03-publication-hosts-widget records it).
 *
 * ONE HOST NEVER BLANKS THE PANEL. Secrets are read with `secretPresenceOutcome`, which
 * never throws a SecretError: a refused secret (a widened mode, a foreign owner, a
 * malformed bundle) arrives as `refused` and is passed to buildHostPanelRow UNCHANGED —
 * Task 6 blocks that host's `secrets` check with the reason; the widget patches no check.
 * A host with a refused or missing required secret is not dialled. An engine error while
 * computing one host's expectation reads as "not computed". The others render.
 *
 * A REGISTRY FAULT IN AN ACTION is the family's typed error (wire.ts `registryError`:
 * `publication_host.busy` for a held lock, `publication_host.registry_invalid` otherwise);
 * the widget never hand-builds a publication_host.* error.
 *
 * A REGISTRY THAT CANNOT BE READ IS LOUD. A corrupt or hand-edited registry file answers
 * `registry.state: 'registry_invalid'` with `hosts: null` — never an empty list, which
 * would tell the operator that no publication host exists while one is serving.
 *
 * EVERY ACTION IS ROOT-ONLY (decision E10, the media_control precedent). The maintenance
 * dispatch only checks `isGlobalAdmin`; a profile admin must not be able to rewrite a
 * public host's media gate or roll back a public API. The root check runs FIRST, before
 * any module is loaded or any agent is dialled.
 *
 * PUBLICATION API LOCKSTEP (phase 4). `push_apis` (root) runs THE reconciler
 * (core/publication_host/api_reconcile.ts) as an apply round; `get_value` adds
 * `api_lockstep` — the LAST round's verdict, never a hash of the tree on a panel load —
 * and `runtime_invalid`: the runtime results file is read ONCE per get_value
 * (panel_runtime.ts), and a corrupt one degrades to that reason, never a 500. Phases 5/6
 * decorate the rows from the SAME runtime map, in the fixed order
 * rows → withMediaCopyCheck → attachProbe, then api_lockstep from the final rows.
 *
 * MEDIA COPY (phase 5). `get_value` appends each row's `media_copy` check from the SAME
 * runtime map (media_copy_status.ts withMediaCopyCheck: blocked for a deletion unverified
 * past one period or a failed round, n/a hosts holding nothing carry none);
 * `reconcile_media_copy` (root) applies the registered `media_copy` reconcile to one host.
 *
 * PUBLIC-URL PROBE (phase 6). `get_value` attaches each row's last `probe` and ONE
 * `public_gate` check (host_status.ts attachProbe) from the SAME runtime map;
 * `probe_public` (root) probes one host now; `apply_rules` probes right after a
 * successful apply and answers the verdict as the extension key `probe`.
 *
 * THE HOST-WIDE NGINX MAP (provision init §13.4). `apply_rules` on an nginx host pushes the
 * engine's http{} map (`rules.map`) BEFORE the media include — the include uses the map's
 * variables, so a map failure stops the apply before the include is sent. An agent whose status
 * has no `rules.map` predates the host map and is refused (update the agent); `managed: false`
 * (the operator places the map by hand) skips the map. Each row carries `nginx_map`
 * (rules.ts nginxMapPanel: expected, applied, host hash, contribution count, managed, drift)
 * and, when it is non-null, the `nginx_map` CHECK (host_status.ts withNginxMapCheck).
 *
 * THE PUBLIC API ADDRESSES (clarity plan P4, 2026-11-29). Each row carries `public_api`: EVERY
 * address `provision init`'s last screen fetches for that host (the agent's public_urls.ts, through
 * publication_api.ts publicationApiDocs — the same paths, from the paired panel draft or the
 * defaults) — so the operator never guesses a path. Gate:
 * test/unit/publication_host_final_urls_native.test.ts (panel row == init's list).
 *
 * Hosts are ADDED by the pairing path (core/publication_host/pair_flow.ts): the CLI
 * `scripts/publication_host_pair.ts` on the work host, or — two machines — the panel's
 * `pair_package` (publication_host_setup.ts: root only, a sealed package that must complete a
 * draft this panel created, its address taken from inside the package and proved live). The
 * panel otherwise edits `public_url` / `qualities` / `probe` and removes a host; it never
 * takes a typed address or a loose credential. `get_value` adds root's drafts
 * (`drafts_state`, `drafts`).
 *
 * TESTABILITY: the widget is built by `createPublicationHostsWidget(loadDeps)`. Production
 * passes `loadDefaultDeps` (the real modules, dynamically imported like media_control's);
 * test/unit/publication_host_widget_native.test.ts passes recording fakes for every I/O
 * dependency and the real pure Task 6 functions.
 */

import { trimChars } from '../../../config/linear_text.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { reportDegraded } from '../../errors/swallow.ts';
import { emit } from '../../log/emit.ts';
import {
	AGENT_RELEASE_ID,
	type AgentStatus,
	type MediaProbe,
	type RulesMapApplied,
	type RulesMapInput,
} from '../../publication_host/agent_client.ts';
import type {
	ApiLockstepPanel,
	ApiReconcileReport,
	ReconcileApisFn,
} from '../../publication_host/api_reconcile.ts';
import type { DraftsFile } from '../../publication_host/drafts.ts';
import {
	type EngineGroupPorts,
	engineGroupGap,
	engineGroupSentence,
	hostEngineGroupPorts,
} from '../../publication_host/engine_group.ts';
import {
	forgetHostRounds,
	type HostRound,
	type HostRoundKind,
	hostRoundOf,
	runHostRound,
} from '../../publication_host/host_rounds.ts';
import {
	attachProbe,
	type HostPanelRow,
	type HostStatusInput,
	registryInvalidCheck,
	type StatusOutcome,
	type WorkMarkerStore,
	withNginxMapCheck,
} from '../../publication_host/host_status.ts';
import { withMediaCopyCheck } from '../../publication_host/media_copy_status.ts';
import { pairCommand } from '../../publication_host/pair_command.ts';
import type { PanelRuntime } from '../../publication_host/panel_runtime.ts';
import {
	type GateProbe,
	NEVER_PROBED,
	PROBE_MAX_AGE_MS,
	PROBE_NOT_SET_UP,
	type ProbeProposal,
	probeAfterRulesApplied,
	probePublicGate,
	proposeProbePaths,
} from '../../publication_host/probe.ts';
import {
	HOST_NAME,
	isPublicUrlOrigin,
	loadRegistry,
	type PublicationHostRecord,
	RegistryError,
	type RegistryFile,
	registryPath,
	updateRegistry,
	validateProbePath,
	validateQualities,
} from '../../publication_host/registry.ts';
import type {
	ExpectedNginxMap,
	ExpectedRules,
	ExpectedRulesOutcome,
	NginxMapPanel,
} from '../../publication_host/rules.ts';
import type { HostRuntime } from '../../publication_host/runtime.ts';
import { pairingKey } from '../../publication_host/same_pairing.ts';
// BY NAME, never a namespace: publication_host_door_tripwire allows only the door to load
// the TLS material (readHostTls); a namespace / whole-module import() would count as one.
import {
	removeHostSecrets,
	type SecretPresenceOutcome,
	secretPresenceOutcome,
} from '../../publication_host/secrets.ts';
import { registryError } from '../../publication_host/wire.ts';
import type { ReconcileReport } from '../../reconcile/registry.ts';
import { type Principal, SUPERUSER_ID } from '../../security/permissions.ts';
import { requireDoorSuperuser } from '../../update/door_class.ts';
import type { PublicApiAddress, PublicationApiDocsEntry } from './publication_api.ts';
import {
	createSetupActions,
	draftRows,
	loadDefaultSetupDeps,
	type SetupDepsLoader,
} from './publication_host_setup.ts';
import { failAction, refuseAction, type WidgetModule, type WidgetResponse } from './support.ts';

type ApiName = 'v1' | 'v2';
type RulesServer = ExpectedRules['server'];
type ProbePaths = PublicationHostRecord['probe'];
type HostFieldPatch = Partial<Pick<PublicationHostRecord, 'public_url' | 'qualities' | 'probe'>>;

/** A served row: Task 6's row, plus the edit-form fields for root, minus the address otherwise. */
export type ServedHostRow = Omit<HostPanelRow, 'address_label'> & {
	address_label?: string;
	/**
	 * The host-wide nginx map's state (null: none applies, or no status was obtained). A caller
	 * who is not root gets it WITHOUT the host-wide facts (`host_hash`, `contributions`,
	 * `invalid`: what the other instances on that host contribute) — no topology below root.
	 */
	nginx_map: NginxMapPanel | ReducedNginxMapPanel | null;
	/** Every public address init's last screen fetches for this host; null: no public_url. */
	public_api: PublicApiPanel | null;
	qualities?: string[] | null;
	probe?: ProbePaths;
	/** Root only: the last apply_rules of this process, still running or ended (null: none since boot). */
	rules_apply?: HostRound | null;
	/** Root only: the last rollback_api of this process, read the same way. */
	rollback?: HostRound | null;
};

/** A row's public API addresses, and where their paths come from. */
export interface PublicApiPanel {
	urls: PublicApiAddress[];
	paths_from: PublicationApiDocsEntry['paths_from'];
}

/** The non-root view of the map: this instance's own state only. */
export type ReducedNginxMapPanel = Omit<NginxMapPanel, 'host_hash' | 'contributions' | 'invalid'>;

/** Everything the widget touches outside itself. One object, so a test can replace all of it. */
export interface PublicationHostsDeps {
	registryPath(): string;
	loadRegistry(): RegistryFile;
	updateRegistry(fn: (current: RegistryFile) => RegistryFile): RegistryFile;
	/** Never throws a SecretError: a refused secret is reported as `refused` (Task 1). */
	secretPresenceOutcome(name: string): SecretPresenceOutcome;
	/** Called INSIDE the registry lock by remove_host (never before taking it). */
	removeHostSecrets(name: string): void;
	forgetPairing(name: string): void;
	hostStatus(name: string): Promise<AgentStatus>;
	hostMediaProbe(name: string): Promise<MediaProbe>;
	hostApplyRules(
		name: string,
		req: { server: RulesServer; text: string; hash: string },
		actor: string,
	): Promise<{ hash: string; reloaded: true }>;
	hostRollbackRelease(
		name: string,
		api: ApiName,
		actor: string,
		from: string | null,
	): Promise<{ from: string; to: string }>;
	/** rules.map: this instance's contribution to the host-wide nginx http{} map. */
	hostApplyRulesMap(name: string, req: RulesMapInput, actor: string): Promise<RulesMapApplied>;
	expectedRulesForHost(record: PublicationHostRecord, status: AgentStatus): ExpectedRules;
	/** The map apply_rules pushes, or null (apache, no media, unmanaged, an outdated agent). */
	expectedNginxMap(status: AgentStatus): ExpectedNginxMap | null;
	/** The row's map state (rules.ts), from a status this call obtained. */
	nginxMapPanel(status: AgentStatus): NginxMapPanel | null;
	expectedRulesOutcome(record: PublicationHostRecord, status: AgentStatus): ExpectedRulesOutcome;
	statusOutcomeFromError(error: unknown): StatusOutcome;
	/** The engine's reads of its own groups (engine_group.ts); the host's when absent. */
	engineGroupPorts?: EngineGroupPorts;
	buildHostPanelRow(input: HostStatusInput): HostPanelRow;
	engineQualities(): string[];
	filterPublicQualities(configured: readonly string[]): string[];
	engineVersion(): string;
	/** The work system's pinned Bun (code_restore.ts bunPinOf(projectRoot)); null when unpinned. */
	bunPin(): string | null;
	/**
	 * This work system's own marker store (media/protection.ts markerStoreFacts): what a shared
	 * host must be seeing. Read ONCE per panel, never per row.
	 */
	workMarkerStore(): Promise<WorkMarkerStore>;
	/** THE one runtime read of a get_value (phase 4): a corrupt file → runtime_invalid. */
	loadPanelRuntime(names: readonly string[]): Promise<PanelRuntime>;
	/** Drop what was observed of a host just removed: null, or the sentence naming the file left. */
	forgetHostRuntime(name: string): Promise<string | null>;
	/** The last round's lockstep verdict vs each row — never hashes the tree. */
	buildApiLockstepPanel(
		rows: readonly Pick<HostPanelRow, 'name' | 'pairing_proved' | 'apis' | 'served_apis'>[],
		runtime: Readonly<Record<string, HostRuntime>>,
	): ApiLockstepPanel;
	/** THE Publication API reconciler (push_apis runs it as an apply round). */
	reconcilePublicationApis: ReconcileApisFn;
	/**
	 * How long push_apis / reconcile_media_copy wait for their round before answering
	 * `running` (the round goes on, detached). Below the server's idle timeout, so the
	 * answer always reaches the client.
	 */
	pushAnswerWithinMs(): number;
	/**
	 * THE registered `media_copy` reconcile, APPLY, scoped to ONE host, through the registry
	 * door (runReconcile: the run is recorded in the gauge). Phase 5.
	 */
	mediaCopyRound(name: string): Promise<ReconcileReport>;
	/** The panel clock (epoch ms) the media_copy check ages pending deletions against. */
	now(): number;
	/** Phase 6: probe ONE host's gate through its PUBLIC URL now and record runtime.probe. */
	probePublicGate(name: string): Promise<GateProbe>;
	/** Two probe files the validation accepts today, from a bounded look at the work media tree. */
	proposeProbePaths(record: PublicationHostRecord): Promise<ProbeProposal>;
	/** Phase 6: the same, after apply_rules — never throws (an `unknown` verdict instead). */
	probeAfterRulesApplied(name: string): Promise<GateProbe>;
	/** Every host's public API addresses (publication_api.ts publicationApiDocs over the drafts). */
	publicApiDocs(registry: RegistryFile): PublicationApiDocsEntry[];
}

export type DepsLoader = () => Promise<PublicationHostsDeps>;

type BoundAction = (
	options: Record<string, unknown>,
	principal: Principal,
	loadDeps: DepsLoader,
) => Promise<WidgetResponse>;

/** The production dependencies: the real modules, imported on first use. */
export async function loadDefaultDeps(): Promise<PublicationHostsDeps> {
	const client = await import('../../publication_host/agent_client.ts');
	const rules = await import('../../publication_host/rules.ts');
	const status = await import('../../publication_host/host_status.ts');
	const protection = await import('../../media/protection.ts');
	// The data version's string, not DEDALO_ENGINE_VERSION: release ids are `<data version>_<digest7>`
	// (Task 6 lockstep); the prerelease tag would put every API check at warn.
	const { DEDALO_DATA_VERSION, formatVersion } = await import('../../update/version.ts');
	const lockstep = await import('../../publication_host/api_reconcile.ts');
	const { loadPanelRuntime } = await import('../../publication_host/panel_runtime.ts');
	// lazy:cold loaded when an operator opens the hosts panel, never at boot
	const { forgetHostRuntime, loadRuntime } = await import('../../publication_host/runtime.ts');
	const { config } = await import('../../../config/config.ts');
	// This widget reads the pin through code_restore.ts `bunPinOf` (the update panel's
	// restore-point reader), never its own parse. Other `.bun-version` readers exist
	// (server.ts boot warning, update/status.ts readLiveBunPin) — no single-reader claim.
	const { bunPinOf } = await import('../../update/code_restore.ts');
	const { projectRoot } = await import('../../../config/env.ts');
	const apiDocs = await import('./publication_api.ts');
	const { loadDrafts } = await import('../../publication_host/drafts.ts');
	return {
		registryPath,
		loadRegistry,
		updateRegistry,
		secretPresenceOutcome,
		removeHostSecrets,
		forgetPairing: client.forgetPairing,
		hostStatus: client.hostStatus,
		hostMediaProbe: client.hostMediaProbe,
		hostApplyRules: client.hostApplyRules,
		hostRollbackRelease: client.hostRollbackRelease,
		hostApplyRulesMap: client.hostApplyRulesMap,
		expectedRulesForHost: rules.expectedRulesForHost,
		expectedNginxMap: rules.expectedNginxMap,
		nginxMapPanel: rules.nginxMapPanel,
		expectedRulesOutcome: rules.expectedRulesOutcome,
		statusOutcomeFromError: status.statusOutcomeFromError,
		buildHostPanelRow: status.buildHostPanelRow,
		engineQualities: protection.getPublicQualities,
		filterPublicQualities: protection.filterPublicQualities,
		engineVersion: () => formatVersion(DEDALO_DATA_VERSION),
		bunPin: () => bunPinOf(projectRoot),
		workMarkerStore: () => protection.markerStoreFacts(),
		loadPanelRuntime: (names) => loadPanelRuntime(() => loadRuntime(names)),
		forgetHostRuntime,
		buildApiLockstepPanel: lockstep.buildApiLockstepPanel,
		reconcilePublicationApis: (opts) => lockstep.reconcilePublicationApis(opts),
		pushAnswerWithinMs: () => pushAnswerWithinMs(config.ops.idleTimeoutSeconds),
		mediaCopyRound: runMediaCopyReconcileFor,
		now: () => Date.now(),
		probePublicGate: (name) => probePublicGate(name),
		proposeProbePaths: (record) => proposeProbePaths(record),
		probeAfterRulesApplied: (name) => probeAfterRulesApplied(name),
		publicApiDocs: (registry) =>
			apiDocs.publicationApiDocs(registry, draftsOrUnreadable(loadDrafts)),
	};
}

/**
 * The drafts refine the API paths only (publication_api.ts loadPublicationApiDocs). An
 * unreadable store is null — `paths_from: 'drafts_unreadable'` on every host (P2-22) — never
 * an empty store, which would read as "no draft is paired" and present defaults as a fact.
 */
function draftsOrUnreadable(loadDrafts: () => DraftsFile): DraftsFile['drafts'] | null {
	try {
		return loadDrafts().drafts;
	} catch (error) {
		reportDegraded('publication_hosts', 'drafts_unreadable', error);
		return null;
	}
}

/**
 * The media_copy reconcile for one host, APPLY, through the registry door. The catalog is
 * imported lazily (it reaches the diffusion facade by its own dynamic import — core never
 * imports src/diffusion statically).
 */
async function runMediaCopyReconcileFor(name: string): Promise<ReconcileReport> {
	const { registerAllReconciles } = await import('../../reconcile/catalog.ts');
	const { runReconcile } = await import('../../reconcile/registry.ts');
	await registerAllReconciles();
	return (await runReconcile('media_copy', { apply: true, scope: [name] })).report;
}

/** Never wait longer than this for a push round, even under a generous idle timeout. */
export const PUSH_ANSWER_CAP_MS = 60_000;

/**
 * push_apis's bounded wait: half the server's idle timeout (SERVER_IDLE_TIMEOUT_S, at most
 * 255 s — Bun cuts a silent connection there), never above PUSH_ANSWER_CAP_MS. A first push
 * of a release can build the v2 deps (up to 10 min) and stream to every host (up to 25 min
 * per install): that round outlives any request, so it is answered `running` and finishes
 * detached — its outcome lands in the runtime file each row's last push reads.
 */
export function pushAnswerWithinMs(idleTimeoutSeconds: number): number {
	return Math.min(PUSH_ANSWER_CAP_MS, idleTimeoutSeconds * 500);
}

// ── guards ──────────────────────────────────────────────────────────────────

function hostName(options: Record<string, unknown>): string {
	const name = options.name;
	if (typeof name !== 'string' || !HOST_NAME.test(name)) {
		refuseAction('Error. Invalid publication host name.');
	}
	return name;
}

function apiName(options: Record<string, unknown>): ApiName {
	const api = options.api;
	if (api !== 'v1' && api !== 'v2') refuseAction('Error. Invalid api. Allowed: v1 | v2');
	return api;
}

function refuseUnknownHost(name: string): never {
	refuseAction(
		`Error. No publication host named '${name}' is registered. Hosts are added on the work host, as the user that runs Dédalo (never root): ${pairCommand()} add <name> …`,
		{ host: name },
	);
}

/** A RegistryError becomes the family's typed error (Task 2); anything else passes through. */
function registryFailure(error: unknown): unknown {
	return error instanceof RegistryError ? registryError(error.reason) : error;
}

function readRegistryOrFail(deps: PublicationHostsDeps): RegistryFile {
	try {
		return deps.loadRegistry();
	} catch (error) {
		throw registryFailure(error);
	}
}

/** Load + fn + save under the registry lock. A refusal thrown by `fn` writes nothing. */
function writeRegistry(
	deps: PublicationHostsDeps,
	fn: (current: RegistryFile) => RegistryFile,
): RegistryFile {
	try {
		return deps.updateRegistry(fn);
	} catch (error) {
		throw registryFailure(error);
	}
}

function requireHost(deps: PublicationHostsDeps, name: string): PublicationHostRecord {
	const record = readRegistryOrFail(deps).hosts.find((host) => host.name === name);
	if (record === undefined) refuseUnknownHost(name);
	return record;
}

/** The `X-Dedalo-Actor` value the agent audits. Every action is root-only, so this names root. */
function actorFor(principal: Principal): string {
	return `dedalo_user:${principal.userId}`;
}

/** One log line per mutation. Never a token, a key or a request body. */
function logMutation(action: string, name: string, principal: Principal, detail: string): void {
	console.info(`[publication_hosts] ${action} host=${name} user=${principal.userId} ${detail}`);
}

// ── panel (get_value) ───────────────────────────────────────────────────────

type RegistryRead =
	| { ok: true; file: RegistryFile }
	| { ok: false; reason: RegistryError['reason'] };

function readRegistry(deps: PublicationHostsDeps): RegistryRead {
	try {
		return { ok: true, file: deps.loadRegistry() };
	} catch (error) {
		if (!(error instanceof RegistryError)) throw error;
		// loadRegistry takes no lock, so a read never meets a held one; were it to, the file
		// is busy, not broken: the action family's `publication_host.busy`, never a "repair".
		if (error.reason === 'locked') throw registryFailure(error);
		console.error(`[publication_hosts] registry unusable: ${error.reason}`, error);
		return { ok: false, reason: error.reason };
	}
}

/** `host:port` (an IPv6 host bracketed, `[fd00::1]:8471`, so the port reads apart), or `unix:<socket>`. */
export function addressLabel(address: PublicationHostRecord['address']): string {
	if (address.kind !== 'tls') return `unix:${address.socket}`;
	const host = address.host.includes(':') ? `[${address.host}]` : address.host;
	return `${host}:${address.port}`;
}

/** Dial only a host whose required secrets are present AND accepted (bundle: TLS hosts only). */
function dialable(record: PublicationHostRecord, secrets: SecretPresenceOutcome): boolean {
	if (secrets.refused !== null) {
		console.warn(
			`[publication_hosts] secret refused host=${record.name} reason=${secrets.refused}`,
		);
		return false;
	}
	return secrets.token_present && (record.address.kind !== 'tls' || secrets.bundle_present);
}

function notDialled(): StatusOutcome {
	return { ok: false, code: 'publication_host.unconfigured' };
}

/**
 * An agent on this machine that did not answer: is it because THIS process lacks the group of
 * its socket (engine_group.ts — a Dédalo started before its account joined it)? Then the row
 * says so, with the fix. Only for `unreachable` on a unix socket; anything else is left as it is.
 */
async function withEngineCause(
	socket: string,
	outcome: StatusOutcome & { ok: false },
	deps: PublicationHostsDeps,
): Promise<StatusOutcome> {
	const gap = await engineGroupGap(socket, deps.engineGroupPorts ?? hostEngineGroupPorts);
	return gap === null ? outcome : { ...outcome, cause: engineGroupSentence(gap) };
}

/** The socket to look at: only an `unreachable` agent on this machine (a unix socket). */
function unreachableSocket(record: PublicationHostRecord, outcome: StatusOutcome): string | null {
	if (outcome.ok || outcome.code !== 'publication_host.unreachable') return null;
	return record.address.kind === 'unix' ? record.address.socket : null;
}

/** The agent's status, or the registered CODE of why there is none (Task 6). Never the message. */
async function readStatus(
	record: PublicationHostRecord,
	deps: PublicationHostsDeps,
): Promise<StatusOutcome> {
	const name = record.name;
	try {
		return { ok: true, status: await deps.hostStatus(name) };
	} catch (error) {
		const failed = deps.statusOutcomeFromError(error);
		const socket = unreachableSocket(record, failed);
		// awaited only when there is something to read: every other failure answers as before
		const outcome =
			socket === null || failed.ok ? failed : await withEngineCause(socket, failed, deps);
		console.warn(
			`[publication_hosts] status failed host=${name} code=${outcome.ok ? 'none' : outcome.code}`,
		);
		// an untyped failure is an engine bug: it keeps its stack in the log
		if (!(error instanceof DedaloError)) console.error(error);
		return outcome;
	}
}

/** Task 6's expectation, only from a status this call obtained. An engine bug reads "not computed". */
function readExpected(
	record: PublicationHostRecord,
	status: StatusOutcome,
	deps: PublicationHostsDeps,
): ExpectedRulesOutcome | null {
	if (!status.ok) return null;
	try {
		return deps.expectedRulesOutcome(record, status.status);
	} catch (error) {
		console.error(`[publication_hosts] expected rules failed host=${record.name}`, error);
		return null;
	}
}

/** The row's map state, only from a status this call obtained. An engine bug reads "not computed". */
function readMapPanel(
	record: PublicationHostRecord,
	status: StatusOutcome,
	deps: PublicationHostsDeps,
): NginxMapPanel | null {
	if (!status.ok) return null;
	try {
		return deps.nginxMapPanel(status.status);
	} catch (error) {
		console.error(`[publication_hosts] nginx map state failed host=${record.name}`, error);
		return null;
	}
}

function servedRow(
	row: HostPanelRow,
	record: PublicationHostRecord,
	isRoot: boolean,
	nginxMap: NginxMapPanel | null,
	publicApi: PublicApiPanel | null,
): ServedHostRow {
	if (isRoot)
		return {
			...row,
			nginx_map: nginxMap,
			public_api: publicApi,
			qualities: record.qualities,
			probe: record.probe,
			rules_apply: hostRoundOf('apply_rules', record),
			rollback: hostRoundOf('rollback_api', record),
		};
	const { address_label: _topology, ...reduced } = row;
	return { ...reduced, nginx_map: reducedMap(nginxMap), public_api: publicApi };
}

/** The addresses never blank the panel: a failure to build them shows rows without them. */
function publicApiDocsOrNone(
	deps: PublicationHostsDeps,
	registry: RegistryFile,
): PublicationApiDocsEntry[] {
	try {
		return deps.publicApiDocs(registry);
	} catch (error) {
		console.error('[publication_hosts] public API addresses failed', error);
		return [];
	}
}

/** One host's addresses from the docs entries (null: no public_url, so nothing to fetch). */
export function publicApiPanelOf(
	docs: readonly PublicationApiDocsEntry[],
	name: string,
): PublicApiPanel | null {
	const entry = docs.find((candidate) => candidate.name === name);
	if (entry === undefined || entry.urls.length === 0) return null;
	return { urls: entry.urls, paths_from: entry.paths_from };
}

/** Drops the host-wide facts (other instances on that host) from a non-root row's map. */
function reducedMap(map: NginxMapPanel | null): ReducedNginxMapPanel | null {
	if (map === null) return null;
	const { host_hash: _host, contributions: _count, invalid: _invalid, ...own } = map;
	return own;
}

async function hostRow(
	record: PublicationHostRecord,
	deps: PublicationHostsDeps,
	isRoot: boolean,
	publicApi: PublicApiPanel | null,
	workStore: WorkMarkerStore,
): Promise<ServedHostRow> {
	const secrets = deps.secretPresenceOutcome(record.name);
	const status = dialable(record, secrets) ? await readStatus(record, deps) : notDialled();
	const row = deps.buildHostPanelRow({
		record,
		secrets,
		status,
		expected: readExpected(record, status, deps),
		engineVersion: deps.engineVersion(),
		bunPin: deps.bunPin(),
		workStore,
	});
	// The row builder is host_status.ts's (never patched here); a pairing it did not prove
	// contributes no map state either. The map's state is a CHECK (host_status.ts
	// withNginxMapCheck), so a map not loaded is counted like every other red line.
	const nginxMap = row.pairing_proved ? readMapPanel(record, status, deps) : null;
	return servedRow(withNginxMapCheck(row, nginxMap), record, isRoot, nginxMap, publicApi);
}

/**
 * The work system's marker store never blanks the panel: a read that throws is a store nothing
 * can be said of (`markers: null` — a shared host that sees no marker then reads UNKNOWN, never
 * "nothing published yet").
 */
async function workStoreOrUnknown(deps: PublicationHostsDeps): Promise<WorkMarkerStore> {
	try {
		return await deps.workMarkerStore();
	} catch (error) {
		console.error('[publication_hosts] the work marker store could not be read', error);
		return { present: false, markers: null };
	}
}

/** The host's last public-URL probe from the panel's ONE runtime read, or never probed. */
function rowProbe(panelRuntime: PanelRuntime, name: string): GateProbe {
	return panelRuntime.runtime[name]?.probe ?? { ...NEVER_PROBED };
}

/** The root-only `drafts_state` + `drafts` keys of the payload ({} for anyone else). */
async function draftsPartOf(
	isRoot: boolean,
	loadSetup: SetupDepsLoader | undefined,
	registry: RegistryFile | null,
): Promise<{ drafts_state?: string; drafts?: unknown }> {
	if (!isRoot || loadSetup === undefined) return {};
	const setup = await draftRows(await loadSetup(), registry);
	return { drafts_state: setup.state, drafts: setup.drafts };
}

export async function publicationHostsValue(
	deps: PublicationHostsDeps,
	principal: Principal,
	loadSetup?: SetupDepsLoader,
): Promise<WidgetResponse> {
	const isRoot = principal.userId === SUPERUSER_ID;
	const read = readRegistry(deps);
	// ROOT ONLY: the drafts of "New publication host" (publication_host_setup.ts). Another admin's
	// payload carries no `drafts` key at all (a draft names a future host's address and accounts).
	// Read beside the hosts, not before them: it can wait for a code server.
	const [draftsPart, served] = await Promise.all([
		draftsPartOf(isRoot, loadSetup, read.ok ? read.file : null),
		hostsPartOf(read, deps, isRoot),
	]);
	return {
		data: {
			registry_path: isRoot ? deps.registryPath() : null,
			engine_qualities: deps.engineQualities(),
			is_root: isRoot,
			// the pair command with this installation's own account, Bun and checkout (root only:
			// it names paths of this server)
			pair_command: isRoot ? pairCommand() : null,
			...draftsPart,
			...served,
		},
	};
}

/** The registry's state, its hosts' rows and what they share, for everyone who sees the panel. */
async function hostsPartOf(
	read: ReturnType<typeof readRegistry>,
	deps: PublicationHostsDeps,
	isRoot: boolean,
): Promise<Record<string, unknown>> {
	// ONE runtime read for the whole panel (panel_runtime.ts): a corrupt file is a red
	// `runtime_invalid`, never a 500. Fixed decorator order for phases 5/6:
	// rows → withMediaCopyCheck → attachProbe, each taking panelRuntime.runtime; then
	// api_lockstep from the final rows (the last round's verdict — never a tree hash).
	const panelRuntime = await deps.loadPanelRuntime(
		read.ok ? read.file.hosts.map((host) => host.name) : [],
	);
	if (!read.ok) {
		return {
			runtime_invalid: panelRuntime.runtime_invalid,
			registry: {
				state: 'registry_invalid',
				reason: read.reason,
				check: registryInvalidCheck(read.reason),
			},
			hosts: null,
			api_lockstep: deps.buildApiLockstepPanel([], panelRuntime.runtime),
		};
	}
	const now = deps.now();
	const docs = publicApiDocsOrNone(deps, read.file);
	const workStore = await workStoreOrUnknown(deps);
	const rows = read.file.hosts.map((record) =>
		hostRow(record, deps, isRoot, publicApiPanelOf(docs, record.name), workStore),
	);
	const hosts = (await Promise.all(rows))
		.map((row) => withMediaCopyCheck(row, panelRuntime.runtime, now))
		.map((row) => attachProbe(row, rowProbe(panelRuntime, row.name), now, PROBE_MAX_AGE_MS));
	return {
		runtime_invalid: panelRuntime.runtime_invalid,
		registry: { state: 'ok', reason: null, check: null },
		hosts,
		api_lockstep: deps.buildApiLockstepPanel(hosts, panelRuntime.runtime),
	};
}

// ── field validation (set_host_fields) ──────────────────────────────────────

function parseUrl(value: string): URL | null {
	try {
		return new URL(value);
	} catch {
		return null;
	}
}

const HTTP_SCHEME = /^https?:\/\//i;
const ANY_SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;

/**
 * A public URL AS IT IS TYPED, made a URL the grammar below can judge (C5 F5, C6 S1 F10: a
 * value typed after the form's proposed `https://` reached the server as `https://https://…`
 * and was refused — whatever the client does, the server reads what a person means):
 *   - the surrounding blanks go;
 *   - an http(s) scheme written in front of ANOTHER scheme is the proposed one left there by
 *     the form: the inner one is what was typed (`https://http://x` is `http://x`);
 *   - no scheme at all is https, the default (`www.museum.org`);
 *   - any other scheme is refused BY NAME — never rewritten into https.
 */
export function typedPublicUrl(raw: string): string {
	let text = raw.trim();
	while (HTTP_SCHEME.test(text) && ANY_SCHEME.test(text.replace(HTTP_SCHEME, ''))) {
		text = text.replace(HTTP_SCHEME, '');
	}
	const scheme = ANY_SCHEME.exec(text)?.[1]?.toLowerCase();
	if (scheme === undefined) return `https://${text}`;
	if (scheme !== 'https' && scheme !== 'http') {
		refuseAction(
			`Error. public_url uses the scheme '${scheme}': a public website is https (or http for an http-only site). Type the site's address with or without https://.`,
		);
	}
	return text;
}

/**
 * An http(s) ORIGIN and nothing else: no credentials, path, query or fragment. Stored as
 * `url.origin`, then judged by the registry's own grammar (`isPublicUrlOrigin`, the one
 * saveRegistry applies). https is the default the panel proposes; http is accepted —
 * some intranets serve http only — and the save answers `PUBLIC_URL_HTTP_NOTICE`
 * (§7). Syntax only — the phase-6 probe dials it through the SSRF guard, which is where
 * an address is judged (at fetch time, not at save time).
 */
export function normalizePublicUrl(value: unknown): string | null {
	if (value === null) return null;
	const url = typeof value === 'string' ? parseUrl(typedPublicUrl(value)) : null;
	if (
		url === null ||
		url.href !== `${url.protocol}//${url.host}/` ||
		!isPublicUrlOrigin(url.origin)
	) {
		refuseAction(
			'Error. public_url must be an http(s) origin (https://host[:port], or http://host[:port] for an http-only site), or null.',
		);
	}
	return url.origin;
}

/**
 * The sentence a save of an http public URL adds (§7). Not a refusal: an intranet may
 * serve http only. But a public site that also answers https is better probed — and
 * reached — there; the probe follows one http → https upgrade and says so in its detail.
 */
export const PUBLIC_URL_HTTP_NOTICE =
	'Notice: the public URL is http://. Media is then served unencrypted; if the site also answers https, set the public URL to https://… (keep http only for an http-only intranet).';

/** The http notice for a patch that stores an http public URL; null otherwise. */
export function publicUrlNotice(patch: HostFieldPatch): string | null {
	return typeof patch.public_url === 'string' && patch.public_url.startsWith('http:')
		? PUBLIC_URL_HTTP_NOTICE
		: null;
}

function assertQualityList(value: unknown): asserts value is string[] {
	if (!Array.isArray(value) || value.length === 0 || !value.every((q) => typeof q === 'string')) {
		refuseAction('Error. qualities must be a non-empty list of quality folders, or null.');
	}
}

/**
 * The host's public qualities. `null` = follow the engine's. A list must survive the
 * engine's own public filter WHOLE (a master tier or a malformed folder is refused, by
 * name — never silently dropped), and hold no duplicate.
 */
export function normalizeQualities(
	value: unknown,
	filter: (configured: readonly string[]) => string[],
): string[] | null {
	if (value === null) return null;
	assertQualityList(value);
	const kept = filter(value);
	// Edge `/` runs trimmed linearly (W3 ReDoS lint: the `\/+$` alternative was quadratic).
	const refused = value.filter((quality) => !kept.includes(trimChars(quality, '/')));
	if (refused.length > 0) {
		refuseAction(`Error. Not a public quality: ${refused.join(', ')}.`);
	}
	if (new Set(kept).size !== kept.length) refuseAction('Error. qualities holds a duplicate.');
	return registryField(() => validateQualities(kept), 'Error. qualities: ');
}

/**
 * The registry's OWN field check (registry.ts), run before the locked write: a value the
 * registry would refuse is the operator's input error, never a "corrupt registry"
 * (saveRegistry's invalid_shape would map to publication_host.registry_invalid).
 */
function registryField<T>(validate: () => T, prefix: string): T {
	try {
		return validate();
	} catch (error) {
		if (error instanceof RegistryError) refuseAction(`${prefix}${error.detail}.`);
		throw error;
	}
}

function probePath(value: unknown, which: string): string | null {
	if (value === null || value === undefined) return null;
	return registryField(
		() => validateProbePath(value, `probe.${which}`),
		'Error. A probe path must be a media path relative to the media folder, or null: ',
	);
}

/** The two phase-6 probe files, as paths relative to /dedalo/<mediaDir>/. */
export function normalizeProbe(value: unknown): ProbePaths {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		refuseAction('Error. probe must be an object {published, unpublished}.');
	}
	const paths = value as Record<string, unknown>;
	return {
		published: probePath(paths.published, 'published'),
		unpublished: probePath(paths.unpublished, 'unpublished'),
	};
}

export function hostFieldPatch(
	options: Record<string, unknown>,
	filter: (configured: readonly string[]) => string[],
): HostFieldPatch {
	const patch: HostFieldPatch = {};
	if (Object.hasOwn(options, 'public_url'))
		patch.public_url = normalizePublicUrl(options.public_url);
	if (Object.hasOwn(options, 'qualities'))
		patch.qualities = normalizeQualities(options.qualities, filter);
	if (Object.hasOwn(options, 'probe')) patch.probe = normalizeProbe(options.probe);
	if (Object.keys(patch).length === 0) {
		refuseAction('Error. Nothing to change: send public_url, qualities and/or probe.');
	}
	return patch;
}

export function replaceHost(
	current: RegistryFile,
	name: string,
	patch: HostFieldPatch,
): RegistryFile {
	if (!current.hosts.some((host) => host.name === name)) refuseUnknownHost(name);
	return {
		...current,
		hosts: current.hosts.map((host) => (host.name === name ? { ...host, ...patch } : host)),
	};
}

export function withoutHost(current: RegistryFile, name: string): RegistryFile {
	if (!current.hosts.some((host) => host.name === name)) refuseUnknownHost(name);
	return { ...current, hosts: current.hosts.filter((host) => host.name !== name) };
}

/** withoutHost, only while the entry is still the pairing `seen` (never a newer re-pairing). */
export function withoutPairing(current: RegistryFile, seen: PublicationHostRecord): RegistryFile {
	const now = current.hosts.find((host) => host.name === seen.name);
	if (now === undefined) refuseUnknownHost(seen.name);
	if (now.fingerprint !== seen.fingerprint || now.paired_at !== seen.paired_at) {
		refuseAction(
			`Error. Host '${seen.name}' was re-paired while it was being removed; nothing was removed. Reload the panel and retry.`,
			{ host: seen.name },
		);
	}
	return withoutHost(current, seen.name);
}

// ── actions ─────────────────────────────────────────────────────────────────

function renderRules(
	deps: PublicationHostsDeps,
	record: PublicationHostRecord,
	status: AgentStatus,
): ExpectedRules {
	try {
		return deps.expectedRulesForHost(record, status);
	} catch (error) {
		console.warn(`[publication_hosts] rules not renderable host=${record.name}`, error);
		refuseAction(
			`Error. The media rules for '${record.name}' cannot be rendered from its reported root and qualities. See the server log.`,
			{ host: record.name },
		);
	}
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** An agent-reported hash, named only when it has the shape of one. */
function reportedHash(hash: unknown): string {
	return typeof hash === 'string' && SHA256_HEX.test(hash)
		? `rule hash ${hash}`
		: 'a malformed rule hash';
}

/** An agent-reported release id, only when it has the shape of one (E7); otherwise 'malformed'. */
export function releaseIdOrMalformed(value: unknown): string {
	return typeof value === 'string' && AGENT_RELEASE_ID.test(value) ? value : 'malformed';
}

function rulesAppliedMsg(
	name: string,
	server: RulesServer,
	hash: string,
	dropped: string[],
	map: MapStep,
): string {
	const note = dropped.length === 0 ? '' : ` Not public, left out: ${dropped.join(', ')}.`;
	const mapNote =
		map.state === 'pushed'
			? ` Host media map ${map.host_hash.slice(0, 12)} (${map.contributions} instance${map.contributions === 1 ? '' : 's'}).`
			: map.state === 'current'
				? ' Host media map already current.'
				: '';
	return `OK. Media rules applied on '${name}' (${server}, ${hash.slice(0, 12)}).${mapNote}${note}`;
}

/** What the map step did: pushed, already current, or not applicable (apache, unmanaged). */
type MapStep =
	| { state: 'pushed'; hash: string; host_hash: string; contributions: number }
	| { state: 'current'; hash: string }
	| { state: 'not_applicable' };

/**
 * The host-wide nginx map BEFORE the include (provision init §13.4). An nginx agent without
 * `rules.map` predates the host map: refused, nothing sent. `managed: false` skips. A map the
 * agent already reports loaded is not re-pushed. A failed push throws, so the include (which
 * needs the map's variables) is never sent after it.
 */
async function applyMapStep(
	deps: PublicationHostsDeps,
	name: string,
	status: AgentStatus,
	actor: string,
): Promise<MapStep> {
	if (status.rules.server !== 'nginx') return { state: 'not_applicable' };
	if (status.rules.map === undefined) {
		refuseAction(
			`Error. The agent on '${name}' predates the host-wide nginx media map, so its media rules cannot be applied safely. Update the agent on that host, then apply again.`,
			{ host: name },
		);
	}
	const expected = deps.expectedNginxMap(status);
	if (expected === null) return { state: 'not_applicable' };
	if (reportedMapHash(status) === expected.hash) return { state: 'current', hash: expected.hash };
	return pushMap(deps, name, expected, actor);
}

/** The map hash the agent reports loaded, or null when it manages none. */
function reportedMapHash(status: AgentStatus): string | null {
	return status.rules.map?.managed === true ? status.rules.map.hash : null;
}

/** Push the expected map; a host that reports another hash than the one sent fails the action. */
async function pushMap(
	deps: PublicationHostsDeps,
	name: string,
	expected: ExpectedNginxMap,
	actor: string,
): Promise<MapStep> {
	const applied = await deps.hostApplyRulesMap(
		name,
		{ text: expected.text, hash: expected.hash },
		actor,
	);
	if (applied.hash !== expected.hash) {
		console.warn(`[publication_hosts] map hash mismatch host=${name} reported=${applied.hash}`);
		failAction(
			`Error. Host '${name}' reports ${reportedHash(applied.hash)} for the media map, but ${expected.hash} was sent. Check the agent audit log.`,
			{ coordinates: { host: name } },
		);
	}
	return {
		state: 'pushed',
		hash: applied.hash,
		host_hash: applied.host_hash,
		contributions: applied.contributions,
	};
}

/**
 * apply_rules: status (pairing proved first) → expected rules from THAT status → on nginx the
 * host-wide map (applyMapStep, which may refuse or stop the apply) → rules.apply.
 * A `none` host (no media) is refused before anything is sent; `shared` and `copy` get the
 * same profile over their media root (rules.ts rulesRootFor). A reported hash other
 * than the one sent is a failure, never an OK. BOUNDED ANSWER like push_apis: root's oneshots
 * may take minutes on a busy host, so a round still going after `pushAnswerWithinMs` answers
 * `running` and finishes detached; its outcome is the row's `rules_apply` (host_rounds.ts).
 */
const applyRulesAction: BoundAction = async (options, principal, loadDeps) => {
	requireDoorSuperuser('publication_hosts.apply_rules', principal);
	const name = hostName(options);
	const deps = await loadDeps();
	const record = requireHost(deps, name);
	return answerWithin(deps, 'apply_rules', record, principal, () =>
		applyRulesRound(deps, record, principal),
	);
};

/** What `running` says of each round: what it waits for, and what a second one meets. */
const ROUND_RUNNING: Readonly<Record<HostRoundKind, (name: string, waited: string) => string>> = {
	apply_rules: (name, waited) =>
		`Applying the media rules on '${name}' is still running after ${waited}: the host waits for its web server. This panel shows the outcome when it ends. A second apply is refused until then.`,
	rollback_api: (name, waited) =>
		`The API rollback on '${name}' is still running after ${waited}: the host tries the previous release on the side, then restarts the API and checks it. This panel shows the outcome when it ends. A second rollback is refused until then.`,
};

/** Run one host round; past `pushAnswerWithinMs` answer `running` and let it finish detached. */
async function answerWithin(
	deps: PublicationHostsDeps,
	kind: HostRoundKind,
	record: PublicationHostRecord,
	principal: Principal,
	work: () => Promise<WidgetResponse>,
): Promise<WidgetResponse> {
	const name = record.name;
	const round = runHostRound(kind, record, work);
	const waitMs = deps.pushAnswerWithinMs();
	const answer = await settledWithin(round, waitMs);
	if (answer !== STILL_RUNNING) return answer;
	void round.catch((error) =>
		reportDegraded('publication_hosts', `${kind}_detached`, error, { host: name }),
	);
	logMutation(kind, name, principal, 'running');
	return {
		data: null,
		msg: ROUND_RUNNING[kind](name, `${Math.round(waitMs / 1000)} s`),
		extend: { ...(kind === 'apply_rules' ? { probe: null } : {}), running: true },
	};
}

/**
 * The host still holds the pairing this round read its facts from. Rules rendered from one
 * machine's status are never sent to another paired under its name meanwhile (RDA-836).
 */
function assertStillPaired(deps: PublicationHostsDeps, record: PublicationHostRecord): void {
	if (pairingKey(requireHost(deps, record.name)) === pairingKey(record)) return;
	refuseAction(
		`Error. Host '${record.name}' was paired with another agent while this ran, so nothing more was sent. Reload the panel and run it again.`,
		{ host: record.name },
	);
}

/** The apply itself, whatever it takes: every refusal and failure below ends the round. */
async function applyRulesRound(
	deps: PublicationHostsDeps,
	record: PublicationHostRecord,
	principal: Principal,
): Promise<WidgetResponse> {
	const name = record.name;
	const status = await deps.hostStatus(name);
	if (status.media.mode === 'none') {
		refuseAction(
			`Error. Host '${name}' reports media mode 'none': it serves no media, so there are no media rules to apply.`,
			{ host: name },
		);
	}
	const rules = renderRules(deps, record, status);
	assertStillPaired(deps, record);
	const map = await applyMapStep(deps, name, status, actorFor(principal));
	if (map.state === 'pushed') logMutation('apply_rules_map', name, principal, `hash=${map.hash}`);
	const request = { server: rules.server, text: rules.text, hash: rules.hash };
	assertStillPaired(deps, record);
	const applied = await deps.hostApplyRules(name, request, actorFor(principal));
	if (applied.hash !== rules.hash) {
		// agent prose is log-only (E7): the raw value goes to the log, never into the sentence
		emit({
			severity: 'warn',
			subsystem: 'publication_hosts',
			event: 'rule_hash_mismatch',
			fields: { host: name, reported: applied.hash },
		});
		failAction(
			`Error. Host '${name}' reports ${reportedHash(applied.hash)}, but ${rules.hash} was sent. Check the agent audit log.`,
			{ coordinates: { host: name } },
		);
	}
	logMutation('apply_rules', name, principal, `hash=${rules.hash}`);
	// Phase 6 (P3): a rule change is proven through the public URL at once. Never fails
	// the apply (the rules ARE applied): a probe that cannot run reads `unknown`.
	const probe = await deps.probeAfterRulesApplied(name);
	return {
		data: { host: name, server: rules.server, hash: rules.hash, dropped: rules.dropped, map },
		msg: rulesAppliedMsg(name, rules.server, rules.hash, rules.dropped, map),
		extend: { probe, running: false },
	};
}

function probeSentence(name: string, probe: GateProbe): string {
	if (probe.state === 'ok') {
		const proven = `OK. '${name}': the public gate serves published media and refuses unpublished media.`;
		// An ok proof can still carry a note (§7: an http public URL that upgraded to https).
		return probe.detail === null ? proven : `${proven} ${probe.detail}.`;
	}
	// Nothing chosen to probe is not a warning: the check is optional, and its own sentence says
	// what it does and how to set it up (host_status.ts PROBE_NOT_SET_UP).
	if (probeNotSetUp(probe)) return `Not set up. '${name}': ${probe.detail}.`;
	const level = probe.state === 'failed' ? 'Error' : 'Warning';
	return `${level}. '${name}': ${probe.detail ?? probe.state}`;
}

/** The probe ran against a host with no probe files chosen (the fresh host). */
function probeNotSetUp(probe: GateProbe): boolean {
	return probe.state === 'unknown' && probe.detail === PROBE_NOT_SET_UP;
}

/**
 * probe_public (phase 6, P3 on demand): prove the host's media gate through its PUBLIC
 * URL now — the published probe file must answer 2xx, the unpublished one 404 — and
 * record the verdict in runtime.probe. ROOT ONLY (E10: one rule for every action). It
 * dials no agent: two bounded GETs through the public door (probe.ts).
 */
const probePublicAction: BoundAction = async (options, principal, loadDeps) => {
	requireDoorSuperuser('publication_hosts.probe_public', principal);
	const name = hostName(options);
	const deps = await loadDeps();
	requireHost(deps, name);
	const probe = await deps.probePublicGate(name);
	logMutation('probe_public', name, principal, `state=${probe.state}`);
	// `set_up`: false when no probe files are chosen — First use reads it to say "not set up",
	// never "Warning" (the sentence explains the check).
	return {
		data: probe,
		msg: probeSentence(name, probe),
		extend: { set_up: !probeNotSetUp(probe) },
	};
};

/** What propose_probe says: what it found, and that nothing is stored until Save. */
function proposalSentence(name: string, found: ProbeProposal): string {
	if (found.published !== null && found.unpublished !== null) {
		return `OK. '${name}': proposed a published file (${found.published}) and an unpublished one (${found.unpublished}). Nothing is stored until you save.`;
	}
	const looked = proposalLooked(found);
	if (found.published === null && found.unpublished === null) {
		return `Nothing to propose for '${name}': no media file under its public qualities (${looked}). Publish a record that has media, then propose again.`;
	}
	const missing =
		found.published === null
			? 'no file of a PUBLISHED record was found: publish a record that has media, then propose again'
			: 'no file of an UNPUBLISHED record was found: every media file seen is published';
	return `Partly. '${name}': ${missing} (${looked}). The file found is filled in; nothing is stored until you save.`;
}

/** How far the look went, and that it stopped at its bound when it did. */
function proposalLooked(found: ProbeProposal): string {
	const stopped = found.capped
		? ' (the look stops there: name the files by hand if these are not enough)'
		: '';
	return `${found.examined} entries of the public media folders read${stopped}`;
}

/**
 * propose_probe (C8 F6): two probe files the probe's own validation accepts today — a
 * published record's and an unpublished one's, under the host's public qualities — for the
 * edit form to fill in. ROOT ONLY (E10). Reads a bounded number of directory entries of the
 * work media tree (probe.ts proposeProbePaths); stores nothing, dials nothing.
 */
const proposeProbeAction: BoundAction = async (options, principal, loadDeps) => {
	requireDoorSuperuser('publication_hosts.propose_probe', principal);
	const name = hostName(options);
	const deps = await loadDeps();
	const found = await deps.proposeProbePaths(requireHost(deps, name));
	return { data: { host: name, ...found }, msg: proposalSentence(name, found) };
};

/** The most agent problem lines one probe answer carries to the wire (then '… N more'). */
export const PROBE_PROBLEMS_MAX = 16;
/** The longest agent string (a problem line, the media root) one probe answer carries. */
export const PROBE_TEXT_MAX = 300;
/** An absolute path of printable ASCII: the only media-root shape passed through (E7). */
const PROBE_ROOT = /^\/[\x20-\x7e]*$/;
/** A POSIX account name (useradd's portable set): the only web-account shape passed through (E7). */
const PROBE_ACCOUNT = /^[a-z_][a-z0-9_-]{0,31}$/;

/** Agent prose, made display-safe: control/format characters out, length capped. */
function probeText(text: string): string {
	const flat = text.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();
	return flat.length > PROBE_TEXT_MAX ? `${flat.slice(0, PROBE_TEXT_MAX - 1)}…` : flat;
}

/** The media root as the wire carries it: a printable absolute path within the cap, else 'malformed'. */
function boundProbeRoot(root: string | null): string | null {
	if (root === null) return null;
	return PROBE_ROOT.test(root) && root.length <= PROBE_TEXT_MAX ? root : 'malformed';
}

/** The web account as the wire carries it: a POSIX account name, else 'malformed'. */
function boundProbeAccount(account: string | null): string | null {
	if (account === null) return null;
	return PROBE_ACCOUNT.test(account) ? account : 'malformed';
}

/**
 * The agent's MediaProbe as the wire carries it (E7: an agent string is checked, never
 * trusted). Only the known fields are copied — an extra key the shape guard let through
 * never reaches data.probe; `root` passes only as a printable absolute path within the cap
 * (else 'malformed'); `problems` is capped in count and length, control and format
 * characters (CR/LF, bidi overrides) removed. The client renders it as text (textContent).
 */
export function boundMediaProbe(probe: MediaProbe): MediaProbe {
	const lines = probe.problems.slice(0, PROBE_PROBLEMS_MAX).map(probeText);
	const extra = probe.problems.length - lines.length;
	return {
		mode: probe.mode,
		root: boundProbeRoot(probe.root),
		present: probe.present,
		read_only: probe.read_only,
		pub_readable: probe.pub_readable,
		web_traversable: probe.web_traversable,
		web_account: boundProbeAccount(probe.web_account),
		publication_dir: probe.publication_dir,
		own_filesystem: probe.own_filesystem,
		pub_markers: probe.pub_markers,
		problems: extra > 0 ? [...lines, `… ${extra} more`] : lines,
	};
}

/** probe: the agent's media.probe, read-only, but still root-only (E10: one rule for every action). */
const probeAction: BoundAction = async (options, principal, loadDeps) => {
	requireDoorSuperuser('publication_hosts.probe', principal);
	const name = hostName(options);
	const deps = await loadDeps();
	requireHost(deps, name);
	const raw = await deps.hostMediaProbe(name);
	const count = raw.problems.length;
	const probe = boundMediaProbe(raw);
	return {
		data: { host: name, probe },
		msg:
			count === 0
				? `OK. Media probe on '${name}' found no problem.`
				: `Media probe on '${name}' found ${count} problem(s).`,
	};
};

/**
 * rollback_api: swap the API's `current` back on the agent. `from` is the release the panel showed
 * as current: a swap is a toggle, so a retry of one that did succeed is refused by the agent
 * instead of putting back the release just left (RDA-838). BOUNDED ANSWER like apply_rules.
 */
const rollbackApiAction: BoundAction = async (options, principal, loadDeps) => {
	requireDoorSuperuser('publication_hosts.rollback_api', principal);
	const name = hostName(options);
	const api = apiName(options);
	const seen = seenRelease(options);
	const deps = await loadDeps();
	const record = requireHost(deps, name);
	return answerWithin(deps, 'rollback_api', record, principal, () =>
		rollbackRound(deps, name, api, seen, principal),
	);
};

/** The release the operator saw serving, or null from a caller that names none. */
function seenRelease(options: Record<string, unknown>): string | null {
	const from = options.from ?? null;
	if (from === null || (typeof from === 'string' && AGENT_RELEASE_ID.test(from))) return from;
	return refuseAction('Error. Invalid from: it must be a release id');
}

async function rollbackRound(
	deps: PublicationHostsDeps,
	name: string,
	api: ApiName,
	seen: string | null,
	principal: Principal,
): Promise<WidgetResponse> {
	const swap = await deps.hostRollbackRelease(name, api, actorFor(principal), seen);
	const from = releaseIdOrMalformed(swap.from);
	const to = releaseIdOrMalformed(swap.to);
	logMutation('rollback_api', name, principal, `api=${api} ${from} -> ${to}`);
	if (from === 'malformed' || to === 'malformed') {
		emit({
			severity: 'warn',
			subsystem: 'publication_hosts',
			event: 'rollback_api.malformed_release_id',
			fields: { host: name, from: JSON.stringify(swap.from), to: JSON.stringify(swap.to) },
		});
	}
	return {
		data: { host: name, api, from, to },
		msg: `OK. API ${api} on '${name}' rolled back: ${from} → ${to}.`,
		extend: { running: false },
	};
}

/**
 * set_host_fields: the three operator-editable fields, validated whole before the locked
 * write. No pairing proof is touched: none of the three is the address, the instance or a
 * credential.
 */
const setHostFieldsAction: BoundAction = async (options, principal, loadDeps) => {
	requireDoorSuperuser('publication_hosts.set_host_fields', principal);
	const name = hostName(options);
	const deps = await loadDeps();
	const patch = hostFieldPatch(options, deps.filterPublicQualities);
	writeRegistry(deps, (current) => replaceHost(current, name, patch));
	const fields = Object.keys(patch);
	logMutation('set_host_fields', name, principal, `fields=${fields.join(',')}`);
	const notice = publicUrlNotice(patch);
	const updated = `OK. Host '${name}' updated: ${fields.join(', ')}.`;
	return {
		data: { host: name, fields },
		msg: notice === null ? updated : `${updated} ${notice}`,
	};
};

/**
 * remove_host: ONE registry lock hold — re-check that the entry is still the pairing the
 * operator saw (fingerprint + paired_at; a pair `replace` in between refuses, retry), delete
 * the SECRETS, then drop the entry — then this process's pairing proof (Task 4
 * forgetPairing). Secrets before the entry: a failure between them leaves a VISIBLE entry
 * whose `secrets` check is red and which the operator can remove again; the other order
 * would leave an invisible credential on disk that no panel lists. A secrets failure throws
 * inside the lock, so the registry is not written. Last, what was observed of it (the runtime
 * file, RDA-489): the next host under that name must not inherit it.
 */
const removeHostAction: BoundAction = async (options, principal, loadDeps) => {
	requireDoorSuperuser('publication_hosts.remove_host', principal);
	const name = hostName(options);
	const deps = await loadDeps();
	const seen = requireHost(deps, name);
	writeRegistry(deps, (current) => {
		const next = withoutPairing(current, seen);
		try {
			deps.removeHostSecrets(name);
		} catch (error) {
			failAction(
				`Error. The credentials of host '${name}' could not be deleted, so the host stays registered. See the server log.`,
				{ cause: error, coordinates: { host: name } },
			);
		}
		return next;
	});
	deps.forgetPairing(name);
	forgetHostRounds(name);
	const kept = await deps.forgetHostRuntime(name);
	logMutation('remove_host', name, principal, 'removed');
	return {
		data: { host: name, removed: true },
		msg: `OK. Host '${name}' removed from this engine (registry entry and credentials). The agent on the publication host is untouched.${kept === null ? '' : ` Note: ${kept}`}`,
	};
};

/**
 * push_apis: push the installed tree's verified Publication API releases to every paired
 * host (or `options.hosts`), v2 then v1 (phase 4, L5/L6). ROOT ONLY (E10): this installs
 * code on a public machine — the guard runs before anything is loaded. `data` is true
 * only when nothing was refused and nothing failed; `msg` names the refusal, or each
 * failed host×API with its code and named paths. A concurrent push is resource.conflict,
 * an unregistered name resource.not_found (both from the reconciler). BOUNDED ANSWER: a
 * round still going after `pushAnswerWithinMs` (below the server idle timeout) answers
 * `data: null, running: true` and finishes detached — never a connection cut mid-push.
 */
const pushApisAction: BoundAction = async (options, principal, loadDeps) => {
	requireDoorSuperuser('publication_hosts.push_apis', principal);
	const hosts = pushHosts(options.hosts);
	const deps = await loadDeps();
	const round = deps.reconcilePublicationApis({
		apply: true,
		actor: actorFor(principal),
		// Root's explicit push is the ONE caller that may ship an unreleased build
		// (api_reconcile.ts pushableTarget); the answer says which kind it pushed.
		allowUnreleased: true,
		...(hosts === null ? {} : { hosts }),
	});
	const waitMs = deps.pushAnswerWithinMs();
	const report = await settledWithin(round, waitMs);
	if (report === STILL_RUNNING) {
		// Detached: the reconciler records every host×API in the runtime file; a refusal or
		// a throw after the answer is logged here (the single-flight latch clears either way).
		void round
			.then((late) => logPush(principal, late))
			.catch((error) =>
				console.error(`[publication_hosts] push_apis user=${principal.userId} failed:`, error),
			);
		console.info(
			`[publication_hosts] push_apis user=${principal.userId} still running after ${waitMs} ms: answered running`,
		);
		return {
			data: null,
			// The panel waits for the round itself (push_wait.js polls api_lockstep.running) and
			// shows the outcome in place: this sentence no longer hands the waiting to the operator.
			msg: `Push started and still running after ${Math.round(waitMs / 1000)} s: a first push of a release builds the API's dependencies and copies them to every host, which takes minutes. Its outcome is recorded per host and API, and this panel shows it when the push ends. A second push is refused until then.`,
			extend: { report: null, running: true },
		};
	}
	const failed = logPush(principal, report);
	return {
		data: report.refused === null && failed.length === 0,
		msg: pushMessage(report, failed) + runtimeNote(report),
		extend: { report, running: false },
	};
};

/** The per-host slice of the media_copy report this door reads (no diffusion type import). */
type MediaCopyHostSummary = { takes_copy: boolean | null; error: string | null };

function mediaCopySummary(report: ReconcileReport, name: string): MediaCopyHostSummary | null {
	const hosts = report.detail.hosts as Record<string, MediaCopyHostSummary> | undefined;
	return hosts?.[name] ?? null;
}

function mediaCopyMessage(name: string, report: ReconcileReport): string {
	if (mediaCopySummary(report, name)?.takes_copy !== true) {
		return `OK. '${name}' does not take a media copy (its agent reports another media mode): nothing to copy.`;
	}
	return report.drift === 0
		? `OK. '${name}': the media copy matches the published set.`
		: `'${name}': drift ${report.drift}, applied ${report.applied}. The panel shows what is still pending.`;
}

/**
 * reconcile_media_copy: the registered `media_copy` reconcile, APPLY, for ONE host — the
 * same pure derivation the scheduler applies every period, through the copy worker's
 * per-host lane (the dry form is reconcile_status.run_reconcile). ROOT ONLY (E10): it puts
 * and deletes files on a public machine. A host whose round failed (an unreachable agent,
 * a deletion not verified, a host withdrawn from copy mode while holding bytes) FAILS
 * VISIBLY (maintenance.action_failed, its code named) — never an OK; its pending deletions
 * stay pending. BOUNDED ANSWER like push_apis: a first copy of AV media outlives any
 * request, so a round still going after `pushAnswerWithinMs` answers `running` and
 * finishes detached in the lane; its outcome lands in the runtime file the panel reads.
 */
const reconcileMediaCopyAction: BoundAction = async (options, principal, loadDeps) => {
	requireDoorSuperuser('publication_hosts.reconcile_media_copy', principal);
	const name = hostName(options);
	const deps = await loadDeps();
	requireHost(deps, name);
	const round = deps.mediaCopyRound(name);
	const waitMs = deps.pushAnswerWithinMs();
	const report = await settledWithin(round, waitMs);
	if (report === STILL_RUNNING) {
		void round.catch((error) =>
			console.error(`[publication_hosts] reconcile_media_copy host=${name} failed:`, error),
		);
		logMutation('reconcile_media_copy', name, principal, 'running');
		return {
			data: null,
			msg: `Media copy of '${name}' started and still running after ${Math.round(waitMs / 1000)} s (a first copy of large media takes long). Its outcome is recorded: reload this panel to see the Media copy row.`,
			extend: { report: null, running: true },
		};
	}
	const failed = mediaCopySummary(report, name)?.error ?? null;
	logMutation(
		'reconcile_media_copy',
		name,
		principal,
		`drift=${report.drift} applied=${report.applied} error=${failed ?? 'none'}`,
	);
	if (failed !== null) {
		failAction(
			`Error. Media copy of '${name}' failed (${failed}). Pending deletions stay pending; the next reconcile retries them.`,
			{ coordinates: { host: name } },
		);
	}
	return {
		data: true,
		msg: mediaCopyMessage(name, report),
		extend: { report, running: false },
	};
};

const STILL_RUNNING = Symbol('still_running');

/** The round's report if it settles within `ms` (a rejection propagates), else STILL_RUNNING. */
async function settledWithin<T>(round: Promise<T>, ms: number): Promise<T | typeof STILL_RUNNING> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<typeof STILL_RUNNING>((done) => {
		timer = setTimeout(() => done(STILL_RUNNING), ms);
	});
	try {
		return await Promise.race([round, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

/** One log line per finished push (answered or detached); returns the failed host×APIs. */
function logPush(principal: Principal, report: ApiReconcileReport): string[] {
	const failed = failedPushes(report);
	console.info(
		`[publication_hosts] push_apis user=${principal.userId} release=${report.release ?? 'none'} kind=${report.kind ?? 'none'} hosts=${report.hosts.length} failed=${failed.length}${report.refused === null ? '' : ' REFUSED'}`,
	);
	return failed;
}

/** `options.hosts`: absent = every host; else an array of host names (validated whole). */
export function pushHosts(value: unknown): string[] | null {
	if (value === undefined || value === null) return null;
	if (Array.isArray(value) && value.every((n) => typeof n === 'string' && HOST_NAME.test(n))) {
		return value as string[];
	}
	refuseAction('Error. push_apis: hosts must be a list of registered publication host names.');
}

/** `www v2 (bundle_refused:drift: a, b)` per failed host×API, v2 first. */
function failedPushes(report: ApiReconcileReport): string[] {
	return report.hosts.flatMap((host) =>
		(['v2', 'v1'] as const)
			.filter((api) => host[api].result === 'failed')
			.map((api) => {
				const { error, detail } = host[api];
				return `${host.name} ${api} (${error ?? 'failed'}${detail === undefined ? '' : `: ${detail}`})`;
			}),
	);
}

/**
 * The sentence of a finished push. It ALWAYS says which kind of release was pushed (or
 * refused): a verified release, or an unreleased build of this work system's own tree
 * (WC-2026-11-29-publication-api-unreleased-build) — never a bare id the reader must decode.
 */
export function pushMessage(report: ApiReconcileReport, failed: string[]): string {
	if (report.refused !== null) return refusedPushMessage(report);
	const named = releaseLabel(report);
	if (failed.length > 0) {
		return `Error. ${named}: the push failed on ${failed.join('; ')}. Each host and API is shown below.`;
	}
	return `OK. ${named} is current on ${report.hosts.length} publication host(s).`;
}

function releaseLabel(report: ApiReconcileReport): string {
	const id = report.release ?? 'none';
	return report.kind === 'unreleased'
		? `Unreleased build ${id} (built from this work system's own tree; it has no verified release)`
		: `Verified release ${id}`;
}

function refusedPushMessage(report: ApiReconcileReport): string {
	return report.kind === 'unreleased'
		? `Error. Nothing was pushed: this work system has no verified release, and the unreleased build of its own tree was refused (${report.refused}).`
		: `Error. Nothing was pushed: this engine tree has no verified Publication API release (${report.refused}).`;
}

function runtimeNote(report: ApiReconcileReport): string {
	if (report.runtime_error === undefined) return '';
	return ` The result could not be recorded (${report.runtime_error}): the panel cannot show it until the runtime file is fixed or deleted (deleting it is safe).`;
}

export function createPublicationHostsWidget(
	loadDeps: DepsLoader,
	loadSetupDeps: SetupDepsLoader = loadDefaultSetupDeps,
): WidgetModule {
	const bind =
		(action: BoundAction) =>
		(options: Record<string, unknown>, principal: Principal): Promise<WidgetResponse> =>
			action(options, principal, loadDeps);
	return {
		spec: {
			id: 'publication_hosts',
			category: 'publication',
			label: { kind: 'label', key: 'publication_hosts' },
		},
		apiActions: {
			apply_rules: bind(applyRulesAction),
			probe: bind(probeAction),
			rollback_api: bind(rollbackApiAction),
			set_host_fields: bind(setHostFieldsAction),
			remove_host: bind(removeHostAction),
			push_apis: bind(pushApisAction),
			reconcile_media_copy: bind(reconcileMediaCopyAction),
			probe_public: bind(probePublicAction),
			propose_probe: bind(proposeProbeAction),
			// "New publication host" (root only): drafts, the kit, the sealed-package pairing
			...createSetupActions(loadSetupDeps),
		},
		getValue: async (_options, principal) =>
			publicationHostsValue(await loadDeps(), principal, loadSetupDeps),
	};
}

export const widget: WidgetModule = createPublicationHostsWidget(loadDefaultDeps);
