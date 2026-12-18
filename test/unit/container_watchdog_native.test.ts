/**
 * BEHAVIOURAL GATE — the container watchdog is the consumer of /health's 503
 * on a docker host (P2-33 / OPS-09).
 *
 * The tripwire next door asserts that both shipped stacks CALL
 * scripts/ops/container_watchdog.sh and that its threshold matches their
 * `retries`. That is a wiring claim. This gate RUNS the script — with the probe
 * and the escalation injected, so it needs neither an engine nor docker — and
 * asserts the four behaviours the stacks depend on:
 *
 *   1. green            → exit 0, nothing escalated (the healthy path);
 *   2. red after green  → exit non-zero every time, escalating EXACTLY at the
 *                         declared threshold, exactly once;
 *   3. never green      → never escalates, however long it stays red (the boot
 *                         and browser-wizard case: no database yet, /health red
 *                         for as long as the operator takes to fill the form);
 *   4. a green RESETS the counter, so intermittent reds do not accumulate into
 *      a recycle.
 *
 * THE LIMIT, stated: the escalation is injected here, so what is measured is
 * the DECISION, not that `kill -TERM 1` reaches the engine in a container.
 */

import { describe, expect, test } from 'bun:test';
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHealthPayload } from '../../src/core/api/health_payload.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'ops', 'container_watchdog.sh');

const source = readFileSync(SCRIPT, 'utf8');
const THRESHOLD = Number(/^WATCHDOG_THRESHOLD=(\d+)$/m.exec(source)?.[1]);

/** The clock ticks per second the script divides PID 1's start time by. */
const CLK_TCK = Number(Bun.spawnSync(['getconf', 'CLK_TCK']).stdout.toString().trim()) || 100;

/**
 * A fake `/proc` (the script's --proc-root seam): the kernel boot id, the uptime
 * and PID 1's stat. `pid1Age` seconds since PID 1 started; `pid1Start` ticks
 * since boot (the identity a restart changes). null boot id = unreadable.
 */
function plantProc(
	dir: string,
	{ pid1Start = 4242, pid1Age = 5000, bootId = 'b0b0' as string | null } = {},
): string {
	const proc = join(dir, 'proc');
	mkdirSync(join(proc, '1'), { recursive: true });
	mkdirSync(join(proc, 'sys', 'kernel', 'random'), { recursive: true });
	const bootIdFile = join(proc, 'sys', 'kernel', 'random', 'boot_id');
	if (bootId === null) rmSync(bootIdFile, { force: true });
	else writeFileSync(bootIdFile, `${bootId}\n`);
	// field 22 (starttime) counted after the parenthesised comm, which may hold spaces
	const fields = ['S', ...Array.from({ length: 18 }, () => '0'), String(pid1Start), '0'];
	writeFileSync(join(proc, '1', 'stat'), `1 (bun main) ${fields.join(' ')}\n`);
	writeFileSync(join(proc, 'uptime'), `${pid1Start / CLK_TCK + pid1Age}.00 1.00\n`);
	return proc;
}

/**
 * One probe run. Returns the exit code and how many escalations exist so far.
 * `redBody`: what a red probe prints (curl --fail-with-body), default nothing.
 * The fake /proc is planted once per dir (a stable PID 1) unless the test planted its own.
 */
function probe(dir: string, green: boolean, redBody = ''): { code: number; escalations: number } {
	const state = join(dir, 'state');
	const marker = join(dir, 'escalations');
	const body = join(dir, 'body');
	writeFileSync(body, redBody);
	const proc = existsSync(join(dir, 'proc')) ? join(dir, 'proc') : plantProc(dir);
	const run = Bun.spawnSync([
		SCRIPT,
		'--socket',
		join(dir, 'run', 'dedalo_ts.sock'),
		'--proc-root',
		proc,
		'--state-file',
		state,
		'--probe-cmd',
		green ? 'true' : `cat ${body}; false`,
		'--escalate-cmd',
		`echo recycled >> ${marker}`,
	]);
	const escalations = existsSync(marker)
		? readFileSync(marker, 'utf8').split('\n').filter(Boolean).length
		: 0;
	return { code: run.exitCode, escalations };
}

