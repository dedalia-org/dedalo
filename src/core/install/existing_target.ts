/**
 * AN EXISTING PROJECT'S DATABASE (2026-12-29) — can this engine take over the
 * database that already holds the project? The sibling of fresh_target.ts: that
 * one demands an EMPTY database, this one a COMPLETE Dédalo v7 project.
 *
 * TWO HALVES: `inspectProjectDatabase` MEASURES (catalog reads and three one-row
 * reads, never a write), `projectTargetVerdict` JUDGES (pure) — every refusal as
 * a sentence with its remedy, every fact the operator should know as a note.
 *
 * THE LAWS (gate: test/unit/install_existing_target_native.test.ts):
 *  - NOT READ IS NOT OK. A fact that could not be measured refuses; it is never
 *    taken as "nothing wrong".
 *  - A v6 DATABASE IS REFUSED with the engine's own advice (boot_state.ts), before
 *    any v7-shaped question is asked of it.
 *  - NOBODY ELSE IS ON IT: an engine still writing to it would write into a
 *    project this one is taking over.
 *  - A STAMP LEFT BY AN EARLIER INSTALLATION IS REPORTED, NEVER USED.
 *
 * Asked by the Database screen (probes.ts), again by the run under the install
 * lock (executor.ts), and over a restored backup (project_database.ts).
 */

import { z } from 'zod';
import { pgIdent, pgLiteral } from '../db/pg_quote.ts';
import type { DataVersionState } from '../update/boot_state.ts';
import { inspectTargetDatabase, seededVersion, type TargetDatabaseState } from './db_restore.ts';
import { sanitizeLine } from './display_text.ts';
import { encodingRefusal } from './fresh_target.ts';
import { PROJECT_OWNERSHIP_SQL_PATH } from './paths.ts';
import { type DbConnDescriptor, runPsqlScript } from './pg_exec.ts';
import { type RootPasswordState, rootPasswordState } from './root_pw.ts';
import { shellQuote } from './screen_model.ts';

/** The tables without which a database is no Dédalo project, v6 or v7. */
export const PROJECT_TABLES = ['matrix_users', 'matrix_updates'] as const;
/**
 * The tables a v7 project always has. Judged only after the version: v6 keeps its
 * ontology in `jer_dd`. The ones the engine's boot creates are not listed.
 */
export const V7_TABLES = [
	'dd_ontology',
	'matrix',
	'matrix_activity',
	'matrix_counter',
	'matrix_dataframe',
	'matrix_dd',
	'matrix_hierarchy',
	'matrix_langs',
	'matrix_list',
	'matrix_ontology',
	'matrix_ontology_main',
	'matrix_profiles',
	'matrix_projects',
	'matrix_time_machine',
	'matrix_tools',
] as const;
const TABLES = [...PROJECT_TABLES, ...V7_TABLES];
/** What the engine's search stores need (db_pg_definitions.json; its first boot creates them). */
const EXTENSIONS = ['btree_gin', 'pg_trgm', 'unaccent'] as const;

/** Another session on the database. */
const DATABASE_SESSIONS = z.array(
	z.object({ pid: z.number(), user: z.string().nullable(), app: z.string().nullable() }),
);
type DatabaseSession = z.infer<typeof DATABASE_SESSIONS>[number];

/** The catalog's half of the measure (one query, one moment). */
const CATALOG_FACTS = z.object({
	role: z.string(),
	/** Every write is refused: a standby server, or default_transaction_read_only. */
	readOnly: z.boolean(),
	/** TABLES that are absent from `public`. */
	missingTables: z.array(z.string()),
	/** Relations and routines of `public` the role neither owns nor inherits. */
	foreignCount: z.number(),
	/** Up to 5 of their names. */
	foreignNames: z.array(z.string()),
	/** The role may use `public` and create in it (index builds, search stores). */
	opensPublic: z.boolean(),
	/** Relations of OTHER schemas the role cannot read: its backup would fail on them. */
	unreadableCount: z.number(),
	/** The schemas they are in, up to 5. */
	unreadableSchemas: z.array(z.string()),
	/** EXTENSIONS installed in a schema other than `public`, where the engine's functions look. */
	misplacedExtensions: z.array(z.string()),
	/** EXTENSIONS not installed, each with whether this role can create it. */
	missingExtensions: z.array(
		z.object({ name: z.string(), available: z.boolean(), creatable: z.boolean() }),
	),
	sizeBytes: z.number(),
});
type CatalogFacts = z.infer<typeof CATALOG_FACTS>;

