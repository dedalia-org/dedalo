/**
 * THE CACHE CHANNEL (RDA-1445, src/core/db/cache_channel.ts): a write in one process
 * drops the cached answer of ANOTHER process on the same database.
 *
 * Measured with two real processes on the suite database, never by calling the replay:
 *  - a COMMAND (a child that writes and ends with process.exit at once) → this process;
 *  - this process → a long-lived listening child, records and ontology;
 *  - a clear made outside the record chokepoint (tools registry, search stores) is announced too;
 *  - a payload too long for Postgres still reaches the peer (as "everything");
 *  - a process ignores its own notices; a lost connection comes back and clears everything;
 *  - a broken NOTIFY never fails a write, a hanging one never holds a serving process;
 *  - a probe that waits for a busy pool is not a lost one;
 *  - a LISTEN that delivers nothing (a pooler in transaction mode) reads `undelivered`,
 *    and /health names it.
 *
 * Scratch: matrix_test through `test2` with one reserved id, and the `zzcachan` TLD.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHealthPayload } from '../../src/core/api/health_payload.ts';
import { deleteDdOntologyNode, upsertDdOntologyNode } from '../../src/core/db/dd_ontology.ts';
import { cacheChannelState, sql, stopCacheChannel } from '../../src/core/db/postgres.ts';
import { createDataCache } from '../../src/core/ontology/cache_factory.ts';
import { getDatalist } from '../../src/core/relations/datalist.ts';
import { startCacheRelay } from '../../src/core/section_record/cache_relay.ts';
import { persistRecordColumns } from '../../src/core/section_record/record_write.ts';
import {
	fireSaveEvent,
	registerSectionDataListener,
	unregisterSectionDataListener,
} from '../../src/core/section_record/save_event.ts';
import { registerToolCacheReset } from '../../src/core/tools/cache.ts';
import { nameOf, walkAst } from '../helpers/ast_walk.ts';
import { REPO_ROOT, repoModule } from '../helpers/child_driver.ts';
import { parseModule } from '../helpers/door_census.ts';
import { engineSourceFiles } from '../helpers/engine_source_corpus.ts';
import { cleanScratchRecord } from '../helpers/test_data.ts';

const TABLE = 'matrix_test';
const SECTION = 'test2';
const RECORD = 900417;
const NODE = 'zzcachan1';
const PATIENCE_MS = 10_000;

const DATALIST = `{ source: { request_config: [{ api_engine: 'dedalo', sqo: { section_tipo: ['${SECTION}'] }, show: { ddo_map: [] } }] } }`;
const DATALIST_PROPERTIES = {
	source: {
		request_config: [
			{ api_engine: 'dedalo', sqo: { section_tipo: [SECTION] }, show: { ddo_map: [] } },
		],
	},
};

/** Is the scratch record an option of the CACHED list of this process? */
async function offered(): Promise<boolean> {
	const list = await getDatalist(
		'zzcachan2',
		DATALIST_PROPERTIES,
		{ section_tipo: SECTION, section_id: null },
		'lg-eng',
	);
	return list.some((item) => item.section_id === RECORD);
}

const writeRecord = () =>
	persistRecordColumns(
		{ table: TABLE, sectionTipo: SECTION, sectionId: RECORD },
		{ string: { test1: [{ id: 1, lang: 'lg-eng', value: 'cache channel probe' }] } },
		false,
		{ actor: -1 },
	);

async function until(what: string, reached: () => boolean | Promise<boolean>): Promise<void> {
	const end = performance.now() + PATIENCE_MS;
	while (!(await reached())) {
		if (performance.now() > end) throw new Error(`cache_channel: ${what} never happened`);
		await Bun.sleep(10);
	}
}

const scratch = mkdtempSync(join(tmpdir(), 'cache-channel-'));

/** Start `source` as another process of the suite database. */
function otherProcess(name: string, source: string, env: Record<string, string> = {}) {
	const file = join(scratch, name);
	writeFileSync(file, source, 'utf8');
	return Bun.spawn([process.execPath, file], {
		cwd: REPO_ROOT,
		env: { ...process.env, ...env } as Record<string, string>,
		stdout: 'pipe',
		stderr: 'pipe',
	});
}

