/**
 * W8 review2 #10 (RCX-222) — after a restore, `scripts/restore.ts` tells the
 * operator to start the engine AND its watchdog timer: the documented restore
 * order stops both, a stopped timer stays off until the next boot, and without
 * it a failed code update is never rolled back. The printed restart line is the
 * restore order's `systemctl stop` set (docs/administration/backup.md), every
 * unit an instance of a shipped template (UNIT_TEMPLATES). DB-free.
 */
import { describe, expect, test } from 'bun:test';
import {
	closeSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	EXIT_REFUSED,
	EXIT_RESTORED_INCOMPLETE,
	RESTART_UNITS,
	restoreSuccessLines,
	runRestoreCli,
} from '../../scripts/lib/restore_report.ts';
import {
	type RestoreDoorReport,
	recordDropInJournal,
} from '../../src/core/area_maintenance/restore_door.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { UNIT_TEMPLATES } from '../../src/core/install/host/systemd/render.ts';

const DOC = join(import.meta.dir, '..', '..', 'docs/administration/backup.md');

function reportFor(mode: 'restore' | 'rehearsal'): RestoreDoorReport {
	return {
		mode,
		target: 'zz_target',
		configured_database: 'zz_configured',
		sidecar: 'zz_target_restoring_x',
		journal_path: '/journal/x.json',
		started_at: '',
		finished_at: '',
		previous: null,
		previous_dropped: false,
		artifact: { filePath: '/a.backup', size: 1, reason: 'ok' },
		pg_restore: { bin: 'pg_restore', args: [], duration_ms: 1 },
		reconcile: mode === 'restore' ? { steps: [], held: [], failed: [] } : null,
		maintenance_mode_stamped: mode === 'restore',
	} as unknown as RestoreDoorReport;
}

function unitsOf(line: string): string[] {
	return [...line.matchAll(/dedalo-[a-z-]+@<i>\.(?:service|timer)/g)].map((m) => m[0]);
}

describe('the restore CLI tells the operator to restart what the restore order stopped', () => {
	const stopLines = readFileSync(DOC, 'utf8')
		.split('\n')
		.filter((line) => /systemctl stop dedalo-ts@<i>\.service/.test(line));

	test('the doc states the stop set (anti-vacuity)', () => {
		expect(stopLines.length).toBeGreaterThanOrEqual(1);
		expect(unitsOf(stopLines[0] as string)).toContain('dedalo-ts-watchdog@<i>.timer');
	});

	for (const mode of ['restore', 'rehearsal'] as const) {
		test(`${mode}: the start line names exactly the stopped units`, () => {
			const start = restoreSuccessLines(reportFor(mode)).filter((line) =>
				line.includes('systemctl start'),
			);
			expect(start).toHaveLength(1);
			expect(unitsOf(start[0] as string).sort()).toEqual(unitsOf(stopLines[0] as string).sort());
		});
	}

	test('every restart unit instantiates a shipped template', () => {
		for (const unit of RESTART_UNITS) {
			expect(UNIT_TEMPLATES as readonly string[]).toContain(unit.replace('<i>', ''));
		}
	});
});

/**
 * RCY-322 review F1/F12 — the exit an operator's script reads, through the CLI's own outcome
 * function (scripts/restore.ts is `process.exit(await runRestoreCli(main))`), DB-free and
 * ungated: a door failure AFTER the swap is 3, a refusal before it and a plain throw are 1.
 */
describe('RCY-322: the CLI exit after a door failure', () => {
	const postSwap = new DedaloError('recovery.restore_failed', {
		message: "RESTORED, REPORT INCOMPLETE: 'zz' NOW HOLDS the restored dump",
		coordinates: { phase: 'post_swap', restored: 'yes' },
	});
	const preSwap = new DedaloError('recovery.restore_failed', {
		message: 'pg_restore exited 1 into the sidecar',
		coordinates: { phase: 'restore' },
	});

	test('post-swap → 3 and the RESTORED line printed; pre-swap and a plain Error → 1; success → main’s status', async () => {
		const printed: unknown[] = [];
		const run = (outcome: () => Promise<number>) =>
			runRestoreCli(outcome, (line) => printed.push(line));
		expect(
			await run(async () => {
				throw postSwap;
			}),
		).toBe(EXIT_RESTORED_INCOMPLETE);
		expect(String(printed.at(-1))).toStartWith(
			'recovery.restore_failed: RESTORED, REPORT INCOMPLETE',
		);
		expect(
			await run(async () => {
				throw preSwap;
			}),
		).toBe(EXIT_REFUSED);
		expect(
			await run(async () => {
				throw new Error('boom');
			}),
		).toBe(EXIT_REFUSED);
		expect(await run(async () => 2)).toBe(2);
		expect(EXIT_RESTORED_INCOMPLETE).toBe(3);
		expect(EXIT_REFUSED).toBe(1);
	});

	test('scripts/restore.ts exits through runRestoreCli (the outcome above is the CLI’s)', () => {
		const cli = readFileSync(join(import.meta.dir, '..', '..', 'scripts/restore.ts'), 'utf8');
		expect(cli).toContain('process.exit(await runRestoreCli(main));');
	});
});

/**
 * RCY-322 review F3 — the journal rewrite after a --drop-previous drop REPLACES the record
 * atomically (tmp + fsync + rename + directory fsync): a reader that opened the old record
 * still reads it whole, and the path then holds the new complete record — never a truncated
 * one an in-place rewrite would leave on a crash or ENOSPC.
 */
describe('RCY-322: the post-drop journal rewrite is an atomic replace', () => {
	test('an open reader keeps the old complete record; the path holds the new one', () => {
		const dir = mkdtempSync(join(tmpdir(), 'dd-restore-journal-'));
		try {
			const path = join(dir, 'x.json');
			const before = { ...reportFor('restore'), journal_path: path, previous: 'zz_pre' };
			writeFileSync(path, `${JSON.stringify(before, null, '\t')}\n`);
			const fd = openSync(path, 'r');
			try {
				const after = recordDropInJournal(before as RestoreDoorReport);
				expect(after.previous).toBeNull();
				expect(after.previous_dropped).toBe(true);
				const held = Buffer.alloc(64 * 1024);
				const n = readSync(fd, held, 0, held.length, 0);
				expect(JSON.parse(held.subarray(0, n).toString('utf8')).previous).toBe('zz_pre');
				expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(JSON.parse(JSON.stringify(after)));
				expect(readdirSync(dir)).toEqual(['x.json']); // no temp left behind
			} finally {
				closeSync(fd);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
