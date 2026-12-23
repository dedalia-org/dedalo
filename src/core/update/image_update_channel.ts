/**
 * THE IMAGE-UPDATE CHANNEL — the files the engine and the opt-in HOST UPDATER
 * exchange (installer unification D4, 2026-10-09).
 *
 * A container installation updates by replacing its image, and only the Docker
 * HOST can do that: the engine is never given docker.sock. So when the operator
 * presses "Request update" in the panel, the engine only RECORDS the request;
 * the host updater (deploy/dedalo-image-updater.sh, a systemd timer the
 * operator installs) claims it, runs deploy/dedalo-image-update.sh with its
 * backup / health / rollback, and records the outcome here for the panel.
 *
 * WHY FILES, AND WHY NOT A SECTION (the Dédalo way). Sections hold cataloguing
 * data; this is a one-shot instruction between two processes of ONE deployment,
 * the same kind of thing as the tree-swap sentinel (boot_confirm.ts) and
 * ts_state.json. A section would force the host to hold database credentials
 * and know ontology tipos — and a database restore would resurrect a stale
 * request, which could then install an image nobody asked for today.
 *
 * WHERE: `<private dir>/image_update/` (`/private/image_update` in the stacks),
 * owned by the engine's user: the dir 0750, every file 0640 — explicit modes,
 * never the umask's. The host never touches the volume's host path (it differs
 * under Docker Desktop, rootless docker, a remote DOCKER_HOST); it talks to
 * scripts/ops/image_update_channel.ts through `docker compose exec|run`, and
 * gets back only strictly validated fields.
 *
 *   host_updater.json   the host updater's heartbeat (seen_at stamped here)
 *   request.json        written by the engine (the panel's request), EXCLUSIVELY
 *   inflight.json       the claimed request (request + claimed_at)
 *   last_outcome.json   the last result, as dedalo-image-update.sh wrote it
 *
 * EVERY FILE IS UNTRUSTED ON READ. Validators are closed-shape: an unknown key,
 * a value outside its grammar, or a broken JSON reads as ABSENT (null), never
 * as a partial object and never as a throw — a panel is a diagnostic surface.
 *
 * …WITH ONE TOLERANCE: VERSION SKEW (Z7a review 2 #7, 2026-12-18). The host programs come
 * from the checkout and the engine from the image, so during an update the two are of
 * DIFFERENT releases, and a file may outlive the engine that stored it (a rollback). In a
 * DESCRIPTIVE field — one nothing decides on: an outcome's `detail` / `mode`, a
 * heartbeat's `mode` / `verify` — a well-formed id this engine does not know reads as
 * that field's neutral value (OUTCOME_SKEW, HEARTBEAT_SKEW), and the rest of the file
 * stands: refusing it whole once turned a known `failed` into `interrupted`. The id
 * itself is never stored nor served. A field something DECIDES on (an outcome's `status`,
 * every field of a request) stays closed, and a value that is no machine id at all is
 * malformed, not newer: refused. NOT covered: an added KEY — an older engine refuses the
 * whole file, so a new host-written field is a deliberate contract change.
 *
 * A LEAF: env.ts (privateDir), the version walk, the registry grammar and node
 * builtins — never config.ts, so the CLI answers on an unconfigured box too.
 * Gates: test/unit/image_update_channel_native.test.ts (every CLI verb, the
 * modes), update_status_native.test.ts (the panel block),
 * update_code_widget_native.test.ts (the request / cancel actions).
 */

