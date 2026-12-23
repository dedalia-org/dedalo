/**
 * legacy_passwords widget — the accounts still on a Dédalo v6 password, and the
 * conversion, FROM THE SERVER (owner ruling 2026-11-19, T2 B1 follow-up D08-a:
 * "we need a way in the server to update the passwords").
 *
 * v6 stored passwords as reversible AES ciphertext; the v7 login accepts
 * Argon2id only. Until now the only fix was a command line on the server
 * (`bun run dedalo:migrate-passwords`), and the only place that said how many
 * accounts were affected was the boot log. This panel:
 *   - `get_value`  how many accounts hold a password, and how many of them are
 *                  still legacy — to a logged-in maintenance admin only
 *                  (`/health` answers anyone, so it keeps its number-less notice) —
 *                  and `can_migrate`, whether that admin may run the conversion;
 *   - `migrate`    ROOT ONLY (SEC7-059): runs THE SAME DOOR as the command line
 *                  (core/security/legacy_password_migration.ts) with the v6 key
 *                  material the admin types, dry unless `execute: true`, in
 *                  batches, and answers a per-run report. Every batch, dry
 *                  or executed, is recorded in the activity log by the door
 *                  (the admin, the converted user ids, the counts, dry/execute
 *                  — owner ruling 2026-11-20), the batches of one click
 *                  linked by one `run_id` (owner ruling LP-Q5).
 *
 * NEVER ON THE WIRE, IN A LOG OR IN A REPORT: a stored password value (old or
 * new), a plaintext, or the key material that was typed (it is read from the
 * request, handed to the door, and dropped — never echoed back, never part of a
 * refusal sentence).
 *
 * IT NEEDS AN ADMINISTRATOR WHO CAN LOG IN. On a database straight from v6
 * every password is a v6 value — `root`'s included — so nobody reaches this
 * panel and the command line does the first conversion; the panel serves what
 * is left (accounts set under another key, restored later, never finished).
 *
 * After a read or a run the count is handed to the boot state, so `/health`'s
 * notice follows at once instead of at its next 60 s recount.
 *
 * TS-only (no PHP twin): WC-2026-11-19-maintenance-legacy-passwords-widget.
 */

import { createHmac, randomBytes } from 'node:crypto';
import { config } from '../../../config/config.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import type { Principal } from '../../security/permissions.ts';
import { passesDoorSuperuserRule, requireDoorSuperuser } from '../../update/door_class.ts';
import { refuseAction, type WidgetModule, type WidgetResponse } from './support.ts';

/** Accounts examined per `migrate` request unless the caller asks for fewer. */
export const LEGACY_PASSWORDS_BATCH = 25;
/** A typed key longer than this is no v6 define. */
const KEY_MAX_LENGTH = 1024;
/**
 * SEC7-059: dry-run key-guessing throttle (per sliding window, process-wide). It counts RUNS —
 * one try of one pair of key values — not requests (RDA-192): the panel sends one request per
 * batch, so counting those ended every Check past 125 accounts.
 */
const LEGACY_DRY_RUN_WINDOW_MS = 60_000;
const LEGACY_DRY_RUN_MAX_ATTEMPTS = 5;

let legacyMigrateInFlight = false;

/** One admitted dry run: what its next batch must match. Never the key values, only a digest. */
interface DryRun {
	startedAt: number;
	/** Its last batch: a run nobody continues for a window is closed. */
	seenAt: number;
	/** The id its first batch answered (null: it has not answered). */
	runId: string | null;
	keyDigest: string;
	/** The cursor its last batch started from: the next one must be past it. */
	after: number;
}
const legacyDryRuns: DryRun[] = [];

/** Digests the typed key values for the comparison above; the secret dies with the process. */
const DIGEST_SECRET = randomBytes(32);

/** Test helper: clear the single-flight and dry-run throttle state between unit tests. */
function resetLegacyPasswordsThrottleForTest(): void {
	legacyMigrateInFlight = false;
	legacyDryRuns.length = 0;
}

export const __test = { resetLegacyPasswordsThrottleForTest };

