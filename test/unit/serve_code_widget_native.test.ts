/**
 * serve_code WIDGET wiring — the code-server (PUBLISH) panel split out of
 * update_code on 2026-09-28 (WC-2026-09-28-maintenance-serve-code-widget).
 *
 *  1. the BUILD action's option shape (moved here with the action). The panel's
 *     two buttons send a BRANCH and nothing else; the handler used to read only
 *     `version`/`ref`, so every build refused with 'Invalid version number' and a
 *     code server could not publish a single release (until 2026-08-15).
 *  2. the split: registration, the ownership gate under its NEW key, the
 *     catalog condition (only where it can act), and the non-code-server panel
 *     answering without spawning git or walking directories.
 *
 * Pure wiring: the engine calls are intercepted; no git repo, no network.
 */

import { afterAll, describe, expect, mock, test } from 'bun:test';
import { __test as serveCodeTest } from '../../src/core/area_maintenance/widgets/serve_code.ts';
import { ownershipMark } from '../../src/core/area_maintenance/widgets/support.ts';
import * as realBuildModule from '../../src/core/update/code_build.ts';

const REAL_BUILD = { ...realBuildModule };

afterAll(() => {
	mock.module('../../src/core/update/code_build.ts', () => REAL_BUILD);
	mock.restore();
});

/** The widget module, imported AFTER the mocks so its dynamic imports see them. */
async function serveCodeModule() {
	return await import('../../src/core/area_maintenance/widgets/serve_code.ts');
}

describe('serve_code registration + gate', () => {
	test('registered in the total surface, config category, gated build action', async () => {
		const { ALL_WIDGET_MODULES } = await import(
			'../../src/core/area_maintenance/widgets/registry.ts'
		);
		const { widget } = await serveCodeModule();
		expect(ALL_WIDGET_MODULES.find((m) => m.spec.id === 'serve_code')).toBe(widget);
		expect(widget.spec.category).toBe('config');
		expect(widget.spec.label).toEqual({ kind: 'label', key: 'serve_code' });
		expect(Object.keys(widget.apiActions ?? {})).toEqual(['build_version_from_git_master']);
		const mark = ownershipMark(widget.apiActions?.build_version_from_git_master as never);
		expect(mark?.kind).toBe('gated');
		expect(mark?.what).toBe('serve_code.build_version_from_git_master');
	});

	test('the served catalog carries it exactly when servesCode() says so, right after update_code', async () => {
		const { WIDGET_MODULES } = await import('../../src/core/area_maintenance/widgets/registry.ts');
		const { servesCode } = await serveCodeModule();
		const ids = WIDGET_MODULES.map((m) => m.spec.id);
		if (servesCode()) {
			expect(ids[ids.indexOf('update_code') + 1]).toBe('serve_code');
		} else {
			expect(ids).not.toContain('serve_code');
		}
	});

	test('servesCode follows the two keys it names', async () => {
		const src = await Bun.file(
			new URL('../../src/core/area_maintenance/widgets/serve_code.ts', import.meta.url),
		).text();
		expect(src).toContain(
			"return config.update.isCodeServer === true || config.entity === 'development';",
		);
	});

	test('a non-code-server answers a null half without touching git or the disk', async () => {
		const realConfigModule = await import('../../src/config/config.ts');
		const REAL_CONFIG = { ...realConfigModule };
		try {
			mock.module('../../src/config/config.ts', () => ({
				...REAL_CONFIG,
				config: {
					...REAL_CONFIG.config,
					update: { ...REAL_CONFIG.config.update, isCodeServer: false },
				},
			}));
			const { widget } = await serveCodeModule();
			const value = await widget.getValue?.({}, { userId: 5 } as never);
			expect(value?.data).toEqual({
				is_a_code_server: false,
				code_server: null,
				capabilities: { build_release: false },
			});
		} finally {
			mock.module('../../src/config/config.ts', () => REAL_CONFIG);
		}
	});
});

describe('P3-11 — the panel is told what its user may do', () => {
	test('the build capability is the build door superuser rule: root yes, an admin no', async () => {
		const { doorIsSuperusers } = await import('../../src/core/update/door_class.ts');
		// The floor: the door IS the superuser's (else "admin no" would be a wrong projection).
		expect(doorIsSuperusers('serve_code.build_version_from_git_master')).toBe(true);
		expect(serveCodeTest.serveCodeCapabilities({ userId: -1 } as never)).toEqual({
			build_release: true,
		});
		expect(serveCodeTest.serveCodeCapabilities({ userId: 5 } as never)).toEqual({
			build_release: false,
		});
	});
});

