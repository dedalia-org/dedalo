/**
 * The documented CONNECTION BUDGET is the code's (review S3 of 0da7abe15f).
 *
 * `connectionsPerProcess` (src/core/db/connection_budget.ts) is the one formula;
 * the operator reads it in places that cannot import it — the ops guide
 * (engineering/PRODUCTION.md §4) and the catalog text of every key that does
 * arithmetic on `DB_POOL_MAX` (rendered verbatim into the manual, which
 * config_docs_tripwire holds to the catalog). Every budget literal there is
 * judged here against the code: the formula's constant, the per-process total
 * with the catalog defaults, and the multi-process sums. A new connection class
 * added to the code without its prose (or a prose number edited alone) reds.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { connectionsPerProcess } from '../../src/core/db/connection_budget.ts';

const ROOT = join(import.meta.dir, '..', '..');
const flat = (text: string) => text.replace(/\\`/g, '`').replace(/\s+/g, ' ');

/** A catalog entry by key — a missing one fails the gate by name. */
function catalogEntry(key: string): { default?: unknown; doc?: string } {
	const entry = (CONFIG_CATALOG as Record<string, { default?: unknown; doc?: string } | undefined>)[
		key
	];
	if (entry === undefined)
		throw new Error(`connection_budget_prose_native: catalog key ${key} missing`);
	return entry;
}
const POOL = catalogEntry('DB_POOL_MAX');
const MAINTENANCE = catalogEntry('DB_MAINTENANCE_POOL_MAX');

const poolDefault = Number(POOL.default);
const maintenanceDefault = Number(MAINTENANCE.default);
/** The formula's constant: everything that is not the request pool or the maintenance pools. */
const constant = connectionsPerProcess(0, 1) - 2;
const perProcess = connectionsPerProcess(poolDefault, maintenanceDefault);

const FORMULA = /DB_POOL_MAX \+ 2 × DB_MAINTENANCE_POOL_MAX \+ (\d+)/g;

function formulaConstants(text: string): number[] {
	return [...flat(text).matchAll(FORMULA)].map((m) => Number(m[1]));
}

describe('connection budget prose = connection_budget.ts', () => {
	test('the defaults the prose multiplies are the catalog defaults', () => {
		expect(Number.isFinite(poolDefault) && poolDefault > 0).toBe(true);
		expect(Number.isFinite(maintenanceDefault) && maintenanceDefault > 0).toBe(true);
		// the constant is independent of the maintenance size the probe used
		expect(connectionsPerProcess(0, 3) - 6).toBe(constant);
	});

	test('engineering/PRODUCTION.md: formula, per-process total and the process sums', () => {
		const text = flat(readFileSync(join(ROOT, 'engineering', 'PRODUCTION.md'), 'utf8'));
		const constants = formulaConstants(text);
		expect(constants.length).toBeGreaterThan(0);
		for (const found of constants) expect(found).toBe(constant);

		const defaults = text.match(
			/Defaults: (\d+) \+ 2 × (\d+) \+ (\d+) = (\d+) per process; server \+ 2 runners = (\d+) → fine; server \+ 8 runners = (\d+) → NOT/,
		);
		expect(defaults).not.toBeNull();
		const [, pool, maintenance, plus, total, three, nine] = (defaults ?? []).map(Number);
		expect([pool, maintenance, plus]).toEqual([poolDefault, maintenanceDefault, constant]);
		expect(total).toBe(perProcess);
		expect(three).toBe(3 * perProcess);
		expect(nine).toBe(9 * perProcess);
		// "fine" / "NOT" are judged against the max_connections the same paragraph names
		expect(text).toContain('`max_connections` (typically 100)');
		expect(3 * perProcess).toBeLessThan(100);
		expect(9 * perProcess).toBeGreaterThan(100);
	});

	test('catalog DB_MAINTENANCE_POOL_MAX: formula and "(N with the defaults)"', () => {
		const text = flat(MAINTENANCE.doc ?? '');
		expect(formulaConstants(text)).toEqual([constant]);
		const withDefaults = text.match(/\((\d+) with the defaults\)/);
		expect(withDefaults?.[1]).toBe(String(perProcess));
	});

	test('catalog DB_POOL_MAX: formula and the server + two runners total', () => {
		const text = flat(POOL.doc ?? '');
		expect(formulaConstants(text)).toEqual([constant]);
		const total = text.match(
			/a server and two runners — the installation uses at most (\d+) connections/,
		);
		expect(total?.[1]).toBe(String(3 * perProcess));
	});

	test('EVERY catalog text that does arithmetic on DB_POOL_MAX states this formula (RDA-1011)', () => {
		const wrong: string[] = [];
		const stating: string[] = [];
		for (const [key, entry] of Object.entries(CONFIG_CATALOG)) {
			const text = flat(('doc' in entry ? entry.doc : undefined) ?? '').replaceAll('`', '');
			const sums = text.match(/DB_POOL_MAX(?= [×+*x] )|(?<=[×+*x] )DB_POOL_MAX/g) ?? [];
			const right = formulaConstants(text).filter((found) => found === constant);
			if (sums.length > 0) stating.push(key);
			if (sums.length !== right.length) wrong.push(key);
		}
		expect({ stating: stating.sort(), wrong }).toEqual({
			stating: ['DB_MAINTENANCE_POOL_MAX', 'DB_POOL_MAX', 'DEDALO_DIFFUSION_MAX_RUNNERS'],
			wrong: [],
		});
	});

	test('catalog DEDALO_DIFFUSION_MAX_RUNNERS: the totals with the defaults', () => {
		const runners = catalogEntry('DEDALO_DIFFUSION_MAX_RUNNERS');
		const text = flat(runners.doc ?? '');
		const totals = [...text.matchAll(/\((\d+) with the defaults\)/g)].map((m) => Number(m[1]));
		expect(totals).toEqual([perProcess, perProcess * (1 + Number(runners.default))]);
	});

	test('both entries say what the formula leaves out: the semantic index pool (RDA-1234)', () => {
		// The pool is not in connection_budget.ts by design; an operator who sizes
		// max_connections by the formula alone comes up short once semantic search is on.
		const store = readFileSync(join(ROOT, 'src/ai/rag/vector_store.ts'), 'utf8');
		const ragPoolMax = store.match(/const RAG_POOL_LIMITS[^{]*\{\s*max: (\d+)/)?.[1];
		expect(Number(ragPoolMax)).toBeGreaterThan(0);
		for (const entry of [POOL, MAINTENANCE]) {
			const text = flat(entry.doc ?? '');
			const extra = text.match(/up to (\d+) (?:more )?connections (?:of its own|for each process)/);
			expect(extra?.[1]).toBe(ragPoolMax ?? '');
			expect(text).toMatch(/semantic[- ](?:search|index)/);
			expect(text).toMatch(/drain/);
		}
	});
});
