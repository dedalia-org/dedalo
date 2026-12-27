/**
 * The three search surfaces, all read-only:
 *
 *   - `fulltextSearch`  — find records: MariaDB `MATCH … AGAINST` over a FULLTEXT-indexed
 *                         column, ranked by relevance.
 *   - `textFragments`   — find passages inside ONE known record (books, theses), with page
 *                         references from Dédalo's `[page-n-N]` markers.
 *   - `avFragments`     — the same, for an audiovisual transcription: passages carry the
 *                         timecode window of the excerpt, so the answer is a video clip.
 *
 * The division of labour matters: the DATABASE decides which records match (that is what
 * the FULLTEXT index is for), and JAVASCRIPT cuts the excerpts (utils/fragments) — the
 * index can rank a document but cannot hand back a windowed, `<mark>`-highlighted
 * passage. So the fragment functions never search; they fetch one row and scan it, which
 * is why they take a `section_id` rather than a query.
 *
 * Every entry point asserts the table (and, where it interpolates one, the column) exists
 * before composing SQL — see schema.service for why that ordering is the security story.
 */

import { avSchema } from '../config';
import { COLUMNS, MAX_REQUEST_SCAN_CHARS, MAX_RESOLVE_ROWS, MAX_SCAN_LENGTH } from '../constants';
import { decodeRows } from '../db/column-formats';
import { dbExecute } from '../db/pool';
import { hiddenCells, pageOrder, validateColumnName } from '../db/query-builder';
import { AvNotConfiguredError, FulltextNotConfiguredError, NotFoundError, ValidationError } from '../errors';
import { askedOf, keyedColumns } from '../restricted/guard';
import { type Condition, wordSearch } from '../restricted/word-search';
import { chargeAddedBytes, scanBudgetSpent } from '../security/request-budget';
import type { RawFragment } from '../utils/fragments';
import { extractFragments, extractPreviewFragments, fragmentsByWord, pagesAtPositions, previewTerms, splitTerms } from '../utils/fragments';
import { buildOrder } from '../utils/query-params';
import { buildTimeline, fragmentWindow, mediaWindowUrl, posterframeUrl, subtitlesWindowUrl } from '../utils/timecode';
import type { ResolveNotice, ScanTruncatedNotice } from './resolve.service';
import { normalizeResolveInverseRelations, normalizeResolveRelations, resolveInverseRelations, resolveRelations } from './resolve.service';
import { assertRecordAddressable, assertTableExists, fulltextColumns, quotedColumns, tableExists, tableHasColumn, withTableProjection } from './schema.service';

/** The key the fulltext score is answered under (it stands in for a published column of that name). */
const RELEVANCE = 'relevance';

import type { AvFragment, DbRow, MediaInfo, TextFragment } from '../db/types';
import { clampLimit, clampOffset, fulltextQueryComplexityError } from '../validators';

export interface FulltextOptions {
  q: string;
  /** Omitted → resolved from the table (resolveTextColumn). */
  column?: string;
  limit: number;
  offset: number;
  withTotal?: boolean;
  /** One language variant only; without it a hit comes back once per language row. */
  lang?: string;
  resolve_relations?: string;
  resolve_inverse_relations?: string;
}

