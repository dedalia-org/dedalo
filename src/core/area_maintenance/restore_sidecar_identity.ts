/**
 * THE RESTORE SIDECAR IS THE TARGET'S TWIN (RCX-067, RCX-068).
 *
 * The restore door (restore_door.ts) builds the restored database as a NEW
 * database — the sidecar — and renames it over the target. pg_restore without
 * `--create` carries no DATABASE-level property: not the encoding, not the
 * locale, not the ACL. Until this module the sidecar took the cluster's
 * defaults for all three, so a restore silently changed the live database:
 *
 *  - ACL (RCX-067): a database created bare has a NULL `datacl`, so PUBLIC may
 *    CONNECT and create TEMPORARY tables — undoing the installer's
 *    `REVOKE CONNECT, TEMPORARY … FROM PUBLIC` (install/host/production/
 *    database.ts, campaign 3 C3-62: another instance's role read this one's
 *    catalogs). The only restore procedure the docs allow reopened it.
 *  - ENCODING (RCX-068): with no ENCODING clause the sidecar took the
 *    cluster's default (SQL_ASCII under a C cluster, LATIN1 under a Latin
 *    one) — byte-wise lower()/ILIKE/unaccent on multibyte text, or a restore
 *    that fails on the first non-Latin character. Every other door that
 *    creates a database pins `ENCODING 'UTF8'`.
 *
 * So the sidecar is created FROM THE TARGET'S OWN IDENTITY, read from
 * pg_database before anything is written: ENCODING 'UTF8' always (the engine
 * stores UTF-8 and nothing else), the target's locale provider and locale, and
 * the target's ACL re-granted entry by entry (aclexplode over the explicit ACL
 * or, when it is NULL, `acldefault` — the defaults the target really had).
 * With no target (a first restore) the database is a NEW one, so the installer's
 * rules apply: PUBLIC revoked, and the letters of a new database (RDA-1733:
 * CREATE_DATABASE_ENCODING_CLAUSE, C.UTF-8 — the cluster's own locale may be plain C,
 * where a search misses Greek and Cyrillic capitals), measured as the installer
 * measures them. An existing target keeps its locale, whatever it is. Then the sidecar is READ BACK and compared — its
 * encoding is UTF8 and its ACL equals the target's (each database's own
 * owner entry aside: the owner holds every privilege implicitly) — or the
 * sidecar is refused before a byte is restored into it.
 *
 * ONE CHANNEL, as the door: psql against explicit descriptors, never the pool.
 */

import { pgIdent, pgLiteral } from '../db/pg_quote.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import {
	ACCENTED_CASE_FOLDS_SQL,
	CREATE_DATABASE_ENCODING_CLAUSE,
	databaseCaseFoldingProblem,
} from '../install/database_encoding.ts';
import { type DbConnDescriptor, runPsqlScript } from '../install/pg_exec.ts';

/** One exploded ACL entry; `grantee` is quote_ident'ed, or PUBLIC. */
export interface AclEntry {
	readonly grantee: string;
	readonly privilege: string;
	readonly grantable: boolean;
	readonly is_owner: boolean;
}

/** The database-level properties pg_restore never carries. */
export interface DatabaseIdentity {
	readonly encoding: string;
	readonly owner: string;
	readonly provider: string;
	readonly collate: string;
	readonly ctype: string;
	/** The provider's own locale (ICU / builtin), '' for libc. */
	readonly providerLocale: string;
	readonly acl: readonly AclEntry[];
}

/** Where the door's statements go. */
export interface IdentityContext {
	readonly conn: DbConnDescriptor;
	readonly maintenanceDatabase: string;
}

/**
 * One JSON object per database. `to_jsonb(d)` reads the locale columns whatever
 * the server version calls them (datlocale on 17+, daticulocale on 15–16).
 * `name` has passed the door's identifier grammar.
 */
function identityQuery(name: string): string {
	return `SELECT json_build_object(
	'encoding', pg_encoding_to_char(d.encoding),
	'owner', quote_ident(pg_get_userbyid(d.datdba)),
	'provider', coalesce(to_jsonb(d)->>'datlocprovider', 'c'),
	'collate', d.datcollate,
	'ctype', d.datctype,
	'providerLocale', coalesce(to_jsonb(d)->>'datlocale', to_jsonb(d)->>'daticulocale', ''),
	'acl', (SELECT coalesce(json_agg(json_build_object(
		'grantee', CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END,
		'privilege', a.privilege_type,
		'grantable', a.is_grantable,
		'is_owner', a.grantee = d.datdba) ORDER BY a.grantee, a.privilege_type), '[]'::json)
		FROM aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a)
) FROM pg_database d WHERE d.datname = ${pgLiteral(name)}`;
}

