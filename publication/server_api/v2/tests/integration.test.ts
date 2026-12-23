import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { handler } from '../src/app';
import { avSchema, dbNames } from '../src/config';
import { MAX_RESOLVE_ROWS } from '../src/constants';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { currentBudgetSpent, withRequestBudget } from '../src/security/request-budget';
import type { ResolveNotice } from '../src/services/resolve.service';
import { invalidateSchemaCache } from '../src/services/schema.service';

// ---------------------------------------------------------------------------
// Mocked database layer: pattern-matches the SQL the services produce.
// ---------------------------------------------------------------------------

// A CONFIGURED database name, not an invented one: the REAL assertKnownDb now guards
// every route and dbExecute, so an unpublished name 404s — which is the allowlist doing
// its job, and is what 'unknown database is a 404 problem' below asserts.
const MOCK_DB = dbNames[0];

const interviewRows = [
  {
    section_id: 1,
    lang: 'lg-eng',
    code: 'OH-001',
    title: 'Interview with María',
    transcription: '[TC_00:00:00.000_TC] intro text [page-n-1] the guerra started here [TC_00:00:10.000_TC] more about guerra and exile [page-n-2] ending',
    image: 'img1.jpg',
    dd_relations: '[{"section_tipo":"rsc170","section_id":2}]',
    audiovisual: '["84","85"]',
    informant: '["7","8"]',
  },
  {
    section_id: 1,
    lang: 'lg-spa',
    code: 'OH-001',
    title: 'Entrevista con María',
    transcription: 'texto en castellano sobre la guerra',
    image: 'img1.jpg',
    dd_relations: null,
    audiovisual: '["84","85"]',
    informant: '["7","8"]',
  },
  {
    section_id: 2,
    lang: 'lg-eng',
    code: 'OH-002',
    title: 'Second interview',
    transcription: 'nothing relevant',
    image: null,
    dd_relations: null,
    audiovisual: null,
    informant: null,
  },
];

const INTERVIEW_COLUMNS = ['section_id', 'lang', 'code', 'title', 'transcription', 'image', 'dd_relations', 'audiovisual', 'informant'];
const THEMES_COLUMNS = ['section_id', 'term_id', 'term', 'parent'];

// THE PUBLISHED AV SHAPE (diffusion = v1): the AUDIOVISUAL record carries the transcription, the
// video path and the subtitles URL, one row per lang; the interview reaches it through a JSON
// relation whose ids are NOT the interview's (interview 1 → tapes 84, 85). Column names come
// from the loaded config: a local .env may rename any of them.
const TAG_TEXT =
  '[TC_00:00:00.000_TC] hello [TC_00:00:10.000_TC] [index-n-3-t3-data::data]guerra talk here[/index-n-3-t3-data::data] [TC_00:00:20.000_TC] tail';
const avRow = (section_id: number, lang: string, text: string, video: string | null, subtitles: string | null) => ({
  section_id,
  lang,
  title: `tape ${section_id}`,
  [avSchema.transcriptionColumn]: text,
  [avSchema.videoColumn]: video,
  [avSchema.subtitlesColumn]: subtitles,
});
const avRows = [
  avRow(84, 'lg-eng', TAG_TEXT, '/dedalo/media/av/404/rsc35_rsc167_84.mp4', '/dedalo/publication/server_api/v1/subtitles/?section_id=84&lang=lg-eng'),
  avRow(84, 'lg-spa', 'texto [TC_00:00:05.000_TC] en castellano', '/dedalo/media/av/404/rsc35_rsc167_84.mp4', null),
  // The previous fixture's interview text, now where diffusion publishes it; a bare file name.
  // 'castellano' too, so a fallback to this lg-eng row on an lg-spa request would show.
  avRow(85, 'lg-eng', '[TC_00:00:00.000_TC] intro text [page-n-1] the guerra started here [TC_00:00:10.000_TC] more about guerra and exile [page-n-2] ending in castellano', 'v85.mp4', null),
];
const AV_COLUMNS = ['section_id', 'lang', 'title', avSchema.transcriptionColumn, avSchema.videoColumn, avSchema.subtitlesColumn];
const informantRows = [
  { section_id: 7, lang: 'lg-eng', name: 'María', surname: 'García' },
  { section_id: 7, lang: 'lg-spa', name: 'María', surname: 'García' },
  { section_id: 8, lang: 'lg-eng', name: 'Juan', surname: 'Pérez' },
];
const INFORMANT_COLUMNS = ['section_id', 'lang', 'name', 'surname'];
// A thesaurus under an install's own name (not ts_*): discovered by its columns.
const THESAURUS = 'antropologia';
const THESAURUS_COLUMNS = ['term_id', 'term', 'indexation'];

/** Switches for the AV describes: the media table unpublished / without its transcription, the interview unpublished. */
const av = { hidden: false, noTranscription: false, interviewHidden: false };

export const sqlLog: Array<{ sql: string; params: unknown[] }> = [];

/** Set by the fulltext-error describe: the MATCH statements raise this instead of answering. */
let fulltextRefusal: Error | null = null;
// Set by the one describe that proves a missing publication_schema table is a 400.
let schemaRefusal: Error | null = null;
// Set by the describe that proves a missing AV join table is a 400: the AV joins raise it.
let avTableRefusal: Error | null = null;

function tableColumns(table: string): string[] {
  if (table === 'interview') return av.interviewHidden ? [] : INTERVIEW_COLUMNS;
  if (table === 'ts_themes') return THEMES_COLUMNS;
  if (table === avSchema.mediaTable) {
    if (av.hidden) return [];
    return av.noTranscription ? AV_COLUMNS.filter(name => name !== avSchema.transcriptionColumn) : AV_COLUMNS;
  }
  if (table === avSchema.speakerTable) return INFORMANT_COLUMNS;
  if (table === THESAURUS) return THESAURUS_COLUMNS;
  return [];
}
const MOCK_TABLES = ['interview', 'ts_themes', avSchema.mediaTable, avSchema.speakerTable, THESAURUS];

function columnsResult(table: string, withTableName: boolean): Record<string, string>[] {
  const cols = tableColumns(table);
  return cols.map(name => ({
    ...(withTableName ? { TABLE_NAME: table } : {}),
    COLUMN_NAME: name,
    DATA_TYPE: name === 'transcription' ? 'longtext' : name === 'section_id' ? 'int' : 'varchar',
  }));
}

/**
 * A real database rejects a column it does not have. This mock used to answer 200 for any
 * column name at all, which is precisely why a typo in sort/fields/filter could reach
 * production as a 500 with a green test suite: the fixture was more forgiving than MariaDB.
 * Anything back-tick-quoted in the statement must therefore be a column the fixture declares.
 */
function assertMockColumnsExist(s: string): void {
  const known = new Set([
    ...INTERVIEW_COLUMNS,
    ...THEMES_COLUMNS,
    ...AV_COLUMNS,
    ...INFORMANT_COLUMNS,
    ...THESAURUS_COLUMNS,
    // The aliases the services introduce.
    'relevance',
    'total',
    'video',
    'data',
  ]);
  // Table names are back-ticked too; skip the one right after FROM/JOIN/INTO.
  const tableNames = new Set([...MOCK_TABLES, ...(avSchema.thesaurusTables ?? []), 'publication_schema']);

  for (const [, identifier] of s.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)) {
    if (tableNames.has(identifier) || known.has(identifier)) continue;
    throw new Error(`Unknown column '${identifier}' in 'field list'`);
  }
}

