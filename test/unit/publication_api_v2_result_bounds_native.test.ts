/**
 * W7 review #5 / #7 (RC deep audit 2026-11-29) — the Publication API v2 bounds a READ before
 * it happens, and matches av-indexation terms IN SQL. The REAL-driver half of the package's
 * DB-less gates (publication/server_api/v2/tests/response-bounds.test.ts: the oversized read
 * is never sent; integration.test.ts: the route wiring).
 *
 * #5 Before: the result budget was charged only after a whole result set was in memory —
 *    `limit=1000` of 500 KB transcriptions read ~500 MB before its 413. Now a row read is
 *    first sent as a result-size PROBE (db/result-probe.ts) and refused before it is sent.
 * #7 Before: the terms lookup read up to 500 coarse LIKE candidates WITH their whole
 *    indexation cells (megabytes for a popular term) and matched app-side; a LIMIT with no
 *    ORDER BY dropped real matches past the 500th candidate without a signal. Now JSON_TABLE
 *    matches ONE locator on every key in MariaDB and only term_id/term come back.
 *
 * Situation: the lane's suite MariaDB (requireSuiteMariadb), the zzd situation's first target
 * database, three scratch tables created here and dropped after (`api_rb_*`); the API's REAL
 * pool runs in a SUBPROCESS from its own tree (an isolated app, never an engine import) with
 * DB_POOL_MAX=1, so one session serves every statement and its Bytes_sent counter MEASURES
 * what the server shipped.
 *
 * Legs (each a measured outcome):
 *   P — the probe measures exactly what the read returns: rows, and for a text projection the
 *       very estimate the post-read charge computes (multibyte text included).
 *   B — inside a request budget of 1 MB, a 40 × 50 000-char page is refused with the 413 and
 *       the server shipped almost nothing (the page was never sent); CONTROL: 10 rows fit and
 *       are read (the server shipped them).
 *   T — the terms of (section_id 1, test36, tag 3): exactly the terms with ONE locator carrying
 *       every key (numbers and strings alike), none of the RCX-264 traps, and the two real
 *       matches survive 600 large coarse candidates ordered before them.
 *   L — RCY-266: a thesaurus published one row per (term, lang). The cap counts TERMS (12 terms
 *       × 3 languages index the locator: 10 distinct term_ids come back, never 4), with `lang`
 *       every label is that language's, a language no term is translated into still lists every
 *       term (labelled from another language), and a table without a `lang` column keeps all
 *       its rows.
 *
 * W7 review 2 #2/#3/#4/#11/#13 — EVERY call shape's probe, through the real service, against
 * the real database: a recording seam forwards each statement to the real pool ({ probes:
 * true }), and every probe is paired with the read it measured. Each pair must agree — the
 * rows, and the size (the probe's own arithmetic mirrored over the rows read).
 *   F — fulltext search on a table that HAS a `relevance` column (was a 500: duplicate column
 *       of the probe's derived table); the score is the answered `relevance`.
 *   A — the AV indexation fragment (media row, the interview holding it, its speakers), the AV
 *       fragment through an interview's tape relation and the text fragment (LIMIT 1 reads,
 *       probed) on the published split shape (TODO-108).
 *   R — resolve_relations (fetchRowsByIds) against a record-keyed table.
 *   S — a column DROPPED and a large one ADDED inside the 30 s column-cache TTL: the read
 *       never fails and never reads a column its probe did not measure.
 *   D — `fields=title,title` is one column, served (was a 500: errno 1060).
 *   W — the words a search excerpt marks are those the FULLTEXT index matched (RDA-843, RDA-857).
 *
 * Owner ruling 2026-12-06 — a `table.column` resolve target over a NON-UNIQUE column is
 * answered, never refused:
 *   N — per id the LAST match wins (the highest section_id, all its language rows, never a
 *       sibling id's row), every ambiguous id raises a `resolve.non_unique_match` notice AND a
 *       logged warning naming table, column, value and match count; an unambiguous id raises
 *       none; the winners' read keeps the RCX-115 row LIMIT and its probe measures it.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readEnv } from '../../src/config/env.ts';
import { getTargetPool } from '../../src/diffusion/targets/mariadb/db.ts';
import { requireSuiteMariadb } from '../helpers/suite_mariadb.ts';
import { zzdTargetDatabases } from '../helpers/zzd_diffusion_fixture.ts';

const TARGET_DATABASE = zzdTargetDatabases()[0] as string;
const API_DIR = join(import.meta.dir, '..', '..', 'publication', 'server_api', 'v2');
const SRC = 'api_rb_src';
const TERMS_A = 'api_rb_terms_a';
const TERMS_B = 'api_rb_terms_b';
const SRC_ROWS = 40;
const TEXT_CHARS = 50_000;
const DECOYS = 600;
const FT = 'api_rb_ft';
const AV = 'api_rb_av';
const AV_MEDIA = 'api_rb_av_media';
const AV_SPEAKER = 'api_rb_av_spk';
const DRIFT = 'api_rb_drift';
const NON_UNIQUE = 'api_rb_nonunique';
const NON_UNIQUE_LANG = 'api_rb_nonunique_lang';
const TERMS_LANG = 'api_rb_terms_l';
const TERM_LANGS = ['lg-cat', 'lg-eng', 'lg-spa'];
const LANG_TERMS = 12;

/** Leg W: what the FULLTEXT index itself matches, beside what the preview marks. */
const WORD_TEXTS: Record<number, string> = {
	91: 'El marido de Marta marchó hacia el mar de Málaga',
	92: 'los guerrilleros',
	93: 'zzdos',
	94: 'en Ma\u0301laga otra vez',
	95: 'यह हिन्दी भाषा',
	96: 'zzsix, zzseven',
};
const WORD_QUERIES = [
	'malaga',
	'mar',
	'guerr*',
	'zzuno,zzdos,zztres',
	'"marta marcho"',
	'"zzsix zzseven"',
	'हिन्दी',
	'हिन्*',
];

