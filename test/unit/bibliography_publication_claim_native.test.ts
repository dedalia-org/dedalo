/**
 * A BIBLIOGRAPHY ACQUISITION CLAIMS THE PUBLICATION CODE ON THE IMPORTERS' LOCK —
 * the sibling of RCD-22 (2026-11-27 RC delta, completeness residual).
 *
 * THE DEFECT. tool_bibliography_acquisition creates rsc205 Publications keyed by
 * their Code (rsc137) under a PRIVATE advisory key, `hashtext('rsc205:code:<id>')`.
 * The mapped importers (MARC21: sample_config ddo_map rsc137 on rsc205; Zotero: the
 * key in rsc137) claim the same identity with
 * `acquireValueClaimLock('rsc205', 'rsc137', <trimmed code>)` — key
 * `claim:rsc205:rsc137:<code>`. Disjoint locks: an acquisition and a concurrent
 * import of one identifier both missed the lookup and both created — two records
 * holding one key, the failure RCD-22 closed inside the import path.
 *
 * THE LAW. The acquisition claims through the SAME primitive with the SAME spelling
 * (`claimPublicationCode`, lib/domain/publication_claim.ts): either door holding the
 * claim makes the other WAIT (pg_blocking_pids identity, not a sleep); another
 * identifier never waits. The wiring half pins that the create path takes that claim
 * and that the importers' shipped configs name the same section + code component.
 *
 * THE SERIES TWIN (review residual, same day). The acquisition also creates rsc212
 * Series by their name (rsc214) under a private key (`rsc212:name:<folded>`) while
 * the Zotero `container-title` link finds-or-creates the same Series under the
 * link lock (import_link.ts `lockRecordName`, `rsc212_name:rsc214:<trimmed>`):
 * disjoint again. The acquisition now takes that lock (`claimSeriesName`).
 *
 * THE IMPORT SIDE IS THE IMPORTERS' OWN CODE, never a copy of their key: the
 * shipped Zotero config read by `readZoteroConfig`, the item mapped by
 * `mapCslItem`, the code spelled by `claimSpellings` and locked by `lockCodeClaim`
 * (the doors import_execute.ts `claimedRecord` takes), the link locked by
 * `lockLinkNames` (the door `writeMappedRecord` takes). An importer that changed
 * its key or spelling reds here instead of splitting the doors silently.
 *
 * No record is written: the gate measures the lock queue only (rsc205/rsc212 are
 * not in the suite DB, and the race is decided by the lock, before any write).
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { claimSpellings } from '../../src/core/tools/import_code_lookup.ts';
import { lockCodeClaim } from '../../src/core/tools/import_execute.ts';
import { lockLinkNames } from '../../src/core/tools/import_link.ts';
import { mapCslItem, readZoteroConfig } from '../../src/core/tools/zotero_map.ts';
import {
	CODE_TIPO,
	claimPublicationCode,
	claimSeriesName,
	PUBLICATION_TIPO,
	SERIES_NAME_TIPO,
	SERIES_SECTION_TIPO,
} from '../../tools/tool_bibliography_acquisition/server/lib/domain/publication_claim.ts';

const ROOT = resolve(import.meta.dir, '../..');
const RUN = `rcd22bib${Date.now().toString(36)}`;
const id = (name: string) => `revistas.example.test/${RUN}-${name}`;

const read = (path: string) => readFileSync(resolve(ROOT, path), 'utf8');

/** The shipped Zotero config, as the importer's server reads it (`getToolConfig`, flat). */
const ZOTERO = readZoteroConfig(
	(
		JSON.parse(read('tools/tool_import_zotero/sample_config.json')) as Record<string, unknown>[]
	)[0] ?? {},
);
const ZOTERO_ID = ZOTERO.idTarget;

/** The importers' claim of one code: their spelling (`claimSpellings`), their lock (`lockCodeClaim`). */
const importClaim = (code: string) =>
	lockCodeClaim({
		sectionTipo: ZOTERO.mainSectionTipo ?? '',
		componentTipo: ZOTERO_ID?.componentTipo ?? '',
		codes: claimSpellings(code),
	});