import { randomUUID } from 'node:crypto';
import {
	chmodSync,
	existsSync,
	constants as FS,
	linkSync,
	mkdirSync,
	renameSync,
	unlinkSync,
} from 'node:fs';
import { mkdir, open, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { privateDir, processEnvValue } from '../../config/env.ts';
import { isJsonObject } from '../concepts/guards.ts';
import { isRepositoryReference } from './image_registries.ts';
import { INSTALL_CHANNELS, type InstallChannel } from './install_stamp.ts';
import { identityOfImageTag, parseReleaseVersion } from './release_identity.ts';
import { parseImageTag } from './version_walk.ts';

export const IMAGE_UPDATE_DIR_MODE = 0o750;
export const IMAGE_UPDATE_FILE_MODE = 0o640;

export const HEARTBEAT_FILE = 'host_updater.json';
export const REQUEST_FILE = 'request.json';
export const INFLIGHT_FILE = 'inflight.json';
export const OUTCOME_FILE = 'last_outcome.json';

/** The floor of the alive window: a heartbeat at most this old (or 3 intervals) is alive. */
export const ALIVE_FLOOR_SECONDS = 180;

/**
 * The channel directory. Seams: tests and the CLI's --dir pass their own; and
 * DEDALO_IMAGE_UPDATE_DIR in the PROCESS environment (a test_seam) repoints the
 * default, which the test preload sets for every run, so a suite gate that takes the
 * production default can never read or answer the installation's channel. On an
 * installation it must stay unset: the host updater reaches the channel only through
 * scripts/ops/image_update_channel.ts INSIDE the container (deploy/dedalo-image-updater.sh
 * `compose exec|run`), which resolves this same default — set, BOTH sides would move off
 * the private volume onto the container's own filesystem, and a request or outcome
 * would be lost at the next container swap. "Process environment" is not "never from a
 * file": a unit's `EnvironmentFile=` (deploy/dedalo-ts.service reads private/.env) makes a
 * file's keys process environment.
 */
export function imageUpdateDir(dir?: string): string {
	// `||`: an EMPTY seam is unset (C8 review nit) — `??` took '' as a dir, and every
	// channel file resolved relative to the process's working directory.
	return dir ?? (processEnvValue('DEDALO_IMAGE_UPDATE_DIR') || join(privateDir, 'image_update'));
}

// ---------------------------------------------------------------------------
// The shapes
// ---------------------------------------------------------------------------

const IMAGE_SOURCE_MODES = ['pull', 'build'] as const;
const IMAGE_VERIFIES = ['cosign', 'none'] as const;
export type ImageSourceModeValue = (typeof IMAGE_SOURCE_MODES)[number];
export type ImageVerify = (typeof IMAGE_VERIFIES)[number];

/** What the host updater says about itself (stdin of `heartbeat`). */
export interface HostHeartbeat {
	schema: 1;
	interval_seconds: number;
	/** Null: a value this engine does not know (HEARTBEAT_SKEW). */
	mode: ImageSourceModeValue | null;
	image: string;
	/** The DEDALO_VERSION pinned in the host's `.dedalo.env`. */
	pinned: string;
	/** Null: a value this engine does not know (HEARTBEAT_SKEW) — never shown as a check that ran. */
	verify: ImageVerify | null;
	running_digest: string | null;
}

/** The heartbeat as stored: the CLI stamps the moment it saw it. */
export interface StoredHeartbeat extends HostHeartbeat {
	seen_at: string;
}

/** A request the panel recorded. */
export interface ImageUpdateRequest {
	schema: 1;
	id: string;
	/** `X.Y.Z`, `X.Y.Z-(alpha|beta|rc).N` or `X.Y.Z-dev` — the image tag the host installs. */
	tag: string;
	/** `X.Y.Z` — the data version the tag names. */
	version: string;
	channel: InstallChannel;
	/**
	 * The engine that asked, by its RELEASE IDENTITY (release_identity.ts):
	 * `X.Y.Z`, `X.Y.Z-(alpha|beta|rc).N` or `X.Y.Z.dev`. Informational — the
	 * host orders by `tag`/`version`, never by this.
	 */
	from_version: string;
	requested_at: string;
	/** The requesting user's id. */
	requested_by: number;
}

/** A claimed request. */
export interface ImageUpdateInflight extends ImageUpdateRequest {
	claimed_at: string;
}

export const OUTCOME_STATUSES = [
	'green',
	'rolled_back',
	'rollback_failed',
	'refused',
	'failed',
] as const;
export const OUTCOME_DETAILS = [
	'healthy',
	'health_timeout',
	'unhealthy',
	'pull_failed',
	'verify_failed',
	'build_failed',
	'backup_failed',
	'version_refused',
	// the pinned release asked for again (deploy/dedalo-image-update.sh check_version)
	'same_version',
	'downgrade_refused',
	'not_running',
	'env_incomplete',
	'locked',
	'interrupted',
	'malformed_request',
	// the stack file pins a data-format service (postgres, mariadb, pgvector) at another
	// MAJOR than the running one — a migration, never an image update (owner C25, 2026-11-13)
	'service_major_mismatch',
	// a queued third-party service pin could not be pulled or its service recreated (C25)
	'service_pin_failed',
	// the new image could not render the full stack's nginx site from the install record,
	// the site failed `nginx -t`, or nginx could not be recreated with it (RCZ-030)
	'site_render_failed',
	// a stack's key and certificate kept as plain files in deploy/certs could not be moved
	// into deploy/certs/served, which nginx mounts — refused before anything changed (P3-18)
	'cert_migration_failed',
	// green: the new version is up and healthy, but the ancillary phase that follows an image
	// update (tools registry, search stores, media rules) did not finish — nothing is rolled
	// back; `./deploy/dedalo-image-update.sh --ancillary` runs it again (RDA-261)
	'ancillary_failed',
] as const;

/**
 * What a detail this engine does not know reads as (a newer host script, or a newer
 * engine's stored file): the outcome's STATUS is known and stands; its reason is in the
 * host updater's journal. Never a detail a script writes — hence not in OUTCOME_DETAILS.
 */
export const UNKNOWN_OUTCOME_DETAIL = 'unknown_detail';

/** One update's result (deploy/dedalo-image-update.sh --outcome-file). */
export interface ImageUpdateOutcome {
	schema: 1;
	request_id: string | null;
	from: string;
	to: string;
	mode: ImageSourceModeValue | null;
	image: string;
	status: (typeof OUTCOME_STATUSES)[number];
	detail: (typeof OUTCOME_DETAILS)[number] | typeof UNKNOWN_OUTCOME_DETAIL;
	backup: string | null;
	digest: string | null;
	started_at: string | null;
	finished_at: string | null;
}

/** The outcome as stored: the CLI stamps when it recorded it. */
export interface StoredOutcome extends ImageUpdateOutcome {
	recorded_at: string;
}

// ---------------------------------------------------------------------------
// Grammar — each a predicate over an untrusted value
// ---------------------------------------------------------------------------

type Rule = (value: unknown) => boolean;

const UUID4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const TRIPLE_RE = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const BACKUP_PATH_RE = /^\/[A-Za-z0-9._/+:-]{1,1024}$/;

function oneOf(values: readonly unknown[]): Rule {
	return (value) => values.includes(value);
}
function orNull(rule: Rule): Rule {
	return (value) => value === null || rule(value);
}
function orEmpty(rule: Rule): Rule {
	return (value) => value === '' || rule(value);
}
function matching(re: RegExp): Rule {
	return (value) => typeof value === 'string' && re.test(value);
}
function integerIn(min: number, max: number): Rule {
	return (value) => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

export const isUuid4: Rule = matching(UUID4_RE);
/**
 * A release identity, by the ONE grammar the engine names itself with — a
 * private grammar here once refused every prerelease engine's own request.
 * Bounded in length like the other string fields.
 */
const isEngineVersion: Rule = (value) =>
	typeof value === 'string' && value.length <= 64 && parseReleaseVersion(value) !== null;
export const isIsoInstant: Rule = (value) =>
	matching(ISO_RE)(value) && !Number.isNaN(Date.parse(value as string));
const isTag: Rule = (value) => parseImageTag(value) !== null;
/**
 * A tag the HOST reports (the heartbeat's pin, an outcome's from/to): the host
 * library's image-tag grammar (deploy/dedalo-image-lib.sh DEDALO_VERSION_RE =
 * identityOfImageTag — a prerelease pin `7.0.0-beta.7` since design step 6, the
 * installer writes one for every beta stack), or a tag this engine walks. A
 * DESCRIPTIVE field: refusing it would blind the panel to the very stack the
 * installer built. A request's TARGET stays isTag — what the engine may walk to.
 */
const isHostTag: Rule = (value) =>
	isTag(value) ||
	(typeof value === 'string' && value.length <= 64 && identityOfImageTag(value) !== null);
const isDigest: Rule = matching(DIGEST_RE);
const isRepository: Rule = (value) => isRepositoryReference(value);

/** A CLOSED shape: exactly these keys, each satisfying its rule. */
function matchesShape(raw: unknown, rules: Readonly<Record<string, Rule>>): boolean {
	if (!isJsonObject(raw)) return false;
	const keys = Object.keys(rules);
	if (Object.keys(raw).some((key) => !keys.includes(key))) return false;
	return keys.every((key) => (rules[key] as Rule)(raw[key]));
}

/** A machine id (`site_render_failed`, `cosign`): what a newer release may add to an enum. */
const MACHINE_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;

/** A descriptive enum field: the values this engine knows, and what any other id reads as. */
type SkewField = Readonly<{ known: readonly string[]; neutral: string | null }>;
type Skew = Readonly<Record<string, SkewField>>;

const HEARTBEAT_SKEW: Skew = Object.freeze({
	mode: { known: IMAGE_SOURCE_MODES, neutral: null },
	verify: { known: IMAGE_VERIFIES, neutral: null },
});

const OUTCOME_SKEW: Skew = Object.freeze({
	mode: { known: IMAGE_SOURCE_MODES, neutral: null },
	detail: { known: OUTCOME_DETAILS, neutral: UNKNOWN_OUTCOME_DETAIL },
});

/**
 * `raw` with every unknown id of a descriptive field replaced by its neutral value
 * (VERSION SKEW, header). Only a well-formed machine id is: anything else is left as it
 * came, for the closed shape to refuse.
 */
function withoutSkew(raw: unknown, skew: Skew): unknown {
	if (!isJsonObject(raw)) return raw;
	const read = { ...raw };
	for (const [key, { known, neutral }] of Object.entries(skew)) {
		const value = read[key];
		if (typeof value === 'string' && MACHINE_ID_RE.test(value) && !known.includes(value))
			read[key] = neutral;
	}
	return read;
}

const HEARTBEAT_RULES: Readonly<Record<string, Rule>> = Object.freeze({
	schema: oneOf([1]),
	interval_seconds: integerIn(10, 3600),
	mode: orNull(oneOf(IMAGE_SOURCE_MODES)),
	image: isRepository,
	pinned: isHostTag,
	verify: orNull(oneOf(IMAGE_VERIFIES)),
	running_digest: orNull(isDigest),
});

const REQUEST_RULES: Readonly<Record<string, Rule>> = Object.freeze({
	schema: oneOf([1]),
	id: isUuid4,
	tag: isTag,
	version: matching(TRIPLE_RE),
	// the InstallChannel ladder (install_stamp.ts INSTALL_CHANNELS): a
	// prerelease tag is its own channel since the identity walk (design step 9c)
	channel: oneOf(INSTALL_CHANNELS),
	from_version: isEngineVersion,
	requested_at: isIsoInstant,
	requested_by: integerIn(-1, Number.MAX_SAFE_INTEGER),
});

const OUTCOME_RULES: Readonly<Record<string, Rule>> = Object.freeze({
	schema: oneOf([1]),
	request_id: orNull(isUuid4),
	from: orEmpty(isHostTag),
	to: orEmpty(isHostTag),
	mode: orNull(oneOf(IMAGE_SOURCE_MODES)),
	image: orEmpty(isRepository),
	status: oneOf(OUTCOME_STATUSES),
	detail: oneOf([...OUTCOME_DETAILS, UNKNOWN_OUTCOME_DETAIL]),
	backup: orNull(matching(BACKUP_PATH_RE)),
	digest: orNull(isDigest),
	started_at: orNull(isIsoInstant),
	finished_at: orNull(isIsoInstant),
});

/** The tag, version and channel of a request must name ONE release. */
function requestIsCoherent(raw: Record<string, unknown>): boolean {
	const parsed = parseImageTag(raw.tag);
	return parsed !== null && parsed.version === raw.version && parsed.channel === raw.channel;
}

export function validHeartbeat(raw: unknown): raw is HostHeartbeat {
	return matchesShape(raw, HEARTBEAT_RULES);
}

export function validStoredHeartbeat(raw: unknown): raw is StoredHeartbeat {
	return matchesShape(raw, { ...HEARTBEAT_RULES, seen_at: isIsoInstant });
}

export function validRequest(raw: unknown): raw is ImageUpdateRequest {
	return matchesShape(raw, REQUEST_RULES) && requestIsCoherent(raw as Record<string, unknown>);
}

export function validInflight(raw: unknown): raw is ImageUpdateInflight {
	return (
		matchesShape(raw, { ...REQUEST_RULES, claimed_at: isIsoInstant }) &&
		requestIsCoherent(raw as Record<string, unknown>)
	);
}

export function validOutcome(raw: unknown): raw is ImageUpdateOutcome {
	return matchesShape(raw, OUTCOME_RULES);
}

export function validStoredOutcome(raw: unknown): raw is StoredOutcome {
	return matchesShape(raw, { ...OUTCOME_RULES, recorded_at: isIsoInstant });
}

// ---------------------------------------------------------------------------
// Files — atomic writes with explicit modes; reads that never throw
// ---------------------------------------------------------------------------

/** Create the channel dir (0750, whatever the umask). */
export function ensureChannelDir(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: IMAGE_UPDATE_DIR_MODE });
	chmodSync(dir, IMAGE_UPDATE_DIR_MODE);
}

