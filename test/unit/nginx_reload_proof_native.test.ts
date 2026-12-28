/**
 * "RELOADED" IS SAID ONLY WHEN nginx TOOK THE CONFIGURATION (VM check of RC1, D1).
 *
 * beta.10 keyed the rate zones by a map variable; a later release kept their names and
 * changed the key. nginx refuses that at the reload — `[emerg]`, the whole old configuration
 * kept — while `nginx -t` passes and `systemctl reload` answers 0, so every door that
 * reloaded it reported a site, a certificate or a media rule nobody was served.
 *
 * deploy/dedalo-nginx-reload.sh is the check, EXECUTED here:
 *  (1) on a REAL nginx (a private instance, scratch dir, high port): the beta.10 zones
 *      replaced by the same names under another key are refused, and by this release's
 *      zones are taken — with an old worker still finishing a request;
 *  (2) on a planted /proc, for what a real nginx cannot be asked on demand: another
 *      master's worker, a cache helper, several workers, an unknown master, the pid file
 *      a container has;
 *  (3) its text is ONE: the two scripts that travel alone carry the same bytes, and the
 *      form deploy/dedalo-tls-rotate.sh sends into the container runs in a plain sh.
 *
 * nginx is REQUIRED on Linux (the CI image ships it); elsewhere a missing one skips (1).
 * DB-FREE.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort } from '../../scripts/lib/web_server_harness.ts';
import { nginxRateZoneLines } from '../../src/core/install/host/web/nginx.ts';

const DEPLOY = join(import.meta.dir, '..', '..', 'deploy');
const SCRIPT = readFileSync(join(DEPLOY, 'dedalo-nginx-reload.sh'), 'utf8');
const NGINX =
	Bun.which('nginx') ?? Bun.which('nginx', { PATH: '/usr/sbin:/usr/local/sbin:/opt/homebrew/bin' });
const SHELLS = ['/bin/dash', '/bin/bash', '/bin/sh'].filter((path) => existsSync(path));

const BASE = mkdtempSync(join(tmpdir(), 'dedalo-nginx-reload-'));
const started: string[] = [];
afterAll(() => {
	for (const dir of started) nginx(dir, ['-s', 'stop']);
	rmSync(BASE, { recursive: true, force: true });
});

const BEGIN = '# BEGIN nginx reload proof\n';
const END = '# END nginx reload proof\n';

function blockOf(text: string): string {
	return text.slice(text.indexOf(BEGIN), text.indexOf(END) + END.length);
}

/** `text` with `from` replaced everywhere; it must be there. */
function replaced(text: string, from: string, to: string): string {
	expect(text).toContain(from);
	return text.replaceAll(from, to);
}

/** The script with a short wait (the shipped 30 s, asserted by the replacement). */
const quick = (text: string, looks = 2): string => replaced(text, '_left=30', `_left=${looks}`);

function executable(path: string, text: string): string {
	writeFileSync(path, text);
	chmodSync(path, 0o755);
	return path;
}

