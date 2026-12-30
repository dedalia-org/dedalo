/**
 * AN EXISTING PROJECT'S RECORDS (2026-12-29) — the two ways the installer puts
 * them in this engine's hands (existing_project.ts):
 *  - `restoreProjectDatabase`: from a backup file into an EMPTY database;
 *  - `backupProjectDatabase`: already in place — a verified backup of them,
 *    before anything of this install is written to that database.
 *
 * THE LAWS (gate: test/unit/install_project_database_native.test.ts):
 *  - ALL OR NOTHING. The restore is ONE transaction whose COMMIT is the last line
 *    of its script, sent only after pg_restore ended well and the project's own
 *    records were found. A kill, a cut file or a failing statement leaves the
 *    database as empty as it was.
 *  - READ BEFORE WRITTEN. The backup is read in full, and what it holds is judged
 *    from the file itself (a v6 one, a newer one, no project), before any write.
 *  - THE PROOF IS NOT AN AUTHORITY. The restore marks the database
 *    `dedalo_project_restore:<install id>` in that same transaction, so a resume
 *    knows it landed. It is not the seed's stamp (db_restore.ts): nothing that
 *    empties a database accepts it.
 *  - A BACKUP COUNTS ONCE IT WAS READ BACK IN FULL; only then it takes its name.
 *  - THE OPERATOR'S FILE IS ONLY READ: nothing is written beside it.
 *
 * What a backup of another server carries and this one must decide is left out:
 * owners, privileges, tablespaces, security labels, replication, and the comments
 * on extensions and on the schema (only their owner may write those).
 */

import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
	type BackupVerdict,
	backupFileName,
	getBackupDir,
	inFlightName,
	judgeArtifact,
	MAX_VERIFY_BUDGET_MS,
	pgRestoreEnvironment,
	promoteArtifact,
	resolvePgRestore,
	verifyBackupArtifact,
} from '../area_maintenance/backup.ts';

import {
	assertInstallId,
	databaseCommentSql,
	inspectTargetDatabase,
	projectAppName,
	scalar,
} from './db_restore.ts';
import { sanitizeLine } from './display_text.ts';
import {
	classifiedVersion,
	inspectProjectDatabase,
	PROJECT_TABLES,
	projectTargetVerdict,
	sizeText,
	V7_TABLES,
	versionProblem,
} from './existing_target.ts';
import { resolvePgBinary } from './pg_bin.ts';
import {
	connArgs,
	connFromConfig,
	type DbConnDescriptor,
	installSessionEnv,
	osUserArgv,
	runPsql,
	trackInstallChild,
} from './pg_exec.ts';
import { refuseInstall } from './refuse.ts';
import type { VerifyResult } from './step_loop.ts';

/** The database comment a finished restore leaves (see the header). */
const PROJECT_STAMP_PREFIX = 'dedalo_project_restore:';

interface ProjectDatabaseResult {
	ok: true;
	msg: string;
	warnings: string[];
}

// ── the backup file ──────────────────────────────────────────────────────────

/** What a backup's table of contents says. */
interface BackupContents {
	/** The names of the tables of `public`. */
	tables: Set<string>;
	/** The entries to restore, for pg_restore's `--use-list`. */
	useList: string;
}

/** pg_restore over a FILE (never a database): its text output, or the refusal. */
async function readBackup(bin: string, args: string[]): Promise<string> {
	const child = Bun.spawn([bin, ...args], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		env: pgRestoreEnvironment(),
	});
	trackInstallChild(child);
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (exitCode !== 0) {
		refuseInstall('install.step_failed', `the backup could not be read: ${stderr.trim()}`);
	}
	return stdout;
}

/** `<id>; <class> <oid> COMMENT - EXTENSION|SCHEMA|DATABASE …`: only the object's owner may write it. */
const OWNER_COMMENT = /^\d+; \d+ \d+ COMMENT - (?:EXTENSION|SCHEMA|DATABASE) /;
/** `<id>; <class> <oid> TABLE public <name> <owner>` (never `TABLE DATA`). */
const TABLE_ENTRY = /^\d+; \d+ \d+ TABLE public (\S+) /;