// `column` is client-supplied and gets back-tick interpolated (MATCH cannot bind an
// identifier), so it must both match the identifier grammar and be proven to exist
// before it reaches a statement. An explicit column is NOT pre-checked for a FULLTEXT
// index: MariaDB answers that (mapFulltextError below).
//
// Omitted (TODO-110): the table decides — a publication names its text column by ontology
// tipo (`rsc36`), not by the suite's `transcription`. Preferred: the configured AV
// transcription column, then `transcription`, when FULLTEXT-indexed; else the SOLE
// FULLTEXT column; several → 400 listing them. Fragments scan in JS (no index needed), so
// they fall back to a preferred name that merely exists. Nothing → 422, never a 400 that
// blames a column the caller did not send.
async function resolveTextColumn(
  db: string,
  table: string,
  column: string | undefined,
  needsIndex: boolean,
): Promise<string> {
  if (column !== undefined) {
    validateColumnName(column);
    if (await tableHasColumn(db, table, column)) return column;
    const fulltext = await fulltextColumns(db, table);
    throw new ValidationError(
      `Unknown column "${column}" in table "${table}"; FULLTEXT-indexed columns: ${fulltext.join(', ') || 'none'}`,
      { fulltext_columns: fulltext },
    );
  }
  const fulltext = await fulltextColumns(db, table);
  const preferred = [...new Set([avSchema.transcriptionColumn, COLUMNS.TRANSCRIPTION])];
  const chosen = preferred.find(name => fulltext.includes(name)) ?? (fulltext.length === 1 ? fulltext[0] : undefined);
  if (chosen) return chosen;
  if (fulltext.length > 1) {
    throw new ValidationError(
      `Table "${table}" has several FULLTEXT-indexed columns (${fulltext.join(', ')}); pass ?column= to choose one`,
      { fulltext_columns: fulltext },
    );
  }
  if (!needsIndex) {
    for (const name of preferred) if (await tableHasColumn(db, table, name)) return name;
  }
  throw new FulltextNotConfiguredError(table);
}

// MariaDB raises 1191 when MATCH targets a column without a FULLTEXT index,
// and 1064 on malformed boolean-mode query syntax — client problems, not server ones.
const ERRNO_FT_MATCHING_KEY_NOT_FOUND = 1191;
const ERRNO_PARSE_ERROR = 1064;

function mapFulltextError(error: unknown, column: string): never {
  // The Bun MariaDB adapter surfaces the numeric errno; keep the mysql2-era string
  // code as a fallback so the mapping holds whichever shape the driver reports.
  const { code, errno } = error as { code?: string; errno?: number };
  if (error instanceof Error && (errno === ERRNO_FT_MATCHING_KEY_NOT_FOUND || code === 'ER_FT_MATCHING_KEY_NOT_FOUND')) {
    throw new ValidationError(`Column "${column}" has no FULLTEXT index; fulltext search is not available on it`);
  }
  if (error instanceof Error && (errno === ERRNO_PARSE_ERROR || code === 'ER_PARSE_ERROR')) {
    throw new ValidationError('Invalid fulltext boolean search query syntax');
  }
  throw error;
}

/**
 * FULLTEXT search over one column, in BOOLEAN MODE — so the user's `q` is not just a bag
 * of words but a small query language of its own (`+must -not "exact phrase"`), passed
 * through to MariaDB verbatim. It is a bound parameter, so there is nothing to escape;
 * a malformed operator sequence is MariaDB's to reject, not ours to parse.
 *
 * `relevance` is the MATCH score aliased into the projection so callers can see the
 * ranking they were given, and ORDER BY relies on it. Repeating MATCH in SELECT and
 * WHERE is the idiomatic form: MariaDB recognises the identical expression and does not
 * score the row twice.
 */