/** The identity of `name`, or null when no such database exists. */
export async function readDatabaseIdentity(
	ctx: IdentityContext,
	name: string,
): Promise<DatabaseIdentity | null> {
	const run = await runPsqlScript(ctx.conn, identityQuery(name), {
		flags: ['-tA'],
		database: ctx.maintenanceDatabase,
	});
	if (run.exitCode !== 0) {
		throw new DedaloError('recovery.restore_failed', {
			message: `restore door: cannot read the database properties of '${name}': ${run.stderr}`,
			coordinates: { phase: 'restore', database: name },
		});
	}
	const text = run.stdout.trim();
	return text === '' ? null : (JSON.parse(text) as DatabaseIdentity);
}

/** The locale clause for the target's provider (libc / icu / builtin). */
function localeClause(identity: DatabaseIdentity): string {
	const libc = `LC_COLLATE ${pgLiteral(identity.collate)} LC_CTYPE ${pgLiteral(identity.ctype)}`;
	if (identity.provider === 'i') {
		return `LOCALE_PROVIDER icu ICU_LOCALE ${pgLiteral(identity.providerLocale)} ${libc}`;
	}
	if (identity.provider === 'b') {
		return `LOCALE_PROVIDER builtin BUILTIN_LOCALE ${pgLiteral(identity.providerLocale)} ${libc}`;
	}
	return libc;
}

/** CREATE DATABASE for the sidecar: UTF8 always, the target's locale, or a new database's (RDA-1733). */
export function createSidecarStatement(
	sidecar: string,
	ownerIdentifier: string,
	target: DatabaseIdentity | null,
): string {
	const clause =
		target === null
			? CREATE_DATABASE_ENCODING_CLAUSE
			: `TEMPLATE template0 ENCODING 'UTF8' ${localeClause(target)}`;
	return `CREATE DATABASE ${pgIdent(sidecar)} OWNER ${ownerIdentifier} ${clause}`;
}

/** The ACL the sidecar must carry, minus the sidecar owner's own (implicit) entries. */
export function expectedAcl(
	target: DatabaseIdentity | null,
	sidecarOwner: string,
): readonly AclEntry[] {
	if (target !== null) return target.acl.filter((entry) => entry.grantee !== sidecarOwner);
	// No target: the installer's isolation pair (database.ts) — PUBLIC nothing.
	return [];
}

/** REVOKE everything from PUBLIC, then GRANT each expected entry. */
export function aclStatements(sidecar: string, expected: readonly AclEntry[]): string {
	return [
		`REVOKE ALL ON DATABASE ${pgIdent(sidecar)} FROM PUBLIC;`,
		...expected.map(
			(entry) =>
				`GRANT ${entry.privilege} ON DATABASE ${pgIdent(sidecar)} TO ${entry.grantee}${entry.grantable ? ' WITH GRANT OPTION' : ''};`,
		),
	].join('\n');
}

function aclKey(entry: AclEntry): string {
	return `${entry.grantee} ${entry.privilege} ${entry.grantable ? 'grantable' : ''}`;
}

/** Why the sidecar is not the target's twin, or null when it is. */
export function identityMismatch(
	sidecar: DatabaseIdentity,
	expected: readonly AclEntry[],
): string | null {
	if (sidecar.encoding !== 'UTF8') return `its encoding is ${sidecar.encoding}, not UTF8`;
	const have = sidecar.acl
		.filter((entry) => !entry.is_owner)
		.map(aclKey)
		.sort();
	const want = expected.map(aclKey).sort();
	if (have.join('|') !== want.join('|')) {
		return `its ACL [${have.join(', ')}] is not the target's [${want.join(', ')}]`;
	}
	return null;
}

/** Why a sidecar created with no target does not fold letters as a new database must, or null. */
export async function freshSidecarFoldingProblem(
	ctx: IdentityContext,
	sidecar: string,
): Promise<string | null> {
	const run = await runPsqlScript(ctx.conn, ACCENTED_CASE_FOLDS_SQL, {
		flags: ['-tA'],
		database: sidecar,
	});
	const folds = run.exitCode === 0 ? run.stdout.trim() === 't' : null;
	return databaseCaseFoldingProblem(sidecar, folds);
}
