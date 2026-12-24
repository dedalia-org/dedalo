/**
 * WHICH NUMBERS ARE ONE CANDIDATE in a corpus vote (RDA-1704).
 *
 * Two measurements within the criterion's tolerance are one candidate, by the matcher's own
 * difference rule (core/identify/match.ts). Rounded buckets are not that rule: at tolerance 1
 * they put 9.4 and 9.6 apart. And a group is not one value: it is led by a number some record
 * really holds — the one with the most vote weight within its tolerance, then the most of its
 * own, then the first seen — so what a proposal offers is always a recorded number.
 */

import { roundToOperands, toleranceOf } from '../../core/identify/criteria.ts';
import type { Criterion } from '../../core/identify/types.ts';

/** One distinct number, with the vote weight it holds itself. */
interface Candidate {
	value: number;
	own: number;
	seen: number;
}

/** The distinct numbers, ascending, each with its summed weight. */
function candidatesOf(votes: readonly { value: number; weight: number }[]): Candidate[] {
	const byValue = new Map<number, Candidate>();
	for (const { value, weight } of votes) {
		const known = byValue.get(value);
		if (known === undefined) byValue.set(value, { value, own: weight, seen: byValue.size });
		else known.own += weight;
	}
	return [...byValue.values()].sort((a, b) => a.value - b.value);
}

/** Each candidate's neighbourhood [first, last], as positions in the ascending list. */
function windowsOf(candidates: readonly Candidate[], tolerance: number): [number, number][] {
	const near = (a: number, b: number) =>
		roundToOperands(Math.abs(a - b), a, b, tolerance) <= tolerance;
	const windows: [number, number][] = [];
	let first = 0;
	let last = 0;
	for (const [position, { value }] of candidates.entries()) {
		while (!near((candidates[first] as Candidate).value, value)) first++;
		last = Math.max(last, position);
		while (last + 1 < candidates.length && near((candidates[last + 1] as Candidate).value, value)) {
			last++;
		}
		windows.push([first, last]);
	}
	return windows;
}

/** Every voted number → the number that leads its group. */
export function leadingNumbers(
	votes: readonly { value: number; weight: number }[],
	criterion: Pick<Criterion, 'tolerance'>,
): Map<number, number> {
	const candidates = candidatesOf(votes);
	const windows = windowsOf(candidates, toleranceOf(criterion));
	const through = [0];
	for (const { own } of candidates) through.push((through.at(-1) as number) + own);
	const ranked = candidates.map((candidate, position) => {
		const [first, last] = windows[position] as [number, number];
		const support = (through[last + 1] as number) - (through[first] as number);
		return { ...candidate, first, last, support };
	});
	ranked.sort((a, b) => b.support - a.support || b.own - a.own || a.seen - b.seen);

	const leads = new Map<number, number>();
	for (const { value: lead, first, last } of ranked) {
		if (leads.has(lead)) continue;
		for (const { value } of candidates.slice(first, last + 1)) {
			if (!leads.has(value)) leads.set(value, lead);
		}
	}
	return leads;
}
