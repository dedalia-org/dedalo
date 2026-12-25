/**
 * TS-native gate for the UPDATE_PROCESS Phase 2 ORCHESTRATOR SHELL —
 * `updateOntology` (src/core/ontology/ontology_update.ts).
 *
 * The two pure-ish halves (resolveUpdateTarget / stageOntologyFiles) are gated
 * in `ontology_update_target_native.test.ts`; the D7 message and the D8 capture
 * ORDER are gated as pure/source assertions in
 * `ontology_update_restore_message_native.test.ts` and
 * `ontology_update_schema_capture_native.test.ts`. What stayed dark is the
 * SHELL's own decisions — which is where the blast radius lives, because this
 * function REPLACES ONTOLOGY.
 *
 * ── how this is made safe ──────────────────────────────────────────────────
 * Every case drives the REAL pipeline through the `deps` seam
 * (`{conn, catalog, ioBaseDir, changesDir}`), all four of which default to
 * exactly the production values — no test-only flag changes what an operator
 * runs (that is why `deps.optimize` was deliberately NOT added: a gate that
 * skipped `optimizeTables` would prove a configuration nobody ships).
 *
 *   - `catalog` is load-bearing, not convenience: the target catalog comes from
 *     `config.ontologyIo` (env `ONTOLOGY_SERVERS` / `IS_AN_ONTOLOGY_SERVER`),
 *     so WITHOUT injection this gate takes a different branch on a developer
 *     box than on a CI clone and is trivially green on the clone.
 *   - The destructive pipeline is confined to the scratch TLD `zzd` (and
 *     `zzdb`, deliberately under the same `zzd%` sweep prefix): both
 *     `importFromCopyFile` and `snapshotTableRows` are `section_tipo`-scoped and
 *     `stageOntologyFiles` RECOMPUTES `section_tipo` as `<tld>0`, so a `zzd`
 *     package can only ever aim at `zzd0` / `zzdb0`. Scratch section_ids stay in
 *     the 942000-942999 band. `assertScratchOnly` re-measures the non-scratch
 *     ontology-table counts around every destructive case and fails LOUDLY if
 *     one moves — a tld slip here would run a destructive per-TLD DELETE/COPY
 *     against real ontology data.
 *   - `ioBaseDir` / `changesDir` are per-test temp dirs, so nothing writes to
 *     the real ontology IO dir or the real recovery/changes slots.
 *   - The remote arm is driven against a local `Bun.serve` fixture (the
 *     configured origin IS that server), never the network.
 *
 * SURF-1 (identifier grammar): the success tail VALIDATEs the dd_ontology
 * grammar CHECKs a legacy install carries NOT VALID, and a row still breaking
 * a rule is REPORTED as one `response.errors` line, never a failed update.
 * Cases 5 and 6 reset the CHECKs to NOT VALID first (committed DDL in ONE
 * transaction on the suite database — the table is never without them).
 * Mutations: delete the tail step → case 5 (states stay not_valid) and case 6
 * (no line) red; VALIDATE without reporting, or report a raw value → case 6 red.
 *
 * COVERAGE-EXEMPT, by construction and stated here rather than left implied:
 * the real remote-download arm (no network fetch in a test, ever — the fixture
 * server stands in for it) and the `engineOwnsInstall()` refusal (collapsed to
 * `true` at the 2026-07-11 cutover).
 *
 * Cost this gate deliberately pays (ledgered, not hidden): the success case
 * runs the real `optimizeTables` — REINDEX CONCURRENTLY + VACUUM ANALYZE over
 * the four shared ontology tables of the SUITE database. It cannot be
 * tipo-confined, and skipping it would mean gating a path production never
 * takes.
 *
 * D9 (restore-of-an-empty-snapshot was a NO-OP) is FIXED (U-17, 2026-10-30):
 * `importFromCopyFile` short-circuited a zero-byte file WITHOUT its scoped
 * DELETE, so a TLD that was EMPTY before the import kept the imported rows after
 * an auto-restore while the response claimed "matrix rows restored". The restore
 * now replays a snapshot with `emptyFile: 'empty_slice'`; case 4b is the
 * red-then-green proof (an empty-before TLD is empty again after the restore).
 *
 * One defect stays PINNED here, not fixed:
 *   - The `matrix_ontology_main` counter (`ontology35`) consumed by
 *     `createMainSection` is a shared monotonic sequence; the sweep removes the
 *     minted row but cannot give the id back.
 */

import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { config } from '../../src/config/config.ts';
import * as ddOntology from '../../src/core/db/dd_ontology.ts';
import { validateDdOntologyIdentifierConstraints } from '../../src/core/db/dd_ontology.ts';
import { MATRIX_COPY_COLUMNS } from '../../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../../src/core/db/postgres.ts';
import { type DedaloError, isDedaloError } from '../../src/core/errors/dedalo_error.ts';
import type { DbConnDescriptor } from '../../src/core/install/pg_exec.ts';
import * as pgExec from '../../src/core/install/pg_exec.ts';
import type { OntologyDependency } from '../../src/core/ontology/ontology_dependencies.ts';
import { inspectOntology } from '../../src/core/ontology/ontology_state.ts';
import { updateOntology } from '../../src/core/ontology/ontology_update.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import { DEDALO_DATA_VERSION } from '../../src/core/update/version.ts';
import {
	manifestSourceDeps,
	type PlantedManifestFile,
	plantedManifest,
} from '../helpers/ontology_manifest_fixture.ts';

// ---------------------------------------------------------------------------
// scratch surface
// ---------------------------------------------------------------------------

/** Scratch TLDs — BOTH under the one `zzd%` sweep prefix. */
const TLD = 'zzd';
const TLD_B = 'zzdb';
const SCRATCH_LIKE = 'zzd%';
/**
 * The injected active-TLD set (U-52 scope check, `deps.activeTlds`): the
 * scratch TLDs are never configured, so without it every case is refused.
 */
const SCRATCH_ACTIVE_TLDS = [TLD, TLD_B];
/** Scratch section_id band (942000-942999). */
const SEEDED_ID = 942900;
const IMPORT_IDS = [942500, 942501];

const tempRoots: string[] = [];