/** Exported for its gate. */
function backupContents(toc: string): BackupContents {
	const lines = toc.split('\n').filter((line) => !OWNER_COMMENT.test(line));
	const tables = new Set<string>();
	for (const line of lines) {
		const name = TABLE_ENTRY.exec(line)?.[1];
		if (name !== undefined) tables.add(name);
	}
	return { tables, useList: lines.join('\n') };
}

/** One COPY text field, unescaped (the escapes a jsonb value can carry). */
function copyField(field: string): string {
	const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v' };
	return field.replace(/\\(.)/g, (_all, char: string) => escapes[char] ?? char);
}

/**
 * The data version in a data-only dump of matrix_updates: the highest
 * `dedalo_version` of its `data` (v7) or `datos` (v6) column — db_restore.ts
 * seededVersion's rule, read from the file. Null when it holds none. Exported for its gate.
 */
function dumpedVersion(sql: string): number[] | null {
	const lines = sql.split('\n');
	const start = lines.findIndex((line) => line.startsWith('COPY public.matrix_updates ('));
	const end = lines.indexOf('\\.', start);
	if (start < 0 || end < 0) return null;
	const header = lines[start] as string;
	const columns = header.slice(header.indexOf('(') + 1, header.indexOf(')')).split(', ');
	const column = columns.indexOf(columns.includes('data') ? 'data' : 'datos');
	const versions = lines
		.slice(start + 1, end)
		.map((row) => versionIn(row.split('\t')[column]))
		.filter((version): version is number[] => version !== null);
	return versions.sort(compareVersions).at(-1) ?? null;
}

const VERSION_ROW = z.object({ dedalo_version: z.string().regex(/^\d+(\.\d+)*$/) });

function versionIn(field = ''): number[] | null {
	try {
		// A SQL null (`\\N`) is no JSON either.
		const held: unknown = JSON.parse(copyField(field));
		const read = VERSION_ROW.safeParse(held);
		return read.success ? read.data.dedalo_version.split('.').map(Number) : null;
	} catch {
		// swallow:probe not JSON: the row holds no version
		return null;
	}
}

function compareVersions(a: number[], b: number[]): number {
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const difference = (a[i] ?? 0) - (b[i] ?? 0);
		if (difference !== 0) return difference;
	}
	return 0;
}

const named = (path: string): string => `the backup '${sanitizeLine(path)}'`;

/** The backup read in full, or refused: nothing but a proven one is restored. */
function assertReadable(path: string, verdict: BackupVerdict): void {
	if (verdict.reason === 'verified_deep') return;
	const why: Partial<Record<BackupVerdict['reason'], string>> = {
		missing: 'was not found, or this user cannot open it',
		empty: 'is empty',
		in_progress: 'changed while it was read — is it still being copied?',
		truncated: 'is cut short: part of it is missing',
		not_an_archive: 'is not a PostgreSQL backup in custom format (pg_dump -F c)',
		unverifiable_foreign_format: 'is not a PostgreSQL backup in custom format (pg_dump -F c)',
		unverifiable_no_pg_restore: 'cannot be read: this host has no pg_restore',
	};
	const detail = verdict.detail === undefined ? '' : ` (${sanitizeLine(verdict.detail)})`;
	refuseInstall(
		'install.invalid_input',
		`${named(path)} ${why[verdict.reason] ?? `could not be read in full: ${verdict.reason}`}${detail} — nothing was restored`,
	);
}

/** Is it a project this release can serve? Judged from the file, before any write. */
async function contentsProblem(
	bin: string,
	path: string,
	contents: BackupContents,
): Promise<string | null> {
	const absent = (names: readonly string[]) => names.filter((name) => !contents.tables.has(name));
	const base = absent(PROJECT_TABLES);
	if (base.length > 0) {
		return `${named(path)} holds no Dédalo project (missing: ${base.join(', ')})`;
	}
	const rows = await readBackup(bin, ['--data-only', '--table=matrix_updates', '-f', '-', path]);
	const version = versionProblem(named(path), await classifiedVersion(dumpedVersion(rows)));
	if (version !== null) return version;
	const incomplete = absent(V7_TABLES);
	return incomplete.length === 0
		? null
		: `the project in ${named(path)} is not complete (missing: ${incomplete.join(', ')})`;
}

