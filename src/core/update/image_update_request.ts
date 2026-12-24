/**
 * THE PANEL'S IMAGE-UPDATE REQUEST — what "Request this update" does on a
 * container installation (installer unification D3/D4, 2026-10-09).
 *
 * The engine never updates its own image (it has no docker access, by design).
 * It RECORDS a request in the image-update channel (image_update_channel.ts);
 * the opt-in host updater claims it within a minute and runs
 * deploy/dedalo-image-update.sh — backup, pull or build, health, rollback —
 * from the operator's OWN `.dedalo.env`. What a request can choose is a
 * version and nothing else: the repository, the mode, every flag and every
 * ref are the host's.
 *
 * THE GATES, in order, each the one its neighbours already use:
 *   1. checkUpdatePreconditions — superuser + maintenance mode, the code
 *      update's own gate (preconditions.ts);
 *   2. the deployment channel is `image` (channel.ts, the `channel` check's
 *      predicate) — a tree-swap install updates through the swap;
 *   3. the host updater is ALIVE (its heartbeat) — a request nobody will
 *      claim would sit there until the next unrelated install;
 *   4. nothing is pending or in flight — one update at a time;
 *   4b. the RUN DOOR (RCY-076): the door class is `update_run`, whose rules
 *      are the update run's own — so it asks what run/start.ts asks
 *      (journal.ts runDoorBlock: an unclosed NEEDS_DB_RESTORE run, an open
 *      code-rollback order against this tree (RCY-078), a torn journal, a run
 *      in flight) and takes the UPDATE_RUN lock (lock.ts) for
 *      the write, re-asking the journal under it. A held lock is a destructive
 *      job (move/reset/ontology import) or a run in progress: the host updater
 *      would replace the container under it. Ids `restore_pending`,
 *      `rollback_ordered`, `journal_unreadable`, `run_in_flight`, `run_locked`. The host updater
 *      claims later; a destructive door that starts between the request and
 *      the claim is the destructive door's own question (door_class.ts);
 *   5. a developer (-dev) target is refused, whatever the installation runs:
 *      Docker has no nightly images (VERSIONING_SPEC §2, §3, S3). Its own id,
 *      `nightly_image` (never `version_refused`: that one's remedy — install
 *      the releases in order — never yields a nightly image), carrying
 *      nightlyImageMessage (update/release_identity.ts). The host
 *      updater refuses the same tags (deploy/dedalo-image-updater.sh
 *      host_floor_refusal);
 *   6. the target is a legal step of the IDENTITY walk from what this engine
 *      calls itself (version_walk.ts identityWalkRefusal, THE rule the tree
 *      swap and the host CLI's check-target use): a prerelease target is
 *      named by its release identity (`release`, a prerelease item's own —
 *      code_manifest.ts), never by the bare triple its `version` carries;
 *   7. the installed data version equals the one this code declares
 *      (preconditions.ts requireDataVersionCurrent, U-04 — THE door the tree
 *      swap refuses on; RCX-150): a pending rung, a database ahead of the code,
 *      one from an unreachable older major or an unreadable version refuses
 *      with that verdict's own id (`data_version_<state>` — each needs its own
 *      remedy, W9 review3 #4), the door's sentence carried. The host's
 *      check-target (a DB-free leaf CLI) answers the same ids from the running
 *      engine's /health `data_version.state` (scripts/ops/image_update_channel.ts,
 *      RCY-075 — the RCX-150 host half), so a host-run `--version` update is
 *      gated alike.
 * Refusals are returned as machine ids; the widget turns them into
 * `update.image_request_refused` with the id in `details.refusal`, the client
 * words them (update_code_image_refused_<id>).
 *
 * Gate: test/unit/image_update_request_native.test.ts.
 */

import { randomUUID } from 'node:crypto';
import { projectRoot } from '../../config/env.ts';
import { DedaloError, isDedaloError } from '../errors/index.ts';
import { type Principal, SUPERUSER_ID } from '../security/permissions.ts';
import type { DataVersionStateName } from './boot_state.ts';
import { DEDALO_ENGINE_VERSION } from './build_stamp.ts';
import { type DeploymentChannel, detectDeploymentChannel } from './channel.ts';
import {
	type CancelResult,
	cancelRequest,
	type ImageUpdateRequest,
	imageUpdateDir,
	type PendingRequestView,
	readHostUpdaterState,
	readPendingRequest,
	requestOutstanding,
	writeRequest,
} from './image_update_channel.ts';
import { checkUpdatePreconditions, requireDataVersionCurrent } from './preconditions.ts';
import { nightlyImageMessage, parseReleaseVersion } from './release_identity.ts';
import { type RunDoorBlock, runDoorBlock, updateRunsRoot } from './run/journal.ts';
import { tryAcquireUpdateRunLock, type UpdateRunLock } from './run/lock.ts';
import { type ImageTag, parseImageTag, type WalkRefusal, walkRefusalOf } from './version_walk.ts';

