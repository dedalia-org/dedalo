/**
 * R3 gate (pure core): the propagate_component_data replace/delete/add mutation
 * logic. Scalar components match by deep value; relation components match by
 * locator identity (section_tipo+section_id). The `changed` flag must be false on
 * no-ops so the caller skips the save (PHP `$save=false`).
 */
// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rule). The tipos are
// identifiers threaded through the unit under test — a generic `test` section carries
// the same meaning here as the install one did.

import { describe, expect, test } from 'bun:test';
import { getLoadedTool } from '../../src/core/tools/loader.ts';
import {
	applyPropagation,
	propagatedItems,
} from '../../tools/tool_propagate_component_data/server/propagate.ts';
import { mustGet } from '../helpers/assert.ts';
import { assertLinear } from '../helpers/linear_timing.ts';

describe('applyPropagation — replace', () => {
	test('replaces the whole slice; unchanged input → not changed', () => {
		expect(applyPropagation(['a'], 'replace', ['b'], false)).toEqual({
			final: ['b'],
			changed: true,
		});
		expect(applyPropagation(['a'], 'replace', ['a'], false)).toEqual({
			final: ['a'],
			changed: false,
		});
	});
	test('an identical DATE (no derived `time`) is not a change — compared as persisted', () => {
		const stored = [{ id: 7, start: { year: 2020, month: 1, day: 2, time: 64924502400 } }];
		const value = [{ start: { year: 2020, month: 1, day: 2 } }];
		expect(applyPropagation(stored, 'replace', value, false).changed).toBe(false);
		const other = [{ start: { year: 2020, month: 1, day: 3 } }];
		expect(applyPropagation(stored, 'replace', other, false).changed).toBe(true);
	});
	test('null value clears the slice', () => {
		expect(applyPropagation(['a'], 'replace', null, false)).toEqual({ final: [], changed: true });
		expect(applyPropagation([], 'replace', null, false)).toEqual({ final: [], changed: false });
	});
});

describe('applyPropagation — replace keeps the id of a value that moved', () => {
	const item = (value: string, id?: number) => (id === undefined ? { value } : { id, value });
	test('each stored id once, the same position first; a link is left to the save door', () => {
		const stored = [item('a', 1), item('b', 2), item('b', 3)];
		const replaced = (values: string[], withRelations = false) =>
			applyPropagation(
				stored,
				'replace',
				values.map((value) => item(value)),
				withRelations,
			).final;
		expect(replaced(['b'])).toEqual([item('b', 2)]);
		// the last stored 'b' is in place, so the first of the list takes the other one's id
		expect(replaced(['b', 'c', 'b', 'b'])).toEqual([
			item('b', 2),
			item('c'),
			item('b', 3),
			item('b'),
		]);
		expect(replaced(['b'], true)).toEqual([item('b')]);
	});
});

describe('applyPropagation — delete', () => {
	test('scalar: removes matching values, keeps the rest', () => {
		expect(applyPropagation(['a', 'b', 'c'], 'delete', ['b'], false)).toEqual({
			final: ['a', 'c'],
			changed: true,
		});
	});
	test('no match → not changed', () => {
		expect(applyPropagation(['a'], 'delete', ['z'], false)).toEqual({
			final: ['a'],
			changed: false,
		});
	});
	test('relations: matches by locator identity (section_tipo+section_id), ignores extra fields', () => {
		const current = [
			{ section_tipo: 'test2', section_id: 5, from_component_tipo: 'x' },
			{ section_tipo: 'test2', section_id: 9 },
		];
		const out = applyPropagation(
			current,
			'delete',
			[{ section_tipo: 'test2', section_id: 5 }],
			true,
		);
		expect(out.changed).toBe(true);
		expect(out.final).toEqual([{ section_tipo: 'test2', section_id: 9 }]);
	});
	test('relations: string/number section_id are treated equal', () => {
		const out = applyPropagation(
			[{ section_tipo: 'test2', section_id: '5' }],
			'delete',
			[{ section_tipo: 'test2', section_id: 5 }],
			true,
		);
		expect(out.final).toEqual([]);
	});
});

describe('applyPropagation — add', () => {
	test('scalar: appends only new values (dedup)', () => {
		expect(applyPropagation(['a'], 'add', ['a', 'b'], false)).toEqual({
			final: ['a', 'b'],
			changed: true,
		});
		expect(applyPropagation(['a', 'b'], 'add', ['a'], false)).toEqual({
			final: ['a', 'b'],
			changed: false,
		});
	});
	test('relations: dedup by locator identity', () => {
		const current = [{ section_tipo: 'test2', section_id: 5 }];
		const out = applyPropagation(
			current,
			'add',
			[{ section_tipo: 'test2', section_id: 5, extra: 1 }],
			true,
		);
		expect(out.changed).toBe(false);
	});
});

describe('applyPropagation — linear in the value and the stored list (RDA-862)', () => {
	const items = (n: number, from = 0) =>
		Array.from({ length: n }, (_, i) => ({ id: i + 1, value: from + i }));
	const links = (n: number, from = 1) =>
		Array.from({ length: n }, (_, i) => ({ section_tipo: 'test2', section_id: from + i }));
	const legs: [string, (n: number) => unknown[], (n: number) => unknown[], boolean][] = [
		['literals', (n) => items(n), (n) => propagatedItems(items(n, n)), false],
		['links', (n) => links(n), (n) => links(n, n + 1), true],
	];
	for (const [kind, stored, value, withRelations] of legs) {
		for (const action of ['add', 'delete', 'replace'] as const) {
			test(`${action}: ${kind}, no value in common`, () => {
				assertLinear(
					`${action} ${kind}`,
					(n) => ({ stored: stored(n), value: value(n) }),
					(input) => applyPropagation(input.stored, action, input.value, withRelations),
					250,
					16000,
				);
			}, 60000);
		}
	}
});

describe('tool_propagate_component_data module', () => {
	test('loads with the backgroundRunnable action (permission: null → imperative gate)', async () => {
		const loaded = await getLoadedTool('tool_propagate_component_data');
		expect(loaded).not.toBeNull();
		const actions = loaded!.module.apiActions;
		expect(Object.keys(actions)).toEqual(['propagate_component_data']);
		expect(
			mustGet(actions.propagate_component_data, 'propagate_component_data').permission,
		).toBeNull();
		expect(loaded!.module.backgroundRunnable).toEqual(['propagate_component_data']);
	});
});