/** Read the whole backup and judge what it holds. Exported for the host's preflight and its gate. */
async function assertProjectBackup(
	path: string,
): Promise<{ bin: string; contents: BackupContents }> {
	const bin = resolvePgRestore();
	// No sidecar: the file is the operator's, in the operator's folder.
	const verdict = await judgeArtifact(path, {
		pgRestoreBin: bin,
		budgetMs: MAX_VERIFY_BUDGET_MS,
		// A file that is no archive is that, however new it is.
		nowMs: Number.MAX_SAFE_INTEGER,
	});
	assertReadable(path, verdict);
	const contents = backupContents(await readBackup(bin as string, ['--list', path]));
	const problem = await contentsProblem(bin as string, path, contents);
	if (problem !== null) {
		refuseInstall('install.state_conflict', `${problem} — nothing was restored`);
	}
	return { bin: bin as string, contents };
}

// ── the restore ──────────────────────────────────────────────────────────────

/** The records without which it is no project: checked inside the transaction, so a bad one leaves nothing. */
const CONTENT_CHECK_SQL = `DO $check$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM public.dd_ontology) THEN
		RAISE EXCEPTION 'the project has no ontology (dd_ontology is empty)';
	END IF;
	IF NOT EXISTS (SELECT 1 FROM public.matrix_users WHERE section_id = -1 AND section_tipo = 'dd128') THEN
		RAISE EXCEPTION 'the project has no root user';
	END IF;
END $check$;`;

/** How the restored bytes reach psql: pg_restore's script, between BEGIN and COMMIT. */
async function* restoreScript(
	bin: string,
	path: string,
	useList: string,
	installId: string,
): AsyncGenerator<Uint8Array> {
	const encoder = new TextEncoder();
	const scratch = mkdtempSync(join(tmpdir(), 'dedalo_project_'));
	const list = join(scratch, 'toc');
	writeFileSync(list, useList, { mode: 0o600, flag: 'wx' });
	const child = Bun.spawn(
		[
			bin,
			'--no-owner',
			'--no-privileges',
			'--no-tablespaces',
			'--no-security-labels',
			'--no-publications',
			'--no-subscriptions',
			`--use-list=${list}`,
			'-f',
			'-',
			path,
		],
		{ stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: pgRestoreEnvironment() },
	);
	trackInstallChild(child);
	const words = new Response(child.stderr).text();
	try {
		yield encoder.encode('BEGIN;\n');
		yield* chunksOf(child.stdout);
		if ((await child.exited) !== 0) {
			refuseInstall(
				'install.step_failed',
				`pg_restore stopped: ${(await words).trim() || child.signalCode}`,
			);
		}
		yield encoder.encode(
			`\n${CONTENT_CHECK_SQL}\n${databaseCommentSql(`${PROJECT_STAMP_PREFIX}${installId}`)}\nCOMMIT;\n`,
		);
	} finally {
		// psql gone, or the stream cancelled: never leave the reader behind.
		child.kill('SIGKILL');
		rmSync(scratch, { recursive: true, force: true });
	}
}

/**
 * `chunks` as psql's stdin, pulled as psql reads. A failing chunk kills psql FIRST:
 * a session that saw the end of its input before the COMMIT ends without one anyway.
 */
function asStdin(
	chunks: AsyncGenerator<Uint8Array>,
	onFailure: (error: unknown) => void,
): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					const next = await chunks.next();
					if (next.done === true) controller.close();
					else controller.enqueue(next.value);
				} catch (error) {
					onFailure(error);
					controller.error(error);
				}
			},
			async cancel() {
				await chunks.return(undefined);
			},
		},
		{ highWaterMark: 1 },
	);
}

