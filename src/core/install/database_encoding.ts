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
 *  - the restore sidecar pins it (area_maintenance/restore_sidecar_identity.ts);
 *  - the vector database's schema door (src/ai/rag/vector_store.ts
 *    refuseNonUtf8Store), before anything is applied to it.
 * The words an operator is told to type (screen_text.ts databasePrerequisite,
 * the refusals below) carry CREATE_DATABASE_ENCODING_CLAUSE, so a database made
 * exactly as the screen says is one the doors accept. So do the manual's `createdb`
 * lines, the vector database's included (docs/administration/ai/rag_cookbook.md).
 *
 * AND ITS LETTERS FOLD (RDA-187, owner ruling 2026-12-23). UTF8 alone is not enough: a
 * UTF8 database whose character classification is `C` (what a cluster initialised under
 * LANG=C gives `ENCODING 'UTF8' TEMPLATE template0`) lowers ASCII only — `lower('É')` is
 * 'É' — so a search typed in small letters misses Cyrillic, Greek and every unfolded
 * accented value. New databases are therefore created with the locale C.UTF-8, of
 * PostgreSQL's own `builtin` provider (17 and newer; Dédalo installs 18): the same bytes
 * order and fold the same on every host, whatever its system locales, and no system
 * library update can change that order under an index. The installer refuses a target
 * where `lower('É') = 'é'` does not hold, measured, however it was created: a database
 * with another folding locale (`en_US.UTF-8`, ICU) passes. An existing installation is
 * never converted nor refused: the boot asks the encoding only.
 *
 * Pure (no I/O): imported by the installer's pure modules and by the boot check.
 * Gate: test/unit/database_encoding_native.test.ts.
 */

/** The one encoding a Dédalo database may have (pg_encoding_to_char spelling). */
export const REQUIRED_DATABASE_ENCODING = 'UTF8';

/**
 * The clause every CREATE DATABASE the operator is told to run carries.
 * `TEMPLATE template0` is required: template1 carries the cluster's default
 * encoding and locale, and PostgreSQL refuses different ones copied from it. The
 * shipped stacks say the same to initdb (docker-compose*.yml POSTGRES_INITDB_ARGS).
 */
export const CREATE_DATABASE_ENCODING_CLAUSE =
	"ENCODING 'UTF8' LOCALE_PROVIDER builtin LOCALE 'C.UTF-8' TEMPLATE template0";

/**
 * Does the connected database fold accented capitals: `lower('É') = 'é'`? Spelled in code
 * points, so the answer never depends on the client's encoding.
 */
export const ACCENTED_CASE_FOLDS_SQL = 'SELECT lower(chr(201)) = chr(233)';

/**
 * Why `database` (UTF8) cannot hold a Dédalo install when its letters were measured as
 * `folds` (null = could not be asked), or null when it can. The remedy is each door's.
 */
export function databaseCaseFoldingProblem(database: string, folds: boolean | null): string | null {
	if (folds === true) return null;
	const measured =
		folds === null
			? "whether lower('É') is 'é' could not be read"
			: "lower('É') does not give 'é': it was created with the plain C locale";
	return `database '${database}' does not tell capital from small letters beyond A-Z (${measured}) — in Dédalo a search ignores letter case, and here one would miss accented, Greek or Cyrillic values`;
}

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