export interface ProjectDatabaseState {
	target: TargetDatabaseState;
	/** null = the catalog could not be read. */
	catalog: CatalogFacts | null;
	/** Other client sessions; null = could not be read. */
	sessions: DatabaseSession[] | null;
	version: DataVersionState | null;
	/** The engine's own sentence about a version it cannot update (boot_state.ts), or null. */
	versionAdvice: string | null;
	/** Does dd_ontology hold a row? null = not read. */
	hasOntology: boolean | null;
	/** Root's stored credential; `missing` also when it could not be read. */
	root: RootPasswordState | null;
}

export interface ProjectTargetVerdict {
	/** Why it cannot be taken over, the most basic reason first (none: it can). */
	problems: string[];
	/** What the operator should know about one that can. */
	notes: string[];
}

/** One JSON value from `conn`, or null when psql failed or answered nothing. */
async function json<T>(
	conn: DbConnDescriptor,
	query: string,
	schema: z.ZodType<T>,
	appName?: string,
): Promise<T | null> {
	const run = await runPsqlScript(conn, query, { flags: ['-tA'], appName });
	const text = run.stdout.trim();
	if (run.exitCode !== 0 || text === '') return null;
	const answered: unknown = JSON.parse(text);
	return schema.parse(answered);
}

/** Not a member of an extension, nor (a sequence) a column's own: those follow their table. */
const relationCounts = `c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND (d.deptype = 'e' OR (c.relkind = 'S' AND d.deptype IN ('a', 'i'))))`;
const routineCounts = `p.pronamespace = 'public'::regnamespace AND p.prokind <> 'a' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`;

const CATALOG_SQL = `
WITH foreign_objects AS (
	SELECT c.oid::regclass::text AS name FROM pg_class c
	 WHERE ${relationCounts} AND NOT pg_has_role(current_user, c.relowner, 'USAGE')
	UNION ALL
	SELECT p.oid::regprocedure::text FROM pg_proc p
	 WHERE ${routineCounts} AND NOT pg_has_role(current_user, p.proowner, 'USAGE')
), unreadable AS (
	SELECT n.nspname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
	 WHERE n.nspname NOT IN ('public', 'pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
	   AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
	   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
	   AND NOT (has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT'))
)
SELECT json_build_object(
	'role', current_user,
	'readOnly', pg_is_in_recovery() OR current_setting('transaction_read_only') = 'on',
	'missingTables', (SELECT coalesce(json_agg(t), '[]') FROM unnest(ARRAY[${TABLES.map(pgLiteral).join(', ')}]) AS t
		WHERE NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
			AND c.relname = t AND c.relkind IN ('r', 'p'))),
	'foreignCount', (SELECT count(*) FROM foreign_objects),
	'foreignNames', (SELECT coalesce(json_agg(name), '[]') FROM (SELECT name FROM foreign_objects ORDER BY name LIMIT 5) AS few),
	'opensPublic', has_schema_privilege('public', 'USAGE') AND has_schema_privilege('public', 'CREATE'),
	'unreadableCount', (SELECT count(*) FROM unreadable),
	'unreadableSchemas', (SELECT coalesce(json_agg(name), '[]') FROM (SELECT DISTINCT name FROM unreadable ORDER BY name LIMIT 5) AS few),
	'misplacedExtensions', (SELECT coalesce(json_agg(extname ORDER BY extname), '[]') FROM pg_extension
		WHERE extname IN (${EXTENSIONS.map(pgLiteral).join(', ')}) AND extnamespace <> 'public'::regnamespace),
	'missingExtensions', (SELECT coalesce(json_agg(json_build_object(
			'name', e,
			'available', EXISTS (SELECT 1 FROM pg_available_extensions a WHERE a.name = e),
			'creatable', (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
				OR (has_database_privilege(current_database(), 'CREATE') AND EXISTS (
					SELECT 1 FROM pg_available_extension_versions v JOIN pg_available_extensions a
					    ON a.name = v.name AND a.default_version = v.version
					 WHERE v.name = e AND v.trusted))) ORDER BY e), '[]')
		FROM unnest(ARRAY[${EXTENSIONS.map(pgLiteral).join(', ')}]) AS e
		WHERE NOT EXISTS (SELECT 1 FROM pg_extension x WHERE x.extname = e)),
	'sizeBytes', pg_database_size(current_database()))`;

/** How often and how long a session that is just closing (our own last psql) is waited for. */
const SESSION_READS = 5;
const SESSION_WAIT_MS = 200;

/**
 * The other client sessions on the database. `backend_type` is hidden from a role
 * without pg_read_all_stats for ANOTHER role's session, so an unknown one counts;
 * `usesysid` is null on the server's own workers.
 */
