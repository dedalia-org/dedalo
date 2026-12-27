/**
 * Resolving an INDEXATION LOCATOR to a playable audiovisual fragment.
 *
 * This is the endpoint a thesaurus-driven front end lives on. In Dédalo, indexing an
 * interview means tagging a stretch of its transcription with a thesaurus term; what the
 * publication stores is a locator — `{section_id, section_tipo, component_tipo, tag_id}` —
 * that pins one term to one tagged passage of one AUDIOVISUAL record (`rsc167`, not the
 * interview). A client browsing the thesaurus holds locators and nothing else, and asks this
 * service to turn one into something a user can watch and read.
 *
 * The published shape (the one diffusion writes and v1 reads; AV_* keys, src/config.ts): the
 * audiovisual row carries the transcription, the video path and the subtitles URL; the
 * interview points at its tapes and its speakers through JSON relation columns; the speaker
 * rows carry names; the thesaurus tables carry the terms indexed at that tag. So: the media
 * row by the locator's id (404 without it), then best-effort lookups — the interview holding
 * this tape, its speakers, the terms — each empty when its table or column was not published.
 *
 * Contrast search.service's `avFragments`, which SEARCHES a transcription for words. Here
 * nothing is searched: the locator already says which passage, and the work is cutting it out
 * and dressing it with terms and media URLs.
 */

import { avSchema, SQL_IDENTIFIER } from '../config';
import { COLUMNS, MAX_RESOLVE_ROWS } from '../constants';
import { dbExecute } from '../db/pool';
import type { AvIndexationFragment, DbRow, Locator, Speaker, TableInfo } from '../db/types';
import { isRequestStop, NotFoundError, ValidationError } from '../errors';
import { restrictedTerms } from '../restricted/passages';
import { firstMarkMatch, forEachTcMark, stripMarks } from '../utils/timecode';
import { oneLineHtml, visibleTextOnly } from '../utils/visible-text';
import type { ResolveNotice } from './resolve.service';
import { raiseTruncated } from './resolve.service';
import { listTables, quotedColumns, tableExists, tableHasColumn, withTableProjection } from './schema.service';
import { assertAvConfigured, buildMediaInfo, fetchAvSource, relationIds } from './search.service';

// Every table/column name interpolated below is either an AV_* key (boot-validated as a plain
// SQL identifier, src/config.ts) proven to exist by the schema lookup first, or a discovered
// table name that matched the same grammar — table names cannot be bound as parameters.

export async function getAvIndexationFragment(
  db: string,
  locator: Locator,
  lang?: string,
  notices: ResolveNotice[] = [],
): Promise<AvIndexationFragment> {
  const { section_id, section_tipo, component_tipo, tag_id } = locator;

  await assertAvConfigured(db);
  const source = await fetchAvSource(db, avSchema.mediaTable, avSchema.transcriptionColumn, section_id, lang);
  const passage = cutPassage(source.transcription, locator);
  const { tcIn: tc_in, tcOut: tc_out } = passage;

  const speakers = await getSpeakers(db, section_id, source.lang, notices);
  // In the language of the transcription served (as the speakers): a thesaurus is published
  // one row per (term, lang), and a lang-less read listed every variant (RCY-266).
  const terms = await getTermsForLocator(db, locator, source.lang);

  return {
    locator: { section_id, section_tipo, component_tipo, tag_id, tc_in, tc_out },
    transcription: passage.text,
    media: buildMediaInfo(source, tc_in, tc_out),
    speakers,
    terms,
  };
}

/**
 * Which passage the locator denotes, and its window:
 *   - a tc window (tc_out > tc_in): the stretches it overlaps, the window as given;
 *   - else a tag_id: the text between that tag's index-in and index-out marks (v1
 *     build_fragment), the window from the TC marks around them; 404 when the tag is absent;
 *   - else the whole transcription, window 0–0.
 */
function cutPassage(transcription: string, locator: Locator): { text: string; tcIn: number; tcOut: number } {
  const { tag_id, tc_in = 0, tc_out = 0 } = locator;
  if (tc_out > tc_in || tag_id === undefined) {
    return { text: extractTranscriptionFragment(transcription, tc_in, tc_out), tcIn: tc_in, tcOut: tc_out };
  }
  const tagged = tagPassage(transcription, tag_id);
  if (tagged === null) {
    throw new NotFoundError(`Tag ${tag_id} has no index-in/index-out marks in the transcription of record ${locator.section_id}`);
  }
  return tagged;
}