function makeDirs(ioName = 'io'): { ioBaseDir: string; changesDir: string } {
	const root = mkdtempSync(join(tmpdir(), 'zzd_upd_shell_'));
	tempRoots.push(root);
	// a temp root holding a byte psql's \copy path rule refuses would make every
	// case read as an IO-directory refusal (copy_program.ts)
	expect(/[\s'"\\]/.test(root)).toBe(false);
	const ioBaseDir = join(root, ioName);
	mkdirSync(ioBaseDir, { recursive: true });
	return { ioBaseDir, changesDir: join(root, 'changes') };
}

/** The single versioned IO dir `setOntologyIoPath` creates under the base. */
function versionedIoDir(ioBaseDir: string): string | null {
	const entries = readdirSync(ioBaseDir);
	return entries.length === 1 ? join(ioBaseDir, entries[0] as string) : null;
}

// ---------------------------------------------------------------------------
// COPY payload fabrication — a `<tld>.copy.gz` that survives gunzipWithCaps
// and copySanityCheck(MATRIX_COPY_COLUMNS.length), and that parses into real
// dd_ontology child nodes of `<tld>0`.
// ---------------------------------------------------------------------------

function ontologyRow(
	sectionId: number,
	sectionTipo: string,
	term: string,
	extra: { relation?: Record<string, unknown>; string?: Record<string, unknown> } = {},
): string {
	const tld = sectionTipo.slice(0, -1);
	const cols = [
		String(sectionId),
		sectionTipo,
		JSON.stringify({ section_id: sectionId, section_tipo: sectionTipo }),
		// ontology15 = parent locator → `<tld>0`, so the imported record derives
		// a dd_ontology node whose parent is the TLD root.
		JSON.stringify({
			ontology15: [
				{
					id: 1,
					type: 'dd151',
					section_id: '0',
					section_tipo: sectionTipo,
					from_component_tipo: 'ontology15',
				},
			],
			...extra.relation,
		}),
		JSON.stringify({
			ontology5: [{ id: 1, lang: 'lg-spa', value: term }],
			ontology7: [{ id: 1, lang: 'lg-nolan', value: tld }],
			...extra.string,
		}),
		...Array.from({ length: MATRIX_COPY_COLUMNS.length - 5 }, () => '\\N'),
	];
	expect(cols.length).toBe(MATRIX_COPY_COLUMNS.length);
	return cols.join('\t');
}

function validPayload(sectionTipo: string, ids: readonly number[] = IMPORT_IDS): Buffer {
	return Buffer.from(
		`${ids.map((id) => ontologyRow(id, sectionTipo, `zzd scratch ${id}`)).join('\n')}\n`,
		'utf8',
	);
}

/** Right arity (survives copySanityCheck) but `data` is not jsonb → COPY fails. */
function copyBreakingPayload(sectionTipo: string): Buffer {
	const cols = [
		'942700',
		sectionTipo,
		'not-json',
		...Array.from({ length: MATRIX_COPY_COLUMNS.length - 3 }, () => '\\N'),
	];
	return Buffer.from(`${cols.join('\t')}\n`, 'utf8');
}

/**
 * Wrong arity → copySanityCheck refuses in Phase A, before any DB statement.
 *
 * TWO DIFFERENT lines, deliberately — defect D10, pinned not fixed:
 * `copySanityCheck` exempts the final sampled line (it may be truncated
 * mid-row) but identifies it BY VALUE (`line !== lines[lines.length - 1]`), so
 * a one-line file — or any file whose bad lines are all byte-identical —
 * passes the check and reaches the destructive import.
 */
function unstageablePayload(): Buffer {
	return Buffer.from('a\tb\tc\nd\te\tf\n', 'utf8');
}

// ---------------------------------------------------------------------------
// the fixture "ontology master": a local server that IS the configured origin
// ---------------------------------------------------------------------------

interface Fixture {
	origin: string;
	stop: () => void;
}

function serveFiles(files: Record<string, Buffer>, onServe?: (name: string) => void): Fixture {
	const server = Bun.serve({
		port: 0,
		fetch(request) {
			const name = new URL(request.url).pathname.split('/').pop() as string;
			const body = files[name];
			if (body === undefined) return new Response('nope', { status: 404 });
			onServe?.(name);
			return new Response(gzipSync(body));
		},
	});
	return { origin: `http://localhost:${server.port}`, stop: () => server.stop(true) };
}

function remoteCatalog(origin: string): {
	servers: { code: string; url: string }[];
	isOntologyServer: boolean;
} {
	return { servers: [{ code: 'zzdmaster', url: `${origin}/api/` }], isOntologyServer: false };
}

function optionsFor(origin: string, tlds: readonly string[]): unknown {
	return {
		// The client url only SELECTS a configured server by origin (WC-023 D5);
		// the files are still origin-pinned to the catalog entry it selects.
		server: { name: 'zzd master', url: `${origin}/api/`, code: 'zzdmaster' },
		files: tlds.map((tld) => ({ tld, url: `${origin}/${tld}.copy.gz` })),
	};
}

/**
 * The master's manifest the engine reads ITSELF (U-08 / U-41): it lists exactly
 * the files `optionsFor` requests, at the same URLs, on this code's data model.
 * `extra` adds manifest-only fields (e.g. declared dependencies) per TLD.
 */
function sourceFor(
	origin: string,
	tlds: readonly string[],
	extra: Record<string, Partial<PlantedManifestFile>> = {},
) {
	return manifestSourceDeps(
		tlds.map((tld) => ({ tld, url: `${origin}/${tld}.copy.gz`, ...extra[tld] })),
	);
}

// ---------------------------------------------------------------------------
// scratch-confinement measurement + sweep
// ---------------------------------------------------------------------------

interface OntologyCensus {
	ddOntology: number;
	matrixOntology: number;
	matrixOntologyMain: number;
	matrixDd: number;
}

/** Rows OUTSIDE the scratch surface — these must never move. */
async function nonScratchCensus(): Promise<OntologyCensus> {
	const one = async (query: Promise<unknown>): Promise<number> =>
		Number((((await query) as { c: number }[])[0] as { c: number }).c);
	return {
		ddOntology: await one(
			sql`SELECT count(*)::int AS c FROM dd_ontology WHERE tipo NOT LIKE ${SCRATCH_LIKE}`,
		),
		matrixOntology: await one(
			sql`SELECT count(*)::int AS c FROM matrix_ontology WHERE section_tipo NOT LIKE ${SCRATCH_LIKE}`,
		),
		matrixOntologyMain: await one(
			sql`SELECT count(*)::int AS c FROM matrix_ontology_main
			    WHERE NOT (string->'hierarchy6' @> '[{"value":"zzd"}]'::jsonb)
			      AND NOT (string->'hierarchy6' @> '[{"value":"zzdb"}]'::jsonb)`,
		),
		matrixDd: await one(sql`SELECT count(*)::int AS c FROM matrix_dd`),
	};
}

/**
 * The stop-the-world guard: run `work`, and if a NON-scratch ontology count
 * moved, fail loudly. This is the failure mode that would destroy the suite DB.
 */
async function assertScratchOnly(work: () => Promise<void>): Promise<void> {
	const before = await nonScratchCensus();
	try {
		await work();
	} finally {
		const after = await nonScratchCensus();
		expect({ where: 'non-scratch ontology rows', ...after }).toEqual({
			where: 'non-scratch ontology rows',
			...before,
		});
	}
}

async function scratchRows(): Promise<{ section_id: number; d: unknown; r: unknown }[]> {
	return (await sql`SELECT section_id, data AS d, relation AS r FROM matrix_ontology
	                  WHERE section_tipo LIKE ${SCRATCH_LIKE} ORDER BY section_id`) as unknown as {
		section_id: number;
		d: unknown;
		r: unknown;
	}[];
}

async function scratchOntologyTipos(): Promise<string[]> {
	const rows = (await sql`SELECT tipo FROM dd_ontology WHERE tipo LIKE ${SCRATCH_LIKE}
	                        ORDER BY tipo`) as unknown as { tipo: string }[];
	return rows.map((row) => row.tipo);
}

/**
 * Remove every scratch row this file can mint. `expectRows` asserts the sweep
 * actually deleted something — a silent 0-row delete would mean the case never
 * wrote where it claimed to, and the assertions above it were measuring air.
 */
async function sweepScratch(expectRows: boolean): Promise<void> {
	const counts: number[] = [];
	const del = async (query: Promise<unknown>): Promise<void> => {
		const result = (await query) as unknown as { count?: number };
		counts.push(Number(result.count ?? 0));
	};
	await del(sql`DELETE FROM matrix_ontology WHERE section_tipo LIKE ${SCRATCH_LIKE}`);
	await del(sql`DELETE FROM dd_ontology WHERE tipo LIKE ${SCRATCH_LIKE}`);
	await del(sql`DELETE FROM matrix_counter WHERE tipo LIKE ${SCRATCH_LIKE}`);
	await del(sql`DELETE FROM matrix_ontology_main
	              WHERE string->'hierarchy6' @> '[{"value":"zzd"}]'::jsonb
	                 OR string->'hierarchy6' @> '[{"value":"zzdb"}]'::jsonb`);
	await del(sql`DELETE FROM matrix_time_machine WHERE section_tipo LIKE ${SCRATCH_LIKE}`);
	if (expectRows && counts.reduce((sum, n) => sum + n, 0) === 0) {
		throw new Error('scratch sweep deleted 0 rows — the case wrote nothing it claimed to write');
	}
}

/** One pre-existing `zzd0` record, so a restore has something real to restore. */
async function seedScratchRow(): Promise<void> {
	await sql`INSERT INTO matrix_ontology (section_id, section_tipo, data, relation, string)
	          VALUES (${SEEDED_ID}, 'zzd0',
	                  ${JSON.stringify({ section_id: SEEDED_ID, section_tipo: 'zzd0', marker: 'seeded-before-import' })}::text::jsonb,
	                  ${JSON.stringify({})}::text::jsonb,
	                  ${JSON.stringify({ ontology5: [{ id: 1, lang: 'lg-spa', value: 'zzd seeded' }] })}::text::jsonb)`;
}

// ---------------------------------------------------------------------------
// SURF-1 — the identifier-grammar CHECKs as a legacy install carries them
// ---------------------------------------------------------------------------

/** The six grammar CHECKs of migration `*_dd_ontology_identifier_grammar.sql` (hand-written). */
const GRAMMAR_CONSTRAINTS = [
	'dd_ontology_alias_of_grammar',
	'dd_ontology_model_tipo_grammar',
	'dd_ontology_parent_grammar',
	'dd_ontology_tipo_grammar',
	'dd_ontology_tipo_in_tld',
	'dd_ontology_tld_grammar',
];

/**
 * A legacy-install violator: a valid tipo whose PARENT is not a tipo. Filed
 * under its own scratch tld `zzdv` (inside the `zzd%` sweep, OUTSIDE the `zzd`
 * tld the update re-derives — a `zzd` row would be wiped by that re-derive and
 * the case would measure nothing).
 */
const VIOLATOR = { tipo: 'zzdv1', tld: 'zzdv', parent: "zzdv0'" };

async function grammarStates(): Promise<Record<string, string>> {
	const rows = (await sql.unsafe(
		`SELECT conname, convalidated FROM pg_constraint
		  WHERE conrelid = 'dd_ontology'::regclass AND contype = 'c'`,
	)) as { conname: string; convalidated: boolean }[];
	const live = new Map(rows.map((row) => [row.conname, row.convalidated]));
	return Object.fromEntries(
		GRAMMAR_CONSTRAINTS.map((name) => {
			const validated = live.get(name);
			return [name, validated === undefined ? 'absent' : validated ? 'valid' : 'not_valid'];
		}),
	);
}

/**
 * Put the suite database in the state a LEGACY install is in right after the
 * boot migration: the six CHECKs present and NOT VALID — optionally over a
 * planted violator. ONE transaction (drop → plant → re-run the idempotent
 * migration), so the table is never left without its CHECKs. Committed: the
 * update under test runs COPY through psql on its own connections.
 */
async function legacyGrammarState(plantViolator: boolean): Promise<void> {
	await assertTestDatabase('ontology_update_shell_native');
	const migrations = join(import.meta.dir, '../../install/db/migrations');
	const file = readdirSync(migrations).find((name) =>
		name.endsWith('_dd_ontology_identifier_grammar.sql'),
	);
	if (file === undefined) throw new Error('no *_dd_ontology_identifier_grammar.sql migration');
	const migration = readFileSync(join(migrations, file), 'utf8');
	await withTransaction(async () => {
		for (const name of GRAMMAR_CONSTRAINTS) {
			await sql.unsafe(`ALTER TABLE dd_ontology DROP CONSTRAINT IF EXISTS "${name}"`);
		}
		if (plantViolator) {
			await sql.unsafe(
				`INSERT INTO dd_ontology (tipo, parent, term, model, order_number, tld, is_model, is_translatable, is_main)
				 VALUES ($1, $2, $3::text::jsonb, 'component_input_text', 1, $4, false, true, false)`,
				[
					VIOLATOR.tipo,
					VIOLATOR.parent,
					JSON.stringify({ 'lg-eng': 'zzd violator' }),
					VIOLATOR.tld,
				],
			);
		}
		await sql.unsafe(migration);
	});
	expect(Object.values(await grammarStates())).toEqual(GRAMMAR_CONSTRAINTS.map(() => 'not_valid'));
}

beforeEach(async () => {
	await sweepScratch(false);
});

afterAll(async () => {
	await sweepScratch(false);
	for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. Target refusal, observed AT THE SHELL
// ---------------------------------------------------------------------------

describe('target refusal short-circuits before any artifact exists', () => {
	test('an unconfigured server is refused with NO io dir, staging dir or recovery dir', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		const out = await updateOntology(optionsFor('http://x.example', [TLD]), -1, {
			catalog: {
				servers: [{ code: 'other', url: 'https://other.example/' }],
				isOntologyServer: false,
			},
			ioBaseDir,
			changesDir,
			activeTlds: SCRATCH_ACTIVE_TLDS,
		});

		expect(out.ok).toBe(false);
		expect(out.errors).toEqual(['unknown ontology server: http://x.example']);
		expect(out.msg).toBe('Error. The selected server is not configured on this instance');
		// The refusal is BEFORE setOntologyIoPath: nothing at all was created.
		// A future edit that trusted the client-supplied `server.url` (WC-023 D5
		// SSRF) would fall through and these artifacts would appear.
		expect(readdirSync(ioBaseDir)).toEqual([]);
		expect(existsSync(changesDir)).toBe(false);
	});

	test('the localhost pseudo-server is refused unless THIS instance is a master', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		const localhostOptions = {
			server: { name: 'local', url: 'http://localhost/', code: 'localhost' },
			files: [{ tld: TLD, url: 'http://localhost/zzd.copy.gz' }],
		};

		const refused = await updateOntology(localhostOptions, -1, {
			catalog: { servers: [], isOntologyServer: false },
			ioBaseDir,
			changesDir,
			activeTlds: SCRATCH_ACTIVE_TLDS,
		});
		expect(refused.errors).toEqual(['unknown ontology server: http://localhost']);
		expect(readdirSync(ioBaseDir)).toEqual([]);

		// Same call, same client bytes — only the INJECTED catalog differs. This
		// is the machine-shape guard: read from config.ontologyIo instead and the
		// answer depends on this developer's ../private/.env.
		const accepted = await updateOntology(localhostOptions, -1, {
			catalog: { servers: [], isOntologyServer: true },
			...manifestSourceDeps(localhostOptions.files),
			ioBaseDir,
			changesDir,
			activeTlds: SCRATCH_ACTIVE_TLDS,
		});
		expect(accepted.ok).toBe(false);
		expect(accepted.msg).toBe('Error. Local ontology file missing: zzd.copy.gz');
		// It got past the guard into Phase A — the io dir now exists — but no
		// destructive phase ran: no recovery dir, and the staging dir is gone.
		const versioned = versionedIoDir(ioBaseDir);
		expect(versioned).not.toBeNull();
		expect(existsSync(join(versioned as string, 'recovery'))).toBe(false);
		expect(existsSync(join(versioned as string, '.staging'))).toBe(false);
	});
});

describe('an ontology SERVER pulling from a remote provider (promotion, e.g. master7 from beta7)', () => {
	const serverCatalog = (origin: string, tlds?: string[]) => ({
		servers: [{ code: 'zzdbeta', url: `${origin}/api/`, ...(tlds === undefined ? {} : { tlds }) }],
		isOntologyServer: true,
	});

	test('an entry without tlds is CODE-ONLY: not a pull target — refused as unconfigured, nothing created', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		const out = await updateOntology(optionsFor('http://x.example', [TLD]), -1, {
			catalog: serverCatalog('http://x.example'),
			...sourceFor('http://x.example', [TLD]),
			ioBaseDir,
			changesDir,
			activeTlds: SCRATCH_ACTIVE_TLDS,
		});
		expect(out.ok).toBe(false);
		expect(out.errors).toEqual(['unknown ontology server: http://x.example']);
		expect(readdirSync(ioBaseDir)).toEqual([]);
		expect(existsSync(changesDir)).toBe(false);
	});

	test('a mixed list: the code-only entry is not selectable while the provider entry passes the target stage', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		const catalog = {
			servers: [
				{ code: 'zzshellclient', url: 'http://x.example/api/' },
				{ code: 'zzdbeta', url: 'http://y.example/api/', tlds: [TLD] },
			],
			isOntologyServer: true,
		};
		const codeOnly = await updateOntology(optionsFor('http://x.example', [TLD]), -1, {
			catalog,
			...sourceFor('http://x.example', [TLD]),
			ioBaseDir,
			changesDir,
			activeTlds: SCRATCH_ACTIVE_TLDS,
		});
		expect(codeOnly.errors).toEqual(['unknown ontology server: http://x.example']);
		const manifestCalls: string[] = [];
		const providerSource = sourceFor('http://y.example', [TLD]);
		const provider = await updateOntology(optionsFor('http://y.example', [TLD]), -1, {
			catalog,
			...providerSource,
			readManifest: async (...args: Parameters<typeof providerSource.readManifest>) => {
				manifestCalls.push(JSON.stringify(args));
				return providerSource.readManifest(...args);
			},
			ioBaseDir,
			changesDir,
			activeTlds: SCRATCH_ACTIVE_TLDS,
		});
		// POSITIVE: the provider was resolved and the pipeline reached the source
		// manifest stage for ITS url (the code-only entry never got that far).
		expect(manifestCalls.length).toBeGreaterThan(0);
		expect(manifestCalls.join('\n')).toContain('y.example');
		expect(provider.errors.join('\n')).not.toMatch(/unknown ontology server|not configured/);
	});

	test('a newer data model on the provider is refused, nothing is touched', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		const origin = 'http://x.example';
		const files = [{ tld: TLD, url: `${origin}/${TLD}.copy.gz` }];
		let refusal: unknown;
		await assertScratchOnly(async () => {
			try {
				await updateOntology(optionsFor(origin, [TLD]), -1, {
					catalog: serverCatalog(origin, [TLD]),
					readManifest: async () => plantedManifest(files, '99.0.0'),
					installedDataVersion: async () => [...DEDALO_DATA_VERSION],
					ioBaseDir,
					changesDir,
					activeTlds: SCRATCH_ACTIVE_TLDS,
				});
			} catch (error) {
				refusal = error;
			}
		});
		expect(isDedaloError(refusal)).toBe(true);
		expect((refusal as DedaloError).code).toBe('update.refused');
		expect((refusal as DedaloError).coordinates).toMatchObject({ rule: 'ontology_model_unknown' });
		expect(String((refusal as DedaloError).publicMessage)).toMatch(
			/data model.*update the code first/,
		);
		expect(readdirSync(ioBaseDir)).toEqual([]);
		expect(await scratchRows()).toEqual([]);
	});

	test('an entry listing the TLD imports it through the normal door: snapshot taken, census reported', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		const fixture = serveFiles({ 'zzd.copy.gz': validPayload('zzd0') });
		await assertScratchOnly(async () => {
			const out = await updateOntology(optionsFor(fixture.origin, [TLD]), -1, {
				catalog: serverCatalog(fixture.origin, [TLD]),
				...sourceFor(fixture.origin, [TLD]),
				ioBaseDir,
				changesDir,
				activeTlds: SCRATCH_ACTIVE_TLDS,
			});
			fixture.stop();
			expect(out.errors).toEqual([]);
			expect(out.ok).toBe(true);
			expect(Array.isArray(out.census)).toBe(true);
			expect((await scratchRows()).map((row) => row.section_id)).toEqual(IMPORT_IDS);
			// the Phase-B recovery snapshot of the slice was taken on a server too
			const versioned = versionedIoDir(ioBaseDir) as string;
			const recovery = readdirSync(join(versioned, 'recovery'));
			expect(recovery.length).toBe(1);
			expect(readdirSync(join(versioned, 'recovery', recovery[0] as string))).toContain(
				`${TLD}.copy`,
			);
		});
		await sweepScratch(true);
	}, 120_000);
});

