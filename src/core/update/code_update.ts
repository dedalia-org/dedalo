/**
 * Code-update ENGINE (UPDATE_PROCESS Phase 4 — PHP update_code::update_code).
 * Downloads the selected release archive, VERIFIES its sha256, PRE-VALIDATES
 * every zip entry (zipinfo) so no unsafe or symlink entry is ever extracted,
 * extracts into a QUARANTINE dir, installs its dependencies THERE, boots the
 * quarantine once (smoke_boot.ts), swaps it onto the TS tree (rename-based;
 * old tree backed up), writes the ROLLBACK SENTINEL, and restarts so the
 * supervisor boots the new code.
 *
 * CLEAN-ONLY (2026-08-23; WC-2026-08-23-update-mode-clean-only): the
 * incremental (`cpSync` overlay) mode is DELETED, not optional. An overlay
 * never deletes files the release removed, so the "updated" tree is a
 * superposition of two releases — and, worse, it CANNOT be rolled back: there
 * is no backup tree to restore, which is incompatible with the rollback
 * contract below. Clean rename-swap is the only path.
 *
 * SECURITY POSTURE (Opus-designed; deliberately STRICTER than PHP — WC-024):
 *  - TLS-on, origin-pinned, redirect-refused, capped download (code_download.ts).
 *  - sha256 verification against the manifest hash (PHP verifies nothing).
 *  - ZIP magic sniff (PK\x03\x04) before extraction.
 *  - Entry PRE-VALIDATION via `zipinfo`: reject any absolute/`..`/non-
 *    `dedalo_code/`-prefixed name and any SYMLINK-mode entry BEFORE extracting
 *    — closes the info-zip symlink-write-through escape (no zip lib in deps;
 *    adding one is spike-gated). Post-extraction walk is a belt over that.
 *  - Extraction into a quarantine dir, never over the live tree; rename-based
 *    swap with the old tree backed up (same-device asserted for atomicity),
 *    and a failed second rename RESTORES the backup in place.
 *  - Live swap REFUSED without a supervisor (a self-exit would not restart).
 *
 * DATA-SAFETY GATES (2026-08-23, the runtime-path census era):
 *  - `runtimePathsInsideTree(targetRoot)` non-empty → refuse: the swap would
 *    carry live runtime data (media, state, sessions…) into the backup.
 *  - A `backupRoot` inside `targetRoot` → refuse (its own swap would move it).
 *  - ROOT WHITELIST: any top-level entry of `targetRoot` that is neither
 *    shipped by the release, nor preserved/census-registered, nor RETIRED
 *    (recorded in the live tree's own install stamp as shipped by the release
 *    it was installed from, 2026-10-07), refuses the swap — this is what
 *    catches `.dedalo.env`, `acc/`, stray `*.log` files before they vanish
 *    into a backup dir. A tree without a recorded root list cannot prove a
 *    retirement, so there every unshipped entry still refuses. NESTED entries under a shipped
 *    dir (e.g. `deploy/certs/*`) are covered by a SECRET-PATTERN walk
 *    (THE secret shape, secret_shape.ts — `certs/` dirs, key/certificate
 *    extensions in any case, `.env*`; the image lane reads the same): a full nested
 *    diff is impossible without the OLD release's manifest — a file the new
 *    release legitimately REMOVED is indistinguishable from an operator
 *    drop-in — so only secret-shaped untracked entries refuse. That is the
 *    honest limit of the nested check.
 *  - `image` deployment channel (channel.ts) → refuse: a swap inside a
 *    container image lands in the writable layer and is discarded on the next
 *    recreation.
 *
 * ROLLBACK CONTRACT (deploy/dedalo-code-rollback.sh + boot_confirm.ts): the
 * sentinel `<backupRoot>/last_code_update.json` is written `status:"pending"`,
 * AWAITED AND VERIFIED, **BEFORE the first swap rename**, naming the
 * `backupDir` the swap INTENDS to create (the rollback script tolerates a
 * backupDir that does not exist yet). A failed sentinel write refuses the
 * update while the live tree is still UNTOUCHED — strictly better than the
 * old post-swap write, which left two crash windows (dead between the two
 * renames with no sentinel; dead after them with no sentinel) in which the
 * supervisor-side rollback found nothing to do. When the swap fails and the
 * old tree is fully restored in place, the pending sentinel is retracted
 * (best-effort — a leftover pending sentinel naming a nonexistent backupDir
 * is tolerated by the script). The BACKUP keeps its old `node_modules` (no longer carried forward — the
 * quarantine installs its own), which is exactly what makes the rollback
 * script's `mv backupDir targetRoot; systemctl start` yield a BOOTABLE server
 * with no network and no `bun install`. LOAD-BEARING: if that ever changes,
 * deploy/dedalo-code-rollback.sh changes with it.
 *
 * REUSED BY code_restore.ts (2026-08-25): the swap machinery below is exported
 * — `codeStagingDir`, `assertSwapPreconditions`/`swapPreconditionsWithFrame`,
 * `resolveBackupRootOrRefuse`, `acquireRunLockOrRefuse` (the SAME run lock, so
 * a restore and an update can never interleave), `prepareStagingDirOrRefuse`,
 * `backupDirName`, `installedDigestOf`, `sentinelGuardedSwap`,
 * `createPhaseTracker`, `cleanStagingDir`, `errorText`,
 * `refuseUnaccountedLiveEntries` — because a restore is this pipeline run in
 * reverse. It must never grow a second copy of any of it. The LIVE-TREE gates
 * in particular are about the SWAP, not about the archive: whatever moves the
 * live tree aside owes the operator the same refusal (2026-08-25 review — the
 * restore path shipped without them and would have carried `certs/` and
 * operator drop-ins into a backup dir in silence).
 *
 * The engine is seam-driven (`targetRoot`/`backupRoot`/`restart`/`verifySha`/
 * `supervised`/`installDeps`/`smokeBoot`/`channel`/`renameIntoPlace`) so tests
 * drive the full pipeline against a TEMP tree — the live projectRoot swap is
 * an operator drill (ledgered), never an automated test.
 */

