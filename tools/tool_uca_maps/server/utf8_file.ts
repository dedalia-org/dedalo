/**
 * utf8_file — a file read as UTF-8, strictly: a byte that is not UTF-8 answers
 * null, where `Bun.file().text()` would turn it into U+FFFD without a word. For
 * text whose encoding the tool controls; one whose encoding it does not is
 * decoded by core's `decodeIngestBytes` (convert or refuse).
 */

/** The file's text, or null when it is not UTF-8. A failed read throws its own error. */
export async function readUtf8File(path: string): Promise<string | null> {
	return decodeUtf8(await Bun.file(path).bytes());
}

/** `bytes` as text, or null when they are not UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string | null {
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}