async function otherSessions(
	conn: DbConnDescriptor,
	ownAppName: string | undefined,
): Promise<DatabaseSession[] | null> {
	const own = ownAppName === undefined ? '' : ` AND application_name <> ${pgLiteral(ownAppName)}`;
	const query = `SELECT coalesce(json_agg(json_build_object('pid', pid, 'user', usename, 'app', application_name) ORDER BY pid), '[]')
		FROM pg_stat_activity
		WHERE datname = current_database() AND pid <> pg_backend_pid() AND usesysid IS NOT NULL
		  AND coalesce(backend_type, 'client backend') = 'client backend'${own}`;
	let sessions = await json(conn, query, DATABASE_SESSIONS, ownAppName);
	for (let read = 1; read < SESSION_READS && (sessions?.length ?? 0) > 0; read++) {
		await Bun.sleep(SESSION_WAIT_MS);
		sessions = await json(conn, query, DATABASE_SESSIONS, ownAppName);
	}
	return sessions;
}

type VersionFacts = Pick<ProjectDatabaseState, 'version' | 'versionAdvice'>;

/** The installed data version, classified by the engine's own rule. */
async function dataVersionOf(conn: DbConnDescriptor): Promise<VersionFacts> {
	const installed = await seededVersion(conn);
	return classifiedVersion(installed?.split('.').map(Number) ?? null);
}

/** `installed` against this release, with the engine's own advice about one it cannot update. */
export async function classifiedVersion(installed: number[] | null): Promise<VersionFacts> {
	// Imported here: the update catalog is no part of a new project's preflight.
	// lazy:cold only an existing project's check reads the update catalog
	const { classifyDataVersion, dataVersionAdvice } = await import('../update/boot_state.ts');
	// lazy:cold only an existing project's check reads the update catalog
	const { DEDALO_DATA_VERSION } = await import('../update/version.ts');
	const version = classifyDataVersion(installed, DEDALO_DATA_VERSION);
	return { version, versionAdvice: dataVersionAdvice(version) };
}

const holdsSomething = (target: ProjectDatabaseState['target']): boolean =>
	target.reachable && target.exists && !target.emptyForInstall;

/** Measure the database a project is already in. Never writes. */
export async function inspectProjectDatabase(
	conn: DbConnDescriptor,
	ownAppName?: string,
): Promise<ProjectDatabaseState> {
	const target = await inspectTargetDatabase(conn, ownAppName);
	const state: ProjectDatabaseState = {
		target,
		catalog: null,
		sessions: null,
		version: null,
		versionAdvice: null,
		hasOntology: null,
		root: null,
	};
	if (!holdsSomething(target)) return state;
	state.catalog = await json(conn, CATALOG_SQL, CATALOG_FACTS, ownAppName);
	state.sessions = await otherSessions(conn, ownAppName);
	if (state.catalog === null || !isProject(state.catalog)) return state;
	Object.assign(state, await dataVersionOf(conn));
	if (hasContent(state, state.catalog)) await readContent(state, conn, ownAppName);
	return state;
}

/** A v6 table has no `string` column: root is only read from a v7 one. */
const hasContent = (state: ProjectDatabaseState, catalog: CatalogFacts): boolean =>
	state.version?.state !== 'unreachable' && !catalog.missingTables.includes('dd_ontology');

/** The ontology and root, of a database whose version this engine understands. */
async function readContent(
	state: ProjectDatabaseState,
	conn: DbConnDescriptor,
	ownAppName?: string,
): Promise<void> {
	state.hasOntology = await json(
		conn,
		'SELECT to_json(EXISTS (SELECT 1 FROM public.dd_ontology))',
		z.boolean(),
		ownAppName,
	);
	state.root = await rootPasswordState(conn);
}

// ── the verdict ──────────────────────────────────────────────────────────────

/** The command that hands the project to `role` (install/db/project_ownership.sql), run by a superuser. */
function ownershipCommand(db: string, role: string): string {
	return `psql -X -v ON_ERROR_STOP=1 -1 -d ${shellQuote(db)} -v role=${shellQuote(role)} -f - < ${shellQuote(PROJECT_OWNERSHIP_SQL_PATH)}`;
}

const few = (names: readonly string[]): string => names.map(sanitizeLine).join(', ');

/** Does it hold the tables every Dédalo has? */
function isProject(catalog: CatalogFacts): boolean {
	return !PROJECT_TABLES.some((table) => catalog.missingTables.includes(table));
}

