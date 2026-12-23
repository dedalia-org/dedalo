/**
 * RCZ-193 — the AV doors' heap is bounded per character of transcription, whatever the markup.
 *
 * An AV door walks the WHOLE published transcription (av-fragments' timeline, the indexation
 * fragment's tag search and the passage it serves): MAX_SCAN_LENGTH does not cut it. Each
 * door once kept an object per match — every `:data]` of the RCY-269 scan, every TC mark, three
 * objects per markup span of the timeline — and peaked at 19-82 bytes per character on a dense
 * run (a 16 MB MEDIUMTEXT cell: ~1.2 GB, per anonymous request). Two outcomes are gated:
 *   - PEAK: each door, run once in a fresh process over a dense run of the markup it walks,
 *     adds at most PEAK_BYTES_PER_CHAR to the process's peak resident set (tests/av-heap.probe.ts;
 *     a high-water mark of one door, so no wall clock and no neighbour's garbage);
 *   - RETAINED: the timeline a request keeps holds its marks (16 bytes each) and a checkpoint per
 *     CHECKPOINT_UNITS of text — nothing per markup span.
 */
import { describe, expect, test } from 'bun:test';
import { buildTimeline } from '../src/utils/timecode';
import { AV_HEAP_DOORS, probeDoor } from './av-heap.probe';

/**
 * The ceiling, in bytes of peak resident set per character of text. Measured after the fix at
 * 2.4-8.5 (4 M and 16 M characters); before it 19-82 on the doors that kept an object per match,
 * and 20-26 on the passage while it carried the excerpts' position map (RDA-787).
 */
const PEAK_BYTES_PER_CHAR = 10;
const CHARS = 4_000_000;

function peakOf(door: string): { peakBytes: number; textChars: number } {
	const child = Bun.spawnSync({
		cmd: [process.execPath, `${import.meta.dir}/av-heap.probe.ts`, door, String(CHARS)],
		stdout: 'pipe',
		stderr: 'pipe',
	});
	if (child.exitCode !== 0) throw new Error(`probe ${door} failed: ${child.stderr.toString()}`);
	return JSON.parse(child.stdout.toString().trim().split('\n').at(-1) as string);
}

describe('RCZ-193: each AV door peaks at a bounded heap per character of transcription', () => {
	const doors = Object.keys(AV_HEAP_DOORS);
	test('every door is probed (the list is the probe file’s), and the probe refuses a door it does not know', () => {
		expect(doors.length).toBeGreaterThanOrEqual(13);
		expect(() => probeDoor('no-such-door', 10)).toThrow('usage');
		// in process, tiny: each door runs on its text and the probe's arithmetic answers (the gate's
		// numbers come from fresh processes)
		for (const door of doors) {
			const small = probeDoor(door, 2_000);
			expect(small.textChars).toBeGreaterThanOrEqual(2_000);
			expect(small.peakBytes).toBeGreaterThanOrEqual(0);
		}
	});
	for (const door of doors) {
		test(`${door}: ≤ ${PEAK_BYTES_PER_CHAR} bytes per character`, () => {
			const { peakBytes, textChars } = peakOf(door);
			expect(textChars).toBeGreaterThanOrEqual(CHARS); // the probe ran on the full text
			expect(peakBytes / textChars).toBeLessThanOrEqual(PEAK_BYTES_PER_CHAR);
		}, 60_000);
	}
});

describe('RCZ-193: the timeline keeps marks and checkpoints, nothing per markup span', () => {
	const TC = '[TC_00:00:01.000_TC]';
	const cases: Array<[string, string, number]> = [
		['a tag run', `${TC}${'<b>'.repeat(300_000)}${TC}`, 2],
		['an entity run', `${TC}${'&a;'.repeat(300_000)}${TC}`, 2],
		['a mark run', `${TC}${'[page-n-1]'.repeat(90_000)}${TC}`, 2],
		['a TC run', `${'[TC_0:0:1_TC]'.repeat(70_000)}`, 70_000],
	];
	for (const [name, text, marks] of cases) {
		test(`${name}: ${marks} marks, one checkpoint per 4096 units at most`, () => {
			const timeline = buildTimeline(text);
			expect(timeline.marks.count).toBe(marks);
			expect(timeline.marks.start.length).toBe(marks); // sized exactly, no outgrown capacity
			expect(timeline.checkpoints.count).toBeGreaterThan(1); // floor: the pass did checkpoint
			expect(timeline.checkpoints.count).toBeLessThanOrEqual(Math.floor(text.length / 4096) + 1);
			const retained = Object.values(timeline).filter((value) => Array.isArray(value));
			expect(retained.length).toBe(0); // no per-span list rides along
		});
	}
});
