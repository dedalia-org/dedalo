/**
 * The human report `scripts/restore.ts` prints after a successful restore —
 * a pure function so a gate can read it (scripts/restore.ts runs on import).
 * W8 review2 #10: the restart line (RCX-222) names the engine AND its watchdog
 * timer; test/unit/restore_cli_report.test.ts holds it to the units the restore
 * order in docs/administration/backup.md stops.
 */
import {
	type RestoreDoorReport,
	restoredButIncomplete,
} from '../../src/core/area_maintenance/restore_door.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { applyPolicyReason, getReconcile } from '../../src/core/reconcile/registry.ts';

/**
 * The CLI's exit for a door that threw, keyed on the CODE: 3 once the swap happened
 * (RCY-322, recovery.restored_report_incomplete); 4 when the swap failed half-way and NO
 * database holds the target name (OWNER 2026-12-13, recovery.swap_incomplete); else 1
 * (refused, the target untouched).
 */
export const EXIT_REFUSED = 1;
export const EXIT_RESTORED_INCOMPLETE = 3;
export const EXIT_SWAP_INCOMPLETE = 4;

export function failureExitStatus(error: unknown): number {
	if (restoredButIncomplete(error)) return EXIT_RESTORED_INCOMPLETE;
	if (error instanceof DedaloError && error.code === 'recovery.swap_incomplete')
		return EXIT_SWAP_INCOMPLETE;
	return EXIT_REFUSED;
}

/**
 * The CLI's whole outcome: `main`'s status, or — when the door threw — the failure printed
 * and mapped by failureExitStatus (3 after the swap, 4 a half-way swap, else 1). scripts/restore.ts is
 * `process.exit(await runRestoreCli(main))`; the gate drives THIS with a thrown door failure
 * (restore_cli_report.test.ts), so the exit an operator's script reads is proven, not assumed.
 */
export async function runRestoreCli(
	main: () => Promise<number>,
	printError: (line: unknown) => void = console.error,
): Promise<number> {
	try {
		return await main();
	} catch (error) {
		printError(error instanceof DedaloError ? `${error.code}: ${error.message}` : error);
		return failureExitStatus(error);
	}
}

/** The units the restore order stops, and the success report tells the operator to start again. */
export const RESTART_UNITS = ['dedalo-ts@<i>.service', 'dedalo-ts-watchdog@<i>.timer'] as const;

/**
 * What the operator can do about the held checks: the apply command for those that have one,
 * and for a check whose apply is always refused its own reason (RDA-1341) — never a command
 * that ends in an error.
 */
function heldLines(held: readonly string[]): string[] {
	const refusal = (name: string): string | null => {
		const definition = getReconcile(name);
		if (definition?.applyRefused === undefined) return null;
		return applyPolicyReason(definition);
	};
	const appliable = held.filter((name) => refusal(name) === null);
	const lines = held.flatMap((name) => {
		const reason = refusal(name);
		return reason === null ? [] : [`REPORTED ONLY: ${name} cannot be applied here — ${reason}`];
	});
	if (appliable.length === 0) return lines;
	return [
		`HELD for your decision: ${appliable.join(', ')} (bun scripts/reconcile.ts run <name> --apply)`,
		...lines,
	];
}

export function restoreSuccessLines(report: RestoreDoorReport): string[] {
	const lines: string[] = [];
	lines.push(
		`restored '${report.target}' from ${report.artifact.filePath} (${report.artifact.size} bytes, ${report.artifact.reason})${
			report.mode === 'rehearsal'
				? ` — REHEARSAL (the configured database is '${report.configured_database}')`
				: ''
		}`,
	);
	lines.push(`pg_restore: ${report.pg_restore.duration_ms} ms, one transaction, exit 0`);
	lines.push(
		report.previous === null
			? report.previous_dropped
				? 'previous database: dropped (--drop-previous)'
				: 'previous database: none (the target did not exist)'
			: `previous database kept as '${report.previous}' — a full second copy; drop it when the restore is accepted`,
	);
	if (report.reconcile === null) {
		lines.push(
			'reconcile plan: NOT RUN and maintenance mode NOT stamped — a rehearsal of another database; both belong to the configured one (read the row counts in the target)',
		);
	}
	for (const step of report.reconcile?.steps ?? []) {
		const verdict =
			step.error !== null
				? `FAILED ${step.error}`
				: `drift ${step.report?.drift ?? 0}, applied ${step.report?.applied ?? 0}`;
		lines.push(
			`reconcile ${step.name.padEnd(18)} ${step.apply ? 'APPLY  ' : 'DRY-RUN'} ${verdict}`,
		);
	}
	lines.push(...heldLines(report.reconcile?.held ?? []));
	if (report.reconcile !== null && report.reconcile.failed.length > 0)
		lines.push(`reconcile steps that threw: ${report.reconcile.failed.join(', ')}`);
	lines.push(`journal: ${report.journal_path}`);
	// RCX-222: the documented order stops the watchdog TIMER too; a stopped timer stays
	// off until the next boot, and without it a failed code update is never rolled back
	lines.push(
		`start the engine AND its watchdog timer again: systemctl start ${RESTART_UNITS.join(' ')} (a hand-made single-unit host: ${RESTART_UNITS.map((u) => u.replace('@<i>', '')).join(' ')})`,
	);
	if (report.maintenance_mode_stamped)
		lines.push(
			'maintenance mode is ON (ts_state.json) — lift it from the maintenance area once the report is read',
		);
	return lines;
}