/** The transcription of row `i`: TEXT_CHARS characters, multibyte ones included. */
const transcription = (i: number) => `${i}ñ`.padEnd(TEXT_CHARS, 'á·x');

const DRIVER = `
import { dbExecute, closePools } from './src/db/pool';
import { executeQuery } from './src/db/query-builder';
import { resultProbeSql, probedResultOf } from './src/db/result-probe';
import { termsForLocatorSql } from './src/services/av-indexation.service';
import { withRequestBudget, estimateResultBytes } from './src/security/request-budget';
const db = process.env.DB_NAMES;
const leg = process.env.LEG;
const sent = async () => Number((await dbExecute(db, "SHOW SESSION STATUS LIKE 'Bytes_sent'", [], 'bounded'))[0].Value);
async function attempt(fn) {
  try { return { value: await fn() }; }
  catch (error) { return { name: error?.name, status: error?.status }; }
}
let out;
if (leg === 'P') {
  const page = 'SELECT lang, transcription FROM \`${SRC}\` WHERE section_id <= ? ORDER BY section_id LIMIT ? OFFSET ?';
  const params = [30, 25, 3];
  const probed = probedResultOf(await dbExecute(db, resultProbeSql(page, ['lang', 'transcription']), params, 'bounded'));
  const rows = await dbExecute(db, page, params, 'bounded');
  out = { probed, rows: rows.length, bytes: estimateResultBytes(rows) };
}
if (leg === 'E') {
  const read = [];
  const samples = ['plain', 'a "quoted" \\\\ word / path', 'line\\nbreak\\ttab\\r', '\\u0001', 'ñ Ω 漢 😀', '["1","2"]', '{"a":"b"}', '[sic] he said "no"', '', '["x"', null, 12];
  for (const value of samples) {
    const rows = await dbExecute(db, 'SELECT ? AS v', [value], 'bounded');
    const probed = probedResultOf(await dbExecute(db, resultProbeSql('SELECT ? AS v', ['v']), [value], 'bounded'));
    read.push({ value, probed: probed.bytes, charged: estimateResultBytes(rows) });
  }
  out = { read };
}
if (leg === 'B') {
  const columns = ['section_id', 'lang', 'transcription'];
  const limits = { rows: 20000, bytes: 1_000_000 };
  const before = await sent();
  const refused = await attempt(() => withRequestBudget(() => executeQuery({ db, table: '${SRC}', tableColumns: columns, limit: ${SRC_ROWS} }), 500, limits));
  const refusedSent = (await sent()) - before;
  const start = await sent();
  const served = await attempt(() => withRequestBudget(() => executeQuery({ db, table: '${SRC}', tableColumns: columns, limit: 10 }), 500, limits));
  const servedSent = (await sent()) - start;
  out = { refused, refusedSent, served: served.value?.rows.length ?? served, servedSent };
}
if (leg === 'W') {
  const { fulltextSearch } = await import('./src/services/search.service');
  out = { found: [] };
  for (const q of ${JSON.stringify(WORD_QUERIES)}) {
    const { rows } = await fulltextSearch(db, '${FT}', { q, column: 'transcription', limit: 10, offset: 0 });
    const marks = row => row.fragments.flatMap(f => [...f.text.matchAll(/<mark>(.*?)<\\/mark>/g)].map(m => m[1]));
    out.found.push([q, rows.map(row => [row.section_id, marks(row)]).sort((a, b) => a[0] - b[0])]);
  }
}
if (['F', 'A', 'R', 'S', 'D', 'N'].includes(leg)) {
  const { __setTestDbExecute, getPool } = await import('./src/db/pool');
  const { PROBE_ALIAS } = await import('./src/db/result-probe');
  const { fulltextSearch, avFragments, textFragments } = await import('./src/services/search.service');
  const { getAvIndexationFragment } = await import('./src/services/av-indexation.service');
  const { listRecords } = await import('./src/services/records.service');
  const { resolveRelations } = await import('./src/services/resolve.service');
  const log = [];
  __setTestDbExecute(async (name, sql, params) => {
    const rows = await getPool(name).unsafe(sql, params);
    log.push({ sql, rows });
    return rows;
  }, { probes: true });
  // A probe is SELECT … FROM (<the read>) AS <alias>: its first 'FROM (' opens the read.
  const innerOf = sql => sql.endsWith(') AS ' + PROBE_ALIAS) ? sql.slice(sql.indexOf('FROM (') + 6, -(') AS ' + PROBE_ALIAS).length) : undefined;
  // THE charge (request-budget.ts), not a copy of the probe's arithmetic: they are one unit (RDA-460).
  const mirror = estimateResultBytes;
  const pairs = () => {
    const found = [];
    log.forEach((entry, index) => {
      const inner = innerOf(entry.sql);
      if (inner === undefined) return;
      const read = log.slice(index + 1).find(next => next.sql === inner);
      found.push({
        probed: { rows: Number(entry.rows[0].probe_rows), bytes: Number(entry.rows[0].probe_chars) },
        read: read === undefined ? null : { rows: read.rows.length, bytes: mirror(read.rows) },
      });
    });
    log.length = 0;
    return found;
  };
  const served = fn => withRequestBudget(fn, 500, { rows: 20000, bytes: 32_000_000 });
  if (leg === 'F') {
    const result = await served(() => fulltextSearch(db, '${FT}', { q: 'alpha', column: 'transcription', limit: 3, offset: 0 }));
    out = { rows: result.rows.length, relevance: result.rows.map(row => typeof row.relevance), pairs: pairs() };
  }
  if (leg === 'A') {
    const indexation = await served(() => getAvIndexationFragment(db, { section_id: 5, section_tipo: 'test3', component_tipo: 'test36', tag_id: 3, tc_in: 0, tc_out: 10 }));
    const indexationPairs = pairs();
    const fragments = await served(() => avFragments(db, '${AV}', 1, { terms: 'alpha', max_characters: 200, max_occurrences: 2 }));
    const fragmentPairs = pairs();
    const text = await served(() => textFragments(db, '${AV_MEDIA}', 5, { terms: 'alpha', max_characters: 200, max_occurrences: 2 }));
    out = {
      text: { count: text.length, pairs: pairs() },
      indexation: { video: indexation.media.video_url !== '', speakers: indexation.speakers.length, pairs: indexationPairs },
      fragments: { count: fragments.length, video: fragments[0]?.media.video_url !== '', image: fragments[0]?.media.image_url !== '', pairs: fragmentPairs },
    };
  }
  if (leg === 'R') {
    const rows = await served(() => resolveRelations(db, [{ section_id: 1, rel: [1, 2, 3] }], JSON.stringify({ rel: '${SRC}' })));
    out = { resolved: Array.isArray(rows[0].rel) ? rows[0].rel.length : -1, pairs: pairs() };
  }
  if (leg === 'S') {
    const keys = async () => Object.keys((await served(() => listRecords(db, '${DRIFT}', { limit: 5 }))).rows[0]).sort();
    const pool = getPool(db);
    const before = await keys();
    await pool.unsafe('ALTER TABLE \`${DRIFT}\` DROP COLUMN extra', []);
    const dropped = await keys();
    await pool.unsafe('ALTER TABLE \`${DRIFT}\` ADD COLUMN big MEDIUMTEXT', []);
    await pool.unsafe("UPDATE \`${DRIFT}\` SET big = REPEAT('b', 200000)", []);
    log.length = 0;
    const added = await keys();
    out = { before, dropped, added, pairs: pairs() };
  }
  if (leg === 'D') {
    const result = await served(() => listRecords(db, '${DRIFT}', { fields: ['title', 'title'], limit: 5 }));
    out = { keys: Object.keys(result.rows[0]), rows: result.rows.length, pairs: pairs() };
  }
  if (leg === 'N') {
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    const notices = [];
    const rows = await served(() => resolveRelations(db, [{ section_id: 1, rel: ['dup', 'solo', 'a', 'b', 'abc'] }], JSON.stringify({ rel: '${NON_UNIQUE}.term' }), notices));
    const reads = log.filter(entry => !entry.sql.includes(PROBE_ALIAS) && entry.sql.includes(' t JOIN (SELECT'));
    const limits = reads.map(entry => / LIMIT (\\d+)$/.exec(entry.sql)?.[1] ?? null);
    const firstPairs = pairs();
    // A UNIQUE (term, lang) index: each language row may carry the term for ANOTHER record.
    const compositeNotices = [];
    const composite = await served(() => resolveRelations(db, [{ section_id: 1, rel: ['x', 'y'] }], JSON.stringify({ rel: '${NON_UNIQUE_LANG}.term' }), compositeNotices));
    // One collation group met by TWO statements (two cells), spelled differently: ONE alert.
    const spellingNotices = [];
    await served(() => resolveRelations(db, [{ section_id: 1, rel: ['abc'] }, { section_id: 2, rel: ['ÁBC'] }], JSON.stringify({ rel: '${NON_UNIQUE}.term' }), spellingNotices));
    // A numeric column has no collation weight: it keys on its value, and still alerts.
    const yearNotices = [];
    const years = await served(() => resolveRelations(db, [{ section_id: 1, rel: [1984] }], JSON.stringify({ rel: '${NON_UNIQUE_LANG}.year' }), yearNotices));
    out = {
      spellingNotices: spellingNotices.map(n => [n.matches, n.kept_section_id]),
      years: years[0].rel.map(row => [row.section_id, row.lang]),
      yearNotices: yearNotices.map(n => [n.value, n.matches, n.kept_section_id]),
      resolved: rows[0].rel.map(row => [row.section_id, row.lang, row.term]),
      notices,
      warnings,
      limits,
      pairs: firstPairs,
      composite: composite[0].rel.map(row => [row.section_id, row.lang, row.term]),
      compositeNotices,
    };
  }
}
if (leg === 'T') {
  const tables = ['\`${TERMS_A}\`', '\`${TERMS_B}\`'];
  const ids = async (key) => {
    const statement = termsForLocatorSql(tables, key);
    return (await dbExecute(db, statement.sql, statement.params, 'bounded')).map(row => row.term_id).sort();
  };
  out = {
    any: await ids({ section_id: 1, component_tipo: 'test36', tag_id: 3 }),
    test3: await ids({ section_id: 1, section_tipo: 'test3', component_tipo: 'test36', tag_id: 3 }),
    wild: await ids({ section_id: 1, component_tipo: 'test_6', tag_id: 3 }),
  };
}
if (leg === 'L') {
  const key = { section_id: 1, component_tipo: 'test36', tag_id: 3 };
  const terms = async (sources, lang) => {
    const statement = termsForLocatorSql(sources, { ...key, lang });
    return await dbExecute(db, statement.sql, statement.params, 'bounded');
  };
  const langTable = { table: '\`${TERMS_LANG}\`', hasLang: true };
  out = {
    spa: await terms([langTable], 'lg-spa'),
    deu: await terms([langTable], 'lg-deu'),
    none: (await terms([langTable], undefined)).map(row => row.term_id),
    langless: (await terms(['\`${TERMS_B}\`'], 'lg-eng')).map(row => row.term_id).sort(),
  };
}
console.log(JSON.stringify(out));
await closePools();
`;

