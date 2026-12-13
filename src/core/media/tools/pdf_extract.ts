/**
 * tool_pdf_extractor core (PHP tool_pdf_extractor::get_pdf_data → component_pdf
 * ::get_text_from_pdf). Reads the default-quality PDF and extracts text or html
 * for a page range. Read-only.
 *
 * `extractPdfFileText` is the shared extraction core: the upload transcription
 * (ingest/pdf_transcription.ts) extracts through it too — one recipe, not two.
 */

import { existsSync } from 'node:fs';
import type { MediaTypeSpec } from '../../concepts/media.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { extractText, type PdfExtractOptions } from '../engine/pdf.ts';
import { buildMediaLocation, type MediaIdentity, type MediaPathOptions } from '../path.ts';

export interface PdfExtractCoreOptions {
	method: 'text' | 'html';
	pageIn?: number | null;
	pageOut?: number | null;
}

/** Extract text/html from the record's default-quality PDF. Throws when absent. */
export async function extractPdfCore(
	spec: MediaTypeSpec,
	identity: MediaIdentity,
	pathOpts: MediaPathOptions,
	options: PdfExtractCoreOptions,
): Promise<string> {
	const source = buildMediaLocation(
		spec,
		identity,
		spec.defaultQuality,
		'pdf',
		pathOpts,
	).absolutePath;
	if (!existsSync(source)) {
		throw new DedaloError('media.file_not_found', {
			message: 'pdf extractor: default-quality PDF not found',
			publicMessage: 'pdf extractor: default-quality PDF not found',
		});
	}
	return await extractPdfFileText(source, {
		method: options.method,
		pageIn: options.pageIn ?? null,
		pageOut: options.pageOut ?? null,
	});
}

/**
 * Extract text/html from ONE PDF file — the one recipe of every engine PDF
 * extraction (tool_pdf_extractor above, and the upload / regenerate
 * transcription, media/ingest/pdf_transcription.ts). The text arrives on the
 * extractor's stdout, bounded by `DEDALO_PDF_TEXT_MAX_BYTES` at the spawn door
 * (engine/pdf.ts extractText, RCX-092): no temp file exists to pre-place a
 * symlink at (UPLOAD-TRAV-01) or to fill the system tmp with a gigabyte of text.
 */
export async function extractPdfFileText(
	source: string,
	options: PdfExtractOptions,
): Promise<string> {
	return await extractText(source, options);
}