async function mockDbExecute(_db: string, sql: string, params: unknown[] = []): Promise<DbRow[]> {
  // No allowlist check here any more: dbExecute runs the REAL assertKnownDb before it
  // reaches this fake, so the 404-for-unknown-database path is production code.
  sqlLog.push({ sql, params });
  const s = sql.replace(/\s+/g, ' ').trim();

  if (!s.includes('INFORMATION_SCHEMA')) assertMockColumnsExist(s);
  // ts_themes is the fixture's lang-less table: MariaDB rejects a `lang` predicate on it.
  if (s.includes('FROM `ts_themes`') && s.includes('`lang`')) {
    throw new Error("Unknown column 'lang' in 'where clause'");
  }

  // MariaDB raises errno 1191 when MATCH targets a column with no FULLTEXT index — a client
  // problem the search service translates. The fixture table declares the index, so nothing
  // else in the suite can provoke it; this switch exists for the one describe that proves the
  // mapping, and for nothing else.
  if (fulltextRefusal !== null && s.includes('MATCH(')) throw fulltextRefusal;
  if (avTableRefusal !== null && s.includes(`FROM \`${avSchema.mediaTable}\``)) throw avTableRefusal;

  if (s.includes('INFORMATION_SCHEMA.TABLES')) {
    return MOCK_TABLES.filter(table => tableColumns(table).length > 0).map(table => ({
      TABLE_NAME: table,
      TABLE_ROWS: table === 'interview' ? interviewRows.length : 5,
    }));
  }
  // The fixture's FULLTEXT index: interview.transcription (the omitted-column default, TODO-110).
  if (s.includes('INFORMATION_SCHEMA.STATISTICS') && s.includes("INDEX_TYPE = 'FULLTEXT'")) {
    return params[0] === 'interview' ? [{ INDEX_NAME: 'ft_transcription', COLUMN_NAME: 'transcription' }] : [];
  }
  if (s.includes('INFORMATION_SCHEMA.COLUMNS')) {
    if (params.length > 0) return columnsResult(String(params[0]), false);
    return MOCK_TABLES.flatMap(table => columnsResult(table, true));
  }
  if (s.includes('COUNT(*)')) {
    if (s.includes('MATCH(')) return [{ total: 1 }];
    return [{ total: interviewRows.length }];
  }
  if (s.includes('MATCH(')) {
    return [structuredClone({ ...interviewRows[0], relevance: 1.5 })];
  }
  // The interview holding a tape: its relation cell CONTAINS the id, as a JSON string (params[0])
  // or a JSON number (params[1]) — the two candidates the service binds.
  if (s.includes('JSON_CONTAINS(')) {
    const [asString, asNumber, lang] = params as string[];
    const candidates = [JSON.parse(asString), JSON.parse(asNumber)] as unknown[];
    const rows = interviewRows.filter(
      r =>
        (JSON.parse(r.audiovisual ?? '[]') as unknown[]).some(v => candidates.includes(v))
        && (lang === undefined || r.lang === lang),
    );
    return structuredClone(rows.slice(0, 1));
  }
  if (s.includes(`FROM \`${avSchema.speakerTable}\``)) {
    const lang = s.includes('`lang` = ?') ? params.at(-1) : undefined;
    const ids = (lang === undefined ? params : params.slice(0, -1)).map(Number);
    return structuredClone(informantRows.filter(r => ids.includes(r.section_id) && (lang === undefined || r.lang === lang)));
  }
  if (s.includes(`FROM \`${avSchema.mediaTable}\``) && s.includes('WHERE `section_id` = ?')) {
    let rows = avRows.filter(r => r.section_id === Number(params[0]));
    if (s.includes('AND `lang` = ?')) rows = rows.filter(r => r.lang === params[1]);
    return structuredClone(rows.slice(0, 1));
  }
  // The thesaurus UNION behind av-indexation terms. Modelled on the real thing: a
  // derived table only has the columns it PROJECTS, so filtering on t.indexation when
  // the UNION branches don't select it is an error — which is exactly the bug this
  // mock now catches (the catch in the service used to turn it into a silent []).
  if (s.includes('JSON_TABLE')) {
    if (!/SELECT term_id, term, indexation, (?:lang|NULL) AS term_lang FROM/.test(s)) {
      throw new Error("Unknown column 't.indexation' in 'where clause'");
    }
    // The exact match runs IN MariaDB (JSON_TABLE, W7 review #7) — its semantics are gated on
    // the real server (test/unit/publication_api_v2_result_bounds_native.test.ts, leg T). This
    // mock answers what that statement answers for the bound key, so the ROUTE wiring is
    // what is tested here: params [like, section_id, component_tipo, tag_id, section_tipo?].
    const at = (section_tipo: string, section_id: string, component_tipo: string, tag_id: string) =>
      ({ section_tipo, section_id, component_tipo, tag_id });
    // A LEADING lang param (RCY-266) is the label's language, not a key.
    const keys = s.includes('t.term_lang = ?') ? (params as string[]).slice(1) : (params as string[]);
    const [, sectionId, componentTipo, tagId, sectionTipo] = keys;
    const matches = (l: ReturnType<typeof at>) =>
      l.section_id === sectionId && l.component_tipo === componentTipo && l.tag_id === tagId
      && (sectionTipo === undefined || l.section_tipo === sectionTipo);
    return [
      { term_id: 'ts_themes_1', term: 'guerra civil', indexation: JSON.stringify([at('oh1', '84', 'rsc36', '3')]) },
      {
        term_id: 'ts_onomastic_5',
        term: 'María García',
        indexation: JSON.stringify([at('oh1', '9', 'rsc36', '1'), at('oh1', '84', 'rsc36', '3')]),
      },
      { term_id: 'ts_span_7', term: 'spanning', indexation: JSON.stringify([at('oh1', '84', 'rsc36', '1'), at('oh1', '9', 'rsc36', '3')]) },
      { term_id: 'ts_component_8', term: 'other component', indexation: JSON.stringify([at('oh1', '84', 'rsc99', '3')]) },
      { term_id: 'ts_tipo_9', term: 'other section', indexation: JSON.stringify([at('zz1', '84', 'rsc36', '3')]) },
    ]
      .filter(row => (JSON.parse(row.indexation) as ReturnType<typeof at>[]).some(matches))
      .map(({ term_id, term }) => ({ term_id, term }));
  }
  if (s.includes('publication_schema')) {
    if (schemaRefusal !== null) throw schemaRefusal;
    return [{ data: JSON.stringify({ dd_relations: { rsc170: 'interview' } }) }];
  }
  if (s.includes('WHERE `section_id` = ?')) {
    let rows = interviewRows.filter(r => r.section_id === Number(params[0]));
    if (s.includes('AND `lang` = ?')) rows = rows.filter(r => r.lang === params[1]);
    return structuredClone(rows);
  }
  if (s.includes('WHERE `section_id` IN')) {
    return structuredClone(interviewRows.filter(r => (params as number[]).includes(r.section_id)));
  }
  if (s.includes('FROM `interview`') || s.includes('FROM `ts_themes`')) {
    let rows = structuredClone(interviewRows) as Record<string, unknown>[];
    if (s.includes('LIMIT ?')) {
      const hasOffset = s.includes('OFFSET ?');
      const limit = Number(params[params.length - (hasOffset ? 2 : 1)]);
      const offset = hasOffset ? Number(params[params.length - 1]) : 0;
      rows = rows.slice(offset, offset + limit);
    }
    return rows;
  }
  return [];
}

// NO `mock.module` HERE, DELIBERATELY. It replaces a module for the whole PROCESS — bun
// runs all 24 test files in one — so mocking '../src/db/pool' also replaced it for
// tests/pool.test.ts, whose entire job is to test the REAL pool. On the Linux CI runner
// that file first died at load (a mock factory missing an export) and then, once the
// factory was completed, its memoization test silently asserted against the stub
// (2026-08-14). macOS never reproduced either, so the gate was platform-dependent.
//
// The seam below is scoped and reversible: only dbExecute's SQL round-trip is replaced,
// the real allowlist still guards it, and afterAll puts it back.
beforeAll(() => __setTestDbExecute(mockDbExecute));
afterAll(() => __setTestDbExecute(null));

const { dispatch, routeRequest } = await import('../src/router');
const { handleToolCall } = await import('../src/mcp/tools');
const { handleBatch } = await import('../src/routes/batch');
const { resolveRelations, resolveInverseRelations } = await import('../src/services/resolve.service');
const { config } = await import('../src/config');

async function get(path: string): Promise<{ res: Response; body: any }> {
  const res = await dispatch('GET', path);
  const body = await res.json().catch(() => undefined);
  return { res, body };
}

// ---------------------------------------------------------------------------