async function finished(child: ReturnType<typeof otherProcess>) {
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, exitCode };
}

const clean = async () => {
	await cleanScratchRecord(SECTION, RECORD, TABLE);
	await deleteDdOntologyNode(NODE);
};

beforeAll(async () => {
	await clean();
	await startCacheRelay('background');
	await until('the probe coming back', () => cacheChannelState() === 'listening');
}, 60_000);
afterAll(async () => {
	await stopCacheChannel();
	await clean();
	rmSync(scratch, { recursive: true, force: true });
}, 60_000);

describe('a write in another process', () => {
	test('a command that commits and exits at once: the cached list of this process is read again', async () => {
		expect(await offered()).toBe(false);
		const child = await finished(
			otherProcess(
				'command.ts',
				`import { withTransaction } from ${repoModule('src/core/db/postgres.ts')};
import { persistRecordColumns } from ${repoModule('src/core/section_record/record_write.ts')};
await withTransaction(() => persistRecordColumns(
	{ table: '${TABLE}', sectionTipo: '${SECTION}', sectionId: ${RECORD} },
	{ string: { test1: [{ id: 1, lang: 'lg-eng', value: 'x' }] } }, false, { actor: -1 }));
process.exit(0);`,
			),
		);
		expect(child.exitCode).toBe(0);
		await until('the option written by the command', offered);
	}, 60_000);

	test('more sections than one payload holds: every record-derived cache is dropped', async () => {
		const deaf = createDataCache<string, number>(() => {});
		deaf.set('kept', 1);
		await fireSaveEvent(SECTION);
		expect(deaf.size).toBe(1);
		const child = await finished(
			otherProcess(
				'many.ts',
				`import { withTransaction } from ${repoModule('src/core/db/postgres.ts')};
import { fireSaveEvent } from ${repoModule('src/core/section_record/save_event.ts')};
await withTransaction(async () => { for (let i = 1; i <= 2000; i++) await fireSaveEvent('zzcachan' + i); });
process.exit(0);`,
			),
		);
		expect({ code: child.exitCode, stderr: child.stderr }).toEqual({ code: 0, stderr: '' });
		await until('the whole clear', () => deaf.size === 0);
	}, 60_000);
});

test('a write here reaches a running listener: its option list and its ontology node', async () => {
	await cleanScratchRecord(SECTION, RECORD, TABLE);
	await upsertDdOntologyNode({ tipo: NODE, parent: 'test1', tld: 'zzcachan', model: 'section' });
	const child = otherProcess(
		'listener.ts',
		`import { closeDatabasePool } from ${repoModule('src/core/db/postgres.ts')};
import { getNode } from ${repoModule('src/core/ontology/resolver.ts')};
import { getDatalist } from ${repoModule('src/core/relations/datalist.ts')};
import { startCacheRelay } from ${repoModule('src/core/section_record/cache_relay.ts')};
await startCacheRelay('background');
const offered = async () => (await getDatalist('zzcachan3', ${DATALIST}, { section_tipo: '${SECTION}', section_id: null }, 'lg-eng')).some((item) => item.section_id === ${RECORD});
const model = async () => (await getNode('${NODE}'))?.model;
console.log('BEFORE ' + JSON.stringify([await offered(), await model()]));
const end = performance.now() + ${PATIENCE_MS};
while (performance.now() < end && !((await offered()) && (await model()) === 'area')) await Bun.sleep(10);
console.log('AFTER ' + JSON.stringify([await offered(), await model()]));
await closeDatabasePool();`,
	);
	let stdout = '';
	const decoder = new TextDecoder();
	for await (const chunk of child.stdout) {
		const first = !stdout.includes('BEFORE');
		stdout += decoder.decode(chunk, { stream: true });
		if (!first || !stdout.includes('BEFORE')) continue;
		await writeRecord();
		await upsertDdOntologyNode({ tipo: NODE, parent: 'test1', tld: 'zzcachan', model: 'area' });
	}
	expect(stdout).toContain('BEFORE [false,"section"]');
	expect(stdout).toContain('AFTER [true,"area"]');
	// closeDatabasePool ended the listening connection: nothing keeps the process alive.
	expect(await child.exited).toBe(0);
}, 60_000);