import { createHash } from 'node:crypto';
import {
	closeSync,
	existsSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	type Stats,
	statSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { config } from '../../config/config.ts';
import {
	liveProcessEnv,
	privateDir,
	processEnvValue,
	projectRoot,
	readEnv,
} from '../../config/env.ts';
import { isRegexWhitespace } from '../../config/linear_text.ts';
import { toDedaloError, wireMessage } from '../errors/convert.ts';
import { DedaloError, ok } from '../errors/index.ts';
import type { ApiEnvelope } from '../errors/schema.ts';
import { holdFileLock } from '../files/atomic_json.ts';
import { readBoundedSync } from '../files/bounded_read.ts';
import { writeTextFileDurablyAsync } from '../files/durable_async.ts';
import { dirIsWritable } from '../install/dir_probe.ts';
import { runtimePathsInsideTree } from '../install/runtime_paths.ts';
import { lineTerminatorFrom, skipWhile } from '../install/text_scan.ts';
import { parseWritableRootsManifest } from '../install/writable_roots.ts';
import { isValidName } from '../security/name_grammar.ts';
import type { Principal } from '../security/permissions.ts';
import { currentRequestContext } from '../security/request_context.ts';
import { DEDALO_ENGINE_VERSION, readReleaseIdentityOf } from './build_stamp.ts';
import { type DeploymentChannel, detectDeploymentChannel } from './channel.ts';
import {
	parseDeclaredDataTriple,
	parseDeclaredReleaseTriple,
	VERSION_TS_PATH,
} from './code_build_plan.ts';
import { downloadReleaseArchive } from './code_download.ts';
import { type ReleaseArchiveName, releaseArchiveNameOf } from './code_manifest.ts';
import { type CodeManifestReader, pinToMasterManifest } from './code_manifest_pin.ts';
import {
	availableBytesAt,
	checkUpdateSpace,
	formatGb,
	looksLikeNoSpace,
	type SpaceSeams,
} from './disk_space.ts';
import {
	INSTALL_STAMP_PATH,
	INSTALLED_CHANNEL,
	type InstallChannel,
	installedRootEntriesOf,
	isInstallChannel,
	readInstallStampOf,
} from './install_stamp.ts';
import { engineOwnsInstall } from './ownership.ts';
import {
	type BackupVerifyOptions,
	backupFreshnessWithin,
	checkUpdatePreconditions,
	type Freshness,
	PANEL_WAIT_MS,
	type PendingFreshness,
	requireDataVersionCurrent,
	requireFreshBackup,
} from './preconditions.ts';
import { writePublicationManifest } from './publication_manifest.ts';
import { refuseUpdate, rethrowOrRefuseUpdate } from './refuse.ts';
import { parseReleaseVersion } from './release_identity.ts';
import { codeRunLockPath, codeStagingDir } from './restore_points.ts';
import { isSecretShapedName } from './secret_shape.ts';
import { smokeBootQuarantine } from './smoke_boot.ts';
import { isSupervised, supervisorRefusalMessage } from './supervision.ts';
import { parseVersionString } from './version.ts';
import { assertLinearUpgrade, identityWalkRefusal } from './version_walk.ts';

// The walk rule moved to its leaf (version_walk.ts, 2026-10-09); re-exported so
// every existing caller keeps importing it from here. The swap asks the
// IDENTITY walk (identityWalkRefusal, 2026-10-18), which delegates to this data
// walk whenever a move crosses a data triple.
export { assertLinearUpgrade };

/**
 * A code-update SHAPE refusal (the archive's contents, the swap's filesystem).
 * `publicSentence` is what the operator running the update is told — a vetted
 * fact about the archive or the backup dir; `detail` is the same sentence
 * enriched with the offending entry name for the LOG only, so an extracted
 * path never reaches the wire.
 */
function refuseArchive(publicSentence: string, detail = publicSentence): never {
	throw new DedaloError('update.refused', {
		message: detail,
		publicMessage: publicSentence,
	});
}

const ARCHIVE_ROOT_PREFIX = 'dedalo_code/';
const MAX_ARCHIVE_ENTRIES = 50_000;
const MAX_EXTRACTED_TOTAL_BYTES = 1024 * 1024 * 1024;
/**
 * Root entries carried from the old tree into the new one across the swap.
 * `node_modules` is DELIBERATELY NOT here (2026-08-23): the quarantine carries
 * a freshly `bun install`ed one for the NEW release's lockfile, and the BACKUP
 * keeps the OLD tree's node_modules — which is exactly what makes the
 * supervisor-side rollback (deploy/dedalo-code-rollback.sh) bootable offline.
 */
/**
 * Root entries the swap PRESERVES across the rename (never shipped by a
 * release, never "unaccounted"). Exported because `status.ts` reports the live
 * tree's unaccounted root entries BEFORE a download — it must derive that list
 * from this set, never from a second copy that could drift.
 */
export const PRESERVE_ROOT_ENTRIES: ReadonlySet<string> = new Set(['.git']);

/**
 * OS METADATA the whitelist ignores — never operator data, never shipped by a
 * release (all three are in `.gitignore`). macOS plants `.DS_Store` in EVERY
 * directory Finder browses, so a bind-mounted install tree on a Mac host grows
 * one spontaneously: treating it as an unaccounted operator drop-in refused
 * real updates for a file with no content (measured 2026-08-28, the docker
 * museum stack — `Error. Unknown entries at the code-tree root … .DS_Store`).
 * NOT preserved: it rides into the backup with the old tree, which is where
 * junk belongs. `status.ts` filters the panel readout with the same set —
 * the report and the verdict must not disagree.
 */
export const IGNORED_ROOT_ENTRIES: ReadonlySet<string> = new Set([
	'.DS_Store',
	'Thumbs.db',
	'desktop.ini',
]);

/**
 * A root-anchored literal `export-ignore` rule: `/<name> … export-ignore …` —
 * the name (ROOT_RULE_NAME), then the attribute list (hasExportIgnoreAttribute).
 * The retired one-piece `^\/([^/\s*?[\\]+)\s+(?:.*\s)?export-ignore(?:\s|$)`
 * let `\s+` and `.*\s` split the same whitespace (W3 ReDoS lint).
 */
const ROOT_RULE_NAME = /^\/([^/\s*?[\\]+)/;
const EXPORT_IGNORE = 'export-ignore';

/** The `/<name>` of a root-anchored `export-ignore` rule line, or undefined. */
export function rootExportIgnoreName(line: string): string | undefined {
	const head = ROOT_RULE_NAME.exec(line);
	return head !== null && hasExportIgnoreAttribute(line.slice(head[0].length))
		? head[1]
		: undefined;
}

/**
 * `\s+(?:.*\s)?export-ignore(?:\s|$)` matched at the start of `rest`: a
 * whitespace run, then an `export-ignore` word preceded by whitespace and
 * followed by whitespace or the end, where nothing between the run and the
 * whitespace before the word is a line break (`.` reads none). One scan of
 * the occurrences, which stops past the first break.
 */
function hasExportIgnoreAttribute(rest: string): boolean {
	const runEnd = skipWhile(rest, 0, isRegexWhitespace);
	if (runEnd === 0) return false;
	const firstBreak = lineTerminatorFrom(rest, runEnd);
	for (
		let word = rest.indexOf(EXPORT_IGNORE, runEnd);
		word !== -1;
		word = rest.indexOf(EXPORT_IGNORE, word + 1)
	) {
		if (firstBreak !== -1 && word - 1 > firstBreak) return false;
		if (isExportIgnoreWord(rest, word)) return true;
	}
	return false;
}

/** Whitespace before `word`, and whitespace or the end after its `export-ignore`. */
function isExportIgnoreWord(rest: string, word: number): boolean {
	const after = rest.charAt(word + EXPORT_IGNORE.length);
	return isRegexWhitespace(rest.charAt(word - 1)) && (after === '' || isRegexWhitespace(after));
}

/**
 * Root entries the repo TRACKS but no release ships (2026-10-21): the
 * root-anchored `export-ignore` rules of the tree's own `.gitattributes`
 * (today the agent-alias symlinks `.claude` + `CLAUDE.md`). A CHECKOUT install
 * (docs/install/index.md) carries them; a release archive never does, so the
 * root whitelist read them as operator drop-ins and refused every in-app
 * update of a checkout. Repo-owned, not operator data: they ride the old tree
 * into the backup like a retired entry — but only as the SYMLINKS a checkout
 * carries (a real dir/file of that name is operator content and still refuses). Read from the INCOMING tree by the
 * swap, from the live tree by the panel (status.ts) — the same file, one rule,
 * no second list. A missing/unreadable file yields the empty set (refuse as
 * before: the safe direction).
 */
export function releaseExcludedRootEntriesOf(treeRoot: string): ReadonlySet<string> {
	let text: string;
	try {
		text = readFileSync(join(treeRoot, '.gitattributes'), 'utf8');
	} catch {
		return new Set();
	}
	const names = new Set<string>();
	for (const line of text.split('\n')) {
		const name = rootExportIgnoreName(line.trim());
		if (name !== undefined && name !== '.' && name !== '..') names.add(name);
	}
	return names;
}

/**
 * The pipeline's answer IS the wire body (the update_code widget's job payload
 * carries it verbatim), so it is ENVELOPE v2 — `data` is the installed release,
 * `msg` an extension key. Every gate REFUSES BY THROWING a registered
 * `update.*` / `request.invalid_options` code (./refuse.ts); nothing here
 * builds a failure body.
 */
export type CodeUpdateResponse = ApiEnvelope;

/** The current RQO's id (the widget dispatcher opens the scope), or '' outside a request. */
function currentRequestId(): string {
	return currentRequestContext()?.requestId ?? '';
}

// ---------------------------------------------------------------------------
// PHASE FRAMES — the progress wire the maintenance client renders.
// ---------------------------------------------------------------------------

/** Pipeline phases, in execution order. `health` is the CLIENT's post-restart poll. */
export const UPDATE_PHASES = [
	'download',
	'verify',
	'extract',
	'deps',
	'preflight',
	'swap',
	'restart',
	'health',
] as const;
export type UpdatePhaseId = (typeof UPDATE_PHASES)[number];
export type UpdatePhaseStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

/** One progress frame (the update_code client contract). */
export interface UpdatePhaseFrame {
	phase: UpdatePhaseId;
	phases: { id: UpdatePhaseId; status: UpdatePhaseStatus }[];
	/** The release being installed. */
	version: string;
	/** On the `restart` frame: the version /health must answer post-restart. */
	expected_version?: string;
	message?: string;
	rollback?: { performed: boolean; to: string };
	/**
	 * TRUE when this run proceeded with NO verified restore point (P2-16). The
	 * operator watching the panel should see it while it happens, not only in a
	 * log line that rotates away.
	 */
	backup_waived?: boolean;
}

export interface PhaseTracker {
	start: (phase: UpdatePhaseId, extra?: Partial<UpdatePhaseFrame>) => void;
	/** Mark a phase this pipeline does not run (code_restore.ts fetches nothing). */
	skip: (phase: UpdatePhaseId) => void;
	fail: (message: string) => void;
	/** A progress sentence on the running phase (no status change). */
	note: (message: string) => void;
}

export function createPhaseTracker(
	version: string,
	onPhase: ((frame: UpdatePhaseFrame) => void) | undefined,
	/**
	 * Stamped on EVERY frame when the run proceeded with no verified restore
	 * point (P2-16 / LIFE-06). On every frame rather than one, because the panel
	 * shows the current frame: a flag that appeared once, early, would have
	 * scrolled away by the time anything went wrong.
	 */
	backupWaived = false,
): PhaseTracker {
	const statuses = new Map<UpdatePhaseId, UpdatePhaseStatus>(
		UPDATE_PHASES.map((id) => [id, 'pending']),
	);
	let current: UpdatePhaseId | null = null;
	const emit = (phase: UpdatePhaseId, extra: Partial<UpdatePhaseFrame> = {}): void => {
		onPhase?.({
			phase,
			phases: UPDATE_PHASES.map((id) => ({ id, status: statuses.get(id) ?? 'pending' })),
			version,
			...(backupWaived ? { backup_waived: true } : {}),
			...extra,
		});
	};
	return {
		skip(phase) {
			// Silent on purpose: the NEXT started phase carries the whole track,
			// so a restore does not open with four frames saying nothing happened.
			statuses.set(phase, 'skipped');
		},
		start(phase, extra = {}) {
			if (current !== null) statuses.set(current, 'done');
			statuses.set(phase, 'running');
			current = phase;
			emit(phase, extra);
		},
		fail(message) {
			// A refusal BEFORE any phase started (bad checksum, no supervisor, the
			// image channel, a runtime path inside the tree, an unknown root entry)
			// is the LIKELIEST first-run outcome, and it used to emit nothing at
			// all — the operator got a phase track sitting all-pending and a
			// generic sentence. Attribute it to the first phase so the track shows
			// WHERE the pipeline stopped; the refusal's own sentence rides along.
			const failed = current ?? UPDATE_PHASES[0];
			statuses.set(failed, 'failed');
			emit(failed, { message });
		},
		note(message) {
			if (current !== null) emit(current, { message });
		},
	};
}

export interface CodeUpdateSeams {
	targetRoot?: string;
	backupRoot?: string;
	restart?: (reason: string) => void;
	verifySha?: (filePath: string) => string;
	/** Override supervisor detection (tests). */
	supervised?: boolean;
	/** The writable-roots manifest naming the supervisor's pinned code-backup root (RCX-070; default DEDALO_WRITABLE_ROOTS_MANIFEST). */
	writableRootsManifest?: string;
	/**
	 * Read the selected master's offered items (U-41: the engine pins the
	 * requested archive to the master's OWN manifest). Default: the guarded
	 * fetch in code_manifest_pin.ts.
	 */
	readCodeManifest?: CodeManifestReader;
	/** Dependency install in the quarantine (default: pinned-bun `install --frozen-lockfile --production --ignore-scripts`). */
	installDeps?: (codeRoot: string) => Promise<void>;
	/** Pre-swap boot check of the quarantine (default: smoke_boot.ts). */
	smokeBoot?: (codeRoot: string, stagingDir: string) => Promise<void>;
	/**
	 * Pre-swap rename of the keys the QUARANTINE tree retired, in the live
	 * private .env (default: renameRetiredEnvKeysPreSwap on ../private/.env).
	 * Returns the renamed keys' progress sentence, or null.
	 */
	renameRetiredEnvKeys?: (codeRoot: string) => Promise<string | null>;
	/** Override deployment-channel detection (tests). */
	channel?: DeploymentChannel;
	/** The FIRST swap rename, live tree → backup (tests inject an EBUSY-style
	 * failure to gate the nothing-moved guarantee, or observe the pre-rename
	 * sentinel ordering). */
	renameToBackup?: (from: string, to: string) => void;
	/** The SECOND swap rename (tests inject a failure to gate the restore path). */
	renameIntoPlace?: (from: string, to: string) => void;
	/** The RESTORE rename, backup → live tree (tests inject a failure to gate the
	 * double-failure parking path). */
	renameRestore?: (from: string, to: string) => void;
	/** Progress frames (the widget wires this to the job's onData). */
	onPhase?: (frame: UpdatePhaseFrame) => void;
	/** Disk-space measurement (tests inject a full filesystem; see disk_space.ts). */
	space?: SpaceSeams;
	/** The DATABASE backup dir the backup precondition judges (default: the configured
	 * one) — tests point it at scratch so no suite run reads, or writes verification
	 * sidecars into, the installation's backups. */
	databaseBackupDir?: string;
	/** How that dir's artifacts are verified (a slow or recording pg_restore) — the
	 * gate that proves the precondition is re-asserted after a long verification. */
	databaseBackupVerify?: BackupVerifyOptions;
	/** The running JOB's abort signal (the widget passes the job's own; a test
	 * passes a controller's). A STOP — the operator's, or the lane deadline's —
	 * marks the job terminal without stopping its worker, so the pipeline asks it
	 * at its two long boundaries and never swaps under a job already shown as
	 * stopped (`refuseIfStopped`). */
	signal?: AbortSignal;
	/**
	 * The RELEASE IDENTITY the walk starts from (default: this engine's own,
	 * build_stamp.ts DEDALO_ENGINE_VERSION). A gate pins it: the checkout a
	 * suite runs in is `X.Y.Z-dev` on a branch and the tag's identity on a
	 * release commit, and a verdict must not change with that.
	 */
	runningRelease?: string;
	/**
	 * The channel the RUNNING tree was installed from (default: its own stamp,
	 * install_stamp.ts INSTALLED_CHANNEL — null on an unstamped checkout). Read
	 * with {@link runningRelease} to place the asker on the walk
	 * ({@link walkChannelOf}); a gate pins both.
	 */
	runningChannel?: InstallChannel | null;
	/**
	 * The installed data version read (default: matrix_updates, strict) — the
	 * data-version gate (preconditions.ts requireDataVersionCurrent). Tests pin it.
	 */
	installedDataVersion?: () => Promise<number[]>;
}

function sha256Of(filePath: string): string {
	return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/** First 4 bytes are the ZIP local-file magic PK\x03\x04. */
function looksLikeZip(filePath: string): boolean {
	const fd = openSync(filePath, 'r');
	const buffer = Buffer.alloc(4);
	try {
		readSync(fd, buffer, 0, 4, 0);
	} finally {
		closeSync(fd);
	}
	return buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

/** Absolute forms an archive entry name must never take (POSIX root or a Windows drive). */
function isAbsoluteEntryName(normalized: string): boolean {
	return normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized);
}

/** One name-validity check shared by pre- and post-extraction. */
function entryNameIsSafe(name: string): boolean {
	if (name === '' || name.includes('\0')) return false;
	const normalized = name.replaceAll('\\', '/');
	if (isAbsoluteEntryName(normalized)) return false;
	if (normalized.split('/').some((seg) => seg === '..' || seg === '.')) return false;
	return (
		normalized === ARCHIVE_ROOT_PREFIX.slice(0, -1) || normalized.startsWith(ARCHIVE_ROOT_PREFIX)
	);
}

/**
 * PRE-VALIDATE the archive with `zipinfo` BEFORE extracting: every entry must
 * carry the dedalo_code/ prefix, no traversal/absolute name, and NO symlink
 * mode (zipinfo's first column starts 'l' for a symlink). Rejecting symlink
 * entries here means none is ever created — the write-through escape cannot
 * happen. Returns null when safe, else the reason.
 */
export async function preValidateArchive(zipPath: string): Promise<string | null> {
	const child = Bun.spawn(['zipinfo', '-1', zipPath], { stdout: 'pipe', stderr: 'pipe' });
	const [names, exitList] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	if (exitList !== 0) return 'zipinfo could not list the archive';
	const entryNames = names.split('\n').filter((line) => line !== '');
	if (entryNames.length > MAX_ARCHIVE_ENTRIES) return 'archive exceeds the entry-count cap';
	for (const name of entryNames) {
		if (!entryNameIsSafe(name)) return `unsafe archive entry name: ${name}`;
	}
	return scanArchiveModesForSymlinks(zipPath);
}

/**
 * Verbose zipinfo shows the unix mode in the first column ('l' = symlink) AND
 * the DECLARED UNCOMPRESSED SIZE in the fourth. Returns null when the archive is
 * safe, else the refusal reason.
 *
 * THE SIZE BOUND HAS TO BE HERE (P2-7 / DOS-07). `extractArchive` spawned
 * `unzip -o -q` and let it run to completion; the only uncompressed-size bound
 * was summed inside `walk(destDir)` AFTER unzip had written every byte. So the
 * cap described a disk that was already full: `renameSwap`'s same-device
 * requirement guarantees the staging directory shares the install's volume, so
 * a zip bomb fills the LIVE volume and the refusal arrives too late to matter.
 *
 * The declared sizes were already in this command's output — the check cost one
 * more pass over text we had, not another spawn. A declared size can of course
 * lie; the post-extraction sum stays exactly where it was as the belt to this
 * brace, because the two catch different things (a lying header vs. a bomb that
 * announces itself).
 */
async function runZipinfo(args: string[]): Promise<{ text: string; exitCode: number }> {
	const proc = Bun.spawn(['zipinfo', ...args], { stdout: 'pipe', stderr: 'pipe' });
	const [text, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	return { text, exitCode };
}

/** Parse declared uncompressed size from either a Unix or non-Unix/DOS zipinfo entry line. */
function parseZipinfoEntrySize(line: string): number | null {
	// Unix: `-rw-r--r--  3.0 unx      1234 tx stor …`
	// Non-Unix/DOS: `-rw-a--     2.0 fat      1234 bx defN …` or `0.0 dos      1234 b- stor …`
	const unixEntry = /^[-dl][rwxsStT-]{9}\s+\S+\s+\S+\s+(\d+)\s/.exec(line);
	if (unixEntry !== null) return Number(unixEntry[1]);
	const dosEntry =
		/^\S+\s+\d+\.\d+\s+(?:fat|dos|ntf|vms|osx|mac|hpfs|os2|atari|amiga|acorn|mvs|tops|tand)\S*\s+(\d+)\s/i.exec(
			line.trimStart(),
		);
	return dosEntry !== null ? Number(dosEntry[1]) : null;
}

async function scanArchiveModesForSymlinks(zipPath: string): Promise<string | null> {
	const verbose = await runZipinfo([zipPath]);
	if (verbose.exitCode !== 0) return 'zipinfo could not read the archive modes';
	// SEC7-220: cross-check entry count and parse both Unix and non-Unix zipinfo entry headers
	// so DOS/FAT entries (e.g. git archive --format=zip) cannot bypass the pre-extraction size cap.
	const list = await runZipinfo(['-1', zipPath]);
	if (list.exitCode !== 0) return 'zipinfo could not list the archive entries';
	const listedCount = list.text
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l.length > 0).length;
	return checkZipinfoModes(verbose.text, listedCount);
}

/** Validate zipinfo mode lines for symlinks, declared uncompressed size cap, and entry count. */
function checkZipinfoModes(modeText: string, listedCount: number): string | null {
	let parsedCount = 0;
	let declaredTotal = 0;
	for (const line of modeText.split('\n')) {
		// entry lines start with the 10-char permission block, e.g. '-rw-r--r--' / 'lrwxrwxrwx'
		if (/^l[rwxsStT-]{9}\s/.test(line)) return 'archive contains a symlink entry';
		const entrySize = parseZipinfoEntrySize(line);
		if (entrySize === null) continue;
		parsedCount++;
		declaredTotal += entrySize;
		if (declaredTotal > MAX_EXTRACTED_TOTAL_BYTES) {
			return `archive declares more than ${MAX_EXTRACTED_TOTAL_BYTES} uncompressed bytes`;
		}
	}
	if (parsedCount !== listedCount) {
		return `zipinfo mode/size line count (${parsedCount}) does not match entry count (${listedCount})`;
	}
	return null;
}

/**
 * The post-extraction belt's per-entry SHAPE refusals: symlink, path escaping
 * the extraction dir, non-regular (fifo/device/socket). After this an entry is
 * provably a plain directory or a plain file.
 */
function refuseUnsafeExtractedEntry(
	name: string,
	full: string,
	stat: Stats,
	destDir: string,
	destResolved: string,
): void {
	if (stat.isSymbolicLink()) {
		refuseArchive(
			'the archive contains a symlink entry',
			`extracted a symlink entry: ${relative(destDir, full)}`,
		);
	}
	if (!resolve(full).startsWith(destResolved + sep)) {
		refuseArchive(
			'an archive entry escapes the extraction directory',
			`extracted entry escapes the extraction dir: ${name}`,
		);
	}
	if (!stat.isDirectory() && !stat.isFile()) {
		refuseArchive(
			'the archive contains a non-regular entry',
			`non-regular extracted entry: ${name}`,
		);
	}
}

/** Extract a PRE-VALIDATED archive into `destDir`, then post-walk (belt). */
export async function extractArchive(zipPath: string, destDir: string): Promise<string> {
	mkdirSync(destDir, { recursive: true });
	const child = Bun.spawn(['unzip', '-o', '-q', zipPath, '-d', destDir], {
		stdout: 'ignore',
		stderr: 'pipe',
	});
	const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	// The unzip stderr can name absolute paths — log-only `message`, registry
	// English on the wire (no publicMessage).
	if (exitCode !== 0) {
		throw new DedaloError('update.failed', { message: `unzip failed: ${stderr.trim()}` });
	}
	const codeRoot = join(destDir, 'dedalo_code');
	if (!existsSync(codeRoot)) refuseArchive("archive missing the required 'dedalo_code/' root");
	// Post-extraction belt: reject any symlink or escaping path, cap total size.
	const destResolved = resolve(destDir);
	let entries = 0;
	let bytes = 0;
	const walk = (dir: string): void => {
		for (const name of readdirSync(dir)) {
			const full = join(dir, name);
			const stat = lstatSync(full);
			refuseUnsafeExtractedEntry(name, full, stat, destDir, destResolved);
			entries += 1;
			if (entries > MAX_ARCHIVE_ENTRIES) refuseArchive('archive exceeds the entry-count cap');
			if (stat.isDirectory()) walk(full);
			else {
				bytes += stat.size;
				if (bytes > MAX_EXTRACTED_TOTAL_BYTES) refuseArchive('archive exceeds the size cap');
			}
		}
	};
	walk(destDir);
	// A real Dédalo TS tree carries these — a cheap structural sanity gate.
	for (const marker of ['package.json', join('src', 'server.ts'), '.bun-version']) {
		if (!existsSync(join(codeRoot, marker))) {
			refuseArchive(`archive is not a Dédalo tree (missing ${marker})`);
		}
	}
	return codeRoot;
}

/**
 * Marker file dropped into the staging dir when a failed swap restore leaves
 * the ONLY remaining copy of a tree parked there. `cleanStagingDir` (the
 * pipeline's `finally`) and the next run's staging sweep both REFUSE to delete
 * a staging dir carrying it — at no point may the only surviving copy of a
 * tree live somewhere the cleanup will delete.
 */
export const STAGING_KEEP_MARKER = 'DO_NOT_DELETE_holds_live_tree';

// The ONE staging path (`<backupRoot>/.code_staging`) and its run-lock sibling
// live in restore_points.ts (a leaf), because retention's prune takes the same
// lock (RCX-304) — re-exported here for the pipeline's existing readers.
export { codeRunLockPath, codeStagingDir } from './restore_points.ts';

/**
 * Does staging hold a PARKED LIVE TREE from a failed swap restore? The pipeline
 * hard-REFUSES on this (prepareStagingDirOrRefuse), so the panel must report it
 * `blocked` — it used to see only "a .code_staging exists" and answer `warn`,
 * leaving `ready: true` and a headline of "Ready to update" over an install the
 * updater would refuse on its first act.
 */
export function stagingHoldsParkedTree(backupRoot: string): boolean {
	return existsSync(join(codeStagingDir(backupRoot), STAGING_KEEP_MARKER));
}

/** Is `dir` the staging dir itself, or under it? The one question
 * STAGING_KEEP_MARKER answers truthfully (see restoreAfterFailedSwap). */
function isInsideDir(dir: string, parent: string): boolean {
	const inner = resolve(dir);
	const outer = resolve(parent);
	return inner === outer || inner.startsWith(outer + sep);
}

/** The guarded staging cleanup — never deletes a staging dir holding a parked tree. */
export function cleanStagingDir(stagingDir: string): void {
	if (existsSync(join(stagingDir, STAGING_KEEP_MARKER))) {
		console.error(
			`[code update] staging dir KEPT — it holds a parked tree after a failed swap restore: ${stagingDir}`,
		);
		return;
	}
	rmSync(stagingDir, { recursive: true, force: true });
}

/**
 * Rename-based clean swap: old tree → backup, new tree → target.
 *
 * The two renames are INDIVIDUALLY atomic but the PAIR is not:
 *  - The FIRST rename moves nothing else beforehand: preserved entries
 *    (`.git`) are carried into the new tree FROM THE BACKUP only AFTER the
 *    first rename succeeded. Carrying them earlier opened a window where a
 *    first-rename failure (EBUSY on a bind-mounted checkout — exactly the
 *    tree_swap-blessed container deployment — or EACCES/EPERM) stranded
 *    `.git` inside the staging dir the cleanup deletes. A first-rename
 *    failure now provably leaves the live tree byte-identical.
 *  - A failed SECOND rename restores: preserved entries back into the
 *    backup, then backup → target, then refuses with the original cause.
 *  - A DOUBLE failure (the restore rename throws too) parks the new tree in
 *    staging, drops STAGING_KEEP_MARKER so no cleanup deletes it, and throws
 *    loudly naming both surviving trees; the pending sentinel stays, so the
 *    supervisor-side rollback can still restore the backup.
 */
function renameSwap(
	codeRoot: string,
	targetRoot: string,
	backupDir: string,
	stagingDir: string,
	seams: CodeUpdateSeams,
): void {
	const renameToBackup = seams.renameToBackup ?? renameSync;
	const renameIntoPlace = seams.renameIntoPlace ?? renameSync;
	// Same-device assert so the renames are atomic (a cross-device rename throws). The
	// location table refuses it before the download; this holds the door for a mount since.
	if (!swapStaysOnOneFilesystem(targetRoot, resolve(backupDir, '..'))) {
		refuseArchive('backup dir is on a different filesystem — rename swap would not be atomic');
	}
	// FIRST rename: live tree aside. Nothing has moved before this point.
	try {
		renameToBackup(targetRoot, backupDir);
	} catch (error) {
		refuseUpdate(
			'update.failed',
			'Error. Code swap could not move the live tree aside (the first rename failed) — nothing changed',
			error,
		);
	}
	// Carry the preserved entries FROM THE BACKUP into the new tree, then swap in.
	const preservedMoved: string[] = [];
	try {
		carryPreservedEntries(backupDir, codeRoot, preservedMoved);
		renameIntoPlace(codeRoot, targetRoot);
	} catch (error) {
		restoreAfterFailedSwap(
			preservedMoved,
			codeRoot,
			targetRoot,
			backupDir,
			stagingDir,
			seams,
			error,
		);
	}
}

/**
 * Move the preserved root entries (`.git`) FROM THE BACKUP into the new tree.
 * Pushes each moved name so a failed second rename can move them back (the
 * partially-filled list is why the caller owns the array, not a return value).
 */
function carryPreservedEntries(backupDir: string, codeRoot: string, moved: string[]): void {
	for (const name of PRESERVE_ROOT_ENTRIES) {
		const from = join(backupDir, name);
		if (existsSync(from)) {
			renameSync(from, join(codeRoot, name));
			moved.push(name);
		}
	}
}

/**
 * The failed-second-rename repair: preserved entries back into the backup
 * FIRST (so a restore-rename failure never leaves them in staging), then the
 * old tree straight back where it was; on success refuse with the original
 * cause. A DOUBLE failure hands over to `refuseAfterDoubleFailure`, which parks
 * the incoming tree (when staging is where it sits) and throws naming both
 * surviving trees.
 */
function restoreAfterFailedSwap(
	preservedMoved: readonly string[],
	codeRoot: string,
	targetRoot: string,
	backupDir: string,
	stagingDir: string,
	seams: CodeUpdateSeams,
	error: unknown,
): never {
	const renameRestore = seams.renameRestore ?? renameSync;
	try {
		for (const name of preservedMoved) {
			renameSync(join(codeRoot, name), join(backupDir, name));
		}
		renameRestore(backupDir, targetRoot);
	} catch (restoreError) {
		refuseAfterDoubleFailure(codeRoot, backupDir, stagingDir, error, restoreError);
	}
	refuseUpdate(
		'update.failed',
		'Error. Code swap failed after the backup rename — the previous tree was restored in place; nothing changed',
		error,
	);
}

/**
 * THE DOUBLE FAILURE: the swap's second rename failed AND the restore rename
 * failed too, so there is no tree at targetRoot. The old tree survives in
 * `backupDir` (the pending sentinel is still there, so the supervisor-side
 * rollback can restore it); the incoming tree survives where it already was.
 *
 * THE MARKER IS A STATEMENT ABOUT STAGING, NOT ABOUT THE FAILURE (2026-08-25
 * review). An UPDATE's incoming tree is the quarantine UNDER `stagingDir`, so
 * STAGING_KEEP_MARKER both stops the sweep and tells the next run why. A
 * RESTORE's incoming tree is the restore point inside the BACKUP ROOT and
 * staging is empty: dropping the marker there parked nothing, kept an empty
 * directory forever, and made `prepareStagingDirOrRefuse` hard-refuse every
 * later update AND restore — quoting a recovery instruction that names a
 * directory holding no tree, on an installation that has just lost its live one.
 */
function refuseAfterDoubleFailure(
	codeRoot: string,
	backupDir: string,
	stagingDir: string,
	error: unknown,
	restoreError: unknown,
): never {
	const parkedInStaging = isInsideDir(codeRoot, stagingDir);
	if (parkedInStaging) {
		try {
			writeFileSync(
				join(stagingDir, STAGING_KEEP_MARKER),
				`swap restore failed; new tree parked at ${codeRoot}; old tree at ${backupDir}\n`,
			);
		} catch {
			// marker write best-effort — the error below still names both trees
		}
	}
	throw new DedaloError('update.failed', {
		message: `code swap failed (${String(error)}) AND the restore failed (${String(restoreError)}): old tree at ${backupDir}, new tree at ${codeRoot}${parkedInStaging ? ' — staging dir KEPT' : ''}`,
		publicMessage: parkedInStaging
			? 'Error. Code swap failed and the automatic restore also failed — the previous tree remains in the backup dir, the new tree is parked in staging (NOT deleted), and the pending rollback sentinel is in place. Operator recovery required; see the server log.'
			: 'Error. Code swap failed and the automatic restore also failed — the previous tree remains in the backup dir, the tree that was being installed remains where it was, and the pending rollback sentinel is in place. Operator recovery required; see the server log.',
	});
}

/**
 * Stamp the QUARANTINE with what it is, before it is smoke-booted and swapped
 * in (install_stamp.ts): the verified archive digest — the tree's only
 * per-bytes identity once the version stops changing — plus the channel that
 * built it, which is what makes a `v7` build report `-dev` instead of
 * impersonating the published release.
 *
 * Written BEFORE the smoke boot on purpose: the tree that is validated is then
 * byte-for-byte the tree that lands. It also records the archive's root
 * entries, which the NEXT update reads to tell a root entry this release
 * shipped (and a later one dropped) from an operator drop-in.
 */
function writeInstallStampSync(codeRoot: string, request: UpdateRequest): void {
	const stamp = {
		digest: request.declaredSha,
		channel: request.channel,
		source_url: request.url,
		installed_at: new Date().toISOString(),
		// The archive's root, read before `installDeps` adds node_modules: the
		// NEXT update's evidence for which live root entries a release shipped.
		root_entries: readdirSync(codeRoot).sort(),
	};
	const path = join(codeRoot, INSTALL_STAMP_PATH);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(stamp, null, '\t')}\n`);
}

/**
 * The digest of the archive the LIVE tree was installed from, read from that
 * tree's own stamp (never the running module's constant — the swap may target
 * a tree that is not this process's). Null for a tree installed before stamps
 * existed, or a dev checkout.
 */
export function installedDigestOf(targetRoot: string): string | null {
	return readInstallStampOf(targetRoot)?.digest ?? null;
}

/**
 * The restore point's name — `previousVersion` is the RELEASE IDENTITY of the
 * tree moved aside (U-07: the data triple named every beta of a triple alike).
 * It carried only `dedalo_<version>_<stamp>`, which
 * on the dev channel names every iteration identically (the version does not
 * move) — five restore points, nothing but a timestamp to tell them apart. The
 * short digest of the tree the dir HOLDS makes it identifiable; a tree with no
 * stamp keeps the old name rather than inventing a token.
 */
export function backupDirName(
	previousVersion: string,
	previousDigest: string | null,
	stamp: string,
): string {
	return previousDigest === null
		? `dedalo_${previousVersion}_${stamp}`
		: `dedalo_${previousVersion}_${previousDigest.slice(0, 7)}_${stamp}`;
}

/** The rollback sentinel (deploy/dedalo-code-rollback.sh contract — flat, exact keys). */
export interface UpdateSentinel {
	/** The RELEASE IDENTITY the swapped-in tree calls itself — what /health answers
	 * once it boots and what boot_confirm.ts compares when there is no digest
	 * (U-07; it was the data triple, shared by every beta of one triple). */
	version: string;
	/** The RELEASE IDENTITY of the tree moved aside (the restore point's name). */
	previousVersion: string;
	updateMode: 'clean';
	stamp: string;
	backupDir: string;
	/** sha256 of the installed archive — what boot_confirm.ts compares (2026-08-24).
	 * OPTIONAL since 2026-08-25: a restore point installed before stamps existed
	 * has no digest, and boot_confirm.ts falls back to the version compare only
	 * when the FIELD IS ABSENT — writing an empty string would make it compare a
	 * digest that can never match and scream on every boot. */
	installDigest?: string;
	status: 'pending';
	rollback_attempted: false;
	/** The tree was swapped with NO verified restore point (P2-16 / LIFE-06). */
	backup_waived?: boolean;
}

/**
 * Write the sentinel AWAITED AND VERIFIED. The old best-effort try/catch
 * swallow is DEAD ON PURPOSE: the supervisor-side rollback contract depends on
 * this file existing, so a failed write must fail the update, never be
 * shrugged off.
 */
async function writeUpdateSentinel(backupRoot: string, sentinel: UpdateSentinel): Promise<void> {
	mkdirSync(backupRoot, { recursive: true });
	const path = join(backupRoot, 'last_code_update.json');
	const bytes = JSON.stringify(sentinel, null, '\t');
	// Atomic + durable (U-19): temp, fsync, rename, fsync dir — a crash leaves
	// the previous bytes or these, never a torn file the rollback reads as empty.
	await writeTextFileDurablyAsync(path, bytes);
	// Verify: readable and parseable, not merely "the write did not throw".
	const readBack = JSON.parse(readFileSync(path, 'utf8')) as UpdateSentinel;
	if (readBack.version !== sentinel.version || readBack.status !== 'pending') {
		// Typed even though the caller catches it and refuses with its own
		// sentence: an untyped throw is the failure signal the error taxonomy
		// retires, and "it is caught upstream" is how untyped debt accretes.
		refuseUpdate('update.failed', `sentinel verification failed at ${path}`);
	}
}

/** After `process.execPath` — no lifecycle scripts: any run leaves Bun's `.<hash>-<pid>.node-gyp` shim dir behind (TODO-063). */
export const CODE_UPDATE_INSTALL_ARGS: readonly string[] = Object.freeze([
	'install',
	'--frozen-lockfile',
	'--production',
	'--ignore-scripts',
]);

/** Default deps install: the PINNED bun (process.execPath — never a floating `bun`). */
async function installDepsReal(codeRoot: string): Promise<void> {
	const child = Bun.spawn([process.execPath, ...CODE_UPDATE_INSTALL_ARGS], {
		cwd: codeRoot,
		stdout: 'ignore',
		stderr: 'pipe',
	});
	const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (exitCode !== 0) {
		// A FULL DISK is the one failure whose sentence must not be generic: bun
		// reports it as a wall of per-package `NoSpaceLeft`/`FileNotFound`
		// extraction errors that read like a corrupt registry cache, and the
		// operator's action (free space) is nothing like "retry the download".
		const noSpace = looksLikeNoSpace(stderr);
		const available = availableBytesAt(codeRoot);
		// 503/retryable — correct for the offline case (registry unreachable).
		throw new DedaloError('update.failed', {
			message: `bun install failed in the quarantine (exit ${exitCode}): ${stderr.trim().split('\n').slice(-20).join('\n')}`,
			publicMessage: noSpace
				? `Error. The disk filled up while installing the release dependencies${available === null ? '' : ` (${formatGb(available)} available)`} — free space and retry; nothing was swapped`
				: 'Error. Installing the release dependencies failed — nothing was swapped',
		});
	}
}

interface UpdateCodeOptions {
	file?: {
		version?: unknown;
		url?: unknown;
		sha256?: unknown;
		channel?: unknown;
		release?: unknown;
	};
	waive_backup?: unknown;
}

/** The validated, typed update request — every field already shape-checked. */
interface UpdateRequest {
	url: string;
	version: string;
	declaredSha: string;
	/** The channel the manifest advertised this archive on ('master' unless a known token). */
	channel: InstallChannel;
	/**
	 * The RELEASE IDENTITY of the item (`file.release`, set by the manifest on a
	 * prerelease item only — code_manifest.ts CodeReleaseItem.release); '' when
	 * absent. Shape-checked with the rest (assertReleaseShape).
	 */
	release: string;
	/**
	 * The operator explicitly proceeded without a verified restore point. Carried
	 * so it can be RECORDED (sentinel + progress frames), not just warned about
	 * once into a log that rotates — P2-16 / LIFE-06.
	 */
	backupWaived: boolean;
}

/**
 * STEP 0 + request validation, all BEFORE any network fetch. Operator
 * preconditions first: superuser AND maintenance mode REQUIRED (a code swap is
 * more disruptive than the data migration that already requires it), plus a
 * REQUIRED recent backup — waivable only explicitly. Then the request shape:
 *  - CMD-06 (2026-07-28 audit): `version` is used downstream as a path segment,
 *    and parseVersionString/compareVersionArrays NaN-short-circuit — so a
 *    traversal value like `../../x` could slip the linear-upgrade gate. Require
 *    a strict numeric-dotted form up front so it can never be a path or option.
 *  - A release is installed ONLY against a declared digest. The manifest
 *    carries one for every built archive (code_manifest.readShaSidecar), so an
 *    ABSENT hash means either a master that never wrote the sidecar or a
 *    hand-assembled request — neither is a thing to swap a code tree for.
 *    Until 2026-08-15 an empty `file.sha256` silently skipped the check, which
 *    made WC-024's whole integrity guarantee inert (the manifest never carried
 *    a hash at all).
 */
/**
 * The waiver's audit line: it records the FACT of a waiver, never the flag that
 * asked for one, and only over a backup that is actually missing or stale.
 *
 * Called only AFTER the identity gates have passed. Until 2026-08-26 it fired
 * before checkUpdatePreconditions, so any global admin (the widget door is
 * `isGlobalAdmin`, not SUPERUSER_ID) could fill the log with
 * `WAIVED … proceeding without a recent database backup` lines for requests
 * that were refused on the very next statement and proceeded with nothing. It
 * also fired over a FRESH backup — both drills always send the flag — so the
 * line implied a missing backup that was not missing.
 *
 * Extracted from parseUpdateRequest (2026-08-27): the caller carries the
 * DECISION, this carries the diagnostic, which is what keeps the door under the
 * complexity cap. No behaviour change. 2026-09-30 (OPS-1): asynchronous and
 * BOUNDED — it races the shared verification scan and says "still unverified"
 * rather than delay the run it only annotates.
 */
async function warnBackupWaiver(
	principal: Principal,
	databaseBackupDir?: string,
	databaseBackupVerify?: BackupVerifyOptions,
): Promise<void> {
	// A bounded look, never a blocking one: the operator chose not to wait for a
	// backup, so the audit line must not make them wait for a verification either.
	const subject = waivedBackupSubject(
		await backupFreshnessWithin(PANEL_WAIT_MS, databaseBackupDir, databaseBackupVerify),
	);
	if (subject === null) return;
	console.warn(
		`[code update] BACKUP REQUIREMENT WAIVED by user ${principal.userId} — proceeding with ${subject}`,
	);
}

/** What the waiver skipped, in words — null when the backup was fresh and proven (no line). */
function waivedBackupSubject(answer: Freshness | PendingFreshness): string | null {
	if ('pending' in answer) {
		const name = answer.candidate === null ? '' : ` ('${answer.candidate}')`;
		return `a database backup that is still UNVERIFIED${name}`;
	}
	const { hours, stale, rejected } = answer;
	if (hours !== null)
		return stale ? `a database backup about ${Math.round(hours)} hours old` : null;
	const refused = rejected[0];
	return refused === undefined
		? 'NO database backup at all'
		: `NO usable database backup (the newest did not verify: ${refused.reason})`;
}

/**
 * Identity → maintenance mode → the database backup → identity and maintenance
 * mode AGAIN (the backup wait can be long) → the request shape, in that order.
 * The backup verdict is the FULL read of the newest dump (OPS-1),
 * AWAITED here because `updateCode` runs inside its background maintenance job,
 * never inside the HTTP request that submitted it. A waiver skips the refusal
 * and only records what it skipped — detached, so the audit line never delays
 * the run.
 */
async function parseUpdateRequest(
	rawOptions: unknown,
	principal: Principal,
	seams: CodeUpdateSeams,
): Promise<UpdateRequest> {
	const options = (rawOptions ?? {}) as UpdateCodeOptions;
	const waiveBackup = options.waive_backup === true;
	const { databaseBackupDir, databaseBackupVerify } = seams;
	checkUpdatePreconditions(principal);
	// U-04: never walk the code further while the data does not match it.
	await requireDataVersionCurrent(seams.installedDataVersion);
	if (waiveBackup) {
		void warnBackupWaiver(principal, databaseBackupDir, databaseBackupVerify).catch(
			(error: unknown) => console.error('[code update] waiver audit line failed:', error),
		);
	} else {
		await requireFreshBackup(databaseBackupDir, databaseBackupVerify);
		// RE-ASSERT after the wait. The verdict is a settled full read — minutes on
		// a large archive, plus its turn in the one-read-at-a-time slot — and in
		// that time the job may have been STOPPED, or maintenance mode switched
		// off: the swap must never run for a job the panel already shows as
		// stopped, nor on an install that is live and public again. Cheap and
		// synchronous.
		refuseIfStopped(seams.signal, 'while the database backup was being verified');
		checkUpdatePreconditions(principal);
	}
	const request: UpdateRequest = { ...readReleaseFields(options), backupWaived: waiveBackup };
	assertReleaseShape(request, {
		release: runningReleaseOf(seams),
		channel: seams.runningChannel === undefined ? INSTALLED_CHANNEL : seams.runningChannel,
	});
	return request;
}

/** The RUNNING release identity: the seam a gate pins, else this engine's own. */
function runningReleaseOf(seams: CodeUpdateSeams): string {
	return seams.runningRelease ?? DEDALO_ENGINE_VERSION;
}

/**
 * The channel the identity walk judges the move on: the item's own token,
 * except for a tree that RUNS A DEVELOPER BUILD it was installed as — its
 * identity is `-dev` AND its own stamp says the dev channel put it there.
 * That tree stands on the developer channel whatever it installs next, so the
 * walk's dev same-triple exception is its own: a `-dev` may move to or from
 * any release of its triple on the dev channel, and it got here by opting into
 * exactly that. This is how an install bootstrapped off `7.0.0-beta.6` through
 * a developer build reaches the stable `7.0.0` (release identity design §2.8
 * item 5): the manifest offers the stable release to a `-dev` asker through
 * ordinary ordering (code_manifest.ts sameTripleItemsFor), and that item keeps
 * its own kind token (none) — which names what the tree BECOMES, so the stamp
 * written next records that, never `dev`.
 *
 * The standing is read from the tree, never from the request: a crafted item
 * token cannot buy it, and a `-dev` with no dev stamp (an unstamped checkout,
 * an archive an old git could not tag) keeps the conservative reading — its
 * bare triple, off the dev channel.
 */
function walkChannelOf(
	itemChannel: InstallChannel,
	running: { release: string; channel: InstallChannel | null },
): InstallChannel {
	const runsDevBuild = parseReleaseVersion(running.release)?.dev === true;
	return runsDevBuild && running.channel === 'dev' ? 'dev' : itemChannel;
}

/** The `file.*` strings, shape-untrusted (assertReleaseShape gates them next). */
function readReleaseFields(options: UpdateCodeOptions): Omit<UpdateRequest, 'backupWaived'> {
	const file = options.file ?? {};
	return {
		url: typeof file.url === 'string' ? file.url : '',
		version: typeof file.version === 'string' ? file.version : '',
		declaredSha: typeof file.sha256 === 'string' ? file.sha256 : '',
		// Anything that is not exactly a channel token is the release channel: an
		// unknown or absent value must never be the one that relaxes a guard.
		// The token ADMITS a target kind (version_walk.ts identityWalkRefusal: a
		// prerelease needs `prerelease`/`dev`, a branch build `dev`) and is
		// carried so the stamp records what the tree was offered as.
		channel: isInstallChannel(file.channel) ? file.channel : 'master',
		release: stringOr(file.release),
	};
}

/** A wire field as a string, `''` when it is anything else (the shape check refuses later). */
function stringOr(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

/**
 * The request-shape refusal chain, in its LOAD-BEARING order: missing fields →
 * malformed version → malformed release → the identity walk → malformed/missing
 * sha. All before any network fetch, by contract.
 */
function assertReleaseShape(
	request: UpdateRequest,
	running: { release: string; channel: InstallChannel | null },
): void {
	const { url, version, declaredSha } = request;
	if (url === '' || version === '') {
		refuseUpdate(
			'request.invalid_options',
			'Error. Missing release file/version (file.url and file.version are required)',
		);
	}
	if (!isBareReleaseTriple(version)) {
		refuseUpdate(
			'request.invalid_options',
			'Error. Malformed release version (a numeric dotted release is required, e.g. 7.0.1)',
		);
	}
	const walk = identityWalkRefusal(
		running.release,
		targetIdentityOf(request),
		walkChannelOf(request.channel, running),
	);
	if (walk !== null) {
		refuseUpdate('update.refused', `Error. ${walk.reason}`);
	}
	if (!isValidName('sha256Hex', declaredSha)) {
		refuseUpdate(
			'request.invalid_options',
			'Error. Malformed or missing release checksum (sha256 must be 64 hex chars)',
		);
	}
	refuseForeignArchiveName(request);
}

/**
 * The archive the URL names must BE the release the walk just judged. The walk
 * is asked about `file.version`/`release`/`channel`, but the bytes come from
 * `file.url` — and nothing tied the two: `{version:'7.0.1',
 * url:'…/7.0.1-beta.2.zip'}` (a buggy code server, a crafted request) passed
 * as the stable 7.0.1 and installed a prerelease on a stable consumer. The
 * file name is the archive's identity in the shared grammar
 * (code_manifest.ts releaseArchiveNameOf, the name every manifest item is
 * built from), so a mismatch is refused HERE, before any fetch. The archive's
 * OWN stamp is checked again after extraction (refuseForeignQuarantine).
 */
function refuseForeignArchiveName(request: UpdateRequest): void {
	const fileName = request.url.split(/[?#]/)[0]?.split('/').pop() ?? '';
	const named = releaseArchiveNameOf(fileName);
	if (named === null || archiveNameIdentityOf(named) !== targetIdentityOf(request)) {
		refuseUpdate(
			'request.invalid_options',
			`Error. The release archive '${fileName}' is not the release the request names (${targetIdentityOf(request)})`,
		);
	}
}

/** What an archive's file name says it is, in the walk's identity terms (`X.Y.Z-dev` for a developer build). */
function archiveNameIdentityOf(named: ReleaseArchiveName): string {
	return named.identity;
}

/**
 * After extraction: the quarantine's OWN stamp (build_info.txt's describe —
 * the tag `git archive` wrote into it) must resolve to the identity the walk
 * judged, read against the request's data triple exactly as the new tree will
 * read itself at boot (build_stamp.ts readReleaseIdentityOf). Otherwise the
 * swap would land a tree that calls itself something else, /health would
 * answer that, and the panel could only report a rollback after the fact.
 * A developer build (`X.Y.Z-dev`, from targetIdentityOf) must call itself EXACTLY
 * that: a nightly is an UNTAGGED commit (VERSIONING_SPEC D3, option a). An archive
 * whose stamp names a tag — the same triple or any other, stable or prerelease —
 * is a release or beta, named by its tag, and would install as that identity and
 * report it: a `-dev` that became `7.0.0` (or `7.0.0-beta.7`) over `7.0.0-dev`,
 * a move back in the ordering. It is refused here, through the same refusal.
 */
async function refuseForeignQuarantine(codeRoot: string, request: UpdateRequest): Promise<void> {
	const expected = targetIdentityOf(request);
	// The quarantined tree's OWN declared triples (its version.ts) — never the
	// request's: the request names the release being installed, not what the
	// archive's bytes say they are.
	const declared = await Bun.file(join(codeRoot, VERSION_TS_PATH)).text();
	const triple = parseVersionString(parseDeclaredDataTriple(declared) ?? '') as [
		number,
		number,
		number,
	];
	const nextDevTriple = parseVersionString(parseDeclaredReleaseTriple(declared) ?? '') as [
		number,
		number,
		number,
	];
	const own = await readReleaseIdentityOf(codeRoot, { triple, nextDevTriple });
	if (own.version !== expected) {
		const taggedNightly =
			parseReleaseVersion(expected)?.dev === true && own.tag !== null
				? ` (its stamp names the tag ${own.tag}: a tagged commit is a release or beta, never a nightly)`
				: '';
		refuseUpdate(
			'update.refused',
			`Error. The downloaded archive calls itself ${own.version}, not the requested ${expected}${taggedNightly} — nothing was swapped`,
		);
	}
}

/**
 * `version` is a canonical bare data triple — the SHARED identity grammar
 * (release_identity.ts RELEASE_VERSION_RE, no suffix), never a wider regex of
 * its own. Until 2026-10-18 the door kept `^\d+(\.\d+){1,3}$`, which still let
 * `7.0` and `07.0.1` through to the identity walk — and the walk THROWS on
 * garbage (a raw RangeError ending the job as internal.unexpected), so a
 * malformed version must be refused HERE, as the typed caller fault it is.
 * `file.version` is the item's data triple; the prerelease suffix rides
 * `file.release`.
 */
function isBareReleaseTriple(version: string): boolean {
	const parsed = parseReleaseVersion(version);
	return parsed !== null && parsed.prerelease === null && !parsed.dev;
}

/**
 * The release identity the request asks for — what the identity walk is asked
 * about, and what /health must answer once the new tree boots:
 *  - a prerelease item names it (`release`, which must be a prerelease OF the
 *    item's data triple — anything else is refused: the walk would otherwise
 *    judge one release while the swap installs another's directory);
 *  - a developer build is `<triple>-dev` to the walk (what its archive calls
 *    itself — a tag's identity or `-dev` — is decided by its bytes);
 *  - anything else is the stable release of its triple.
 * `version` is already a canonical bare triple (assertReleaseShape).
 */
function targetIdentityOf({ version, channel, release }: UpdateRequest): string {
	const triple = version;
	if (release !== '') return requirePrereleaseOf(release, triple);
	return channel === 'dev' ? `${triple}-dev` : triple;
}

/** `release`, when it is a prerelease of `triple` — else the request is refused as malformed. */
function requirePrereleaseOf(release: string, triple: string): string {
	const parsed = parseReleaseVersion(release);
	if (parsed === null || parsed.prerelease === null || parsed.triple.join('.') !== triple) {
		refuseUpdate(
			'request.invalid_options',
			'Error. Malformed release identity (file.release must be a prerelease of file.version, e.g. 7.0.1-beta.2)',
		);
	}
	return release;
}

/**
 * The swap landed: the LAST frame before the restart, the restart, the
 * success envelope. The identity /health will answer (a prerelease's
 * `7.0.1-beta.2`, a release's `7.0.1`) is the frame's `expected_version` —
 * the client uses it to tell "restarting into new code" from "died", then
 * polls /health; the IDENTITY, not the triple, because a same-triple walk
 * (beta.6 → beta.7) leaves the triple unchanged. A developer build's identity
 * is its archive's to say, so it keeps the data triple and the panel's digest
 * decides. `release` rides in the envelope only when it says more than
 * `version` (a prerelease): a release's envelope stays byte-unchanged for
 * every reader that knows only `version` (update_code_phases.js reads
 * `release ?? version`).
 */
function restartIntoInstalled(
	request: UpdateRequest,
	phases: PhaseTracker,
	restart: (reason: string) => void,
): CodeUpdateResponse {
	const { version } = request;
	const expected = expectedIdentityOf(request);
	const installed = expected ?? version;
	const msg = `OK. Installed Dédalo ${installed} (clean). Restarting to load the new code.`;
	phases.start('restart', { expected_version: installed });
	restart(`code update to ${installed}`);
	const release = installed === version ? {} : { release: installed };
	return ok({ version, ...release }, { requestId: currentRequestId(), extend: { msg } });
}

/**
 * The identity /health answers once the new tree boots, when the request
 * names it — null for a developer build (its archive decides: the digest is
 * what tells the trees apart there).
 */
function expectedIdentityOf(request: UpdateRequest): string | null {
	const identity = targetIdentityOf(request);
	return identity.endsWith('-dev') ? null : identity;
}

/**
 * The pre-download REFUSAL BATTERY over the swap's filesystem — order is
 * load-bearing (tests pin it): supervisor → deployment channel → runtime-path
 * census → backup-root containment. Returns the resolved backup root.
 *
 *  - Only the LIVE tree needs a supervisor (a self-exit must be respawned); a
 *    seam-driven test swap of a temp tree does not restart the process.
 *  - DEPLOYMENT CHANNEL (channel.ts): on `image` the tree lives in the
 *    container image, so a swap writes into the writable layer and is
 *    DISCARDED on the next container recreation — silently reverting the
 *    install and destroying the backup. A bind-mounted checkout inside a
 *    container is tree_swap.
 *  - RUNTIME-PATH CENSUS (install/runtime_paths.ts): any runtime data
 *    resolving inside the code tree would be silently carried into the backup
 *    by the swap.
 *  - LOCATION REFUSALS — ONE TABLE, SWAP_LOCATION_REFUSALS (RCY-234), which the
 *    update panel iterates too: the backup root outside the tree the swap renames
 *    away, the backup root the supervisor units read (RCX-070/RCY-121), the backup
 *    root on the tree's filesystem (RDA-077), and the swap dirs writable (below).
 *  - THE INSTANCE-DIR RULE (2026-10-12): every rename the swap (and the
 *    supervisor-side rollback) makes is an entry of the code tree's PARENT —
 *    the INSTANCE DIR, which the service user owns — or of the backup root
 *    inside it. Nothing is created or renamed above the instance dir, so its
 *    parent may be root-owned (`/home/my_domain.org` holding
 *    `/home/my_domain.org/dedalo`). A host whose instance dir the service user
 *    cannot write (the pre-2026-10-12 hand-built layout kept the code directly
 *    under a root-owned `/opt/dedalo`) used to download, install deps and smoke
 *    boot a release before the first rename failed with EACCES; it now refuses
 *    HERE, before the first byte is fetched, naming the directory.
 */
export function assertSwapPreconditions(targetRoot: string, seams: CodeUpdateSeams): string {
	const supervised = seams.supervised ?? isSupervised();
	if (targetRoot === projectRoot && !supervised) {
		refuseUpdate('update.refused', supervisorRefusalMessage());
	}

	const channel = seams.channel ?? detectDeploymentChannel(targetRoot);
	if (channel === 'image') {
		refuseUpdate(
			'update.refused',
			'Error. This install runs from a container IMAGE: a tree swap would land in the container writable layer and be discarded on the next recreation. Update the image instead (deploy/dedalo-image-update.sh).',
		);
	}

	refuseRuntimeDataInsideTree(targetRoot);
	const backupRoot = resolveBackupRootOrRefuse(targetRoot, seams);
	refuseAt(swapLocationOf(targetRoot, backupRoot, seams), 'swap');
	return backupRoot;
}

/**
 * The directories whose ENTRIES the swap renames or creates, each with the
 * reason: the instance dir (the code tree's parent — the tree is renamed out
 * of it and the new one into it) and the backup root (or, when it does not
 * exist yet, the nearest existing ancestor `mkdirSync` would create it in).
 * Returns the ones this process cannot write — empty when the swap can run.
 * Proven by a write probe (dir_probe.ts), never by mode bits.
 */
export function unwritableSwapDirs(
	targetRoot: string,
	backupRoot: string,
): { dir: string; role: 'instance_dir' | 'backup_root' }[] {
	const instanceDir = dirname(resolve(targetRoot));
	const dirs = [
		{ dir: instanceDir, role: 'instance_dir' as const },
		{ dir: nearestExistingDir(backupRoot), role: 'backup_root' as const },
	];
	return dirs.filter(
		(entry, index) =>
			dirs.findIndex((other) => other.dir === entry.dir) === index && !dirIsWritable(entry.dir),
	);
}

/** `dir`, or — when it does not exist yet — the nearest existing ancestor mkdirSync would create it in. */
function nearestExistingDir(dir: string): string {
	let probe = resolve(dir);
	while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
	return probe;
}

/** Are the code tree and the code-backup root on ONE filesystem (a rename between them is atomic)? */
function swapStaysOnOneFilesystem(targetRoot: string, backupRoot: string): boolean {
	return (
		statSync(nearestExistingDir(targetRoot)).dev === statSync(nearestExistingDir(backupRoot)).dev
	);
}

/** WHERE a swap would put things: the facts every location refusal reads. */
export interface SwapLocation {
	targetRoot: string;
	backupRoot: string;
	/** The writable-roots manifest the installer rendered (undefined/'' = none). */
	manifestPath: string | undefined;
	/** Was the backup root declared by the launcher (process env) or a harness seam? */
	rootDeclared: boolean;
}

export interface SwapLocationRefusal {
	id:
		| 'backup_root_outside_tree'
		| 'backup_root_supervisor_reads'
		| 'backup_root_same_filesystem'
		| 'swap_dirs_writable';
	scope: 'resolve' | 'swap';
	/** The refusal sentence, or null when the location is fine. */
	refusal: (location: SwapLocation) => string | null;
	/** The fact the panel shows beside the line (a path, or the unwritable dirs). */
	detail: (location: SwapLocation) => string;
}

/** The one truthful way to keep code backups on other storage (RDA-077): never a mount at the root. */
const ONE_FILESYSTEM_REMEDY =
	'Keep that folder on the filesystem of the instance directory: no other storage mounted there. To have the code backups on other storage too, copy them there.';

/**
 * THE SWAP'S LOCATION REFUSALS — ONE TABLE (RCY-234). Each entry is a refusal
 * the swap raises over WHERE it would put things, by the id the update panel
 * shows it under (status.ts swapLocationChecks iterates this same table, so a
 * refusal cannot ship without its panel line, and the panel can never say
 * ready over one). `resolve` entries hold for every reader of the backup root
 * (the swap, the code restore, the restore-point delete:
 * resolveBackupRootOrRefuse); `swap` entries only where a tree is renamed.
 */
export const SWAP_LOCATION_REFUSALS: readonly SwapLocationRefusal[] = Object.freeze([
	{
		id: 'backup_root_outside_tree',
		scope: 'resolve',
		refusal: ({ targetRoot, backupRoot }) =>
			backupRootIsInsideTree(backupRoot, targetRoot)
				? 'Error. The code-backup dir resolves INSIDE the code tree — its own swap would move it. Remove DEDALO_BACKUP_PATH (the default, <instance>/backups/code, is outside the tree).'
				: null,
		detail: ({ backupRoot }) => backupRoot,
	},
	{
		id: 'backup_root_supervisor_reads',
		scope: 'resolve',
		refusal: ({ backupRoot, manifestPath, rootDeclared }) =>
			supervisorBackupRootRefusal(backupRoot, manifestPath, rootDeclared),
		detail: ({ backupRoot, manifestPath, rootDeclared }) =>
			supervisorPinnedBackupRoot(manifestPath, rootDeclared) ?? backupRoot,
	},
	{
		// RDA-077: the swap (and the supervisor's rollback) RENAMES the tree into this root.
		// Asked here, before the download — it was asked after the whole pipeline had run.
		id: 'backup_root_same_filesystem',
		scope: 'swap',
		refusal: ({ targetRoot, backupRoot }) =>
			swapStaysOnOneFilesystem(targetRoot, backupRoot)
				? null
				: `Error. The code-backup root ${resolve(backupRoot)} is on another filesystem than the code tree ${resolve(targetRoot)}: a code update and its rollback rename the tree between the two, and a rename cannot cross filesystems. ${ONE_FILESYSTEM_REMEDY}`,
		detail: ({ backupRoot }) => backupRoot,
	},
	{
		id: 'swap_dirs_writable',
		scope: 'swap',
		refusal: unwritableSwapDirRefusal,
		detail: ({ targetRoot, backupRoot }) =>
			unwritableSwapDirs(targetRoot, backupRoot)
				.map((entry) => entry.dir)
				.join(', '),
	},
]);

/**
 * The location facts for a swap/restore of `targetRoot` into `backupRoot`:
 * the manifest the seams (else the environment) name, and whether the root was
 * declared — by the launcher's PROCESS environment (never ../private/.env) or by
 * a harness seam that hands the root in.
 */
export function swapLocationOf(
	targetRoot: string,
	backupRoot: string,
	seams: Pick<CodeUpdateSeams, 'writableRootsManifest' | 'backupRoot'> = {},
): SwapLocation {
	return {
		targetRoot,
		backupRoot,
		manifestPath: seams.writableRootsManifest ?? readEnv('DEDALO_WRITABLE_ROOTS_MANIFEST'),
		rootDeclared: seams.backupRoot !== undefined || backupRootDeclaredByLauncher(),
	};
}

/** DEDALO_BACKUP_PATH in the PROCESS environment (the launcher's word), not only in .env. */
function backupRootDeclaredByLauncher(): boolean {
	return processEnvValue('DEDALO_BACKUP_PATH') !== undefined;
}

/** Throw the first refusal of `scope` in table order (update.refused), if any. */
function refuseAt(location: SwapLocation, scope: SwapLocationRefusal['scope']): void {
	for (const entry of SWAP_LOCATION_REFUSALS) {
		if (entry.scope !== scope) continue;
		const message = entry.refusal(location);
		if (message !== null) refuseUpdate('update.refused', message);
	}
}

/**
 * A swap whose renames would fail for want of write permission (the instance-dir
 * rule above), or null. RCY-321: the backup-root remedy follows the PIN — where
 * the supervisor units name a root (an installer manifest, or the shipped
 * single-unit set), moving DEDALO_BACKUP_PATH is itself refused, so the only
 * remedy offered is the pinned directory's ownership.
 */
function unwritableSwapDirRefusal({
	targetRoot,
	backupRoot,
	manifestPath,
	rootDeclared,
}: SwapLocation): string | null {
	const first = unwritableSwapDirs(targetRoot, backupRoot)[0];
	if (first === undefined) return null;
	if (first.role === 'instance_dir')
		return `Error. The service user cannot write the instance directory ${first.dir} (the code tree's parent) — a code update renames the tree inside it. Give that directory to the service user; its parent may stay root-owned.`;
	const remedy =
		supervisorPinnedBackupRoot(manifestPath, rootDeclared) === null
			? 'Give it to the service user, or set DEDALO_BACKUP_PATH in the service environment AND the --backup-root of its rollback and watchdog units to one writable folder outside the code tree.'
			: 'Give it to the service user: the rollback and watchdog units read this folder, so DEDALO_BACKUP_PATH cannot move it.';
	return `Error. The service user cannot write the code-backup root ${first.dir} — a code update moves the live tree there. ${remedy}`;
}

/** The RUNTIME-PATH CENSUS gate (install/runtime_paths.ts): refuse any runtime
 * data resolving inside the code tree — the swap would carry it into the backup.
 * The remedy asks for BOTH steps (RDA-1208): moving alone leaves the engine reading the
 * old place (the key, or the recorded legacy default), setting alone leaves the files. */
function refuseRuntimeDataInsideTree(targetRoot: string): void {
	const insideTree = runtimePathsInsideTree(targetRoot);
	if (insideTree.length > 0) {
		const first = insideTree[0] as (typeof insideTree)[number];
		const remedy =
			first.remedy ??
			(first.envKey === null
				? `move it (census id '${first.id}')`
				: `move it AND set ${first.envKey} to its new place`);
		throw new DedaloError('update.refused', {
			// The FIRST offender + its env key on the wire; the full list log-only.
			publicMessage: `Error. Runtime data lives inside the code tree: ${first.path} (${remedy}) — a code swap would carry it into the backup.`,
			message: `runtime paths inside the code tree: ${insideTree
				.map((entry) => `${entry.id} (${entry.envKey ?? 'hard-coded'}): ${entry.path}`)
				.join('; ')}`,
		});
	}
}

/**
 * WHERE the code-update backup root resolves — the location half only, with no
 * verdict attached. `status.ts` reports it (and the restore points inside it)
 * on a panel that must not throw; the refusal below adds the verdict.
 */
export function resolveCodeBackupRoot(): string {
	return (readEnv('DEDALO_BACKUP_PATH') as string | undefined) ?? layoutCodeBackupRoot();
}

/** The layout's code-backup root: `<instance dir>/backups/code` (install/host/layout.ts codeBackupRoot). */
function layoutCodeBackupRoot(): string {
	return join(projectRoot, '..', 'backups', 'code');
}

/** Resolve the backup root and refuse one that sits inside the tree the swap
 * renames away (its own swap would move it), or that the supervisor does not read (RCX-070). */
export function resolveBackupRootOrRefuse(targetRoot: string, seams: CodeUpdateSeams): string {
	const backupRoot = seams.backupRoot ?? resolveCodeBackupRoot();
	refuseAt(swapLocationOf(targetRoot, backupRoot, seams), 'resolve');
	return backupRoot;
}

/**
 * THE SUPERVISOR READS ONE ROOT (RCX-070). An installer instance's rollback and
 * watchdog units are PINNED to the code-backup root with `--backup-root` (root
 * runs them; they never read the service user's .env). The swap puts the
 * previous tree and the pending sentinel under the ENGINE's root — so a
 * DEDALO_BACKUP_PATH that moves it leaves both supervisors finding "nothing to
 * do": a new tree that never comes up stays down. Such a swap is refused before
 * it starts. The pin is the manifest's `code_backup_root`, or — on a manifest
 * rendered before it — the layout's root, which the installer has always pinned.
 *
 * NO MANIFEST (RCY-121 — the class was closed only for installer instances).
 * The shipped single-unit set (deploy/dedalo-ts-rollback.service,
 * dedalo-ts-watchdog.service, installed by the manual install) pins
 * `--backup-root <instance>/backups/code` too, which outranks every .env. So a
 * DEDALO_BACKUP_PATH read from `../private/.env` pins the LAYOUT root as well —
 * the route PRODUCTION §12 and STAGING I4d used to recommend, which silently
 * lost the automatic rollback. A DEDALO_BACKUP_PATH in the PROCESS environment
 * is the launcher's own declaration (the DEDALO_SUPERVISED rule,
 * supervision.ts: the thing that restarts the process declares) — a unit's
 * Environment=, compose's environment:, a drill harness; the launcher that sets
 * it sets its supervisors' root with it, and nothing here can read that (null).
 * A harness seam that hands the root in (`seams.backupRoot`) is the same kind
 * of declaration — the test or drill owns both sides.
 */
export function supervisorBackupRootRefusal(
	backupRoot: string,
	manifestPath: string | undefined = readEnv('DEDALO_WRITABLE_ROOTS_MANIFEST'),
	rootDeclared: boolean = backupRootDeclaredByLauncher(),
): string | null {
	const pinned = supervisorPinnedBackupRoot(manifestPath, rootDeclared);
	if (pinned === null || resolve(pinned) === resolve(backupRoot)) return null;
	const base = `Error. The code-backup root ${resolve(backupRoot)} (DEDALO_BACKUP_PATH) is not the one this instance's rollback and watchdog units read (${pinned}): the previous tree and the pending sentinel would land where no supervisor looks, and a new tree that never comes up would stay down. Remove DEDALO_BACKUP_PATH from ../private/.env and restart. ${ONE_FILESYSTEM_REMEDY}`;
	return hasManifest(manifestPath)
		? base
		: `${base} (A launcher with its own rollback supervisor declares the root in the PROCESS environment — a unit's Environment=, compose environment: — and passes the same --backup-root to its rollback and watchdog.)`;
}

/** Is a writable-roots manifest named (an installer instance)? */
function hasManifest(manifestPath: string | undefined): manifestPath is string {
	return manifestPath !== undefined && manifestPath.trim() !== '';
}

/** The manifest's text, bounded (a few hundred bytes; past 64 KiB it is malformed), or null. */
function readManifestText(path: string): string | null {
	let fd: number | null = null;
	try {
		fd = openSync(path, 'r');
		return readBoundedSync(fd, 64 * 1024)?.toString('utf8') ?? null;
	} catch {
		return null;
	} finally {
		if (fd !== null) closeSync(fd);
	}
}

/**
 * The root the supervisor units are pinned to, or null when nothing this engine
 * can read pins it: the manifest's root (an installer instance); with no
 * manifest, the layout root unless DEDALO_BACKUP_PATH is declared in the process
 * environment or by a harness seam (see supervisorBackupRootRefusal). Its readers: the refusal
 * above and the unwritable-root remedy (RCY-321).
 */
export function supervisorPinnedBackupRoot(
	manifestPath: string | undefined,
	rootDeclared: boolean,
): string | null {
	if (!hasManifest(manifestPath)) return rootDeclared ? null : layoutCodeBackupRoot();
	const text = readManifestText(manifestPath);
	if (text === null) return layoutCodeBackupRoot();
	const manifest = parseWritableRootsManifest(text);
	if (typeof manifest === 'string') return layoutCodeBackupRoot();
	return manifest.code_backup_root ?? layoutCodeBackupRoot();
}

/** Does a backup root sit inside the tree the swap renames away? The ONE
 * predicate behind both the refusal above and the panel's readiness line. */
export function backupRootIsInsideTree(backupRoot: string, targetRoot: string): boolean {
	const rootResolved = resolve(targetRoot);
	const backupResolved = resolve(backupRoot);
	return backupResolved === rootResolved || backupResolved.startsWith(rootResolved + sep);
}

/**
 * The archive ACQUISITION + INTEGRITY chain (`download` and `verify` phases):
 * configured-origin match, capped TLS download, sha256 against the declared
 * digest, ZIP magic sniff, zipinfo pre-validation. Returns the verified zip's
 * path; every failure refuses (a download failure THROWS out of
 * downloadReleaseArchive, typed).
 */
async function acquireVerifiedArchive(
	request: UpdateRequest,
	stagingDir: string,
	seams: CodeUpdateSeams,
	phases: PhaseTracker,
): Promise<string> {
	const verifySha = seams.verifySha ?? sha256Of;
	const codeServer = config.update.codeServers.find((entry) => {
		try {
			return new URL(entry.url).origin === new URL(request.url).origin;
		} catch {
			return false;
		}
	});
	if (codeServer === undefined) {
		refuseUpdate(
			'request.invalid_options',
			'Error. Release URL is not on a configured code server',
		);
	}
	// U-41: the archive and its digest must be what the MASTER offers this
	// install — the browser only selected the item.
	await pinToMasterManifest(request, codeServer, seams.readCodeManifest);
	phases.start('download');
	const zipPath = join(stagingDir, `${request.version}.zip`);
	await downloadReleaseArchive({
		url: request.url,
		configuredOrigin: new URL(codeServer.url).origin,
		targetPath: zipPath,
	});

	phases.start('verify');
	if (verifySha(zipPath) !== request.declaredSha) {
		refuseUpdate('update.refused', 'Error. Release checksum mismatch — refusing to install');
	}
	if (!looksLikeZip(zipPath)) {
		refuseUpdate('update.refused', 'Error. Downloaded release is not a ZIP archive');
	}
	const preValidation = await preValidateArchive(zipPath);
	if (preValidation !== null) {
		refuseUpdate('update.refused', `Error. Unsafe release archive: ${preValidation}`);
	}
	return zipPath;
}

/**
 * Walk the live tree for entries ABSENT from the release that match a secret
 * pattern (`certs/` dirs, key/cert extensions, `.env*`). A full nested diff
 * is impossible — a file the release removed is indistinguishable from an
 * operator drop-in — so only secret-shaped untracked entries are reported
 * (the module header states this limit). Returns tree-relative paths; a
 * flagged directory is reported once, without descending.
 */
function nestedUntrackedSecrets(codeRoot: string, targetRoot: string): string[] {
	const offenders: string[] = [];
	// `prefix` is '' at the root, else 'dir/…/': relPath is always prefix+name.
	const walk = (prefix: string): void => {
		for (const name of readdirSync(join(targetRoot, prefix))) {
			if (isSecretWalkSkipped(prefix, name)) continue;
			const relPath = prefix + name;
			if (!existsSync(join(codeRoot, relPath)) && isSecretShapedName(name)) {
				offenders.push(relPath);
				continue; // a flagged dir is enough — no need to descend
			}
			if (lstatSync(join(targetRoot, relPath)).isDirectory()) walk(`${relPath}/`);
		}
	};
	walk('');
	return offenders;
}

/** Entries the secret walk never descends into or reports: preserved root
 * entries, and node_modules/.git anywhere (huge, engine-owned). */
function isSecretWalkSkipped(prefix: string, name: string): boolean {
	return (
		name === 'node_modules' || name === '.git' || (prefix === '' && PRESERVE_ROOT_ENTRIES.has(name))
	);
}

/**
 * Prepare the EXTRACTED quarantine for the swap (`deps` and `preflight`
 * phases): root whitelist, hard .bun-version gate, dependency install, smoke
 * boot. Nothing here touches the live tree.
 *
 *  - ROOT WHITELIST (post-extraction, pre-anything-destructive): every
 *    top-level entry of the live tree must be accounted for — shipped by the
 *    release, preserved across the swap, node_modules (backed up, by design),
 *    or a census-registered runtime path (already refused earlier if inside).
 *  - The HARD .bun-version gate: the swap hands the tree to the RUNNING bun
 *    (process.execPath) via the supervisor, so a release pinning a different
 *    Bun must not be installed until the operator installs that Bun. (The
 *    boot-time check in server.ts stays a warning — that tree is already
 *    running.)
 *  - PRE-FLIGHT SMOKE BOOT (smoke_boot.ts): boot the quarantine once; a tree
 *    that cannot start never replaces a working one.
 */

/**
 * The SECRET-SHAPE refusal, on its own (2026-08-26). The first rename carries
 * the WHOLE live tree into the backup dir, so an operator's `certs/`,
 * `.env.local` or `deploy/*.pem` — absent from the tree about to land — would
 * follow it there and the new tree would come up without them.
 *
 * DIRECTION-FREE, which is why it is the half a RESTORE can reuse: it asks
 * only "is this secret-shaped thing missing from the incoming tree?", a
 * question whose answer does not depend on which tree is newer. The walk
 * starts at `prefix: ''`, so root-level secrets are covered here too — the
 * root whitelist below adds nothing to the secret story.
 */
export function refuseUntrackedSecrets(codeRoot: string, targetRoot: string): void {
	const nestedSecrets = nestedUntrackedSecrets(codeRoot, targetRoot);
	if (nestedSecrets.length > 0) {
		refuseArchive(
			`Error. Untracked secret-shaped entries under shipped directories would be moved into the backup by the swap: ${nestedSecrets.join(', ')} — move them out of the tree before updating.`,
		);
	}
}

/** The ROOT WHITELIST + the secret walk (prepareQuarantine's first gates — see
 * its doc comment; the module header states the nested check's honest limit).
 *
 * UPDATE-ONLY, and the `shipped` set is why (2026-08-26). It reads the root of
 * the tree ABOUT TO LAND and refuses every live root entry missing from it —
 * sound only while the incoming tree is NEWER, so that what it ships is a
 * superset of what the outgoing one did. A RESTORE inverts that: the incoming
 * tree is older, so every root entry added by a release since the point was cut
 * (`SECURITY.md` + `.gitleaks.toml` in f6ded58d80, `cliff.toml` in 8a26b27a6d,
 * `install.sh` + `docker-compose.simple.yml` in 7e3a27e026 …) reads as
 * "unaccounted". Measured: restoring across 2026-08-03 refused with "move them
 * out of the tree (or delete them)" — telling the operator to delete SHIPPED
 * release files, in a sentence that says "before updating", on the one path
 * whose whole purpose is recovering a broken install. Worse, the verdict is
 * invisible to `restorabilityOf`, so the panel offered a button the pipeline
 * then refused — the disagreement both modules' headers forbid.
 *
 * So the restore path calls `refuseUntrackedSecrets` alone. What it gives up is
 * the non-secret-shaped operator drop-in, which on a restore is indistinguishable
 * from ordinary release drift; what it keeps is the hazard that actually loses
 * data.
 *
 * RETIRED entries (2026-10-07). The shipped set covers growth, not removal: a
 * root entry the NEXT release drops (`.vscode`, shipped until 0ebc82b616) is
 * missing from `codeRoot` exactly like an operator drop-in, and refusing it
 * left an install without shell access unable to update at all. The live
 * tree's OWN stamp records the root of the archive it was installed from
 * (install_stamp.ts), so an entry listed there is release-shipped and rides the
 * old tree into the backup — where retired release files belong. A tree with
 * no recorded list proves nothing and refuses as before. The incoming tree's
 * `export-ignore` roots (releaseExcludedRootEntriesOf — a checkout's agent
 * aliases) retire the same way. The secret walk below
 * still covers retired dirs: it walks the whole live tree. */
export function refuseUnaccountedLiveEntries(codeRoot: string, targetRoot: string): void {
	const shipped = new Set(readdirSync(codeRoot));
	const previouslyShipped = installedRootEntriesOf(targetRoot);
	const repoOnly = releaseExcludedRootEntriesOf(codeRoot);
	// Sorted: readdir order is filesystem-defined (APFS sorts, ext4 does
	// not), and the operator messages below must read the same everywhere.
	const unaccounted = readdirSync(targetRoot)
		.sort()
		.filter(
			(name) =>
				!shipped.has(name) &&
				!PRESERVE_ROOT_ENTRIES.has(name) &&
				!IGNORED_ROOT_ENTRIES.has(name) &&
				name !== 'node_modules',
		);
	// A checkout carries the export-ignored aliases as SYMLINKS; a real
	// `.claude/` dir or a hand-written CLAUDE.md is operator content.
	// One lstat per name: the three lists must partition `unaccounted`.
	const repoOnlyAliases = unaccounted.filter(
		(name) => repoOnly.has(name) && lstatSync(join(targetRoot, name)).isSymbolicLink(),
	);
	const rest = unaccounted.filter((name) => !repoOnlyAliases.includes(name));
	const retired = rest.filter((name) => previouslyShipped?.has(name) === true);
	const unknown = rest.filter((name) => previouslyShipped?.has(name) !== true);
	if (unknown.length > 0) {
		refuseArchive(
			`Error. Unknown entries at the code-tree root would be moved into the backup by the swap: ${unknown.join(', ')} — move them out of the tree (or delete them) before updating.`,
		);
	}
	refuseUntrackedSecrets(codeRoot, targetRoot);
	if (retired.length > 0) {
		console.warn(
			`[code update] retired root entries (shipped by the installed release, dropped by this one) move into the backup: ${retired.join(', ')}`,
		);
	}
	if (repoOnlyAliases.length > 0) {
		console.warn(
			`[code update] checkout-only root links (export-ignored, never in a release) move into the backup: ${repoOnlyAliases.join(', ')}`,
		);
	}
}

async function prepareQuarantine(
	codeRoot: string,
	targetRoot: string,
	stagingDir: string,
	seams: CodeUpdateSeams,
	phases: PhaseTracker,
): Promise<void> {
	refuseUnaccountedLiveEntries(codeRoot, targetRoot);

	phases.start('deps');
	const quarantinePin = readFileSync(join(codeRoot, '.bun-version'), 'utf8').trim();
	if (quarantinePin !== '' && quarantinePin !== Bun.version) {
		refuseUpdate(
			'update.refused',
			`Error. The release pins Bun ${quarantinePin} but this server runs Bun ${Bun.version} — install the pinned Bun first, then retry the update.`,
		);
	}
	await (seams.installDeps ?? installDepsReal)(codeRoot);

	phases.start('preflight');
	// BEFORE the smoke boot: the new release's real boot reads the renamed keys,
	// and its smoke child judges the live .env this call has just completed.
	await renameRetiredEnvKeysStep(codeRoot, seams, phases);
	await (seams.smokeBoot ?? smokeBootQuarantine)(codeRoot, stagingDir);
}

/** The preflight's rename step: the seam or the real door, its sentence on the phase track. */
async function renameRetiredEnvKeysStep(
	codeRoot: string,
	seams: CodeUpdateSeams,
	phases: PhaseTracker,
): Promise<void> {
	const rename =
		seams.renameRetiredEnvKeys ??
		((root: string) => renameRetiredEnvKeysPreSwap(root, join(privateDir, '.env')));
	const renamed = await rename(codeRoot);
	if (renamed !== null) phases.note(renamed);
}

/** The quarantine tree's rename entry (scripts/ops/rename_retired_env_keys.ts). */
export const RETIRED_ENV_RENAME_ENTRY = join('scripts', 'ops', 'rename_retired_env_keys.ts');

/**
 * Rename, in the LIVE `envPath`, the keys the QUARANTINE tree retired — with
 * that tree's own entry, because this (running, older) updater cannot know
 * them. APPEND-ONLY (src/config/env_retired_rename.ts). A tree without the
 * entry (a release cut before 2026-11-23) is skipped, said in the log. A key
 * the entry could not rename (set in the process environment, unwritable file)
 * refuses the update, every such key named: its real boot would refuse.
 * Returns the operator's progress sentence when keys were renamed, else null.
 */
export async function renameRetiredEnvKeysPreSwap(
	codeRoot: string,
	envPath: string,
): Promise<string | null> {
	if (!existsSync(join(codeRoot, RETIRED_ENV_RENAME_ENTRY))) {
		console.warn(
			`[code update] the release ships no ${RETIRED_ENV_RENAME_ENTRY} — retired config keys are not renamed before the swap (its own boot judges them)`,
		);
		return null;
	}
	const report = await runRetiredEnvRenameEntry(codeRoot, envPath);
	for (const { retired, replacement } of report.appended) {
		console.warn(
			`[code update] RETIRED key renamed: appended '${replacement}' to ${envPath} with the value of '${retired}' (that line is kept)`,
		);
	}
	if (report.refused.length > 0) {
		const named = report.refused.map((key) => refusedRetiredKeyText(key, envPath)).join('; ');
		refuseUpdate(
			'update.refused',
			`Error. The new release retired config keys that cannot be renamed automatically: ${named} — nothing was swapped`,
		);
	}
	return report.appended.length === 0
		? null
		: `Renamed retired config keys in ${envPath}: ${report.appended.map(({ retired, replacement }) => `${retired} → ${replacement}`).join(', ')}`;
}

interface RetiredEnvRenameReport {
	appended: { retired: string; replacement: string }[];
	refused: { retired: string; replacement: string; blocker: string }[];
}

/** Spawn the quarantine entry and parse its one JSON line; refuses on a crash or bad output. */
async function runRetiredEnvRenameEntry(
	codeRoot: string,
	envPath: string,
): Promise<RetiredEnvRenameReport> {
	// The LIVE process env, not envSnapshot: the entry tells a key set in the
	// process environment from one set in the file, and the snapshot merges them.
	const child = Bun.spawn([process.execPath, 'run', RETIRED_ENV_RENAME_ENTRY, envPath], {
		cwd: codeRoot,
		env: liveProcessEnv(),
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const parsed = parseRetiredEnvRenameReport(stdout, exitCode);
	if ('failure' in parsed) {
		return refuseUpdate(
			'update.refused',
			'Error. The new release could not check the configuration for retired keys — nothing was swapped',
			new Error(`retired-key rename: ${parsed.failure}\n${stderr.trim()}`, { cause: parsed.cause }),
		);
	}
	return parsed.report;
}

/**
 * The entry's last stdout line as its report, or why it is not one: an engine
 * sentence plus, for a parse failure, the parser's error VALUE as the refusal's
 * log-only cause (P2-23: never its text as data).
 */
function parseRetiredEnvRenameReport(
	stdout: string,
	exitCode: number,
): { report: RetiredEnvRenameReport } | { failure: string; cause?: unknown } {
	if (exitCode !== 0) return { failure: `exit ${exitCode}` };
	try {
		const report: unknown = JSON.parse(stdout.trim().split('\n').pop() ?? '');
		if (report === null || typeof report !== 'object') return { failure: 'no report' };
		return { report: report as RetiredEnvRenameReport };
	} catch (error) {
		return { failure: 'the last stdout line is not JSON', cause: error };
	}
}

/** One refused key, worded for the operator by its blocker. */
function refusedRetiredKeyText(
	{ retired, replacement, blocker }: RetiredEnvRenameReport['refused'][number],
	envPath: string,
): string {
	if (blocker === 'process_env') {
		return `${retired} → ${replacement} (set in the process environment: rename it there)`;
	}
	if (blocker === 'readback') {
		return `${retired} → ${replacement} (the appended line did not read back as its value, rolled back: add it by hand)`;
	}
	return `${retired} → ${replacement} (${envPath} is not writable)`;
}

/**
 * `assertSwapPreconditions`, but a refusal is REPORTED on the phase track
 * before it propagates. These gates (image channel, a runtime path inside the
 * tree, a backup root inside it) are the likeliest first-run outcomes, and they
 * fire before any phase has started — without this the operator watched an
 * all-pending track and got only a generic sentence.
 */
export function swapPreconditionsWithFrame(
	targetRoot: string,
	seams: CodeUpdateSeams,
	phases: PhaseTracker,
): string {
	try {
		return assertSwapPreconditions(targetRoot, seams);
	} catch (error) {
		phases.fail(errorText(error));
		throw error;
	}
}

/**
 * The sentence a phase frame carries for any thrown value: the WIRE text, never the
 * log-only `message` (raw unzip / bun stderr, server paths) — the frame reaches the
 * panel and the job's served pfile as it is (RDA-694).
 */
export function errorText(error: unknown): string {
	return wireMessage(toDedaloError(error));
}

/**
 * The EXCLUSIVE RUN LOCK — `<backupRoot>/.code_staging.lock`.
 *
 * Nothing in the request path serialized code updates. `stagingDir` is a fixed
 * path shared by every run; `prepareStagingDirOrRefuse` swept it
 * unconditionally; the client sends `prevent_lock: true` so the record lock is
 * bypassed; and `mediaJobs.submit` has no duplicate guard unless the submitter
 * opts in (`exclusive` — only the av builds do, A1-01). Two admins pressing Update
 * — or one admin in two browsers, since the client's busy flag is per-browser
 * IndexedDB and sits on a different button — therefore ran two whole-tree
 * replacements against one staging dir. Three ways that ends badly, all
 * unattended, all on an install whose only recovery is the tree being replaced:
 *  - B sweeps A's quarantine AFTER A's smoke boot passed and nothing
 *    re-validates before the rename, so a partially-unlinked tree is renamed
 *    over the live one;
 *  - A's restart() fires 250 ms after its swap and can kill B between
 *    `renameToBackup` and `renameIntoPlace` — leaving NO tree at projectRoot;
 *  - both write `last_code_update.json`, so the second pending sentinel
 *    overwrites the first and the rollback contract names the wrong backupDir.
 *
 * The lock is a SIBLING of the staging dir, so the sweep cannot remove it. It
 * is an flock(2) on that file (files/atomic_json.ts holdFileLock — RCX-305), not
 * a pid in it: the kernel drops it when the holder dies, so the lock left by a
 * successful swap (the process dies BY DESIGN in the restart), an OOM or a
 * `docker restart` mid-run never needs reclaiming — and nothing judges a pid
 * that a container engine, PID 1 again after every start, would always find
 * alive. Exclusive within one process too (each take opens its own file
 * description). The file says WHO holds it (version, startedAt) and is never
 * deleted.
 */
// `<backupRoot>/.code_staging.lock` — restore_points.ts codeRunLockPath.

/** Who holds the run lock, as its holder wrote it (never a pid — RCX-305). */
export interface CodeRunLockOwner {
	version?: string;
	startedAt?: string;
}

/**
 * Take the run lock or REFUSE. Returns the release function; only the holder
 * may sweep the staging dir.
 *
 * The owner note is a DIAGNOSTIC (W9 review S3-12): a failed write (a full
 * backup volume — likely during an update) is logged and the lock KEPT. It
 * used to throw past the held flock, whose release nobody then had: every
 * later update, restore and restore-point delete in the process was refused
 * until a restart. `writeOwner` is the test seam.
 */
export function acquireRunLockOrRefuse(
	backupRoot: string,
	version: string,
	writeOwner: (fd: number, owner: CodeRunLockOwner) => void = writeRunLockOwner,
): () => void {
	const lockPath = codeRunLockPath(backupRoot);
	mkdirSync(backupRoot, { recursive: true });
	const held = holdFileLock(lockPath);
	if (held === null) {
		const owner = readCodeRunLockOwner(lockPath);
		refuseUpdate(
			'update.refused',
			`Error. A code update, restore or restore-point deletion (${owner?.version ?? 'unknown'}) is already running on this installation${owner?.startedAt === undefined ? '' : ` since ${owner.startedAt}`} — wait for it to finish before starting another.`,
		);
	}
	try {
		writeOwner(held.fd, { version, startedAt: new Date().toISOString() });
	} catch (error) {
		console.warn(
			`[code update] run lock taken, but its owner note could not be written (${(error as Error).message}) — kept: the note is a diagnostic`,
		);
	}
	return held.release;
}

/** The holder's own note, in the locked file (truncated first: a longer older note never shows through). */
function writeRunLockOwner(fd: number, owner: CodeRunLockOwner): void {
	ftruncateSync(fd, 0);
	writeFileSync(fd, `${JSON.stringify(owner)}\n`);
}

/** What the lock file says, or null (absent, empty, torn). A diagnostic, never a verdict. */
function readCodeRunLockOwner(lockPath: string): CodeRunLockOwner | null {
	try {
		const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as CodeRunLockOwner;
		return typeof parsed === 'object' && parsed !== null ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * Is the run lock held NOW (a code update or restore in progress), and by whom?
 * null when free. A probe: takes and drops the lock when free (the panel, the
 * restore-point delete). A root that does not exist yet = free.
 */
export function codeRunLockHolder(backupRoot: string): CodeRunLockOwner | null {
	const lockPath = codeRunLockPath(backupRoot);
	if (!existsSync(lockPath)) return null;
	const held = holdFileLock(lockPath);
	if (held === null) return readCodeRunLockOwner(lockPath) ?? {};
	held.release();
	return null;
}

/** Refuse a staging dir holding a PARKED tree (a previous run's failed swap
 * restore — never sweep it), else sweep and recreate it empty. */
export function prepareStagingDirOrRefuse(stagingDir: string): void {
	if (existsSync(join(stagingDir, STAGING_KEEP_MARKER))) {
		refuseUpdate(
			'update.refused',
			'Error. The code-staging dir holds a parked tree from a previously failed swap restore — recover it (see the server log of that run) before updating.',
		);
	}
	rmSync(stagingDir, { recursive: true, force: true });
	mkdirSync(stagingDir, { recursive: true });
}

/**
 * The sentinel-guarded swap: pending sentinel FIRST (awaited and verified,
 * before the first rename — a failed write refuses while the live tree is
 * untouched), then the rename swap; when the swap fails FULLY RESTORED (live
 * tree back, no backup dir) the pending sentinel is retracted best-effort
 * (the rollback script tolerates a leftover pending sentinel naming a
 * nonexistent backupDir).
 */
export async function sentinelGuardedSwap(
	codeRoot: string,
	targetRoot: string,
	backupRoot: string,
	backupDir: string,
	stagingDir: string,
	sentinel: UpdateSentinel,
	seams: CodeUpdateSeams,
): Promise<void> {
	try {
		await writeUpdateSentinel(backupRoot, sentinel);
	} catch (error) {
		rethrowOrRefuseUpdate(
			error,
			'update.failed',
			'Error. Could not record the update sentinel (the rollback contract requires it) — nothing was swapped, the live tree is untouched',
		);
	}
	try {
		renameSwap(codeRoot, targetRoot, backupDir, stagingDir, seams);
	} catch (error) {
		retractSentinelIfFullyRestored(targetRoot, backupRoot, backupDir);
		throw error;
	}
}

/** Best-effort pending-sentinel retraction after a swap failure that left the
 * live tree fully restored in place (no backup dir was created). */
function retractSentinelIfFullyRestored(
	targetRoot: string,
	backupRoot: string,
	backupDir: string,
): void {
	if (existsSync(targetRoot) && !existsSync(backupDir)) {
		try {
			rmSync(join(backupRoot, 'last_code_update.json'), { force: true });
		} catch {
			// best-effort retraction only
		}
	}
}

/**
 * THE DISK-SPACE GATE, before the first byte is downloaded. Peak cost of an
 * update is a second copy of the live tree in staging (archive + extracted tree
 * + its own node_modules); disk_space.ts measures both sides. An unmeasurable
 * side never refuses — see checkUpdateSpace.
 *
 * Placed here, and not later, because every phase after it SPENDS disk: the
 * remote install of 2026-08-25 downloaded, verified and extracted a release
 * before dying inside `bun install` with a screenful of NoSpaceLeft.
 *
 * PRESERVE_ROOT_ENTRIES is handed to the measure because those entries are
 * MOVED by the swap, never staged — counting `.git` would refuse updates that
 * fit comfortably (see disk_space.ts).
 */
async function refuseOnInsufficientSpace(
	targetRoot: string,
	backupRoot: string,
	seams: SpaceSeams,
): Promise<void> {
	const space = await checkUpdateSpace(targetRoot, backupRoot, PRESERVE_ROOT_ENTRIES, seams);
	if (space.sufficient) {
		// A null side means the gate could not run. It does not refuse (see
		// checkUpdateSpace), but it says so — an update that later dies of
		// ENOSPC must not look like one this check cleared.
		if (space.available === null || space.required === null) {
			console.warn(
				`[code update] disk-space gate DISARMED (available=${space.available}, required=${space.required}) — proceeding unchecked`,
			);
		}
		return;
	}
	refuseUpdate(
		'update.refused',
		`Error. Not enough free disk space to install a release: ${formatGb(space.available ?? 0)} available where the update stages (${backupRoot}), about ${formatGb(space.required ?? 0)} needed — free space and retry.`,
	);
}

/**
 * Refuse when the job this run belongs to was STOPPED (an operator's stop, the
 * lane deadline). The job manager marks such a job terminal but cannot stop an
 * awaiting worker, so the pipeline asks at its long boundaries — after the
 * backup verification and before the swap — rather than install and restart
 * under a job the panel already reports as stopped. The code restore asks the same
 * (code_restore.ts, RDA-398).
 */
export function refuseIfStopped(
	signal: AbortSignal | undefined,
	where: string,
	what = 'Code update',
): void {
	if (signal?.aborted !== true) return;
	refuseUpdate(
		'update.refused',
		`Error. ${what} stopped ${where} — nothing was swapped and the live tree is untouched`,
	);
}

/**
 * The last question before the live tree moves. The download, the deps install and the smoke
 * boot take minutes: a job stopped meanwhile, or an install whose maintenance mode was
 * switched off (RDA-379), ends here with the live tree, the sentinel and the backups untouched.
 */
function refuseBeforeSwap(signal: AbortSignal | undefined, principal: Principal): void {
	refuseIfStopped(signal, 'before the swap');
	checkUpdatePreconditions(principal);
}

/** The full code-update pipeline. Seam-driven; production passes no seams but the job's `onPhase` and `signal`. */
export async function updateCode(
	rawOptions: unknown,
	principal: Principal,
	seams: CodeUpdateSeams = {},
): Promise<CodeUpdateResponse> {
	if (!engineOwnsInstall()) {
		refuseUpdate('update.refused', 'Error. Code update is not runnable on this engine');
	}
	// Preconditions + request shape FIRST — a malformed request (including a
	// missing/malformed sha) refuses BEFORE any network fetch, by contract.
	const request = await parseUpdateRequest(rawOptions, principal, seams);
	const { version } = request;

	const targetRoot = seams.targetRoot ?? projectRoot;
	// The tracker is built BEFORE the swap preconditions so their refusals (the
	// image channel, a runtime path inside the tree, an unknown root entry — the
	// likeliest first-run outcomes) still reach the operator's phase track.
	// Built after parseUpdateRequest because the frames carry the version.
	const phases = createPhaseTracker(version, seams.onPhase, request.backupWaived);
	const backupRoot = swapPreconditionsWithFrame(targetRoot, seams, phases);
	const stagingDir = codeStagingDir(backupRoot);
	const restart = seams.restart ?? scheduleServerRestartReal;

	// SINGLE-FLIGHT. Taken before anything reads or writes the shared staging
	// dir, and released only in the `finally` — a second run refuses here
	// instead of sweeping the first run's quarantine out from under it.
	const releaseRunLock = acquireRunLockOrRefuse(backupRoot, version);

	try {
		prepareStagingDirOrRefuse(stagingDir);
		await refuseOnInsufficientSpace(targetRoot, backupRoot, seams.space ?? {});

		const zipPath = await acquireVerifiedArchive(request, stagingDir, seams, phases);

		phases.start('extract');
		const quarantine = join(stagingDir, 'extract');
		const codeRoot = await extractArchive(zipPath, quarantine);
		writeInstallStampSync(codeRoot, request);
		await refuseForeignQuarantine(codeRoot, request);
		// The Publication API census (publication_manifest.ts, publication host
		// L1): what was verified is what the engine may later push to a
		// publication host. Written with the stamp, before the deps install and
		// the smoke boot, so the tree validated is the tree that lands.
		await writePublicationManifest(codeRoot, request.declaredSha);

		await prepareQuarantine(codeRoot, targetRoot, stagingDir, seams, phases);

		// The LAST point of no consequence: past it the live tree moves.
		refuseBeforeSwap(seams.signal, principal);
		phases.start('swap');
		const stamp = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
		// The RELEASE IDENTITY names the restore point and the sentinel's
		// `previousVersion` (U-07): the data triple is shared by every beta of
		// it, so a backup named after it could not say which build it holds.
		const previousVersion = runningReleaseOf(seams);
		const backupDir = join(
			backupRoot,
			backupDirName(previousVersion, installedDigestOf(targetRoot), stamp),
		);
		mkdirSync(backupRoot, { recursive: true });

		// ROLLBACK SENTINEL FIRST — `status:"pending"`, naming the backupDir the
		// swap INTENDS to create, awaited and verified, BEFORE the first rename.
		// A crash anywhere inside the swap always leaves a pending sentinel for
		// the supervisor-side rollback (which tolerates a not-yet-created backupDir).
		await sentinelGuardedSwap(
			codeRoot,
			targetRoot,
			backupRoot,
			backupDir,
			stagingDir,
			{
				version: targetIdentityOf(request),
				previousVersion,
				updateMode: 'clean',
				stamp,
				backupDir,
				installDigest: request.declaredSha,
				status: 'pending',
				rollback_attempted: false,
				backup_waived: request.backupWaived,
			},
			seams,
		);

		return restartIntoInstalled(request, phases, restart);
	} catch (error) {
		phases.fail(errorText(error));
		rethrowOrRefuseUpdate(error, 'update.failed', 'Error. Code update failed');
	} finally {
		cleanStagingDir(stagingDir);
		// Released AFTER the staging sweep, so no other run can enter while this
		// one is still touching the dir. On the success path the process dies in
		// the restart moments later; the kernel drops its flock with it (RCX-305).
		releaseRunLock();
	}
}

function scheduleServerRestartReal(reason: string): void {
	void import('./restart.ts').then(({ scheduleServerRestart }) => {
		scheduleServerRestart(`code update: ${reason}`);
	});
}