/** Why a request is refused — the closed id set the client labels. */
export type ImageRequestRefusal =
	| 'not_image_channel'
	| 'host_updater_not_alive'
	| 'request_pending'
	| 'malformed_version'
	| 'version_refused'
	| 'nightly_image'
	| RunDoorRefusal
	| DataVersionRefusal;

/** Gate 4b's ids: the run door's own reasons (journal.ts RunDoorBlock) plus a held lock. */
export type RunDoorRefusal = RunDoorBlock['reason'] | 'run_locked';

/**
 * The data-version door's refusal, one id per verdict (each says its own
 * remedy) — DERIVED from the verdict type (W9 review4 #6): a new verdict is a
 * new id, and the exhaustive map below fails `tsc` until it is named.
 */
export type DataVersionRefusal = `data_version_${Exclude<DataVersionStateName, 'ok'>}`;

/** Every refused verdict → its id (exhaustive: a missing verdict is a type error). */
const DATA_VERSION_REFUSALS: Readonly<
	Record<Exclude<DataVersionStateName, 'ok'>, DataVersionRefusal>
> = Object.freeze({
	pending: 'data_version_pending',
	ahead: 'data_version_ahead',
	unreachable: 'data_version_unreachable',
	unknown: 'data_version_unknown',
});

/** The closed data-version ids, from the map (the gate walks them). */
export const DATA_VERSION_REFUSAL_IDS: readonly DataVersionRefusal[] = Object.freeze(
	Object.values(DATA_VERSION_REFUSALS),
);

export type ImageRequestResult =
	| { ok: true; request: PendingRequestView }
	| {
			ok: false;
			reason: ImageRequestRefusal;
			walk?: WalkRefusal;
			message?: string;
	  };

/** Test seams — production passes none. */
export interface ImageRequestSeams {
	channel?: DeploymentChannel;
	dir?: string;
	now?: Date;
	/**
	 * The RELEASE IDENTITY the walk starts from (default: this engine's own,
	 * build_stamp.ts DEDALO_ENGINE_VERSION) — a gate pins it, because the
	 * checkout a suite runs in is `.dev` on a branch and the tag on a release commit.
	 */
	running?: string;
	/** The installed data version the U-04 gate reads (default: the strict DB read). */
	installedDataVersion?: () => Promise<number[]>;
	/**
	 * The data-version door itself (default: preconditions.ts
	 * requireDataVersionCurrent) — a gate plants a refusal whose rule names no
	 * verdict, to prove it is thrown, never narrowed (W9 review5 #2/#4).
	 */
	dataVersionDoor?: (installedDataVersion?: () => Promise<number[]>) => Promise<unknown>;
	/** The update-run journals root gate 4b reads (default: run/journal.ts updateRunsRoot). */
	runsRoot?: string;
	/** The UPDATE_RUN lock gate 4b takes (default: run/lock.ts tryAcquireUpdateRunLock). */
	acquireRunLock?: () => Promise<UpdateRunLock | null>;
}

/** The tag suffix of each channel a manifest item can carry (an absent channel is a release). */
const CHANNEL_SUFFIX: Readonly<Record<string, string>> = Object.freeze({ master: '', dev: '-dev' });

/**
 * The target the options name, or null: `{version:'X.Y.Z', channel?:'master'|'dev'}`,
 * or a prerelease `{version:'X.Y.Z', channel:'prerelease', release:'X.Y.Z-beta.N'}`
 * — the manifest item's own fields (code_manifest.ts CodeReleaseItem), whose
 * `release` must be a prerelease OF that `version`: the image tag IS the
 * identity (release_identity.ts imageTagOf), and a release naming another
 * triple would pick one image while the walk judged another.
 */
export function requestedTag(options: Record<string, unknown>): ImageTag | null {
	const version = options.version;
	if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) return null;
	if (options.channel === 'prerelease') return prereleaseTag(version, options.release);
	const suffix = CHANNEL_SUFFIX[String(options.channel ?? 'master')];
	return suffix === undefined ? null : parseImageTag(`${version}${suffix}`);
}

