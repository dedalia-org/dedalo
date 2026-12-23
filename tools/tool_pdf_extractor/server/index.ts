/**
 * tool_pdf_extractor server module — extract text/html from a record's PDF.
 *
 * Read-only. The declarative 'record' gate asserts level>=1 on the SECTION plus
 * the caller's per-record projects scope; PHP asserts on the (section_tipo,
 * component_tipo) PAIR instead (assert_tipo_permission(…, 1)), which a
 * section-level check does not imply when the component carries its own dd774
 * grant. Both halves are enforced here — the declarative gate for the record,
 * the handler for the component pair.
 *
 * The answer is `{value, render_class}` (pdf_payload.ts — CLIENT-2, 2026-10-11;
 * engineering/wire_contract/WC-2026-10-11-pdf-extractor-render-class.md).
 */

import { DedaloError, ok } from '../../../src/core/errors/index.ts';
import { resolveMediaToolContext } from '../../../src/core/media/tool_support.ts';
import { extractPdfCore } from '../../../src/core/media/tools/pdf_extract.ts';
import { getPermissions } from '../../../src/core/security/permissions.ts';
import {
	type ToolActionContext,
	type ToolResponse,
	type ToolServerModule,
	toolRequestId,
	whileCallerWaits,
} from '../../../src/core/tools/module.ts';
import { answerPdfPayload, pdfPayloadRequest } from './pdf_payload.ts';

function readOptionString(options: Record<string, unknown>, ...keys: string[]): string {
	for (const key of keys) {
		const value = options[key];
		if (value !== undefined && value !== null) return String(value);
	}
	return '';
}

async function assertPdfComponentReadPermission(ctx: ToolActionContext): Promise<void> {
	// PHP assert_tipo_permission(section_tipo, component_tipo, 1).
	const componentTipo = readOptionString(ctx.options, 'tipo', 'component_tipo');
	const sectionTipo = readOptionString(ctx.options, 'section_tipo');
	if (
		componentTipo === '' ||
		sectionTipo === '' ||
		(await getPermissions(ctx.principal, sectionTipo, componentTipo)) < 1
	) {
		throw new DedaloError('perm.denied', {
			coordinates: { tool: 'tool_pdf_extractor', section_tipo: sectionTipo, tipo: componentTipo },
		});
	}
}

/**
 * The spellings of "no restriction" on a page bound: absent/`null`, the `false` the
 * client seeds and writes for a blank input (its documented contract), and `''`.
 */
const NO_PAGE_BOUND: ReadonlySet<unknown> = new Set([undefined, null, false, '']);

function parsePositivePageOption(raw: unknown, field: 'page_in' | 'page_out'): number | null {
	if (NO_PAGE_BOUND.has(raw)) return null;
	const page = Number(raw);
	// SEC7-153: validate page_in/page_out as positive integers before passing to Poppler.
	if (!Number.isInteger(page) || page < 1) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: `${field} must be a positive integer`,
		});
	}
	return page;
}

async function getPdfData(ctx: ToolActionContext): Promise<ToolResponse> {
	// method allowlist + offset, refused before any permission or filesystem work.
	const request = pdfPayloadRequest(ctx.options);
	await assertPdfComponentReadPermission(ctx);
	const { spec, identity, pathOpts } = await resolveMediaToolContext(ctx.options);
	if (spec.model !== 'component_pdf') {
		throw new DedaloError('tool.unsupported_target', {
			publicMessage: 'The PDF extractor is pdf-only',
			coordinates: { model: spec.model },
		});
	}
	const pageIn = parsePositivePageOption(ctx.options.page_in, 'page_in');
	const pageOut = parsePositivePageOption(ctx.options.page_out, 'page_out');
	const text = await whileCallerWaits(ctx, () =>
		extractPdfCore(spec, identity, pathOpts, { method: request.method, pageIn, pageOut }),
	);
	// {value, render_class}: the text method verbatim, the html method shaped
	// and sanitized here (pdf_payload.ts). Nothing is entity-encoded and the
	// client re-parses nothing — it renders by the class this answer names.
	return ok(answerPdfPayload(text, request), { requestId: toolRequestId(ctx) });
}

export const tool: ToolServerModule = {
	name: 'tool_pdf_extractor',
	apiActions: {
		get_pdf_data: { permission: 'record_tipo', minLevel: 1, handler: getPdfData },
	},
};
