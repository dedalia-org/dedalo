/**
 * The AV-door heap probe (RCZ-193) — run ONLY as a child process by tests/av-heap.test.ts:
 * `bun tests/av-heap.probe.ts <door> <chars>`. A fresh process per door, so its peak resident
 * set (`maxRSS`, a high-water mark) is that door's alone: the text is built and flattened, the
 * heap collected, the resident set read, the door run ONCE, and the peak read again. Prints
 * `{"peakBytes": …, "textChars": …}`: what running the door added above the settled baseline.
 *
 * Each text is one dense run of the markup a door walks — the shapes RCZ-193 measured at
 * 15-40x the text — behind one TC mark, so every door does its whole work.
 */
import { extractTranscriptionFragment, tagPassage } from '../src/services/av-indexation.service';
import { buildTimeline, markScanText } from '../src/utils/timecode';

const TC = '[TC_00:00:01.000_TC]';

/** `unit` repeated to `chars`, behind one TC mark. */
const run = (unit: string, chars: number) => `${TC}${unit.repeat(Math.floor(chars / unit.length))}`;

const wholeText = (text: string) => extractTranscriptionFragment(text, 0, 0);

/** The doors, each over the dense run it walks. */
export const AV_HEAP_DOORS: Record<
	string,
	{ text: (chars: number) => string; door: (text: string) => unknown }
> = {
	'markScanText/terminators': { text: (n) => run(':data]', n), door: (t) => markScanText(t, true) },
	'markScanText/openers': {
		text: (n) => run('[index-a-1-data:', n),
		door: (t) => markScanText(t, true),
	},
	'buildTimeline/tags': { text: (n) => run('<b>', n), door: buildTimeline },
	'buildTimeline/entities': { text: (n) => run('&a;', n), door: buildTimeline },
	'buildTimeline/tc': { text: (n) => run('[TC_0:0:1_TC]', n), door: buildTimeline },
	'tagPassage/tc': {
		text: (n) => `[index-a-1]${run('[TC_0:0:1_TC]', n)}[/index-a-1]`,
		door: (t) => tagPassage(t, 1),
	},
	'transcriptionFragment/tc': {
		text: (n) => run('[TC_0:0:1_TC]', n),
		door: (t) => extractTranscriptionFragment(t, 0, 1),
	},
	// The whole transcription, no window: what an anonymous locator without a tag asks for (RDA-787).
	'transcriptionFragment/marks': { text: (n) => run('[page-n-1]x', n), door: wholeText },
	'transcriptionFragment/tags': { text: (n) => run('a<b>', n), door: wholeText },
	'transcriptionFragment/breaks': { text: (n) => run('a<p>', n), door: wholeText },
	'transcriptionFragment/entities': { text: (n) => run('&amp;', n), door: wholeText },
	'transcriptionFragment/blanks': { text: (n) => run('x&nbsp;', n), door: wholeText },
	'tagPassage/entities': {
		text: (n) => `[index-a-1]${run('x&nbsp;', n)}[/index-a-1]`,
		door: (t) => tagPassage(t, 1),
	},
};

/** Runs `door` once over `chars` of its dense run and answers what it added to the peak resident set. */
export function probeDoor(name: string, chars: number): { peakBytes: number; textChars: number } {
	const probe = AV_HEAP_DOORS[name];
	if (probe === undefined || !Number.isSafeInteger(chars))
		throw new Error(`usage: <door> <chars>; doors: ${Object.keys(AV_HEAP_DOORS).join(', ')}`);
	const text = probe.text(chars);
	text.charCodeAt(text.length - 1); // flatten a rope before the baseline
	Bun.gc(true);
	const before = Math.max(process.memoryUsage().rss, process.resourceUsage().maxRSS * 1024);
	probe.door(text);
	const after = process.resourceUsage().maxRSS * 1024;
	return { peakBytes: Math.max(0, after - before), textChars: text.length };
}

if (import.meta.main)
	console.log(JSON.stringify(probeDoor(process.argv[2] ?? '', Number(process.argv[3]))));