/** The Zotero import's link lock for an item whose `container-title` names `series`. */
function importSeries(series: string) {
	const mapped = mapCslItem({ id: id('zotero-item'), 'container-title': series } as never, ZOTERO, {
		kindOf: new Map(),
	});
	expect(mapped.links.length).toBe(1);
	return () => lockLinkNames(mapped.links);
}

/** A transaction that holds `claim` until `release()`; `ready` resolves with its pid. */
function holding(claim: () => Promise<void>) {
	let release: () => void = () => {};
	const hold = new Promise<void>((r) => {
		release = r;
	});
	let signal: (pid: number) => void = () => {};
	const ready = new Promise<number>((r) => {
		signal = r;
	});
	const done = withTransaction(async () => {
		const rows = (await sql.unsafe('SELECT pg_backend_pid() AS pid')) as { pid: number }[];
		await claim();
		signal(Number(rows[0]?.pid ?? 0));
		await hold;
	});
	return { ready, release: () => release(), done };
}

/** A transaction that takes `claim`; `acquired` flips once it holds it. */
function contending(claim: () => Promise<void>) {
	const state = { acquired: false };
	const done = withTransaction(async () => {
		await claim();
		state.acquired = true;
	});
	return { state, done };
}

/** Does any backend wait on a lock `pid` holds? (identity, not a sleep) */
async function blockedBy(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const rows = (await sql.unsafe(
			`SELECT count(*)::int AS n FROM pg_stat_activity
			  WHERE wait_event_type = 'Lock' AND $1::int = ANY(pg_blocking_pids(pid))`,
			[String(pid)],
		)) as { n: number }[];
		if ((rows[0]?.n ?? 0) > 0) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return false;
}

/** `second` must queue behind `first` (same claim), then acquire once `first` commits. */
async function expectQueued(first: () => Promise<void>, second: () => Promise<void>) {
	const holder = holding(first);
	const pid = await holder.ready;
	expect(pid).toBeGreaterThan(0);
	const contender = contending(second);
	try {
		expect(await blockedBy(pid, 5000)).toBe(true);
		expect(contender.state.acquired).toBe(false);
	} finally {
		holder.release();
	}
	await holder.done;
	await contender.done;
	expect(contender.state.acquired).toBe(true);
}

/** Every `ddo_map` entry anywhere in a tool config (its field map). */
function ddoMapEntries(node: unknown): unknown[] {
	if (Array.isArray(node)) return node.flatMap(ddoMapEntries);
	if (node === null || typeof node !== 'object') return [];
	const own = (node as { ddo_map?: unknown }).ddo_map;
	const entries = Array.isArray(own) ? own : [];
	return [...entries, ...Object.values(node).flatMap(ddoMapEntries)];
}