/** An index mark of `tagId` in the text_area grammar (constants DEDALO_MARK_PATTERN): `[index-<state>-<id>(-label)(-data:…:data)]`. */
function indexMark(tagId: number, closing: boolean): RegExp {
  // Interpolated into a pattern: only an integer may get there — `1.5` would be `1<any>5`
  // and match tag 105 (RCY-278). The doors refuse it first; this is the backstop.
  if (!Number.isSafeInteger(tagId)) throw new ValidationError(`tag_id must be an integer, got ${tagId}`);
  return new RegExp(`\\[${closing ? '\\/' : ''}index-[a-z]-${tagId}(?:-[^\\-\\]]{0,22})?(?:-data:[\\s\\S]{0,4096}?:data)?\\]`);
}

/**
 * The text between the tag's in and out marks, stripped. The window is whole TC marks: in =
 * the last `[TC_…]` at or before the in-mark (0 when none), out = the first at or after the
 * out-mark (0 — play on — when the passage runs past the last mark). null when either mark is
 * missing. EXPORTED FOR THE TESTS.
 */
export function tagPassage(transcription: string, tagId: number): { text: string; tcIn: number; tcOut: number } | null {
  // Found on the scan text (utils/timecode firstMarkMatch): an unterminated `-data:` flood
  // costs a linear pass, never 4096 steps per opener (RCY-269).
  const open = firstMarkMatch(transcription, indexMark(tagId, false));
  if (open === null) return null;
  const from = open.index + open.length;
  const close = firstMarkMatch(transcription.slice(from), indexMark(tagId, true));
  if (close === null) return null;
  const to = from + close.index;
  // The marks stream past (nothing kept, RCZ-193): the last at or before the in-mark, the first
  // at or after the out-mark.
  let tcIn = 0;
  let tcOut = 0;
  forEachTcMark(transcription, mark => {
    if (mark.start <= open.index) tcIn = mark.seconds;
    if (mark.start < to) return true;
    tcOut = mark.seconds;
    return false;
  });
  return { text: stripMarkers(transcription.slice(from, to)), tcIn, tcOut };
}

/**
 * The speakers of the interview that holds AV record `avId`: the interview whose
 * AV_INTERVIEW_MEDIA_COLUMN relation contains the id (matched IN SQL, as a JSON string or a
 * number), then its AV_INTERVIEW_SPEAKER_COLUMN ids read from AV_SPEAKER_TABLE, in relation
 * order, in the tape's language when the tables have one. Best-effort by contract: [] when
 * any of those tables or columns was not published.
 */
