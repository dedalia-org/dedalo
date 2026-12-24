/**
 * FEATURE CRAWL TRIPWIRE (DEC-12) — the hermetic half of `bun run test:crawl`
 * (scripts/feature_crawl.ts, the browser half).
 *
 *  1. TOOL OPERATION TOTALITY: every tracked `tools/tool_*` directory is in
 *     exactly one of TOOL_OPERATED / TOOL_OPERATION_PENDING / grant-only; no
 *     stale name; each pending reason substantive; each piece of evidence
 *     resolves (a written journey, or a client suite that makes a request).
 *  2. JOURNEYS: written and pending are disjoint, reasons substantive, every
 *     journey names at least one persona.
 *  3. BASELINE SHAPE: every KNOWN_FAILING id is `<persona>:<tipo>:<mode>:<check>`
 *     with a reason.
 *  4. PERSONA CONTRAST (suite DB): the editor persona is not an admin, holds
 *     edit / read-only / no grant where the crawl expects it, and is out of
 *     scope for the other project's record — so the crawl's oracle can never
 *     go green at admin-vs-admin.
 *  5. ONE SUITE RUN AT A TIME (test/helpers/suite_run_lock.ts): the lock refuses a
 *     live holder, reclaims a dead one's, lets the holder's children through, and
 *     every runner that reseeds the suite fixtures takes it.
 *  6. COVERAGE FLOORS (engineering/crawl_inventory.json): the record carries its rule
 *     and real floors; a shortfall is named, and banking never lowers a floor.
 *  7. PAGE POSTURE BUDGET (engineering/crawl_posture_budget.json): per-rule page
 *     counts; a new rule or an overrun is red, banking only lowers.
 *  8. API FAILURES ARE READ ONLY AFTER A DRAIN (scripts/lib/browser_probe.ts
 *     watchApiFailures): a failure reaches the log only after its body is read;
 *     the log's ONE read (`take`) settles every read already started first — in a
 *     loop, so one that starts during the drain is waited for too — and the oracle's
 *     verdict and its report judge that same list. The crawl holds no other handle on the list (the raw listener is not
 *     exported), so every judging site — journey, tool deep link, oracle refusal,
 *     page report — drops an expected code only after its body landed and never
 *     loses a late failure; no call-site drain exists to delete.
 *  9. A JOURNEY WAITS FOR THE SAVE, NOT A GUESS (journey_cases awaitStoredValue):
 *     unsaved_changes_warning read the stored value once after a fixed 2 s — on a
 *     loaded machine the closing page's save committed later and a SAVED edit was
 *     reported lost (the 2026-12-11 editor red). A value that lands late is seen;
 *     one that never lands answers the old value at the deadline; a warned leave
 *     stops the wait.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unexpectedFailures, watchApiFailures } from '../../scripts/lib/browser_probe.ts';
import {
	emptyWalkProblems,
	flagProblems,
	type ServedInstance,
	unknownNames,
	valuedComponents,
} from '../../scripts/lib/crawl_selection.ts';
import { buildDataItem } from '../../src/core/resolve/component_data.ts';
import { trackedRepoFiles } from '../helpers/css_reference_corpus.ts';
import { scriptTreeFiles } from '../helpers/door_census.ts';
import {
	bankCrawlInventory,
	bankPostureBudget,
	CRAWL_INVENTORY_PATH,
	CRAWL_INVENTORY_RULE,
	CRAWL_POSTURE_PATH,
	CRAWL_POSTURE_RULE,
	type CrawlInventory,
	type CrawlPostureBudget,
	crawlCoverageShortfalls,
	INTERMITTENT,
	KNOWN_FAILING,
	postureOverruns,
} from '../helpers/feature_crawl_ratchet.ts';
import { awaitStoredValue, JOURNEYS, JOURNEYS_PENDING } from '../helpers/journey_cases.ts';
import { acquireSuiteRunLock, suiteRunLockPath } from '../helpers/suite_run_lock.ts';
import { isGrantOnlyTool } from '../helpers/tool_directory_corpus.ts';
import { TOOL_OPERATED, TOOL_OPERATION_PENDING } from '../helpers/tool_operation_cases.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const CLIENT_SUITES = join(REPO_ROOT, 'client/dedalo/test/client/js');

describe('what a run walked, and what a page served (RDA-220 / RDA-228)', () => {
	const item = (entries: unknown[] | null) =>
		buildDataItem('test52', 'test3', 1, 'edit', 'lg-nolan', entries);
	const instance = (model: string, entries: unknown[] | null): ServedInstance => ({
		model,
		section_id: 1,
		data: item(entries),
	});

	test('the oracle sees a value in the data item the server really builds', () => {
		const valued = instance('component_input_text', [{ id: 1, value: 'secret' }]);
		const rows = [valued, instance('component_date', []), instance('section', [{ id: 1 }])];
		expect(valuedComponents(rows)).toEqual([valued]);
		expect(valuedComponents([{ ...valued, data: null }])).toEqual([]);
	});

	test('a flag or a name outside its closed set is a usage problem, never an empty selection', () => {
		const flags = { valued: ['--persona', '--only'], bare: ['--strict'] };
		expect(flagProblems(['--persona', 'editor', '--strict'], flags)).toEqual([]);
		expect(flagProblems(['--persnoa', 'editor'], flags)).toHaveLength(2);
		expect(flagProblems(['--only', '--strict'], flags)).toEqual(['--only needs a value']);
		expect(unknownNames('--persona', undefined, ['root'])).toEqual([]);
		expect(unknownNames('--persona', ['root'], ['root', 'editor'])).toEqual([]);
		expect(unknownNames('--persona', ['root', 'editr'], ['root', 'editor'])).toHaveLength(1);
		expect(unknownNames('--persona', [], ['root'])).toHaveLength(1);
	});

	test('a run that walked nothing, or not what it was asked for, is red', () => {
		const run = {
			pages: 3,
			journeys: new Set(['create_record']),
			offered: new Set(['test3']),
			only: undefined,
			journey: undefined,
		};
		expect(emptyWalkProblems(run)).toEqual([]);
		expect(emptyWalkProblems({ ...run, pages: 0, journeys: new Set() })).toHaveLength(1);
		expect(emptyWalkProblems({ ...run, only: ['test3', 'zzcrawl9'] })).toEqual([
			"--only 'zzcrawl9' is in no walked persona's menu: it was not visited",
		]);
		expect(emptyWalkProblems({ ...run, journey: ['logout'] })).toHaveLength(1);
	});

	test('the crawl refuses a misspelled selection with exit 2, before anything starts', () => {
		for (const [script, argv] of [
			['scripts/feature_crawl.ts', ['--persona', 'editr']],
			['scripts/feature_crawl.ts', ['--journey', 'no_such_journey']],
			['scripts/feature_crawl.ts', ['--onyl', 'test3']],
		] as const) {
			const run = Bun.spawnSync([process.execPath, join(REPO_ROOT, script), ...argv]);
			expect({ argv, code: run.exitCode }).toEqual({ argv, code: 2 });
			expect(run.stdout.toString()).not.toContain('personas');
		}
	}, 60_000);
});

describe('tool operation coverage', () => {
	const toolDirs = [
		...new Set(
			trackedRepoFiles()
				.map((file) => file.match(/^tools\/(tool_[^/]+)\//)?.[1])
				.filter((name): name is string => name !== undefined),
		),
	].sort();

	test('census floor (anti-vacuity)', () => {
		expect(toolDirs.length).toBeGreaterThan(30);
	});

	test('every tool is in exactly one list, no stale names', () => {
		const operated = Object.keys(TOOL_OPERATED);
		const pending = Object.keys(TOOL_OPERATION_PENDING);
		const grantOnly = toolDirs.filter(isGrantOnlyTool);
		expect(operated.filter((n) => pending.includes(n))).toEqual([]);
		expect([...operated, ...pending].filter((n) => grantOnly.includes(n))).toEqual([]);
		expect([...operated, ...pending, ...grantOnly].sort()).toEqual(toolDirs);
	});

	test('pending reasons are substantive', () => {
		for (const [name, reason] of Object.entries(TOOL_OPERATION_PENDING))
			expect(`${name}: ${reason.trim().length >= 8}`).toBe(`${name}: true`);
	});

	test('evidence resolves', () => {
		for (const [name, evidence] of Object.entries(TOOL_OPERATED)) {
			const [kind, ref] = evidence.split(':') as [string, string];
			if (kind === 'journey') {
				expect(`${name}: ${ref in JOURNEYS}`).toBe(`${name}: true`);
			} else {
				expect(kind).toBe('client');
				const file = join(CLIENT_SUITES, ref);
				expect(`${name}: ${existsSync(file)}`).toBe(`${name}: true`);
				// a suite that never asks the server anything proves wiring, not operation
				expect(
					`${name}: ${/tool_request|data_manager\.request|api\(|fetch\(/.test(readFileSync(file, 'utf8'))}`,
				).toBe(`${name}: true`);
			}
		}
	});
});

describe('journeys', () => {
	test('written and pending are disjoint; reasons substantive', () => {
		expect(Object.keys(JOURNEYS).filter((n) => n in JOURNEYS_PENDING)).toEqual([]);
		for (const [name, reason] of Object.entries(JOURNEYS_PENDING))
			expect(`${name}: ${reason.trim().length >= 8}`).toBe(`${name}: true`);
		expect(Object.keys(JOURNEYS).length).toBeGreaterThan(0);
	});

	test('every journey names a persona', () => {
		for (const [name, j] of Object.entries(JOURNEYS))
			expect(`${name}: ${j.personas.length > 0}`).toBe(`${name}: true`);
	});
});

describe('crawl baseline', () => {
	test('KNOWN_FAILING ids are well-formed and reasoned', () => {
		for (const [id, reason] of [...KNOWN_FAILING, ...INTERMITTENT]) {
			expect(id).toMatch(/^(root|admin|editor):[^:]+:[^:]+:.+$/);
			expect(`${id}: ${reason.trim().length >= 8}`).toBe(`${id}: true`);
		}
	});

	test('an id is either KNOWN_FAILING or INTERMITTENT, never both', () => {
		expect([...INTERMITTENT.keys()].filter((id) => KNOWN_FAILING.has(id))).toEqual([]);
	});
});

describe('crawl personas (suite DB)', () => {
	let fixture: typeof import('../helpers/crawl_persona_fixture.ts');
	beforeAll(async () => {
		await import('../../src/core/components/registry.ts');
		fixture = await import('../helpers/crawl_persona_fixture.ts');
		await fixture.installCrawlPersonaFixture();
	});
	afterAll(async () => {
		await fixture.removeCrawlPersonaFixture();
	});

	test('editor: not admin, edit / read-only / hidden / denied, project-scoped', async () => {
		const { resolvePrincipal, getPermissions } = await import(
			'../../src/core/security/permissions.ts'
		);
		const { principalCanAccessRecord } = await import('../../src/core/security/record_scope.ts');
		const editor = await resolvePrincipal(fixture.CRAWL_EDITOR_USER_ID);
		const admin = await resolvePrincipal(fixture.CRAWL_ADMIN_USER_ID);
		const s = fixture.CRAWL_EDIT_SECTION;
		expect(editor.isGlobalAdmin).toBe(false);
		expect(admin.isGlobalAdmin).toBe(true);
		expect(await getPermissions(editor, s, fixture.CRAWL_TEXT_COMPONENT)).toBe(2);
		expect(await getPermissions(editor, s, fixture.CRAWL_READONLY_COMPONENT)).toBe(1);
		expect(await getPermissions(editor, s, fixture.CRAWL_HIDDEN_COMPONENT)).toBe(0);
		expect(
			await getPermissions(editor, fixture.CRAWL_DENIED_SECTION, fixture.CRAWL_DENIED_SECTION),
		).toBe(0);
		expect(await principalCanAccessRecord(s, fixture.CRAWL_RECORD_IN_A, editor)).toBe(true);
		expect(await principalCanAccessRecord(s, fixture.CRAWL_RECORD_IN_B, editor)).toBe(false);
		expect(await principalCanAccessRecord(s, fixture.CRAWL_RECORD_IN_B, admin)).toBe(true);
	});

	// 4b. A journey arms a run-created sweep (feature_crawl armSweep → "every row ABOVE
	// the counter mark") on test3 mid-crawl. The fixture's explicit-id rows must lie at
	// or below every such mark, or the sweep eats them (CI 2026-11-01: fresh suite DB,
	// test3 counter below 948101 → the editor persona lost both records). Non-vacuous
	// on a fresh suite DB (CI); a long-lived one whose counter already passed the ids
	// cannot show the defect.
	test('an armed run-created sweep never removes a fixture row', async () => {
		const { armRunCreatedSweep } = await import('../../src/core/test_data/run_created_records.ts');
		const { sql } = await import('../../src/core/db/postgres.ts');
		const rows = fixture.CRAWL_FIXTURE_ROWS;
		expect(rows.length).toBeGreaterThan(0);
		for (const tipo of new Set(rows.map((r) => r.sectionTipo))) {
			const table = rows.find((r) => r.sectionTipo === tipo)?.table as string;
			const sweeper = await armRunCreatedSweep(tipo, table);
			for (const r of rows.filter((x) => x.sectionTipo === tipo))
				expect(`${tipo}:${r.sectionId}<=${sweeper.mark}`).toBe(
					`${tipo}:${r.sectionId}<=${Math.max(sweeper.mark, r.sectionId)}`,
				);
			// the outcome on the section the journeys really sweep (test3); the other
			// sections' marks are asserted above without deleting their stray rows
			if (tipo === fixture.CRAWL_EDIT_SECTION) await sweeper.sweep();
		}
		for (const r of rows) {
			const found = await sql.unsafe(
				`SELECT 1 FROM "${r.table}" WHERE section_tipo = $1 AND section_id = $2`,
				[r.sectionTipo, r.sectionId],
			);
			expect(`${r.table}/${r.sectionTipo}/${r.sectionId}:${found.length}`).toBe(
				`${r.table}/${r.sectionTipo}/${r.sectionId}:1`,
			);
		}
	});

	// 4c. The leg above cannot discriminate once a run raised the owned counters past the
	// ids (they never come down). The PROPERTY it rests on — the fixture's write door
	// raises the counter to the row it writes — is proven here on every DB: a scratch tipo
	// with no counter, one row at a high explicit id, then the sweep armed at its mark.
	test("the fixture's write door raises the counter to the id it writes (scratch tipo)", async () => {
		const { armRunCreatedSweep, runCounterMark } = await import(
			'../../src/core/test_data/run_created_records.ts'
		);
		const { cleanScratchTipo } = await import('../helpers/test_data.ts');
		const { sql } = await import('../../src/core/db/postgres.ts');
		const tipo = 'zzcrawlfix1';
		await cleanScratchTipo(tipo);
		try {
			expect(await runCounterMark(tipo)).toBe(0);
			await fixture.insert('matrix_test', tipo, 948777, {});
			expect(await runCounterMark(tipo)).toBe(948777);
			const sweeper = await armRunCreatedSweep(tipo, 'matrix_test');
			await sweeper.sweep();
			const found = await sql.unsafe(
				'SELECT 1 FROM matrix_test WHERE section_tipo = $1 AND section_id = 948777',
				[tipo],
			);
			expect(found.length).toBe(1);
		} finally {
			await cleanScratchTipo(tipo);
		}
	});
});

describe('one suite run at a time — the suite run lock', () => {
	const TOKEN = 'DEDALO_SUITE_RUN_LOCK';
	let dir = '';
	let savedToken: string | undefined;
	let savedWorker: string | undefined;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'suite_lock_'));
		savedToken = process.env[TOKEN]; // this very process holds the REAL lock (preload)
		// the cases model a standalone process; the worker case sets it itself
		savedWorker = process.env.BUN_TEST_WORKER_ID;
		delete process.env.BUN_TEST_WORKER_ID;
	});
	afterAll(() => {
		if (savedToken === undefined) delete process.env[TOKEN];
		else process.env[TOKEN] = savedToken;
		if (savedWorker !== undefined) process.env.BUN_TEST_WORKER_ID = savedWorker;
		rmSync(dir, { recursive: true, force: true });
	});
	const plant = (db: string, pid: number, lockDir = dir) =>
		writeFileSync(
			suiteRunLockPath(db, lockDir),
			JSON.stringify({ pid, holder: 'lock holder', started: 'then' }),
		);

	test('free → taken; a second taker in another live process is refused, naming the holder', () => {
		const release = acquireSuiteRunLock('lockfree', 'lock test', { dir });
		expect(existsSync(suiteRunLockPath('lockfree', dir))).toBe(true);
		release();
		expect(existsSync(suiteRunLockPath('lockfree', dir))).toBe(false);
		plant('lockheld', 1); // a live process that is neither us nor our run (ppid)
		delete process.env[TOKEN];
		expect(() => acquireSuiteRunLock('lockheld', 'lock test', { dir })).toThrow(
			/REFUSED.*lock holder/,
		);
	});

	test('a `bun test --parallel` worker passes a lock its run (ppid) holds, and hands the token on', () => {
		try {
			process.env.BUN_TEST_WORKER_ID = '1';
			delete process.env[TOKEN];
			plant('locksibling', process.ppid);
			expect(() => acquireSuiteRunLock('locksibling', 'lock test', { dir })).not.toThrow();
			expect(process.env[TOKEN]).toBe(`${suiteRunLockPath('locksibling', dir)}#${process.ppid}`);
			delete process.env.BUN_TEST_WORKER_ID;
			delete process.env[TOKEN];
			expect(() => acquireSuiteRunLock('locksibling', 'lock test', { dir })).toThrow(/REFUSED/);
		} finally {
			delete process.env.BUN_TEST_WORKER_ID;
		}
	});

	test("a dead holder's lock is reclaimed; the holder's own children pass", () => {
		plant('lockstale', 2 ** 22 + 12345); // above macOS/Linux default pid_max: never alive
		acquireSuiteRunLock('lockstale', 'lock test', { dir })();
		plant('locknested', process.ppid);
		process.env[TOKEN] = `${suiteRunLockPath('locknested', dir)}#${process.ppid}`;
		expect(() => acquireSuiteRunLock('locknested', 'lock test', { dir })).not.toThrow();
		expect(JSON.parse(readFileSync(suiteRunLockPath('locknested', dir), 'utf8')).pid).toBe(
			process.ppid,
		);
	});

	/**
	 * RACERS real processes take each lock of `names` at the same instant and keep it until all
	 * are done; per lock, what each one was told (`held`, or the refusal).
	 */
	const race = async (
		names: readonly string[],
		lockDir: string,
	): Promise<Map<string, string[]>> => {
		const script = join(dir, 'racer.ts');
		writeFileSync(
			script,
			`import { acquireSuiteRunLock } from ${JSON.stringify(join(import.meta.dir, '../helpers/suite_run_lock.ts'))};
			const [dir, names, step] = [process.argv[2], JSON.parse(process.argv[3]), 30];
			console.log('ready');
			const start = Number(await new Promise((go) => process.stdin.once('data', (d) => go(String(d)))));
			const told = names.map((name, round) => {
				while (Date.now() < start + round * step);
				try { acquireSuiteRunLock(name, 'racer', { dir }); return 'held ' + process.pid; }
				catch (error) { return String(error.message); }
			});
			console.log(JSON.stringify(told));
			await new Promise((stop) => process.stdin.once('end', stop).resume());
			process.exit(0);`,
		);
		const env = { ...process.env };
		delete env[TOKEN]; // a racer is a run of its own, not a child of this one
		const racers = Array.from({ length: RACERS }, () =>
			Bun.spawn([process.execPath, script, lockDir, JSON.stringify(names)], {
				env,
				stdin: 'pipe',
				stdout: 'pipe',
				stderr: 'inherit',
			}),
		);
		try {
			const lines = racers.map((racer) => stdoutLines(racer.stdout));
			for (const line of lines) expect(await line()).toBe('ready');
			const start = Date.now() + 100;
			for (const racer of racers) {
				racer.stdin.write(`${start}`);
				racer.stdin.flush();
			}
			const told: string[][] = [];
			for (const line of lines) told.push(JSON.parse(await line()));
			return new Map(
				names.map((name, round) => [name, told.map((answers) => `${answers[round]}`)]),
			);
		} finally {
			for (const racer of racers) racer.stdin.end();
			await Promise.all(racers.map((racer) => racer.exited));
		}
	};
	const RACERS = 6;
	/** A reader of `stream`'s next line. */
	const stdoutLines = (stream: ReadableStream<Uint8Array>): (() => Promise<string>) => {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let buffer = '';
		return async () => {
			while (!buffer.includes('\n')) {
				const { value, done } = await reader.read();
				if (done) throw new Error(`racer ended early: ${buffer}`);
				buffer += decoder.decode(value, { stream: true });
			}
			const [line = '', ...rest] = buffer.split('\n');
			buffer = rest.join('\n');
			return line;
		};
	};

	test('takers released together: ONE holds the lock, every other is refused by its name (RDA-1723)', async () => {
		const names = (kind: string) => Array.from({ length: 15 }, (_, round) => `${kind}${round}`);
		const free = names('racefree');
		const stale = names('racestale');
		const torn = names('racetorn');
		const lockDir = join(dir, 'raced');
		mkdirSync(lockDir);
		for (const name of stale) plant(name, 2 ** 22 + 12345, lockDir);
		for (const name of torn) writeFileSync(suiteRunLockPath(name, lockDir), '');
		const told = await race([...free, ...stale, ...torn], lockDir);
		const wrong: string[] = [];
		for (const [name, answers] of told) {
			const holders = answers.filter((answer) => answer.startsWith('held '));
			const pid = holders[0]?.slice('held '.length);
			const refused = answers.filter((answer) =>
				answer.startsWith(`REFUSED: suite database '${name}' is in use by racer (pid ${pid},`),
			);
			if (holders.length !== 1 || refused.length !== RACERS - 1)
				wrong.push(`${name}: ${answers.join(' | ')}`);
		}
		expect(told.size).toBe(45);
		expect(wrong).toEqual([]);
		// every racer released its own: no lock, no temp file, no claim is left (rmdir refuses one)
		expect(() => rmdirSync(lockDir)).not.toThrow();
	}, 30_000);

	test('a claim whose taker died does not block the reclaim of a stale lock', () => {
		plant('lockclaim', 2 ** 22 + 12345);
		const path = suiteRunLockPath('lockclaim', dir);
		const digest = createHash('sha256').update(readFileSync(path, 'utf8')).digest('hex');
		const claim = `${path}.${digest.slice(0, 16)}`;
		writeFileSync(claim, JSON.stringify({ pid: 2 ** 22 + 54321, holder: 'x', started: 'then' }));
		acquireSuiteRunLock('lockclaim', 'lock test', { dir })();
		expect([existsSync(path), existsSync(claim)]).toEqual([false, false]);
	});

	/**
	 * The runners are DERIVED (RDA-1632): a script that resolves the suite database, or starts its
	 * test-data writers, holds the lock. A list of six files let four drills write to it holding nothing.
	 */
	test('every script that takes the suite database for itself holds the lock, and so does bun test', () => {
		const TAKES =
			/\b(?:resolveSuiteDatabase|rebuildTestMediaRoot|installAclIdentityFixture|ensureSuiteLoginPassword)\(/;
		const HOLDS = /\b(?:acquireSuiteRunLock|claimSuiteDatabase)\(/;
		const runners = scriptTreeFiles().filter(
			({ source }) => TAKES.test(source) || HOLDS.test(source),
		);
		expect(runners.map(({ file }) => file)).toContain('scripts/update_drill.ts');
		expect(runners.filter(({ source }) => !HOLDS.test(source)).map(({ file }) => file)).toEqual([]);
		const preload = readFileSync(join(REPO_ROOT, 'test/preload/canonical_test3.ts'), 'utf8');
		expect(preload).toMatch(HOLDS);
	});

	test('a live run stops every drill before it touches anything', async () => {
		const suiteDb = 'zz_never_created_test';
		const locks = suiteRunLockPath(suiteDb, join(dir, 'dedalo_suite_run_locks'));
		mkdirSync(join(dir, 'dedalo_suite_run_locks'), { recursive: true, mode: 0o700 });
		writeFileSync(
			locks,
			JSON.stringify({ pid: process.pid, holder: 'planted run', started: 'now' }),
		);
		const env: Record<string, string | undefined> = {
			...process.env,
			TMPDIR: dir,
			DEDALO_TEST_DATABASE: suiteDb,
			DEDALO_SUITE_RUN_LOCK: undefined,
			BUN_TEST_WORKER_ID: undefined,
		};
		for (const drill of ['update_drill', 'update_full_drill']) {
			const child = Bun.spawn(
				[process.execPath, 'run', join(REPO_ROOT, 'scripts', `${drill}.ts`)],
				{
					env,
					stdout: 'ignore',
					stderr: 'pipe',
				},
			);
			const said = await new Response(child.stderr).text();
			expect(await child.exited, drill).not.toBe(0);
			expect(said, drill).toContain(
				`REFUSED: suite database '${suiteDb}' is in use by planted run`,
			);
		}
	}, 60_000);
});

