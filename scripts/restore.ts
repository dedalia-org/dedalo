/**
 * ============================================================================
 * RESTORE — the ONE CLI door for a DATA restore
 * (src/core/area_maintenance/restore_door.ts, audit 2026-08-26 S-7).
 * ============================================================================
 *
 * Drives the engine-owned restore procedure against the configured database:
 * full-read verification of the artifact, zero-connection check, one-transaction
 * restore into a sidecar, atomic rename swap, the post-restore reconcile plan
 * (src/core/reconcile/post_restore.ts), a journal under
 * `<DEDALO_BACKUP_DIR>/restores/`. Every refusal names its phase and leaves the
 * target untouched. The whole order lives in engineering/PRODUCTION.md §6.1.
 *
 * THE ENGINE MUST BE STOPPED FIRST (and its watchdog timer): the door refuses
 * while any backend holds the target, and it cannot stop a service it does not
 * see. It stamps maintenance mode in ts_state.json; lift it after reading the
 * report.
 *
 * USAGE:
 *
 *     bun scripts/restore.ts <artifact> [--database <name>] [--drop-previous] [--json]
 *
 *   --database        restore this database instead of the configured one
 *                     (connection user/host/port stay the configured ones).
 *                     This is a REHEARSAL: the artifact is verified, restored
 *                     and swapped in, but the reconcile plan does NOT run and
 *                     maintenance mode is NOT stamped — both belong to the
 *                     configured database (the plan runs through the engine's
 *                     pool, which is bound to it; the stamp is read by the
 *                     engine serving it). The row counts in the target are the
 *                     rehearsal's verdict.
 *   --drop-previous   drop `<db>_pre_restore_<stamp>` after a successful swap
 *                     (default: keep it — a second full copy on the volume,
 *                     yours to prune)
 *   --maintenance-db  the database admin statements connect through
 *                     (default `postgres`)
 *   --json            print the report as JSON
 *
 * Exit status: 0 = restored, reconcile plan reported nothing held (or a
 * rehearsal restored); 2 = restored but the plan HELD drift for an operator
 * decision (read `held` / `failed`); 3 = RESTORED, REPORT INCOMPLETE
 * (`recovery.restored_report_incomplete`, the code exit 3 is keyed on) — the
 * swap happened (the configured name holds the restored dump, the previous
 * copy is kept as `<db>_pre_restore_<stamp>`), then the reconcile plan or the
 * journal failed: do NOT treat the old data as live; 4 = THE SWAP FAILED
 * HALF-WAY (`recovery.swap_incomplete`): the target was parked, the restored
 * copy could not take its name and the name could not be put back — NO
 * database holds the configured name; both are kept under their own names
 * (the message names them): rename by hand; 1 = refused or failed BEFORE the
 * swap, or a swap failure whose rename back worked (the target is untouched;
 * the message says which phase). A refusal after the connection check (1, 3
 * or 4) leaves maintenance mode ON, and the message says so.
 */

// Side-effect: registers the component-model lookup the ontology resolver
// requires (the reconcile plan runs the registry; standalone scripts must do
// what the server entrypoint does).
import '../src/core/components/registry.ts';
import { runRestoreDoor } from '../src/core/area_maintenance/restore_door.ts';
import { connFromConfig } from '../src/core/install/pg_exec.ts';
import { restoreSuccessLines, runRestoreCli } from './lib/restore_report.ts';

function usage(message?: string): never {
	if (message !== undefined) console.error(`error: ${message}\n`);
	console.error(
		'usage: bun scripts/restore.ts <artifact> [--database <name>] [--drop-previous] [--maintenance-db <name>] [--json]',
	);
	process.exit(1);
}

const VALUE_FLAGS = new Set(['--database', '--maintenance-db']);
const SWITCHES = new Set(['--drop-previous', '--json']);

interface Arguments {
	artifact: string;
	values: Map<string, string>;
	switches: Set<string>;
}

/**
 * Positional parse: a value flag consumes the token after it, so
 * `--database mydb <artifact>` cannot mistake `mydb` for the artifact.
 */
function parseArguments(argv: string[]): Arguments {
	const values = new Map<string, string>();
	const switches = new Set<string>();
	const positional: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i] as string;
		if (VALUE_FLAGS.has(token)) {
			const value = argv[i + 1];
			if (value === undefined || value.startsWith('--')) usage(`${token} needs a value`);
			values.set(token, value);
			i += 1;
		} else if (SWITCHES.has(token)) {
			switches.add(token);
		} else if (token.startsWith('--')) {
			usage(`unknown flag ${token}`);
		} else {
			positional.push(token);
		}
	}
	if (positional.length !== 1) usage('exactly one artifact path is required');
	return { artifact: positional[0] as string, values, switches };
}

async function main(): Promise<number> {
	const { artifact, values, switches } = parseArguments(process.argv.slice(2));
	const json = switches.has('--json');
	const database = values.get('--database');
	const maintenanceDatabase = values.get('--maintenance-db');
	const connection = connFromConfig();
	if (database !== undefined) connection.database = database;

	const report = await runRestoreDoor({
		artifact,
		connection,
		dropPrevious: switches.has('--drop-previous'),
		...(maintenanceDatabase === undefined ? {} : { maintenanceDatabase }),
	});
	if (json) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		for (const line of restoreSuccessLines(report)) console.log(line);
	}
	if (report.reconcile === null) return 0;
	return report.reconcile.held.length === 0 && report.reconcile.failed.length === 0 ? 0 : 2;
}

process.exit(await runRestoreCli(main));
