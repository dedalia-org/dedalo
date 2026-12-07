/**
 * THE IMPORT FALLBACK'S REVIEW WARNINGS REACH THE OPERATOR (owner ruling 2026-12-07,
 * TODO-100; WC-2026-12-07-hierarchy-import-root-section-id-1).
 *
 * An imported thesaurus whose root is ambiguous links its record 1 and SUCCEEDS
 * with a warning (`installHierarchies` → `warnings[]`; the DB legs are gated in
 * hierarchy_state_native §6b and install_hierarchy_activate_native). This file pins
 * the two hand-offs after that, which no DB gate sees:
 *   - the add_hierarchy widget serves them as the `warnings` EXTENSION KEY (the
 *     client's show_result reads `response_extension(api_response, 'warnings')`),
 *     for install AND reset, and emits no key when there is nothing to review;
 *   - the terminal installer's install_hierarchies step returns them from its
 *     `warnings` hook (step_loop prints each as a ⚠ line), while the step is
 *     still ACCEPTED (the install does not fail).
 *
 * NO DATABASE WORK: the importer is a stub, the step hook is pure.
 */

import { describe, expect, test } from 'bun:test';
import {
	addHierarchyInstall,
	addHierarchyReset,
	type HierarchiesImporter,
} from '../../src/core/area_maintenance/widgets/add_hierarchy.ts';
import { INSTALL_STEPS } from '../../src/core/install/steps.ts';
import type { Principal } from '../../src/core/security/permissions.ts';

const ADMIN = { userId: 1, isGlobalAdmin: true } as unknown as Principal;
const WARNING =
	'zzhiw: hierarchy45: zzhiw1 holds several records without a parent — the root is ambiguous; zzhiw1/1 was linked as the root (imported thesauri keep their root term at section_id 1). Review the hierarchy.';

function importerReturning(warnings: string[], failure?: string): HierarchiesImporter {
	return (async () => ({
		ok: failure === undefined,
		msg: failure === undefined ? 'Imported 1 hierarchy(ies)' : '1 hierarchy(ies) failed',
		errors: failure === undefined ? [] : [failure],
		warnings,
		responses: [],
	})) as unknown as HierarchiesImporter;
}

describe('add_hierarchy — review warnings ride the `warnings` extension key', () => {
	test('install: an ok import WITH warnings serves them (data stays true)', async () => {
		const out = await addHierarchyInstall(
			{ hierarchies: ['zzhiw'] },
			ADMIN,
			importerReturning([WARNING]),
		);
		expect(out.data).toBe(true);
		expect(out.errors).toBeUndefined();
		expect(out.extend).toEqual({ warnings: [WARNING] });
	});

	test('reset: the same channel', async () => {
		const out = await addHierarchyReset(
			{ hierarchies: ['zzhiw'] },
			ADMIN,
			importerReturning([WARNING]),
		);
		expect(out.extend).toEqual({ warnings: [WARNING] });
	});

	test('a FAILED batch folds the warnings into the refusal (a committed link is never unreported)', async () => {
		const refused = await addHierarchyInstall(
			{ hierarchies: ['zzhiw', 'zzhix'] },
			ADMIN,
			importerReturning([WARNING], 'zzhix: activation failed'),
		).then(
			() => null,
			(error: unknown) => error as { code?: string; message?: string; publicMessage?: string },
		);
		expect(refused?.code).toBe('maintenance.action_failed');
		const text = JSON.stringify(refused, Object.getOwnPropertyNames(refused ?? {}));
		expect(text).toContain('zzhix: activation failed');
		expect(text).toContain(`review: ${WARNING}`);
	});

	test('nothing to review → no `warnings` key at all', async () => {
		const out = await addHierarchyInstall({ hierarchies: ['zzhiw'] }, ADMIN, importerReturning([]));
		expect(out.extend).toBeUndefined();
	});
});

describe('installer — install_hierarchies prints the warnings and still accepts the step', () => {
	const step = INSTALL_STEPS.install_hierarchies;

	test('the warnings hook returns them; accept passes', () => {
		const outcome = { ok: true, msg: 'Imported 1 hierarchy(ies)', errors: [], warnings: [WARNING] };
		expect(step.warnings?.(outcome)).toEqual([WARNING]);
		expect(step.accept?.(outcome, {} as never)).toBeNull();
	});

	test('a REFUSED step names the warnings in its refusal (the executor prints none then)', () => {
		const refusal = step.accept?.(
			{ ok: false, errors: ['zzhix: activation failed'], warnings: [WARNING] },
			{} as never,
		);
		expect(refusal).toContain('zzhix: activation failed');
		expect(refusal).toContain(`review: ${WARNING}`);
	});

	test('no warnings → none printed', () => {
		// contrast: the same hook DOES read a carried warning, so the empties below are its verdict
		expect(step.warnings?.({ ok: true, warnings: [WARNING] })).toHaveLength(1);
		expect(step.warnings?.({ ok: true, errors: [], warnings: [] })).toEqual([]);
		expect(step.warnings?.({ ok: true })).toEqual([]);
	});
});
