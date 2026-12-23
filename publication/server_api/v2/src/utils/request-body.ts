/**
 * The ONE read of a request body (POST /batch, POST /mcp): bounded in size and in time, both
 * answered as a problem.
 *
 * MAX_BODY_SIZE is refused HERE and not by `Bun.serve`: the server's own refusal is a bare 413
 * outside the handler, with no problem body and no CORS headers, so a browser page saw only a
 * network error (RDA-825). The server keeps a higher limit as the backstop that bounds what an
 * unread body can hold in memory; past that one the answer is still the bare 413.
 */

import { config } from '../config';
import { RequestTooLargeError, TimeoutError } from '../errors';
import { untilRequestDeadline } from '../security/request-deadline';

/** `Bun.serve`'s `maxRequestBodySize`, in units of MAX_BODY_SIZE (1 MiB at the default). */
const BACKSTOP_FACTOR = 16;

export function serverBodyLimit(maxBodySize: number): number {
	return maxBodySize * BACKSTOP_FACTOR;
}

/** What the read needs of a Request (a clone is typed by the runtime's fetch, not by Bun). */
interface BodySource {
	readonly headers: { get(name: string): string | null };
	arrayBuffer(): Promise<ArrayBuffer>;
}

export async function readBodyText(req: BodySource): Promise<string> {
	// Declared too large: refused before it is read.
	assertBodySize(Number(req.headers.get('content-length') ?? 0));
	const bytes = await untilRequestDeadline(req.arrayBuffer(), () => {
		throw new TimeoutError();
	});
	assertBodySize(bytes.byteLength);
	return new TextDecoder().decode(bytes);
}

function assertBodySize(size: number): void {
	if (size > config.MAX_BODY_SIZE) throw new RequestTooLargeError(config.MAX_BODY_SIZE);
}