/** One request, as the throttle judges it. */
interface MigrateRequest {
	execute: boolean;
	material: { information: string; infoKey: string };
	after: number | undefined;
	runId: string | undefined;
}

/** The open run this dry request continues: same id, same key values, a cursor that moves on. */
function continuedRun(request: MigrateRequest, keyDigest: string): DryRun | undefined {
	return legacyDryRuns.find(
		(run) =>
			run.runId !== null &&
			run.runId === request.runId &&
			run.keyDigest === keyDigest &&
			(request.after ?? 0) > run.after,
	);
}

/** Admit one dry batch: a continuation is free, anything else is a new run and is counted. */
function admitDryBatch(request: MigrateRequest): DryRun {
	const now = Date.now();
	const cutoff = now - LEGACY_DRY_RUN_WINDOW_MS;
	const open = legacyDryRuns.filter((run) => run.seenAt > cutoff);
	legacyDryRuns.splice(0, legacyDryRuns.length, ...open);
	const keyDigest = createHmac('sha256', DIGEST_SECRET)
		.update(JSON.stringify([request.material.information, request.material.infoKey]))
		.digest('hex');
	const after = request.after ?? 0;
	const continued = continuedRun(request, keyDigest);
	if (continued !== undefined) return Object.assign(continued, { seenAt: now, after });
	if (open.filter((run) => run.startedAt > cutoff).length >= LEGACY_DRY_RUN_MAX_ATTEMPTS) {
		throw new DedaloError('rate.limited', {
			publicMessage:
				'Too many legacy password check attempts in the last minute. Wait before trying again.',
		});
	}
	const run: DryRun = { startedAt: now, seenAt: now, runId: null, keyDigest, after };
	legacyDryRuns.push(run);
	return run;
}

/** Admit one request (single flight, throttle). Answers the dry run it belongs to, or null. */
function admitLegacyMigrate(request: MigrateRequest): DryRun | null {
	if (legacyMigrateInFlight) {
		throw new DedaloError('rate.limited', {
			publicMessage:
				'A password migration check or run is already in progress. Wait for it to finish and try again.',
		});
	}
	const run = request.execute ? null : admitDryBatch(request);
	legacyMigrateInFlight = true;
	return run;
}

/** One optional key option: a non-empty string, or absent (→ the default). */
function keyOption(options: Record<string, unknown>, name: string): string | undefined {
	const value = options[name];
	if (value === undefined || value === null || value === '') return undefined;
	if (typeof value !== 'string' || value.length > KEY_MAX_LENGTH) {
		// The NAME of the option, never its value.
		refuseAction(`Error. '${name}' must be a text of at most ${KEY_MAX_LENGTH} characters.`);
	}
	return value;
}

/**
 * The optional `run_id`: the id the run's first batch answered (owner ruling
 * LP-Q5 — the batches of one click are one run). Absent = a new run.
 */
async function runIdOption(options: Record<string, unknown>): Promise<string | undefined> {
	const value = options.run_id;
	if (value === undefined || value === null) return undefined;
	const { isLegacyConversionRunId } = await import('../../security/legacy_password_migration.ts');
	if (!isLegacyConversionRunId(value)) {
		// The NAME of the option, never its value.
		refuseAction("Error. 'run_id' must be the run id a previous batch answered.");
	}
	return value;
}

/** One optional non-negative integer option. */
function integerOption(options: Record<string, unknown>, name: string): number | undefined {
	const value = options[name];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		refuseAction(`Error. '${name}' must be a non-negative whole number.`);
	}
	return value;
}

/**
 * The panel: the census plus what the form needs to say. `default_info_key` is
 * this installation's entity name — v6's DEDALO_INFO_KEY defaulted to
 * DEDALO_ENTITY, so it is what an empty "info key" field stands for.
 */
