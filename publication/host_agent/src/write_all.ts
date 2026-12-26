/**
 * THE ONE WAY THIS PACKAGE WRITES THROUGH A DESCRIPTOR, synchronously (RDA-572).
 *
 * write(2) on a regular file may return a SHORT count: a filling disk answers part of the write, and
 * the ENOSPC only comes on the NEXT call. A writeSync whose count is dropped therefore reports a
 * truncated file as written — then fsyncs it, renames it into place, and (the audit trail) removes
 * the only whole copy. So a short write is continued, never dropped; the error the continuation meets
 * is thrown to the caller; a call that writes nothing is refused, never spun on.
 *
 * Held by a census (tests/write_all.test.ts): no other module under src/ calls writeSync.
 *
 * PURE node: builtins, zero-dependency: it is part of every closure root copies.
 */
import { writeSync } from 'node:fs';

/** Write EVERY byte of `data` (a string as UTF-8) at the descriptor's position, or throw. */
export function writeAllSync(fd: number, data: Uint8Array | string): void {
	const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
	let offset = 0;
	while (offset < bytes.length) {
		const written = writeSync(fd, bytes, offset, bytes.length - offset);
		if (written <= 0) {
			throw new Error(`write made no progress at byte ${offset} of ${bytes.length}: refusing to leave a short file`);
		}
		offset += written;
	}
}
