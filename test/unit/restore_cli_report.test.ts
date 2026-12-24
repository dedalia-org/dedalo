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
	EXIT_SWAP_INCOMPLETE,
	RESTART_UNITS,
	restoreSuccessLines,
	runRestoreCli,
} from '../../scripts/lib/restore_report.ts';
import { config } from '../../src/config/config.ts';
import {
	type RestoreDoorReport,
	recordDropInJournal,
	writeJournalFile,
} from '../../src/core/area_maintenance/restore_door.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { UNIT_TEMPLATES } from '../../src/core/install/host/systemd/render.ts';
import { registerAllReconciles } from '../../src/core/reconcile/catalog.ts';
import { applyPolicyOf, applyPolicyReason } from '../../src/core/reconcile/registry.ts';

const DOC = join(import.meta.dir, '..', '..', 'docs/administration/backup.md');

function reportFor(mode: 'restore' | 'rehearsal'): RestoreDoorReport {
	return {
		mode,
		target: 'scratch_target',
		configured_database: 'scratch_configured',
		sidecar: 'scratch_target_restoring_x',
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

/** RDA-1341: the report names the apply command only for a held check that has one. */
describe('the restore CLI offers an apply only where one can succeed', () => {
	test('a held check whose apply is refused gets its reason, never the --apply command', async () => {
		const definitions = await registerAllReconciles();
		const policy = (wanted: string) =>
			definitions.filter((d) => (applyPolicyOf(d) === 'refused') === (wanted === 'refused'));
		const [refused, open] = [policy('refused'), policy('open')];
		expect(refused.length).toBeGreaterThan(0);
		expect(open.length).toBeGreaterThan(0);
		const held = (names: string[]) => {
			const report = reportFor('restore');
			report.reconcile = { steps: [], held: names, deferred: [], failed: [] };
			return restoreSuccessLines(report).filter((line) => /HELD|REPORTED ONLY/.test(line));
		};
		const lines = held(definitions.map((d) => d.name));
		const command = lines.filter((line) => line.includes('--apply'));
		expect(command).toHaveLength(1);
		const offered = (command[0] as string).split(': ')[1]?.split(' (')[0]?.split(', ');
		expect(offered).toEqual(open.map((d) => d.name));
		for (const definition of refused)
			expect(lines).toContain(
				`REPORTED ONLY: ${definition.name} cannot be applied here — ${applyPolicyReason(definition)}`,
			);
		// nothing appliable held: no command at all
		expect(held(refused.map((d) => d.name)).filter((l) => l.includes('--apply'))).toEqual([]);
		expect(held([])).toEqual([]);
	});
});

/**
 * RCY-322 review F1/F12 — the exit an operator's script reads, through the CLI's own outcome
 * function (scripts/restore.ts is `process.exit(await runRestoreCli(main))`), DB-free and
 * ungated: a door failure AFTER the swap is 3, a refusal before it and a plain throw are 1.
 */
describe('RCY-322: the CLI exit after a door failure', () => {
	const postSwap = new DedaloError('recovery.restored_report_incomplete', {
		message: "RESTORED, REPORT INCOMPLETE: 'scratch_target' NOW HOLDS the restored dump",
		coordinates: { phase: 'post_swap', restored: 'yes' },
	});
	// C8 F13: exit 3 is keyed on the CODE — the old shape (restore_failed carrying a
	// `restored: 'yes'` coordinate) no longer claims "restored", whose registry sentence says
	// "untouched".
	const oldShape = new DedaloError('recovery.restore_failed', {
		message: 'pg_restore exited 1 into the sidecar',
		coordinates: { phase: 'post_swap', restored: 'yes' },
	});
	const preSwap = new DedaloError('recovery.restore_failed', {
		message: 'pg_restore exited 1 into the sidecar',
		coordinates: { phase: 'restore' },
	});
	// OWNER 2026-12-13: both swap renames failed — NO database holds the target name.
	const halfSwap = new DedaloError('recovery.swap_incomplete', {
		message: "NO database holds 'scratch_target' now",
		coordinates: { phase: 'swap', previous_renamed_back: 'no' },
	});

	test('post-swap → 3 and the RESTORED line printed; half-swap → 4; pre-swap and a plain Error → 1; success → main’s status', async () => {
		const printed: unknown[] = [];
		const run = (outcome: () => Promise<number>) =>
			runRestoreCli(outcome, (line) => printed.push(line));
		expect(
			await run(async () => {
				throw postSwap;
			}),
		).toBe(EXIT_RESTORED_INCOMPLETE);
		expect(String(printed.at(-1))).toStartWith(
			'recovery.restored_report_incomplete: RESTORED, REPORT INCOMPLETE',
		);
		expect(
			await run(async () => {
				throw oldShape;
			}),
		).toBe(EXIT_REFUSED);
		expect(
			await run(async () => {
				throw halfSwap;
			}),
		).toBe(EXIT_SWAP_INCOMPLETE);
		expect(String(printed.at(-1))).toStartWith('recovery.swap_incomplete: NO database holds');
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
		expect(EXIT_SWAP_INCOMPLETE).toBe(4);
		expect(EXIT_REFUSED).toBe(1);
	});

	// Review R3-4: comments stripped, the CLI's exits are usage's `process.exit(1)` and the
	// runRestoreCli tail — no other exit (a catch printing and exiting 1 would bypass exit 3).
	test('scripts/restore.ts exits through runRestoreCli (the outcome above is the CLI’s)', () => {
		const cli = readFileSync(join(import.meta.dir, '..', '..', 'scripts/restore.ts'), 'utf8')
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.replace(/^\s*\/\/.*$/gm, '');
		const exits = [...cli.matchAll(/process\.exit\([^;]*;/g)].map((m) => m[0]);
		expect(exits.sort()).toEqual(['process.exit(1);', 'process.exit(await runRestoreCli(main));']);
		expect(cli.trimEnd().endsWith('process.exit(await runRestoreCli(main));')).toBe(true);
	});

	// Review R3-4, the outcome: the real CLI, a door refusal before any statement reaches
	// Postgres (the artifact is absent: the verify phase refuses first) → exit 1 and the
	// DedaloError line on stderr. The child inherits the suite repoint and --database /
	// --maintenance-db name the SUITE database, so even a wrong turn would not address the
	// installation's.
	test('the real CLI on a pre-DB refusal exits 1 and prints the DedaloError line', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'dd-restore-cli-'));
		try {
			const suite = config.db.database;
			expect(suite).toContain('_test'); // the preload's repoint, never the installation's
			const child = Bun.spawn(
				[
					process.execPath,
					join(import.meta.dir, '..', '..', 'scripts/restore.ts'),
					join(dir, 'absent.backup'),
					'--database',
					suite,
					'--maintenance-db',
					suite,
				],
				// the preload's repoint rides the child (postgres.ts refuses the installation's
				// database from a test process — measured: without it the child dies at import)
				{ env: { ...process.env }, stdout: 'pipe', stderr: 'pipe' },
			);
			const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			expect(code).toBe(EXIT_REFUSED);
			expect(stderr).toMatch(/^recovery\.artifact_unusable: restore door: /m);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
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
			const before = { ...reportFor('restore'), journal_path: path, previous: 'scratch_pre' };
			writeFileSync(path, `${JSON.stringify(before, null, '\t')}\n`);
			const fd = openSync(path, 'r');
			try {
				const after = recordDropInJournal(before as RestoreDoorReport);
				expect(after.previous).toBeNull();
				expect(after.previous_dropped).toBe(true);
				const held = Buffer.alloc(64 * 1024);
				const n = readSync(fd, held, 0, held.length, 0);
				expect(JSON.parse(held.subarray(0, n).toString('utf8')).previous).toBe('scratch_pre');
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

/**
 * Review R3-2/R3-5/R3-8 — EVERY restore journal write (the first one, before any drop, and
 * the post-drop rewrite) goes through the one writer, writeJournalFile: the directory made
 * durably (each level it creates, its parent fsynced — the first restore creates
 * `<backupDir>/restores`), then the record by tmp + fsync + rename + directory fsync.
 */
describe('RCY-322: every restore journal write is durable, its directory included', () => {
	const DOOR = join(import.meta.dir, '..', '..', 'src/core/area_maintenance/restore_door.ts');

	test('census: the file-writing calls of restore_door.ts live only in writeJournalFile, and both journal writes call it', () => {
		const source = readFileSync(DOOR, 'utf8')
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.replace(/^\s*\/\/.*$/gm, '');
		const writer = /export function writeJournalFile\([^)]*\): void \{([\s\S]*?)\n\}/.exec(source);
		expect(writer).not.toBeNull();
		const body = writer?.[1] ?? '';
		expect(body).toContain('mkdirDurably(dirname(path));');
		expect(body).toContain('writeFileDurably(path, text);');
		const outside = source.replace(writer?.[0] ?? '', '');
		// DERIVED, not spelled (C8 review nit on ed70a8bcc8): the file doors are every name the
		// door imports from a filesystem module — the census below holds that set to the two
		// durable functions — so none of them may be called outside the writer.
		const doors = [...source.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'([^']+)'/g)]
			.filter(([, , from]) => /^(?:node:)?fs(?:\/promises)?$|\/files\//.test(from as string))
			.flatMap(([, names]) =>
				(names as string)
					.split(',')
					.map(
						(name) =>
							name
								.trim()
								.split(/\s+as\s+/)
								.at(-1) as string,
					)
					.filter((name) => name !== ''),
			);
		expect(doors.sort()).toEqual(['mkdirDurably', 'writeFileDurably']);
		const writes = new RegExp(`\\b(?:${doors.join('|')})\\s*\\(`, 'g');
		expect([...outside.matchAll(writes)].map((m) => m[0])).toEqual([]);
		expect([...outside.matchAll(/\bwriteJournalFile\(/g)]).toHaveLength(2); // first write + post-drop
	});

	// C8 review F3: a by-name list of writers cannot see the ones it forgot (`writeFile` of
	// node:fs/promises, writeTextFileDurablyAsync, copyFileSync, createWriteStream…). INVERTED:
	// the door imports NO filesystem module at all — its only file doors are the two durable
	// kernel functions writeJournalFile uses (and Bun.file/Bun.write are refused by name).
	test('census: restore_door.ts imports no filesystem door but mkdirDurably + writeFileDurably', () => {
		const source = readFileSync(DOOR, 'utf8')
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.replace(/^\s*\/\/.*$/gm, '');
		const imports = [...source.matchAll(/import\s+(?:type\s+)?([\s\S]*?)\s+from\s+'([^']+)'/g)];
		expect(imports.length).toBeGreaterThan(5);
		const fsModules = imports
			.map(([, , from]) => from as string)
			.filter((from) => /^(?:node:)?fs(?:\/promises)?$|files\/(?!durable\.ts$)/.test(from));
		expect(fsModules).toEqual([]);
		const durable = imports.find(([, , from]) => from === '../files/durable.ts')?.[1] ?? '';
		expect(
			durable
				.replace(/[{}\s]/g, '')
				.split(',')
				.sort(),
		).toEqual(['mkdirDurably', 'writeFileDurably']);
		expect(source).not.toMatch(/\bBun\.(?:write|file)\b|\brequire\(|\bimport\(/);
	});

	// Behaviour (the durability of each step is durable.ts's own gate; a spy on node:fs does
	// not reach its named imports, so the census above pins WHICH doors this writer uses).
	test('a missing journal directory is created; the record is whole, no temp left', () => {
		const root = mkdtempSync(join(tmpdir(), 'dd-restore-journal-dir-'));
		try {
			const dir = join(root, 'backups', 'restores');
			const path = join(dir, 'x.json');
			writeJournalFile(path, '{"ok":true}\n');
			expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ ok: true });
			expect(readdirSync(dir)).toEqual(['x.json']);
			writeJournalFile(path, '{"ok":2}\n'); // the directory exists now: a replace
			expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ ok: 2 });
			expect(readdirSync(dir)).toEqual(['x.json']);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
