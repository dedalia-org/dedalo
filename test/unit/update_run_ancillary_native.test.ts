/**
 * THE RUN'S ANCILLARY PHASE (update audit 2026-10-29, U-30) —
 * src/core/update/run/ancillary.ts, with every effect injected:
 *
 *  - the reconcilers run in the declared order, each one's evidence on the record;
 *  - tools: ONE write, `{dryRun:false, keepStoredActive:true}` (the stored
 *    ACTIVE value surviving under the row lock is measured in
 *    tools_register_write.test.ts, "keepStoredActive"); a `writeFailed` item
 *    fails the phase, an invalid declaration alone is reported;
 *  - observer_mirrors runs only after an ontology or data phase finished ok;
 *  - search_stores: ensure first, the stamp reconcile gets ensure's fresh pairs,
 *    errors on either half fail the phase; the cache is cleared after a change;
 *  - media_rules: `rewritten` names the artifacts stale before the write;
 *  - a throwing reconciler fails the phase with `summary`, stops the table and
 *    keeps raw exception text out of the evidence.
 *
 * Plus the derivation STAMP (db_assets.ts): the pure decision over planted
 * observations, and — on the suite DB, restored after — the stamp read/write on
 * a real store table.
 */

import { afterAll, describe, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type AncillaryCliDeps, runAncillaryCli } from '../../scripts/ops/ancillary_phase.ts';
import {
	decideSearchStoreStamps,
	declaredSearchStoreDerivations,
	readSearchStoreStamp,
	type SearchStoreStampObservation,
	writeSearchStoreStamp,
} from '../../src/core/db/db_assets.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import type { ImportReportItem } from '../../src/core/tools/register.ts';
import {
	ANCILLARY_RECONCILERS,
	type AncillaryDeps,
	runAncillaryPhase,
	runMovedMirrors,
} from '../../src/core/update/run/ancillary.ts';
import type { PhaseResult } from '../../src/core/update/run/executor.ts';
import {
	createRunJournal,
	failureSentence,
	type RunJournal,
} from '../../src/core/update/run/journal.ts';
import { tryAcquireUpdateRunLock } from '../../src/core/update/run/lock.ts';

/** JSON replacer: the wire minus the converter's `debug` block (DEDALO_DEBUG_API_ERRORS: a developer's opt-in ladder, never production). */
const withoutDebug = (key: string, value: unknown): unknown =>
	key === 'debug' ? undefined : value;

function item(over: Partial<ImportReportItem>): ImportReportItem {
	return {
		name: 'tool_x',
		dir: '/x',
		valid: true,
		dryRun: true,
		errors: [],
		warnings: [],
		inRegistry: true,
		diff: [],
		hasServerModule: true,
		active: true,
		version: '1.0.0',
		...over,
	};
}

/** A recording stub set: every call appended to `calls`. */
function recordingDeps(over: Partial<AncillaryDeps> = {}): {
	deps: AncillaryDeps;
	calls: string[];
} {
	const calls: string[] = [];
	const deps: AncillaryDeps = {
		importTools: async (options) => {
			calls.push(`importTools:${options.dryRun === false ? 'write' : 'dry'}`);
			return [item({ dryRun: options.dryRun !== false })];
		},
		reconcileObserverMirrors: async (options) => {
			calls.push(`mirrors:apply=${options.apply}`);
			return {
				tuples: 3,
				candidates: 9,
				drifted: 1,
				repaired: 1,
				shrinksSkipped: 0,
				sublawRefused: 0,
				bigResultRefused: 0,
				droppedRecords: 0,
				droppedLocators: 0,
				degradedSeedRecords: 0,
				reindexed: 4,
				notHostSlots: 2,
				recomputeFailed: 0,
				failedRecords: [],
			};
		},
		ensureSearchStores: async () => {
			calls.push('ensure');
			return { healthy: true, ddlApplied: false, backfilled: {}, backfilledTables: [], errors: [] };
		},
		reconcileSearchStoreDerivation: async () => {
			calls.push('stamp');
			return { decisions: [], rederived: [], stamped: [], errors: 0 };
		},
		clearSearchStoreCache: () => calls.push('clearCache'),
		writeRuleFiles: () => {
			calls.push('writeRules');
			return true;
		},
		getRulesStatus: () => {
			calls.push('rulesStatus');
			return { htaccess: { up_to_date: true }, nginx: { up_to_date: true } };
		},
		...over,
	};
	return { deps, calls };
}

