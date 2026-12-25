/**
 * A peer whose answer does not end (RDA-1561): a stand-in server's body that goes on far
 * past any ceiling a status reader may have, and counts what really left it. "Endless" is
 * finite on purpose: a reader WITHOUT a ceiling must end red, not take the machine down.
 */

const CHUNK = new Uint8Array(64 * 1024).fill(32);

/** What the whole body would weigh: far past the 1 MiB the status readers accept. */
export const ENDLESS_BYTES = 64 * 1024 * 1024;

export function endlessBody(): { body: ReadableStream<Uint8Array>; sentBytes: () => number } {
	let sent = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (sent >= ENDLESS_BYTES) return controller.close();
			sent += CHUNK.byteLength;
			controller.enqueue(CHUNK);
		},
	});
	return { body, sentBytes: () => sent };
}