/** A sibling temp file holding `value` (0640), ready to be renamed or linked in. */
async function writeTemp(dir: string, name: string, value: unknown): Promise<string> {
	ensureChannelDir(dir);
	const temp = join(dir, `.${name}.${randomUUID()}.tmp`);
	await writeFile(temp, `${JSON.stringify(value, null, '\t')}\n`, { mode: IMAGE_UPDATE_FILE_MODE });
	chmodSync(temp, IMAGE_UPDATE_FILE_MODE);
	return temp;
}

/** Replace `name` atomically: a reader sees the old file or the new one, never half. */
export async function writeChannelFile(dir: string, name: string, value: unknown): Promise<void> {
	renameSync(await writeTemp(dir, name, value), join(dir, name));
}

/** Create `name` only if it does not exist (link is atomic and refuses EEXIST). */
async function writeChannelFileExclusive(
	dir: string,
	name: string,
	value: unknown,
): Promise<boolean> {
	const temp = await writeTemp(dir, name, value);
	try {
		linkSync(temp, join(dir, name));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
		throw error;
	} finally {
		unlinkSync(temp);
	}
}

/** A channel file: absent, unreadable/unparseable (malformed), or its raw JSON. */
export type FileRead =
	| { state: 'absent' }
	| { state: 'malformed' }
	| { state: 'ok'; value: unknown };

