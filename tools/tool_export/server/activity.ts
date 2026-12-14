/**
 * tool_export's ACTIVITY ROWS — every time export data leaves the server it is
 * audited as dd42 'DOWNLOAD' (code 10, the v5 event reinstated for exports,
 * owner decision 2026-12-10). Two doors move data out, so two emitters:
 *   - get_export_grid   the synchronous stream (tool_export.ts), once the gates passed;
 *   - the artifact route  every built-file download (download.ts), once served.
 * Building, previewing, listing or deleting a job writes no row: nothing left.
 * WHERE = the exported section (activitySectionOf reads data.section_tipo).
 */

export async function logExportActivity(
	userId: number,
	clientIp: string | undefined,
	sectionTipo: string,
	data: Record<string, unknown>,
): Promise<void> {
	const { logActivity, hostFromClientIp } = await import(
		'../../../src/core/api/handlers/activity_log.ts'
	);
	await logActivity({
		what: 'DOWNLOAD',
		tipo: sectionTipo,
		userId,
		host: hostFromClientIp(clientIp),
		data: { ...data, section_tipo: sectionTipo },
	});
}
