/**
 * THE BOOT'S ENCODING REFUSAL (RCY-122 — the RCX-068 class at the last door).
 *
 * The installer refuses a non-UTF8 target (fresh_target.ts), but a database can
 * reach a running engine by other doors: an install made before that refusal,
 * a hand-made database, a restore into one. So the server asks, before any boot
 * writer runs: is the configured database UTF8 (database_encoding.ts — the ONE
 * policy)? Not UTF8 → the boot is REFUSED with NOT_INSTALLED_EXIT_CODE (78,
 * EX_CONFIG — the class the units never restart), one stderr line naming the
 * encoding and the remedy. Why a refusal, not a warning: SQL_ASCII serves
 * SILENTLY wrong (search misses accented records, writes are never validated)
 * and every request served adds data a later move into UTF8 must convert.
 *
 * UNREACHABLE IS NOT REFUSED: a database that does not answer (down, slow, a
 * transient blip) boots as before — /health reports `db: down` — because the
 * boot is fault tolerant to the database (S1-15). Only a MEASURED non-UTF8
 * encoding refuses. The read is bounded (ENCODING_READ_TIMEOUT_MS) so a hung
 * connect cannot hold the boot.
 *
 * Read through the engine's own pool (the database the engine will serve —
 * never a second, guessed connection). One SELECT over pg_database: no write.
 * Wiring: server.ts startServer calls refuseBootOnNonUtf8Database() right after
 * the writable-roots check (before the boot marker, migrations or any writer); when
 * the database did not answer, the boot preamble's data-version read is wrapped by
 * encodingCheckedRead, so the ask is repeated before the first migration (RCZ-221).
 * Gate: test/unit/database_encoding_native.test.ts (a real SQL_ASCII database
 * refused by a real boot-check child, exit 78; a UTF8 one passes).
 */

import { NOT_INSTALLED_EXIT_CODE } from '../../config/install_state.ts';
import { sql } from '../db/postgres.ts';
import { CREATE_DATABASE_ENCODING_CLAUSE, databaseEncodingProblem } from './database_encoding.ts';

/** How long the boot waits for the encoding read before treating the database as unreachable. */
export const ENCODING_READ_TIMEOUT_MS = 10_000;

/** What the read answers: the connected database and its encoding; null = not reachable. */
export interface MeasuredEncoding {
	readonly database: string;
	readonly encoding: string | null;
}

/** The engine pool's database and its encoding, or null when the database did not answer. */
async function readEngineDatabaseEncoding(): Promise<MeasuredEncoding | null> {
	try {
		const rows = (await sql.unsafe(
			'SELECT current_database() AS database, pg_encoding_to_char(encoding) AS encoding FROM pg_database WHERE datname = current_database()',
		)) as { database: string; encoding: string | null }[];
		const row = rows[0];
		return row === undefined ? null : { database: row.database, encoding: row.encoding };
	} catch {
		return null;
	}
}

