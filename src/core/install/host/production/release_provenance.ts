/**
 * RCX-246 — THE RELEASE ROOT LAST STAGED INTO AN INSTANCE'S bin/, RECORDED BY ROOT.
 *
 * The `--refresh-units` verb picks which genuine release it accepts by the
 * instance tree's build stamp, and the service user can write that file: a
 * compromised `ded_<i>` could show the operator an OLDER release's stamp and have
 * root re-stage that release's root-run scripts and drop-ins (losing every later
 * fix to a script root runs on a timer). Every stage of the root-run scripts —
 * the install's runtime step and the verb — now also writes
 * `/opt/dedalo/instances/<i>/bin/.release` (root:root 0644, in the root-owned bin
 * dir the service user cannot write), and refuses a stage whose release identity
 * orders BEFORE the one recorded there (compareReleaseIdentities, the semver §11
 * order), unless the operator says `--allow-downgrade`. The tree's stamp stays a
 * hint for the message only.
 *
 * ONE IDENTITY, TWO BUILDS (W8b #10). The developer channel installs a
 * `<v>-dev` build over the SAME identity, so the identity order cannot tell an
 * older build from a later one — the commit does. The record therefore carries
 * the build's commit sha AND its commit date (build_info.txt's `%cI`, read from
 * the stage, which the verb has verified). For one identity whose recorded and
 * staged commits are both known and differ, the stage passes only when its
 * commit date is STRICTLY LATER than the recorded one. Equal dates, or a record
 * without a date (written before this rule), leave the order undecidable — a
 * sha alone has no order — and undecidable is refused like a downgrade (the
 * same bias as a garbled record), naming both commits; `--allow-downgrade` says
 * the operator knows. An unstamped side (a checkout, sha null) has no build to
 * compare: the identity order alone judges it, as before.
 *
 * No file yet (an instance staged before this rule): no floor, and the stage
 * writes the first one. A file that cannot be read as a provenance record is
 * refused like a downgrade: root wrote it, so a garbled one is damage, and
 * guessing an order for garbage is how a downgrade gets waved through.
 */

import { compareReleaseIdentities, parseReleaseVersion } from '../../../update/release_identity.ts';
import type { HostFs } from '../fs.ts';
import { hostRefuse } from '../refuse.ts';

/** The file's name inside the instance's bin dir. */
export const RELEASE_PROVENANCE_FILE = '.release';

/** The verb's opt-out flag (install_plan.ts parses it; only with --refresh-units). */
export const ALLOW_DOWNGRADE_FLAG = '--allow-downgrade';

const SCHEMA = 'dedalo.install.release_provenance/1';

export interface ReleaseProvenance {
	/** The release identity of the stage (installerIdentity().version). */
	readonly release: string;
	/** Its build commit, when the stage carries a stamp. */
	readonly build_sha: string | null;
	/** Its commit's ISO date (build_info.txt `%cI`), when stamped; absent on a pre-W8b-#10 record. */
	readonly build_date?: string | null;
}

export function provenancePath(binDir: string): string {
	return `${binDir}/${RELEASE_PROVENANCE_FILE}`;
}

/** The bytes root writes. */
export function renderProvenance(provenance: ReleaseProvenance): string {
	return `${JSON.stringify({ schema: SCHEMA, ...provenance }, null, '\t')}\n`;
}

/** The recorded identity: null = no file; 'unreadable' = a file that is no record. */
export function readProvenance(fs: HostFs, binDir: string): string | null | 'unreadable' {
	const record = readProvenanceRecord(fs, binDir);
	return record === null || record === 'unreadable' ? record : record.release;
}

/** The whole record (identity + build): null = no file; 'unreadable' = a file that is no record. */
export function readProvenanceRecord(
	fs: HostFs,
	binDir: string,
): ReleaseProvenance | null | 'unreadable' {
	const text = fs.readText(provenancePath(binDir));
	if (text === null) return null;
	try {
		return recordFrom(JSON.parse(text)) ?? 'unreadable';
	} catch {
		return 'unreadable'; // not JSON
	}
}

