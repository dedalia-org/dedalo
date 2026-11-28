/**
 * PRODUCTION.md STATES THE CATALOG'S DEFAULTS (RCD-48, 2026-11-28).
 *
 * `engineering/PRODUCTION.md` is hand-written; the catalog (`src/config/catalog/`)
 * is the single source of truth for every key's default. `config_docs_tripwire`
 * gates the GENERATED reference pages only, so this page could drift: §4's census
 * said the request-pool statement ceiling stays bounded "even at its default 0"
 * while the `Key | Default` table five rows up (and the catalog) say 60000 — an
 * operator reading it mis-sizes proxy timeouts or zeroes the ceiling.
 *
 * The gate measures every default the page states, against the catalog:
 *
 *  P1 every `| Key | Default | … |` table row whose key is a catalog key states
 *     that key's catalog default.
 *  P2 every numeric "default N" claim in prose is ATTRIBUTED: the nearest key
 *     before it in the same sentence / table row is a catalog key (then N, with
 *     its unit, equals that key's default) or a `--flag` code span (a CLI
 *     option the catalog does not own). A claim naming no owner ("its default
 *     0") is refused — it cannot be checked, which is how the stale one hid.
 *     A third-party default ("the silent Bun default of 10 s") names its owner
 *     in the word before and is not a claim about a Dédalo key.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';

const DOC_PATH = join(import.meta.dir, '..', '..', 'engineering', 'PRODUCTION.md');

/** Owners whose own defaults the page may quote (the word right before "default"). */
const THIRD_PARTY_OWNERS = new Set(['Bun', 'PostgreSQL', 'nginx', 'Apache', 'Docker']);

const UNIT_FACTOR: Record<string, number> = { GiB: 2 ** 30, MiB: 2 ** 20, KiB: 2 ** 10 };

const CLAIM = /(\w+\s+)?\bdefaults?(?: is| of| to)?[ :]+`?(\d[\d_]*)`?(?:\s*(GiB|MiB|KiB)\b)?/g;
const OWNER = /`(--[a-z][\w-]*)`|\b([A-Z][A-Z0-9_]{2,})\b/g;

type Claim = { unit: string; value: number; owner: string | null; text: string };

/** Sentences and table rows: the unit a claim and its owner must share. */
function docUnits(doc: string): string[] {
	return doc
		.split(/\n\s*\n/)
		.flatMap((para) =>
			para.trimStart().startsWith('|')
				? para.split('\n')
				: para.replace(/\s*\n\s*/g, ' ').split(/(?<=[.;!?])\s+(?=[A-Z*`(])/),
		);
}

function nearestOwner(before: string): string | null {
	let owner: string | null = null;
	for (const m of before.matchAll(OWNER)) {
		const token = m[1] ?? m[2];
		if (token !== undefined && (token.startsWith('--') || CONFIG_CATALOG[token] !== undefined))
			owner = token;
	}
	return owner;
}

function defaultClaims(doc: string): Claim[] {
	const claims: Claim[] = [];
	for (const unit of docUnits(doc)) {
		for (const m of unit.matchAll(CLAIM)) {
			if (THIRD_PARTY_OWNERS.has((m[1] ?? '').trim())) continue;
			const value = Number((m[2] ?? '').replaceAll('_', '')) * (UNIT_FACTOR[m[3] ?? ''] ?? 1);
			claims.push({ unit, value, owner: nearestOwner(unit.slice(0, m.index)), text: m[0] });
		}
	}
	return claims;
}

/** P1: `| \`KEY\` | <default> | …` rows of every table headed `| Key | Default |`. */
function tableDefaults(doc: string): { key: string; stated: string }[] {
	const rows: { key: string; stated: string }[] = [];
	let inDefaultTable = false;
	for (const line of doc.split('\n')) {
		if (!line.startsWith('|')) {
			inDefaultTable = false;
			continue;
		}
		if (/^\|\s*Key\s*\|\s*Default\s*\|/.test(line)) inDefaultTable = true;
		const cells = line.split('|').map((c) => c.trim());
		const key = /^`([A-Z][A-Z0-9_]+)`$/.exec(cells[1] ?? '')?.[1];
		if (inDefaultTable && key !== undefined && CONFIG_CATALOG[key] !== undefined) {
			rows.push({ key, stated: (cells[2] ?? '').replaceAll('`', '') });
		}
	}
	return rows;
}

const doc = readFileSync(DOC_PATH, 'utf8');

describe('PRODUCTION.md states the catalog defaults (RCD-48)', () => {
	test('P1 the Key | Default tables match the catalog', () => {
		const rows = tableDefaults(doc);
		expect(rows.map((r) => r.key)).toContain('DB_STATEMENT_TIMEOUT_MS');
		const wrong = rows.filter((r) => r.stated !== String(CONFIG_CATALOG[r.key]?.default));
		expect(wrong).toEqual([]);
	});

	test('P2 every prose default claim names its owner and states its value', () => {
		const claims = defaultClaims(doc);
		// A scan that finds nothing checks nothing (21 claims on 2026-11-28).
		expect(claims.length).toBeGreaterThan(15);
		const unowned = claims
			.filter((c) => c.owner === null)
			.map((c) => `${c.text} ⟵ ${c.unit.slice(0, 160)}`);
		expect(unowned).toEqual([]);
		const wrong = claims
			.filter((c) => c.owner !== null && !c.owner.startsWith('--'))
			.filter((c) => Number(CONFIG_CATALOG[c.owner as string]?.default) !== c.value)
			.map(
				(c) => `${c.owner} catalog=${CONFIG_CATALOG[c.owner as string]?.default} doc="${c.text}"`,
			);
		expect(wrong).toEqual([]);
	});

	test('the scanner refuses the RCD-48 shapes (unowned and wrong-valued claims)', () => {
		const stale = 'Two request paths stay bounded even at its default 0: the census.';
		expect(defaultClaims(stale).map((c) => c.owner)).toEqual([null]);
		const wrongValue = defaultClaims('`DB_STATEMENT_TIMEOUT_MS` (default 0) bounds requests.');
		expect(wrongValue.map((c) => [c.owner, c.value])).toEqual([['DB_STATEMENT_TIMEOUT_MS', 0]]);
		expect(Number(CONFIG_CATALOG.DB_STATEMENT_TIMEOUT_MS?.default)).not.toBe(0);
		const table = '| Key | Default | G |\n|---|---|---|\n| `DB_STATEMENT_TIMEOUT_MS` | 0 | x |';
		expect(tableDefaults(table)).toEqual([{ key: 'DB_STATEMENT_TIMEOUT_MS', stated: '0' }]);
		expect(defaultClaims('the silent Bun default of 10 s killed it')).toEqual([]);
		expect(
			defaultClaims('`DEDALO_EXPORT_ARTIFACTS_MIN_FREE_BYTES` (default 1 GiB)')[0]?.value,
		).toBe(2 ** 30);
	});
});
