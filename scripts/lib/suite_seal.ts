/**
 * THE SEAL ON A SUITE DATABASE, AND THE ONE DOOR THAT LIFTS IT.
 *
 * `test:shard` and the instance lanes seal their template (`ALLOW_CONNECTIONS false`)
 * for the length of a run; a SIGKILLed run leaves it sealed. Whoever finds a sealed
 * database must decide whether that is such a leftover — and a sealed database can be
 * anything: template0, an install another admin archived. Lifting first and asking
 * later left those connectable (RCY-367 in test:db:setup, RCZ-239 in test:shard,
 * `--sweep` and the instance lanes).
 *
 * So the witness is read WITHOUT connecting to the target: the database COMMENT, which
 * test:db:setup stamps beside the marker row and `sealSuiteDatabase` stamps before it
 * seals. Only a database whose comment is the suite purpose sentence is lifted.
 *
 * The psql runner is the caller's (each script owns its connection); this module imports
 * constants only, so it can be loaded before any environment is composed.
 */
import { TEST_MARKER_PURPOSE } from '../../src/core/test_data/test_database_marker_constants.ts';

export type PsqlRunner = (database: string, args: string[], stdin?: string) => Promise<string>;

/** `open` = no seal (or no such database); `lifted` = proven; `forced` = the operator said so. */
export type SealLift = 'open' | 'lifted' | 'forced' | 'unproven';

/** Stamp the suite purpose as the database COMMENT — the witness `liftSuiteSeal` reads. */
export async function stampSuiteComment(psql: PsqlRunner, database: string): Promise<void> {
	await psql(
		'postgres',
		['-v', `db=${database}`, '-v', `purpose=${TEST_MARKER_PURPOSE}`, '-f', '-'],
		'COMMENT ON DATABASE :"db" IS :\'purpose\';\n',
	);
}

/**
 * Seal a database the caller has PROVEN to be a suite database (its own marker row).
 * The comment goes first: a seal without it could not be lifted again by this door.
 */
export async function sealSuiteDatabase(psql: PsqlRunner, database: string): Promise<void> {
	await stampSuiteComment(psql, database);
	await setConnections(psql, database, false);
}

/** Lift the seal if the comment proves it is a suite database's; otherwise leave it and say so. */
export async function liftSuiteSeal(
	psql: PsqlRunner,
	database: string,
	force = false,
): Promise<SealLift> {
	const row = (
		await psql(
			'postgres',
			['-t', '-A', '-v', `db=${database}`, '-v', `purpose=${TEST_MARKER_PURPOSE}`, '-f', '-'],
			"SELECT CASE WHEN datallowconn THEN 'open' WHEN shobj_description(oid, 'pg_database') = :'purpose' THEN 'proven' ELSE 'unproven' END FROM pg_database WHERE datname = :'db'\n",
		)
	).trim();
	if (row === '' || row === 'open') return 'open';
	const proven = row === 'proven';
	if (!proven && !force) return 'unproven';
	await setConnections(psql, database, true);
	return proven ? 'lifted' : 'forced';
}

async function setConnections(psql: PsqlRunner, database: string, allow: boolean): Promise<void> {
	await psql(
		'postgres',
		['-v', `db=${database}`, '-f', '-'],
		`ALTER DATABASE :"db" WITH ALLOW_CONNECTIONS ${allow};\n`,
	);
}

/** Why an unproven seal stays, in the words every door uses. */
export const UNPROVEN_SEAL =
	'it is SEALED (ALLOW_CONNECTIONS false) and its database comment does not name it a suite database this script built — a template (template0) or an archived install; it was left sealed and unconnected';

/** What the test preload tells a run that finds its database sealed. */
export function sealedDatabaseAdvice(database: string, proven: boolean): string {
	return proven
		? `the test database '${database}' is SEALED (ALLOW_CONNECTIONS false) by a test:shard run. If that run is still going, wait for it; if it died, lift the seal with:\n    bun run test:shard:sweep`
		: `'${database}' is not usable as the test database: ${UNPROVEN_SEAL}. Point DEDALO_TEST_DATABASE at a database built by 'bun run test:db:setup'.`;
}