// ---------------------------------------------------------------------------
// 2. Single-flight latch — refused WHILE running, and CLEARED afterwards
// ---------------------------------------------------------------------------

describe('single-flight latch', () => {
	test('a concurrent call is refused, and the latch is released for the next one', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		let release: () => void = () => undefined;
		let arrived: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const hasArrived = new Promise<void>((resolve) => {
			arrived = resolve;
		});
		// The first call parks inside Phase A's download, holding the latch: the
		// fixture server signals arrival, then blocks until `release()`.
		const inflightServer = Bun.serve({
			port: 0,
			async fetch() {
				arrived();
				await held;
				return new Response(gzipSync(unstageablePayload()));
			},
		});
		const origin = `http://localhost:${inflightServer.port}`;
		const deps = {
			catalog: remoteCatalog(origin),
			...sourceFor(origin, [TLD]),
			ioBaseDir,
			changesDir,
			activeTlds: SCRATCH_ACTIVE_TLDS,
		};

		const first = updateOntology(optionsFor(origin, [TLD]), -1, deps);
		await hasArrived;

		const concurrent = await updateOntology(optionsFor(origin, [TLD]), -1, deps);
		expect(concurrent.ok).toBe(false);
		expect(concurrent.errors).toEqual(['an ontology update is already running']);
		expect(concurrent.msg).toBe('Error. An ontology update is already running');

		release();
		const firstOut = await first;
		// The first call aborts in Phase A (bad COPY arity) — nothing destructive.
		expect(firstOut.msg).toBe('Error. Staged file failed validation: zzd.copy.gz');

		// …and the latch is CLEARED: the next call is NOT refused. Without this
		// half the case passes on a latch that never clears — an instance that
		// refuses every subsequent ontology update until restart.
		const afterwards = await updateOntology(optionsFor(origin, [TLD]), -1, deps);
		inflightServer.stop(true);
		expect(afterwards.errors).not.toContain('an ontology update is already running');
		expect(afterwards.msg).toBe('Error. Staged file failed validation: zzd.copy.gz');

		expect(await scratchRows()).toEqual([]);
	}, 30_000);
});

