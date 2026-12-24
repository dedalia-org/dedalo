/**
 * scripts/reconcile.ts and the registry never run wider than asked (RDA-1001), and an apply
 * whose rows the server caches says so (RDA-1403). No database.
 */

import { describe, expect, test } from 'bun:test';
import { __test as cli } from '../../scripts/reconcile.ts';
import { registerAllReconciles } from '../../src/core/reconcile/catalog.ts';
import { runReconcile } from '../../src/core/reconcile/registry.ts';

describe('the terminal never widens a scope it did not understand (RDA-1001)', () => {
	for (const argv of [
		['--apply', '--scop', 'zzrecarg'],
		['--apply', '--scope=zzrecarg'],
		['--apply', '--scope', ''],
		['--apply', '--scope', ','],
		['--apply', '--scope'],
		['--scope', '--apply'],
		['--scope', 'zzrecarga', '--scope', 'zzrecargb'],
		['--apply', '--apply'],
	])
		test(`refused: ${JSON.stringify(argv)}`, () => {
			expect(cli.parseArgs(argv)).toHaveProperty('problem');
		});
	test('a well-formed line is read whole', () => {
		expect(cli.parseArgs(['--apply', '--scope', 'zzrecarga, zzrecargb', '--json'])).toEqual({
			apply: true,
			json: true,
			scope: ['zzrecarga', 'zzrecargb'],
		});
		expect(cli.parseArgs([])).toEqual({ apply: false, json: false });
	});
	test('the registry refuses an empty scope, and a scope for an unscopable reconcile', async () => {
		await registerAllReconciles();
		for (const [name, scope] of [
			['public_tier', []],
			['ontology_identifiers', ['zzrecarg']],
		] as const)
			await expect(runReconcile(name, { apply: false, scope })).rejects.toMatchObject({
				code: 'request.invalid',
			});
	});
	test('every reconcile that writes dd_ontology applies in the server process (RDA-1403)', async () => {
		const declared = (await registerAllReconciles())
			.filter((d) => d.applyInServer !== undefined)
			.map((d) => d.name);
		expect(declared.sort()).toEqual([
			'hierarchy',
			'ontology',
			'ontology_identifiers',
			'ontology_machine_names',
			'ontology_machine_names_strays',
		]);
	});
});
