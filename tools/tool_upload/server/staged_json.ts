/**
 * The component_json upload read door (RCD-16): a staged .json is parsed into ONE
 * component value, so it is read under a JSON ceiling — never the 2 GiB upload
 * ceiling (DEDALO_UPLOAD_MAX_SIZE_BYTES), which exists for video masters.
 *
 * A parse holds the bytes, the decoded string and the object graph at once
 * (several times the file), and the result lands in one matrix row's jsonb, which
 * every read of that record carries. 64 MB is the same class as the CSV ingest
 * ceiling (CSV_INGEST_MAX_BYTES, DOS-04): far above any real structured value,
 * far below a size that stalls the shared server.
 */

import { open, stat } from 'node:fs/promises';
import { DedaloError } from '../../../src/core/errors/index.ts';
import {
	importCeilingLimits,
	openImportCeiling,
	weighJsonArray,
} from '../../../src/core/tools/import_ceiling.ts';

/** The component_json upload ceiling, in BYTES on disk. */
export const JSON_UPLOAD_MAX_BYTES = 64 * 1024 * 1024;

function tooLarge(label: string, size: number, maxBytes: number): DedaloError {
	const limit =
		maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / 1024 / 1024)} MB` : `${maxBytes} bytes`;
	const sentence = `${label}: the file is too large for this field (${size} bytes; the limit is ${limit}).`;
	// Public: the user's own file name, its size and the limit — no path.
	return new DedaloError('media.too_large', {
		message: sentence,
		publicMessage: sentence,
		coordinates: { size, max: maxBytes },
	});
}

function notJson(label: string): DedaloError {
	const reason = `${label}: the content is not valid UTF-8 JSON`;
	return new DedaloError('media.upload_rejected', { message: reason, publicMessage: reason });
}

/**
 * Read at most `maxBytes` of the open file. The size is re-taken from the OPEN
 * descriptor and the read asks for one byte more, so a file that grew past the
 * bound after the path stat is refused instead of buffered.
 */
async function readBounded(path: string, label: string, maxBytes: number): Promise<Uint8Array> {
	const handle = await open(path, 'r');
	try {
		const { size } = await handle.stat();
		if (size > maxBytes) throw tooLarge(label, size, maxBytes);
		const buffer = new Uint8Array(size + 1);
		let read = 0;
		while (read < buffer.length) {
			const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
			if (bytesRead === 0) break;
			read += bytesRead;
		}
		if (read > size) throw tooLarge(label, (await handle.stat()).size, maxBytes);
		return buffer.subarray(0, read);
	} finally {
		await handle.close();
	}
}

/**
 * The parsed value of a staged .json, refused as `media.too_large` above
 * `maxBytes` BEFORE the file is opened (a path stat), and as
 * `media.upload_rejected` when it is not strict UTF-8 JSON (RFC 8259).
 */
export async function readStagedJsonValue(
	path: string,
	label: string,
	maxBytes: number = JSON_UPLOAD_MAX_BYTES,
	maxValues: number = importCeilingLimits().maxUnits,
): Promise<unknown> {
	const { size } = await stat(path);
	if (size > maxBytes) throw tooLarge(label, size, maxBytes);
	const bytes = await readBounded(path, label, maxBytes);
	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		throw notJson(label);
	}
	// Bytes do not bound the parse: 64 MB of `[{},{},…]` is ~21M values and
	// ~1.6 GB of heap. The text is WEIGHED first (one linear scan, nothing
	// allocated per value) against the import ceiling's values bound —
	// `request.invalid_data` naming DEDALO_IMPORT_MAX_UNITS (review 2026-12-13,
	// the RCY-017 class at the component_json upload door).
	weighJsonArray(
		text,
		openImportCeiling({ maxRecords: Number.MAX_SAFE_INTEGER, maxUnits: maxValues }),
		label,
	);
	try {
		return JSON.parse(text);
	} catch {
		throw notJson(label);
	}
}