/** The install id of the restore that landed here, or null. */
async function projectStampOf(conn: DbConnDescriptor): Promise<string | null> {
	const comment = await scalar(
		conn,
		"SELECT coalesce(shobj_description(d.oid, 'pg_database'), '') FROM pg_database d WHERE d.datname = current_database()",
	);
	return comment?.startsWith(PROJECT_STAMP_PREFIX)
		? comment.slice(PROJECT_STAMP_PREFIX.length)
		: null;
}

/** Restore the project in `path` into the EMPTY database, in one transaction. `conn` defaults to config.db. */
export async function restoreProjectDatabase(
	path: string,
	installId: string,
	conn: DbConnDescriptor = connFromConfig(),
): Promise<ProjectDatabaseResult> {
	assertInstallId(installId);
	if ((await projectStampOf(conn)) !== installId) await restoreInto(conn, path, installId);
	const verdict = await restoredVerdict(conn);
	if (verdict.problems.length > 0) {
		refuseInstall(
			'install.state_conflict',
			`the project was restored, but this release cannot use it: ${verdict.problems.join('; ')}`,
		);
	}
	const [what = '', ...warnings] = verdict.notes;
	return { ok: true, msg: `restored into '${conn.database}': ${what}`, warnings };
}

/** Refuse a target that is not there or not empty. */
async function assertEmptyTarget(conn: DbConnDescriptor): Promise<void> {
	const target = await inspectTargetDatabase(conn);
	if (!target.reachable || !target.exists) {
		refuseInstall('install.step_failed', `database '${conn.database}' could not be reached`);
	}
	if (!target.emptyForInstall) {
		refuseInstall(
			'install.state_conflict',
			`database '${conn.database}' is not empty (${target.userObjectCount} objects) — a project is only restored into an empty one`,
		);
	}
}

async function restoreInto(conn: DbConnDescriptor, path: string, installId: string): Promise<void> {
	await assertEmptyTarget(conn);
	const { bin, contents } = await assertProjectBackup(path);
	let failure: unknown = null;
	const producerFailed = new AbortController();
	const run = await runPsql(
		conn,
		['-X', '-v', 'ON_ERROR_STOP=1', '--quiet', '-o', '/dev/null', '-f', '-'],
		{
			stdin: asStdin(restoreScript(bin, path, contents.useList, installId), (error) => {
				failure = error;
				producerFailed.abort();
			}),
			signal: producerFailed.signal,
			appName: projectAppName(installId),
		},
	);
	// A lost connection can hide a COMMIT that landed: the database says so, never the exit code.
	if ((await projectStampOf(conn)) === installId) return;
	const why =
		failure instanceof Error ? failure.message : run.stderr || `psql exit ${run.exitCode}`;
	refuseInstall('install.step_failed', `the restore failed (${await leftBehind(conn)}): ${why}`);
}

/** What a failed restore left, as the database itself says it. */
async function leftBehind(conn: DbConnDescriptor): Promise<string> {
	const { reachable, exists, emptyForInstall } = await inspectTargetDatabase(conn);
	return reachable && exists && emptyForInstall
		? `undone — database '${conn.database}' is still empty`
		: `database '${conn.database}' could not be seen empty: --resume looks at it again first`;
}

/** What an --abort leaves in the database, in words. */
export async function restoreLeft(
	installId: string,
	conn: DbConnDescriptor = connFromConfig(),
): Promise<string> {
	const db = conn.database;
	if (!(await inspectTargetDatabase(conn)).reachable) {
		return `database '${db}' could not be reached: if the project was restored into it, it stays there`;
	}
	return (await projectStampOf(conn)) === installId
		? `the restored project stays in the database '${db}': a new install takes it with --project-source database --db-name ${db}, or restore it again into an empty one`
		: `nothing was restored into '${db}'`;
}

/** A stream's chunks, as it gives them. */
async function* chunksOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
	const reader = stream.getReader();
	for (let next = await reader.read(); !next.done; next = await reader.read()) yield next.value;
}

