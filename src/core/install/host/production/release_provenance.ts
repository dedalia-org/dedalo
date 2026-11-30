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
	const text = fs.readText(provenancePath(binDir));
	if (text === null) return null;
	try {
		const parsed = JSON.parse(text) as { schema?: unknown; release?: unknown };
		if (
			parsed.schema === SCHEMA &&
			typeof parsed.release === 'string' &&
			parseReleaseVersion(parsed.release) !== null
		)
			return parsed.release;
	} catch {
		// fall through: not JSON
	}
	return 'unreadable';
}

/**
 * Refuse a stage of `staged` over a bin dir that recorded a LATER release (or an
 * unreadable record), unless `allowDowngrade`. Before any write.
 */
export function assertNotDowngrade(
	fs: HostFs,
	binDir: string,
	staged: string,
	allowDowngrade: boolean,
): void {
	if (allowDowngrade) return;
	const recorded = readProvenance(fs, binDir);
	if (recorded === null) return;
	const path = provenancePath(binDir);
	if (recorded === 'unreadable') {
		hostRefuse(
			'install.state_conflict',
			`${path} is not a release record root wrote — nothing was written; if you know which release this instance's root-run scripts must be, run again with ${ALLOW_DOWNGRADE_FLAG} to stage this one (${staged}) over it`,
		);
	}
	if (compareReleaseIdentities(staged, recorded) < 0) {
		hostRefuse(
			'install.state_conflict',
			`the staged release ${staged} is OLDER than the one root last staged into this instance (${recorded}, ${path}) — nothing was written: its root-run scripts and units would undo later fixes. Stage the release the instance runs (or a newer one); only if you mean to go back, run again with ${ALLOW_DOWNGRADE_FLAG}`,
		);
	}
}