describe('API integration (mocked DB)', () => {
  test('GET / returns the API index with links', async () => {
    const { res, body } = await get('/');
    expect(res.status).toBe(200);
    expect(body.links.databases).toContain('/databases');
  });

  test('GET /databases lists configured databases', async () => {
    const { res, body } = await get('/databases');
    expect(res.status).toBe(200);
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data[0]).toHaveProperty('name');
  });

  test('GET /health reports per-database status', async () => {
    const { res, body } = await get('/health');
    expect(res.status).toBe(200);
    expect(body.status).toBe('ok');
    expect(Object.values(body.databases)).toContain('connected');
  });

  test('the host probe gets the status and one word, never the database names', async () => {
    const { handleHealthStatus } = await import('../src/routes/health');
    const res = await handleHealthStatus();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  test('GET /{db}/tables lists tables with counts', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables`);
    expect(res.status).toBe(200);
    expect(body.data).toEqual(MOCK_TABLES.map(name => ({
      name,
      row_count: name === 'interview' ? 3 : 5,
      column_count: tableColumns(name).length,
    })));
  });

  test('GET /{db}/tables/{table} returns schema; unknown table is 404', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview`);
    expect(res.status).toBe(200);
    expect(body.data.name).toBe('interview');
    expect(body.data.columns.length).toBe(INTERVIEW_COLUMNS.length);

    const missing = await get(`/${MOCK_DB}/tables/nope`);
    expect(missing.res.status).toBe(404);
    expect(missing.res.headers.get('Content-Type')).toBe('application/problem+json');
  });

  test('unknown database is a 404 problem', async () => {
    const { res, body } = await get('/not_a_db/tables');
    expect(res.status).toBe(404);
    expect(body.title).toBe('Not Found');
    expect(body.instance).toBe(`${config.BASE_PATH}/not_a_db/tables`);
  });

  test('GET records returns envelope with pagination', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records?limit=2`);
    expect(res.status).toBe(200);
    expect(body.data.length).toBe(2);
    expect(body.pagination).toEqual({ limit: 2, offset: 0 });
    expect(res.headers.get('Link')).toContain('rel="next"');
  });

  test('count=true adds total and Link uses it', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records?limit=2&offset=2&count=true`);
    expect(body.pagination.total).toBe(3);
    expect(res.headers.get('Link')).toContain('rel="prev"');
    expect(res.headers.get('Link')).not.toContain('rel="next"');
  });

  test('filters produce parameterized WHERE clauses', async () => {
    sqlLog.length = 0;
    const { res } = await get(`/${MOCK_DB}/tables/interview/records?filter%5Bcode%5D%5Blike%5D=OH-%25&filter%5Blang%5D=lg-eng&sort=-section_id`);
    expect(res.status).toBe(200);

    // The row read projects the table's columns EXPLICITLY (W7 review 2 #3), never `*`.
    const dataQuery = sqlLog.find(q => q.sql.startsWith('SELECT `') && q.sql.includes('FROM `interview`'));
    expect(dataQuery).toBeTruthy();
    expect(dataQuery!.sql).toContain('`code` LIKE ?');
    expect(dataQuery!.sql).toContain('`lang` = ?');
    expect(dataQuery!.sql).toContain('ORDER BY `interview`.`section_id` DESC, `interview`.`lang` ASC LIMIT');
    expect(dataQuery!.params.slice(0, 2)).toEqual(['OH-%', 'lg-eng']);
  });

  /** The last row read of `table` sent since the log was cleared, whitespace folded. */
  const lastRead = (table: string) =>
    sqlLog.map(q => ({ ...q, sql: q.sql.replace(/\s+/g, ' ').trim() }))
      .filter(q => q.sql.startsWith('SELECT `') && q.sql.includes(`FROM \`${table}\``)).at(-1);

  // RDA-510: tied rows have no order of their own, so every paged statement ends in the record key.
  test.each([
    ['records', 'ORDER BY `interview`.`section_id` ASC, `interview`.`lang` ASC LIMIT'],
    ['records?sort=-title', 'ORDER BY `interview`.`title` DESC, `interview`.`section_id` ASC, `interview`.`lang` ASC LIMIT'],
    ['records?sort=lang,-section_id', 'ORDER BY `interview`.`lang` ASC, `interview`.`section_id` DESC LIMIT'],
    ['search?q=guerra', 'ORDER BY `relevance` DESC, `interview`.`section_id` ASC, `interview`.`lang` ASC LIMIT'],
  ])('a page of %s is ordered down to the record key', async (path, order) => {
    sqlLog.length = 0;
    const { res } = await get(`/${MOCK_DB}/tables/interview/${path}`);
    expect(res.status).toBe(200);
    expect(lastRead('interview')?.sql).toContain(order);
  });

  // RDA-495: the server's own `lang` predicate is not one of the caller's 25.
  test('25 filters and a lang are served; 26 filters are refused — REST and MCP', async () => {
    const filters = (count: number) => Array.from({ length: count }, () => ({ field: 'code', op: 'like', value: 'OH-%' }));
    const query = (count: number) => filters(count).map(() => 'filter%5Bcode%5D%5Blike%5D=OH-%25').join('&');
    expect((await get(`/${MOCK_DB}/tables/interview/records?lang=lg-eng&${query(25)}`)).res.status).toBe(200);
    expect((await get(`/${MOCK_DB}/tables/interview/records?${query(26)}`)).body.detail).toBe('Too many filter conditions (max 25)');
    for (const tool of ['search_records', 'count_records']) {
      const call = async (count: number) =>
        (await handleToolCall(tool, { table: 'interview', lang: 'lg-eng', filters: filters(count) })).content[0].text;
      expect(await call(25)).not.toContain('Error');
      expect(await call(26)).toContain('Too many filter conditions (max 25)');
    }
  });

  // RDA-440/559: the type reaches the filter through the real door, not only through buildWhere.
  test('a filter value is read by the type of its column', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records?filter%5Bsection_id%5D=abc`);
    expect(res.status).toBe(400);
    expect(body.detail).toContain('Filter on "section_id": the column is numeric (int)');
  });

  // RDA-438: batch.md's own example was ANDed into `lang IN (a) AND lang IN (b)` — always empty.
  test('a list filter given as an array in a batch is ONE condition', async () => {
    const run = async (params: Record<string, unknown>) => {
      sqlLog.length = 0;
      const request = new Request('http://localhost/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ queries: [{ id: 'a', path: `/${MOCK_DB}/tables/interview/records`, params }] }),
      });
      const body = (await (await handleBatch(request)).json()) as { results: { status: number; problem?: { detail: string } }[] };
      return { result: body.results[0], read: lastRead('interview') };
    };
    const list = await run({ 'filter[lang][in]': ['lg-eng', 'lg-spa'] });
    expect(list.result.status).toBe(200);
    expect(list.read?.sql).toContain('WHERE `lang` IN (?,?) ORDER BY');
    expect(list.read?.params.slice(0, 2)).toEqual(['lg-eng', 'lg-spa']);
    expect((await run({ 'filter[section_id][not_in]': [1, 2, 3] })).read?.sql).toContain('`section_id` NOT IN (?,?,?)');
    expect((await run({ 'filter[lang][in]': ['lg-eng|lg-spa'] })).read?.sql).toContain('`lang` IN (?,?)'); // the URL form
    const ambiguous = await run({ 'filter[code][in]': ['a|b', 'c'] });
    expect(ambiguous.result.status).toBe(400);
    expect(ambiguous.result.problem?.detail).toContain('contains "|"');
    // Any other operator keeps one condition per element, as repeated URL keys do.
    expect((await run({ 'filter[title][like]': ['%a%', '%b%'] })).read?.sql).toContain('`title` LIKE ? AND `title` LIKE ?');
  });

  // RDA-478: `curl -I` is the documented caching check, and it got a 405 from every data route.
  test.each(['/health', `/${MOCK_DB}/tables`, `/${MOCK_DB}/tables/interview/records?limit=2`, '/openapi.yaml', `/${MOCK_DB}/tables/nope/records`])('HEAD %s answers its GET without the body', async (path) => {
    const send = (method: string) => handler(new Request(`http://localhost${path}`, { method, headers: { 'x-forwarded-for': '198.18.57.1' } }));
    const [got, head] = [await send('GET'), await send('HEAD')];
    expect(head.status).toBe(got.status);
    for (const name of ['content-type', 'cache-control', 'link', 'vary', ...(path === '/health' ? [] : ['etag'])]) {
      expect([name, head.headers.get(name)]).toEqual([name, got.headers.get(name)]);
    }
    const length = (await got.arrayBuffer()).byteLength;
    if (path !== '/health') expect(Number(head.headers.get('content-length'))).toBe(length);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  // RDA-479: mcp.md documents the list this way; the tool returned every table's whole column array.
  test('get_schema: a list of tables counts columns, one table describes them', async () => {
    const call = async (args: Record<string, unknown>) => JSON.parse((await handleToolCall('get_schema', args)).content[0].text);
    const list = (await call({})) as Record<string, unknown>[];
    expect(list.length).toBeGreaterThan(1);
    expect(list).toEqual((await get(`/${MOCK_DB}/tables`)).body.data);
    for (const entry of list) expect(Object.keys(entry).sort()).toEqual(['column_count', 'name', 'row_count']);
    const table = await call({ table: 'interview' });
    expect(Object.keys(table).sort()).toEqual(['columns', 'name', 'row_count']);
    for (const column of table.columns) expect(Object.keys(column).sort()).toEqual(['fulltext', 'name', 'type']);
  });

  test('invalid filter operator is a 400 problem', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records?filter%5Bcode%5D%5Blke%5D=x`);
    expect(res.status).toBe(400);
    expect(body.title).toBe('Validation Error');
  });

  test('invalid limit is a 400 problem with pointer', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records?limit=99999`);
    expect(res.status).toBe(400);
    expect(body.errors[0].pointer).toBe('limit');
  });

  test('GET record returns all language variants with meta', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records/1`);
    expect(res.status).toBe(200);
    expect(body.data.length).toBe(2);
    expect(body.meta).toEqual({ section_id: 1, languages: ['lg-eng', 'lg-spa'] });
  });

  test('GET record with lang narrows to one variant and sets Content-Language', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records/1?lang=lg-spa`);
    expect(res.status).toBe(200);
    expect(body.data.length).toBe(1);
    expect(body.data[0].title).toBe('Entrevista con María');
    expect(res.headers.get('Content-Language')).toBe('lg-spa');
  });

  test('GET record 404s for missing id or missing lang variant', async () => {
    expect((await get(`/${MOCK_DB}/tables/interview/records/999`)).res.status).toBe(404);
    expect((await get(`/${MOCK_DB}/tables/interview/records/2?lang=lg-cat`)).res.status).toBe(404);
  });

  test('GET record rejects lang on tables without lang column', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/ts_themes/records/1?lang=lg-eng`);
    expect(res.status).toBe(400);
    expect(body.detail).toContain('lang');
  });

  test('GET record rejects non-numeric id', async () => {
    const { res } = await get(`/${MOCK_DB}/tables/interview/records/abc`);
    expect(res.status).toBe(400);
  });

  test('fields selection keeps lang for variant identification', async () => {
    sqlLog.length = 0;
    const { res } = await get(`/${MOCK_DB}/tables/interview/records/1?fields=code,title`);
    expect(res.status).toBe(200);
    const dataQuery = sqlLog.find(q => q.sql.includes('SELECT `code`'));
    expect(dataQuery!.sql).toContain('`lang`');
  });

  test('fields keeps lang on the list too: REST, /batch and MCP (RDA-821)', async () => {
    const selected = async (run: () => Promise<unknown>) => {
      sqlLog.length = 0;
      await run();
      return sqlLog.some(q => /SELECT `code`, `lang` FROM `interview`/.test(q.sql));
    };
    expect(await selected(() => get(`/${MOCK_DB}/tables/interview/records?fields=code`))).toBe(true);
    expect(await selected(() => handleToolCall('search_records', { table: 'interview', fields: 'code' }))).toBe(true);
    const queries = [{ id: 'a', path: `/${MOCK_DB}/tables/interview/records`, params: { fields: 'code' } }];
    const batch = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ queries }) };
    expect(await selected(() => handleBatch(new Request('http://localhost/batch', batch)))).toBe(true);
    // A table without languages gets what was asked for, nothing more.
    sqlLog.length = 0;
    expect((await get(`/${MOCK_DB}/tables/ts_themes/records?fields=term`)).res.status).toBe(200);
    expect(sqlLog.some(q => q.sql.includes('`lang`'))).toBe(false);
  });

  test('fulltext search returns relevance and fragments', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/search?q=guerra&count=true`);
    expect(res.status).toBe(200);
    expect(body.data[0].relevance).toBe(1.5);
    expect(body.data[0].fragments[0].text).toContain('<mark>guerra</mark>');
    expect(body.pagination.total).toBe(1);
  });

  test('fulltext search with lang binds one language in both the hits and the count', async () => {
    sqlLog.length = 0;
    const { res } = await get(`/${MOCK_DB}/tables/interview/search?q=guerra&lang=lg-spa&count=true`);
    expect(res.status).toBe(200);
    const matches = sqlLog.filter(q => q.sql.includes('MATCH('));
    expect(matches.length).toBe(2);
    for (const q of matches) {
      expect(q.sql).toContain('AND `lang` = ?');
      expect(q.params).toContain('lg-spa');
    }
  });

  test('fulltext search with lang on a table without a lang column is a 400', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/ts_themes/search?q=x&column=term&lang=lg-spa`);
    expect(res.status).toBe(400);
    expect(body.detail).toContain('no "lang" column');
  });

  test('fulltext search requires q', async () => {
    const { res } = await get(`/${MOCK_DB}/tables/interview/search`);
    expect(res.status).toBe(400);
  });

  test('fulltext search on a missing column is a 400, not a 500', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/search?q=x&column=nope`);
    expect(res.status).toBe(400);
    expect(body.detail).toContain('Unknown column');
  });

  test('text fragments on a missing column is a 400', async () => {
    const { res } = await get(`/${MOCK_DB}/tables/interview/records/1/fragments?terms=x&column=nope`);
    expect(res.status).toBe(400);
  });

  test('text fragments include page references', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records/1/fragments?terms=guerra&max_occurrences=5`);
    expect(res.status).toBe(200);
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.data[0].text).toContain('<mark>guerra</mark>');
    expect(body.data[0].page).toBe(1);
    expect(body.meta).toEqual({ section_id: 1, terms: 'guerra' });
  });

  test('av fragments on an interview search EVERY tape it relates to, each fragment with its own media', async () => {
    // Interview 1 → tapes 84, 85 (ids that are not the interview's): 84 says guerra once, 85 twice.
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records/1/av-fragments?terms=guerra&max_occurrences=5`);
    expect(res.status).toBe(200);
    expect(body.data).toHaveLength(3);
    for (const fragment of body.data) expect(fragment.transcription).toContain('<mark>guerra</mark>');
    const videos = body.data.map((f: { media: { video_url: string } }) => f.media.video_url.split('?')[0]);
    expect(videos).toEqual([
      '/dedalo/media/av/404/rsc35_rsc167_84.mp4',
      `${config.MEDIA_BASE_URL}/v85.mp4`,
      `${config.MEDIA_BASE_URL}/v85.mp4`,
    ]);
    expect(body.data[0].media.image_url).toBe('/dedalo/media/av/posterframe/rsc35_rsc167_84.jpg');
    // a bare file name has no quality folder to derive a posterframe from
    expect(body.data[1].media.image_url).toBe('');
    expect(body.data[1].media.subtitles_url).toBe('');
  });

  test('av fragments on an interview read its tapes in the interview’s language; a tape not published in it is skipped', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records/1/av-fragments?terms=castellano&lang=lg-spa`);
    expect(res.status).toBe(200);
    // Tape 85's lg-eng text says castellano too: only tape 84's lg-spa row may answer.
    expect(body.data).toHaveLength(1);
    expect(body.data[0].transcription).toContain('<mark>castellano</mark>');
    expect(body.data[0].media.video_url.split('?')[0]).toBe('/dedalo/media/av/404/rsc35_rsc167_84.mp4');
  });

  test('av fragments on an interview cap max_occurrences per term across ALL its tapes, not per tape', async () => {
    // guerra: once in tape 84, twice in tape 85 — a per-tape cap of 2 would answer 3.
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records/1/av-fragments?terms=guerra&max_occurrences=2`);
    expect(res.status).toBe(200);
    expect(body.data).toHaveLength(2);
  });

  test('av fragments on the audiovisual table read that record: stored paths as is, subtitles windowed', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/${avSchema.mediaTable}/records/84/av-fragments?terms=guerra&max_characters=10`);
    expect(res.status).toBe(200);
    expect(body.data).toHaveLength(1);
    const { media } = body.data[0];
    // Never `/dedalo/media//dedalo/media/…`: a stored path is not prefixed again.
    expect(media.video_url).toBe(`/dedalo/media/av/404/rsc35_rsc167_84.mp4?vbegin=${media.tc_in}&vend=${media.tc_out}`);
    expect(media.subtitles_url).toBe(
      `/dedalo/publication/server_api/v1/subtitles/?section_id=84&lang=lg-eng&tc_in=${media.tc_in}&tc_out=${media.tc_out}`,
    );
    expect(media.tc_in).toBeGreaterThanOrEqual(10);
  });

  test('av fragments carry the estimated window of each excerpt (TODO-105)', async () => {
    // Marks at 0 s and 10 s; 'guerra' occurs once per stretch. A 10-char excerpt
    // around each hit maps to its own second, not to 0–0 and not to the whole stretch.
    // Stretch 1 speaks 37 characters in 10 s (the [page-n-1] mark is silent): hit 1's excerpt
    // spans spoken chars 12–28 → 3.2–7.6 s; hit 2 follows the last mark, extrapolated at the
    // same rate: 7–23 chars after it → 11.9–16.2 s. Floored/ceiled outward.
    const PROBE = [[3, 8], [11, 17]];
    const { body } = await get(
      `/${MOCK_DB}/tables/${avSchema.mediaTable}/records/85/av-fragments?terms=guerra&max_occurrences=5&max_characters=10`,
    );
    expect(body.data.map((f: { media: { tc_in: number; tc_out: number } }) => [f.media.tc_in, f.media.tc_out])).toEqual(PROBE);
    expect(body.data[0].media.video_url).toEndWith(`?vbegin=${PROBE[0][0]}&vend=${PROBE[0][1]}`);
  });

  test('av fragments on a table with neither the AV relation nor a transcription → 501 av-not-configured', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/ts_themes/records/1/av-fragments?terms=guerra`);
    expect(res.status).toBe(501);
    expect(body.type).toBe('https://dedalo.dev/api/problems/av-not-configured');
  });

  test('fragments 404 for missing record', async () => {
    const { res } = await get(`/${MOCK_DB}/tables/interview/records/999/fragments?terms=x`);
    expect(res.status).toBe(404);
  });

  test('av-indexation-fragment resolves a locator on the AUDIOVISUAL record', async () => {
    const { res, body } = await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84&tc_in=10&tc_out=20`);
    expect(res.status).toBe(200);
    expect(body.data.media).toEqual({
      video_url: '/dedalo/media/av/404/rsc35_rsc167_84.mp4?vbegin=10&vend=20',
      image_url: '/dedalo/media/av/posterframe/rsc35_rsc167_84.jpg',
      subtitles_url: '/dedalo/publication/server_api/v1/subtitles/?section_id=84&lang=lg-eng&tc_in=10&tc_out=20',
      tc_in: 10,
      tc_out: 20,
    });
    // The interview holding tape 84 (interview 1), its informants in relation order.
    expect(body.data.speakers).toEqual([
      { name: 'María García', role: 'informant' },
      { name: 'Juan Pérez', role: 'informant' },
    ]);
    // The point of the endpoint: the words spoken in THIS window, not the whole transcription.
    // Asserting only the status and the media URL is how the extraction bug below stayed hidden.
    expect(body.data.transcription).toBe('guerra talk here');
  });

  test('av-indexation-fragment without a window cuts the tag between its index marks, the window from the TC marks around it', async () => {
    const { res, body } = await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84&section_tipo=rsc167&component_tipo=rsc36&tag_id=3`);
    expect(res.status).toBe(200);
    expect(body.data.transcription).toBe('guerra talk here');
    expect(body.data.locator).toEqual({ section_id: 84, section_tipo: 'rsc167', component_tipo: 'rsc36', tag_id: 3, tc_in: 10, tc_out: 20 });
    expect(body.data.media.video_url).toEndWith('?vbegin=10&vend=20');
  });

  test('av-indexation-fragment: a tag the transcription does not carry is a 404', async () => {
    const { res, body } = await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84&component_tipo=rsc36&tag_id=33`);
    expect(res.status).toBe(404);
    expect(body.detail).toContain('Tag 33');
  });

  test('av-indexation-fragment reads the asked language row; a missing record is a 404', async () => {
    const { body } = await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84&lang=lg-spa`);
    expect(body.data.transcription).toBe('texto en castellano');
    expect(body.data.media.subtitles_url).toBe('');
    expect(body.data.speakers.map((s: { name: string }) => s.name)).toEqual(['María García']);
    expect((await get(`/${MOCK_DB}/av-indexation-fragment?section_id=999`)).res.status).toBe(404);
  });

  // Regression. The transcription is '[TC_00:00:00.000_TC] hello [TC_00:00:10.000_TC] guerra talk here [TC_00:00:20.000_TC] tail'
  // (plus tag 3's index marks, which take no time).
  // The old scan closed its window only when the start marker was not at index 0, so:
  //   - the 0–10 window never closed and returned the ENTIRE transcription;
  //   - every later window used one marker as both start and end, so the slice held nothing but
  //     the marker, and the caller got an EMPTY STRING back.
  // Each case below fails against that code.
  test.each([
    [0, 10, 'hello'],
    [10, 20, 'guerra talk here'],
    [20, 30, 'tail'],
  ])('av-indexation-fragment cuts the %i-%i window to exactly its passage', async (tcIn, tcOut, expected) => {
    const { res, body } = await get(
      `/${MOCK_DB}/av-indexation-fragment?section_id=84&tc_in=${tcIn}&tc_out=${tcOut}`,
    );

    expect(res.status).toBe(200);
    expect(body.data.transcription).toBe(expected);
  });

  test('av-indexation-fragment spans every segment the window overlaps', async () => {
    // A window straddling two segments must return both — overlap, not containment.
    const { res, body } = await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84&tc_in=5&tc_out=15`);

    expect(res.status).toBe(200);
    expect(body.data.transcription).toBe('hello guerra talk here');
  });

  test('av-indexation-fragment serves the whole transcription when the locator carries neither window nor tag', async () => {
    const { res, body } = await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84`);

    expect(res.status).toBe(200);
    expect(body.data.transcription).toBe('hello guerra talk here tail');
    expect(body.data.media.video_url).toEndWith('?vbegin=0&vend=0');
  });

  test('av-indexation-fragment returns the indexed terms for a tagged locator', async () => {
    // Regression: the terms UNION filtered on t.indexation without projecting it, so
    // the query always errored and the service's catch returned an empty list. Terms
    // were silently ALWAYS empty; the endpoint looked healthy.
    const { res, body } = await get(
      `/${MOCK_DB}/av-indexation-fragment?section_id=84&component_tipo=rsc36&tag_id=3&tc_in=10&tc_out=20`,
    );

    expect(res.status).toBe(200);
    // Exactly {term_id, term}: the indexation the lookup reads to match is not echoed.
    expect(body.data.terms).toEqual([
      { term_id: 'ts_themes_1', term: 'guerra civil' },
      { term_id: 'ts_onomastic_5', term: 'María García' },
      { term_id: 'ts_tipo_9', term: 'other section' },
    ]);
  });

  test('resolve_inverse_relations=true expands dd_relations rows', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records/1?lang=lg-eng&resolve_inverse_relations=true`);
    expect(res.status).toBe(200);
    const ddRelations = body.data[0].dd_relations;
    expect(Array.isArray(ddRelations)).toBe(true);
    expect(ddRelations[0].section_id).toBe(2);
  });

  test('batch executes data queries through the same routes', async () => {
    const { executeBatch } = await import('../src/services/batch.service');
    const result = await executeBatch({
      queries: [
        { id: 'tables', path: `/${MOCK_DB}/tables` },
        { id: 'records', path: `/${MOCK_DB}/tables/interview/records`, params: { limit: 1, 'filter[lang]': 'lg-eng' } },
        { id: 'missing', path: `/${MOCK_DB}/tables/nope` },
      ],
    });
    const byId = Object.fromEntries(result.results.map(r => [r.id, r]));
    expect(byId.tables.status).toBe(200);
    expect(byId.records.status).toBe(200);
    expect((byId.records.data as any).pagination.limit).toBe(1);
    expect(byId.missing.status).toBe(404);
  });
});