describe('coverage floors — engineering/crawl_inventory.json', () => {
	const record = JSON.parse(
		readFileSync(join(import.meta.dir, '../..', CRAWL_INVENTORY_PATH), 'utf8'),
	) as CrawlInventory;

	test('the record carries its rule and real floors (three personas, every menu branch)', () => {
		expect(Object.keys(record).sort()).toEqual(['check_floor', 'page_floor', 'rule']);
		expect(record.rule).toBe(CRAWL_INVENTORY_RULE);
		expect(Number.isInteger(record.page_floor)).toBe(true);
		expect(Number.isInteger(record.check_floor)).toBe(true);
		expect(record.page_floor).toBeGreaterThan(500);
		expect(record.check_floor).toBeGreaterThan(record.page_floor);
	});

	test('a run below a floor is named; one at or above is not', () => {
		const floor = { rule: CRAWL_INVENTORY_RULE, page_floor: 10, check_floor: 100 };
		expect(crawlCoverageShortfalls(floor, { pages: 9, checks: 99 })).toHaveLength(2);
		expect(crawlCoverageShortfalls(floor, { pages: 10, checks: 100 })).toHaveLength(0);
	});

	test('banking raises a floor to the observed count less the slack, and never lowers one', () => {
		const floor = { rule: 'old', page_floor: 10, check_floor: 100 };
		expect(bankCrawlInventory(floor, { pages: 1000, checks: 90 })).toEqual({
			rule: CRAWL_INVENTORY_RULE,
			page_floor: 980,
			check_floor: 100,
		});
	});
});