// ---------------------------------------------------------------------------
// 3. Phase B — a failed recovery snapshot leaves the database UNTOUCHED
// ---------------------------------------------------------------------------

describe('Phase B recovery snapshot', () => {
	test('a snapshot failure aborts BEFORE the first destructive statement', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		const fixture = serveFiles({ 'zzd.copy.gz': validPayload('zzd0') });
		// A conn that cannot connect: `snapshotTableRows` returns false. The
		// staged payload is VALID, so only the snapshot decides this outcome.
		const deadConn: DbConnDescriptor = {
			database: 'zzd_no_such_database',
			host: config.db.host,
			port: config.db.port,
			user: config.db.user,
			password: config.db.password,
			socket: config.db.socket,
		};

		await assertScratchOnly(async () => {
			const out = await updateOntology(optionsFor(fixture.origin, [TLD]), -1, {
				conn: deadConn,
				catalog: remoteCatalog(fixture.origin),
				...sourceFor(fixture.origin, [TLD]),
				ioBaseDir,
				changesDir,
				activeTlds: SCRATCH_ACTIVE_TLDS,
			});
			fixture.stop();

			expect(out.ok).toBe(false);
			expect(out.msg).toBe('Error. Recovery snapshot failed — database untouched');
			expect(out.errors).toContain('recovery snapshot failed for zzd');
			// "database untouched" is a CLAIM — measure it. Moving the import
			// before the snapshot (or ignoring the snapshot's verdict) provisions
			// the registry record and the dd_ontology root before this point.
			expect(await scratchRows()).toEqual([]);
			expect(await scratchOntologyTipos()).toEqual([]);
			// no schema-changes artifact is written on an abort
			expect(existsSync(changesDir)).toBe(false);
		});
		await sweepScratch(false);
	}, 30_000);
});

