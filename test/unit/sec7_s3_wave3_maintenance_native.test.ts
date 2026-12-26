/**
 * Wave S3-3 regression gate — SEC7-225..SEC7-233 (B12_maintenance), measured by OUTCOME.
 *
 * Until RDA-1518 this file searched the sources for the spellings of the fixes, which
 * proves that a line exists and nothing about what an operator receives. What is measured
 * beside its own door is only NAMED here:
 *  - SEC7-225 update_code / update_ontology serve no shared secret: update_code_widget_native,
 *    serve_ontology_widget;
 *  - SEC7-226 set_maintenance_mode / set_notification: maintenance_widget_secret_state_native;
 *  - SEC7-227 the 0600 state file: server_state_torn_native;
 *  - SEC7-228 the backup log is created 0600 and never through a link: ops_backup;
 *  - SEC7-229 a socket path holding something else: ops_shutdown;
 *  - SEC7-230 who may write above a backup folder: install_host_identity_native;
 *  - SEC7-232 no redirect is followed: site_builder_status_native, tool_sitebuilder.
 */

import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unixSocketIsLive } from '../../src/config/unix_socket.ts';
import { opsGaugeProviders } from '../../src/core/api/counter_store.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { rollbackDropin, watchdogDropin } from '../../src/core/install/host/systemd/render.ts';
import { buildInstallPlan } from '../../src/core/install/install_plan.ts';
import * as retentionRegistry from '../../src/core/retention/registry.ts';
import {
	startRetentionScheduler,
	stopRetentionScheduler,
} from '../../src/core/retention/scheduler.ts';

const ROOT = join(import.meta.dir, '../..');
// short: a unix socket path has a length limit (macOS: 104 bytes)
const scratch = mkdtempSync(join(tmpdir(), 'w3_'));
/** The processes this file started: a failed test may leave one waiting. */
const started: { kill: (signal: 'SIGKILL') => void }[] = [];
afterAll(() => {
	for (const child of started) child.kill('SIGKILL');
	rmSync(scratch, { recursive: true, force: true });
});

const PRODUCTION = {
	route: 'production',
	instance: 'prado',
	server_name: 'prado.example.org',
	letsencrypt_email: 'ops@example.org',
	service_user: 'upfront_user',
};
const refusalsOf = (answers: Record<string, unknown>) =>
	buildInstallPlan({ ...PRODUCTION, ...answers }).errors.join('\n');

describe('SEC7-227 the state file has one writer at a time', () => {
	/**
	 * Each child writes ITS key again and again and reads it back: without the lock the
	 * other's read-modify-write puts an older value of it back, and the child sees it.
	 */
	const WRITER = `
import { existsSync, writeFileSync } from 'node:fs';
import { getServerState, setServerState } from ${JSON.stringify(join(ROOT, 'src/core/resolve/server_state.ts'))};
const [key, go] = process.argv.slice(2);
writeFileSync(go + '.' + key, '');
while (!existsSync(go)) Bun.sleepSync(2);
let lost = 0;
for (let i = 1; i <= 60; i++) {
	setServerState({ [key]: key + i });
	Bun.sleepSync(Math.random() * 4);
	if (getServerState()[key] !== key + i) lost += 1;
}
console.log('LOST ' + lost);
`;

	test('two processes writing different keys at once: both keep every value', async () => {
		const [script, go] = [join(scratch, 'writer.ts'), join(scratch, 'go')];
		const state = join(scratch, 'state', 'ts_state.json');
		mkdirSync(join(scratch, 'state'));
		chmodSync(join(scratch, 'state'), 0o755);
		writeFileSync(script, WRITER);
		const keys = ['information', 'info_key'];
		const children = keys.map((key) =>
			Bun.spawn([process.execPath, script, key, go], {
				cwd: ROOT,
				env: { ...process.env, DEDALO_TS_STATE_PATH: state },
				stdout: 'pipe',
				stderr: 'ignore',
			}),
		);
		started.push(...children);
		// both are up before either writes
		while (!keys.every((key) => existsSync(`${go}.${key}`))) await Bun.sleep(5);
		writeFileSync(go, '');
		for (const child of children) {
			const said = (await new Response(child.stdout).text()).trim().split('\n').pop();
			expect(said).toBe('LOST 0');
			expect(await child.exited).toBe(0);
		}
		const left = JSON.parse(readFileSync(state, 'utf8')) as Record<string, unknown>;
		expect(left.information).toBe('information60');
		expect(left.info_key).toBe('info_key60');
		// the folder that holds it is the service's alone, whatever it was
		expect(statSync(join(scratch, 'state')).mode & 0o777).toBe(0o700);
	}, 60_000);

	test('the image and the installer keep the private folder 0700', () => {
		// a Dockerfile has no smaller measure than its text; the image build runs it
		expect(readFileSync(join(ROOT, 'Dockerfile'), 'utf8')).toContain('chmod 0700 /private');
		expect(readFileSync(join(ROOT, 'src/core/install/config_persist.ts'), 'utf8')).toContain(
			'chmodSync(dir, 0o700)',
		);
	});
});