test('its own notice changes nothing here: one local write, one invalidation', async () => {
	const heard: string[] = [];
	const listener = (sectionTipo: string) => {
		if (sectionTipo.startsWith('zzcachan')) heard.push(sectionTipo);
	};
	registerSectionDataListener(listener);
	try {
		await fireSaveEvent('zzcachan9');
		// a foreign notice sent AFTER ours has been heard: ours has passed by then
		await Bun.sleep(100);
		await sql.unsafe(`SELECT pg_notify('dedalo_cache', $1)`, [
			JSON.stringify({ o: 'zz-peer', s: ['zzcachan8'] }),
		]);
		await until('the foreign notice', () => heard.includes('zzcachan8'));
		expect(heard).toEqual(['zzcachan9', 'zzcachan8']);
	} finally {
		unregisterSectionDataListener(listener);
	}
});

test('a lost connection comes back by itself and clears every cache', async () => {
	const deaf = createDataCache<string, number>(() => {});
	deaf.set('kept', 1);
	const [killed] = (await sql.unsafe(
		`SELECT count(pg_terminate_backend(pid))::int AS n FROM pg_stat_activity
		 WHERE datname = current_database() AND application_name = $1`,
		[`dedalo_cache:${process.pid}`],
	)) as { n: number }[];
	// ONE listening connection per process.
	expect(killed?.n).toBe(1);
	await until('the clear after the reconnect', () => deaf.size === 0);
	await until('the probe coming back', () => cacheChannelState() === 'listening');
});

test('a command that changes a cache outside the record chokepoint reaches this process: the tools registry, the search stores (RDA-1445)', async () => {
	let toolResets = 0;
	registerToolCacheReset(() => {
		toolResets++;
	});
	const tools = await finished(
		otherProcess(
			'tools.ts',
			`import { importTools } from ${repoModule('src/core/tools/register.ts')};
await importTools({ dryRun: false, writeRecord: async () => {} });
process.exit(0);`,
		),
	);
	expect(tools.exitCode).toBe(0);
	await until('the tool caches dropped', () => toolResets > 0);

	const deaf = createDataCache<string, number>(() => {});
	deaf.set('kept', 1);
	const stores = await finished(
		otherProcess(
			'stores.ts',
			`import { ANCILLARY_RECONCILERS, runAncillaryPhase } from ${repoModule('src/core/update/run/ancillary.ts')};
const only = ANCILLARY_RECONCILERS.filter(({ id }) => id === 'search_stores');
const result = await runAncillaryPhase({}, {
	ensureSearchStores: async () => ({ healthy: false, errors: [], ddlApplied: 0, backfilledTables: [], backfilled: {} }),
	reconcileSearchStoreDerivation: async () => ({ rederived: [], stamped: [], errors: 0 }),
}, only);
console.log(result.outcome);
process.exit(0);`,
		),
	);
	expect(stores.stdout).toContain('ok');
	await until('the whole clear', () => deaf.size === 0);
}, 60_000);

test('a busy pool is not a dead channel: a probe waiting for a slot loses no deadline', async () => {
	const child = await finished(
		otherProcess(
			'busy.ts',
			`import { cacheChannelState, sql } from ${repoModule('src/core/db/postgres.ts')};
import { startCacheRelay } from ${repoModule('src/core/section_record/cache_relay.ts')};
const busy = sql.unsafe('SELECT pg_sleep(7)').then(() => {});
await Bun.sleep(200);
await startCacheRelay('background');
await Bun.sleep(5800);
const waiting = cacheChannelState();
await busy;
const end = performance.now() + ${PATIENCE_MS};
while (performance.now() < end && cacheChannelState() !== 'listening') await Bun.sleep(20);
console.log('RESULT ' + JSON.stringify([waiting, cacheChannelState()]));
process.exit(0);`,
			{ DB_POOL_MAX: '1' },
		),
	);
	expect(child.stdout, child.stderr).toContain('RESULT ["starting","listening"]');
}, 60_000);