describe('the container watchdog acts on a red /health', () => {
	test('anti-vacuity: the script under test is real and declares a threshold', () => {
		expect(source.length, 'the watchdog script is empty').toBeGreaterThan(800);
		expect(THRESHOLD, 'no WATCHDOG_THRESHOLD literal in the script').toBeGreaterThanOrEqual(2);
	});

	test('RCX-069: a red the server marks needs_human is never recycled, however long it lasts', () => {
		const unreachable = JSON.stringify(
			buildHealthPayload({
				dbOk: true,
				entity: 'zzwatchdoghealth',
				installDigest: null,
				requestId: 'r',
				bootSchema: 'skipped',
				dataVersion: { state: 'unreachable', installed: '6.9.1', code: '7.0.0' },
			}),
		);
		expect(unreachable).toContain('"needs_human":true');
		const dir = mkdtempSync(join(tmpdir(), 'dedalo-watchdog-'));
		try {
			expect(probe(dir, true).code).toBe(0); // arm
			for (let red = 1; red <= THRESHOLD * 3; red++) {
				const step = probe(dir, false, unreachable);
				expect(step.code).not.toBe(0);
				expect(step.escalations, `boot-fact red #${red} recycled the engine`).toBe(0);
			}
			// …while an ordinary red (database down) still escalates at the threshold
			const down = JSON.stringify(
				buildHealthPayload({
					dbOk: false,
					entity: 'zzwatchdoghealth',
					installDigest: null,
					requestId: 'r',
				}),
			);
			expect(down).not.toContain('needs_human');
			let last = { code: 0, escalations: 0 };
			for (let red = 1; red <= THRESHOLD; red++) last = probe(dir, false, down);
			expect(last.escalations).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('a green probe exits 0 and escalates nothing', () => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo-watchdog-'));
		try {
			const first = probe(dir, true);
			expect(first.code).toBe(0);
			expect(first.escalations).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('red after a green escalates exactly at the threshold, exactly once', () => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo-watchdog-'));
		try {
			expect(probe(dir, true).code).toBe(0); // arm
			for (let red = 1; red < THRESHOLD; red++) {
				const step = probe(dir, false);
				expect(step.code, `red #${red} must report unhealthy`).not.toBe(0);
				expect(
					step.escalations,
					`red #${red} of ${THRESHOLD} escalated early — one blip would recycle the engine`,
				).toBe(0);
			}
			const last = probe(dir, false);
			expect(last.code).not.toBe(0);
			expect(
				last.escalations,
				`red #${THRESHOLD} did not recycle the engine — nothing consumes the 503`,
			).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('a container that never answered green is never recycled', () => {
		// The install wizard has no database, so /health is red for as long as the
		// operator takes. Recycling underneath them would be sabotage.
		const dir = mkdtempSync(join(tmpdir(), 'dedalo-watchdog-'));
		try {
			let last = { code: 0, escalations: 0 };
			for (let red = 0; red < THRESHOLD * 3; red++) last = probe(dir, false);
			expect(last.code).not.toBe(0);
			expect(
				last.escalations,
				`${THRESHOLD * 3} reds with no green ever recycled the container — that is a boot or ` +
					'install problem, not a wedged engine',
			).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('a green resets the consecutive-red counter', () => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo-watchdog-'));
		try {
			probe(dir, true);
			for (let cycle = 0; cycle < 3; cycle++) {
				for (let red = 1; red < THRESHOLD; red++) expect(probe(dir, false).escalations).toBe(0);
				expect(probe(dir, true).code).toBe(0);
			}
			expect(
				probe(dir, false).escalations,
				'intermittent reds accumulated into a recycle — only CONSECUTIVE reds may',
			).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	/**
	 * RCX-224: the state file lives in the container's writable layer, which survives
	 * `restart: unless-stopped`, `ddc restart` and a host reboot — so the arming once
	 * outlived the engine it was earned by, and the NEXT boot (no SIGTERM handler yet,
	 * a migration mid-transaction) was killed at ~90 s, forever. The arming is now
	 * keyed on PID 1's identity (kernel boot id + start time), and a live boot marker
	 * (`<socket dir>/booting`, as the systemd watchdog honours) holds escalation off,
	 * bounded by the age of the boot that wrote it (RCY-364, RCZ-238).
	 */
	test('RCX-224: an arming earned by a previous PID 1 does not survive the restart', () => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo-watchdog-'));
		try {
			plantProc(dir, { pid1Start: 1000 });
			expect(probe(dir, true).code).toBe(0); // armed by the old engine
			plantProc(dir, { pid1Start: 9000, pid1Age: 30 }); // `ddc restart`: a new PID 1
			for (let red = 1; red <= THRESHOLD * 3; red++) {
				expect(probe(dir, false).escalations, `red #${red} of a new boot recycled it`).toBe(0);
			}
			// control: once the NEW engine answers green, it is armed and recycled at the threshold
			expect(probe(dir, true).code).toBe(0);
			let last = { code: 0, escalations: 0 };
			for (let red = 1; red <= THRESHOLD; red++) last = probe(dir, false);
			expect(last.escalations).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('RCX-224: a host reboot (another kernel boot id) clears the arming too', () => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo-watchdog-'));
		try {
			plantProc(dir, { bootId: 'first' });
			expect(probe(dir, true).code).toBe(0);
			plantProc(dir, { bootId: 'second' }); // same start ticks, another boot
			for (let red = 1; red <= THRESHOLD * 2; red++) expect(probe(dir, false).escalations).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("RCX-224: PID 1's identity unreadable → never armed (cannot tell a restart), never recycled", () => {
		const dir = mkdtempSync(join(tmpdir(), 'dedalo-watchdog-'));
		try {
			plantProc(dir, { bootId: null });
			expect(probe(dir, true).code).toBe(0);
			for (let red = 1; red <= THRESHOLD * 2; red++) expect(probe(dir, false).escalations).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// The systemd twin: install_restart_supervisor_tripwire GRACE_CASES ('booting marker, live pid').
	// RCY-364 / RCZ-238: the bound is the age of the BOOT — when the marker was written —
	// never a process's. `markerAge` in seconds; negative = stamped in the future.
	const MARKER_CASES: {
		name: string;
		live: boolean;
		pid1Age: number;
		markerAge: number;
		recycled: boolean;
	}[] = [
		{
			name: 'armed + a live boot marker',
			live: true,
			pid1Age: 600,
			markerAge: 500,
			recycled: false,
		},
		{
			name: 'armed + a DEAD boot marker',
			live: false,
			pid1Age: 600,
			markerAge: 500,
			recycled: true,
		},
		{
			name: 'armed + a live marker past the bound',
			live: true,
			pid1Age: 99999,
			markerAge: 3700,
			recycled: true,
		},
		{
			// the QNAP dev overlay: PID 1 is the wrapper, as old as the container, and
			// `bun --watch` boots the engine again in place, under the pid it already had
			name: 'RCZ-238: every process hours old, this boot young',
			live: true,
			pid1Age: 99999,
			markerAge: 120,
			recycled: false,
		},
		{
			name: 'a marker stamped in the future (the clock was set back) bounds nothing',
			live: true,
			pid1Age: 600,
			markerAge: -7200,
			recycled: true,
		},
	];
	for (const item of MARKER_CASES) {
		test(`RCX-224: ${item.name} → ${item.recycled ? 'recycled at the threshold' : 'never recycled'}`, () => {
			const dir = mkdtempSync(join(tmpdir(), 'dedalo-watchdog-'));
			const sleeper = Bun.spawn(['sleep', '30']);
			try {
				const proc = plantProc(dir, { pid1Age: item.pid1Age });
				// the engine is as old as PID 1 in every case: its age decides nothing
				mkdirSync(join(proc, String(sleeper.pid)), { recursive: true });
				cpSync(join(proc, '1', 'stat'), join(proc, String(sleeper.pid), 'stat'));
				expect(probe(dir, true).code).toBe(0); // armed by THIS PID 1
				mkdirSync(join(dir, 'run'), { recursive: true });
				const marker = join(dir, 'run', 'booting');
				writeFileSync(marker, `${item.live ? sleeper.pid : 99999999}\n`);
				const written = Date.now() / 1000 - item.markerAge;
				utimesSync(marker, written, written);
				let last = { code: 0, escalations: 0 };
				for (let red = 1; red <= THRESHOLD * 2; red++) {
					last = probe(dir, false);
					expect(last.code, 'a booting engine still reads unhealthy').not.toBe(0);
				}
				expect(last.escalations > 0).toBe(item.recycled);
			} finally {
				sleeper.kill('SIGKILL');
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	/** Each `bounded …` statement about the boot marker, to the end of its sentence. */
	const boundClauses = (prose: string): string[] =>
		[...prose.matchAll(/booting.{0,500}?\bbounded:? ([^.]{0,160})/gi)].map(
			(match) => match[1] as string,
		);

	test('RCZ-223: every operator document says the hold-off is bounded by THAT BOOT, never a process age', () => {
		const statements = [
			'docker-compose.yml',
			'docker-compose.simple.yml',
			'engineering/PRODUCTION.md',
			'scripts/ops/container_watchdog.sh',
		].map((file) => {
			// prose joined across comment leaders and line ends, then every `bounded …` clause
			const prose = readFileSync(join(REPO_ROOT, file), 'utf8').replace(/\s*\n[\s#]*/g, ' ');
			return { file, clauses: boundClauses(prose) };
		});
		const PROCESS_AGE = /PID 1|that pid|process(?:'s|’s)? age/i;
		// control: a process age in parentheses, inside the clause, is still read
		expect(
			boundClauses(
				"booting names a live pid (bounded: that boot (PID 1's age) under an hour)",
			).filter((clause) => PROCESS_AGE.test(clause)),
		).toHaveLength(1);
		for (const { file, clauses } of statements) {
			expect(clauses.length, file).toBeGreaterThan(0);
			expect(
				clauses.filter((clause) => /\bthat boot\b/i.test(clause)).length,
				`${file} no longer says what bounds the hold-off`,
			).toBeGreaterThan(0);
			expect(
				clauses.filter((clause) => PROCESS_AGE.test(clause)),
				file,
			).toEqual([]);
		}
	});

	test('RCX-224: every boot fact the server marks needs_human (failed migration, data ahead) stays unescalated', () => {
		for (const facts of [
			{ bootSchema: 'failed' as const },
			{ dataVersion: { state: 'ahead' as const, installed: '7.9.0', code: '7.0.0' } },
		]) {
			const body = JSON.stringify(
				buildHealthPayload({
					dbOk: true,
					entity: 'zzwatchdoghealth',
					installDigest: null,
					requestId: 'r',
					...facts,
				}),
			);
			expect(body).toContain('"needs_human":true');
			const dir = mkdtempSync(join(tmpdir(), 'dedalo-watchdog-'));
			try {
				expect(probe(dir, true).code).toBe(0);
				for (let red = 1; red <= THRESHOLD * 2; red++)
					expect(probe(dir, false, body).escalations).toBe(0);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});
});
