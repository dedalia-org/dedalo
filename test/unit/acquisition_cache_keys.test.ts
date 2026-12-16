/**
 * RCZ-145 — the batch dedup caches of the acquisition tools key on the TUPLE,
 * never on a separator-joined string. A joined key collided across distinct
 * tuples: numisdata's `${house} ${number}` ('Kuenker' + 'Auction 5' ≡ 'Kuenker
 * Auction' + '5') linked a lot to another sale's auction; bibliography's
 * `${surname}|${given}` ('A|B' + 'C' ≡ 'A' + 'B|C') merged two Persons. The
 * keys are client text (lot categories, author names), so any separator occurs.
 *
 * The key functions are the ONLY way into the caches (both resolve*Cached and
 * numisdata's importedBeforeAnyWrite key through them — asserted by the census
 * leg, so a re-introduced template key at either call site goes red).
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { personCacheKey } from '../../tools/tool_bibliography_acquisition/server/index.ts';
import { auctionCacheKey } from '../../tools/tool_numisdata_acquisition/server/index.ts';

describe('acquisition batch caches key on the tuple (RCZ-145)', () => {
	test('distinct tuples never share a key; equal tuples always do', () => {
		expect(auctionCacheKey('Kuenker', 'Auction 5')).not.toBe(
			auctionCacheKey('Kuenker Auction', '5'),
		);
		expect(auctionCacheKey('A', 'B C')).not.toBe(auctionCacheKey('A B', 'C'));
		expect(auctionCacheKey('Kuenker', '5')).toBe(auctionCacheKey('Kuenker', '5'));
		expect(personCacheKey('A|B', 'C')).not.toBe(personCacheKey('A', 'B|C'));
		expect(personCacheKey('A', null)).not.toBe(personCacheKey('A', 'null'));
		expect(personCacheKey('Ruiz', 'Ana')).toBe(personCacheKey('Ruiz', 'Ana'));
	});

	test('census: every cache key at the call sites goes through the key functions', () => {
		const numisdata = readFileSync('tools/tool_numisdata_acquisition/server/index.ts', 'utf8');
		const bibliography = readFileSync(
			'tools/tool_bibliography_acquisition/server/index.ts',
			'utf8',
		);
		// the two numisdata sites (resolveAuctionCached + importedBeforeAnyWrite's caller)
		expect(numisdata.match(/auctionCacheKey\(/g)?.length).toBeGreaterThanOrEqual(3);
		expect(numisdata).not.toMatch(/`\$\{\w*[Aa]uctionHouse\} \$\{\w*[Aa]uctionNumber\}`/);
		expect(bibliography.match(/personCacheKey\(/g)?.length).toBeGreaterThanOrEqual(2);
		expect(bibliography).not.toMatch(/`\$\{surname\}\|/);
	});
});