describe('page posture budget — engineering/crawl_posture_budget.json', () => {
	test('the record carries its rule and only positive per-rule budgets', () => {
		const record = JSON.parse(
			readFileSync(join(import.meta.dir, '../..', CRAWL_POSTURE_PATH), 'utf8'),
		) as CrawlPostureBudget;
		expect(record.rule).toBe(CRAWL_POSTURE_RULE);
		const entries = Object.entries(record.budgets);
		expect(entries.length).toBeGreaterThan(0);
		for (const [key, pages] of entries) {
			expect(key).toMatch(/^(a11y:[a-z0-9-]+|keyboard|phone_overflow)$/);
			expect(Number.isInteger(pages) && pages > 0).toBe(true);
		}
	});

	test('an unbudgeted rule and an overrun are red; within budget is not', () => {
		const budget = { rule: CRAWL_POSTURE_RULE, budgets: { 'a11y:image-alt': 3 } };
		expect(postureOverruns(budget, { 'a11y:image-alt': 3 })).toHaveLength(0);
		expect(postureOverruns(budget, { 'a11y:image-alt': 4, keyboard: 1 })).toEqual([
			'a11y:image-alt: 4 pages, the budget is 3',
			'keyboard: 1 pages, a rule with no budget',
		]);
	});

	test('banking lowers a budget, drops a cleared rule, and never raises one', () => {
		const budget = { rule: 'old', budgets: { 'a11y:image-alt': 3, keyboard: 2 } };
		expect(bankPostureBudget(budget, { 'a11y:image-alt': 5, phone_overflow: 9 })).toEqual({
			rule: CRAWL_POSTURE_RULE,
			budgets: { 'a11y:image-alt': 3 },
		});
	});
});

