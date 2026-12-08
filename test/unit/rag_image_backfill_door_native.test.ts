/**
 * RCD-08 review — the upgrade instruction must name a door that REFRESHES IMAGES.
 *
 * WC-2026-11-28-rag-image-context-acl withholds every pre-law image row from every caller
 * until its record is re-indexed. The operator-facing instruction (the changelog fragment and
 * the WC entry) once said "run the image backfill", a procedure that does not exist; the only
 * documented direct backfill (`indexRecordText`) re-embeds text alone, so following it left
 * image search empty install-wide.
 *
 * Outcome, not spelling: every `RagIndexer.<method>(` the listed texts name is INVOKED here with
 * spied halves and must reach `indexRecordImages`; a named `RagQueue.enqueue()` path must
 * drain through a dispatch that reaches it too. At least one door must be named.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RagIndexer } from '../../src/ai/rag/indexer.ts';
import { RagQueue } from '../../src/ai/rag/queue.ts';

const ROOT = join(import.meta.dir, '..', '..');

/**
 * A changelog fragment's repo-relative path wherever it lives: changes/unreleased/ until a
 * release is cut, then changes/<version>/ (`bun run changelog release` MOVES it) — a gate that
 * names the unreleased path goes red at every release cut. Exactly one, or it THROWS.
 */
function fragmentPath(name: string): string {
	const found = readdirSync(join(ROOT, 'changes'), { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => `changes/${entry.name}/${name}`)
		.filter((rel) => existsSync(join(ROOT, rel)));
	if (found.length !== 1)
		throw new Error(`expected exactly one changes/*/${name}, found ${found.length}`);
	return found[0] as string;
}

const TEXTS = [
	fragmentPath('rag-image-context-acl.md'),
	'engineering/wire_contract/WC-2026-11-28-rag-image-context-acl.md',
	// the manual's Operations › Backfill (RCD-08 docs: it once named indexRecordText alone)
	'docs/administration/ai/rag.md',
];

/**
 * The backfill instruction of a long page: its `- **Backfill.**` bullet (the page also
 * names doors that are not backfills, e.g. `RagIndexer.reconcileSection(`). A page that
 * lost the bullet THROWS — never an empty, vacuously-green slice.
 */
const BACKFILL_BULLET: Record<string, true> = { 'docs/administration/ai/rag.md': true };

function instructionOf(rel: string, text: string): string {
	if (BACKFILL_BULLET[rel] !== true) return text;
	const start = text.indexOf('- **Backfill.**');
	if (start < 0) throw new Error(`${rel}: no '- **Backfill.**' bullet`);
	const end = text.indexOf('\n- ', start + 1);
	return text.slice(start, end < 0 ? undefined : end);
}

/** Every `RagIndexer.<method>(` the text names. */
function namedIndexerDoors(text: string): string[] {
	const names = new Set<string>();
	for (const m of text.matchAll(/`RagIndexer\.([A-Za-z_]+)\(/g)) names.add(m[1] as string);
	return [...names];
}

/** Invoke a RagIndexer prototype method with spied halves; true when images were refreshed. */
async function reachesImages(method: string): Promise<boolean> {
	const fn = (RagIndexer.prototype as unknown as Record<string, unknown>)[method];
	if (typeof fn !== 'function') throw new Error(`RagIndexer.${method} does not exist`);
	let images = 0;
	const self = {
		indexRecordText: async () => true,
		indexRecordImages: async () => {
			images++;
			return true;
		},
	};
	await (fn as (this: unknown, l: unknown) => Promise<unknown>).call(self, {
		sectionTipo: 'test2',
		sectionId: 1,
	});
	return images > 0;
}

describe('RCD-08 upgrade instruction names an image-refreshing door', () => {
	for (const rel of TEXTS) {
		test(`${rel}: every named RagIndexer door refreshes images`, async () => {
			const text = instructionOf(rel, readFileSync(join(ROOT, rel), 'utf8'));
			const doors = namedIndexerDoors(text);
			expect(doors.length).toBeGreaterThan(0);
			for (const door of doors)
				expect({ door, images: await reachesImages(door) }).toEqual({ door, images: true });
		});
	}

	// The queue path is the code's property, not the text's: tested unconditionally (a
	// bare `return` when a text stopped naming it would have been a silent PASS).
	test('the RagQueue.enqueue() path drains through an image-refreshing dispatch', async () => {
		let images = 0;
		const queue = new RagQueue({} as never).setIndexer({
			indexRecord: (l) =>
				RagIndexer.prototype.indexRecord.call(
					{
						indexRecordText: async () => true,
						indexRecordImages: async () => {
							images++;
							return true;
						},
					} as unknown as RagIndexer,
					l,
				),
			deleteRecord: async () => true,
		});
		await (queue as unknown as { indexerIndex(l: unknown): Promise<boolean> }).indexerIndex({
			sectionTipo: 'test2',
			sectionId: 1,
		});
		expect(images).toBe(1);
	});
});