/** A prerelease target: its identity, a prerelease of `version`, as a tag. */
function prereleaseTag(version: string, release: unknown): ImageTag | null {
	if (typeof release !== 'string') return null;
	const parsed = parseReleaseVersion(release);
	if (parsed === null || parsed.prerelease === null || parsed.triple.join('.') !== version)
		return null;
	return parseImageTag(release);
}

/** Gates 2-4: the state of this installation, before the target is looked at. */
async function stateRefusal(
	seams: ImageRequestSeams,
	dir: string,
): Promise<ImageRequestRefusal | null> {
	if ((seams.channel ?? detectDeploymentChannel(projectRoot)) !== 'image')
		return 'not_image_channel';
	if ((await readHostUpdaterState(seams.now ?? new Date(), dir)).state !== 'alive')
		return 'host_updater_not_alive';
	return requestOutstanding(dir) ? 'request_pending' : null;
}

/** Gate 5: Docker has no nightly images — a -dev target is refused, whatever runs now (S3). */
function devImageRefusal(target: ImageTag): ImageRequestResult | null {
	if (target.channel !== 'dev') return null;
	return { ok: false, reason: 'nightly_image', message: nightlyImageMessage(target.tag) };
}

/** The request record a valid target becomes. */
function requestRecord(target: ImageTag, principal: Principal, now: Date): ImageUpdateRequest {
	return {
		schema: 1,
		id: randomUUID(),
		tag: target.tag,
		version: target.version,
		channel: target.channel,
		from_version: DEDALO_ENGINE_VERSION,
		requested_at: now.toISOString(),
		requested_by: principal.userId,
	};
}

/**
 * Write the request; a pending one makes it `request_pending`. The record is
 * built here from validated parts, so its own validation failing is an engine
 * defect, never an operator's refusal.
 */
async function writeTarget(
	target: ImageTag,
	principal: Principal,
	now: Date,
	dir: string,
): Promise<ImageRequestResult> {
	const written = await writeRequest(requestRecord(target, principal, now), dir);
	if (written.ok)
		return { ok: true, request: (await readPendingRequest(dir)) as PendingRequestView };
	if (written.reason === 'request_pending') return { ok: false, reason: 'request_pending' };
	throw new DedaloError('internal.invariant', {
		message: `image update request for ${target.tag} failed its own validation (from ${DEDALO_ENGINE_VERSION})`,
		coordinates: { module: 'core/update/image_update_request.ts' },
	});
}

/** Gate 6 and the write. */
async function recordTarget(
	target: ImageTag,
	principal: Principal,
	seams: ImageRequestSeams,
	dir: string,
): Promise<ImageRequestResult> {
	const walk = walkRefusalOf(
		seams.running ?? DEDALO_ENGINE_VERSION,
		target.identity,
		target.channel,
	);
	if (walk !== null) return { ok: false, reason: 'version_refused', walk };
	const result = await writeTarget(target, principal, seams.now ?? new Date(), dir);
	// the request is an instruction to replace the running code: who asked is
	// logged loudly, like the backup waiver (code_update.ts)
	if (result.ok)
		console.warn(
			`[image_update] user ${principal.userId} requested the image update to ${target.tag} (host updater will claim it)`,
		);
	return result;
}

/**
 * Record an image-update request. THROWS the preconditions' own typed errors
 * (perm.superuser_required / maintenance.mode_required); every other refusal
 * is a returned id.
 */
export async function requestImageUpdate(
	options: Record<string, unknown>,
	principal: Principal,
	seams: ImageRequestSeams = {},
): Promise<ImageRequestResult> {
	checkUpdatePreconditions(principal);
	const dir = imageUpdateDir(seams.dir);
	const refusal = await stateRefusal(seams, dir);
	if (refusal !== null) return { ok: false, reason: refusal };
	const target = requestedTag(options);
	if (target === null) return { ok: false, reason: 'malformed_version' };
	const devRefusal = devImageRefusal(target);
	if (devRefusal !== null) return devRefusal;
	const dataRefusal = await dataVersionRefusal(seams);
	if (dataRefusal !== null) return dataRefusal;
	return underRunDoor(seams, async () => {
		// SEC7-223: re-check pending/in-flight request state under the UPDATE_RUN lock.
		if (requestOutstanding(dir)) {
			return {
				ok: false,
				reason: 'request_pending',
				message:
					'An image update request is already pending or running: wait for it to finish before queueing another.',
			};
		}
		return recordTarget(target, principal, seams, dir);
	});
}

