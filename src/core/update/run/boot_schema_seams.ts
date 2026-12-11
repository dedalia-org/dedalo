/**
 * THE PRODUCTION PRE-LISTEN SCHEMA SEAMS (RCX-069, W8b review #1/#3): the
 * closures server.ts hands to runBootSchemaPreamble (run/boot.ts). They live
 * here, not inline in startServer, so a gate can build the very seams the
 * server runs and confirm what they read — the data version through the
 * STRICT reader (a database error is an UNREAD version, `null`: never an
 * empty, migratable one — RCY-079/113) — while the wiring gate keeps server.ts honest:
 * one preamble call, given these seams, and no migration/backfill outside it
 * (test/unit/update_run_boot_native.test.ts, describe 'server.ts runs the
 * preamble with the production seams…').
 */

import { type BootSchemaVerdict, runBootSchema } from '../../../../install/db/migrate.ts';
import { readInstalledDataVersionStrict } from '../../area_maintenance/backup.ts';
import {
	readDataVersionStateOrNull,
	recordBootSchemaVerdict,
	recordUpdateRunFacts,
	refreshDataVersionState,
} from '../boot_state.ts';
import { scheduleServerRestart } from '../restart.ts';
import { type BootSchemaSeams, probeDatabaseForConfirmation, readBootRun } from './boot.ts';
import { runFactsOf } from './production.ts';

/** What the production seams read the installed data version with. */
export interface BootSchemaReaders {
	installedDataVersion: () => Promise<number[]>;
}

/** The production readers: the STRICT data-version reader (throws on a DB error). */
export const BOOT_SCHEMA_READERS: Readonly<BootSchemaReaders> = Object.freeze({
	installedDataVersion: readInstalledDataVersionStrict,
});

/** The search-store self-provisioning (provisionSearchStores' body; never throws). */
async function provisionSearchStoresAtBoot(): Promise<void> {
	// Derived search-store self-provisioning (2026-07-21): a database from a
	// previous beta (no matrix_string_search / matrix_relation_index, or
	// present-but-empty) heals here — targeted DDL + one-time backfill —
	// BEFORE serving, since relation searches REQUIRE the index
	// (requireRelationIndex; the flat-function engine is removed). Healthy
	// installs pay a few catalog probes. The backfill can take minutes on a
	// large database — a one-time, loudly-logged boot cost. Failures log and
	// the server serves anyway (S1-15): searches then fail with the
	// maintenance remediation, never silently.
	try {
		const { ensureSearchStores } = await import('../../db/db_assets.ts');
		const ensured = await ensureSearchStores();
		if (!ensured.healthy) {
			const { clearSearchStoreCache } = await import('../../search/search_store.ts');
			clearSearchStoreCache();
			const backfilledNote = Object.entries(ensured.backfilled)
				.map(([store, rows]) => `${store}: ${rows} rows`)
				.join(', ');
			console.warn(
				`[boot] search stores provisioned (ddl: ${ensured.ddlApplied}${backfilledNote !== '' ? `; backfilled ${backfilledNote}` : ''})${ensured.errors.length > 0 ? ` with ${ensured.errors.length} error(s):` : ''}`,
				...(ensured.errors.length > 0 ? [ensured.errors] : []),
			);
		}
	} catch (error) {
		console.error(
			'[boot] search-store self-provisioning failed (relation searches will refuse with the maintenance remediation):',
			error,
		);
	}
}

/**
 * RCY-113: a FAILED boot migration run on a database that does not answer the
 * confirmation probe any more — an outage, not a verdict on the schema. `probe`:
 * the gate's plant (production: the uncached, bounded `SELECT 1`).
 */
export async function migrationRunUnreached(
	verdict: BootSchemaVerdict,
	probe: () => Promise<boolean> = () => probeDatabaseForConfirmation(),
): Promise<boolean> {
	return verdict.state === 'failed' && !(await probe());
}

/**
 * The boot schema migrations + their recorded verdict (runMigrations' body).
 * RCY-113: a FAILED run on a database that no longer answers is an outage, not a
 * schema verdict — recorded, it latched /health red with needs_human for the life
 * of the process and flipped a pending update's sentinel to needs_restore ("restore
 * a backup") over a healthy schema. It answers `unreached` instead: nothing is
 * recorded or marked, and the preamble restarts the process to classify again.
 */
async function runBootMigrations(): Promise<'ran' | 'unreached'> {
	// runBootSchema logs a failed run and continues, then heals the
	// tm_role column outside any transaction (migrate.ts) — never throws.
	// Its VERDICT is recorded (U-01): /health turns red on a failed run and
	// the code-update confirmation refuses a tree whose schema did not land.
	// The data version is classified next to it (U-04).
	const schemaVerdict = await runBootSchema();
	if (await migrationRunUnreached(schemaVerdict)) return 'unreached';
	recordBootSchemaVerdict(schemaVerdict);
	// A FAILED run is written into a pending update's sentinel NOW, before
	// the listener: the watchdog must never see a red /health beside a
	// still-pending sentinel of a moved schema (it would roll back onto it).
	// Dynamic like the post-listen confirm: a cold path (a failed run).
	if (schemaVerdict.state === 'failed') {
		const { markFailedBootSchema } = await import('../boot_confirm.ts');
		await markFailedBootSchema(schemaVerdict);
	}
	return 'ran';
}

/** RCY-113: end this pre-listen process for a supervised restart; never resolves. */
async function restartUnreached(reason: string): Promise<void> {
	console.error(reason);
	scheduleServerRestart('the database could not be reached at boot');
	await new Promise<never>(() => {});
}

/** The seams server.ts runs the pre-listen preamble with. `readers`: a gate's plant. */
export function productionBootSchemaSeams(
	readers: BootSchemaReaders = BOOT_SCHEMA_READERS,
): BootSchemaSeams {
	return {
		readRun: () => readBootRun(),
		recordRun: (run) => recordUpdateRunFacts(runFactsOf(run.journal)),
		readDataVersion: () => readDataVersionStateOrNull(readers.installedDataVersion),
		refreshDataVersion: async () => {
			await refreshDataVersionState(readers.installedDataVersion);
		},
		runMigrations: runBootMigrations,
		provisionSearchStores: provisionSearchStoresAtBoot,
		wait: (ms) => Bun.sleep(ms),
		databaseUnreached: restartUnreached,
	};
}