// ---------------------------------------------------------------------------
// 4. Phase C — one file imported, the next fails ⇒ restore + the D7 message
// ---------------------------------------------------------------------------

describe('Phase C auto-restore', () => {
	test('RDA-734: the import takes every directory the export takes; a refused one is named before any write', async () => {
		const run = async (ioName: string) => {
			const { ioBaseDir, changesDir } = makeDirs(ioName);
			const fixture = serveFiles({ 'zzd.copy.gz': validPayload('zzd0') });
			const out = await updateOntology(optionsFor(fixture.origin, [TLD]), -1, {
				catalog: remoteCatalog(fixture.origin),
				...sourceFor(fixture.origin, [TLD]),
				ioBaseDir,
				changesDir,
				activeTlds: SCRATCH_ACTIVE_TLDS,
			});
			fixture.stop();
			return out;
		};
		await assertScratchOnly(async () => {
			const refused = await run('cost$HOME');
			expect(refused.ok).toBe(false);
			expect(JSON.stringify(refused.errors)).toContain('ONTOLOGY_DATA_IO_DIR');
			expect(refused.errors[0]).toContain('"$"');
			expect(await scratchRows()).toEqual([]);
			expect(await scratchOntologyTipos()).toEqual([]);
			const taken = await run('col·lecció @host +1 ~x (y)');
			expect(taken.errors).toEqual([]);
			expect(taken.ok).toBe(true);
			expect((await scratchRows()).length).toBe(IMPORT_IDS.length);
		});
		await sweepScratch(false);
	}, 30_000);

	test('an import failure restores the already-imported TLD and refuses to claim more', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		await seedScratchRow();
		const before = await scratchRows();
		expect(before.length).toBe(1);

		const fixture = serveFiles({
			'zzd.copy.gz': validPayload('zzd0'),
			'zzdb.copy.gz': copyBreakingPayload('zzdb0'),
		});

		await assertScratchOnly(async () => {
			const out = await updateOntology(optionsFor(fixture.origin, [TLD, TLD_B]), -1, {
				catalog: remoteCatalog(fixture.origin),
				...sourceFor(fixture.origin, [TLD, TLD_B]),
				ioBaseDir,
				changesDir,
				activeTlds: SCRATCH_ACTIVE_TLDS,
			});
			fixture.stop();

			expect(out.ok).toBe(false);
			// D7: the message may NOT claim the previous state was restored — the
			// registry record and dd_ontology root node of every provisioned TLD
			// are NOT covered by the Phase-B snapshots.
			expect(out.msg).toBe(
				'Error. Import failed — matrix rows restored; registry and dd_ontology state may be partial',
			);
			expect(out.errors).toContain(
				'registry record (matrix_ontology_main) and dd_ontology root node NOT reverted for: zzd, zzdb — MANUAL REVIEW REQUIRED',
			);
			// TLD 1 is back to its pre-import content, row for row — the imported
			// 942500/942501 are gone and the seeded row is byte-identical.
			expect(await scratchRows()).toEqual(before);
			// and the provisioned roots the message names really are still there.
			expect(await scratchOntologyTipos()).toEqual(
				expect.arrayContaining(['zzd0', 'zzdb0']) as unknown as string[],
			);
		});
		await sweepScratch(true);
	}, 60_000);
});

// ---------------------------------------------------------------------------
// 4b. U-17 — an EMPTY-before TLD is empty again after the restore (D9)
// ---------------------------------------------------------------------------