describe('API failures are read only after a drain (browser_probe watchApiFailures)', () => {
	/** A page whose API answers' bodies are read only when each answer's `release` runs. */
	const latePage = () => {
		let listener: ((res: unknown) => void) | null = null;
		const page = {
			on: (_event: string, handler: (res: unknown) => void) => {
				listener = handler;
			},
		};
		/** One `ok:false` answer with `code`; returns the release of its body. */
		const respond = (code: string): (() => void) => {
			let release: () => void = () => {};
			const body = new Promise<unknown>((resolve) => {
				release = () => resolve({ ok: false, error: { code } });
			});
			listener?.({
				url: () => 'http://suite/dedalo/core/api/v1/json/',
				headers: () => ({ 'content-type': 'application/json' }),
				json: () => body,
				request: () => ({ postData: () => '{"action":"save","source":{"model":"m"}}' }),
			});
			return () => release();
		};
		return { page, respond };
	};
	const codes = (list: readonly { code: string }[]) => list.map((f) => f.code);

	test('take: late bodies are in the list (expected filtered AFTER), the log emptied', async () => {
		const { page, respond } = latePage();
		const log = watchApiFailures(page as never, 'http://suite');
		const expectedLate = respond('perm.denied');
		const unexpectedLate = respond('internal.unexpected');
		// the race the crawl lost: both bodies land only after the judge started reading
		const taken = log.take();
		setTimeout(expectedLate, 20);
		setTimeout(unexpectedLate, 30);
		const all = await taken;
		// the verdict's list holds the expected code (a refusal's perm.* answer) …
		expect(codes(all)).toEqual(['perm.denied', 'internal.unexpected']);
		// … and the report drops it, only after the drain
		expect(codes(unexpectedFailures(all, (code) => code.startsWith('perm.')))).toEqual([
			'internal.unexpected',
		]);
		expect(codes(unexpectedFailures(all))).toEqual(['perm.denied', 'internal.unexpected']);
		expect(await log.take()).toEqual([]);
	});

	test('take: an answer that STARTS while the drain waits is drained too (loop, not one pass)', async () => {
		const { page, respond } = latePage();
		const log = watchApiFailures(page as never, 'http://suite');
		const first = respond('internal.first');
		const taken = log.take();
		let second: () => void = () => {};
		// the second answer's event arrives while the drain is waiting on the first
		setTimeout(() => {
			second = respond('internal.second');
		}, 10);
		setTimeout(() => first(), 20);
		setTimeout(() => second(), 40);
		expect(codes(await taken)).toEqual(['internal.first', 'internal.second']);
	});

	test('control: nothing in flight → take resolves at once, empty', async () => {
		const { page } = latePage();
		const log = watchApiFailures(page as never, 'http://suite');
		expect(await log.take()).toEqual([]);
	});

	// the oracle's verdict and its report read ONE take (a peek beside the take let a call
	// site swap them and empty the log before the report): the log has no other read
	test('the log has ONE read: take', () => {
		const { page } = latePage();
		expect(Object.keys(watchApiFailures(page as never, 'http://suite'))).toEqual(['take']);
	});
});

