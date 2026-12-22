/**
 * Wave S3-3 regression gate — SEC7-225..SEC7-233 (B12_maintenance).
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { __test as schedulerTest } from '../../src/core/retention/scheduler.ts';

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7 S3 Wave 3 — B12_maintenance invariants', () => {
	test('SEC7-225: update_code and update_ontology strip shared-secret code from server entries', () => {
		const code = read('src/core/area_maintenance/widgets/update_code.ts');
		expect(code).toContain('const { code: _redactedCode, ...publicServer } = server;');
		expect(code).toContain('...publicServer,');

		const ont = read('src/core/area_maintenance/widgets/update_ontology.ts');
		expect(ont).toContain("if (server.code !== 'localhost')");
		expect(ont).toContain('delete server.code;');
	});

	test('SEC7-226: check_config set_maintenance_mode & set_notification return servedStateOf(state)', () => {
		const src = read('src/core/area_maintenance/widgets/check_config.ts');
		expect(src.split('extend: { state: servedStateOf(state) }').length - 1).toBe(2);
		expect(src).not.toContain('extend: { state }');
	});

	test('SEC7-227: ts_state.json uses 0o600 + cross-process lock; privateDir enforced 0o700', () => {
		const state = read('src/core/resolve/server_state.ts');
		expect(state).toContain('STATE_FILE_MODE = 0o600');
		expect(state).toContain('STATE_DIR_MODE = 0o700');
		expect(state).toContain('function withStateLock');
		expect(state).toContain("openSync(lockPath, 'wx', 0o600)");
		expect(state).toContain('chmodSync(path, STATE_FILE_MODE)');

		const persist = read('src/core/install/config_persist.ts');
		expect(persist).toContain('chmodSync(dir, 0o700)');

		const docker = read('Dockerfile');
		expect(docker).toContain('chmod 0700 /private');
	});

	test('SEC7-228: backup.ts pre-creates stderr log 0o600 O_EXCL/O_NOFOLLOW & tightens backupDir', () => {
		const src = read('src/core/area_maintenance/backup.ts');
		expect(src).toContain('constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL');
		expect(src).toContain('O_NOFOLLOW');
		expect(src).toContain('0o600');
		expect(src).toContain('chmodSync(backupDir, 0o700)');
	});

	test('SEC7-229: unixSocketIsLive fails closed on non-ECONNREFUSED/ENOENT; bindSocketListener checks isSocket()', () => {
		const sock = read('src/config/unix_socket.ts');
		expect(sock).toContain("return code !== 'ECONNREFUSED' && code !== 'ENOENT';");
		expect(sock).toContain('return true;');

		const srv = read('src/server.ts');
		expect(srv).toContain('if (!lstatSync(socketPath).isSocket())');
	});

	test('SEC7-230: backupDirErrors rejects SYSTEM_TREES/SHARED_ROOTS; ancestorRules checks backupAncestors', () => {
		const val = read('src/core/install/install_validation.ts');
		const fn = val.slice(
			val.indexOf('function backupDirErrors'),
			val.indexOf('function reservedPlaces'),
		);
		expect(fn).toContain('SYSTEM_TREES.find');
		expect(fn).toContain('SHARED_ROOTS.find');

		const rules = read('src/core/install/host/production/identity_rules.ts');
		expect(rules).toContain('input.account.backupAncestors');

		const id = read('src/core/install/host/production/identity.ts');
		expect(id).toContain('(fact.mode & 0o002) === 0');
	});

	test('SEC7-231: install_validation normalizes media/socket/TLS paths; systemd quotes paths.socket', () => {
		const val = read('src/core/install/install_validation.ts');
		expect(val.split('/[\\x00-\\x1f\\x7f]/.test(value)').length - 1).toBeGreaterThanOrEqual(2);

		const ren = read('src/core/install/host/systemd/render.ts');
		expect(ren.split('systemdQuoted(paths.socket)').length - 1).toBeGreaterThanOrEqual(2);
	});

	test('SEC7-232: site_builder_status and daemon_client set redirect: error on fetch()', () => {
		const status = read('src/core/area_maintenance/widgets/site_builder_status.ts');
		expect(status).toContain("redirect: 'error'");

		const dc = read('tools/tool_sitebuilder/server/daemon_client.ts');
		expect(dc.split("redirect: 'error'").length - 1).toBeGreaterThanOrEqual(3);
	});

	test('SEC7-233: retention scheduler guards overlap, clears firstTimer, tracks failure counter', () => {
		const src = read('src/core/retention/scheduler.ts');
		expect(src).toContain('if (inFlight) return;');
		expect(src).toContain('if (firstTimer !== null) clearTimeout(firstTimer);');
		expect(src).toContain('retentionFailureCount += 1;');
		expect(src).toContain('function retentionSchedulerStats()');
		expect(schedulerTest.retentionSchedulerStats()).toHaveProperty('failures');
	});
});