async function getSpeakers(db: string, avId: number, lang: string | undefined, notices: ResolveNotice[]): Promise<Speaker[]> {
  const { table, interviewMediaColumn, interviewSpeakerColumn, speakerTable } = avSchema;
  if (
    !(await tableExists(db, table)) ||
    !(await tableHasColumn(db, table, interviewMediaColumn)) ||
    !(await tableHasColumn(db, table, interviewSpeakerColumn)) ||
    !(await tableExists(db, speakerTable)) ||
    !(await tableHasColumn(db, speakerTable, COLUMNS.SECTION_ID))
  ) {
    return [];
  }

  const interviewLang = lang !== undefined && (await tableHasColumn(db, table, COLUMNS.LANG)) ? lang : undefined;
  const relation = `\`${interviewMediaColumn}\``;
  const interviewSql = `
    SELECT \`${interviewSpeakerColumn}\` FROM \`${table}\`
    WHERE JSON_VALID(${relation}) AND (JSON_CONTAINS(${relation}, ?) OR JSON_CONTAINS(${relation}, ?))${interviewLang ? ` AND \`${COLUMNS.LANG}\` = ?` : ''}
    ORDER BY \`${COLUMNS.SECTION_ID}\`
    LIMIT 1
  `;
  const interviewParams = [JSON.stringify(String(avId)), String(avId), ...(interviewLang ? [interviewLang] : [])];
  const interviews = await dbExecute<DbRow[]>(db, interviewSql, interviewParams, { columns: [interviewSpeakerColumn], table });
  const named = relationIds(interviews[0]?.[interviewSpeakerColumn]);
  const ids = named.slice(0, MAX_RESOLVE_ROWS);
  if (named.length > ids.length) raiseTruncated(notices, 'speakers', { records: 1, omitted: named.length - ids.length });
  if (ids.length === 0) return [];

  const speakerLang = lang !== undefined && (await tableHasColumn(db, speakerTable, COLUMNS.LANG)) ? lang : undefined;
  const rows = await withTableProjection(db, speakerTable, (columns, temporal) => {
    const wanted = [COLUMNS.SECTION_ID, COLUMNS.NAME, COLUMNS.SURNAME].filter(name => columns.includes(name));
    const sql = `
      SELECT ${quotedColumns(wanted, undefined, temporal)} FROM \`${speakerTable}\`
      WHERE \`${COLUMNS.SECTION_ID}\` IN (${ids.map(() => '?').join(', ')})${speakerLang ? ` AND \`${COLUMNS.LANG}\` = ?` : ''}
    `;
    return dbExecute<DbRow[]>(db, sql, [...ids, ...(speakerLang ? [speakerLang] : [])], { columns: wanted, table: speakerTable });
  });

  // Relation order; one row per speaker (a lang-less read may meet several language rows).
  const byId = new Map<number, DbRow>();
  for (const row of rows) if (!byId.has(Number(row.section_id))) byId.set(Number(row.section_id), row);
  return ids
    .map(id => byId.get(id))
    .map(row => `${row?.name ?? ''} ${row?.surname ?? ''}`.trim())
    .filter(name => name !== '')
    .map(name => ({ name, role: 'informant' }));
}

/**
 * Cut the words spoken during a timecode window out of a whole transcription.
 *
 * A Dédalo transcription is one long text carrying INLINE MARKERS: `[TC_…_TC]` is a time
 * POINT (the speech that follows it starts at that second), and `[index-…]`, `[page-…]`…
 * annotate. Nothing in the database indexes those positions — the timeline exists only as
 * text (utils/timecode.ts) — so mapping a `tc_in`/`tc_out` window onto characters means
 * walking the marks: the stretch from one mark to the next is spoken between their two
 * seconds, and every stretch that OVERLAPS the window is kept, whole (a passage is cut at
 * marks, never mid-word). The text before the first mark is the stretch from second 0.
 *
 * The markers and the editor's HTML are then STRIPPED, along with the whitespace their
 * removal leaves behind: the caller asked for a passage to display next to a video, not for
 * Dédalo's annotation syntax. (The window is echoed back in `media`, so nothing is lost by
 * removing them from the prose.)
 *
 * Degradation is toward "everything" rather than "nothing": an unannotated transcription, or
 * a locator that carries neither a window nor a tag, yields the whole text.
 *
 * Twice broken before, silently both times: an old scan never closed a window opening at
 * index 0 (whole text back) and closed later windows on their own opening marker (empty
 * string); later, the scan read an invented `[tc-in-out]` span grammar no producer writes, so
 * every real transcription came back whole (TODO-105). EXPORTED FOR THE TESTS.
 */
export function extractTranscriptionFragment(transcription: string, tcIn: number, tcOut: number): string {
  if (!transcription) return '';

  // No window asked for (a locator carrying no timecodes): the whole transcription is the answer.
  if (!(tcOut > tcIn)) return stripMarkers(transcription);

  // Stretch boundaries: text start at second 0, then every mark — streamed, one stretch at a
  // time, and only the stretches the window keeps are held (RCZ-193).
  const selected: string[] = [];
  let from = { start: 0, seconds: 0 };
  let marked = false;
  const take = (end: number, endSeconds: number) => {
    if (end <= from.start) return; // empty lead-in (text opens with a mark)
    if (from.seconds < tcOut && endSeconds > tcIn) selected.push(transcription.slice(from.start, end));
  };
  forEachTcMark(transcription, mark => {
    marked = true;
    take(mark.start, mark.seconds);
    from = mark;
  });

  // An unannotated transcription has no timeline to cut against — serve it whole.
  if (!marked) return stripMarkers(transcription);
  // The last stretch runs on to the end of the media: it overlaps any window past its start.
  take(transcription.length, Number.POSITIVE_INFINITY);
  return stripMarkers(selected.join(' '));
}

/**
 * The passage as the excerpts serve theirs (utils/visible-text): an HTML fragment without a tag. Dédalo's
 * inline marks go first, then the published markup, and the whitespace their removal leaves behind.
 */
function stripMarkers(text: string): string {
  return oneLineHtml(visibleTextOnly(stripMarks(text)));
}

/** How many terms a fragment lists (the documented "up to 10"). */
const MAX_TERMS = 10;

/** The locator keys a term's indexation must carry, in ONE locator object, to be listed. */
export interface TermLocatorKey {
  section_id: number;
  section_tipo?: string;
  component_tipo: string;
  tag_id: number;
  /** The language whose rows label the terms — in every thesaurus table that has a `lang` column. */
  lang?: string;
  /** Terms never listed (RESTRICTED_TERMS): a passage under one of them and a public term names the public one only. */
  withheld?: readonly string[];
}

/**
 * A thesaurus table of the UNION: its quoted name, and whether it has a `lang` column (a
 * published table is one row per (term, lang)). A bare string is a table without one.
 */
export type ThesaurusSource = string | { table: string; hasLang: boolean };

/** A LIKE pattern that matches `text` literally (its `%`, `_` and `\` escaped). */
function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, match => `\\${match}`);
}

/**
 * The terms whose indexation carries the locator — the statement, built from the thesaurus
 * tables and the key (W7 review #7, RCX-264).
 *
 * The match is EXACT and IN SQL: JSON_TABLE unpacks each indexation array into one row per
 * locator, and a term is listed only when ONE locator carries the section_id, the
 * component_tipo, the tag_id (and the section_tipo, when given) at once. Every key compares
 * as TEXT (a VARCHAR path), since diffusion writes ids as JSON strings ("5") and an older
 * publication may hold numbers. A cell that is not a JSON array (unparseable, an object,
 * NULL) unpacks to nothing. Only term_id and term come back, at most MAX_TERMS of them — a
 * popular term's multi-megabyte indexation never leaves the database, and no candidate cap
 * can drop a term that really indexes the locator.
 *
 * The cap counts TERMS, not language rows (RCY-266): rows are grouped by term_id before the
 * LIMIT, so a 3-language thesaurus no longer spends 3 of the 10 places on one term. With
 * `key.lang` the LABEL is that language's (MIN(term) of the term's rows in it, or of a
 * lang-less table's rows) and, for a term with no row in it, FALLS BACK to MIN(term) of every
 * language — an untranslated term stays listed (review 2026-12-11: filtering its rows out
 * dropped an indexation fact from the public answer with no notice). Deterministic either way;
 * one row per term_id.
 *
 * The LIKE on the quoted component_tipo is a cheap PRE-filter only (form-agnostic: a tipo is
 * always a JSON string); the JSON_TABLE match decides.
 */
export function termsForLocatorSql(
  thesaurusTables: readonly ThesaurusSource[],
  key: TermLocatorKey,
): { sql: string; params: string[] } | null {
  if (thesaurusTables.length === 0) return null;
  const union = thesaurusTables
    .map(source => (typeof source === 'string' ? { table: source, hasLang: false } : source))
    .map(({ table, hasLang }) => `SELECT term_id, term, indexation, ${hasLang ? 'lang' : 'NULL'} AS term_lang FROM ${table}`)
    .join('\n        UNION ALL\n        ');
  // The label's language, bound FIRST: its placeholder is in the SELECT list, before WHERE's.
  const label =
    key.lang === undefined
      ? 'MIN(t.term)'
      : 'COALESCE(MIN(CASE WHEN t.term_lang = ? OR t.term_lang IS NULL THEN t.term END), MIN(t.term))';
  const params = [
    ...(key.lang === undefined ? [] : [key.lang]),
    `%${likeLiteral(JSON.stringify(key.component_tipo))}%`,
    String(key.section_id),
    key.component_tipo,
    String(key.tag_id),
  ];
  let sectionTipoClause = '';
  if (key.section_tipo !== undefined) {
    sectionTipoClause = ' AND loc.section_tipo = ?';
    params.push(key.section_tipo);
  }
  const withheld = key.withheld ?? [];
  const withheldClause = withheld.length === 0 ? '' : ` AND t.term_id NOT IN (${withheld.map(() => '?').join(', ')})`;
  params.push(...withheld);
  const sql = `
      SELECT t.term_id, ${label} AS term
      FROM (
        ${union}
      ) t,
      JSON_TABLE(
        IF(JSON_VALID(t.indexation) AND JSON_TYPE(t.indexation) = 'ARRAY', t.indexation, '[]'),
        '$[*]' COLUMNS (
          section_id VARCHAR(255) PATH '$.section_id',
          section_tipo VARCHAR(255) PATH '$.section_tipo',
          component_tipo VARCHAR(255) PATH '$.component_tipo',
          tag_id VARCHAR(255) PATH '$.tag_id'
        )
      ) AS loc
      WHERE t.indexation LIKE ?
        AND loc.section_id = ? AND loc.component_tipo = ? AND loc.tag_id = ?${sectionTipoClause}${withheldClause}
      GROUP BY t.term_id
      ORDER BY t.term_id
      LIMIT ${MAX_TERMS}
    `;
  return { sql, params };
}

/**
 * The thesaurus tables of `db`: those of AV_THESAURUS_TABLES it has when set, else every published table that
 * carries term_id, term and indexation (thesaurus table names are per install — `ts_themes`
 * on one, `antropologia` on another). From the cached schema listing (schema.service).
 */
async function thesaurusTables(db: string): Promise<string[]> {
  const published = thesaurusTablesOf(await listTables(db));
  const configured = avSchema.thesaurusTables;
  if (configured === undefined || configured === null) return published;
  for (const table of configured) if (!published.includes(table)) warnMissingThesaurus(db, table);
  return configured.filter(table => published.includes(table));
}

/** One list serves every database, so a table absent from this one is skipped, and said once (RDA-574). */
const warnedThesauri = new Set<string>();
function warnMissingThesaurus(db: string, table: string): void {
  const key = `${db}.${table}`;
  if (warnedThesauri.has(key)) return;
  warnedThesauri.add(key);
  console.warn(`[av-indexation] AV_THESAURUS_TABLES: '${table}' is not a published thesaurus table of ${db}; its terms are not listed`);
}

/** Each thesaurus table quoted, with whether it has a `lang` column (the cached schema lookup). */
async function thesaurusSources(db: string, tables: readonly string[]): Promise<ThesaurusSource[]> {
  const sources: ThesaurusSource[] = [];
  for (const table of tables) sources.push({ table: `\`${table}\``, hasLang: await tableHasColumn(db, table, COLUMNS.LANG) });
  return sources;
}