/** A parsed file as a record, or null when it is none (wrong schema, no parseable release). */
function recordFrom(value: unknown): ReleaseProvenance | null {
	const parsed = (value ?? {}) as Record<string, unknown>;
	if (parsed.schema !== SCHEMA || typeof parsed.release !== 'string') return null;
	if (parseReleaseVersion(parsed.release) === null) return null;
	return {
		release: parsed.release,
		build_sha: stringOrNull(parsed.build_sha),
		build_date: stringOrNull(parsed.build_date),
	};
}

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * Two builds of ONE identity: is the staged one provably LATER? Only a strictly
 * later commit date proves it; equal dates or a missing date cannot be ordered.
 */
function laterBuild(staged: ReleaseProvenance, recorded: ReleaseProvenance): boolean {
	const stagedAt = Date.parse(staged.build_date ?? '');
	const recordedAt = Date.parse(recorded.build_date ?? '');
	return Number.isFinite(stagedAt) && Number.isFinite(recordedAt) && stagedAt > recordedAt;
}

const buildName = (provenance: ReleaseProvenance): string =>
	`${provenance.release} at ${(provenance.build_sha ?? '').slice(0, 12)}${provenance.build_date ? ` (${provenance.build_date})` : ''}`;

/**
 * Refuse a stage of `staged` over a bin dir that recorded a LATER release — or
 * a different build of the same identity not provably later — or an unreadable
 * record, unless `allowDowngrade`. Before any write.
 */
export function assertNotDowngrade(
	fs: HostFs,
	binDir: string,
	staged: ReleaseProvenance,
	allowDowngrade: boolean,
): void {
	if (allowDowngrade) return;
	const recorded = readProvenanceRecord(fs, binDir);
	if (recorded === null) return;
	const path = provenancePath(binDir);
	if (recorded === 'unreadable') {
		hostRefuse(
			'install.state_conflict',
			`${path} is not a release record root wrote — nothing was written; if you know which release this instance's root-run scripts must be, run again with ${ALLOW_DOWNGRADE_FLAG} to stage this one (${staged.release}) over it`,
		);
	}
	assertIdentityNotOlder(staged, recorded, path);
	assertBuildNotOlder(staged, recorded, path);
}

/** The identity order (semver §11): an earlier identity is refused. */
function assertIdentityNotOlder(
	staged: ReleaseProvenance,
	recorded: ReleaseProvenance,
	path: string,
): void {
	if (compareReleaseIdentities(staged.release, recorded.release) >= 0) return;
	hostRefuse(
		'install.state_conflict',
		`the staged release ${staged.release} is OLDER than the one root last staged into this instance (${recorded.release}, ${path}) — nothing was written: its root-run scripts and units would undo later fixes. Stage the release the instance runs (or a newer one); only if you mean to go back, run again with ${ALLOW_DOWNGRADE_FLAG}`,
	);
}

/** Both sides stamped, with different commits (an unstamped side has no build to compare). */
function differentBuilds(staged: ReleaseProvenance, recorded: ReleaseProvenance): boolean {
	return (
		staged.build_sha !== null &&
		recorded.build_sha !== null &&
		staged.build_sha !== recorded.build_sha
	);
}

/** One identity, two builds: refused unless the staged one is provably later (W8b #10). */
function assertBuildNotOlder(
	staged: ReleaseProvenance,
	recorded: ReleaseProvenance,
	path: string,
): void {
	if (compareReleaseIdentities(staged.release, recorded.release) !== 0) return;
	if (!differentBuilds(staged, recorded) || laterBuild(staged, recorded)) return;
	hostRefuse(
		'install.state_conflict',
		`the staged build ${buildName(staged)} is not provably LATER than the build of the same release root last staged into this instance (${buildName(recorded)}, ${path}) — nothing was written: an older build's root-run scripts and units would undo later fixes, and two builds of one release are ordered only by a strictly later commit date. Stage the build the instance runs (or a later one); only if you mean this build, run again with ${ALLOW_DOWNGRADE_FLAG}`,
	);
}