describe('routeRequest (mocked DB)', () => {
  const BASE = `http://localhost:3100${config.BASE_PATH}`;

  test('strips BASE_PATH before matching', async () => {
    const res = await routeRequest(new Request(`${BASE}/databases`));
    expect(res.status).toBe(200);
  });

  test('serves the root index for the bare base path', async () => {
    const res = await routeRequest(new Request(`${BASE}/`));
    expect(res.status).toBe(200);
  });

  test('favicon returns 204', async () => {
    const res = await routeRequest(new Request(`${BASE}/favicon.ico`));
    expect(res.status).toBe(204);
  });

  test('docs asset prefixes are routed to asset handlers', async () => {
    const res = await routeRequest(new Request(`${BASE}/docs/swagger/swagger-ui.css`));
    expect(res.status).toBe(200);
  });

  test('unknown route throws NotFoundError', async () => {
    expect(routeRequest(new Request(`${BASE}/nope`))).rejects.toThrow('Route not found');
  });
});

describe('POST /batch route (mocked DB)', () => {
  const post = (body: string, contentType = 'application/json') =>
    handleBatch(new Request('http://localhost/batch', {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body,
    }));

  test('rejects wrong content type', async () => {
    expect(post('{}', 'text/plain')).rejects.toThrow('Content-Type');
  });

  test('rejects invalid JSON body', async () => {
    expect(post('{not json')).rejects.toThrow('valid JSON');
  });

  test('executes a valid batch', async () => {
    const res = await post(JSON.stringify({
      queries: [{ id: 'a', path: `/${MOCK_DB}/tables`, params: {} }],
    }));
    expect(res.status).toBe(200);
    const body = await res.json() as { results: Array<{ id: string; status: number }> };
    expect(body.results[0]).toMatchObject({ id: 'a', status: 200 });
  });
});