/** Is it a project at all? Null = yes. */
function identityProblem(db: string, state: ProjectDatabaseState): string | null {
	const { target, catalog } = state;
	if (!target.reachable) return `the database server of '${db}' could not be reached`;
	if (!target.exists) return `database '${db}' does not exist — check the name`;
	if (target.emptyForInstall) {
		return `database '${db}' is empty: it holds no project — to restore one into it, choose the backup file as the source`;
	}
	if (catalog === null) return `database '${db}' exists, but this role could not read it`;
	return isProject(catalog)
		? null
		: `database '${db}' is not a Dédalo project (missing: ${PROJECT_TABLES.filter((t) => catalog.missingTables.includes(t)).join(', ')})`;
}

/** Can this engine serve the data version of `what` (`database 'x'`, `the backup 'x'`)? Null = yes. */
export function versionProblem(
	what: string,
	{ version, versionAdvice }: VersionFacts,
): string | null {
	switch (version?.state) {
		case 'ok':
		case 'pending':
			return null;
		case 'ahead':
			return `${what} is on data version ${version.installed}, newer than this release (${version.code}) — install the release that updated it, or a later one`;
		case 'unreachable':
			return `${what}: ${versionAdvice}`;
		default:
			return `the data version of ${what} could not be read (matrix_updates) — it cannot be told whether this release can serve it`;
	}
}

/** The records without which nobody can use it. */
function contentProblems(db: string, state: ProjectDatabaseState): string[] {
	const absent = state.catalog?.missingTables ?? [];
	if (absent.length > 0) {
		return [
			`the project in '${db}' is not complete (missing: ${absent.join(', ')}) — a restore that failed part-way looks like this: go back to a good backup`,
		];
	}
	return [
		...ontologyProblem(db, state.hasOntology),
		...((state.root ?? 'missing') === 'missing'
			? [`the root user of '${db}' was not found, or could not be read`]
			: []),
	];
}

function ontologyProblem(db: string, has: boolean | null): string[] {
	if (has === true) return [];
	return [
		has === null
			? `the ontology of '${db}' (dd_ontology) could not be read`
			: `database '${db}' has no ontology (dd_ontology is empty): the project is not complete`,
	];
}

/** The role must own what the engine alters: tables, routines, and `public` itself. */
function ownershipProblem(
	db: string,
	target: TargetDatabaseState,
	catalog: CatalogFacts,
): string | null {
	const role = sanitizeLine(catalog.role);
	const why: string[] = [];
	if (!target.canStamp) why.push('the database');
	if (catalog.foreignCount > 0) {
		why.push(`${catalog.foreignCount} of its objects (e.g. ${few(catalog.foreignNames)})`);
	}
	if (why.length > 0) {
		return `the role '${role}' does not own ${why.join(' and ')} — as a PostgreSQL superuser: ${ownershipCommand(db, catalog.role)}`;
	}
	if (catalog.opensPublic) return null;
	const grant = `GRANT USAGE, CREATE ON SCHEMA public TO ${pgIdent(catalog.role)};`;
	return `the role '${role}' cannot use the schema public and create in it — as a superuser, connected to '${db}': ${grant}`;
}

function extensionProblems(catalog: CatalogFacts): string[] {
	const misplaced = catalog.misplacedExtensions;
	const absent = catalog.missingExtensions.filter((e) => !e.available).map((e) => e.name);
	const denied = catalog.missingExtensions
		.filter((e) => e.available && !e.creatable)
		.map((e) => e.name);
	const problems: string[] = [];
	if (misplaced.length > 0) {
		const move = misplaced
			.map((name) => `ALTER EXTENSION ${pgIdent(name)} SET SCHEMA public;`)
			.join(' ');
		problems.push(
			`the extensions ${misplaced.join(', ')} are not in the schema public, where the engine looks for them — as a superuser, connected to the database: ${move}`,
		);
	}
	if (absent.length > 0) {
		problems.push(
			`the PostgreSQL server does not have the extensions ${absent.join(', ')} — install its contrib package`,
		);
	}
	if (denied.length > 0) {
		const create = denied.map((name) => `CREATE EXTENSION ${pgIdent(name)};`).join(' ');
		problems.push(
			`the role cannot create the extensions ${denied.join(', ')} — as a superuser, connected to the database: ${create}`,
		);
	}
	return problems;
}