describe('Phase C auto-restore of an empty-before TLD (U-17)', () => {
	test('the restore of an EMPTY snapshot removes the imported rows — "restored" is true', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		// NO seed: zzd0 holds no row, so its Phase-B snapshot is a zero-byte file.
		expect(await scratchRows()).toEqual([]);

		const fixture = serveFiles({
			'zzd.copy.gz': validPayload('zzd0'),
			'zzdb.copy.gz': copyBreakingPayload('zzdb0'),
		});

		await assertScratchOnly(async () => {
			const out = await updateOntology(optionsFor(fixture.origin, [TLD, TLD_B]), -1, {
				catalog: remoteCatalog(fixture.origin),
				...sourceFor(fixture.origin, [TLD, TLD_B]),
				ioBaseDir,
				changesDir,
				activeTlds: SCRATCH_ACTIVE_TLDS,
			});
			fixture.stop();

			expect(out.ok).toBe(false);
			// the restore trigger: zzdb's COPY failed AFTER zzd's committed (staged
			// order). Red-then-green proof: without U-17 the rows below are
			// [942500, 942501] — this case was run red against the pre-fix restore.
			// the failed COPY is a report ISSUE: its subject names it, its text is in the log
			expect(
				out.errors.some(
					(entry) =>
						typeof entry !== 'string' && entry.subject?.startsWith('psql import failed') === true,
				),
			).toBe(true);
			expect(out.msg).toBe(
				'Error. Import failed — matrix rows restored; registry and dd_ontology state may be partial',
			);
			expect(
				out.errors.some((line) => typeof line === 'string' && line.startsWith('RESTORE FAILED')),
			).toBe(false);
			// D9: before U-17 the zero-byte snapshot short-circuited the restore and
			// 942500/942501 stayed in zzd0 under that very message.
			expect(await scratchRows()).toEqual([]);
			// the provisioned roots are what the message calls partial
			expect(await scratchOntologyTipos()).toEqual(
				expect.arrayContaining(['zzd0', 'zzdb0']) as unknown as string[],
			);
		});
		await sweepScratch(true);
	}, 60_000);
});

// ---------------------------------------------------------------------------
// 5. The success tail — the artifact's CONTENT, and a non-colliding counter
// ---------------------------------------------------------------------------

describe('the tail and the stop of an update', () => {
	const runOf = (origin: string, dirs: ReturnType<typeof makeDirs>, signal?: AbortSignal) =>
		updateOntology(optionsFor(origin, [TLD]), -1, {
			catalog: remoteCatalog(origin),
			...sourceFor(origin, [TLD]),
			...dirs,
			activeTlds: SCRATCH_ACTIVE_TLDS,
			...(signal === undefined ? {} : { signal }),
		});

	test('RDA-398: a job stopped while the packages were staged imports nothing', async () => {
		const dirs = makeDirs();
		// the stop lands while the package is on its way: the door is already past its start
		const job = new AbortController();
		const served: string[] = [];
		const fixture = serveFiles({ 'zzd.copy.gz': validPayload('zzd0') }, (name) => {
			served.push(name);
			job.abort();
		});
		await assertScratchOnly(async () => {
			expect(job.signal.aborted).toBe(false);
			const out = await runOf(fixture.origin, dirs, job.signal);
			fixture.stop();
			expect(served).toEqual(['zzd.copy.gz']);
			expect(out.ok).toBe(false);
			expect(out.msg).toContain('stopped before the import');
			expect(await scratchRows()).toEqual([]);
			// the single-flight latch is free: the same update runs
			const again = serveFiles({ 'zzd.copy.gz': validPayload('zzd0') });
			expect((await runOf(again.origin, dirs)).ok).toBe(true);
			again.stop();
		});
		await sweepScratch(true);
	}, 120_000);

	test('RDA-1547: a final step that throws after the import landed rolls nothing back', async () => {
		// a previous slice, so a rollback would have something to put back
		const first = serveFiles({ 'zzd.copy.gz': validPayload('zzd0', [942510]) });
		const fixture = serveFiles({ 'zzd.copy.gz': validPayload('zzd0') });
		const real = ddOntology.readDdOntologyRow;
		const landedWhenAsked: number[][] = [];
		try {
			await assertScratchOnly(async () => {
				expect((await runOf(first.origin, makeDirs())).ok).toBe(true);
				expect((await scratchRows()).map((row) => row.section_id)).toEqual([942510]);
				// the root_info read-back: the LAST step, after every write of the update
				const spy = spyOn(ddOntology, 'readDdOntologyRow').mockImplementation(async (tipo) => {
					const ids = (await scratchRows()).map((row) => row.section_id);
					if (tipo !== 'dd1' || !ids.includes(IMPORT_IDS[0] as number)) return real(tipo);
					landedWhenAsked.push(ids);
					throw new Error('zz the last read failed');
				});
				const out = await runOf(fixture.origin, makeDirs()).finally(() => spy.mockRestore());
				// FLOOR: the step that threw is the one after the import
				expect(landedWhenAsked).toEqual([IMPORT_IDS]);
				expect(out.ok).toBe(false);
				expect(out.msg).toBe(
					'Error. The ontology update landed, but a final step failed (see the server log)',
				);
				expect(JSON.stringify(out)).not.toContain('zz the last read failed');
				// the rows and the dd_ontology derived from them still agree
				expect((await scratchRows()).map((row) => row.section_id)).toEqual(IMPORT_IDS);
				expect(await scratchOntologyTipos()).toEqual(['zzd0', 'zzd942500', 'zzd942501']);
			});
		} finally {
			first.stop();
			fixture.stop();
			await sweepScratch(true);
		}
	}, 120_000);

	test('RDA-327: a REINDEX that fails reaches the report as a coded issue, psql’s own text only the log', async () => {
		const real = pgExec.runPsqlScript;
		const spy = spyOn(pgExec, 'runPsqlScript').mockImplementation(async (conn, script, ...rest) =>
			script.startsWith('REINDEX')
				? { exitCode: 3, stdout: '', stderr: 'FATAL: zz-host.example role zz_owner' }
				: real(conn, script, ...rest),
		);
		const fixture = serveFiles({ 'zzd.copy.gz': validPayload('zzd0') });
		try {
			await assertScratchOnly(async () => {
				const out = await runOf(fixture.origin, makeDirs());
				expect(out.ok).toBe(true);
				expect(out.errors.length).toBeGreaterThan(0);
				expect(JSON.stringify(out)).not.toContain('zz-host');
				for (const issue of out.errors)
					expect(issue).toMatchObject({ code: 'maintenance.action_failed' });
				expect(JSON.stringify(out.errors[0])).toContain('REINDEX');
			});
		} finally {
			spy.mockRestore();
			fixture.stop();
			await sweepScratch(true);
		}
	}, 120_000);
});

