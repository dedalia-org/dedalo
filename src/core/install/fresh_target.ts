/**
 * THE TARGET DATABASE MUST BE FRESH — the run's database refusals as sentences
 * (T1-P08, TODO-050): exists, no seed restore on it, EMPTY, and stampable by
 * the install role. ONE function, two callers: the run (executor.ts
 * assertFreshTarget — under the install lock, the authority) and the Database
 * screen (probes.ts databaseProbe — read-only, before the Review), so a
 * non-empty or foreign database is said where its name is typed, in the run's
 * own words. Pure (the measure is db_restore.ts inspectTargetDatabase's).
 * A target that is not UTF8 is refused here too — the ONE encoding policy
 * (database_encoding.ts) every door applies, the boot included (RCY-122) — and so is
 * one that does not fold accented capitals (RDA-187, this door only).
 * Gates: test/unit/install_existing_install_native.test.ts,
 * test/unit/database_encoding_native.test.ts (a real SQL_ASCII database).
 */

import {
	createDatabaseStatement,
	databaseCaseFoldingProblem,
	databaseEncodingProblem,
} from './database_encoding.ts';
import type { TargetDatabaseState } from './db_restore.ts';

/**
 * The encoding refusal with the remedy that fits THIS target, or null. Drop-and-create
 * only for an EMPTY target whose encoding was MEASURED: a populated one holds data (the
 * run shows only its first sentence — the not-empty one comes first, and its encoding
 * remedy moves the data, never drops it — existing_target.ts asks it of a project's own
 * database too), and an unread encoding is no reason to drop
 * anything (RCY-122 review).
 */
export function encodingRefusal(db: string, target: TargetDatabaseState): string | null {
	const encoding = databaseEncodingProblem(db, target.encoding);
	// the same CREATE DATABASE remedies both: one sentence, the encoding's first
	const problem = encoding ?? databaseCaseFoldingProblem(db, target.foldsAccentedCase);
	if (problem === null) return null;
	if ((encoding === null ? target.foldsAccentedCase : target.encoding) === null) {
		return `${problem} — check that the install role can connect to '${db}', then run again`;
	}
	if (!target.emptyForInstall) {
		return `${problem} — its data must move: dump it, create a new database (${createDatabaseStatement(`${db}_utf8`)}) and restore into that`;
	}
	return `${problem} — drop it and create it again: ${createDatabaseStatement(db)}`;
}

/** Every reason `target` cannot take a fresh install, in the run's order (none: it can). */
export function freshTargetProblems(db: string, target: TargetDatabaseState): string[] {
	if (!target.exists) return [`database '${db}' must exist first`];
	const problems: string[] = [];
	// A populated target is refused FIRST as not empty: the run shows one sentence.
	if (!target.emptyForInstall) problems.push(notEmptySentence(db, target));
	const encoding = encodingRefusal(db, target);
	if (encoding !== null) problems.push(encoding);
	if (target.seedRestoreRunning !== null) {
		problems.push(
			`a seed restore into '${db}' is still running (backend pid ${target.seedRestoreRunning})`,
		);
	}
	// The seed stamps the database (COMMENT ON DATABASE — owner only): what lets a
	// resume and --abort prove the database is this install's. Refused before
	// any write, not by a rolled-back restore later.
	if (!target.canStamp) {
		problems.push(
			`the install role does not own database '${db}' — create it with OWNER set to the install user (${createDatabaseStatement(db)})`,
		);
	}
	return problems;
}

/** Where a database that already holds a project (migrated from v6) is hosted without the installer. */
const EXISTING_PROJECT_DOC = 'docs/install/installer_reference.md#an-existing-project';

function notEmptySentence(db: string, target: TargetDatabaseState): string {
	return `database '${db}' is not empty (${target.userObjectCount} objects, e.g. ${target.userObjects.slice(0, 5).join(', ')}) — the installer only installs into an empty database; if it holds a Dédalo project, keep it and install it with --project existing (${EXISTING_PROJECT_DOC})`;
}
