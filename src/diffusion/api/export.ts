/**
 * The EXPORT facade — what a peer of diffusion (tool_export's server, today)
 * may import from the unified export engine (src/diffusion/export/). Callers
 * outside src/diffusion reach the engine through this file only
 * (boundary_seam_tripwire: tools/ and non-diffusion src/ alike), so the
 * engine's module layout stays the engine's to change.
 */

export type {
	ExportDeclaration,
	ExportDeclarationGateOptions,
	ExportExternalDegradation,
	ExportExternalDegradedCell,
	ExportExternalDegradedState,
	ExportFrameColumns,
	ExportGridContext,
	ExportGridRunOptions,
	ExportRowMediaAddress,
	OpenedExportGrid,
	RowLineWithMedia,
} from '../export/index.ts';
export {
	assertExportColumns,
	assertExportDeclarationReadable,
	EXPORT_ROW_MEDIA,
	exportGridUnified,
	exportPathMayReachMedia,
	exportRunShape,
	openExportGrid,
	parseRowMediaAddress,
	rowMediaOf,
} from '../export/index.ts';