async function legacyPasswordsGetValue(
	_options: Record<string, unknown>,
	principal: Principal,
): Promise<WidgetResponse> {
	const { legacyPasswordCensus } = await import('../../security/legacy_password_migration.ts');
	const { MIGRATE_PASSWORDS_COMMAND } = await import('../../security/legacy_password_command.ts');
	const { recordLegacyPasswordAccounts } = await import('../../update/boot_state.ts');
	const census = await legacyPasswordCensus();
	recordLegacyPasswordAccounts(census.legacy);
	return {
		data: {
			accounts: census.accounts,
			argon2: census.argon2,
			legacy: census.legacy,
			command: MIGRATE_PASSWORDS_COMMAND,
			default_info_key: config.entity,
			batch: LEGACY_PASSWORDS_BATCH,
			// Whether THIS viewer may run it (the door is root's): the panel offers no form else.
			can_migrate: passesDoorSuperuserRule('legacy_passwords.migrate', principal),
		},
	};
}

/** Where the batch starts and the run it belongs to, each only when the request named it. */
function continuationOptions(
	after: number | undefined,
	runId: string | undefined,
): { afterSectionId?: number; runId?: string } {
	return {
		...(after === undefined ? {} : { afterSectionId: after }),
		...(runId === undefined ? {} : { runId }),
	};
}

/**
 * One batch of the migration. Options: `information` / `info_key` (the v6
 * DEDALO_INFORMATION / DEDALO_INFO_KEY; empty = v6's own defaults), `execute`
 * (true writes; anything else is a dry run), `after` (the previous batch's
 * `next_after`), `limit` (≤ {@link LEGACY_PASSWORDS_BATCH}), `run_id` (the
 * id the first batch of this click answered; absent = a new run).
 */
async function legacyPasswordsMigrate(
	options: Record<string, unknown>,
	principal: Principal,
): Promise<WidgetResponse> {
	// SEC7-059: v6 decryption key oracle and Argon2id migration door — superuser-only,
	// single-flight, and rate-throttled for dry-runs.
	requireDoorSuperuser('legacy_passwords.migrate', principal);
	const execute = options.execute === true;
	const { DEFAULT_INFORMATION } = await import('../../security/legacy_password.ts');
	const { migrateLegacyPasswords } = await import('../../security/legacy_password_migration.ts');
	const { recordLegacyPasswordAccounts } = await import('../../update/boot_state.ts');
	const { hostFromClientIp } = await import('../../api/handlers/activity_log.ts');
	const { currentRequestContext } = await import('../../security/request_context.ts');
	const material = {
		information: keyOption(options, 'information') ?? DEFAULT_INFORMATION,
		infoKey: keyOption(options, 'info_key') ?? config.entity,
	};
	const after = integerOption(options, 'after');
	const runId = await runIdOption(options);
	const limit = Math.min(
		Math.max(integerOption(options, 'limit') ?? LEGACY_PASSWORDS_BATCH, 1),
		LEGACY_PASSWORDS_BATCH,
	);
	// The door records the run (dry or executed) in the activity log, under this actor.
	const actor = {
		userId: principal.userId,
		host: hostFromClientIp(currentRequestContext()?.clientIp),
		via: 'panel' as const,
	};
	const dryRun = admitLegacyMigrate({ execute, material, after, runId });
	let report: Awaited<ReturnType<typeof migrateLegacyPasswords>>;
	try {
		report = await migrateLegacyPasswords(material, actor, {
			execute,
			limit,
			...continuationOptions(after, runId),
		});
		if (dryRun !== null) dryRun.runId = report.run_id;
	} finally {
		legacyMigrateInFlight = false;
	}
	recordLegacyPasswordAccounts(report.remaining);
	return {
		data: {
			// The run's id: the next batch of this click sends it back.
			run_id: report.run_id,
			execute: report.execute,
			accounts: report.accounts,
			argon2: report.argon2,
			legacy: report.legacy,
			examined: report.examined,
			recoverable: report.recoverable,
			converted: report.converted,
			failed: report.failed,
			skipped: report.skipped,
			remaining: report.remaining,
			next_after: report.next_after,
			// WHO could not be converted — the accounts an admin has to reset by hand.
			failed_accounts: report.failed_accounts,
		},
	};
}

export const widget: WidgetModule = {
	spec: {
		id: 'legacy_passwords',
		category: 'migration',
		class: 'width_100',
		label: { kind: 'label', key: 'legacy_passwords' },
	},
	apiActions: {
		migrate: legacyPasswordsMigrate,
	},
	getValue: legacyPasswordsGetValue,
};