describe('a NOTIFY that does not work', () => {
	/** A process whose NOTIFY is `replacement`; every other statement is the real one. */
	const withNotify = (replacement: string, body: string) =>
		`const Real = Bun.SQL;
Bun.SQL = function (...options) { return Object.assign(new Real(...options), { notify: ${replacement} }); };
const { cacheChannelState } = await import(${repoModule('src/core/db/postgres.ts')});
const { fireSaveEvent } = await import(${repoModule('src/core/section_record/save_event.ts')});
const { startCacheRelay } = await import(${repoModule('src/core/section_record/cache_relay.ts')});
${body}`;

	test('failing: the write of a command succeeds, and the failure is reported', async () => {
		const child = await finished(
			otherProcess(
				'failing.ts',
				withNotify(
					`async () => { throw new Error('notify refused'); }`,
					`await fireSaveEvent('zzcachan5'); await fireSaveEvent('zzcachan6'); console.log('WRITTEN'); process.exit(0);`,
				),
			),
		);
		expect(child.stdout).toContain('WRITTEN');
		expect(child.stdout + child.stderr).toContain('notice_not_sent');
	}, 60_000);

	test('hanging: a serving process does not wait; the lost probe reads undelivered', async () => {
		const child = await finished(
			otherProcess(
				'hanging.ts',
				withNotify(
					'() => new Promise(() => {})',
					`await startCacheRelay('background');
const at = performance.now();
await fireSaveEvent('zzcachan7');
const waited = performance.now() - at;
while (cacheChannelState() === 'starting') await Bun.sleep(50);
console.log('RESULT ' + JSON.stringify({ fast: waited < 1000, state: cacheChannelState() }));
process.exit(0);`,
				),
			),
		);
		expect(child.stdout).toContain('RESULT {"fast":true,"state":"undelivered"}');
		expect(child.stdout + child.stderr).toContain('transaction mode');
	}, 60_000);
});

test('/health names a channel that hears nothing, and only that', () => {
	const notices = (cacheChannel: ReturnType<typeof cacheChannelState>) =>
		buildHealthPayload({
			dbOk: true,
			entity: 'e',
			installDigest: null,
			requestId: 'r',
			cacheChannel,
		});
	expect(notices('undelivered')).toMatchObject({
		result: 'ok',
		notices: ['cache_notices_undelivered'],
	});
	for (const quiet of ['listening', 'starting', 'off'] as const) {
		expect(notices(quiet).notices).toBeUndefined();
	}
});

/** Each registerSectionDataListener call of a source: does it pass a reset? */
function listenerResets(source: string): boolean[] {
	if (!source.includes('registerSectionDataListener')) return [];
	const found: boolean[] = [];
	walkAst(parseModule('census.ts', source).program, [], (node) => {
		if (node.type !== 'CallExpression' || nameOf(node.callee) !== 'registerSectionDataListener')
			return;
		found.push((node.arguments as unknown[]).length > 1);
	});
	return found;
}

test('the listener census reads every spelling of a registration', () => {
	expect(
		listenerResets(
			`registerSectionDataListener(clearX);
if (a) { registerSectionDataListener((s) => { b(s); }); }
registerSectionDataListener((s) => b(s), clearX);`,
		),
	).toEqual([false, false, true]);
});

test('every section-data listener can be cleared whole: by its own reset, or by the ontology hub', () => {
	const direct: string[] = [];
	const uncovered: string[] = [];
	for (const file of engineSourceFiles()) {
		const source = readFileSync(file, 'utf8');
		if (file.endsWith('save_event.ts')) continue;
		const resets = listenerResets(source);
		if (resets.length === 0) continue;
		direct.push(file);
		if (resets.includes(false) && !/registerOntologyCacheClearer\(/.test(source))
			uncovered.push(file);
	}
	expect(direct.length).toBeGreaterThan(5);
	expect(uncovered).toEqual([]);
});