describe('success tail', () => {
	test('the schema-changes artifact carries exactly this import, and the counter is consolidated', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		const fixture = serveFiles({ 'zzd.copy.gz': validPayload('zzd0') });
		// A STALE counter — the real shape of this hazard. Without it the case is
		// VACUOUS: insertMatrixRecordWithCounter seeds a MISSING counter row from
		// MAX(section_id)+1, so a first insert into a counter-less section is
		// safe whether or not consolidation ran. It is a counter row left BEHIND
		// the imported ids that hands out colliding ids (the D1 class).
		await sql`INSERT INTO matrix_counter (tipo, value) VALUES ('zzd0', 5)
		          ON CONFLICT (tipo) DO UPDATE SET value = 5`;
		// SURF-1: the grammar CHECKs as a legacy install carries them — NOT VALID.
		// Without this reset the case is vacuous on a database an earlier run
		// already validated.
		await legacyGrammarState(false);

		await assertScratchOnly(async () => {
			const out = await updateOntology(optionsFor(fixture.origin, [TLD]), -1, {
				catalog: remoteCatalog(fixture.origin),
				...sourceFor(fixture.origin, [TLD]),
				ioBaseDir,
				changesDir,
				activeTlds: SCRATCH_ACTIVE_TLDS,
			});
			fixture.stop();

			expect(out.errors).toEqual([]);
			expect(out.ok).toBe(true);
			expect(out.msg.startsWith('OK. Request done successfully')).toBe(true);

			// -- the imported rows landed, and dd_ontology was re-derived from them
			expect((await scratchRows()).map((row) => row.section_id)).toEqual(IMPORT_IDS);
			expect(await scratchOntologyTipos()).toEqual(['zzd0', 'zzd942500', 'zzd942501']);

			// -- the operator artifact. "it exists / is valid JSON" is vacuous:
			// the D8 re-regression (reading the BEFORE schema after the import)
			// writes a valid, permanently EMPTY artifact. Only content-equality
			// with the additions this import actually made kills it.
			const artifacts = readdirSync(changesDir);
			expect(artifacts.length).toBe(1);
			const changes = JSON.parse(
				readFileSync(join(changesDir, artifacts[0] as string), 'utf8'),
			) as { tipo: string; children_added: string[] }[];
			expect(changes.filter((entry) => entry.tipo.startsWith('zzd'))).toEqual([
				{ tipo: 'zzd0', children_added: ['zzd942500', 'zzd942501'] },
			]);

			// -- root_info read-back
			expect(out.root_info).not.toBeUndefined();

			// -- SURF-1: on clean data the update is where the NOT VALID grammar
			// CHECKs of a legacy install turn VALID (and it reports nothing).
			expect(await grammarStates()).toEqual(
				Object.fromEntries(GRAMMAR_CONSTRAINTS.map((name) => [name, 'valid'])),
			);

			// -- the counter was consolidated to MAX(section_id): the NEXT record
			// created in this section must not collide with an imported id.
			const nextId = await createSectionRecord('zzd0', -1);
			expect(nextId).toBe(Math.max(...IMPORT_IDS) + 1);
		});
		await sweepScratch(true);
	}, 120_000);
});

// ---------------------------------------------------------------------------
// 6. SURF-1 — a legacy violator is REPORTED by the update, never a failure
// ---------------------------------------------------------------------------

describe('SURF-1 identifier-grammar tail step', () => {
	test('a violating row: one operator line naming it + the repair; its CHECK stays NOT VALID, the clean ones turn VALID', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		const fixture = serveFiles({ 'zzd.copy.gz': validPayload('zzd0') });
		await legacyGrammarState(true);

		await assertScratchOnly(async () => {
			const out = await updateOntology(optionsFor(fixture.origin, [TLD]), -1, {
				catalog: remoteCatalog(fixture.origin),
				...sourceFor(fixture.origin, [TLD]),
				ioBaseDir,
				changesDir,
				activeTlds: SCRATCH_ACTIVE_TLDS,
			});
			fixture.stop();

			// Reported, never a failed update (owner decision 2026-09-30).
			expect(out.ok).toBe(true);
			expect(out.msg.startsWith('Warning! Request done with errors')).toBe(true);
			expect(out.errors.length).toBe(1);
			const line = String(out.errors[0]);
			expect(line).toContain(`${JSON.stringify(VIOLATOR.tipo)}:parent`);
			expect(line).toContain('run reconcile ontology_identifiers');
			// The violator's value itself never reaches the operator line raw.
			expect(line).not.toContain(VIOLATOR.parent);

			// The broken rule's CHECK stays NOT VALID; every clean one was VALIDATEd.
			expect(await grammarStates()).toEqual({
				...Object.fromEntries(GRAMMAR_CONSTRAINTS.map((name) => [name, 'valid'])),
				dd_ontology_parent_grammar: 'not_valid',
			});
			// and the violator is left where it stands — repairing is the reconcile's job.
			expect(
				(await sql`SELECT parent FROM dd_ontology WHERE tipo = ${VIOLATOR.tipo}`) as unknown as {
					parent: string;
				}[],
			).toEqual([{ parent: VIOLATOR.parent }]);
		});
		await sweepScratch(true);
		// Leave the suite database as a clean one has it: the violator is gone, so
		// the parent CHECK validates — no later gate inherits a NOT VALID CHECK.
		const outcome = await validateDdOntologyIdentifierConstraints();
		expect(outcome.blocked).toEqual([]);
		expect(await grammarStates()).toEqual(
			Object.fromEntries(GRAMMAR_CONSTRAINTS.map((name) => [name, 'valid'])),
		);
	}, 120_000);
});

// ---------------------------------------------------------------------------
// 7. Declared dependencies — stored on the registry row, missing ones REPORTED
//    (WC-2026-10-10-ontology-dependencies-hierarchy60: report only, never installed)
// ---------------------------------------------------------------------------

describe('declared dependencies of an updated ontology', () => {
	test('stored as hierarchy60 on its registry row; a missing MANDATORY one is a warning line, an optional one a log note, nothing installed', async () => {
		const { ioBaseDir, changesDir } = makeDirs();
		const fixture = serveFiles({ 'zzd.copy.gz': validPayload('zzd0') });
		const declared: OntologyDependency[] = [
			{ tld: 'dd', main: 'ontology35', mandatory: true }, // core: present
			{ tld: 'zzdq', main: 'ontology35', mandatory: true }, // nowhere: missing, mandatory
			{ tld: 'zzdq', main: 'hierarchy1', mandatory: false }, // nowhere: missing, optional
		];
		// The declaration lives IN THE MASTER'S MANIFEST — the engine stages the
		// manifest's entry and ignores whatever dependencies the browser relays
		// (U-41), so the client file here carries none.
		const options = optionsFor(fixture.origin, [TLD]);

		await assertScratchOnly(async () => {
			const out = await updateOntology(options, -1, {
				catalog: remoteCatalog(fixture.origin),
				...sourceFor(fixture.origin, [TLD], { [TLD]: { dependencies: declared } }),
				ioBaseDir,
				changesDir,
				activeTlds: SCRATCH_ACTIVE_TLDS,
			});
			fixture.stop();

			// still a successful update: the report never fails it
			expect(out.ok).toBe(true);
			expect(out.msg.startsWith('Warning! Request done with errors')).toBe(true);
			expect(out.errors).toEqual([
				"'zzd' requires the 'zzdq' ontology, which is not installed on this server — add 'zzdq' to the ontologies to update (ACTIVE_ONTOLOGY_TLDS) and run the update again to install it",
			]);
			expect(out.msg).toContain("'zzd' can use (optional) the 'zzdq' thesaurus");
			expect(out.missing_dependencies).toEqual([
				{
					dependant: 'zzd',
					tld: 'zzdq',
					main: 'ontology35',
					mandatory: true,
					reason: 'not_installed',
				},
				{
					dependant: 'zzd',
					tld: 'zzdq',
					main: 'hierarchy1',
					mandatory: false,
					reason: 'no_active_hierarchy',
				},
			]);

			// the declaration landed on the registry row, in the component_json shape
			const rows = (await sql`SELECT misc FROM matrix_ontology_main
			                         WHERE section_tipo = 'ontology35'
			                           AND string->'hierarchy6' @> ${JSON.stringify([{ value: TLD }])}::text::jsonb`) as unknown as {
				misc: Record<string, unknown> | null;
			}[];
			expect(rows.map((row) => row.misc?.hierarchy60)).toEqual([[{ id: 1, value: declared }]]);
			// and nothing was installed for it
			const installed = (await sql`SELECT count(*)::int AS c FROM matrix_ontology_main
			                              WHERE section_tipo = 'ontology35'
			                                AND string->'hierarchy6' @> ${JSON.stringify([{ value: 'zzdq' }])}::text::jsonb`) as unknown as {
				c: number;
			}[];
			expect(installed[0]?.c).toBe(0);
		});
		await sweepScratch(true);
	}, 120_000);
});