/** Things that would stop every write, or every backup. */
function serviceProblems(db: string, catalog: CatalogFacts): string[] {
	const problems: string[] = [];
	if (catalog.readOnly) {
		problems.push(
			`database '${db}' is read-only (a standby server, or default_transaction_read_only is on) — use the primary server, or turn that setting off`,
		);
	}
	if (catalog.unreadableCount > 0) {
		problems.push(
			`the role '${sanitizeLine(catalog.role)}' cannot read ${catalog.unreadableCount} object(s) in the schema(s) ${few(catalog.unreadableSchemas)}: its backups would fail — as a superuser, let it use each schema and read its tables and sequences`,
		);
	}
	return problems;
}

function sessionProblem(db: string, sessions: DatabaseSession[] | null): string | null {
	if (sessions === null) return `the sessions on '${db}' could not be read`;
	if (sessions.length === 0) return null;
	const named = sessions
		.slice(0, 5)
		.map(
			(s) =>
				`pid ${s.pid} ${sanitizeLine(s.user ?? '?')}${s.app ? ` "${sanitizeLine(s.app)}"` : ''}`,
		);
	return `${sessions.length} other session(s) on '${db}' (${named.join(', ')}) — stop the Dédalo server that uses it, and close any other client`;
}

/** `12.3 GB`, `640 MB`. */
export function sizeText(bytes: number): string {
	return bytes >= 1024 ** 3
		? `${(bytes / 1024 ** 3).toFixed(1)} GB`
		: `${Math.ceil(bytes / 1024 ** 2)} MB`;
}

/** The free space of the disk `dir` is on (its backup's directory). */
export interface BackupSpace {
	dir: string;
	bytes: number;
}

/** What a usable database still needs said. */
function notesOf(state: ProjectDatabaseState, space: BackupSpace | null): string[] {
	const { target, version } = state;
	const size = state.catalog?.sizeBytes ?? 0;
	const notes = [`a Dédalo project on data version ${version?.installed} (${sizeText(size)})`];
	if (version?.state === 'pending') {
		notes.push(
			`this release is on ${version.code}: run "Update data" in Maintenance after the install`,
		);
	}
	const root = ROOT_NOTES[state.root ?? ''];
	if (root !== undefined) notes.push(root);
	if (target.installStamp !== null) {
		notes.push(
			`it carries the mark of an earlier installation (${sanitizeLine(target.installStamp)}), which is not used`,
		);
	}
	return [...notes, ...spaceNote(space, size)];
}

const ROOT_NOTES: Readonly<Record<string, string>> = {
	legacy: 'root still has a v6 password: it must be converted before root can log in',
	empty: 'root has no password: a new one must be set (reset the root password)',
};

function spaceNote(space: BackupSpace | null, size: number): string[] {
	if (space === null || space.bytes >= size) return [];
	return [
		`WARNING, low disk space: ${sizeText(space.bytes)} free at ${sanitizeLine(space.dir)}, for the backup of a database of ${sizeText(size)}`,
	];
}

const versionRead = (state: ProjectDatabaseState): boolean =>
	(state.version?.state ?? 'unknown') !== 'unknown';

/** Was a content fact unread? Then a role without its rights is the cause, not the content. */
function contentUnread(state: ProjectDatabaseState): boolean {
	return (
		!versionRead(state) ||
		(state.version?.state !== 'unreachable' &&
			state.catalog?.missingTables.length === 0 &&
			(state.hasOntology === null || state.root === null || state.root === 'missing'))
	);
}

/** Every reason the project's database cannot be taken over, or what to know about it. Pure. */
export function projectTargetVerdict(
	db: string,
	state: ProjectDatabaseState,
	space: BackupSpace | null = null,
): ProjectTargetVerdict {
	const none = identityProblem(db, state);
	// Nothing else is worth saying of a database that is no v7 project.
	if (none !== null) return { problems: [none], notes: [] };
	const problems = state.catalog === null ? [] : projectProblems(db, state, state.catalog);
	const noted = state.catalog !== null && problems.length === 0;
	return { problems, notes: noted ? notesOf(state, space) : [] };
}

/** What is wrong with a database that does hold a project: rights, release, content, service. */
function projectProblems(db: string, state: ProjectDatabaseState, catalog: CatalogFacts): string[] {
	const { target } = state;
	const ownership = ownershipProblem(db, target, catalog);
	const rightsFirst = ownership !== null && contentUnread(state);
	const version =
		rightsFirst && !versionRead(state) ? null : versionProblem(`database '${db}'`, state);
	if (version !== null) return [version];
	return [
		...(rightsFirst ? [] : contentProblems(db, state)),
		encodingRefusal(db, target),
		ownership,
		...extensionProblems(catalog),
		...serviceProblems(db, catalog),
		sessionProblem(db, state.sessions),
	].filter((problem): problem is string => problem !== null);
}

export const __test = { ownershipCommand };