function run(argv: string[], bin: string): { code: number | null; out: string; err: string } {
	const proc = Bun.spawnSync(argv, {
		stdout: 'pipe',
		stderr: 'pipe',
		env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` },
	});
	return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

test('one text: the three scripts carry the same check', () => {
	const block = blockOf(SCRIPT);
	expect(block.length).toBeGreaterThan(2000);
	for (const name of ['dedalo-media-rules.sh', 'dedalo-tls-rotate.sh'])
		expect(blockOf(readFileSync(join(DEPLOY, name), 'utf8')), name).toBe(block);
});

// ── (1) a real nginx ────────────────────────────────────────────────────────

/** beta.10's zones (src/core/install/host/web/nginx.ts at v7.0.0-beta.10). */
const BETA10 = [
	'map $http_content_range $dedalo_museo_api_key { "" $binary_remote_addr; default ""; }',
	'map $http_content_range $dedalo_museo_upload_key { "" ""; default $binary_remote_addr; }',
	'limit_req_zone $dedalo_museo_api_key zone=dedalo_museo_api:10m rate=20r/s;',
	'limit_req_zone $dedalo_museo_upload_key zone=dedalo_museo_upload:10m rate=100r/s;',
];

function nginx(dir: string, args: string[]) {
	const proc = Bun.spawnSync([NGINX as string, '-p', dir, '-c', join(dir, 'nginx.conf'), ...args], {
		stdout: 'pipe',
		stderr: 'pipe',
	});
	return { code: proc.exitCode, err: proc.stderr.toString() };
}

function configure(dir: string, port: number, zones: readonly string[], said: string): void {
	writeFileSync(
		join(dir, 'nginx.conf'),
		[
			`pid ${dir}/nginx.pid;`,
			`error_log ${dir}/error.log notice;`,
			'worker_processes 1;',
			'events { worker_connections 64; }',
			'http {',
			'access_log off;',
			...['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map(
				(name) => `${name}_temp_path ${dir}/${name};`,
			),
			...zones,
			`server { listen 127.0.0.1:${port}; location / { limit_req zone=${/zone=(\w+_api\w*):/.exec(zones.join('\n'))?.[1]} burst=5; return 200 "${said}"; } }`,
			'}',
		].join('\n'),
	);
}

/** `systemctl` over the private instance: its master, and a reload that only signals it. */
function fakeSystemctl(dir: string): string {
	const bin = join(dir, 'bin');
	mkdirSync(bin);
	executable(
		join(bin, 'systemctl'),
		`#!/bin/sh\ncase "$1" in show) cat '${dir}/nginx.pid' ;; reload) '${NGINX}' -p '${dir}' -c '${dir}/nginx.conf' -s reload ;; *) exit 9 ;; esac\n`,
	);
	return bin;
}

const nginxMissing = NGINX === null;
if (nginxMissing)
	test('nginx is there where the gate must run', () => {
		expect(process.platform === 'linux' ? 'nginx missing on PATH' : 'present').toBe('present');
	});

describe.skipIf(nginxMissing)('(1) a real nginx', () => {
	test('the same zone names under another key are refused and said; new names are taken, a draining worker beside', async () => {
		const dir = mkdtempSync(join(BASE, 'real_'));
		const port = freePort();
		const bin = fakeSystemctl(dir);
		const script = executable(join(dir, 'reload.sh'), quick(SCRIPT));
		const said = async () =>
			await (await fetch(`http://127.0.0.1:${port}/`, { headers: { connection: 'close' } })).text();

		configure(dir, port, BETA10, 'beta.10');
		expect(nginx(dir, [])).toMatchObject({ code: 0 });
		started.push(dir);
		expect(await said()).toBe('beta.10');

		const now = nginxRateZoneLines('museo');
		const sameNames = now.map((line) => line.replace(/_ip:/, ':'));
		expect(sameNames.join()).toContain('$binary_remote_addr zone=dedalo_museo_api:');
		configure(dir, port, sameNames, 'refused');
		// what misled every door: the test passes, and so does the reload command
		expect(nginx(dir, ['-t']).code).toBe(0);
		expect(nginx(dir, ['-s', 'reload']).code).toBe(0);
		const refused = run(['/bin/sh', script, 'nginx'], bin);
		expect(refused.code).toBe(4);
		expect(refused.out).toBe('');
		expect(refused.err).toContain('nginx KEPT ITS PREVIOUS CONFIGURATION');
		expect(refused.err).toContain('systemctl restart nginx');
		expect(readFileSync(join(dir, 'error.log'), 'utf8')).toMatch(
			/\[emerg\].*"dedalo_museo_api" uses the "\$binary_remote_addr" key while previously/,
		);
		expect(await said()).toBe('beta.10');

		// an open request keeps the old worker alive, "shutting down", past the reload
		const held = connect(port, '127.0.0.1');
		await new Promise<void>((done) => held.once('connect', () => done()));
		held.write('GET / HTTP/1.1\r\nHost: a\r\n');
		await Bun.sleep(100);
		configure(dir, port, now, 'taken');
		const taken = run(['/bin/sh', script, 'nginx'], bin);
		expect({ code: taken.code, err: taken.err.replace(/.*signal process started\n/, '') }).toEqual({
			code: 0,
			err: '',
		});
		expect(taken.out).toContain('runs on the new configuration');
		// the old worker stops accepting a moment after the new one starts: until then EITHER
		// answers, so the first new answer is the proof and a second question is not asked
		let answer = await said();
		for (let look = 0; look < 50 && answer !== 'taken'; look += 1) {
			await Bun.sleep(100);
			answer = await said();
		}
		expect(answer).toBe('taken');
		held.destroy();
	}, 60_000);
});

// ── (2) a planted /proc ─────────────────────────────────────────────────────

/** A scene: a /proc, a `systemctl` whose reload does `reload` (shell) and answers its exit. */
function scene(reload: string, options: { main?: string; pidFile?: string } = {}) {
	const dir = mkdtempSync(join(BASE, 'proc_'));
	const proc = join(dir, 'proc');
	const plant = join(dir, 'plant');
	executable(
		plant,
		`#!/bin/sh\nmkdir -p '${proc}'/"$1"\nprintf 'Name:\\tnginx\\nState:\\tS\\nPPid:\\t%s\\nUid:\\t0\\n' "$2" > '${proc}'/"$1"/status\nprintf '%s\\000' "$3" > '${proc}'/"$1"/cmdline\n`,
	);
	const add = (pid: number, parent: number, title: string) =>
		Bun.spawnSync([plant, `${pid}`, `${parent}`, title]);
	add(1, 0, 'init');
	add(100, 1, 'nginx: master process /usr/sbin/nginx');
	add(101, 100, 'nginx: worker process');
	add(102, 100, 'nginx: worker process is shutting down');
	add(200, 1, 'nginx: master process /opt/other/nginx');
	add(201, 200, 'nginx: worker process');
	mkdirSync(join(proc, 'self'));
	writeFileSync(join(proc, 'self/status'), 'PPid:\t1\n');
	const bin = join(dir, 'bin');
	mkdirSync(bin);
	executable(
		join(bin, 'systemctl'),
		`#!/bin/sh\ncase "$1" in show) echo '${options.main ?? '100'}' ;; reload) ${reload.replaceAll('plant ', `'${plant}' `)} ;; esac\n`,
	);
	if (options.pidFile !== undefined) writeFileSync(join(dir, 'nginx.pid'), options.pidFile);
	const text = replaced(
		replaced(quick(SCRIPT, 1), '/proc', proc),
		'/run/nginx.pid /var/run/nginx.pid',
		`${dir}/none.pid ${dir}/nginx.pid`,
	);
	return { dir, bin, script: executable(join(dir, 'reload.sh'), text), text };
}

const NEW_WORKER = "plant 103 100 'nginx: worker process'";

describe.each(SHELLS)('(2) a planted /proc, %s', (shell) => {
	const codeOf = (reload: string, options = {}) => {
		const it = scene(reload, options);
		return run([shell, it.script], it.bin);
	};

	test('a new worker of the same master, old ones still there: taken', () => {
		expect(codeOf(NEW_WORKER)).toMatchObject({ code: 0, err: '' });
	});

	test('a new worker that comes later is waited for', () => {
		expect(codeOf(`(sleep 0.5; ${NEW_WORKER}) >/dev/null 2>&1 &`).code).toBe(0);
	});

	test('nothing new, only a cache helper, only another nginx’s worker: not taken', () => {
		for (const reload of [
			'true',
			"plant 103 100 'nginx: cache manager process'",
			"plant 103 200 'nginx: worker process'",
			"plant 103 100 'php-fpm: worker process'",
		]) {
			const run = codeOf(reload);
			expect(run.code, reload).toBe(4);
			expect(run.err, reload).toContain('KEPT ITS PREVIOUS CONFIGURATION');
		}
	});

	test('the reload command fails: 1, and no word about a kept configuration', () => {
		expect(codeOf('echo no >&2; exit 5')).toEqual({ code: 1, out: '', err: 'no\n' });
	});

	test('the master from the pid file when systemd names none; unknown: never "done"', () => {
		expect(codeOf(NEW_WORKER, { main: '0', pidFile: '100\n' }).code).toBe(0);
		const unknown = codeOf(NEW_WORKER, { main: '0' });
		expect(unknown.code).toBe(1);
		expect(unknown.err).toContain('it is not known whether');
	});
});

test('a unit name that is no unit name is refused before anything runs', () => {
	const it = scene(NEW_WORKER);
	for (const unit of ['--now', 'a b', 'x;y'])
		expect(run(['/bin/sh', it.script, unit], it.bin).code, unit).toBe(2);
});

// ── (3) the form sent into the container ────────────────────────────────────

test('(3) bash’s own print of the functions, as dedalo-tls-rotate.sh sends it, runs in a plain sh', () => {
	const rotate = readFileSync(join(DEPLOY, 'dedalo-tls-rotate.sh'), 'utf8');
	const sent = 'declare -f nginx_master nginx_workers nginx_takes';
	expect(rotate).toContain(`sh -c "$(${sent})\nnginx_takes '' nginx -s reload"`);
	for (const [reload, code] of [
		[NEW_WORKER, 0],
		['true', 4],
	] as const) {
		const it = scene(reload, { pidFile: '100' });
		const printed = run(['/bin/bash', '-c', `${blockOf(it.text)}\n${sent}`], it.bin).out;
		expect(printed).toContain('nginx_takes ()');
		for (const shell of SHELLS) {
			const again = scene(reload, { pidFile: '100' });
			const text = printed.replaceAll(it.dir, again.dir);
			expect(
				run([shell, '-c', `${text}\nnginx_takes '' systemctl reload nginx`], again.bin).code,
				`${shell} ${reload}`,
			).toBe(code);
		}
	}
});
