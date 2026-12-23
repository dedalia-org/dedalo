/**
 * Wave S3-6 (B11_deploy_updater) regression tests: SEC7-206..224
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7-206..224: deploy scripts, nginx templates, CI & updater hardening', () => {
	test('SEC7-206: dedalo-media-rules.sh isolates runuser/su with env -i, </dev/null 2>/dev/null, fd closure, outer timeout', () => {
		const sh = read('deploy/dedalo-media-rules.sh');
		expect(sh).toContain('env -i PATH=/usr/bin:/bin LC_ALL=C');
		expect(sh).toContain('3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-');
		expect(sh).toContain('</dev/null 2>/dev/null');
	});

	test('SEC7-207: install.sh closes fds 3-9 before owner bun install', () => {
		const sh = read('install.sh');
		expect(sh).toContain('3<&- 4<&- 5<&- 6<&- 7<&- 8<&- 9<&-');
	});

	test('SEC7-208 & SEC7-209: nginx templates gate POST case-sensitively, apply API rate limit, and drop unknown port-80 Hosts', () => {
		for (const file of [
			'deploy/nginx.conf',
			'deploy/nginx.docker.conf',
			'deploy/nginx.simple-tls.conf.tpl',
		]) {
			const conf = read(file);
			expect(conf, `${file} default_server 444`).toContain('listen 80 default_server;');
			expect(conf, `${file} return 444`).toContain('return 444;');
			expect(conf, `${file} case-sensitive POST`).toContain('~ "^POST:multipart/form-data"');
		}
		expect(read('deploy/nginx.simple.conf')).toContain('~ "^POST:multipart/form-data"');
		expect(read('deploy/nginx.simple.conf')).toContain(
			'limit_req zone=dedalo_api burst=40 nodelay;',
		);
		expect(read('deploy/nginx.docker.conf')).toContain(
			'limit_req zone=dedalo_docker_api burst=40 nodelay;',
		);
		expect(read('src/core/install/host/web/body_limits.ts')).toContain('^POST:');
		expect(read('src/core/install/host/web/nginx.ts')).toContain(
			'limit_req zone=dedalo_${name}_api burst=40 nodelay;',
		);
	});

	test('SEC7-210/211/212/214/215/216: compose, CI workflows & tmp isolation', () => {
		expect(read('deploy/docker-compose.qnap-dev.yml')).toContain('StrictHostKeyChecking=yes');
		expect(read('deploy/docker-compose.qnap-dev.yml')).toContain('/ssh/known_hosts:ro');
		expect(read('.github/workflows/security.yml')).toContain('FETCH_HEAD:.gitleaks.toml');
		expect(read('.github/workflows/ci-image.yml')).toContain('amd64_digest');
		expect(read('.github/workflows/ci-image.yml')).toContain('$IMAGE@$AMD64_DIGEST');
		expect(read('docker-compose.simple.yml')).toContain('letsencrypt:/etc/letsencrypt:ro');
		expect(read('docker-compose.simple.yml')).toContain('certbot_www:/var/www/certbot:ro');
		expect(read('scripts/ci/hosted_env.sh')).toContain('mktemp -d');
		expect(read('scripts/ci/instance_tier.sh')).toContain('mktemp -d');
		expect(read('test/helpers/suite_mariadb.ts')).toContain('socketDirStat.isSymbolicLink()');
	});

	test('SEC7-213/217/218/219/220/221/222/223/224: updater, rollback & transform hardening', () => {
		expect(read('scripts/ci/image_release.ts')).toContain('assembled index child digests');
		expect(read('src/core/update/code_build.ts')).toContain('build.lock');
		expect(read('src/core/update/code_build.ts')).toContain('randomUUID()');
		expect(read('deploy/dedalo-code-rollback.sh')).toContain('mktemp "$SENTINEL.rollback.XXXXXX"');
		expect(read('deploy/dedalo-code-rollback.sh')).toContain('(set -C; : >"$RESTORING")');
		expect(read('src/core/update/run/journal.ts')).toContain('readableInFlightRun');
		expect(read('src/core/update/run/boot.ts')).toContain('readableInFlightRun');
		expect(read('src/core/update/run/executor.ts')).toContain('readableInFlightRun');
		expect(read('src/core/update/code_update.ts')).toContain('zipinfo mode/size line count');
		expect(read('src/core/update/run/start.ts')).toContain("item.channel === 'dev'");
		expect(read('src/core/update/image_update_channel.ts')).toContain('CHANNEL_LOCK_FILE');
		expect(read('src/core/update/image_update_request.ts')).toContain('requestOutstanding(dir)');
		expect(read('src/core/update/transform/tables.ts')).toContain('carryCounterHighWaterMark');
		expect(read('src/core/db/matrix_write.ts')).toContain('matrix_counter_dd');

		// SEC7-221: ROLLED_BACK_CODE must persist before rollbackCode and must not lift maintenance early.
		const exec = read('src/core/update/run/executor.ts');
		const idx = exec.indexOf("if (exit === 'ROLLED_BACK_CODE')");
		expect(idx).toBeGreaterThan(0);
		const block = exec.slice(idx, exec.indexOf('\n\t}\n', idx));
		expect(block).not.toContain('effects.maintenance.set(');
		expect(block.indexOf('saved(effects, ended)')).toBeLessThan(
			block.indexOf('effects.rollbackCode(ended)'),
		);
		// the lifting, by the tree that stays: update_run_boot_state_machine_native
	});
});
