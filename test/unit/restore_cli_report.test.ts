/**
 * W8 review2 #10 (RCX-222) — after a restore, `scripts/restore.ts` tells the
 * operator to start the engine AND its watchdog timer: the documented restore
 * order stops both, a stopped timer stays off until the next boot, and without
 * it a failed code update is never rolled back. The printed restart line is the
 * restore order's `systemctl stop` set (docs/administration/backup.md), every
 * unit an instance of a shipped template (UNIT_TEMPLATES). DB-free.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESTART_UNITS, restoreSuccessLines } from '../../scripts/lib/restore_report.ts';
import type { RestoreDoorReport } from '../../src/core/area_maintenance/restore_door.ts';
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