describe('resolve relations (mocked DB)', () => {
  test('forward resolution replaces id arrays with rows', async () => {
    const rows = [{ section_id: 9, image: '[2]' }] as Record<string, unknown>[];
    const resolved = await resolveRelations(MOCK_DB, rows, '{"image":"interview"}', []);
    const image = resolved[0].image as Array<{ section_id: number }>;
    expect(Array.isArray(image)).toBe(true);
    expect(image[0].section_id).toBe(2);
  });

  test('resolves locator-style arrays with section_id objects', async () => {
    const rows = [{ rel: [{ section_id: 1 }] }] as Record<string, unknown>[];
    const resolved = await resolveRelations(MOCK_DB, rows, '{"rel":"interview"}', []);
    expect((resolved[0].rel as unknown[]).length).toBeGreaterThan(0);
  });

  test('auto target resolves table/section_id objects', async () => {
    const rows = [{ link: '{"table":"interview","section_id":1}' }] as Record<string, unknown>[];
    const resolved = await resolveRelations(MOCK_DB, rows, '{"link":"auto"}', []);
    expect(Array.isArray(resolved[0].link)).toBe(true);
  });

  test('non-array cell values are left untouched', async () => {
    const rows = [{ image: 'plain-string.jpg' }] as Record<string, unknown>[];
    const resolved = await resolveRelations(MOCK_DB, rows, '{"image":"interview"}', []);
    expect(resolved[0].image).toBe('plain-string.jpg');
  });

  test('deep dot-notation keys resolve nested columns', async () => {
    const rows = [{ eventos: '[1]' }] as Record<string, unknown>[];
    const resolved = await resolveRelations(MOCK_DB, rows, '{"eventos":"interview","eventos.image":"interview"}', []);
    expect(Array.isArray(resolved[0].eventos)).toBe(true);
  });

  test('inverse resolution with explicit map', async () => {
    const rows = [{ dd_relations: '[{"section_tipo":"rsc170","section_id":2}]' }] as Record<string, unknown>[];
    const resolved = await resolveInverseRelations(MOCK_DB, rows, '{"rsc170":"interview"}');
    const dd = resolved[0].dd_relations as Array<{ section_id: number }>;
    expect(dd[0].section_id).toBe(2);
  });

  test('inverse resolution skips unknown section_tipo', async () => {
    const rows = [{ dd_relations: '[{"section_tipo":"zzz","section_id":2}]' }] as Record<string, unknown>[];
    const resolved = await resolveInverseRelations(MOCK_DB, rows, '{"rsc170":"interview"}');
    expect(resolved[0].dd_relations).toEqual([]);
  });
});

