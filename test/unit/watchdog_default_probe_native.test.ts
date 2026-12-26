/**
 * RCY-401 — both watchdogs' needs_human escape hatch (RCX-069) rests on ONE curl flag,
 * `--fail-with-body`: with it a red /health still prints its body; with the common
 * `--fail`/`-f` it prints nothing, the "needs_human":true never reaches the grep, and a
 * failed boot migration is recycled (container) or restarted (systemd) every tick —
 * the exact loop RCX-069 closed. Every other gate stubs the probe so the body prints
 * whatever the flags, so the DEFAULT command was never run.
 *
 * Here the DEFAULT probe runs, unmodified, against a fake `curl` first on PATH that
 * behaves like the real one: exit 22 on the red, the body printed ONLY when argv holds
 * `--fail-with-body`. Mutants (the same default with `--fail` instead) must escalate —
 * that is what proves the fake discriminates.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { anonymousHealthView, buildHealthPayload } from '../../src/core/api/health_payload.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';

const REPO = join(import.meta.dir, '..', '..');
const CONTAINER = join(REPO, 'scripts', 'ops', 'container_watchdog.sh');
const SYSTEMD = join(REPO, 'deploy', 'dedalo-ts-watchdog.sh');
const NEEDS_HUMAN_BODY = '{"result":"error","needs_human":true,"data_version":"ahead"}';
const CLK_TCK = Number(Bun.spawnSync(['getconf', 'CLK_TCK']).stdout.toString().trim()) || 100;

const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) removeScratchDir(dir);
});

/** A bin dir with a real-curl-like `curl` (green while <dir>/green exists) and a logging `systemctl`. */
function fakeBin(dir: string): string {
	const bin = join(dir, 'bin');
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, 'curl'),
		`#!/usr/bin/env bash
if [ -f ${JSON.stringify(join(dir, 'green'))} ]; then printf '{"result":"ok"}'; exit 0; fi
for arg in "$@"; do
	if [ "$arg" = --fail-with-body ]; then printf '%s' '${NEEDS_HUMAN_BODY}'; exit 22; fi
done
exit 22
`,
	);
	writeFileSync(
		join(bin, 'systemctl'),
		`#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(join(dir, 'systemctl.log'))}\n`,
	);
	chmodSync(join(bin, 'curl'), 0o755);
	chmodSync(join(bin, 'systemctl'), 0o755);
	return bin;
}

/** A fake /proc with a readable PID 1 identity, so the container watchdog can arm. */
function fakeProc(dir: string): string {
	const proc = join(dir, 'proc');
	mkdirSync(join(proc, '1'), { recursive: true });
	mkdirSync(join(proc, 'sys', 'kernel', 'random'), { recursive: true });
	writeFileSync(join(proc, 'sys', 'kernel', 'random', 'boot_id'), 'b0b0\n');
	const fields = ['S', ...Array.from({ length: 18 }, () => '0'), '4242', '0'];
	writeFileSync(join(proc, '1', 'stat'), `1 (bun) ${fields.join(' ')}\n`);
	writeFileSync(join(proc, 'uptime'), `${4242 / CLK_TCK + 5000} 1.00\n`);
	return proc;
}

const THRESHOLD = Number(/^WATCHDOG_THRESHOLD=(\d+)$/m.exec(readFileSync(CONTAINER, 'utf8'))?.[1]);

