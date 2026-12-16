/**
 * tool_export's ACTIVITY ROWS — every time export data leaves the server it is
 * audited as dd42 'DOWNLOAD' (code 10, the v5 event reinstated for exports,
 * owner decision 2026-12-10). Two doors move data out, so two emitters:
 *   - get_export_grid   the synchronous stream (tool_export.ts), once the gates passed;
 *   - the artifact route  every built-file download (download.ts), once served.
 * Building, previewing, listing or deleting a job writes no row: nothing left.
 *
 * WHAT IS AUDITED IS WHAT RAN (RCZ-041 / RCZ-116), never a caller label:
 *   - WHERE = each section the export READ RECORDS FROM — the SQO's target
 *     sections (the engine's Gate A set; `options.section_tipo` only when the
 *     request carries no SQO, the engine's own default). `options.section_tipo`
 *     is the caller's label: the module gate reads it, the engine does not — a
 *     label of 'dd655' (granted to every user, and excluded from the activity
 *     log) left an export of any readable section unaudited. One row per section.
 *   - `data_format` = the format the run used (exportRunShape), never the raw option.
 */

/** One DOWNLOAD row per section the export read (`sections` — tool_export.ts exportedRecordSections). */
export async function logExportActivity(
	userId: number,
	clientIp: string | undefined,
	sections: readonly string[],
	data: Record<string, unknown>,
): Promise<void> {
	const { logActivity, hostFromClientIp } = await import(
		'../../../src/core/api/handlers/activity_log.ts'
	);
	const host = hostFromClientIp(clientIp);
	for (const sectionTipo of sections) {
		await logActivity({
			what: 'DOWNLOAD',
			tipo: sectionTipo,
			userId,
			host,
			data: { ...data, section_tipo: sectionTipo },
		});
	}
}
