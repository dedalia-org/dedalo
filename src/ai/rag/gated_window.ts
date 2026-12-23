/**
 * GROWING-WINDOW RETRIEVAL (RDA-562). The project ACL and the egress filter cannot be
 * pushed into the vector store (it knows no principal), so they judge what a window of
 * nearest rows returned. One fixed window starved a caller whose projects are a small part
 * of a section: every row of it could belong to other projects, and the answer was "no
 * results" while readable matches stood just below. So the window grows until the caller
 * has what they asked for, the store has nothing more, or the row ceiling is reached; in
 * that last case the answer is reported PARTIAL, never passed off as complete.
 */

import { boundedRowLimit, GATED_WINDOW_GROWTH, VECTOR_QUERY_ROW_CEILING } from '../bounds.ts';
import type { Candidate } from './types.ts';

/** One window: the ranked candidates, and whether a wider one could add any. */
export interface CandidateWindow {
	candidates: Candidate[];
	exhausted: boolean;
}

/** What a retrieval says about its own answer, beside the hits (filled by the run). */
export interface RetrievalReport {
	/** The row ceiling was reached before the caller's limit: readable matches may be missing. */
	partial: boolean;
}

export interface GatedWindowInput {
	/** Rows the first window reads per leg. */
	firstWindow: number;
	/** Reads one window of the store: `window` rows per leg. */
	readWindow: (window: number) => Promise<CandidateWindow>;
	/** The gate over one window, in rank order: what the caller may see, up to their limit. */
	gate: (candidates: Candidate[]) => Promise<Candidate[]>;
	limit: number;
	report?: RetrievalReport;
}

/** The gated answer of the first window that settles it (header). */
export async function gatedWindow(input: GatedWindowInput): Promise<Candidate[]> {
	let window = boundedRowLimit(input.firstWindow);
	for (;;) {
		const { candidates, exhausted } = await input.readWindow(window);
		const admitted = await input.gate(candidates);
		if (admitted.length >= input.limit || exhausted) return admitted;
		if (window >= VECTOR_QUERY_ROW_CEILING) {
			if (input.report !== undefined) input.report.partial = true;
			return admitted;
		}
		window = Math.min(window * GATED_WINDOW_GROWTH, VECTOR_QUERY_ROW_CEILING);
	}
}