/** Arm on a green, then THRESHOLD*2 reds; returns how many escalations happened. */
function containerEscalations(probeCmd: string | null): number {
	const dir = scratchDir('watchdog_default_probe', { realpath: true });
	scratch.push(dir);
	const bin = fakeBin(dir);
	const proc = fakeProc(dir);
	const escalations = join(dir, 'escalations');
	const run = () =>
		Bun.spawnSync(
			[
				CONTAINER,
				'--socket',
				join(dir, 'run', 'dedalo_ts.sock'),
				'--state-file',
				join(dir, 'state'),
				'--proc-root',
				proc,
				'--escalate-cmd',
				`echo recycled >> ${escalations}`,
				...(probeCmd === null ? [] : ['--probe-cmd', probeCmd]),
			],
			{
				env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);
	writeFileSync(join(dir, 'green'), '');
	expect(run().exitCode).toBe(0); // armed
	Bun.spawnSync(['rm', '-f', join(dir, 'green')]);
	for (let red = 1; red <= THRESHOLD * 2; red++) expect(run().exitCode).not.toBe(0);
	return existsSync(escalations)
		? readFileSync(escalations, 'utf8').split('\n').filter(Boolean).length
		: 0;
}

/** One red tick of the systemd watchdog `script`; returns what it asked systemctl to start. */
function systemdStarts(script: string): string {
	const dir = scratchDir('watchdog_default_probe_sd', { realpath: true });
	scratch.push(dir);
	const bin = fakeBin(dir);
	mkdirSync(join(dir, 'backups'), { recursive: true });
	const run = Bun.spawnSync(
		[
			'bash',
			script,
			'--socket',
			join(dir, 'run', 'dedalo_ts.sock'),
			'--backup-root',
			join(dir, 'backups'),
		],
		{
			env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);
	expect(run.exitCode).not.toBe(0); // red either way
	const log = join(dir, 'systemctl.log');
	return existsSync(log) ? readFileSync(log, 'utf8') : '';
}

describe('RCY-401 — the default probe keeps the body of a red /health', () => {
	test('container watchdog, DEFAULT probe: needs_human is never recycled', () => {
		expect(THRESHOLD).toBeGreaterThan(0);
		expect(containerEscalations(null)).toBe(0);
	});

	test('container watchdog, mutant probe with --fail: the same red IS recycled (the fake discriminates)', () => {
		const source = readFileSync(CONTAINER, 'utf8');
		const defaultProbe = /PROBE_CMD="(curl [^"]+)"/.exec(source)?.[1] ?? '';
		expect(defaultProbe).toContain('--fail-with-body');
		const mutant = defaultProbe
			.replace('--fail-with-body', '--fail')
			.replace('$SOCKET', '/nonexistent.sock');
		expect(containerEscalations(mutant)).toBeGreaterThan(0);
	});

	test('systemd watchdog, its own curl line: needs_human starts nothing', () => {
		expect(systemdStarts(SYSTEMD)).toBe('');
	});

	test('systemd watchdog, mutant with --fail: the same red starts the restart unit', () => {
		const dir = scratchDir('watchdog_mutant_script', { realpath: true });
		scratch.push(dir);
		const source = readFileSync(SYSTEMD, 'utf8');
		expect(source).toContain('curl --fail-with-body');
		const mutant = join(dir, 'dedalo-ts-watchdog.sh');
		writeFileSync(mutant, source.replace('curl --fail-with-body', 'curl --fail'));
		expect(systemdStarts(mutant)).toContain('start dedalo-ts-restart.service');
	});
});

/**
 * RCY-079 + S3-48 (OWNER 2026-12-12, listen first): a boot HOLDING for its database
 * answers red with "no_rollback":true. Over a PENDING code update the systemd
 * watchdog must not roll back (nothing judged the tree; a cut migration may have
 * moved the schema) — it restarts. Control: the same red WITHOUT the key rolls back.
 */
function systemdStartsOver(body: string): string {
	const dir = scratchDir('watchdog_no_rollback', { realpath: true });
	scratch.push(dir);
	const bin = join(dir, 'bin');
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash\nprintf '%s' '${body}'\nexit 22\n`);
	writeFileSync(
		join(bin, 'systemctl'),
		`#!/usr/bin/env bash\necho "$*" >> ${JSON.stringify(join(dir, 'systemctl.log'))}\n`,
	);
	chmodSync(join(bin, 'curl'), 0o755);
	chmodSync(join(bin, 'systemctl'), 0o755);
	const backups = join(dir, 'backups');
	mkdirSync(backups, { recursive: true });
	writeFileSync(
		join(backups, 'last_code_update.json'),
		'{"status":"pending","rollback_attempted":false}',
	);
	const run = Bun.spawnSync(
		['bash', SYSTEMD, '--socket', join(dir, 'run', 'dedalo_ts.sock'), '--backup-root', backups],
		{
			env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
			stdout: 'pipe',
			stderr: 'pipe',
		},
	);
	expect(run.exitCode).not.toBe(0);
	const log = join(dir, 'systemctl.log');
	return existsSync(log) ? readFileSync(log, 'utf8') : '';
}

describe('RCY-079 + S3-48 — a holding boot is never rolled back', () => {
	const WAITING = '{"result":"error","db":"down","boot_schema":"waiting","no_rollback":true}';
	test('pending update + no_rollback → restart, no rollback', () => {
		const started = systemdStartsOver(WAITING);
		expect(started).not.toContain('dedalo-ts-rollback.service');
		expect(started).toContain('start dedalo-ts-restart.service');
	});
	test('control: the same red without the key → the pending update is rolled back', () => {
		const started = systemdStartsOver('{"result":"error","db":"down","boot_schema":"waiting"}');
		expect(started).toContain('start dedalo-ts-rollback.service');
	});
	// RDA-059: the body the ENGINE builds, handed to the shipped script over a pending sentinel.
	const engineBody = (facts: Partial<Parameters<typeof buildHealthPayload>[0]>) =>
		JSON.stringify(
			anonymousHealthView(
				buildHealthPayload({
					dbOk: true,
					entity: 'e',
					requestId: 'r',
					installDigest: null,
					...facts,
				}),
			),
		);
	test('a confirmed code restore over a newer database → no rollback, no restart', () => {
		const ahead = { state: 'ahead', installed: '7.0.1', code: '7.0.0' } as const;
		expect(systemdStartsOver(engineBody({ bootSchema: 'skipped', dataVersion: ahead }))).toBe('');
	});
	test('a failed migration that did not move the schema → still rolled back', () => {
		const started = systemdStartsOver(engineBody({ bootSchema: 'failed', bootSchemaMoved: false }));
		expect(started).toBe('start dedalo-ts-rollback.service\n');
	});
});
