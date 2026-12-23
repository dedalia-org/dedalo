/**
 * CSV parse worker (audit S3-42): parseCsv/analyzeCsv are CPU-bound and were
 * running ON the serving event loop — opening the import tool re-parsed AND
 * re-scanned EVERY csv synchronously, stalling all users' requests/SSE for
 * seconds on large files. This worker runs the identical pure code off-loop.
 *
 * Two modes:
 *  - analyze: return only the get_csv_files summary (header + counts + bounded
 *    preview + malformed-JSON rows). The full row set never crosses the thread
 *    boundary, so the structured clone stays tiny.
 *  - default (parse): return the full parsed rows — import_files needs them.
 *
 * The text is bounded before it gets here: the read door refuses a file over
 * CSV_INGEST_MAX_BYTES (bytes on disk) before buffering it (T1-S18).
 */

import { isDedaloError } from '../../../src/core/errors/index.ts';
import {
	type ImportCeilingLimits,
	openImportCeiling,
} from '../../../src/core/tools/import_ceiling.ts';
import { analyzeCsv, parseCsvDetailed } from '../../../src/core/tools/import_csv.ts';

declare let self: Worker;

self.onmessage = (event: MessageEvent) => {
	const { text, delimiter, analyze, limits, label, keepRows, sampleRoom } = event.data as {
		text: string;
		delimiter?: string;
		analyze?: boolean;
		/** The most characters of each sample of an analysis (absent: SAMPLE_MAX_CHARS). */
		sampleRoom?: number;
		/** Keep only this many rows (the header included) — every row is still read and judged. */
		keepRows?: number;
		/** THE IMPORT CEILING the parse charges (the main thread's configured bounds). */
		limits: ImportCeilingLimits;
		label: string;
	};
	const ceiling = openImportCeiling(limits);
	try {
		if (analyze === true) {
			postMessage({ analysis: analyzeCsv(text, delimiter, ceiling, label, sampleRoom) });
		} else {
			// The full parse RESULT, not just the rows: the ingest door refuses a file
			// whose enclosure never closes (DATA-04), and that diagnostic exists only
			// inside the parse — recomputing it on the main thread would put the whole
			// CPU-bound parse back on the serving loop, which is what this worker exists
			// to prevent (audit S3-42).
			postMessage({ result: parseCsvDetailed(text, delimiter, ceiling, label, { keepRows }) });
		}
	} catch (error) {
		// The failure crosses the thread boundary: the main thread re-raises it.
		return postMessage(workerFailure(error));
	}
};

/**
 * A worker failure as its reply. A typed refusal with an operator sentence (the
 * import ceiling) crosses AS a refusal — the main thread re-raises it typed, so the
 * operator reads the sentence, never an engine-fault message. An engine fault
 * crosses AS THE ERROR VALUE (structured clone keeps its name, message and stack),
 * never as text the worker made of it (P2-23): the request's one catch logs it while
 * the wire answers the registered body.
 */
function workerFailure(error: unknown): { refusal: string } | { error: unknown } {
	return isDedaloError(error) && error.publicMessage !== undefined
		? { refusal: error.publicMessage }
		: { error };
}