describe('MCP server', () => {
  test('handleMcpRequest answers a JSON-RPC initialize', async () => {
    const { handleMcpRequest } = await import('../src/mcp/server');
    const res = await handleMcpRequest(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    }));
    expect(res.status).toBeLessThan(500);
  });
});

describe('MCP tools (mocked DB)', () => {
  const text = (result: { content: Array<{ text: string }> }) => result.content[0].text;
  const parsed = (result: { content: Array<{ text: string }> }) => JSON.parse(text(result));

  test('list_databases', async () => {
    const result = await handleToolCall('list_databases', {});
    expect(parsed(result).databases).toEqual(dbNames);
  });

  test('get_schema for all tables and one table', async () => {
    const all = parsed(await handleToolCall('get_schema', { db: MOCK_DB }));
    expect(all.map((t: { name: string }) => t.name)).toContain('interview');

    const one = parsed(await handleToolCall('get_schema', { db: MOCK_DB, table: 'interview' }));
    expect(one.name).toBe('interview');
  });

  test('search_records with structured filters and sort', async () => {
    const result = parsed(await handleToolCall('search_records', {
      db: MOCK_DB,
      table: 'interview',
      filters: [{ field: 'code', op: 'like', value: 'OH-%' }],
      sort: '-section_id',
      limit: 2,
      count: true,
    }));
    expect(result.data.length).toBe(2);
    expect(result.total).toBe(3);
  });

  test('get_record returns language variants', async () => {
    const result = parsed(await handleToolCall('get_record', { db: MOCK_DB, table: 'interview', section_id: 1 }));
    expect(result.data.length).toBe(2);
    expect(result.languages).toEqual(['lg-eng', 'lg-spa']);
  });

  test('count_records with filters and with fulltext q', async () => {
    const filtered = parsed(await handleToolCall('count_records', {
      db: MOCK_DB, table: 'interview', filters: [{ field: 'lang', value: 'lg-eng' }],
    }));
    expect(filtered.total).toBe(3);

    const fulltext = parsed(await handleToolCall('count_records', { db: MOCK_DB, table: 'interview', q: 'guerra' }));
    expect(fulltext.total).toBe(1);
  });

  test('fulltext_search and fragment tools', async () => {
    const search = parsed(await handleToolCall('fulltext_search', { db: MOCK_DB, table: 'interview', q: 'guerra' }));
    expect(search.data[0].fragments.length).toBeGreaterThan(0);

    const fragments = parsed(await handleToolCall('get_text_fragment', {
      db: MOCK_DB, table: 'interview', section_id: 1, terms: 'guerra', max_occurrences: 3,
    }));
    expect(fragments.data[0].text).toContain('<mark>');

    const av = parsed(await handleToolCall('get_av_fragment', {
      db: MOCK_DB, section_id: 1, terms: 'guerra',
    }));
    expect(av.data[0].media).toBeTruthy();

    const locator = parsed(await handleToolCall('get_av_indexation_fragment', {
      db: MOCK_DB, section_id: 84, tc_in: 10, tc_out: 25,
    }));
    expect(locator.data.transcription).toContain('guerra talk here');
  });

  test('errors surface as text content, not exceptions', async () => {
    const unknownTool = await handleToolCall('does_not_exist', {});
    expect(text(unknownTool)).toContain('Unknown tool');

    const badFilter = await handleToolCall('search_records', {
      db: MOCK_DB, table: 'interview', filters: [{ field: 'code', op: 'like' }],
    });
    expect(text(badFilter)).toContain('Error:');

    const badDb = await handleToolCall('get_schema', { db: 'nope' });
    expect(text(badDb)).toContain('Unknown database');
  });
});