/** The tables of a schema listing that have the thesaurus shape (and a name safe to interpolate). EXPORTED FOR THE TESTS. */
export function thesaurusTablesOf(tables: readonly TableInfo[]): string[] {
  const shape = [COLUMNS.TERM_ID, COLUMNS.TERM, COLUMNS.INDEXATION];
  return tables
    .filter(table => SQL_IDENTIFIER.test(table.name))
    .filter(table => shape.every(name => table.columns.some(column => column.name === name)))
    .map(table => table.name);
}

async function getTermsForLocator(
  db: string,
  locator: Locator,
  lang: string | undefined,
): Promise<Array<{ term_id: string; term: string }>> {
  const { section_id, section_tipo, component_tipo, tag_id } = locator;
  if (!component_tipo || !tag_id) return [];

  try {
    const sources = await thesaurusSources(db, await thesaurusTables(db));
    const statement = termsForLocatorSql(sources, { section_id, section_tipo, component_tipo, tag_id, lang, withheld: restrictedTerms() });
    if (statement === null) return [];
    // 'bounded': at most MAX_TERMS rows (one per term_id) of two short columns (term_id, term).
    const rows = await dbExecute<DbRow[]>(db, statement.sql, statement.params, 'bounded');
    return (rows as unknown as Array<{ term_id: string; term: string }>).map(({ term_id, term }) => ({ term_id, term }));
  } catch (error) {
    // A request stop (budget 429 / statement time limit 504) is not a missing thesaurus:
    // serving the fragment without terms would turn it into a silent 200.
    if (isRequestStop(error)) throw error;
    // Best-effort by contract: a publication need not have thesaurus tables at
    // all, and a fragment is still worth serving without its terms. Report it —
    // a silent empty list is exactly how an earlier bug (every lookup failing on an
    // unknown column, terms ALWAYS empty) survived.
    console.warn(
      `[av-indexation] terms lookup failed for section_id ${section_id} (serving fragment without terms):`,
      error instanceof Error ? error.message : error,
    );
    return [];
  }
}
