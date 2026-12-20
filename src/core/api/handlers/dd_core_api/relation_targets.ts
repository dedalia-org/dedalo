/**
 * dd_core_api::relation_targets — the action handler, registered in the dd_core_api
 * table (../dd_core_api.ts) that dispatch.ts's ACTION_REGISTRY carries (plan
 * Q3.7: one module per action, moved verbatim out of the coreApiActions
 * literal — the table holds nothing but these modules' handlers;
 * core_api_action_modules_tripwire). Helpers only this action uses live here;
 * the read gates shared with other actions live in ../core_read_gates.ts.
 */

import type { ActionHandler } from '../../handler_context.ts';
import { relationTargetsAction as relationTargetsDoor } from '../relation_targets.ts';

// The "Open relationships" census (TS-only, WC-2026-10-30-search-referenced-by-leaf):
// target sections of a source set + exact totals. Read-only; the strict
// envelope, the source read gate and the labels live in handlers/relation_targets.ts.
export const relationTargetsAction: ActionHandler = (rqo, context) =>
	relationTargetsDoor(rqo, context);
