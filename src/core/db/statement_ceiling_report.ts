/**
 * IS THE STATEMENT CEILING REALLY IN FORCE? (real-VM finding F8, 2026-12-25)
 *
 * `DB_STATEMENT_TIMEOUT_MS` reaches PostgreSQL as a STARTUP parameter of the
 * request pool's connections (pool.ts). A connection pooler between the two may
 * drop it without a word: PgBouncer refuses the connection until the operator adds
 * `statement_timeout` to `ignore_startup_parameters`, and from then on the engine
 * runs with no ceiling while its configuration says it has one. The same value can
 * also be other than configured with the ceiling off (`0` sends nothing, so the
 * server's, the database's or the role's own value stays).
 *
 * So the boot asks the server ONCE, on the request pool itself, and says it when
 * the answer is not the configured value. A warning, never a refusal: the
 * installation serves, only a runaway statement is no longer stopped. A read that
 * fails is reported as degraded and changes nothing.
 *
 * Gate: test/unit/statement_ceiling_scope_native.test.ts (a connection whose
 * startup `statement_timeout` is dropped on the way, as PgBouncer drops it).
 */

import { config } from '../../config/config.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { emit } from '../log/emit.ts';
import { sql } from './postgres.ts';

const DROPPED_HINT =
	'DB_STATEMENT_TIMEOUT_MS does not apply: the limit is sent when a connection opens, and something between Dédalo and PostgreSQL dropped it (PgBouncer with statement_timeout in ignore_startup_parameters does). Connect to PostgreSQL directly to have it';
const OWN_VALUE_HINT =
	'DB_STATEMENT_TIMEOUT_MS=0 sends no limit, so the one set in PostgreSQL (server, database or role) applies';

/** The request pool's `statement_timeout` as the server holds it, in ms (0 = none). */
async function effectiveCeilingMs(): Promise<number> {
	// pg_settings gives the value in the setting's base unit (ms); SHOW would say `1min`.
	const rows = (await sql.unsafe(
		"SELECT setting FROM pg_settings WHERE name = 'statement_timeout'",
		[],
	)) as { setting: string }[];
	return Number(rows[0]?.setting);
}

/** Log a warning when the request pool's statements do not run under the configured ceiling. */
export async function warnStatementCeilingNotApplied(): Promise<void> {
	const configured = config.ops.dbStatementTimeoutMs;
	try {
		const effective = await effectiveCeilingMs();
		if (effective === configured) return;
		emit({
			severity: 'warn',
			subsystem: 'db',
			event: 'statement_ceiling_not_applied',
			fields: {
				configured_ms: configured,
				effective_ms: effective,
				hint: configured === 0 ? OWN_VALUE_HINT : DROPPED_HINT,
			},
		});
	} catch (error) {
		reportDegraded('db', 'statement_ceiling_unread', error);
	}
}