/** The project check over a restored database: nobody else can be using it yet, so sessions do not count. */
async function restoredVerdict(conn: DbConnDescriptor) {
	const state = await inspectProjectDatabase(conn);
	return projectTargetVerdict(conn.database, { ...state, sessions: [] });
}

/** Did THIS install's restore land, and is the project usable? */
export async function projectRestored(
	installId: string,
	conn: DbConnDescriptor = connFromConfig(),
): Promise<VerifyResult> {
	const stamp = await projectStampOf(conn);
	if (stamp !== installId) {
		return {
			ok: false,
			detail: `database '${conn.database}' does not hold the project this install restored`,
			// Another install's mark on a database emptied since says nothing about this one.
			...(stamp === null || (await inspectTargetDatabase(conn)).emptyForInstall
				? {}
				: { conflict: true }),
		};
	}
	const { problems } = await restoredVerdict(conn);
	return problems.length === 0
		? { ok: true, detail: `the project is in database '${conn.database}'` }
		: { ok: false, detail: problems.join('; ') };
}

// ── the backup of a database in place ────────────────────────────────────────

/** The file name of an install's own backup: a hand-made one's, which no scheduled clean-up removes. */
export function projectBackupName(database: string, now: Date = new Date()): string {
	return backupFileName({ now, database, userId: -1, forced: true, version: [] });
}

/** Its full path, in the installation's backup folder. */
export function projectBackupPath(name: string): string {
	return join(getBackupDir(), name);
}

/**
 * Back the project up as `name`, read the file back in full, then give it its
 * name. `conn` defaults to config.db.
 */
export async function backupProjectDatabase(
	name: string,
	installId: string,
	conn: DbConnDescriptor = connFromConfig(),
): Promise<ProjectDatabaseResult> {
	assertInstallId(installId);
	const path = projectBackupPath(name);
	const part = inFlightName(path);
	// Its own earlier attempt, cut short: this name belongs to this install.
	rmSync(part, { force: true });
	// The whole project, its password hashes too: only this account's, whatever the umask.
	closeSync(openSync(part, 'wx', 0o600));
	const child = Bun.spawn(
		[
			...osUserArgv(conn),
			resolvePgBinary('pg_dump'),
			'-F',
			'c',
			'-b',
			'-f',
			part,
			...connArgs(conn),
			`--dbname=${conn.database}`,
		],
		{
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'pipe',
			env: installSessionEnv(conn, projectAppName(installId)),
		},
	);
	trackInstallChild(child);
	const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
	if (exitCode !== 0) {
		rmSync(part, { force: true });
		refuseInstall(
			'install.step_failed',
			`the backup of '${conn.database}' failed, so nothing was changed in it: ${stderr.trim()}`,
		);
	}
	const verdict = await judgeArtifact(part, { budgetMs: MAX_VERIFY_BUDGET_MS });
	if (verdict.reason !== 'verified_deep' || !promoteArtifact(part, path, verdict)) {
		refuseInstall(
			'install.step_failed',
			`the backup of '${conn.database}' could not be confirmed (${verdict.reason}${verdict.detail ? `: ${verdict.detail}` : ''}), so nothing was changed in it — see ${part}`,
		);
	}
	return {
		ok: true,
		msg: `project backed up and read back: ${path} (${sizeText(statSync(path).size)})`,
		warnings: [],
	};
}

/** Is this install's backup still there, and proven? */
export async function projectBackedUp(name: string | undefined): Promise<VerifyResult> {
	if (name === undefined) return { ok: false, detail: 'no backup was made' };
	const path = projectBackupPath(name);
	const verdict = await verifyBackupArtifact(path, { budgetMs: MAX_VERIFY_BUDGET_MS });
	return verdict.reason === 'verified_deep'
		? { ok: true, detail: `backup ${path}` }
		: { ok: false, detail: `the backup ${path} is not usable (${verdict.reason})` };
}

export const __test = { backupContents, dumpedVersion };
