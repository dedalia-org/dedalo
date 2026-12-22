/**
 * Pre-listen and post-listen boot checks and hygiene tasks moved out of
 * `src/server.ts startServer()` (Q4.4). Every task here is non-fatal: it logs
 * through the structured logger (`emit`) or `reportDegraded` and never blocks
 * the archive from serving.
 */

import { config } from '../../../config/config.ts';
import { reportDegraded } from '../../errors/swallow.ts';
import { emit } from '../../log/emit.ts';
import { publicOrigin, publicOriginIsLocal } from '../../resolve/public_origin.ts';

/**
 * An UPDATE SERVER must know its own public name. Both manifests hand OTHER machines
 * absolute urls built from `publicOrigin()` (DEDALO_PROTOCOL + DEDALO_HOST), and
 * the consumer then ORIGIN-PINS every download to the url it was configured with
 * (WC-023 D5). With DEDALO_HOST unset that origin falls back to `localhost`, so a
 * remote install is told to fetch the ontology or the release archive FROM ITSELF.
 * Loud line, not a refusal (same-machine dev masters depend on localhost).
 */
export function warnIfUpdateServerHasLocalOrigin(): void {
	if (!config.ontologyIo.isOntologyServer && !config.update.isCodeServer) return;
	if (!publicOriginIsLocal()) return;
	const roles = [
		config.ontologyIo.isOntologyServer ? 'IS_AN_ONTOLOGY_SERVER' : '',
		config.update.isCodeServer ? 'IS_A_CODE_SERVER' : '',
	]
		.filter((role) => role !== '')
		.join(' + ');
	emit({
		severity: 'warn',
		subsystem: 'boot',
		event: 'local_public_origin',
		fields: {
			roles,
			origin: publicOrigin(),
			hint: 'Set DEDALO_HOST to this server public name',
		},
	});
}

/**
 * Media job pfile reconcile + residue GC (audit S2-15/S3-46): flip stale
 * 'running' pfiles from previous process lives to 'interrupted' and prune
 * ancient terminal pfiles. Fire-and-forget — pure filesystem hygiene.
 * Caller skips in a smoke boot (the quarantine must not touch live pfiles).
 */
export function startMediaPfileReconcile(): void {
	// lazy:cold boot-only pfile hygiene runs once per process start
	void import('../../media/jobs.ts')
		.then(({ reconcileProcessFiles }) => {
			const { interrupted, pruned } = reconcileProcessFiles();
			if (interrupted.length > 0 || pruned > 0) {
				emit({
					severity: 'warn',
					subsystem: 'media_jobs',
					event: 'boot_reconcile',
					fields: { interrupted: interrupted.length, pruned },
				});
			}
		})
		.catch((error) => {
			reportDegraded('media_jobs', 'boot_reconcile', error);
		});
}

/**
 * MACHINE-NAME DERIVE (migration 0015, ontology_state.ts deriveUnderivedMachineNames):
 * rows from before the dd_ontology machine_name / use_machine_name columns read NULL
 * until their tld is re-derived. The boot that ran the schema re-derives them, detached
 * and non-fatal (a no-op once no NULL row is left).
 */
export function startOntologyMachineNameDerive(): void {
	// lazy:cold boot-only ontology machine-name backfill runs once after migrations
	void import('../../ontology/ontology_state.ts')
		.then(({ deriveUnderivedMachineNames }) => deriveUnderivedMachineNames())
		.then((outcome) => {
			for (const [tld, result] of Object.entries(outcome.rebuilt)) {
				if (result.ok) continue;
				emit({
					severity: 'error',
					subsystem: 'ontology_machine_names',
					event: 'rebuild_failed',
					fields: { tld, msg: result.msg, errors: result.errors.join(' | ') },
				});
			}
			for (const tld of outcome.fillFailed) {
				emit({
					severity: 'error',
					subsystem: 'ontology_machine_names',
					event: 'fill_failed',
					fields: { tld },
				});
			}
		})
		.catch((error) => {
			reportDegraded('ontology_machine_names', 'derive', error);
		});
}
