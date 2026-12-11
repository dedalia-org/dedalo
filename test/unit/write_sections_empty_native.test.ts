/**
 * RCY-311 — a write-section allowlist that is PRESENT AND EMPTY means NOTHING is
 * writable; only an UNSET key means "no narrowing".
 *
 * Both doors read the key through `readOptionalList` (null = unset → no narrowing,
 * [] = present-but-empty → nothing writable). The catalog entries defaulted to
 * `emptyIsUnset` (true for list keys), so `readEnv` folded `KEY=` into "unset" and the
 * operator who wrote `DEDALO_AGENT_WRITE_SECTIONS=` to lock writes got EVERY section
 * writable. The fix is in the catalog (`emptyIsUnset: false`); this gate drives the real
 * reader through the real environment, both spellings of "empty".
 * Mutation-checked: dropping `emptyIsUnset: false` from either entry reddens it.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { readOptionalList } from '../../src/config/readers.ts';

const KEYS = ['DEDALO_AGENT_WRITE_SECTIONS', 'DEDALO_MCP_WRITE_SECTIONS'] as const;
const SAVED = new Map(KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
	for (const [key, value] of SAVED) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe('RCY-311 — an empty write allowlist locks writes', () => {
	for (const key of KEYS) {
		test(`${key}: the catalog keeps an empty value (emptyIsUnset: false)`, () => {
			expect(CONFIG_CATALOG[key]?.emptyIsUnset).toBe(false);
		});

		test(`${key}= and ${key}=[] read as [] (nothing writable), never null (no narrowing)`, () => {
			for (const empty of ['', '[]']) {
				process.env[key] = empty;
				expect(readOptionalList(key)).toEqual([]);
			}
		});

		test(`${key}: a configured list still narrows to exactly its entries`, () => {
			process.env[key] = '["test3","test65"]';
			expect(readOptionalList(key)).toEqual(['test3', 'test65']);
			process.env[key] = 'test3, test65';
			expect(readOptionalList(key)).toEqual(['test3', 'test65']);
		});
	}
});