function journalWith(phases: { kind: 'ontology' | 'data' | 'code'; outcome: 'ok' | 'failed' }[]) {
	const base = createRunJournal({
		from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
		to: { release: '7.0.2', data: '7.0.0', model: '7.0.0' },
		plan: [{ release: '7.0.2', step: { kind: 'ancillary' } }],
	});
	const records: RunJournal['phases'] = phases.map(({ kind, outcome }) => ({
		release: '7.0.2',
		step: { kind },
		started: '',
		finished: '',
		outcome,
		evidence: {},
	}));
	return { ...base, phases: records };
}

/** Silence the failure log a failing reconciler writes (failureSentence logs raw text). */
async function quietly<T>(work: () => Promise<T>): Promise<T> {
	const errorLog = console.error;
	console.error = () => {};
	try {
		return await work();
	} finally {
		console.error = errorLog;
	}
}

describe('order and evidence', () => {
	test('the table runs in its declared order, every evidence recorded', async () => {
		const { deps, calls } = recordingDeps();
		const result = await runAncillaryPhase(journalWith([{ kind: 'data', outcome: 'ok' }]), deps);
		expect(result.outcome).toBe('ok');
		expect(calls).toEqual([
			'importTools:write',
			'mirrors:apply=true',
			'ensure',
			'stamp',
			'rulesStatus',
			'writeRules',
		]);
		expect(calls).toHaveLength(6); // corpus floor: every effect was reached
		expect(result.evidence.order).toEqual(ANCILLARY_RECONCILERS.map((r) => r.id));
		expect(result.evidence.reconcilers).toEqual({
			tools: { written: true, tools: 1, invalid: [] },
			observer_mirrors: {
				tuples: 3,
				drifted: 1,
				repaired: 1,
				reindexed: 4,
				not_host_slots: 2,
				shrinks_held: 0,
				sublaw_refused: 0,
				big_result_refused: 0,
			},
			search_stores: { ddl_applied: false, backfilled_tables: 0, rederived: [], stamped: [] },
			media_rules: { written: true, rewritten: [] },
		});
	});
});

describe('tools: the admin ACTIVE choice survives', () => {
	test('ONE write that keeps the stored ACTIVE value (locked in the write itself — no two-pass window)', async () => {
		const seen: unknown[] = [];
		const { deps } = recordingDeps({
			importTools: async (options) => {
				seen.push(options);
				return [item({ name: 'tool_off', dryRun: false })];
			},
		});
		const result = await runAncillaryPhase(journalWith([]), deps);
		expect(seen).toEqual([{ dryRun: false, keepStoredActive: true }]);
		expect(
			(result.evidence.reconcilers as Record<string, { written: boolean }>).tools?.written,
		).toBe(true);
	});
});

describe('tools: a registry write that did not land fails the phase (#11)', () => {
	test('writeFailed → failed, an invalid declaration alone → ok (reported)', async () => {
		const failing = recordingDeps({
			importTools: async () => [
				item({ name: 'tool_x', valid: false, writeFailed: true, dryRun: false }),
			],
		});
		const failed = await runAncillaryPhase(journalWith([]), failing.deps);
		expect(failed.outcome).toBe('failed');
		expect(String(failed.evidence.summary ?? JSON.stringify(failed.evidence))).toContain('tool_x');
		const invalid = recordingDeps({
			importTools: async () => [item({ name: 'tool_bad', valid: false, dryRun: false })],
		});
		const reported = await runAncillaryPhase(journalWith([]), invalid.deps);
		expect(reported.outcome).toBe('ok');
		expect(
			(reported.evidence.reconcilers as Record<string, { invalid: string[] }>).tools?.invalid,
		).toEqual(['tool_bad']);
	});
});

