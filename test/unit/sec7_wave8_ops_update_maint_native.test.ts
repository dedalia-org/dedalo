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
 *                        superuser-only and calls admitMaintenanceLane.
 *   SEC7-059:            legacy_passwords.migrate is superuser-only, single-flight,
 *                        rate-throttled on dry-runs, and skips Argon2id on dry-run.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	__test as legacyPasswordsTest,
	widget as legacyPasswordsWidget,
} from '../../src/core/area_maintenance/widgets/legacy_passwords.ts';
import { CONTAINER_MEDIA_RULES } from '../../src/core/install/host/stack/layout.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { doorIsSuperusers } from '../../src/core/update/door_class.ts';
import { bootRunDecision } from '../../src/core/update/run/boot.ts';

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

	test('SEC7-058: build_database_version.build_install_version is superuser-only and lane-admitted', () => {
		expect(doorIsSuperusers('build_database_version.build_install_version')).toBe(true);
		const source = read('src/core/area_maintenance/widgets/build_database_version.ts');
		expect(source).toContain(
			"requireDoorSuperuser('build_database_version.build_install_version', principal)",
		);
		expect(source).toContain("admitMaintenanceLane('maintenance', principal.userId");
	});

	test('SEC7-059: legacy_passwords.migrate is superuser-only and skips Argon2id on dry-run', async () => {
		expect(doorIsSuperusers('legacy_passwords.migrate')).toBe(true);
		legacyPasswordsTest.resetLegacyPasswordsThrottleForTest();
		const migrateAction = legacyPasswordsWidget.apiActions?.migrate;
		expect(migrateAction).toBeDefined();
		await expect(migrateAction?.({ execute: false }, NON_ROOT_ADMIN)).rejects.toMatchObject({
			code: 'perm.superuser_required',
		});
		const migrationSource = read('src/core/security/legacy_password_migration.ts');
		expect(migrationSource).toContain('if (options.execute !== true) {');
		expect(migrationSource).toContain('decryptLegacyPassword(row.password, material)');
	});
});
