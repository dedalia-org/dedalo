/**
 * Security audit v7.0.0 — Wave 8 regression gate.
 *
 * Covers:
 *   SEC7-009 / SEC7-056: Docker nginx site uses validated root-owned rule copies
 *                        under /etc/nginx/dedalo/docker, never /srv/dedalo/media/.
 *   SEC7-055:            dedalo-image-lib.sh fails closed on multiple RepoDigests,
 *                        verifies labels against immutable @digest, and
 *                        dedalo-image-update.sh cleans up unverified images and
 *                        digest-pins render_site / compose up --pull never.
 *   SEC7-057:            bootRunDecision stands still on ahead DB and skips
 *                        schema/online migrations on unclosed NEEDS_DB_RESTORE
 *                        (keeping confirmSentinel: true per WC-2026-11-28).
 *   SEC7-058:            build_database_version.build_install_version is
 *                        superuser-only.
 *   SEC7-059:            legacy_passwords.migrate is superuser-only, single-flight,
 *                        rate-throttled on dry-runs, and skips Argon2id on dry-run.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { widget as buildDatabaseWidget } from '../../src/core/area_maintenance/widgets/build_database_version.ts';
import {
	__test as legacyPasswordsTest,
	widget as legacyPasswordsWidget,
} from '../../src/core/area_maintenance/widgets/legacy_passwords.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { CONTAINER_MEDIA_RULES } from '../../src/core/install/host/stack/layout.ts';
import { encryptLegacyPasswordForTest } from '../../src/core/security/legacy_password.ts';
import { LEGACY_CONVERSION_ACTION } from '../../src/core/security/legacy_password_migration.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { resetBootStateForTest } from '../../src/core/update/boot_state.ts';
import { doorIsSuperusers } from '../../src/core/update/door_class.ts';
import { bootRunDecision } from '../../src/core/update/run/boot.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

const NON_ROOT_ADMIN: Principal = {
	userId: 2,
	isGlobalAdmin: true,
	isDeveloper: true,
};

describe('Wave 8 security regressions (SEC7-009, SEC7-055..059)', () => {
	test('SEC7-009 / SEC7-056: Docker nginx site uses /etc/nginx/dedalo/docker validated copies', () => {
		expect(CONTAINER_MEDIA_RULES.server).toBe('/etc/nginx/dedalo/docker/media_protection.conf');
		expect(CONTAINER_MEDIA_RULES.map).toBe('/etc/nginx/dedalo/docker/media_protection_map.conf');
		const dockerSite = read('deploy/nginx.docker.conf');
		expect(dockerSite).toContain('include /etc/nginx/dedalo/docker/media_protection_map.conf;');
		expect(dockerSite).toContain('include /etc/nginx/dedalo/docker/media_protection.conf;');
		expect(dockerSite).not.toContain('include /srv/dedalo/media/dedalo_media_protection');
		const compose = read('docker-compose.yml');
		expect(compose).toContain('nginx_rules:/etc/nginx/dedalo/docker');
		expect(compose).toContain(
			'./deploy/dedalo-media-rules.sh:/usr/local/bin/dedalo-media-rules.sh:ro',
		);
		expect(compose).toContain(
			'dedalo-media-rules.sh --source /srv/dedalo/media --dest /etc/nginx/dedalo/docker',
		);
		// the operator guide names those copies, and its check finds the site's includes (RDA-393)
		const guide = read('docs/install/docker.md');
		for (const path of Object.values(CONTAINER_MEDIA_RULES)) expect(guide).toContain(path);
		expect(guide).toContain('`dedalo_nginx_rules`');
		expect(guide).not.toContain('include /srv/dedalo/media');
		const check = guide.match(/nginx -T.*\| grep -n -E '([^']+)'/)?.[1] as string;
		const shown = dockerSite
			.split('\n')
			.filter((line) => new RegExp(check).test(line))
			.map((line) => line.trim());
		expect(shown.sort()).toEqual(
			Object.values(CONTAINER_MEDIA_RULES)
				.map((path) => `include ${path};`)
				.sort(),
		);
		// dedalo service must never mount nginx_rules
		const dedaloBlock = compose.slice(
			compose.indexOf('\n  dedalo:'),
			compose.indexOf('\n  nginx:'),
		);
		expect(dedaloBlock).not.toContain('nginx_rules');
		// Alpine BusyBox su fallback (no positional args after -c, zero arg-shift bug)
		const rulesScript = read('deploy/dedalo-media-rules.sh');
		expect(rulesScript).toContain('READER_TOOL="su"');
		expect(rulesScript).toContain('su -s /bin/sh "$READER" -c "exec head -c $bytes -- \'$qfile\'"');
		expect(rulesScript).not.toContain('fi\' -- "$bytes" "$file"');
	});

	test('SEC7-055: image updater verifies immutable digest, fails closed on multi-digest, cleans up and pins', () => {
		const lib = read('deploy/dedalo-image-lib.sh');
		expect(lib).toContain('[ "$count" -eq 1 ] || return 1');
		expect(lib).toContain('declared="$(dedalo_image_version_label "${1-}" "${2-}")"');
		const updater = read('deploy/dedalo-image-update.sh');
		// the tag left behind by an unverified image: measured in image_update_script_native
		// ("a run that did not re-pin leaves no tag on an image nobody checked")
		expect(updater).toContain('ref="$IMAGE@$DIGEST"');
		expect(updater).toContain('dc up -d --pull never dedalo backup');
	});

	test('SEC7-057: bootRunDecision stands still on ahead DB and blocks migrations on restorePending', () => {
		const ahead = { state: 'ahead' as const, installed: '7.1.0', code: '7.0.0' };
		expect(bootRunDecision(false, null, ahead)).toEqual({
			bootMigrations: false,
			onlineMigrations: false,
			resumeRun: false,
			confirmSentinel: false,
			confirmNeedsRestore: false,
		});
		const ok = { state: 'ok' as const, installed: '7.0.0', code: '7.0.0' };
		const restorePendingRun = {
			journal: {} as never,
			ownsBoot: false,
			restorePending: true,
			rollbackOrdered: false,
		};
		expect(bootRunDecision(false, restorePendingRun, ok)).toEqual({
			bootMigrations: false,
			onlineMigrations: false,
			resumeRun: false,
			confirmSentinel: true,
			confirmNeedsRestore: false,
		});
	});

	test('SEC7-058: build_database_version.build_install_version is superuser-only', async () => {
		expect(doorIsSuperusers('build_database_version.build_install_version')).toBe(true);
		const build = buildDatabaseWidget.apiActions?.build_install_version;
		expect(build).toBeDefined();
		await expect(build?.({}, NON_ROOT_ADMIN)).rejects.toMatchObject({
			code: 'perm.superuser_required',
		});
	});

	test('SEC7-059: legacy_passwords.migrate is superuser-only', async () => {
		expect(doorIsSuperusers('legacy_passwords.migrate')).toBe(true);
		await expect(migrate({ execute: false }, NON_ROOT_ADMIN)).rejects.toMatchObject({
			code: 'perm.superuser_required',
		});
	});
});

type MigrateResult = { data: Record<string, unknown> };

function migrate(options: Record<string, unknown>, principal: Principal): Promise<MigrateResult> {
	const action = legacyPasswordsWidget.apiActions?.migrate;
	if (action === undefined) throw new Error('legacy_passwords declares no migrate action');
	return action(options, principal) as Promise<MigrateResult>;
}

describe.if(DB_READY)('SEC7-059: the password migration, over scratch v6 accounts', () => {
	/** Dummy v6 key material: not this installation's, not anyone's. */
	const MATERIAL = { information: 'ZZ_WAVE8_INFORMATION_3310', infoKey: 'zz_wave8_entity_3310' };
	const ACCOUNTS = [999_000_811, 999_000_812];
	const options = (execute: boolean) => ({
		information: MATERIAL.information,
		info_key: MATERIAL.infoKey,
		after: (ACCOUNTS[0] as number) - 1,
		execute,
	});
	const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
	let activityBase = 0;
	let hash: ReturnType<typeof spyOn<typeof Bun.password, 'hash'>>;

	const sweepAccounts = () =>
		sql.unsafe(
			`DELETE FROM matrix_users WHERE section_tipo = 'dd128' AND section_id = ANY($1::bigint[])`,
			[ACCOUNTS],
		);

	beforeEach(async () => {
		await assertTestDatabase('sec7_wave8_ops_update_maint_native');
		legacyPasswordsTest.resetLegacyPasswordsThrottleForTest();
		const [row] = (await sql.unsafe(
			`SELECT COALESCE(MAX(section_id), 0) AS id FROM matrix_activity WHERE section_tipo = 'dd542'`,
		)) as { id: unknown }[];
		activityBase = Number(row?.id);
		await sweepAccounts();
		for (const id of ACCOUNTS) {
			const value = encryptLegacyPasswordForTest(`dummy-${id}`, MATERIAL);
			await sql.unsafe(
				`INSERT INTO matrix_users (section_id, section_tipo, string)
				 VALUES ($1, 'dd128', $2::text::jsonb)`,
				[id, JSON.stringify({ dd133: [{ id: 1, lang: 'lg-nolan', value }] })],
			);
		}
		hash = spyOn(Bun.password, 'hash');
	});
	afterEach(async () => {
		hash.mockRestore();
		resetBootStateForTest();
		await assertTestDatabase('sec7_wave8_ops_update_maint_native: sweep');
		await sweepAccounts();
		await sql.unsafe(
			`DELETE FROM matrix_activity WHERE section_tipo = 'dd542' AND section_id > $1
			  AND misc->'dd551'->0->'value'->>'action' = $2`,
			[activityBase, LEGACY_CONVERSION_ACTION],
		);
	});

	test('a dry run hashes nothing; the run that writes hashes each account', async () => {
		const dry = await migrate(options(false), ROOT);
		expect(dry.data).toMatchObject({ recoverable: ACCOUNTS.length, converted: 0 });
		expect(hash).toHaveBeenCalledTimes(0);

		const executed = await migrate(options(true), ROOT);
		expect(executed.data).toMatchObject({ converted: ACCOUNTS.length });
		expect(hash).toHaveBeenCalledTimes(ACCOUNTS.length);
	}, 60_000);

	test('single flight: while one call works a second is refused, and the next one is served', async () => {
		const release = Promise.withResolvers<string>();
		const working = Promise.withResolvers<void>();
		hash.mockImplementation(() => {
			working.resolve();
			return release.promise;
		});
		const first = migrate(options(true), ROOT);
		try {
			await working.promise;
			for (const execute of [false, true]) {
				await expect(migrate(options(execute), ROOT)).rejects.toMatchObject({
					code: 'rate.limited',
					publicMessage: expect.stringContaining('already in progress'),
				});
			}
		} finally {
			release.resolve('$argon2id$zz-wave8-stub');
			await first;
		}
		const after = await migrate(options(false), ROOT);
		expect(after.data).toMatchObject({ execute: false });
	}, 60_000);
});