/**
 * Gate 4b (RCY-076): the run door's answer before AND under the UPDATE_RUN lock,
 * then `write` while the lock is held — the same order as executor.ts
 * startPlannedRun (a run that released the lock in its restart window still
 * shows in its journal).
 */
async function underRunDoor(
	seams: ImageRequestSeams,
	write: () => Promise<ImageRequestResult>,
): Promise<ImageRequestResult> {
	const root = seams.runsRoot ?? updateRunsRoot();
	const before = await runDoorRefusal(root);
	if (before !== null) return before;
	const lock = await (seams.acquireRunLock ?? tryAcquireUpdateRunLock)();
	if (lock === null) {
		return {
			ok: false,
			reason: 'run_locked',
			message:
				'An update run or a destructive maintenance operation holds the update lock: let it end before requesting the image update.',
		};
	}
	try {
		return (await runDoorRefusal(root)) ?? (await write());
	} finally {
		await lock.release();
	}
}

/** The run door's block as this module's refusal (its reason is the id), or null. */
async function runDoorRefusal(root: string): Promise<ImageRequestResult | null> {
	const block = await runDoorBlock(root);
	if (block === null) return null;
	return { ok: false, reason: block.reason, message: runDoorMessage(block) };
}

/** The operator sentence of a run-door block (the start door's own wording). */
function runDoorMessage(block: RunDoorBlock): string {
	if (block.reason === 'restore_pending')
		return `Update run ${block.run_id} needs a database restore: restore it, then close the run with: bun run update abort <note>.`;
	if (block.reason === 'rollback_ordered')
		return `Update run ${block.run_id} ordered this code version out (ROLLED_BACK_CODE): wait until the previous version is back, or keep this one on purpose by closing the run (bun run update abort <note>), before requesting the image update.`;
	if (block.reason === 'run_in_flight')
		return `Update run ${block.run_id} is ${block.state}: resume or end it before requesting the image update.`;
	return `The run journal ${block.file} cannot be read (${block.cause}): a human must look at it first.`;
}

/**
 * RCX-150 (U-04): the tree swap's own data-version door, asked here too — the
 * image channel walked the code past a pending (or ahead) data rung. The door's
 * typed refusal becomes this module's returned id, its sentence and verdict kept.
 */
async function dataVersionRefusal(seams: ImageRequestSeams): Promise<ImageRequestResult | null> {
	try {
		await (seams.dataVersionDoor ?? requireDataVersionCurrent)(seams.installedDataVersion);
		return null;
	} catch (error) {
		if (!isDedaloError(error) || error.code !== 'update.refused') throw error;
		return {
			ok: false,
			reason: dataVersionRefusalId(error.coordinates),
			message: String(error.publicMessage ?? '').replace(/^Error\. /, ''),
		};
	}
}

/**
 * The door's rule IS the id (data_version_<state>). A rule outside the closed
 * set is an engine defect (the door and this map disagree) — thrown, never
 * narrowed into another verdict's id and remedy (W9 review4 #6).
 */
function dataVersionRefusalId(coordinates: unknown): DataVersionRefusal {
	const rule = String((coordinates as { rule?: unknown } | undefined)?.rule ?? '');
	if ((DATA_VERSION_REFUSAL_IDS as readonly string[]).includes(rule))
		return rule as DataVersionRefusal;
	throw new DedaloError('internal.invariant', {
		message: `image update request: the data-version door refused with rule '${rule}', which names no data_version_<state> id`,
		coordinates: { module: 'core/update/image_update_request.ts', rule },
	});
}

/**
 * Withdraw an UNCLAIMED request. Superuser only — and deliberately NOT the
 * maintenance-mode half of checkUpdatePreconditions: withdrawing an update is
 * never the risky direction, and it is the way out of the switch that an
 * outstanding request holds on (door_class.ts refuseLiftedUnderWork, RDA-1197);
 * a request must stay withdrawable whatever the state file says. (The `maintenance:
 * false` flag is a shrink-only census in update_preconditions.test.ts; this
 * door asks the superuser question alone instead of joining it.)
 */
export function cancelImageUpdateRequest(
	principal: Principal,
	seams: Pick<ImageRequestSeams, 'dir'> = {},
): CancelResult {
	if (principal.userId !== SUPERUSER_ID) {
		throw new DedaloError('perm.superuser_required', { coordinates: { user: principal.userId } });
	}
	const result = cancelRequest(imageUpdateDir(seams.dir));
	if (result.ok)
		console.warn(
			`[image_update] user ${principal.userId} cancelled the pending image update request`,
		);
	return result;
}