export async function fulltextSearch(
  db: string,
  table: string,
  options: FulltextOptions,
): Promise<{ rows: Record<string, unknown>[]; total?: number; notices: ResolveNotice[] }> {
  // Clamped, not trusted — this statement writes its own LIMIT rather than going through
  // db/query-builder.ts, so it needs the same backstop the builder has (validators.ts
  // clampLimit): the page bound must hold for every door and every caller, not only for
  // requests that arrived through an entry schema.
  const { q, withTotal = false } = options;
  // SEC7-186: reject overly complex FULLTEXT boolean-mode queries before hitting MariaDB.
  const complexityError = fulltextQueryComplexityError(q);
  if (complexityError !== null) {
    throw new ValidationError(complexityError);
  }
  const limit = clampLimit(options.limit);
  const offset = clampOffset(options.offset);

  await assertTableExists(db, table);
  const column = await resolveTextColumn(db, table, options.column, true);

  // Same rule as the record list: a lang on a table without the column is a 400, never ignored.
  const { lang } = options;
  if (lang && !(await tableHasColumn(db, table, COLUMNS.LANG))) {
    throw new ValidationError(`Table "${table}" has no "${COLUMNS.LANG}" column; the lang parameter is not supported`);
  }
  const langClause = lang ? ` AND \`${COLUMNS.LANG}\` = ?` : '';
  const langParams = lang ? [lang] : [];
  const { matched, score } = await searchOf(db, table, column, q);

  // limit=0 is the count-only request (the `count_records` MCP tool takes this path):
  // skip the search entirely and fall through to the COUNT below.
  let rows: Record<string, unknown>[] = [];
  const notices: ResolveNotice[] = [];
  if (limit > 0) {
    // An EXPLICIT projection the pool probes as is (W7 review 2 #3). The score is the
    // `relevance` key of the answer, so a published column of that name is NOT projected —
    // the score always stood in its place (a `SELECT *, … AS relevance` row kept the last
    // value), and a repeated name is a duplicate column of the probe's derived table (errno
    // 1060 → 500; W7 review 2 #11).
    const result = await withTableProjection(db, table, (tableColumns, temporal) => {
      const columns = tableColumns.filter(name => name !== RELEVANCE);
      // Many hits share one score: the record key makes the page order total (pageOrder).
      const tieBreak = buildOrder(pageOrder([], tableColumns), table);
      const sql = `
      SELECT ${quotedColumns(columns, undefined, temporal)}, ${score.sql} AS \`${RELEVANCE}\`
      FROM \`${table}\`
      WHERE ${matched.sql}${langClause}
      ORDER BY \`${RELEVANCE}\` DESC${tieBreak === '' ? '' : `, ${tieBreak}`}
      LIMIT ? OFFSET ?
    `;
      return dbExecute<DbRow[]>(db, sql, [...score.params, ...matched.params, ...langParams, limit, offset], {
        columns: [...columns, RELEVANCE],
        table,
      });
    }).catch(error => mapFulltextError(error, column));

    // Each hit is decorated with the passages that produced it. The excerpt window (320
    // chars, up to 3 per term) is fixed here rather than exposed: these are result
    // previews, not the fragment endpoints, which do take caller-supplied bounds.
    // The words are those `q` searches for, its boolean operators read (previewTerms).
    // The PREVIEW splitter skips a word over MAX_TERM_LENGTH rather than refusing it: q was
    // validated and answered; decoration must never turn that answer into a 400 (RCX-266).
    // The preview is cut from the RAW stored text, before decodeRows (RCY-280): a
    // FULLTEXT column holding a JSON array decodes to an array, and cutting that threw. Each
    // row's previews are charged as they are built (RCY-274): decoration is response weight
    // the read never counted.
    const read = result as Record<string, unknown>[];
    const cut: unknown[] = [];
    const previews = read.map(row => chargedPreview(row[column], q, () => cut.push(row[COLUMNS.SECTION_ID])));
    raiseScanTruncated(notices, cut);
    rows = (await decodeRows(db, table, read)).map((row, i) => ({ ...row, fragments: previews[i] }));

    const relMap = normalizeResolveRelations(options.resolve_relations);
    const invMap = normalizeResolveInverseRelations(options.resolve_inverse_relations);
    if (relMap) {
      rows = await resolveRelations(db, rows, relMap, notices, lang);
    }
    if (invMap) {
      rows = await resolveInverseRelations(db, rows, invMap, lang, notices);
    }
  }

  // A second statement, not a window function: the count must ignore LIMIT/OFFSET, and
  // it is only paid for when the caller asks (`count=true`).
  let total: number | undefined;
  if (withTotal) {
    const countSql = `
      SELECT COUNT(*) as total
      FROM \`${table}\`
      WHERE ${matched.sql}${langClause}
    `;
    const countRows = await dbExecute<DbRow[]>(db, countSql, [...matched.params, ...langParams], 'bounded')
      .catch(error => mapFulltextError(error, column));
    total = (countRows as Array<{ total: number }>)[0]?.total ?? 0;
  }

  return { rows, total, notices };
}

