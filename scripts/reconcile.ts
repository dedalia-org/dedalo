/**
 * ============================================================================
 * RECONCILE — the ONE CLI door onto the reconcile registry
 * (src/core/reconcile/registry.ts, audit 2026-08-26 S-10).
 * ============================================================================
 *
 * Every cross-store reconcile the engine ships is a registered definition:
 * what it compares, how it is scheduled, and a run that REPORTS drift without
 * writing (the default) or REPAIRS it (--apply). This shell lists them and
 * runs one; the maintenance widget `reconcile_status` is the same door in the
 * browser, the `reconcile` gauge on /api/v1/counters the same verdicts from a
 * live server. The per-subsystem shells (scripts/observer_reconcile.ts,
 * scripts/media_repair_files_info.ts, rag_drain --reconcile) keep their
 * narrower flags and wrap the same definitions.
 *
 * USAGE:
 *
 *     bun scripts/reconcile.ts list [--json]
 *     bun scripts/reconcile.ts run <name> [--apply] [--scope a,b] [--json]
 *
 * Exit status: 0 = in sync (drift 0, or applied everything it found) and everything
 * was judged; 2 = drift reported and NOT repaired (dry run, or held units), or something
 * the run could not judge, printed as `NOT JUDGED OR REPAIRED: <what> <how many>`;
 * 1 = usage / the run threw.
 */

// Side-effect: registers the component-model lookup the ontology resolver
// requires (standalone scripts must do what the server entrypoint does).
import '../src/core/components/registry.ts';
import { foreignBackends } from '../src/core/area_maintenance/restore_door.ts';
import { dryRunAdvice } from '../src/core/area_maintenance/run_message.ts';
import { DedaloError } from '../src/core/errors/dedalo_error.ts';
import { connFromConfig } from '../src/core/install/pg_exec.ts';
import { registerAllReconciles } from '../src/core/reconcile/catalog.ts';
import {
	applyPolicyOf,
	applyPolicyReason,
	type ReconcileDefinition,
	type ReconcileReport,
	runReconcile,
	unjudgedNote,
} from '../src/core/reconcile/registry.ts';
import { SUPERUSER_ID } from '../src/core/security/permissions.ts';
import { registerCliWriteHooks } from './lib/cli_write_hooks.ts';

function usage(message?: string): never {
	if (message !== undefined) console.error(`error: ${message}\n`);
	console.error(
		[
			'usage:',
			'  bun scripts/reconcile.ts list [--json]',
			'  bun scripts/reconcile.ts run <name> [--apply] [--scope a,b] [--json]',
		].join('\n'),
	);
	process.exit(1);
}

function scheduleText(schedule: unknown): string {
	if (typeof schedule === 'object' && schedule !== null && 'everyMs' in schedule) {
		const { everyMs, atBoot } = schedule as { everyMs: number; atBoot?: boolean };
		const every = `every ${Math.round(Number(everyMs) / 60000)} min`;
		return atBoot === true ? `boot + ${every}` : every;
	}
	return String(schedule);
}

/** One listed definition, with the same `apply` / `apply_reason` the maintenance widget serves. */
function listedRow(d: ReconcileDefinition): Record<string, unknown> {
	return {
		name: d.name,
		stores: d.stores,
		description: d.description,
		scope_label: d.scopeLabel,
		schedule: d.schedule,
		auto_apply: d.autoApply?.reason ?? null,
		apply: applyPolicyOf(d),
		apply_reason: applyPolicyReason(d),
	};
}

/** The listing's line about who applies it: none when any global admin may. */
function applyLine(d: ReconcileDefinition): string | null {
	const policy = applyPolicyOf(d);
	if (policy === 'admin') return null;
	const who = policy === 'refused' ? 'not applied here' : 'root only in Maintenance';
	return `apply: ${who} (${applyPolicyReason(d)})`;
}

function printList(definitions: readonly ReconcileDefinition[]): void {
	for (const d of definitions) {
		console.log(
			`${d.name.padEnd(18)} ${scheduleText(d.schedule).padEnd(10)}${d.autoApply ? '(auto-apply) ' : ''}${d.stores[0]}  <->  ${d.stores[1]}`,
		);
		const notes = [
			d.description,
			d.scopeLabel === null ? null : `--scope: ${d.scopeLabel}`,
			applyLine(d),
		];
		for (const note of notes) if (note !== null) console.log(`${''.padEnd(18)} ${note}`);
	}
}

