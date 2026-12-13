/**
 * tool_tc core (PHP tool_tc::change_all_timecodes → replace_tc_codes).
 *
 * Offsets every `[TC_HH:MM:SS.mmm_TC]` mark in a transcription text by a signed
 * number of seconds, clamped at zero. ONE regex pass over the original text: each
 * mark is rewritten from its own value, so marks in any order stay distinct (PHP's
 * array_reverse sequence was collision-free only for ascending marks — RCY-118).
 * Pure text transform — no media I/O. Reuses the shared TR mark helpers (tr_marks.ts).
 */

import { secondsToTc, TC_PATTERN, tcToSeconds } from '../../resolve/tr_marks.ts';

/**
 * Replace every TC mark's timecode by `offsetSeconds`. Returns the rewritten
 * text and the {oldTc → newTc} map actually applied. On any parse failure the
 * original text is returned unchanged (PHP defensive contract).
 */
export function replaceTimecodes(
	rawText: string,
	offsetSeconds: number,
): { text: string; changes: Record<string, string> } {
	if (typeof rawText !== 'string' || rawText === '' || !Number.isFinite(offsetSeconds)) {
		return { text: rawText, changes: {} };
	}
	try {
		// Collect the inner timecodes in document order.
		const inner: string[] = [];
		for (const match of rawText.matchAll(TC_PATTERN)) {
			inner.push(match[1] as string);
		}
		if (inner.length === 0) return { text: rawText, changes: {} };

		// Build old→new (dedup; clamp ≥ 0).
		const changes: Record<string, string> = {};
		for (const tc of inner) {
			if (tc in changes) continue;
			const seconds = Math.max(0, tcToSeconds(tc) + offsetSeconds);
			changes[tc] = secondsToTc(seconds);
		}

		// ONE pass over the ORIGINAL text (RCY-118/RCX-100): each mark is rewritten from
		// its own original value, exactly once — order-independent. A sequential global
		// replace re-matched marks an earlier rewrite produced, so marks out of document
		// time order (a real state: tagStatistics counts them as ar_tc_wrong) collapsed.
		const text = rawText.replace(TC_PATTERN, (mark, tc: string) => {
			const next = changes[tc];
			return next === undefined ? mark : `[TC_${next}_TC]`;
		});
		return { text, changes };
	} catch {
		return { text: rawText, changes: {} };
	}
}