describe('RCD-22 sibling: the acquisition and the importers share one code claim', () => {
	test('an import holding the code claim makes the acquisition wait', async () => {
		const code = id('import-first');
		await expectQueued(
			() => importClaim(code),
			() => claimPublicationCode(code),
		);
	});

	test('an acquisition holding the code claim makes the import wait', async () => {
		const code = id('acq-first');
		await expectQueued(
			() => claimPublicationCode(code),
			() => importClaim(code),
		);
	});

	test('the spelling is the importers: a padded identifier claims its trimmed code', async () => {
		const code = id('padded');
		await expectQueued(
			() => importClaim(code),
			() => claimPublicationCode(`  ${code}\t`),
		);
	});

	test('the spelling is the importers: an importer padding its code claims it trimmed', async () => {
		const code = id('import-padded');
		await expectQueued(
			() => claimPublicationCode(code),
			() => importClaim(` ${code}  `),
		);
	});

	test('contrast: another identifier does not wait', async () => {
		const holder = holding(() => importClaim(id('held')));
		await holder.ready;
		try {
			const contender = contending(() => claimPublicationCode(id('other')));
			await contender.done;
			expect(contender.state.acquired).toBe(true);
		} finally {
			holder.release();
		}
		await holder.done;
	});

	test('the claim is the importers identity: their shipped configs map the code on this section', () => {
		expect(ZOTERO.mainSectionTipo).toBe(PUBLICATION_TIPO);
		expect(ZOTERO_ID?.componentTipo).toBe(CODE_TIPO);
		const marc21 = JSON.parse(read('tools/tool_import_marc21/sample_config.json')) as unknown;
		expect(ddoMapEntries(marc21)).toContainEqual({
			tipo: CODE_TIPO,
			section_tipo: PUBLICATION_TIPO,
		});
	});

	test('wiring: the importers take their claim through the shared spelling + lock', () => {
		const execute = read('src/core/tools/import_execute.ts');
		const claimed = execute.slice(execute.indexOf('async function claimedRecord('));
		expect(claimed.slice(0, claimed.indexOf('\n}\n'))).toContain('await lockCodeClaim(claim);');
		// The executor's one value-claim door: no second spelling of the lock beside it.
		expect(execute.split('acquireValueClaimLock(').length - 1).toBe(1);
		const lookup = read('src/core/tools/import_code_lookup.ts');
		const claimOf = lookup.slice(lookup.indexOf('function claimOf('));
		expect(claimOf.slice(0, claimOf.indexOf('\n}\n'))).toContain(
			'codes: claimSpellings(record.code, record.altCodes),',
		);
	});

	test('wiring: the create path claims the code, under the lock, before its re-check', () => {
		const source = read('tools/tool_bibliography_acquisition/server/index.ts');
		expect(source).not.toContain(`${PUBLICATION_TIPO}:code:`);
		const body = source.slice(source.indexOf('async function commitOnePublication('));
		const tx = body.indexOf('const coreResult = await withTransaction(async () => {');
		expect(tx).toBeGreaterThan(0);
		const claim = body.indexOf('await claimPublicationCode(identifier);', tx);
		const recheck = body.indexOf('await findExistingPublication(identifier, context);', tx);
		const create = body.indexOf('await createSectionRecord(PUBLICATION_TIPO', tx);
		expect(claim).toBeGreaterThan(tx);
		expect(recheck).toBeGreaterThan(claim);
		expect(create).toBeGreaterThan(recheck);
	});
});

describe('Series twin: the acquisition and the Zotero container-title link share one name lock', () => {
	test('the link target is this Series name: the shipped Zotero config links container-title there', () => {
		const link = ZOTERO.entries.find((entry) => entry.name === 'container-title')?.link;
		expect(link).toEqual({ sectionTipo: SERIES_SECTION_TIPO, componentTipo: SERIES_NAME_TIPO });
	});

	test('an import holding the series link lock makes the acquisition wait', async () => {
		const name = `Series ${RUN} import-first`;
		await expectQueued(importSeries(name), () => claimSeriesName(name));
	});

	test('an acquisition holding the series name makes the import wait', async () => {
		const name = `Series ${RUN} acq-first`;
		await expectQueued(() => claimSeriesName(name), importSeries(name));
	});

	test('the spelling is the importers: padded names on either side lock trimmed', async () => {
		const name = `Series ${RUN} padded`;
		await expectQueued(importSeries(`  ${name} `), () => claimSeriesName(`\t${name}  `));
	});

	test('contrast: another series name does not wait', async () => {
		const holder = holding(importSeries(`Series ${RUN} held`));
		await holder.ready;
		try {
			const contender = contending(() => claimSeriesName(`Series ${RUN} other`));
			await contender.done;
			expect(contender.state.acquired).toBe(true);
		} finally {
			holder.release();
		}
		await holder.done;
	});

	test('wiring: the Series create claims the name, under the lock, before its re-check', () => {
		const source = read('tools/tool_bibliography_acquisition/server/index.ts');
		expect(source).not.toContain(`${SERIES_SECTION_TIPO}:name:`);
		const body = source.slice(source.indexOf('async function findOrCreateSeries('));
		const tx = body.indexOf('return withTransaction(async () => {');
		expect(tx).toBeGreaterThan(0);
		const claim = body.indexOf('await claimSeriesName(name);', tx);
		const recheck = body.indexOf('await findExistingSeries(name, context);', tx);
		const create = body.indexOf('await createSectionRecord(SERIES_SECTION_TIPO', tx);
		expect(claim).toBeGreaterThan(tx);
		expect(recheck).toBeGreaterThan(claim);
		expect(create).toBeGreaterThan(recheck);
	});
});