describe('tools: the REAL importTools report of a failed write fails the phase ((4) #10)', () => {
	test('RDA-349: a tool whose js folder cannot be read is ONE warning; every tool after it is still written', async () => {
		const { importTools } = await import('../../src/core/tools/register.ts');
		const REAL_PATHS = { ...(await import('../../src/core/tools/paths.ts')) };
		const extra = mkdtempSync(join(tmpdir(), 'zz_tools_root_'));
		const register = readFileSync(
			resolve(import.meta.dir, '../../tools/tool_print/register.json'),
			'utf8',
		);
		for (const name of ['tool_zzbad', 'tool_zzgood']) {
			mkdirSync(join(extra, name));
			writeFileSync(join(extra, name, 'register.json'), register.replaceAll('tool_print', name));
		}
		writeFileSync(join(extra, 'tool_zzbad', 'js'), 'a plain file: ENOTDIR');
		const root = { path: extra, url: '/zz_tools', primary: false };
		mock.module('../../src/core/tools/paths.ts', () => ({
			...REAL_PATHS,
			getRoots: () => [root, ...REAL_PATHS.getRoots()],
		}));
		try {
			const written: string[] = [];
			const report = await importTools({
				dryRun: false,
				writeRecord: async (name) => void written.push(name),
			});
			const bad = report.find((entry) => entry.name === 'tool_zzbad');
			expect(bad?.warnings.join()).toContain('js folder cannot be read');
			expect(written).toContain('tool_zzgood');
			expect(written.length, 'the tools of the repository were registered').toBeGreaterThan(20);
		} finally {
			mock.module('../../src/core/tools/paths.ts', () => REAL_PATHS);
			rmSync(extra, { recursive: true, force: true });
		}
	});

	test('one tool’s write throws: writeFailed + invalid on it, the others written; the phase fails', async () => {
		const { importTools } = await import('../../src/core/tools/register.ts');
		const written: string[] = [];
		let failing: string | null = null;
		// Reads the suite DB's registry only; every WRITE goes to this stub.
		const report = await importTools({
			dryRun: false,
			keepStoredActive: true,
			writeRecord: async (name) => {
				failing ??= name;
				if (name === failing) throw new Error('planted: write refused');
				written.push(name);
			},
		});
		expect(failing).not.toBeNull();
		const failed = report.find((entry) => entry.name === failing);
		expect(failed).toMatchObject({ writeFailed: true, valid: false });
		// The failed write is a ReportIssue naming the tool; the thrown text is the log's (P2-23).
		expect(failed?.errors).toContainEqual(
			expect.objectContaining({
				subject: `${failing}: registry write failed`,
				code: 'maintenance.action_failed',
				request_id: expect.any(String),
			}),
		);
		expect(JSON.stringify(failed?.errors, withoutDebug)).not.toContain('planted: write refused');
		expect(written.length).toBeGreaterThan(0); // per-tool isolation (S1-07)
		const phase = await runAncillaryPhase(
			journalWith([]),
			recordingDeps({ importTools: async () => report }).deps,
		);
		expect(phase.outcome).toBe('failed');
	});
});

describe('observer_mirrors: only after an ontology or data phase finished ok', () => {
	const cases: [string, Parameters<typeof journalWith>[0], boolean][] = [
		['no phases', [], false],
		['code ok only', [{ kind: 'code', outcome: 'ok' }], false],
		['ontology failed', [{ kind: 'ontology', outcome: 'failed' }], false],
		['ontology ok', [{ kind: 'ontology', outcome: 'ok' }], true],
		['data ok', [{ kind: 'data', outcome: 'ok' }], true],
	];
	for (const [label, phases, runs] of cases) {
		test(label, async () => {
			const journal = journalWith(phases);
			expect(runMovedMirrors(journal)).toBe(runs);
			const { deps, calls } = recordingDeps();
			const result = await runAncillaryPhase(journal, deps);
			expect(calls.includes('mirrors:apply=true')).toBe(runs);
			const evidence = (result.evidence.reconcilers as Record<string, Record<string, unknown>>)
				.observer_mirrors;
			if (!runs) expect(evidence).toEqual({ skipped: expect.any(String) });
		});
	}
});