export async function readChannelFile(dir: string, name: string): Promise<FileRead> {
	const path = join(dir, name);
	if (!existsSync(path)) return { state: 'absent' };
	try {
		return { state: 'ok', value: JSON.parse(await readFile(path, 'utf8')) };
	} catch {
		return { state: 'malformed' };
	}
}

/** The file's value, its `skew` read away, when it passes `valid`; else null — the never-throw read. */
async function readValid<T>(
	dir: string,
	name: string,
	valid: (raw: unknown) => raw is T,
	skew: Skew = {},
): Promise<T | null> {
	const read = await readChannelFile(dir, name);
	if (read.state !== 'ok') return null;
	const value = withoutSkew(read.value, skew);
	return valid(value) ? value : null;
}

/** Remove a file; true when this call removed it. */
function removeChannelFile(dir: string, name: string): boolean {
	try {
		unlinkSync(join(dir, name));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

// ---------------------------------------------------------------------------
// The host updater's state
// ---------------------------------------------------------------------------

export type HostUpdaterState = 'absent' | 'stale' | 'alive';

/** The panel's view of the host updater (design 5.5). */
export interface HostUpdaterView {
	state: HostUpdaterState;
	seen_at: string | null;
	interval_seconds: number | null;
	mode: ImageSourceModeValue | null;
	image: string | null;
	pinned: string | null;
	verify: ImageVerify | null;
	running_digest: string | null;
}

const NO_HOST_UPDATER: Readonly<HostUpdaterView> = Object.freeze({
	state: 'absent',
	seen_at: null,
	interval_seconds: null,
	mode: null,
	image: null,
	pinned: null,
	verify: null,
	running_digest: null,
});

/** alive ⇔ now − seen_at ≤ max(3 × interval, ALIVE_FLOOR_SECONDS). */
export function heartbeatIsAlive(beat: StoredHeartbeat, now: Date): boolean {
	const window = Math.max(3 * beat.interval_seconds, ALIVE_FLOOR_SECONDS) * 1000;
	return now.getTime() - Date.parse(beat.seen_at) <= window;
}

export async function readHostUpdaterState(
	now: Date,
	dir: string = imageUpdateDir(),
): Promise<HostUpdaterView> {
	const beat = await readValid(dir, HEARTBEAT_FILE, validStoredHeartbeat, HEARTBEAT_SKEW);
	if (beat === null) return { ...NO_HOST_UPDATER };
	const { schema: _schema, ...fields } = beat;
	return { ...fields, state: heartbeatIsAlive(beat, now) ? 'alive' : 'stale' };
}

/** Store a heartbeat from the host (validated; seen_at is OURS, never the host's). */
export async function recordHeartbeat(
	raw: unknown,
	now: Date,
	dir: string = imageUpdateDir(),
): Promise<boolean> {
	const beat = withoutSkew(raw, HEARTBEAT_SKEW);
	if (!validHeartbeat(beat)) return false;
	await writeChannelFile(dir, HEARTBEAT_FILE, { ...beat, seen_at: now.toISOString() });
	return true;
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/** The pending request as the panel shows it (design 5.5). */
export interface PendingRequestView extends Omit<ImageUpdateRequest, 'schema'> {
	state: 'requested' | 'claimed';
	claimed_at: string | null;
}

/** The one refusal of a door that may not run beside an image update (door_class.ts, run/executor.ts). */
export const IMAGE_UPDATE_OUTSTANDING = Object.freeze({
	rule: 'image_update_outstanding',
	sentence:
		'An image update is requested or running on the host — cancel the pending request from the Update panel, or let the host finish it, first. If the host updater is switched off, run ./deploy/dedalo-image-updater.sh run once on the host: it closes a request nobody finished',
});

/** Is any request pending or in flight (files present, valid or not)? */
export function requestOutstanding(dir: string = imageUpdateDir()): boolean {
	return existsSync(join(dir, REQUEST_FILE)) || existsSync(join(dir, INFLIGHT_FILE));
}

/** The claimed request first (it is what is running), else the pending one, else null. */
export async function readPendingRequest(
	dir: string = imageUpdateDir(),
): Promise<PendingRequestView | null> {
	const inflight = await readValid(dir, INFLIGHT_FILE, validInflight);
	if (inflight !== null) {
		const { schema: _schema, ...fields } = inflight;
		return { ...fields, state: 'claimed' };
	}
	const request = await readValid(dir, REQUEST_FILE, validRequest);
	if (request === null) return null;
	const { schema: _schema, ...fields } = request;
	return { ...fields, state: 'requested', claimed_at: null };
}

export type WriteRequestResult =
	| { ok: true }
	| { ok: false; reason: 'request_pending' | 'invalid' };

const CHANNEL_LOCK_FILE = 'channel.lock';
const CHANNEL_LOCK_STALE_MS = 60_000;

/** Reclaim a stale channel lockfile; returns false when live and not reclaimed. */
async function tryReclaimStaleChannelLock(lockPath: string): Promise<boolean | null> {
	try {
		if (Date.now() - (await stat(lockPath)).mtimeMs > CHANNEL_LOCK_STALE_MS) {
			await unlink(lockPath);
			return true;
		}
		return false;
	} catch {
		// swallow:probe vanished lock file during stale check returns null to trigger retry
		return null;
	}
}

/** Acquire an exclusive O_EXCL channel lockfile within the retry budget. */
async function acquireChannelLockHandle(
	lockPath: string,
): Promise<Awaited<ReturnType<typeof open>> | null> {
	for (let attempt = 0; attempt < 20; attempt++) {
		try {
			return await open(lockPath, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
		} catch (error) {
			// swallow:probe EEXIST retries lock acquisition until attempt budget expires
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			if (attempt === 0 && (await tryReclaimStaleChannelLock(lockPath)) !== false) continue;
			await Bun.sleep(25);
		}
	}
	return null;
}

/** Close lock handle and best-effort unlink lockfile. */
async function releaseChannelLock(
	handle: Awaited<ReturnType<typeof open>>,
	lockPath: string,
): Promise<void> {
	await handle.close();
	try {
		await unlink(lockPath);
	} catch {
		// swallow:cleanup channel lock file already removed by owner
	}
}

/** SEC7-223: coordinate writeRequest() and claimRequest() with an O_EXCL lockfile (async fs). */
async function withChannelLock<T>(dir: string, fn: () => Promise<T>): Promise<T | 'busy'> {
	await mkdir(dir, { recursive: true, mode: IMAGE_UPDATE_DIR_MODE });
	const lockPath = join(dir, CHANNEL_LOCK_FILE);
	const handle = await acquireChannelLockHandle(lockPath);
	if (handle === null) return 'busy';
	try {
		return await fn();
	} finally {
		await releaseChannelLock(handle, lockPath);
	}
}

/** Record a request — refused while another is pending or in flight (SEC7-223). */
export async function writeRequest(
	request: ImageUpdateRequest,
	dir: string = imageUpdateDir(),
): Promise<WriteRequestResult> {
	if (!validRequest(request)) return { ok: false, reason: 'invalid' };
	const locked = await withChannelLock(dir, async () => {
		if (existsSync(join(dir, INFLIGHT_FILE))) return false;
		const wrote = await writeChannelFileExclusive(dir, REQUEST_FILE, request);
		if (!wrote) return false;
		if (existsSync(join(dir, INFLIGHT_FILE))) {
			removeChannelFile(dir, REQUEST_FILE);
			return false;
		}
		return true;
	});
	return locked === true ? { ok: true } : { ok: false, reason: 'request_pending' };
}

/** Why a cancel is refused — part of the closed refusal id set (update_code.ts IMAGE_REQUEST_REFUSALS). */
export type CancelRefusal = 'request_claimed' | 'no_request';

export type CancelResult = { ok: true } | { ok: false; reason: CancelRefusal };

/** Remove an UNCLAIMED request. A claimed one is already running on the host. */
export function cancelRequest(dir: string = imageUpdateDir()): CancelResult {
	if (existsSync(join(dir, INFLIGHT_FILE))) return { ok: false, reason: 'request_claimed' };
	if (removeChannelFile(dir, REQUEST_FILE)) return { ok: true };
	// lost the race against `claim` (it renamed the file away), or there was none
	return {
		ok: false,
		reason: existsSync(join(dir, INFLIGHT_FILE)) ? 'request_claimed' : 'no_request',
	};
}

export type ClaimResult =
	| { kind: 'claimed'; inflight: ImageUpdateInflight }
	| { kind: 'none' }
	| { kind: 'busy' }
	| { kind: 'malformed' };

/** The outcome a request that cannot be read is answered with. */
function malformedRequestOutcome(now: Date): ImageUpdateOutcome {
	const stamp = now.toISOString();
	return {
		schema: 1,
		request_id: null,
		from: '',
		to: '',
		mode: null,
		image: '',
		status: 'refused',
		detail: 'malformed_request',
		backup: null,
		digest: null,
		started_at: stamp,
		finished_at: stamp,
	};
}

/** Test seam: a hook run immediately before the claim's rename (the claim window). */
export interface ClaimSeams {
	beforeRename?: () => Promise<void> | void;
}

/**
 * Claim the pending request for the host updater. The claim is a RENAME
 * (request.json → inflight.json), so it and a concurrent cancel cannot both
 * win. The rename comes FIRST and the claimed inflight.json is what is read,
 * validated and stamped with `claimed_at`: a request read before the rename
 * could be cancelled and replaced in between, and the claim would then
 * install the cancelled request over the new one (U-43).
 */
export async function claimRequest(
	now: Date,
	dir: string = imageUpdateDir(),
	seams: ClaimSeams = {},
): Promise<ClaimResult> {
	const locked = await withChannelLock<ClaimResult>(dir, async () => {
		if (existsSync(join(dir, INFLIGHT_FILE))) return { kind: 'busy' };
		if (!existsSync(join(dir, REQUEST_FILE))) return { kind: 'none' };
		await seams.beforeRename?.();
		if (!renameRequestToInflight(dir)) return { kind: 'none' }; // cancelled before the rename
		const read = await readChannelFile(dir, INFLIGHT_FILE);
		if (read.state !== 'ok' || !validRequest(read.value)) {
			removeChannelFile(dir, INFLIGHT_FILE);
			await recordOutcome(malformedRequestOutcome(now), now, dir);
			return { kind: 'malformed' };
		}
		const inflight: ImageUpdateInflight = { ...read.value, claimed_at: now.toISOString() };
		await writeChannelFile(dir, INFLIGHT_FILE, inflight);
		return { kind: 'claimed', inflight };
	});
	return locked === 'busy' ? { kind: 'busy' } : locked;
}

/** The claim's one atomic step; false when there was no request.json to move. */
function renameRequestToInflight(dir: string): boolean {
	try {
		renameSync(join(dir, REQUEST_FILE), join(dir, INFLIGHT_FILE));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
}

export type OrphanResult =
	| { kind: 'orphan'; inflight: ImageUpdateInflight }
	| { kind: 'none' }
	| { kind: 'malformed' };

/**
 * An inflight request nobody finished (the host died mid-update). The host
 * records it as failed/interrupted through `outcome`. An inflight that cannot
 * be read is answered here, with a request id of null, and cleared.
 */
export async function orphanInflight(
	now: Date,
	dir: string = imageUpdateDir(),
): Promise<OrphanResult> {
	const read = await readChannelFile(dir, INFLIGHT_FILE);
	if (read.state === 'absent') return { kind: 'none' };
	if (read.state === 'ok' && validInflight(read.value))
		return { kind: 'orphan', inflight: read.value };
	removeChannelFile(dir, INFLIGHT_FILE);
	await recordOutcome(
		{ ...malformedRequestOutcome(now), status: 'failed', detail: 'interrupted' },
		now,
		dir,
	);
	return { kind: 'malformed' };
}

/**
 * Record an outcome (validated; recorded_at is OURS) — a reason only a newer host
 * script knows keeps its status (OUTCOME_SKEW). When it answers the request in
 * flight, that request is done and its file goes.
 */
export async function recordOutcome(
	raw: unknown,
	now: Date,
	dir: string = imageUpdateDir(),
): Promise<boolean> {
	const outcome = withoutSkew(raw, OUTCOME_SKEW);
	if (!validOutcome(outcome)) return false;
	await writeChannelFile(dir, OUTCOME_FILE, { ...outcome, recorded_at: now.toISOString() });
	const inflight = await readValid(dir, INFLIGHT_FILE, validInflight);
	if (inflight !== null && outcome.request_id === inflight.id)
		removeChannelFile(dir, INFLIGHT_FILE);
	return true;
}

/** The last recorded outcome, or null. */
export async function readLastOutcome(
	dir: string = imageUpdateDir(),
): Promise<StoredOutcome | null> {
	return readValid(dir, OUTCOME_FILE, validStoredOutcome, OUTCOME_SKEW);
}

/** Everything the panel and `status` report about the channel. */
export interface ChannelStatus {
	host_updater: HostUpdaterView;
	request: PendingRequestView | null;
	last_outcome: StoredOutcome | null;
}

export async function readChannelStatus(
	now: Date,
	dir: string = imageUpdateDir(),
): Promise<ChannelStatus> {
	const [hostUpdater, request, lastOutcome] = await Promise.all([
		readHostUpdaterState(now, dir),
		readPendingRequest(dir),
		readLastOutcome(dir),
	]);
	return { host_updater: hostUpdater, request, last_outcome: lastOutcome };
}