describe('a journey waits for the save, not a fixed sleep (journey_cases awaitStoredValue)', () => {
	// a store whose value changes `landsAfterMs` after the wait starts
	const store = (landsAfterMs: number | null) => {
		const start = Date.now();
		let reads = 0;
		return {
			read: async () => {
				reads++;
				return landsAfterMs !== null && Date.now() - start >= landsAfterMs ? '"typed"' : '"old"';
			},
			reads: () => reads,
		};
	};

	test('a save that commits LATE (past the old fixed 2 s) is seen', async () => {
		const late = store(2_600);
		const stored = await awaitStoredValue({
			read: late.read,
			expected: 'typed',
			deadlineMs: 8_000,
			intervalMs: 50,
		});
		expect(stored).toBe('"typed"');
	});

	test('a value that never lands answers the old one at the deadline (a real loss stays red)', async () => {
		const never = store(null);
		const started = Date.now();
		const stored = await awaitStoredValue({
			read: never.read,
			expected: 'typed',
			deadlineMs: 400,
			intervalMs: 50,
		});
		expect(stored).toBe('"old"');
		expect(Date.now() - started).toBeGreaterThanOrEqual(400);
	});

	test('a warned leave (settled) stops the wait; no expected value reads once', async () => {
		const warned = store(null);
		expect(
			await awaitStoredValue({
				read: warned.read,
				expected: 'typed',
				settled: () => true,
				deadlineMs: 5_000,
			}),
		).toBe('"old"');
		expect(warned.reads()).toBe(1);
		const plain = store(null);
		expect(await awaitStoredValue({ read: plain.read, expected: null, deadlineMs: 5_000 })).toBe(
			'"old"',
		);
		expect(plain.reads()).toBe(1);
	});

	test('the journey reads its outcome through the wait', () => {
		const source = readFileSync(join(import.meta.dir, '..', 'helpers', 'journey_cases.ts'), 'utf8');
		const body = source.slice(
			source.indexOf('unsaved_changes_warning: {'),
			source.indexOf('restore_component_value: {'),
		);
		expect(body).toMatch(/awaitStoredValue\(\{/);
		expect(body, 'no fixed sleep decides when the stored value is read').not.toMatch(
			/setTimeout\(r, 2_000\)/,
		);
	});
});