describe('SEC7-229 a socket is dead only when the kernel says so', () => {
	test('no file, and a socket nobody listens on: dead', async () => {
		expect(await unixSocketIsLive(join(scratch, 'none.sock'))).toBe(false);
		const left = join(scratch, 'left.sock');
		// killed, so the socket file stays behind with no listener
		const owner = Bun.spawn(
			[
				process.execPath,
				'-e',
				`Bun.listen({ unix: ${JSON.stringify(left)}, socket: { data() {} } });`,
			],
			{ stdout: 'ignore', stderr: 'ignore' },
		);
		started.push(owner);
		// the file appears at bind(), a moment before listen(): asked until it answers
		const deadline = Date.now() + 10_000;
		while (!(await unixSocketIsLive(left)) && Date.now() < deadline) await Bun.sleep(5);
		expect(await unixSocketIsLive(left)).toBe(true);
		owner.kill('SIGKILL');
		await owner.exited;
		expect(existsSync(left)).toBe(true);
		expect(await unixSocketIsLive(left)).toBe(false);
	}, 30_000);

	test.skipIf(process.getuid?.() === 0)('one it may not ask counts as live', async () => {
		const shut = join(scratch, 'shut');
		mkdirSync(shut);
		writeFileSync(join(shut, 'a.sock'), '');
		chmodSync(shut, 0o000);
		try {
			expect(await unixSocketIsLive(join(shut, 'a.sock'))).toBe(true);
		} finally {
			chmodSync(shut, 0o700);
		}
	});
});

describe('SEC7-230 a backup folder is a folder of its own', () => {
	test('a system tree, or anything under one, is refused', () => {
		for (const tree of ['/etc', '/usr', '/root', '/var/tmp', '/run']) {
			const value = `${tree}/dedalo/backups`;
			expect(refusalsOf({ backup_dir: value })).toContain(
				`backup_dir '${value}' is a system location (${tree})`,
			);
		}
	});

	test('a shared root is refused; a folder under it is not', () => {
		for (const root of ['/var/lib', '/var/www']) {
			expect(refusalsOf({ backup_dir: root })).toContain(
				`backup_dir '${root}' is a system location (${root})`,
			);
		}
		expect(refusalsOf({ backup_dir: '/srv/backups/prado' })).not.toContain('backup_dir');
	});
});