/** What a run left for the operator, after its counts and detail. */
function printOutcome(definition: ReconcileDefinition, apply: boolean, report: ReconcileReport) {
	if (report.deferred !== undefined)
		console.log(`\nDEFERRED: ${report.deferred.reason} — nothing applied. Re-run it.`);
	if (report.refused !== undefined)
		console.log(`\nREFUSED: ${report.refused.reason} — nothing applied.`);
	const unjudged = unjudgedNote(report);
	if (unjudged !== '') console.log(`\nNOT JUDGED OR REPAIRED: ${unjudged} — see the report above.`);
	if (apply || report.drift === 0) return;
	// This shell runs as root, so a root-only apply is offered here like any other.
	const policy = applyPolicyOf(definition) === 'refused' ? 'refused' : 'admin';
	const advice = dryRunAdvice(
		{ policy, policyReason: applyPolicyReason(definition) },
		'Re-run with --apply to repair.',
	);
	console.log(`\nDry run: nothing written. ${advice}`);
}

interface RunArgs {
	apply: boolean;
	json: boolean;
	scope?: string[];
}

/** `a,b` as entries, or null when any of them is blank or another flag. */
function scopeEntries(raw: string | undefined): string[] | null {
	const entries = (raw ?? '').split(',').map((entry) => entry.trim());
	return entries.every((entry) => entry !== '' && !entry.startsWith('--')) ? entries : null;
}

/**
 * PURE. The CLOSED argument list (RDA-1001): an argument nobody recognises (`--scop x`,
 * `--scope=x`), a repeated one or a blank scope (an unset shell variable) is refused before
 * anything is read — never dropped into a run over the whole installation.
 */
function parseArgs(argv: readonly string[]): RunArgs | { problem: string } {
	const seen = new Set<string>();
	let scope: string[] | null | undefined;
	for (let at = 0; at < argv.length; at++) {
		const arg = argv[at] as string;
		if (!['--apply', '--json', '--scope'].includes(arg))
			return { problem: `unknown argument '${arg}'` };
		if (seen.has(arg)) return { problem: `${arg} is given twice` };
		seen.add(arg);
		if (arg === '--scope') scope = scopeEntries(argv[++at]);
	}
	if (scope === null) return { problem: '--scope needs a value (a,b), none of them empty' };
	const base = { apply: seen.has('--apply'), json: seen.has('--json') };
	return scope === undefined ? base : { ...base, scope };
}

/** An apply the serving process must run is refused here while anyone else holds the database (RDA-1403). */
async function refuseUnderAServer(definition: ReconcileDefinition): Promise<void> {
	if (definition.applyInServer === undefined) return;
	const conn = connFromConfig();
	const backends = await foreignBackends(conn, 'postgres', conn.database);
	if (backends.length === 0) return;
	throw new DedaloError('recovery.writers_active', {
		message: `reconcile '${definition.name}': ${definition.applyInServer.reason}, and '${conn.database}' still has ${backends.length} connection(s). Apply it in Maintenance > Reconcile, or stop the service first; nothing was written`,
		coordinates: { reconcile: definition.name, backends: backends.length },
	});
}

async function main(argv: readonly string[]): Promise<number> {
	const command = argv[0];
	const args = parseArgs(argv.slice(command === 'run' ? 2 : 1));
	if ('problem' in args) usage(args.problem);
	const { json } = args;
	const definitions = await registerAllReconciles();

	if (command === 'list') {
		if (args.apply || args.scope !== undefined) usage('list takes only --json');
		if (json) console.log(JSON.stringify(definitions.map(listedRow), null, 2));
		else printList(definitions);
		return 0;
	}

	if (command !== 'run') usage(command === undefined ? undefined : `unknown command '${command}'`);
	const name = argv[1];
	if (name === undefined || name.startsWith('--')) usage('run needs a reconcile name');
	const definition = definitions.find((d) => d.name === name);
	if (definition === undefined) {
		usage(`unknown reconcile '${name}' (known: ${definitions.map((d) => d.name).join(', ')})`);
	}
	const { apply, scope } = args;
	if (apply) {
		// Before the hooks: they open connections of our own.
		await refuseUnderAServer(definition);
		await registerCliWriteHooks();
	}

	const { report, record } = await runReconcile(name, {
		apply,
		// The CLI runs as the install's OS owner — the superuser, named, not defaulted
		// (RCY-070: a writing apply is refused without an actor).
		actorUserId: SUPERUSER_ID,
		...(scope === undefined ? {} : { scope }),
	});
	if (json) {
		console.log(JSON.stringify({ record, report }, null, 2));
	} else {
		console.log(
			`${name}: ${apply ? 'APPLY' : 'DRY-RUN'} — drift ${report.drift}, applied ${report.applied} (${record.durationMs} ms)`,
		);
		console.log(JSON.stringify(report.detail, null, 2));
		printOutcome(definition, apply, report);
	}
	return report.applied >= report.drift && unjudgedNote(report) === '' ? 0 : 2;
}

/** For the gates (engineering/CONVENTIONS.md §3). */
export const __test = { main, parseArgs };

if (import.meta.main) {
	let status: number;
	try {
		status = await main(process.argv.slice(2));
	} catch (error) {
		console.error(error);
		status = 1;
	}
	process.exit(status);
}