describe('build_version_from_git_master option mapping', () => {
	test('a channel (or a legacy bare branch) forwards no version — the bytes name the release', async () => {
		const calls: { version?: string; ref?: string; channel?: string }[] = [];
		mock.module('../../src/core/update/code_build.ts', () => ({
			...REAL_BUILD,
			buildVersionFromGit: async (options: {
				version?: string;
				ref?: string;
				channel?: string;
			}) => {
				calls.push(options);
				return { ok: true, request_id: 'test', data: { built: true } };
			},
		}));
		const { widget } = await serveCodeModule();
		const action = widget.apiActions?.build_version_from_git_master;
		expect(action).toBeDefined();

		// the panel sends a CHANNEL; a pre-2026-09-29 cached page sends `branch`,
		// honoured as the explicit ref it names; an unknown channel is dropped
		await action?.({ channel: 'master' }, {} as never);
		await action?.({ channel: 'dev' }, {} as never);
		await action?.({ channel: 'prerelease' }, {} as never);
		await action?.({ channel: 'v7' }, {} as never);
		for (const branch of ['master', 'developer']) {
			await action?.({ branch }, {} as never);
		}
		// NO `version` key. The widget used to forward DEDALO_VERSION — the
		// RUNNING PROCESS's version — while the bytes came from the ref, so a
		// master left running across a bump published mislabelled archives, and
		// a master whose ref declares its own version published a same-version
		// zip that assertLinearUpgrade refuses (measured 2026-08-24: an
		// uninstallable 7.0.0.zip). The release is now named after the version
		// the REF declares; the widget must not supply one at all.
		expect(calls).toEqual([
			{ channel: 'master' },
			{ channel: 'dev' },
			{ channel: 'prerelease' },
			{},
			{ ref: 'master' },
			{ ref: 'developer' },
		]);
	});

	test('an explicit version/ref still wins over the branch (API callers)', async () => {
		const calls: { version?: string; ref?: string }[] = [];
		mock.module('../../src/core/update/code_build.ts', () => ({
			...REAL_BUILD,
			buildVersionFromGit: async (options: { version?: string; ref?: string }) => {
				calls.push(options);
				return { ok: true, request_id: 'test', data: { built: true } };
			},
		}));
		const { widget } = await serveCodeModule();
		await widget.apiActions?.build_version_from_git_master?.(
			{ branch: 'master', version: '7.0.1', ref: 'v7.0.1' },
			{} as never,
		);
		expect(calls).toEqual([{ version: '7.0.1', ref: 'v7.0.1' }]);
	});
});

describe('RDA-251 — every superuser door of a panel that asks for a build or a secret is projected', () => {
	/** Where each panel serves the answer, per door (its client hides the control on `false`). */
	const PROJECTED: Record<string, (data: Record<string, unknown>) => unknown> = {
		'serve_code.build_version_from_git_master': (d) =>
			(d.capabilities as Record<string, unknown>).build_release,
		'legacy_passwords.migrate': (d) => d.can_migrate,
		...Object.fromEntries(
			[
				'build_install_version',
				'build_recovery_version_file',
				'restore_dd_ontology_recovery_from_file',
			].map((action) => [
				`build_database_version.${action}`,
				(d: Record<string, unknown>) => (d.capabilities as Record<string, unknown>)[action],
			]),
		),
	};
	const PANELS = ['serve_code', 'legacy_passwords', 'build_database_version'];

	test('the served value says yes to root and no to another administrator, for each such door', async () => {
		const { DOOR_CLASSES, doorIsSuperusers } = await import('../../src/core/update/door_class.ts');
		const { ALL_WIDGET_MODULES } = await import(
			'../../src/core/area_maintenance/widgets/registry.ts'
		);
		const doors = Object.keys(DOOR_CLASSES).filter(
			(door) => PANELS.includes(door.split('.')[0] as string) && doorIsSuperusers(door),
		);
		expect(doors.sort(), 'a new superuser door of these panels must be projected').toEqual(
			Object.keys(PROJECTED).sort(),
		);
		for (const panel of PANELS) {
			const module = ALL_WIDGET_MODULES.find((m) => m.spec.id === panel);
			const valueFor = async (userId: number) =>
				(await module?.getValue?.({}, { userId, isGlobalAdmin: true } as never))?.data as Record<
					string,
					unknown
				>;
			const [root, admin] = [await valueFor(-1), await valueFor(5)];
			for (const door of doors.filter((name) => name.startsWith(`${panel}.`))) {
				expect([door, PROJECTED[door]?.(root), PROJECTED[door]?.(admin)]).toEqual([
					door,
					true,
					false,
				]);
			}
		}
	});
});
