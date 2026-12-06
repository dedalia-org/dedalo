/**
 * DATA-LISTENER CACHES MUST NOT RE-SEED ACROSS A RECORD-WRITE CLEAR (RC deep
 * audit W1: RCX-271, WC-2026-12-06-data-cache-generation;
 * section_record/save_event.ts sectionDataGeneration).
 *
 * The request_config caches cleared by a RECORD write — the hierarchy_types
 * target list (hierarchy1), the all-ontologies list (ontology35), the active
 * dd1244 presets — were build-then-set with only the ONTOLOGY generation (or,
 * for presets, no guard at all): a read that missed, overlapped a registry /
 * preset write whose post-commit listener cleared the cache, then memoized its
 * pre-write rows — process-wide, until the next write to that section. Each
 * read now captures the section-data generation before its first await and
 * memoizes only when no data clear ran meanwhile, and never inside a
 * transaction.
 *
 * Read-only: the reads run against whatever the suite DB holds (identity of the
 * returned array is what is asserted, not its content); the "write" is the
 * save-event notification itself (fireSaveEvent), which is what a committed
 * record write fires.
 *
 * Mutants: no bump in notifySectionDataListeners → the bump leg + the
 * hierarchy1 and dd1244 raced legs red; the ontology35 leg stays GREEN by
 * design — fireSaveEvent('ontology35') also clears the ontology caches, so the
 * ontology generation holds that leg too (double-held, not vacuous). Presets
 * without the guard → its raced leg and its transaction leg red.
 */

import { describe, expect, test } from 'bun:test';
import { withTransaction } from '../../src/core/db/postgres.ts';
import {
	clearHierarchySectionsCache,
	clearOntologySectionsCache,
	resolveHierarchySectionsFromTypes,
	resolveOntologySections,
} from '../../src/core/relations/request_config/explicit.ts';
import {
	clearRequestConfigPresetsCache,
	getActiveRequestConfigPresets,
} from '../../src/core/relations/request_config/presets.ts';
import {
	currentSectionDataGeneration,
	fireSaveEvent,
} from '../../src/core/section_record/save_event.ts';

/** A cache-miss read, a record-write clear of `section` while it is in flight, then reads again. */
async function raceAcrossClear<T>(
	clear: () => void,
	read: () => Promise<T>,
	section: string,
): Promise<{ raced: T; fresh: T; cached: T }> {
	clear();
	const inflight = read(); // the SELECT is in flight…
	await fireSaveEvent(section); // …a committed record write clears the cache
	const raced = await inflight;
	const fresh = await read();
	const cached = await read();
	return { raced, fresh, cached };
}

describe('the section-data generation', () => {
	test('every section-data notification bumps it', async () => {
		const before = currentSectionDataGeneration();
		await fireSaveEvent('hierarchy1');
		expect(currentSectionDataGeneration()).toBe(before + 1);
	});
});

describe('a read across a record-write clear is served but NOT memoized (RCX-271)', () => {
	test('hierarchy_types target list (hierarchy1)', async () => {
		const { raced, fresh, cached } = await raceAcrossClear(
			clearHierarchySectionsCache,
			() => resolveHierarchySectionsFromTypes([1]),
			'hierarchy1',
		);
		expect(fresh).not.toBe(raced); // re-read: the raced answer was not cached
		expect(fresh).toEqual(raced);
		expect(cached).toBe(fresh); // control: no clear in between → memoized
	});

	test('all-ontologies list (ontology35)', async () => {
		const { raced, fresh, cached } = await raceAcrossClear(
			clearOntologySectionsCache,
			resolveOntologySections,
			'ontology35',
		);
		expect(fresh).not.toBe(raced);
		expect(fresh).toEqual(raced);
		expect(cached).toBe(fresh);
	});

	test('active request_config presets (dd1244)', async () => {
		const { raced, fresh, cached } = await raceAcrossClear(
			clearRequestConfigPresetsCache,
			getActiveRequestConfigPresets,
			'dd1244',
		);
		expect(fresh).not.toBe(raced);
		expect(fresh).toEqual(raced);
		expect(cached).toBe(fresh);
	});
});

describe('a read inside an open transaction is never memoized', () => {
	test('active presets read inside a transaction are re-read after it', async () => {
		clearRequestConfigPresetsCache();
		// Boxed: the tx door (Bun sql.begin) resolves an ARRAY result element-wise
		// into a NEW array, which would make the identity check vacuous.
		const { inside } = await withTransaction(async () => ({
			inside: await getActiveRequestConfigPresets(),
		}));
		const after = await getActiveRequestConfigPresets();
		expect(after).not.toBe(inside);
		expect(await getActiveRequestConfigPresets()).toBe(after); // control
	});
});