/**
 * What the search asks of `column`: the rows it matches and how it scores them. A record whose text holds
 * a restricted passage is not found by its text, nor counted (src/restricted/guard.ts), and the words
 * are looked up one by one (word-search.ts).
 */
async function searchOf(db: string, table: string, column: string, q: string): Promise<{ matched: Condition; score: Condition }> {
  const cell = `\`${column}\``;
  const match: Condition = { sql: `MATCH(${cell}) AGAINST(? IN BOOLEAN MODE)`, params: [q] };
  const hidden = (await hiddenCells(db, table, [column]))?.(column) ?? null;
  if (hidden === null) return { matched: match, score: match };
  const { sql, params } = wordSearch(cell, q);
  return { matched: { sql: askedOf(hidden, sql), params }, score: publicScore(cell, q) };
}

/**
 * The relevance of a search over a column that holds restricted passages: how often the searched
 * words stand in the row's own text. Never the index's score — it weighs a word by how many rows
 * hold it, the withheld ones too, so its value, and the order it gives two words, would tell
 * whether a hidden passage holds one. Read only on rows whose whole text is public (`matched`).
 */
function publicScore(cell: string, q: string): Condition {
  const words = previewTerms(q).map(({ word }) => word.toLowerCase());
  if (words.length === 0) return { sql: '0', params: [] };
  const occurrences = `(CHAR_LENGTH(${cell}) - CHAR_LENGTH(REPLACE(LOWER(${cell}), ?, ''))) / CHAR_LENGTH(?)`;
  return { sql: words.map(() => occurrences).join(' + '), params: words.flatMap(word => [word, word]) };
}

/** A row's result preview, charged to the request's result budget (RCY-274); [] for a non-text cell. */
function chargedPreview(text: unknown, q: string, onTruncated: () => void): RawFragment[] {
  const fragments = typeof text === 'string' ? extractPreviewFragments(text, q, 320, 3, onTruncated) : [];
  chargeAddedBytes({ fragments });
  return fragments;
}

/** One notice per answer for the records whose text was not searched to its end; none, no notice. */
function raiseScanTruncated(notices: ResolveNotice[], records: readonly unknown[]): void {
  if (records.length === 0) return;
  const section_ids = [...new Set(records.map(Number).filter(Number.isFinite))];
  const notice: ScanTruncatedNotice = {
    code: 'fragments.scan_truncated',
    section_ids,
    message: `The text of these records was not searched to its end, so a passage may be missing: at most ${MAX_SCAN_LENGTH} characters of one text, ${MAX_REQUEST_SCAN_CHARS} of one request and ${MAX_RESOLVE_ROWS} tapes of one interview are searched`,
  };
  chargeAddedBytes(notice);
  notices.push(notice);
}

export interface FragmentOptions {
  terms: string;
  column?: string;
  lang?: string;
  max_characters: number;
  max_occurrences: number;
}

/**
 * Fetch the ONE row a fragment request scans.
 *
 * A section_id can name several rows (one per language), but a fragment is cut from a
 * single text, so this deliberately collapses to `LIMIT 1`. Without an explicit `lang`
 * that means the first variant in `lang` order — the ORDER BY is what makes "first"
 * deterministic instead of whatever the engine returns.
 */