describe('inverse relation resolution (bounds and malformed data)', () => {
  // The file's stated contract is that resolution is DECORATION: a cell it cannot resolve is
  // left as-is and the request still succeeds. One JSON.parse sat outside that guard, so a
  // single unparseable element in a dd_relations array threw out of the whole REQUEST (500) —
  // the one thing the contract promises never to happen. Needs malformed published data to hit.
  test('a malformed locator is skipped, not fatal to the request', async () => {
    const rows = [
      {
        section_id: 9,
        dd_relations: '["{{{ not json at all", {"section_tipo":"rsc170","section_id":2}]',
      },
    ] as Record<string, unknown>[];

    const resolved = await resolveInverseRelations(MOCK_DB, rows, true);

    // It survived, AND the well-formed locator beside the broken one still resolved.
    const ddRelations = resolved[0].dd_relations as Array<Record<string, unknown>>;
    expect(Array.isArray(ddRelations)).toBe(true);
    expect(ddRelations.length).toBe(1);
    expect(ddRelations[0].section_id).toBe(2);
  });

  /** Resolve rows whose dd_relations hold `cells`, over a seam where rsc170 → interview has every id. */
  async function inverse(cells: { section_tipo: string; section_id: number }[][]) {
    const reads: unknown[][] = [];
    const columns = ['section_id', 'title'];
    invalidateSchemaCache();
    __setTestDbExecute(async (_db, sql, params) => {
      if (sql.includes('INFORMATION_SCHEMA')) return columns.map(COLUMN_NAME => ({ COLUMN_NAME, DATA_TYPE: 'varchar' }));
      reads.push(params);
      return [...params].map(Number).sort((a, b) => a - b).map(section_id => ({ section_id, title: `t${section_id}` }));
    });
    const notices: ResolveNotice[] = [];
    try {
      const rows = cells.map((cell, i) => ({ section_id: i, dd_relations: JSON.stringify(cell) }));
      const spent: { statements: number | null } = { statements: null };
      const resolved = await withRequestBudget(async () => {
        const out = await resolveInverseRelations(MOCK_DB, rows, '{"rsc170":"interview"}', undefined, notices);
        spent.statements = currentBudgetSpent();
        return out;
      });
      const ids = resolved.map(row => (row.dd_relations as DbRow[]).map(related => Number(related.section_id)));
      return { ids, reads, notices, statements: spent.statements as number };
    } finally {
      __setTestDbExecute(mockDbExecute);
      invalidateSchemaCache();
    }
  }
  const mapped = (section_id: number) => ({ section_tipo: 'rsc170', section_id });

  test('RDA-476: a page is read per table in batches of ids, not one statement per locator', async () => {
    const page = Array.from({ length: 100 }, (_, row) => [mapped(row * 3 + 3), mapped(row * 3 + 1), mapped(row * 3 + 2)]);
    const { ids, reads, statements } = await inverse(page);
    expect(ids[0]).toEqual([3, 1, 2]); // stored order, not the database's
    expect(ids[99]).toEqual([300, 298, 299]);
    expect(reads.length).toBeLessThanOrEqual(2 * 6); // 300 ids / 50, each read probed
    expect(statements).toBeLessThan(20); // was 600: over the 500 of one request
  });

  test('RDA-558: unmapped and repeated locators do not use up the cap of a cell', async () => {
    const unmapped = Array.from({ length: 60 }, (_, i) => ({ section_tipo: 'zzunmapped1', section_id: i + 1 }));
    const { ids, notices } = await inverse([[...unmapped, mapped(7)], [mapped(5), mapped(4), mapped(5)]]);
    expect(ids).toEqual([[7], [5, 4]]);
    expect(notices).toEqual([]);
  });

  test('a cell is capped at MAX_RESOLVE_ROWS mapped records, and the cut is reported once', async () => {
    const long = Array.from({ length: MAX_RESOLVE_ROWS + 25 }, (_, i) => mapped(i + 1));
    const { ids, notices } = await inverse([long, long, [mapped(1)]]);
    expect(ids.map(cell => cell.length)).toEqual([MAX_RESOLVE_ROWS, MAX_RESOLVE_ROWS, 1]);
    expect(notices).toEqual([expect.objectContaining({ code: 'resolve.inverse_truncated', records: 2, omitted: 50 })]);
  });
});

describe('unknown columns are a client error (400), not a server error (500)', () => {
  // A typo in sort/fields/filter used to reach MariaDB, come back as an "unknown column"
  // driver error, and be served as 500 Internal Server Error — the server blaming itself for
  // the client's typo. http_semantics.md has always documented these as 400 validation errors.
  // Verified against the real published DB before the fix: all three answered 500.
  test.each([
    ['sort', '?sort=does_not_exist'],
    ['fields', '?fields=does_not_exist'],
    ['filter', '?filter[does_not_exist][eq]=1'],
  ])('an unknown %s column is rejected with 400 and names the column', async (_kind, query) => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records${query}`);

    expect(res.status).toBe(400);
    expect(body.detail).toContain('does_not_exist');
  });

  test('an unknown fields column on a single record is also 400', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records/1?fields=does_not_exist`);

    expect(res.status).toBe(400);
    expect(body.detail).toContain('does_not_exist');
  });

  test('real columns still pass', async () => {
    const { res } = await get(`/${MOCK_DB}/tables/interview/records?sort=-section_id&fields=section_id,title`);
    expect(res.status).toBe(200);
  });
});

describe('a publication without publication_schema is the client’s problem, not a 500', () => {
  // A database published before the engine wrote publication_schema (2026-11-24) has none, so
  // `resolve_inverse_relations=true` on it hits MariaDB errno 1146. Unmapped, that reached the error handler as a 500.
  // Step past the 30 s schema cache so a map cached by earlier tests cannot answer instead.
  afterEach(() => {
    schemaRefusal = null;
    setSystemTime();
  });

  test('errno 1146 → 400 problem+json naming the table', async () => {
    setSystemTime(new Date(Date.now() + 120_000));
    schemaRefusal = Object.assign(new Error("Table 'x.publication_schema' doesn't exist"), { errno: 1146 });
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/records/1?resolve_inverse_relations=true`);
    expect(res.status).toBe(400);
    expect(body.detail).toContain('publication_schema table not found');
  });

  test('any other failure is rethrown untouched (still a 500)', async () => {
    setSystemTime(new Date(Date.now() + 240_000));
    schemaRefusal = new Error('MariaDB server has gone away');
    const { res } = await get(`/${MOCK_DB}/tables/interview/records/1?resolve_inverse_relations=true`);
    expect(res.status).toBe(500);
  });
});

describe('a publication without the AV shape is the operator’s 501, never a 400 blaming a column', () => {
  // The schema cache holds what each switch makes the mock answer: cleared on both sides.
  afterEach(() => {
    Object.assign(av, { hidden: false, noTranscription: false, interviewHidden: false });
    avTableRefusal = null;
    invalidateSchemaCache();
  });
  const notConfigured = (res: Response, body: any) => {
    expect(res.status).toBe(501);
    expect(body.type).toBe('https://dedalo.dev/api/problems/av-not-configured');
    expect(body.detail).toContain('AV fragments are not configured on this database');
    expect(body.detail).toContain('AV_MEDIA_TABLE');
    expect(body.media_table).toBe(avSchema.mediaTable);
  };

  test('no media table: both endpoints → 501', async () => {
    invalidateSchemaCache();
    av.hidden = true;
    const fragments = await get(`/${MOCK_DB}/tables/interview/records/1/av-fragments?terms=guerra`);
    notConfigured(fragments.res, fragments.body);
    const indexation = await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84`);
    notConfigured(indexation.res, indexation.body);
  });

  test('a media table without the transcription column → 501', async () => {
    invalidateSchemaCache();
    av.noTranscription = true;
    const { res, body } = await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84`);
    notConfigured(res, body);
  });

  test('more speakers than one relation resolves: the first are listed and the cut is said (RDA-803)', async () => {
    const interview = interviewRows[0];
    const saved = interview.informant;
    interview.informant = JSON.stringify(['7', '8', ...Array.from({ length: 58 }, (_, i) => String(100 + i))]);
    try {
      const query = 'section_id=84&component_tipo=rsc36&tag_id=3&lang=lg-eng';
      const { body } = await get(`/${MOCK_DB}/av-indexation-fragment?${query}`);
      expect(body.data.speakers.length).toBe(2);
      expect(body.notices).toEqual([expect.objectContaining({ code: 'resolve.truncated', column: 'speakers', records: 1, omitted: 10 })]);
    } finally {
      interview.informant = saved;
    }
  });

  test('an unpublished interview table is not an error: the fragment without speakers', async () => {
    invalidateSchemaCache();
    av.interviewHidden = true;
    const { res, body } = await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84&tc_in=10&tc_out=20`);
    expect(res.status).toBe(200);
    expect(body.data.transcription).toBe('guerra talk here');
    expect(body.data.speakers).toEqual([]);
  });

  test('any other failure is still a 500', async () => {
    avTableRefusal = new Error('MariaDB server has gone away');
    const { res } = await get(`/${MOCK_DB}/tables/${avSchema.mediaTable}/records/84/av-fragments?terms=guerra&max_characters=10`);
    expect(res.status).toBe(500);
  });
});