// ---------------------------------------------------------------------------
// 8. ONT-1 — the update re-derives each TLD through the ONE writer
//    (ontology_state.rebuildOntology, id-stable reconcile; WC-2026-10-21-ontology-update-rebuild).
//    G1c (addendum 2026-12-07, staged machine-name config D1): a package record whose
//    machine-name configuration is incomplete is HELD — the update is ok, the node keeps its
//    last good row (never an orphan), the held node is named in the messages, the tld is in
//    sync. Mutation: the orphan exclusion of held rows dropped → G1c red (row gone).
// ---------------------------------------------------------------------------

describe('ONT-1: the re-derive is the one writer’s reconcile', () => {
	/** The dd_ontology row id of a scratch node (null when absent). */
	async function ddId(tipo: string): Promise<number | null> {
		const rows = (await sql`SELECT id FROM dd_ontology WHERE tipo = ${tipo}`) as unknown as {
			id: number;
		}[];
		return rows[0] === undefined ? null : Number(rows[0].id);
	}

	/** One full update of TLD `zzd` serving a package of exactly `ids`. */
	function updateWith(ids: readonly number[]): Promise<Awaited<ReturnType<typeof updateOntology>>> {
		return updateWithPayload(validPayload('zzd0', ids));
	}

	/** One full update of TLD `zzd` serving exactly `payload` as its package. */
	async function updateWithPayload(
		payload: Buffer,
	): Promise<Awaited<ReturnType<typeof updateOntology>>> {
		const { ioBaseDir, changesDir } = makeDirs();
		const fixture = serveFiles({ 'zzd.copy.gz': payload });
		try {
			return await updateOntology(optionsFor(fixture.origin, [TLD]), -1, {
				catalog: remoteCatalog(fixture.origin),
				...sourceFor(fixture.origin, [TLD]),
				ioBaseDir,
				changesDir,
				activeTlds: SCRATCH_ACTIVE_TLDS,
			});
		} finally {
			fixture.stop();
		}
	}

	test('G1a a node the next package no longer carries is GONE (no orphan), and the tld is in sync', async () => {
		await assertScratchOnly(async () => {
			const first = await updateWith(IMPORT_IDS);
			expect(first.ok).toBe(true);
			expect(await scratchOntologyTipos()).toEqual(['zzd0', 'zzd942500', 'zzd942501']);

			const second = await updateWith([942500]);
			expect(second.ok).toBe(true);
			expect(await scratchOntologyTipos()).toEqual(['zzd0', 'zzd942500']);
			const state = await inspectOntology(TLD);
			expect(state.drift.filter((item) => item.kind === 'orphaned')).toEqual([]);
			expect(state.inSync).toBe(true);
		});
		await sweepScratch(true);
	}, 240_000);

	// HELD (staged machine-name config, 2026-12-07, D1): a package record whose machine-name
	// configuration is incomplete (a name on a label-class node whose flag is No) does not
	// fail the update and does not lose its node: the re-derive keeps the last good row (no
	// orphan delete), reports it in the messages, and the tld converges (held is not drift).
	test('G1c a package record whose machine-name configuration is incomplete is HELD: row kept, update ok', async () => {
		await assertScratchOnly(async () => {
			const first = await updateWith(IMPORT_IDS);
			expect(first.ok).toBe(true);
			const rows =
				(await sql`SELECT to_jsonb(d) AS row FROM dd_ontology d WHERE tipo = 'zzd942501'`) as unknown as {
					row: unknown;
				}[];
			const row = rows[0]?.row ?? null;
			expect(row).not.toBeNull();

			const defective = ontologyRow(942501, 'zzd0', 'zzd scratch 942501', {
				string: { ontology43: [{ id: 1, lang: 'lg-nolan', value: 'zzd_staged' }] },
				relation: {
					ontology44: [
						{
							id: 1,
							type: 'dd151',
							section_id: '2',
							section_tipo: 'dd64',
							from_component_tipo: 'ontology44',
						},
					],
				},
			});
			const payload = Buffer.from(
				`${ontologyRow(942500, 'zzd0', 'zzd scratch 942500')}\n${defective}\n`,
				'utf8',
			);
			const second = await updateWithPayload(payload);
			expect(second.ok).toBe(true);
			expect(second.errors).toEqual([]);
			expect(JSON.stringify(second)).toContain('zzd942501 (without_flag)');
			const after =
				(await sql`SELECT to_jsonb(d) AS row FROM dd_ontology d WHERE tipo = 'zzd942501'`) as unknown as {
					row: unknown;
				}[];
			expect(after[0]?.row ?? null).toEqual(row);
			const state = await inspectOntology(TLD);
			expect(state.held.map((item) => [item.tipo, item.hasRow])).toEqual([['zzd942501', true]]);
			expect(state.inSync).toBe(true);
		});
		await sweepScratch(true);
	}, 240_000);

	// Green at the pre-fix sha BY CONSTRUCTION (its re-derive was upsert-only, so ids never
	// moved): this pins the reconcile's id stability against the wipe-and-reinsert shape.
	// Proof is mutation — deleteTldNodesExcept → deleteTldNodes in rebuildOntology → red.
	test('G1b a surviving node keeps its dd_ontology id across updates', async () => {
		await assertScratchOnly(async () => {
			await updateWith(IMPORT_IDS);
			const before = await ddId('zzd942500');
			expect(before).not.toBeNull();

			await updateWith([942500]);
			expect(await ddId('zzd942500')).toBe(before);
		});
		await sweepScratch(true);
	}, 240_000);
});