describe('SEC7-231 a path reaches a unit file whole or not at all', () => {
	const HOSTILE = ['a\nb', 'a\rb', 'a\tb', 'a\x7fb', 'a b', 'a/../b', 'a//b'];

	test('media, socket and certificate paths with a control character or a spare segment are refused', () => {
		const PATHS: Record<string, (part: string) => Record<string, unknown>> = {
			media_path: (part) => ({ media_path: `/data/${part}/dedalo/media` }),
			unix_socket: (part) => ({ unix_socket: `/data/${part}/dedalo.sock` }),
			tls_cert_path: (part) => ({
				tls_mode: 'files',
				tls_cert_path: `/data/${part}/full.pem`,
				tls_key_path: '/data/prado/key.pem',
			}),
		};
		for (const [name, answers] of Object.entries(PATHS)) {
			// the control: the same path, plain
			expect(refusalsOf(answers('prado')), name).not.toContain(`${name} '`);
			for (const part of HOSTILE) {
				expect(refusalsOf(answers(part)), `${name} ${JSON.stringify(part)}`).toContain(
					`${name} '/data/${part}/`,
				);
			}
		}
	});

	test('the units that name the socket quote it', () => {
		const { answers } = buildInstallPlan(PRODUCTION);
		const paths = { ...instancePaths(answers, 'pin', 'group'), socket: '/run/zz x/%h "q".sock' };
		for (const dropin of [rollbackDropin, watchdogDropin]) {
			expect(dropin(paths, '# stamp')).toContain('--socket "/run/zz x/%%h \\"q\\".sock"');
		}
	});
});

describe('SEC7-233 the retention scheduler', () => {
	interface Gauge {
		in_flight: boolean;
		failures: number;
		last_failure: { store: string; at: string } | null;
	}
	const gauge = async () => (await opsGaugeProviders().get('retention')?.()) as unknown as Gauge;

	test('a failed store is counted on /api/v1/counters, by name and never by its error text', async () => {
		const prune = spyOn(retentionRegistry, 'runRetention').mockImplementation(async () => {
			throw new Error('zz host.example role zz_owner');
		});
		try {
			startRetentionScheduler({ firstPassDelayMs: 3_600_000 });
			const before = await gauge();
			expect(before.in_flight).toBe(false);
			stopRetentionScheduler();
			startRetentionScheduler({ firstPassDelayMs: 0 });
			const deadline = Date.now() + 10_000;
			while (
				(prune.mock.calls.length === 0 || (await gauge()).in_flight) &&
				Date.now() < deadline
			) {
				await Bun.sleep(5);
			}
			const after = await gauge();
			expect(prune.mock.calls.length).toBeGreaterThan(0);
			expect(after.failures - before.failures).toBe(prune.mock.calls.length);
			expect(after.last_failure?.store).toBe(prune.mock.calls.at(-1)?.[0] as string);
			expect(JSON.stringify(after)).not.toContain('zz_owner');
		} finally {
			stopRetentionScheduler();
			prune.mockRestore();
		}
	}, 20_000);

	test('a daily pass that comes due while the last one still runs starts nothing', async () => {
		let release = (): void => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const prune = spyOn(retentionRegistry, 'runRetention').mockImplementation(async () => {
			await held;
			throw new Error('zz pass ended');
		});
		// the daily timer's own callback, fired by hand
		let daily = (): void => {};
		const interval = spyOn(globalThis, 'setInterval').mockImplementation(((
			callback: () => void,
		) => {
			daily = callback;
			return 0;
		}) as unknown as typeof setInterval);
		const settled = async () => {
			const deadline = Date.now() + 10_000;
			while ((await gauge()).in_flight && Date.now() < deadline) await Bun.sleep(5);
			return prune.mock.calls.length;
		};
		try {
			startRetentionScheduler({ firstPassDelayMs: 3_600_000 });
			daily();
			expect((await gauge()).in_flight).toBe(true);
			expect(prune).toHaveBeenCalledTimes(1);
			daily();
			expect(prune).toHaveBeenCalledTimes(1);
			release();
			const onePass = await settled();
			// the control: once it ended, the next one runs
			daily();
			expect(await settled()).toBe(onePass * 2);
		} finally {
			release();
			stopRetentionScheduler();
			interval.mockRestore();
			prune.mockRestore();
		}
	}, 30_000);

	test('stopped before its first pass, it never runs one', async () => {
		const prune = spyOn(retentionRegistry, 'runRetention').mockImplementation(async () => {
			throw new Error('must not run');
		});
		try {
			startRetentionScheduler({ firstPassDelayMs: 40 });
			stopRetentionScheduler();
			await Bun.sleep(120);
			expect(prune).not.toHaveBeenCalled();
		} finally {
			prune.mockRestore();
		}
	});
});