// RDA-574: one process-wide list serves several databases, each with its own thesauri.
test('AV_THESAURUS_TABLES: a listed table this database lacks does not empty the terms of the others', async () => {
  const schema = avSchema as { thesaurusTables: string[] | null };
  const saved = schema.thesaurusTables;
  schema.thesaurusTables = [THESAURUS, 'zz_other_museum'];
  try {
    sqlLog.length = 0;
    await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84&component_tipo=rsc36&tag_id=3`);
    const union = sqlLog.find(q => q.sql.includes('JSON_TABLE('));
    expect(union?.sql).toContain(`FROM \`${THESAURUS}\``);
    expect(union?.sql).not.toContain('zz_other_museum');
  } finally {
    schema.thesaurusTables = saved;
  }
});

describe('thesaurus tables are discovered when AV_THESAURUS_TABLES is unset', () => {
  test('every published table with term_id, term and indexation, whatever its name', async () => {
    const { listTables } = await import('../src/services/schema.service');
    const { thesaurusTablesOf } = await import('../src/services/av-indexation.service');
    // ts_themes has term_id/term but no indexation: not a thesaurus of this shape.
    expect(thesaurusTablesOf(await listTables(MOCK_DB))).toEqual([THESAURUS]);
  });

  test('the terms statement reads exactly those tables (or the configured list)', async () => {
    sqlLog.length = 0;
    await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84&component_tipo=rsc36&tag_id=3`);
    const terms = sqlLog.find(entry => entry.sql.includes('JSON_TABLE'));
    const read = [...(terms?.sql ?? '').matchAll(/AS term_lang FROM `(\w+)`/g)].map(match => match[1]);
    expect(read).toEqual(avSchema.thesaurusTables ?? [THESAURUS]);
    // RCY-266: the terms are asked for in the language of the transcription served.
    expect(terms?.sql).toContain('t.term_lang = ?');
    expect(terms?.params[0]).toBe('lg-eng');
  });
});

describe('a missing FULLTEXT index is the client’s problem, not a 500', () => {
  // MariaDB answers a MATCH on an unindexed column with errno 1191. Left unmapped it reaches
  // the error handler as an unknown driver failure — a 500 blaming the server for a column the
  // caller chose. search.service maps it to a ValidationError naming the column, and these are
  // the only paths that exercise that mapping (the fixture table declares the index).
  afterEach(() => {
    fulltextRefusal = null;
  });

  test('the search statement (errno 1191) becomes a ValidationError naming the column', async () => {
    const { ValidationError } = await import('../src/errors');
    const { fulltextSearch } = await import('../src/services/search.service');
    fulltextRefusal = Object.assign(new Error('ER_FT_MATCHING_KEY_NOT_FOUND'), { errno: 1191 });

    const failed = fulltextSearch(MOCK_DB, 'interview', { q: 'guerra', column: 'title', limit: 5, offset: 0 });

    await expect(failed).rejects.toThrow(ValidationError);
    await expect(failed).rejects.toThrow('Column "title" has no FULLTEXT index');
  });

  test('the count statement maps the mysql2-era string code the same way', async () => {
    const { ValidationError } = await import('../src/errors');
    const { fulltextSearch } = await import('../src/services/search.service');
    fulltextRefusal = Object.assign(new Error('ER_FT_MATCHING_KEY_NOT_FOUND'), {
      code: 'ER_FT_MATCHING_KEY_NOT_FOUND',
    });

    const failed = fulltextSearch(MOCK_DB, 'interview', {
      q: 'guerra',
      column: 'title',
      limit: 0,
      offset: 0,
      withTotal: true,
    });

    await expect(failed).rejects.toThrow(ValidationError);
    await expect(failed).rejects.toThrow('Column "title" has no FULLTEXT index');
  });

  test('any other failure is rethrown untouched — never dressed up as a client error', async () => {
    const { fulltextSearch } = await import('../src/services/search.service');
    fulltextRefusal = new Error('MariaDB server has gone away');

    await expect(
      fulltextSearch(MOCK_DB, 'interview', { q: 'guerra', column: 'title', limit: 5, offset: 0 }),
    ).rejects.toThrow('MariaDB server has gone away');
  });
});

describe('a lang on a lang-less table is a 400 at every door (RCX-270)', () => {
  afterEach(() => {
    fulltextRefusal = null;
  });

  test('the REST list refuses ?lang= on a table without a lang column', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/ts_themes/records?lang=lg-eng`);
    expect(res.status).toBe(400);
    expect(body.detail).toContain('"lang"');
  });

  test.each(['search_records', 'count_records'])('MCP %s refuses lang there with the validation text', async (tool) => {
    const result = await handleToolCall(tool, { db: MOCK_DB, table: 'ts_themes', lang: 'lg-eng' });
    const message = result.content[0].text;
    expect(message).toContain('has no "lang" column');
    expect(message).not.toContain('where clause');
  });

  // The MCP door now follows handleError's disclosure rule: a driver message can carry SQL
  // text, schema names or connection details, so a non-ApiError is a constant sentence.
  test('MCP never echoes a driver message to the caller', async () => {
    fulltextRefusal = new Error("You have an error in your SQL syntax near 'SELECT secret FROM users'");
    const result = await handleToolCall('fulltext_search', { db: MOCK_DB, table: 'interview', q: 'guerra' });
    const message = result.content[0].text;
    expect(message).not.toContain('secret');
    expect(message).not.toContain('SQL syntax');
    expect(message).toStartWith('Error:');
  });

  test('MCP still echoes a deliberate ApiError (the agent can fix its own call)', async () => {
    const result = await handleToolCall('get_schema', { db: MOCK_DB, table: 'no_such_table' });
    expect(result.content[0].text).toContain('Unknown table: no_such_table');
  });
});

describe('highlighting is decoration: a long token never fails a matching search (RCX-266)', () => {
  const LONG = `https://doi.org/${'x'.repeat(80)}`;

  test('REST search with a >64-char token that matches answers 200 and still highlights the rest', async () => {
    const { res, body } = await get(`/${MOCK_DB}/tables/interview/search?q=${encodeURIComponent(`guerra ${LONG}`)}`);
    expect(res.status).toBe(200);
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.data[0].fragments.length).toBeGreaterThan(0);
  });

  test('MCP fulltext_search with the same q returns rows, not an error', async () => {
    const result = await handleToolCall('fulltext_search', { db: MOCK_DB, table: 'interview', q: LONG });
    expect(result.content[0].text).not.toContain('Error:');
    expect(JSON.parse(result.content[0].text).data.length).toBeGreaterThan(0);
  });

  test('the fragment endpoints keep refusing it (there the terms ARE the request)', async () => {
    const { res } = await get(`/${MOCK_DB}/tables/interview/records/1/fragments?terms=${LONG}`);
    expect(res.status).toBe(400);
  });
});

// The match itself runs in MariaDB and is gated there (publication_api_v2_result_bounds_native,
// leg T); these legs pin the route's wiring of the key (section_tipo included) to the statement.
describe('av-indexation terms match ONE locator, on every key (RCX-264)', () => {
  const termIds = (body: any) => body.data.terms.map((t: { term_id: string }) => t.term_id).sort();

  test('a term is attached only when one locator carries section_id, component_tipo and tag_id together', async () => {
    const { res, body } = await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84&component_tipo=rsc36&tag_id=3`);
    expect(res.status).toBe(200);
    // Not ts_span_7 (the two keys sit in different locators), not ts_component_8 (another
    // component). ts_tipo_9 is allowed here: the caller named no section_tipo.
    expect(termIds(body)).toEqual(['ts_onomastic_5', 'ts_themes_1', 'ts_tipo_9']);
  });

  test('a section_tipo, when given, is matched too', async () => {
    const { body } = await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84&section_tipo=oh1&component_tipo=rsc36&tag_id=3`);
    expect(termIds(body)).toEqual(['ts_onomastic_5', 'ts_themes_1']);
  });

  test('the statement binds its patterns, never interpolates them', async () => {
    sqlLog.length = 0;
    await get(`/${MOCK_DB}/av-indexation-fragment?section_id=84&component_tipo=rsc36&tag_id=3`);
    const union = sqlLog.find(entry => entry.sql.includes('JSON_TABLE'));
    expect(union?.sql).not.toContain('rsc36');
    expect(union?.params.length).toBeGreaterThan(0);
  });
});