/** `read()`, or null once `timeoutMs` passed (the boot never waits on a hung connect). */
async function boundedRead(
	read: () => Promise<MeasuredEncoding | null>,
	timeoutMs: number,
): Promise<MeasuredEncoding | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<null>((done) => {
		timer = setTimeout(() => done(null), timeoutMs);
	});
	try {
		return await Promise.race([read(), timedOut]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The boot's refusal sentence when the engine's database is measured non-UTF8;
 * null when it is UTF8 or did not answer (see the header: unreachable boots).
 */
export async function bootDatabaseEncodingRefusal(
	read: () => Promise<MeasuredEncoding | null> = readEngineDatabaseEncoding,
	timeoutMs: number = ENCODING_READ_TIMEOUT_MS,
): Promise<string | null> {
	return (await bootDatabaseEncodingVerdict(read, timeoutMs)).refusal;
}

/** One ask: was the encoding MEASURED (the database answered), and the refusal if not UTF8. */
async function bootDatabaseEncodingVerdict(
	read: () => Promise<MeasuredEncoding | null>,
	timeoutMs: number,
): Promise<{ measured: boolean; refusal: string | null }> {
	const measured = await boundedRead(read, timeoutMs);
	if (measured === null) return { measured: false, refusal: null };
	const problem = databaseEncodingProblem(measured.database, measured.encoding);
	if (problem === null) return { measured: true, refusal: null };
	return {
		measured: true,
		refusal: `${problem}. Its data must be moved into a UTF8 database (dump it, create the new one with ${CREATE_DATABASE_ENCODING_CLAUSE}, restore, point DB_NAME at it) — the engine does not serve it as it is`,
	};
}

/**
 * Print the refusal and exit 78 when the engine's database is not UTF8. Returns
 * whether the encoding was MEASURED (UTF8): false = the database did not answer,
 * and the boot owes the question again once it does ({@link encodingCheckedRead}).
 */
export async function refuseBootOnNonUtf8Database(
	read: () => Promise<MeasuredEncoding | null> = readEngineDatabaseEncoding,
	beforeExit: () => Promise<unknown> = async () => {},
): Promise<boolean> {
	const verdict = await bootDatabaseEncodingVerdict(read, ENCODING_READ_TIMEOUT_MS);
	if (verdict.refusal === null) return verdict.measured;
	console.error(
		`[boot] REFUSED — ${verdict.refusal} (exit ${NOT_INSTALLED_EXIT_CODE}; supervisors must not restart)`,
	);
	// a LATE refusal (withEncodingRecheck) may find the holding listener bound: it is
	// released first, so the exit leaves no socket file behind — and a release that fails
	// never cancels the refusal (review-diff 2 #9/#10): the exit is unconditional
	try {
		await beforeExit();
	} catch (error) {
		console.error('[boot] releasing the holding listener before the refusal failed:', error);
	} finally {
		process.exit(NOT_INSTALLED_EXIT_CODE);
	}
}

/**
 * THE DATABASE WAS DOWN AT THE FIRST ASK (RCZ-221). The boot holds until the data
 * version reads (run/boot.ts readDataVersionWhenReachable), then migrates and serves —
 * so an encoding left unmeasured at the first ask would never be asked again, and a
 * SQL_ASCII database that came up late was migrated and served. This wraps the
 * boot's data-version read: the FIRST time it answers while the encoding is still
 * unmeasured, the encoding is asked again BEFORE the state is handed on (a measured
 * non-UTF8 exits 78 there, before any migration, releasing the holding listener
 * first); still unmeasured at that answered moment → the boot goes on, as it does for
 * a database unmeasured at the first ask.
 */
export function encodingCheckedRead<T>(
	readDataVersion: () => Promise<T | null>,
	measuredAtBoot: boolean,
	ask: () => Promise<boolean> = refuseBootOnNonUtf8Database,
): () => Promise<T | null> {
	let asked = measuredAtBoot;
	return async () => {
		const state = await readDataVersion();
		if (state === null || asked) return state;
		asked = true;
		// ONE re-ask, at the first answered read. A database that answers its data version
		// but still not its encoding (a role without pg_database, a read past the timeout)
		// is the boot's own rule — UNREACHABLE IS NOT REFUSED: the boot goes on, said once.
		// Holding on it would hold forever (nothing about it changes between retries).
		if (!(await ask())) {
			console.warn(
				'[boot] the database answers but its encoding could not be read: not refused (unmeasured), the boot goes on',
			);
		}
		return state;
	};
}

/**
 * The boot preamble's seams with the encoding asked again at its FIRST answered
 * data-version read (RCZ-221) — the one wrapping server.ts hands to
 * run/boot.ts runBootSchemaPreamble. Every other seam is unchanged; the data
 * version is the read the preamble takes BEFORE any migration, so a late refusal
 * lands before the first DDL. Generic over the seams' shape so this module stays
 * below the update runner (no import of run/boot.ts).
 */
export function withEncodingRecheck<S extends { readonly readDataVersion: () => Promise<unknown> }>(
	seams: S,
	measuredAtBoot: boolean,
	releaseHold: () => Promise<unknown>,
	read: () => Promise<MeasuredEncoding | null> = readEngineDatabaseEncoding,
): S {
	const ask = () => refuseBootOnNonUtf8Database(read, releaseHold);
	return {
		...seams,
		readDataVersion: encodingCheckedRead(seams.readDataVersion, measuredAtBoot, ask),
	};
}