describe('search_stores', () => {
	test("ensure's fresh pairs reach the stamp reconcile; a change clears the cache", async () => {
		const fresh = [{ store: 'matrix_string_search', table: 'matrix_test' }];
		let handed: unknown = null;
		const { deps, calls } = recordingDeps({
			ensureSearchStores: async () => ({
				healthy: false,
				ddlApplied: true,
				backfilled: { matrix_string_search: 5 },
				backfilledTables: fresh,
				errors: [],
			}),
			reconcileSearchStoreDerivation: async (pairs) => {
				handed = pairs;
				return { decisions: [], rederived: ['matrix_relation_index'], stamped: [], errors: 0 };
			},
		});
		const result = await runAncillaryPhase(journalWith([]), deps);
		expect(handed).toEqual(fresh);
		expect(calls).toContain('clearCache');
		expect(result.outcome).toBe('ok');
	});

	test('ensure errors fail the phase with a sentence — no raw text', async () => {
		const { deps, calls } = recordingDeps({
			ensureSearchStores: async () => ({
				healthy: false,
				ddlApplied: true,
				backfilled: {},
				backfilledTables: [],
				errors: ['RAW pg error text'],
			}),
		});
		const result = await quietly(() => runAncillaryPhase(journalWith([]), deps));
		expect(result.outcome).toBe('failed');
		expect(result.evidence.failed).toBe('search_stores');
		expect(result.evidence.summary).toEqual(expect.stringContaining('could not be ensured'));
		expect(JSON.stringify(result.evidence)).not.toContain('RAW pg error text');
		expect(calls).not.toContain('writeRules'); // the table stopped
	});

	test('re-derive errors fail the phase', async () => {
		const { deps } = recordingDeps({
			reconcileSearchStoreDerivation: async () => ({
				decisions: [],
				rederived: [],
				stamped: [],
				errors: 2,
			}),
		});
		const result = await quietly(() => runAncillaryPhase(journalWith([]), deps));
		expect(result.outcome).toBe('failed');
		expect(result.evidence.summary).toEqual(expect.stringContaining('could not be re-derived'));
	});
});

describe('media_rules', () => {
	test('rewritten = the artifacts stale before the write', async () => {
		const { deps } = recordingDeps({
			getRulesStatus: () => ({
				htaccess: { up_to_date: false },
				nginx: { up_to_date: true },
				nginx_map: { up_to_date: false },
			}),
		});
		const result = await runAncillaryPhase(journalWith([]), deps);
		expect((result.evidence.reconcilers as Record<string, unknown>).media_rules).toEqual({
			written: true,
			rewritten: ['htaccess', 'nginx_map'],
		});
	});

	test('an unreachable tree is reported, not failed', async () => {
		const { deps } = recordingDeps({
			getRulesStatus: () => ({ htaccess: { up_to_date: false } }),
			writeRuleFiles: () => false,
		});
		const result = await runAncillaryPhase(journalWith([]), deps);
		expect(result.outcome).toBe('ok');
		expect((result.evidence.reconcilers as Record<string, unknown>).media_rules).toEqual({
			written: false,
			rewritten: [],
		});
	});
});

describe('a throwing reconciler', () => {
	test('fails the phase, stops the table, keeps raw text out', async () => {
		const { deps, calls } = recordingDeps({
			importTools: async () => {
				throw new Error('RAW /etc/secret failure');
			},
		});
		const result = await quietly(() => runAncillaryPhase(journalWith([]), deps));
		expect(result.outcome).toBe('failed');
		expect(result.evidence).toEqual({
			reconcilers: {},
			failed: 'tools',
			summary: expect.stringMatching(/^ancillary reconciler tools failed: /),
		});
		expect(JSON.stringify(result.evidence)).not.toContain('RAW');
		expect(calls).toEqual([]);
	});
});