async function fetchRecordText(
  db: string,
  table: string,
  id: number,
  columns: string[],
  lang?: string,
): Promise<Record<string, unknown>> {
  // The key the row is addressed by, proven first (RCZ-201): every by-id text door reads here.
  await assertRecordAddressable(db, table, id);
  // A `lang` on a table that has no such column is ignored here rather than rejected —
  // the filter is simply not applied (contrast getRecord, which 400s).
  const hasLang = await tableHasColumn(db, table, COLUMNS.LANG);

  const projection = [...new Set(columns)];
  let where = ` FROM \`${table}\` WHERE \`${COLUMNS.SECTION_ID}\` = ?`;
  const params: (string | number)[] = [id];

  if (lang && hasLang) {
    where += ` AND \`${COLUMNS.LANG}\` = ?`;
    params.push(lang);
  }
  if (hasLang) {
    where += ` ORDER BY \`${COLUMNS.LANG}\` ASC`;
  }
  where += ' LIMIT 1';

  // LIMIT 1 bounds the ROWS, not the bytes (one 50 MB transcription is one row): probed
  // like every row read (W7 review 2 #13). Projected through the table's own typed lookup: a
  // DATE/DATETIME column a client names (?column=) is read as its stored text — a Dédalo
  // partial date is an Invalid Date to the driver, which threw (TODO-106, RCY-273).
  const rows = await withTableProjection(db, table, (all, temporal) => {
    const read = keyedColumns(projection, all);
    return dbExecute<DbRow[]>(db, `SELECT ${quotedColumns(read.columns, undefined, temporal)}${where}`, params, { columns: read.columns, keyAdded: read.keyAdded, table });
  });

  if (rows.length === 0) {
    const langSuffix = lang ? ` (lang: ${lang})` : '';
    throw new NotFoundError(`Record not found: ${table}/${id}${langSuffix}`);
  }

  return rows[0] as Record<string, unknown>;
}

/**
 * Passages from a long text, with the page they fall on.
 *
 * `page` comes from Dédalo's inline `[page-n-N]` markers, so it is the page of the
 * ORIGINAL document, not a computed offset — and it is optional, because a text that was
 * never paginated carries no markers. `position` is the character offset of the match in
 * the (scan-capped) text: the stable handle a client can use to ask for more context.
 *
 * No FULLTEXT index is involved: the scan is a literal, regex-escaped substring search
 * done in JS, so this works on any text column — matching inside words, and matching the
 * short words a fulltext index would not have. `column` need only exist; omitted, it is
 * resolved from the table (resolveTextColumn).
 */
export async function textFragments(
  db: string,
  table: string,
  id: number,
  options: FragmentOptions,
  notices: ResolveNotice[] = [],
): Promise<TextFragment[]> {
  const { terms, lang, max_characters, max_occurrences } = options;

  await assertTableExists(db, table);
  const column = await resolveTextColumn(db, table, options.column, false);

  const row = await fetchRecordText(db, table, id, [column], lang);
  const text = (row[column] as string) || '';

  const raw = extractFragments(text, terms, max_characters, max_occurrences, () => raiseScanTruncated(notices, [id]));
  // One page pass over the scanned prefix for every fragment (RCY-281).
  const pages = pagesAtPositions(text, raw.map(fragment => fragment.position));
  const fragments = raw.map((fragment, i) => ({ text: fragment.text, page: pages[i], position: fragment.position }));
  // The excerpts are response weight the read did not count (RCY-274).
  chargeAddedBytes(fragments);
  return fragments;
}

/**
 * Passages from an audiovisual transcription, each turned into a playable clip.
 *
 * This is `textFragments` with the timeline attached: the transcription carries
 * `[TC_…_TC]` point marks, so the excerpt's first and last characters map back to moments
 * in the video (utils/timecode.ts estimates between marks), and the fragment is returned
 * with media URLs carrying that window — the clip plays exactly the excerpt shown.
 *
 * Where the text lives decides the read (avSourcesOf): the AUDIOVISUAL record carries its own
 * transcription and video, and an INTERVIEW is searched through its tapes — every one, each
 * fragment carrying the media of the tape it was cut from. `speakers` is always `[]` on this
 * path — only the indexation service resolves them.
 */
