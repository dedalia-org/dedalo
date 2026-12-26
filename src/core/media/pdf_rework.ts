/**
 * THE WEB PDF THAT IS MORE THAN A COPY (RDA-383, RDA-706). The web version of a PDF is a
 * copy of the original — except after OCR, which writes its text layer there and nowhere
 * else (pdf_ocr.ts). Every door that puts the plain copy back over it says so with the one
 * sentence here: build version (tools/versions.ts) and the regeneration that deletes the
 * normalized files (repair.ts: Regenerate, Update cache). The file itself is in deleted/.
 */
import { stat } from 'node:fs/promises';
import { sha256File } from '../files/integrity.ts';

/** What the operator reads when a rebuild replaced a PDF that was more than a copy. */
export const REWORKED_PDF_REPLACED =
	'the previous PDF of this version was not a plain copy of the original (OCR adds a searchable text, for example); it was moved to the deleted files, and the new one has only what the original has. To search and select the text again, upload the document with OCR';

/** Whether a PDF is anything but the bytes of its original: equal size, then equal hash. */
export async function isReworkedPdf(pdf: string, original: string): Promise<boolean> {
	if ((await stat(pdf)).size !== (await stat(original)).size) return true;
	return (await sha256File(pdf)) !== (await sha256File(original));
}