describe('a mirror sweep whose recompute THREW (RCX-106 consumer)', () => {
	const MIRRORS_FIELDS = {
		tuples: 3,
		candidates: 9,
		drifted: 0,
		repaired: 0,
		shrinksSkipped: 0,
		sublawRefused: 0,
		bigResultRefused: 0,
		droppedRecords: 0,
		droppedLocators: 0,
		degradedSeedRecords: 0,
		reindexed: 0,
		notHostSlots: 0,
	};
	const run = (recomputeFailed: number) => {
		const { deps, calls } = recordingDeps({
			reconcileObserverMirrors: async () => ({
				...MIRRORS_FIELDS,
				recomputeFailed,
				failedRecords: Array.from({ length: recomputeFailed }, (_, index) => ({
					observerTipo: 'test99901',
					hostSection: 'test3',
					sectionId: index + 1,
				})),
			}),
		});
		return quietly(() =>
			runAncillaryPhase(journalWith([{ kind: 'data', outcome: 'ok' }]), deps),
		).then((result) => ({ result, calls }));
	};

	test('recomputeFailed 2 fails the phase at observer_mirrors, naming the count', async () => {
		const { result } = await run(2);
		expect(result.outcome).toBe('failed');
		const evidence = result.evidence as { failed: string; summary: string };
		expect(evidence.failed).toBe('observer_mirrors');
		expect(evidence.summary).toBe(
			'ancillary reconciler observer_mirrors failed: 2 record(s) whose observer mirror could not be recomputed — not reconciled: test99901 @ test3/1, test99901 @ test3/2 (the error is in the server log)',
		);
	});

	test('control: recomputeFailed 0 — the mirrors phase passes', async () => {
		const { result } = await run(0);
		expect(result.outcome).not.toBe('failed');
	});

	// W5 review 3 #4: the journal sentence follows the disclosure ladder — an
	// operator code's publicMessage never reaches the panel (the phase above
	// passes only because its refusal is the PUBLIC update.failed)
	test('failureSentence: an operator code’s publicMessage is replaced by its registry sentence', async () => {
		const operator = new DedaloError('internal.unexpected', {
			message: 'raw',
			publicMessage: 'operator detail',
		});
		const publicCode = new DedaloError('update.failed', {
			message: 'raw',
			publicMessage: 'vetted',
		});
		const [operatorSentence, publicSentence] = await quietly(async () => [
			failureSentence('where', operator),
			failureSentence('where', publicCode),
		]);
		expect(operatorSentence).not.toBe('operator detail');
		expect(operatorSentence).toBe(operator.spec.message);
		expect(publicSentence).toBe('vetted');
	});
});

// ── the derivation stamp ────────────────────────────────────────────────────

const DECLARED = declaredSearchStoreDerivations();
const STRING_STAMP = DECLARED.find((d) => d.store === 'matrix_string_search')?.stamp as string;

function observation(over: Partial<SearchStoreStampObservation>): SearchStoreStampObservation {
	return {
		store: 'matrix_string_search',
		exists: true,
		stamp: null,
		populated: true,
		tables: ['matrix', 'matrix_test'],
		...over,
	};
}

describe('decideSearchStoreStamps (pure)', () => {
	test('absent / current / empty → stamp / populated mismatch → rederive', () => {
		const one = (over: Partial<SearchStoreStampObservation>) =>
			decideSearchStoreStamps([observation(over)], DECLARED)[0];
		expect(one({ exists: false })?.action).toBe('absent');
		expect(one({ stamp: STRING_STAMP })?.action).toBe('current');
		expect(one({ populated: false })?.action).toBe('stamp');
		expect(one({})).toEqual({
			store: 'matrix_string_search',
			action: 'rederive',
			declared: STRING_STAMP,
			refill: [
				{ store: 'matrix_string_search', table: 'matrix' },
				{ store: 'matrix_string_search', table: 'matrix_test' },
			],
		});
		const older = `dedalo-derivation v0 sha256:${'0'.repeat(64)}`;
		expect(one({ stamp: older })?.action).toBe('rederive');
	});

	test("ensure's fresh pairs are never refilled twice", () => {
		const [decision] = decideSearchStoreStamps([observation({})], DECLARED, [
			{ store: 'matrix_string_search', table: 'matrix_test' },
			{ store: 'matrix_relation_index', table: 'matrix' }, // other store: irrelevant
		]);
		expect(decision?.refill).toEqual([{ store: 'matrix_string_search', table: 'matrix' }]);
	});

	test('an undeclared store is refused loudly', () => {
		expect(() => decideSearchStoreStamps([observation({ store: 'nope' })], DECLARED)).toThrow(
			/no declared derivation/,
		);
	});

	test('every declared stamp is in the stamp grammar, one per store', () => {
		expect(DECLARED.map((d) => d.store)).toEqual(['matrix_string_search', 'matrix_relation_index']);
		for (const { stamp } of DECLARED) {
			expect(stamp).toMatch(/^dedalo-derivation v\d+ sha256:[0-9a-f]{64}$/);
		}
	});
});