export async function avFragments(
  db: string,
  table: string,
  id: number,
  options: FragmentOptions,
  notices: ResolveNotice[] = [],
): Promise<AvFragment[]> {
  const { terms, lang, max_characters, max_occurrences } = options;

  await assertTableExists(db, table);
  // max_occurrences caps each term across ALL tapes, not per tape: an interview's tape count
  // must not multiply the response (validators.ts bounds it by those caps).
  let quotas = splitTerms(terms).map(word => ({ word, max: max_occurrences }));
  // Concatenated, never spread into a push: a relation of any length may name the tapes.
  let cut: number[] = [];
  const allFragments: AvFragment[] = [];

  // SEC7-176: iterate tapes incrementally so the scan budget and remaining term counts
  // update after each tape BEFORE fetching the next tape from MariaDB.
  for await (const source of iterateAvSources(db, table, id, lang, unread => { cut = cut.concat(unread); })) {
    if (scanBudgetSpent()) {
      cut = cut.concat(source.id, source.pending); // read by nobody: said, not passed over (RDA-459)
      break;
    }
    const byWord = fragmentsByWord(source.transcription, quotas, max_characters, () => cut.push(source.id));
    quotas = quotas.map(({ word, max }, i) => ({ word, max: max - byWord[i].length }));
    const fragments = avClips(source, byWord.flat());
    // The excerpts are response weight the read did not count (RCY-274), charged per tape.
    chargeAddedBytes(fragments);
    allFragments.push(...fragments);
    if (quotas.every(({ max }) => max <= 0)) break; // answered in full: the tapes left hide nothing
  }
  raiseScanTruncated(notices, cut);
  return allFragments;
}

/** A tape's passages as playable clips. */
function avClips(source: AvSource, raw: readonly RawFragment[]): AvFragment[] {
  if (raw.length === 0) return [];
  const timeline = buildTimeline(source.transcription);
  return raw.map(fragment => {
    const { tcIn, tcOut } = fragmentWindow(timeline, fragment.start, fragment.end);
    return { transcription: fragment.text, media: buildMediaInfo(source, tcIn, tcOut), speakers: [] };
  });
}

/** One AV record as a playable source: its transcription and the stored media values. */
export interface AvSource {
  transcription: string;
  video: unknown;
  subtitles: unknown;
  /** The language row read, when the table has one. */
  lang?: string;
}

/**
 * The AV shape is present: AV_MEDIA_TABLE exists and carries AV_TRANSCRIPTION_COLUMN. Asked of
 * the schema BEFORE any statement names them (schema.service), so a publication without it is
 * the operator's 501, never a driver error blaming a column.
 */
export async function assertAvConfigured(db: string): Promise<void> {
  const { mediaTable, transcriptionColumn } = avSchema;
  if (!(await tableExists(db, mediaTable)) || !(await tableHasColumn(db, mediaTable, transcriptionColumn))) {
    throw new AvNotConfiguredError(mediaTable, transcriptionColumn);
  }
}

/**
 * Record `id` of `table` as a source: the text under `textColumn`, and the video and subtitles
 * columns when the table has them. One language row (fetchRecordText: 404 when absent).
 */
export async function fetchAvSource(
  db: string,
  table: string,
  textColumn: string,
  id: number,
  lang?: string,
): Promise<AvSource> {
  const present: string[] = [];
  for (const column of [avSchema.videoColumn, avSchema.subtitlesColumn, COLUMNS.LANG]) {
    if (column !== textColumn && (await tableHasColumn(db, table, column))) present.push(column);
  }
  const row = await fetchRecordText(db, table, id, [textColumn, ...present], lang);
  return {
    transcription: (row[textColumn] as string) || '',
    video: present.includes(avSchema.videoColumn) ? row[avSchema.videoColumn] : undefined,
    subtitles: present.includes(avSchema.subtitlesColumn) ? row[avSchema.subtitlesColumn] : undefined,
    lang: present.includes(COLUMNS.LANG) ? (row[COLUMNS.LANG] as string) : undefined,
  };
}

