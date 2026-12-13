/**
 * THE DATABASE ENCODING POLICY — ONE rule for every door (RCY-122, the RCX-068
 * class): a Dédalo database is UTF8, or it is refused.
 *
 * WHY. A cluster initialised under `LANG=C` defaults to SQL_ASCII, a Latin
 * locale to LATIN1, and a plain `CREATE DATABASE <name>` inherits that from
 * template1. SQL_ASCII installs and serves SILENTLY: lower(), ILIKE and unaccent
 * work byte by byte on accented or non-Latin text (case- and accent-insensitive
 * search quietly misses records) and the server stops validating the encoding
 * of every later write. LATIN1 fails at the first non-Latin character. Nothing
 * downstream reports either, so the refusal is at the door.
 *
 * The doors that apply it:
 *  - the terminal installer's target preflight (fresh_target.ts
 *    freshTargetProblems — the run's refusal and the Database screen's probe,
 *    one function) over db_restore.ts inspectTargetDatabase's measured encoding;
 *  - the server's boot (database_encoding_boot.ts) over current_database();
 *  - the restore sidecar pins it (area_maintenance/restore_sidecar_identity.ts).
 * The words an operator is told to type (screen_text.ts databasePrerequisite,
 * the refusals below) carry CREATE_DATABASE_ENCODING_CLAUSE, so a database made
 * exactly as the screen says is one the doors accept.
 *
 * Pure (no I/O): imported by the installer's pure modules and by the boot check.
 * Gate: test/unit/database_encoding_native.test.ts.
 */

/** The one encoding a Dédalo database may have (pg_encoding_to_char spelling). */
export const REQUIRED_DATABASE_ENCODING = 'UTF8';

/**
 * The clause every CREATE DATABASE the operator is told to run carries.
 * `TEMPLATE template0` is required: template1 carries the cluster's default
 * encoding, and PostgreSQL refuses a different ENCODING copied from it.
 */
export const CREATE_DATABASE_ENCODING_CLAUSE = "ENCODING 'UTF8' TEMPLATE template0";

/**
 * Why `database` (whose encoding was measured as `encoding`; null = could not
 * be read) cannot hold a Dédalo install, or null when it can. The diagnosis
 * only: each door adds its own remedy (an empty target is re-created, a served
 * database has data to move).
 */
export function databaseEncodingProblem(database: string, encoding: string | null): string | null {
	if (encoding === REQUIRED_DATABASE_ENCODING) return null;
	const measured =
		encoding === null ? 'its encoding could not be read' : `its encoding is ${encoding}`;
	return `database '${database}' is not UTF8 (${measured}) — Dédalo needs UTF8: accent- and case-insensitive search and the server's own encoding validation depend on it`;
}

/** The CREATE DATABASE an operator types for `database` (the owner left to them). */
export function createDatabaseStatement(database: string): string {
	return `CREATE DATABASE ${database} OWNER <db user> ${CREATE_DATABASE_ENCODING_CLAUSE}`;
}