describe('stamp read/write on the suite DB (restored after)', () => {
	const STORE = 'matrix_relation_index';
	let original: string | null | undefined;

	afterAll(async () => {
		if (original !== undefined) await writeSearchStoreStamp(STORE, original);
	});

	test('a written stamp reads back; a non-grammar stamp is refused unwritten', async () => {
		await assertTestDatabase('update_run_ancillary_native.stamp');
		original = await readSearchStoreStamp(STORE);
		const stamp = DECLARED.find((d) => d.store === STORE)?.stamp as string;
		await writeSearchStoreStamp(STORE, stamp);
		expect(await readSearchStoreStamp(STORE)).toBe(stamp);
		await expect(writeSearchStoreStamp(STORE, "x'; DROP TABLE matrix; --")).rejects.toThrow(
			/stamp grammar/,
		);
		expect(await readSearchStoreStamp(STORE)).toBe(stamp);
		await expect(writeSearchStoreStamp('matrix', stamp)).rejects.toThrow(/not a declared/);
		await writeSearchStoreStamp(STORE, null);
		expect(await readSearchStoreStamp(STORE)).toBeNull();
	});
});

describe('scripts/ops/ancillary_phase.ts — the phase after a Docker image update (RDA-261)', () => {
	const world = (answers: (PhaseResult | Error)[], held = 0) => {
		const log = { ran: [] as RunJournal[], out: [] as string[], err: [] as string[], slept: 0 };
		let locks = 0;
		let left = held;
		const deps: AncillaryCliDeps = {
			acquire: async () => {
				if (left-- > 0) return null;
				locks++;
				return { release: async () => void locks-- };
			},
			phase: async (journal) => {
				expect(locks).toBe(1); // under the lock
				log.ran.push(journal);
				const answer = answers.shift();
				if (answer instanceof Error || answer === undefined) throw answer;
				return answer;
			},
			sleep: async (seconds) => {
				log.slept += seconds;
			},
			out: (line) => void log.out.push(line),
			err: (line) => void log.err.push(line),
		};
		return { log, deps, locks: () => locks };
	};
	const OK: PhaseResult = { outcome: 'ok', evidence: { order: [] } };

	test('the phase under the update lock, given back; a failure is exit 1 with its sentence, a throw too gives the lock back', async () => {
		const { log, deps, locks } = world([
			OK,
			{ outcome: 'failed', evidence: { summary: 'ancillary reconciler tools failed' } },
			new Error('planted'),
		]);
		expect(await runAncillaryCli([], deps)).toBe(0);
		expect(await runAncillaryCli([], deps)).toBe(1);
		expect(log.err.join()).toContain('ancillary reconciler tools failed');
		await expect(runAncillaryCli([], deps)).rejects.toThrow('planted');
		expect(locks()).toBe(0);
		// an image update moved no observer mirror
		expect(log.ran.every((journal) => !runMovedMirrors(journal))).toBe(true);
	});

	test('a held lock is waited for, then exit 4 with nothing run; other arguments are exit 2', async () => {
		const soon = world([OK], 2);
		expect(await runAncillaryCli(['--wait', '60'], soon.deps)).toBe(0);
		expect(soon.log.slept).toBe(10);
		const never = world([OK], 99);
		expect(await runAncillaryCli(['--wait', '20'], never.deps)).toBe(4);
		expect(never.log.ran).toEqual([]);
		expect(never.log.slept).toBe(20);
		for (const argv of [['--wait'], ['--wait', '-1'], ['--now'], ['--wait', '1', 'x']])
			expect(await runAncillaryCli(argv, never.deps)).toBe(2);
	});

	test('the REAL program boots, asks the real lock and stays out while another process holds it', async () => {
		await assertTestDatabase('image-update ancillary gate');
		const lock = await tryAcquireUpdateRunLock();
		if (lock === null) throw new Error('the suite update lock is held');
		try {
			const child = Bun.spawn([process.execPath, 'scripts/ops/ancillary_phase.ts'], {
				cwd: resolve(import.meta.dir, '../..'),
				env: process.env,
				stdout: 'pipe',
				stderr: 'pipe',
			});
			const said = await new Response(child.stderr).text();
			expect(await child.exited, said).toBe(4);
			expect(said).toContain('holds the update lock');
		} finally {
			await lock.release();
		}
	}, 60_000);
});