/**
 * The section_ids of a published relation cell — diffusion writes a JSON array of id strings
 * (`["1","2"]`), an older publication numbers — in relation order, ALL of them: who reads the
 * records takes the first MAX_RESOLVE_ROWS and says what it left (RDA-803).
 */
export function relationIds(cell: unknown): number[] {
  let value = cell;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const ids = value.map(String).filter(item => /^\d+$/.test(item)).map(Number);
  return [...new Set(ids)];
}

/** Which record a source is, and the tapes nobody has read yet after it. */
interface TapePosition {
  readonly id: number;
  readonly pending: readonly number[];
}

/**
 * The AV records a request on `table`/`id` names:
 *   - AV_MEDIA_TABLE: the record itself;
 *   - AV_TABLE (with its AV_INTERVIEW_MEDIA_COLUMN): the interview's tapes, in relation order,
 *     each in the interview's language (a tape not published in it is skipped);
 *   - any other table carrying a transcription column: its own record, as before.
 * Anything else is a publication without the AV shape for this table: 501.
 *
 * An interview's tapes past the MAX_RESOLVE_ROWS-th are not read: a caller that consumed every
 * source is told them through `onUnread` (one that stopped before has its own reason to give).
 */
async function* iterateAvSources(
  db: string,
  table: string,
  id: number,
  lang: string | undefined,
  onUnread: (ids: readonly number[]) => void,
): AsyncGenerator<AvSource & TapePosition> {
  const { mediaTable, transcriptionColumn, table: interviewTable, interviewMediaColumn } = avSchema;
  if (table === mediaTable) {
    await assertAvConfigured(db);
    yield { ...(await fetchAvSource(db, table, transcriptionColumn, id, lang)), id, pending: [] };
    return;
  }
  if (table === interviewTable && (await tableHasColumn(db, table, interviewMediaColumn))) {
    await assertAvConfigured(db);
    const hasLang = await tableHasColumn(db, table, COLUMNS.LANG);
    const interview = await fetchRecordText(db, table, id, [interviewMediaColumn, ...(hasLang ? [COLUMNS.LANG] : [])], lang);
    const tapeLang = hasLang ? (interview[COLUMNS.LANG] as string) : lang;
    const tapes = relationIds(interview[interviewMediaColumn]);
    for (const [index, tapeId] of tapes.slice(0, MAX_RESOLVE_ROWS).entries()) {
      try {
        const source = await fetchAvSource(db, mediaTable, transcriptionColumn, tapeId, tapeLang);
        yield { ...source, id: tapeId, pending: tapes.slice(index + 1) };
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      }
    }
    onUnread(tapes.slice(MAX_RESOLVE_ROWS));
    return;
  }
  for (const column of [...new Set([transcriptionColumn, COLUMNS.TRANSCRIPTION])]) {
    if (await tableHasColumn(db, table, column)) {
      yield { ...(await fetchAvSource(db, table, column, id, lang)), id, pending: [] };
      return;
    }
  }
  throw new AvNotConfiguredError(mediaTable, transcriptionColumn);
}

/**
 * The clip is where the timecode window becomes usable: `?vbegin=&vend=` is the contract a
 * Dédalo media player reads to seek and stop, so a "fragment" of an interview is delivered as
 * URLs, not as bytes — this API never touches media files. The URL rules (stored paths as is,
 * the posterframe derived from the video, the subtitles window) are utils/timecode.ts's.
 */
export function buildMediaInfo(source: Pick<AvSource, 'video' | 'subtitles'>, tcIn: number, tcOut: number): MediaInfo {
  return {
    video_url: mediaWindowUrl(source.video, tcIn, tcOut),
    image_url: posterframeUrl(source.video),
    subtitles_url: subtitlesWindowUrl(source.subtitles, tcIn, tcOut),
    tc_in: tcIn,
    tc_out: tcOut,
  };
}