type Leg = 'W' | 'P' | 'B' | 'T' | 'L' | 'F' | 'A' | 'R' | 'S' | 'D' | 'N' | 'E';

async function runLeg(leg: Leg): Promise<Record<string, unknown>> {
	const child = Bun.spawn([process.execPath, '-e', DRIVER], {
		cwd: API_DIR,
		env: {
			...process.env,
			DB_SOCKET: readEnv('DEDALO_DIFFUSION_DB_SOCKET') ?? '',
			DB_HOST: '',
			DB_USER: readEnv('DEDALO_DIFFUSION_DB_USER') ?? '',
			DB_PASSWORD: readEnv('DEDALO_DIFFUSION_DB_PASSWORD') ?? '',
			DB_NAMES: TARGET_DATABASE,
			DB_POOL_MAX: '1',
			DB_STATEMENT_TIMEOUT_MS: '0',
			MCP_ENABLED: 'false',
			AV_TABLE: AV,
			AV_MEDIA_TABLE: AV_MEDIA,
			AV_SPEAKER_TABLE: AV_SPEAKER,
			AV_TRANSCRIPTION_COLUMN: 'transcription',
			AV_VIDEO_COLUMN: 'rb_video',
			AV_SUBTITLES_COLUMN: 'rb_subs',
			AV_INTERVIEW_MEDIA_COLUMN: 'rb_media',
			AV_INTERVIEW_SPEAKER_COLUMN: 'rb_spk',
			AV_THESAURUS_TABLES: `${TERMS_A},${TERMS_B}`,
			LEG: leg,
		},
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	const line = stdout.trim().split('\n').pop() ?? '';
	if (code !== 0 || !line.startsWith('{'))
		throw new Error(
			`driver leg ${leg} exited ${code}: ${stderr.slice(-2000)} ${stdout.slice(-500)}`,
		);
	return JSON.parse(line) as Record<string, unknown>;
}

type Loc = {
	section_tipo: string;
	section_id: string | number;
	component_tipo: string;
	tag_id: string | number;
};
const loc = (
	section_tipo: string,
	section_id: string | number,
	component_tipo: string,
	tag_id: string | number,
): Loc => ({ section_tipo, section_id, component_tipo, tag_id });

/** [table, term_id, indexation cell]. The decoys sort BEFORE the real matches (`a…` < `z…`). */
function termRows(): [string, string, string][] {
	const padding = Array.from({ length: 300 }, (_, i) => loc('test3', 1000 + i, 'test36', 9));
	const rows: [string, string, string][] = [];
	for (let i = 0; i < DECOYS; i++) {
		// The old coarse pre-filter's catch: section_id 1 AND tag_id 3 somewhere, never together.
		const cell = [loc('test3', '1', 'test36', '1'), ...padding, loc('test3', '9', 'test36', '3')];
		rows.push([TERMS_A, `a_decoy_${String(i).padStart(4, '0')}`, JSON.stringify(cell)]);
	}
	rows.push(
		[TERMS_B, 'z_match_strings', JSON.stringify([...padding, loc('test3', '1', 'test36', '3')])],
		[TERMS_B, 'z_match_numbers', JSON.stringify([loc('test3', 1, 'test36', 3)])],
		[TERMS_B, 'z_other_section', JSON.stringify([loc('test9', '1', 'test36', '3')])],
		[TERMS_B, 'z_trap_component', JSON.stringify([loc('test3', '1', 'test99', '3')])],
		[TERMS_B, 'z_trap_object', JSON.stringify(loc('test3', '1', 'test36', '3'))],
		[TERMS_B, 'z_trap_invalid', `[${JSON.stringify(loc('test3', '1', 'test36', '3'))}`],
		[TERMS_B, 'z_trap_null', 'null'],
	);
	return rows;
}

async function dropTables(): Promise<void> {
	const pool = getTargetPool(TARGET_DATABASE);
	for (const table of [
		SRC,
		TERMS_A,
		TERMS_B,
		FT,
		AV,
		AV_MEDIA,
		AV_SPEAKER,
		DRIFT,
		NON_UNIQUE,
		NON_UNIQUE_LANG,
		TERMS_LANG,
	])
		await pool.unsafe(`DROP TABLE IF EXISTS \`${table}\``, []);
}

beforeAll(async () => {
	await requireSuiteMariadb(import.meta.path, [TARGET_DATABASE]);
	if (!existsSync(join(API_DIR, 'node_modules')))
		throw new Error(
			'publication/server_api/v2 has no node_modules — install it: bun install --frozen-lockfile --cwd publication/server_api/v2',
		);
	await dropTables();
	const pool = getTargetPool(TARGET_DATABASE);
	await pool.unsafe(
		`CREATE TABLE \`${SRC}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, transcription MEDIUMTEXT, PRIMARY KEY (section_id, lang)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	for (let i = 1; i <= SRC_ROWS; i++)
		await pool.unsafe(`INSERT INTO \`${SRC}\` VALUES (?, 'lg-eng', ?)`, [i, transcription(i)]);
	for (const table of [TERMS_A, TERMS_B])
		await pool.unsafe(
			`CREATE TABLE \`${table}\` (term_id VARCHAR(64) NOT NULL PRIMARY KEY, term VARCHAR(255), indexation MEDIUMTEXT) DEFAULT CHARSET=utf8mb4`,
			[],
		);
	for (const [table, termId, cell] of termRows())
		await pool.unsafe(`INSERT INTO \`${table}\` VALUES (?, ?, ?)`, [
			termId,
			`term ${termId}`,
			cell,
		]);
	await pool.unsafe(
		`CREATE TABLE \`${TERMS_LANG}\` (term_id VARCHAR(64) NOT NULL, lang VARCHAR(16) NOT NULL, term VARCHAR(255), indexation MEDIUMTEXT, PRIMARY KEY (term_id, lang)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	for (let i = 0; i < LANG_TERMS; i++)
		for (const lang of TERM_LANGS)
			await pool.unsafe(`INSERT INTO \`${TERMS_LANG}\` VALUES (?, ?, ?, ?)`, [
				`l_term_${String(i).padStart(2, '0')}`,
				lang,
				`${lang}:${i}`,
				JSON.stringify([loc('test3', '1', 'test36', '3')]),
			]);
	await pool.unsafe(
		`CREATE TABLE \`${FT}\` (section_id INT NOT NULL PRIMARY KEY, lang VARCHAR(16), relevance VARCHAR(16), transcription MEDIUMTEXT, FULLTEXT KEY ft (transcription)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	for (let i = 1; i <= 5; i++)
		await pool.unsafe(`INSERT INTO \`${FT}\` VALUES (?, 'lg-eng', 'own', ?)`, [
			i,
			`alpha ${'ñá·'.repeat(i * 1000)}`,
		]);
	for (const [id, text] of Object.entries(WORD_TEXTS))
		await pool.unsafe(`INSERT INTO \`${FT}\` VALUES (?, 'lg-spa', 'own', ?)`, [Number(id), text]);
	// The published split shape: interview 1 → tape 5 (its own transcription, video, subtitles).
	await pool.unsafe(
		`CREATE TABLE \`${AV}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, code VARCHAR(32), title VARCHAR(255), image VARCHAR(255), rb_media TEXT, rb_spk TEXT, PRIMARY KEY (section_id, lang)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	await pool.unsafe(
		`INSERT INTO \`${AV}\` VALUES (1, 'lg-eng', 'C1', 'Title', 'own.jpg', '["5"]', '["1"]')`,
		[],
	);
	await pool.unsafe(
		`CREATE TABLE \`${AV_MEDIA}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, transcription MEDIUMTEXT, rb_video VARCHAR(255), rb_subs VARCHAR(255), PRIMARY KEY (section_id, lang)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	await pool.unsafe(
		`INSERT INTO \`${AV_MEDIA}\` VALUES (5, 'lg-eng', ?, '/dedalo/media/av/404/clip.mp4', '/subs/?section_id=5')`,
		[`[TC_00:00:01.000_TC] alpha ${'ñ'.repeat(5000)} [TC_00:00:09.000_TC] alpha end`],
	);
	await pool.unsafe(
		`CREATE TABLE \`${AV_SPEAKER}\` (section_id INT NOT NULL PRIMARY KEY, name VARCHAR(64), surname VARCHAR(64)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	await pool.unsafe(`INSERT INTO \`${AV_SPEAKER}\` VALUES (1, 'Ana', 'Ruiz')`, []);
	await pool.unsafe(
		`CREATE TABLE \`${DRIFT}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, title VARCHAR(255), extra VARCHAR(255), PRIMARY KEY (section_id, lang)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	for (let i = 1; i <= 3; i++)
		await pool.unsafe(`INSERT INTO \`${DRIFT}\` VALUES (?, 'lg-eng', ?, 'x')`, [i, `title ${i}`]);
	// `term` carries no unique index. Inserted out of section_id order, so neither the physical
	// order nor the first match can stand in for the last one. Its collation is case- AND
	// accent-insensitive, so `abc`/`Abc`/`ABC`/`ábc` are ONE value that differs byte for byte
	// (review S2-2: the winner is the `ábc` row, which a byte comparison would drop).
	await pool.unsafe(
		`CREATE TABLE \`${NON_UNIQUE}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, term VARCHAR(64) COLLATE utf8mb4_unicode_ci, PRIMARY KEY (section_id, lang), KEY term (term)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	for (const [id, lang, term] of [
		[11, 'lg-eng', 'dup'],
		[3, 'lg-eng', 'dup'],
		[7, 'lg-eng', 'dup'],
		[11, 'lg-spa', 'dup'],
		[3, 'lg-spa', 'dup'],
		[5, 'lg-eng', 'solo'],
		// The winner of `a` (20) carries `b` in another language; `b`'s winner is 30.
		[30, 'lg-eng', 'b'],
		[20, 'lg-eng', 'a'],
		[20, 'lg-spa', 'b'],
		[41, 'lg-eng', 'Abc'],
		[43, 'lg-eng', 'ábc'],
		[40, 'lg-eng', 'abc'],
		[42, 'lg-eng', 'ABC'],
	] as const)
		await pool.unsafe(`INSERT INTO \`${NON_UNIQUE}\` VALUES (?, ?, ?)`, [id, lang, term]);
	// A UNIQUE (term, lang) index is NOT a record key (review #3): `x` names record 50 in
	// English and record 60 in Spanish.
	await pool.unsafe(
		`CREATE TABLE \`${NON_UNIQUE_LANG}\` (section_id INT NOT NULL, lang VARCHAR(16) NOT NULL, term VARCHAR(64), year INT NOT NULL DEFAULT 1984, PRIMARY KEY (section_id, lang), UNIQUE KEY term_lang (term, lang)) DEFAULT CHARSET=utf8mb4`,
		[],
	);
	for (const [id, lang, term] of [
		[60, 'lg-spa', 'x'],
		[50, 'lg-eng', 'x'],
		[55, 'lg-eng', 'y'],
	] as const)
		await pool.unsafe(
			`INSERT INTO \`${NON_UNIQUE_LANG}\` (section_id, lang, term) VALUES (?, ?, ?)`,
			[id, lang, term],
		);
}, 120_000);

afterAll(async () => {
	await dropTables();
}, 60_000);

type Pair = {
	probed: { rows: number; bytes: number };
	read: { rows: number; bytes: number } | null;
};

/** Every probe was followed by ITS read, and measured exactly what that read returned. */
function expectPairsAgree(pairs: Pair[], count: number, slackPerRow = 0): void {
	expect(pairs).toHaveLength(count);
	for (const pair of pairs) {
		expect(pair.read, 'a probe whose read never followed').not.toBeNull();
		expect(pair.probed.rows).toBe(pair.read?.rows as number);
		expect(pair.read?.rows).toBeGreaterThan(0);
		expect(
			Math.abs(pair.probed.bytes - (pair.read?.bytes as number)),
			`probe measured ${pair.probed.bytes}, the read returned ${pair.read?.bytes}`,
		).toBeLessThanOrEqual(slackPerRow * pair.probed.rows);
	}
}

describe('Publication API v2: a read is bounded before it happens (W7 #5, #7)', () => {
	test('P: the probe measures exactly what the read returns', async () => {
		const result = (await runLeg('P')) as {
			probed: { rows: number; bytes: number };
			rows: number;
			bytes: number;
		};
		expect(result.rows).toBe(25);
		expect(result.probed).toEqual({ rows: result.rows, bytes: result.bytes });
	}, 30_000);

	test('E: quotes, line breaks, control characters, JSON cells — probe and charge agree on each', async () => {
		const samples = (await runLeg('E')).read as {
			value: unknown;
			probed: number;
			charged: number;
		}[];
		expect(samples).toHaveLength(12);
		for (const { value, probed, charged } of samples)
			expect({ value, bytes: probed }).toEqual({ value, bytes: charged });
	}, 30_000);

	test('B: an over-budget page is refused before the server ships it; a page that fits is read', async () => {
		const result = (await runLeg('B')) as {
			refused: { name?: string; status?: number };
			refusedSent: number;
			served: number;
			servedSent: number;
		};
		expect(result.refused).toEqual({ name: 'ResponseTooLargeError', status: 413 });
		// The 40 × 50 000-char page (~2–4 MB on the wire) was never shipped: only the probe's
		// one row and the status reads crossed.
		expect(result.refusedSent).toBeLessThan(20_000);
		expect(result.served).toBe(10);
		expect(result.servedSent).toBeGreaterThan(10 * TEXT_CHARS);
	}, 30_000);

	test('T: terms match ONE locator on every key, in SQL, past any candidate count', async () => {
		const result = (await runLeg('T')) as { any: string[]; test3: string[]; wild: string[] };
		expect(result.any).toEqual(['z_match_numbers', 'z_match_strings', 'z_other_section']);
		expect(result.test3).toEqual(['z_match_numbers', 'z_match_strings']);
		// A LIKE wildcard in the caller's component_tipo is matched literally, never as a pattern.
		expect(result.wild).toEqual([]);
	}, 60_000);
});

describe('Publication API v2: AV terms per language (RCY-266)', () => {
	test('L: the cap counts terms, not language rows; with lang every label is that language', async () => {
		const result = (await runLeg('L')) as {
			spa: { term_id: string; term: string }[];
			deu: { term_id: string; term: string }[];
			none: string[];
			langless: string[];
		};
		const firstTen = Array.from({ length: 10 }, (_, i) => `l_term_${String(i).padStart(2, '0')}`);
		// Old: DISTINCT (term_id, term) LIMIT 10 over 3 language rows per term = 4 terms.
		expect(result.spa.map((row) => row.term_id)).toEqual(firstTen);
		expect(result.spa.every((row) => row.term.startsWith('lg-spa:'))).toBe(true);
		// An UNTRANSLATED term stays listed, labelled from another language (MIN(term): lg-cat):
		// a language filter used to drop every term with no row in it (review 2026-12-11).
		expect(result.deu.map((row) => row.term_id)).toEqual(firstTen);
		expect(result.deu.every((row) => row.term.startsWith('lg-cat:'))).toBe(true);
		expect(result.none).toEqual(firstTen);
		// A table without a lang column is not filtered away by the language.
		expect(result.langless).toEqual(['z_match_numbers', 'z_match_strings', 'z_other_section']);
	}, 60_000);
});

describe("Publication API v2: every call shape's probe measures its own read (W7 review 2)", () => {
	test('F: fulltext on a table with its own `relevance` column — served, the score answered, probe = read', async () => {
		const result = (await runLeg('F')) as { rows: number; relevance: string[]; pairs: Pair[] };
		expect(result.rows).toBe(3);
		expect(result.relevance).toEqual(['number', 'number', 'number']);
		// The score is a DOUBLE: its text form is the one value the mirror may read differently.
		expectPairsAgree(result.pairs, 1, 32);
	}, 30_000);

	test('W: a search excerpt marks the word the index matched, and the index reads commas as spaces (RDA-843/857)', async () => {
		const { found } = (await runLeg('W')) as { found: unknown[] };
		expect(found).toEqual([
			[
				'malaga',
				[
					[91, ['Málaga']],
					[94, ['Ma\u0301laga']],
				],
			],
			['mar', [[91, ['mar']]]],
			['guerr*', [[92, ['guerrilleros']]]],
			['zzuno,zzdos,zztres', [[93, ['zzdos']]]],
			['"marta marcho"', [[91, ['Marta marchó']]]],
			['"zzsix zzseven"', [[96, ['zzsix, zzseven']]]],
			['हिन्दी', [[95, ['हिन्दी']]]],
			['हिन्*', [[95, ['हिन्दी']]]],
		]);
	}, 30_000);

	test('A: the AV indexation reads, the AV fragment and the text fragment (LIMIT 1) are probed, probe = read', async () => {
		const result = (await runLeg('A')) as {
			indexation: { video: boolean; speakers: number; pairs: Pair[] };
			fragments: { count: number; video: boolean; image: boolean; pairs: Pair[] };
			text: { count: number; pairs: Pair[] };
		};
		expect(result.indexation.video).toBe(true);
		expect(result.indexation.speakers).toBe(1);
		// The media row, the interview holding it (JSON_CONTAINS), its speakers.
		expectPairsAgree(result.indexation.pairs, 3);
		expect(result.fragments.count).toBeGreaterThan(0);
		expect(result.fragments.video).toBe(true);
		expect(result.fragments.image).toBe(true);
		// The interview's relation cell, then its one tape.
		expectPairsAgree(result.fragments.pairs, 2);
		// The text fragment's LIMIT 1 read (fetchRecordText) is probed too.
		expect(result.text.count).toBeGreaterThan(0);
		expectPairsAgree(result.text.pairs, 1);
	}, 30_000);

	test('R: resolve_relations reads its targets probed, probe = read', async () => {
		const result = (await runLeg('R')) as { resolved: number; pairs: Pair[] };
		expect(result.resolved).toBe(3);
		expectPairsAgree(result.pairs, 1);
	}, 30_000);

	test('S: columns dropped and added inside the cache TTL — served, nothing read unmeasured', async () => {
		const result = (await runLeg('S')) as {
			before: string[];
			dropped: string[];
			added: string[];
			pairs: Pair[];
		};
		expect(result.before).toEqual(['extra', 'lang', 'section_id', 'title']);
		// The dropped column: the cached projection failed at its PROBE, was rebuilt once.
		expect(result.dropped).toEqual(['lang', 'section_id', 'title']);
		// The added 200 000-char column is not read until the entry expires — and what was
		// read is what was measured.
		expect(result.added).toEqual(['lang', 'section_id', 'title']);
		expectPairsAgree(result.pairs, 1);
	}, 30_000);

	test('N: a non-unique target — the LAST match wins per id, with a notice and a warning; bounded and probed', async () => {
		const result = (await runLeg('N')) as {
			resolved: [number, string, string][];
			notices: {
				code: string;
				table: string;
				column: string;
				value: unknown;
				matches: number;
				kept_section_id: number;
			}[];
			warnings: string[];
			limits: (string | null)[];
			pairs: Pair[];
			composite: [number, string, string][];
			compositeNotices: { value: unknown; matches: number; kept_section_id: number }[];
			spellingNotices: [number, number][];
			years: [number, string][];
			yearNotices: [unknown, number, number][];
		};
		// dup → 11 (of 3, 7, 11), both its languages; solo → 5; a → 20 (its `b` row is NOT
		// a's answer); b → 30 (of 20, 30); abc → 43 `ábc` (of 40-43, one value under the
		// collation). In the CELL's stored order (TODO-107: order is data — dup, solo, a, b,
		// abc), an id's language rows in the statement's ORDER BY section_id, lang (review #12).
		expect(result.resolved).toEqual([
			[11, 'lg-eng', 'dup'],
			[11, 'lg-spa', 'dup'],
			[5, 'lg-eng', 'solo'],
			[20, 'lg-eng', 'a'],
			[30, 'lg-eng', 'b'],
			[43, 'lg-eng', 'ábc'],
		]);
		// The collation group's value is spelled as the database picks it among equals.
		const folded = (value: unknown) =>
			String(value).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
		expect(
			result.notices
				.map((n) => [n.code, n.table, n.column, folded(n.value), n.matches, n.kept_section_id])
				.sort((x, y) => String(x[3]).localeCompare(String(y[3]))),
		).toEqual([
			['resolve.non_unique_match', NON_UNIQUE, 'term', 'abc', 4, 43],
			['resolve.non_unique_match', NON_UNIQUE, 'term', 'b', 2, 30],
			['resolve.non_unique_match', NON_UNIQUE, 'term', 'dup', 3, 11],
		]);
		// (term, lang) UNIQUE is no key: x → 60 (of 50, 60), with an alert; y → 55, none.
		expect(result.composite).toEqual([
			[60, 'lg-spa', 'x'],
			[55, 'lg-eng', 'y'],
		]);
		expect(result.compositeNotices.map((n) => [n.value, n.matches, n.kept_section_id])).toEqual([
			['x', 2, 60],
		]);
		// The alert is logged too: table, column, value and match count, one line per value.
		// `abc` and `ÁBC` in two statements: one group, one alert (review 2 #4).
		expect(result.spellingNotices).toEqual([[4, 43]]);
		// An INT target (no collation weight): 1984 on all three records → 60, alerted.
		expect(result.years).toEqual([[60, 'lg-spa']]);
		expect(result.yearNotices).toEqual([[1984, 3, 60]]);
		// 3 (first call) + 1 (composite) + 1 (spellings) + 1 (year).
		expect(result.warnings).toHaveLength(6);
		for (const [value, matches] of [
			['dup', 3],
			['b', 2],
		] as const) {
			const line = result.warnings.find((warning) => warning.includes(`"${value}"`));
			expect(line).toContain(`${NON_UNIQUE}.term`);
			expect(line).toContain(`matched ${matches} records`);
		}
		// RCX-115: the winners' read keeps the ids × MAX_RESOLVE_ROWS_PER_ID (32) bound.
		expect(result.limits).toEqual([String(5 * 32)]);
		expectPairsAgree(result.pairs, 1);
	}, 30_000);

	test('D: fields=title,title is one column, served, probe = read', async () => {
		const result = (await runLeg('D')) as { keys: string[]; rows: number; pairs: Pair[] };
		expect(result.keys).toEqual(['title', 'lang']); // `lang` tells the variants apart (RDA-821)
		expect(result.rows).toBe(3);
		expectPairsAgree(result.pairs, 1);
	}, 30_000);
});
