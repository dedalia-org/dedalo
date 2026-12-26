/**
 * tool_time_machine server module — restore earlier component values.
 *
 * apply_value: WRITE. Requires level >= 2 on the target (section_tipo + tipo)
 *   AND the target record inside the caller's projects scope — the declarative
 *   'tipo' gate covers only the schema pair, so the handler adds the SEC-024
 *   §9.4 per-record assertion itself.
 * bulk_revert_process: GLOBAL ADMIN (owner ruling D5, RCX-300). Undo a whole bulk_process_id
 *   run (each unit re-gated on BOTH the schema pairs and record scope) from
 *   its undo log — exactly for a run's BEFORE/AFTER pairs, by inference for a
 *   run made before the undo log — under a fresh bulk id whose own undo log
 *   makes the revert exactly revertible (bulk_revert.ts). Refused while the
 *   run is still executing (tool.bulk_run_live).
 *
 * Both write doors restore the DATAFRAME half of a paired component
 * (dataframe_restore.ts) — a restore that touched only the main column left
 * orphan frames behind
 * (WC-2026-08-09-time-machine-restore-replays-paired-dataframe-frames) — and
 * write through the record-write chokepoint, whose obligation ledger fires the
 * observer cascade post-commit for every restore and undelete
 * (WC-2026-09-30-record-write-obligation-ledger).
 * isAvailable: hidden on a DERIVED component (component_relation_children, as PHP
 * is_available, and every other one): it stores no value, so apply_value refuses it.
 */

import { isDerivedModel } from '../../../src/core/components/registry.ts';
import type { ToolServerModule } from '../../../src/core/tools/module.ts';
import { toolTimeMachineBulkRevert } from './bulk_revert.ts';
import { toolTimeMachineApplyValue } from './tool_time_machine.ts';

export const tool: ToolServerModule = {
	name: 'tool_time_machine',
	apiActions: {
		// `undelete`: the record of a whole-record row may be gone; the handler judges its
		// scope on the restored row (restoreJudgedUndelete).
		apply_value: {
			permission: 'tipo',
			minLevel: 2,
			undelete: true,
			handler: toolTimeMachineApplyValue,
		},
		// Owner ruling D5 (RCX-300): administrator-only, as the manual says. The
		// run is the target — no section a client names; the handler asserts the
		// flag again and judges every unit against the record write door.
		bulk_revert_process: { permission: 'global_admin', handler: toolTimeMachineBulkRevert },
	},
	isAvailable: (context) => !isDerivedModel(context.callerModel),
};
