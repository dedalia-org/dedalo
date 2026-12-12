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
import { type BootSchemaSeams, probeDatabaseForConfirmation, readBootRun } from './boot.ts';
import { runFactsOf } from './production.ts';

/**
 * What the production seams are built from — the readers AND the collaborators
 * of the migration run and the unreached hold (AB1/AB3: a gate drives the
 * very `runMigrations` / `hold` the server runs, with these planted).
 */
export interface BootSchemaReaders {
	/** The installed data version (production: the STRICT reader, throws on a DB error). */
	installedDataVersion: () => Promise<number[]>;
	/** The boot schema migration run (never throws; answers its verdict). */
	runBootSchema: () => Promise<BootSchemaVerdict>;
	/** The database answers now (production: the uncached, bounded `SELECT 1`). */
	probe: () => Promise<boolean>;
	/** Record the run's verdict for /health and the confirmation (U-01). */
	recordVerdict: (verdict: BootSchemaVerdict) => void;
	/** Write a FAILED run into a pending update's sentinel (needs_restore). */
	markFailed: (verdict: BootSchemaVerdict) => Promise<void>;
	/**
	 * Raise the HOLDING listener (idempotent): server.ts's, which binds the boot's
	 * own listeners to answer /health red and every other request `db.unreachable`.
	 * The default (no listener to raise: a gate, a script) only says so.
	 */
	hold: () => Promise<void>;
}

/** The production collaborators. */
export const BOOT_SCHEMA_READERS: Readonly<BootSchemaReaders> = Object.freeze({
	installedDataVersion: readInstalledDataVersionStrict,
	runBootSchema: () => runBootSchema(),
	probe: () => probeDatabaseForConfirmation(),
	recordVerdict: recordBootSchemaVerdict,
	// Dynamic like the post-listen confirm: a cold path (a failed run).
	markFailed: async (verdict: BootSchemaVerdict) => {
		const { markFailedBootSchema } = await import('../boot_confirm.ts');
		await markFailedBootSchema(verdict);
	},
	hold: async () => {},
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
 * recorded or marked, and the preamble holds and classifies again.
 */
async function runBootMigrations(readers: BootSchemaReaders): Promise<'ran' | 'unreached'> {
	// runBootSchema logs a failed run and continues, then heals the
	// tm_role column outside any transaction (migrate.ts) — never throws.
	// Its VERDICT is recorded (U-01): /health turns red on a failed run and
	// the code-update confirmation refuses a tree whose schema did not land.
	// The data version is classified next to it (U-04).
	const schemaVerdict = await readers.runBootSchema();
	if (await migrationRunUnreached(schemaVerdict, readers.probe)) return 'unreached';
	readers.recordVerdict(schemaVerdict);
	// A FAILED run is written into a pending update's sentinel NOW, before
	// the listener: the watchdog must never see a red /health beside a
	// still-pending sentinel of a moved schema (it would roll back onto it).
	if (schemaVerdict.state === 'failed') await readers.markFailed(schemaVerdict);
	return 'ran';
}

/**
 * RCY-113 + S3-48 (OWNER 2026-12-12): the database cannot be reached pre-listen —
 * said on every attempt, and the holding listener raised (once: readers.hold is
 * idempotent). The process never exits for it: it heals itself when the database answers.
 */
async function holdUnreached(readers: BootSchemaReaders, reason: string): Promise<void> {
	console.error(reason);
	await readers.hold();
}

/** The seams server.ts runs the pre-listen preamble with. `planted`: a gate's collaborators. */
export function productionBootSchemaSeams(
	planted: Partial<BootSchemaReaders> = {},
): BootSchemaSeams {
	const readers: BootSchemaReaders = { ...BOOT_SCHEMA_READERS, ...planted };
	return {
		readRun: () => readBootRun(),
		recordRun: (run) => recordUpdateRunFacts(runFactsOf(run.journal)),
		readDataVersion: () => readDataVersionStateOrNull(readers.installedDataVersion),
		refreshDataVersion: async () => {
			await refreshDataVersionState(readers.installedDataVersion);
		},
		runMigrations: () => runBootMigrations(readers),
		provisionSearchStores: provisionSearchStoresAtBoot,
		wait: (ms) => Bun.sleep(ms),
		hold: (reason) => holdUnreached(readers, reason),
	};
}
