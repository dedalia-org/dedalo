import { basename, dirname, extname } from 'node:path';

/**
 * Where conform_headers keeps the pre-conform file of a tier: beside it, `<stem>_untouched.<ext>`
 * (media/engine/ffmpeg.ts conformHeader). It holds the whole recording at a served address, so
 * it goes wherever its tier's file goes (media/file_ops.ts recordMediaPaths, retireTierCompanions).
 */
export function untouchedPathOf(tierFile: string): string {
	const ext = extname(tierFile); // includes the leading dot, or ''
	return `${dirname(tierFile)}/${basename(tierFile, ext)}_untouched${ext}`;
}
