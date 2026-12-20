/**
 * THE WEIGHT OF AN MCP SAVE (RCZ-058, class K1: "every fan-out over request
 * input charges the budget BEFORE the work" — core/api/request_budget.ts).
 *
 * A tool's arguments never pass the human save door's own charge
 * (dd_core_api/save.ts chargeChangedData), and a tool that fills SEVERAL fields runs
 * one save per field in one transaction: every save writes the record row again,
 * with all that the earlier ones put in it, plus a Time Machine row. So the i-th
 * save is charged the bytes of the first i fills, not its own alone — N fills of
 * one field's size cost N² and are charged N².
 *
 * The rate is the engine's one bytes-per-unit number
 * (SERVER_REQUEST_EMIT_BYTES_PER_UNIT): a byte the caller makes the engine write
 * weighs what a byte it makes the engine send does. No new key.
 */

import { chargeRequestBudget } from '../../core/api/request_budget.ts';
import { emissionBytesPerUnit, estimatedJsonBytes } from '../../core/resolve/emission_budget.ts';

/**
 * Charge the saves about to run in one go, `saves[i]` being the values the i-th
 * one writes. Call it before the first of them (and before any transaction).
 */
export function chargeSaves(saves: readonly (readonly unknown[])[]): void {
	const perUnit = emissionBytesPerUnit();
	let rowBytes = 0;
	for (const values of saves) {
		rowBytes += estimatedJsonBytes(values);
		chargeRequestBudget(Math.max(1, Math.ceil(rowBytes / perUnit)), 'mcp.save_weight');
	}
}
