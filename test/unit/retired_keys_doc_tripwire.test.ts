/**
 * RCX-215 — the upgrade guide's table of retired configuration keys is
 * `RETIRED_ENV_KEYS`, exactly: it listed 2 of 7, and said the boot refuses where
 * the engine now renames (env_retired_rename.ts).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RETIRED_ENV_KEYS } from '../../src/config/env.ts';

const PAGE = join(import.meta.dir, '..', '..', 'docs/install/upgrading.md');

function documentedTable(text: string): Record<string, string> {
	const at = text.indexOf('| Retired key | Replacement |');
	if (at < 0) throw new Error('upgrading.md has no "| Retired key | Replacement |" table');
	const rows: Record<string, string> = {};
	for (const line of text.slice(at).split('\n').slice(2)) {
		const m = /^\| `([A-Z0-9_]+)` \| `([A-Z0-9_]+)` \|$/.exec(line.trim());
		if (m === null) break;
		rows[m[1] as string] = m[2] as string;
	}
	return rows;
}

describe('the documented retired keys are RETIRED_ENV_KEYS (RCX-215)', () => {
	test('equal, both ways', () => {
		expect(Object.keys(RETIRED_ENV_KEYS).length).toBeGreaterThanOrEqual(2);
		expect(documentedTable(readFileSync(PAGE, 'utf8'))).toEqual({ ...RETIRED_ENV_KEYS });
	});
});
