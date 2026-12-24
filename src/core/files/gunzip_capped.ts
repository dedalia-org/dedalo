/**
 * THE ONE stream-gunzip to a file, under byte and ratio ceilings (zip-bomb guard,
 * WC-023 D6). A node-only leaf: the ontology packages, the installer's archives and the
 * GeoIP download each bring their OWN ceilings and share this body.
 *
 * It was two bodies, and the hardening of one never reached the other (RDA-326): a write
 * stream with no 'error' listener turns its first I/O failure — a full disk, a folder that
 * is gone — into an UNCAUGHT exception, and the whole server exits. Gate: every
 * `createWriteStream` under src/ and tools/ carries a listener or rides `pipeline`
 * (test/unit/ontology_ingest.test.ts).
 */

import { createReadStream, createWriteStream, rmSync, statSync } from 'node:fs';
import { createGunzip } from 'node:zlib';

export type FileSink = ReturnType<typeof createWriteStream>;

/** The ceilings of one caller. The ratio is judged only above `ratioFloorBytes` compressed. */
export interface GunzipLimits {
	maxBytes: number;
	maxRatio: number;
	ratioFloorBytes: number;
}

/** What an output of `out` bytes from `compressed` ones breaks, as an Error, or null. */
function limitBroken(out: number, compressed: number, limits: GunzipLimits): Error | null {
	if (out > limits.maxBytes) {
		return new Error(`decompressed output exceeds ${limits.maxBytes} bytes`);
	}
	if (compressed > limits.ratioFloorBytes && out / compressed > limits.maxRatio) {
		return new Error(`decompression ratio exceeds ${limits.maxRatio}x (zip bomb?)`);
	}
	return null;
}

/**
 * End (or, after a failure, settle) a file write stream and wait until its fd is
 * closed — also when it already closed, where a bare `once('close')` would wait forever.
 */
export async function closeSink(sink: FileSink): Promise<void> {
	if (sink.closed) return;
	await new Promise<void>((closed) => {
		sink.once('close', () => closed());
		// An ended or destroyed stream closes on its own; only a live one is ended.
		if (!sink.destroyed && !sink.writableEnded) sink.end();
	});
}

/**
 * Decompress `srcPath` into `sink`; the byte count handed to it, or the first failure of
 * either stream. The last writes may still be pending: {@link settledOnDisk} judges them.
 */
async function gunzipInto(srcPath: string, sink: FileSink, limits: GunzipLimits): Promise<number> {
	const compressed = statSync(srcPath).size;
	const source = createReadStream(srcPath);
	const gunzip = createGunzip();
	let out = 0;
	await new Promise<void>((resolveDone, reject) => {
		gunzip.on('data', (chunk: Buffer) => {
			out += chunk.byteLength;
			const broken = limitBroken(out, compressed, limits);
			if (broken !== null) {
				gunzip.destroy(broken);
				return;
			}
			if (!sink.write(chunk)) {
				gunzip.pause();
				sink.once('drain', () => gunzip.resume());
			}
		});
		source.on('error', (error) => gunzip.destroy(error));
		gunzip.on('close', () => source.destroy());
		gunzip.on('error', reject);
		sink.on('error', (error) => {
			gunzip.destroy();
			reject(error);
		});
		gunzip.on('end', () => resolveDone());
		source.pipe(gunzip);
	});
	return out;
}

/**
 * End the sink and answer only once its LAST write is known to be on disk. `end`'s own
 * callback runs before the stream emits 'error', so a disk that filled on the last write
 * read as a success, and an empty file as a valid empty export (RDA-1683).
 */
async function settledOnDisk(sink: FileSink, destPath: string, written: number): Promise<number> {
	await closeSink(sink);
	const failure = sink.errored ?? shortOnDisk(statSync(destPath).size, written);
	if (failure !== null) throw failure;
	return written;
}

/** What a file of `size` bytes breaks when `written` were handed to it, as an Error, or null. */
function shortOnDisk(size: number, written: number): Error | null {
	return size === written
		? null
		: new Error(`decompressed file is ${size} bytes on disk, expected ${written}`);
}

/** Stream-gunzip `srcPath` to `destPath`. Throws on a ceiling, a zlib or an I/O error; the partial file is removed. */
export async function gunzipCapped(
	srcPath: string,
	destPath: string,
	limits: GunzipLimits,
): Promise<number> {
	const sink = createWriteStream(destPath);
	try {
		return await settledOnDisk(sink, destPath, await gunzipInto(srcPath, sink, limits));
	} catch (error) {
		// `createWriteStream` opens the fd ASYNCHRONOUSLY. On a fast failure (a non-gzip
		// body errors on the first chunk) that open is still pending here, so a bare rmSync
		// deletes nothing and the open then RE-CREATES the file — measured at 27-45% of
		// failures. Wait for 'close', which fires only after the pending open has resolved.
		sink.destroy();
		await closeSink(sink);
		rmSync(destPath, { force: true });
		throw error;
	}
}
