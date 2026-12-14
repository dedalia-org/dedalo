/**
 * THE AI WRITE AUDIT — one Activity row per successful MCP / agent write call
 * (2026-12-10). Every AI write surface (stdio MCP, the HTTP bridge, change-plan
 * apply — the agent loop is read-only) executes through registry.runTool: its ONE site.
 *
 * Before this, an AI edit left Time Machine rows but no Activity row: the human
 * SAVE row is written by the dd_core_api save handler, not by the write engine.
 *
 * ONE ROW PER CALL, never per component, and never the value: WHERE = the
 * component the tool resolved (its result's `tipo`; a `field` may be a label),
 * else the section; the payload names the tool, the record, the field as asked
 * and the resolved `tipo`. `via: 'mcp'` tells an AI write from
 * a human one. A result that wrote nothing (ok:false, unlinked:false, found
 * instead of created) writes no row — the spec's `wrote` decides.
 */

import { currentRequestContext } from '../../core/security/request_context.ts';
import type { ToolActivity } from './tool_spec.ts';

/** Input keys copied into the row as given (all scalar addresses; never `value`/`set`/`source`). */
const ADDRESS_KEYS = ['section_tipo', 'section_id', 'tipo', 'field', 'lang', 'action', 'mode'];

/**
 * Append the row. NEVER THROWS: it runs after the write committed, so a failure
 * here (the predicate, the import) must not turn an applied write into an error
 * envelope — an agent would retry it and write twice. Logged instead.
 */
export async function logToolActivity(
	tool: string,
	activity: ToolActivity,
	userId: number,
	input: unknown,
	result: unknown,
): Promise<void> {
	try {
		if (activity.wrote !== undefined && !activity.wrote(result)) return;
		const asked = (input ?? {}) as Record<string, unknown>;
		const answered = (result ?? {}) as { section_id?: unknown; tipo?: unknown };
		const data: Record<string, unknown> = { msg: 'AI tool write', via: 'mcp', tool };
		for (const key of ADDRESS_KEYS) {
			if (asked[key] !== undefined) data[key] = asked[key];
		}
		// The component the tool RESOLVED (a `field` may be a label) is the WHERE,
		// as on the human SAVE / UPLOAD COMPLETE rows; else the asked tipo; else the section.
		const tipo =
			typeof answered.tipo === 'string'
				? answered.tipo
				: typeof asked.tipo === 'string'
					? asked.tipo
					: undefined;
		if (tipo !== undefined) data.tipo = tipo;
		// find_or_create names no record: the one it created is in the result.
		if (data.section_id === undefined && answered.section_id !== undefined) {
			data.section_id = answered.section_id;
		}
		const sectionTipo = typeof data.section_tipo === 'string' ? data.section_tipo : '';
		const { logActivity, hostFromClientIp } = await import(
			'../../core/api/handlers/activity_log.ts'
		);
		await logActivity({
			what: activity.what,
			tipo: tipo ?? sectionTipo,
			userId,
			host: hostFromClientIp(currentRequestContext()?.clientIp),
			data,
		});
	} catch (error) {
		console.error(`[mcp activity] ${tool}: the Activity row was not written (swallowed):`, error);
	}
}
