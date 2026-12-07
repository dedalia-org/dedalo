/**
 * Resolving an INDEXATION LOCATOR to a playable audiovisual fragment.
 *
 * This is the endpoint a thesaurus-driven front end lives on. In Dédalo, indexing an
 * interview means tagging a stretch of its transcription with a thesaurus term; what the
 * publication stores is a locator — `{section_id, section_tipo, component_tipo, tag_id,
 * tc_in, tc_out}` — that pins one term to one timed passage of one record. A client
 * browsing the thesaurus holds locators and nothing else, and asks this service to turn
 * one into something a user can watch and read.
 *
 * Assembling the answer means reaching across the published schema: the interview row
 * carries the transcription, the media row carries the video file, the speaker row carries
 * who is talking, and the thesaurus tables carry the terms indexed at that same tag. Hence
 * a three-table LEFT JOIN plus a separate terms lookup — LEFT because a fragment is still
 * worth serving when the media or the speaker was not published.
 *
 * Contrast search.service's `avFragments`, which SEARCHES a record's transcription for
 * words. Here nothing is searched: the locator already says which passage, and the work is
 * cutting it out (extractTranscriptionFragment) and dressing it with terms and media URLs.
 */

import { dbExecute } from '../db/pool';
import { avSchema, config } from '../config';
import { NotFoundError, ValidationError, isMissingTableOrColumnError, isRequestStop } from '../errors';
import { COLUMNS } from '../constants';
import { parseJsonStrings } from '../utils/parse-json';
import { stripMarkup, tcMarks, mediaWindowUrl } from '../utils/timecode';
import type { Locator, AvIndexationFragment, Speaker } from '../db/types';
import type { DbRow } from '../db/types';

// The AV join shape is configured (AV_* env keys), not hardcoded: a project that
// published under other table/column names points them at its own. Every value is
// boot-validated as a plain SQL identifier (src/config.ts), which is what makes it
// safe to interpolate here — table names cannot be bound as parameters.
/** The projection of the fragment read below, in its order (its aliases included). */
const FRAGMENT_COLUMNS = [
  COLUMNS.SECTION_ID,
  COLUMNS.CODE,
  COLUMNS.TITLE,
  'transcription',
  'video',
  COLUMNS.IMAGE,
  COLUMNS.NAME,
  COLUMNS.SURNAME,
];

export async function getAvIndexationFragment(db: string, locator: Locator): Promise<AvIndexationFragment> {
  const { section_id, section_tipo, component_tipo, tag_id, tc_in = 0, tc_out = 0 } = locator;

  const sql = `
    SELECT
      i.${COLUMNS.SECTION_ID},
      i.${COLUMNS.CODE},
      i.${COLUMNS.TITLE},
      i.${avSchema.transcriptionColumn} as transcription,
      a.${avSchema.videoColumn} as video,
      a.${COLUMNS.IMAGE},
      inf.${COLUMNS.NAME},
      inf.${COLUMNS.SURNAME}
    FROM ${avSchema.table} i
    LEFT JOIN ${avSchema.mediaTable} a ON i.${COLUMNS.SECTION_ID} = a.${COLUMNS.SECTION_ID}
    LEFT JOIN ${avSchema.speakerTable} inf ON i.${COLUMNS.SECTION_ID} = inf.${COLUMNS.SECTION_ID}
    WHERE i.${COLUMNS.SECTION_ID} = ?
  `;

  // A ROW READ (the transcription is the heavy column): measured before it is sent.
  const rows = await dbExecute<DbRow[]>(db, sql, [section_id], { columns: FRAGMENT_COLUMNS }).catch(error => {
    if (isMissingTableOrColumnError(error)) {
      throw new ValidationError(
        `AV indexation is not available on this database: "${avSchema.table}", "${avSchema.mediaTable}" or "${avSchema.speakerTable}" is missing or lacks the AV_* columns (${(error as Error).message})`,
      );
    }
    throw error;
  });

  if (rows.length === 0) {
    throw new NotFoundError(`Record not found for section_id: ${section_id}`);
  }

  const row = parseJsonStrings((rows as Record<string, unknown>[])[0]);
  const transcription = (row.transcription as string) || '';

  const fragmentText = extractTranscriptionFragment(transcription, tc_in, tc_out);

  // The locator's own window is authoritative (the indexation knows the tag's times).
  const videoUrl = mediaWindowUrl(row.video, tc_in, tc_out);

  const imageUrl = row.image
    ? `${config.MEDIA_BASE_URL}/posterframe/${row.image}`
    : '';

  const speakers: Speaker[] = (row.name || row.surname)
    ? [{ name: `${row.name || ''} ${row.surname || ''}`.trim(), role: 'informant' }]
    : [];

  const terms = await getTermsForLocator(db, locator);

  return {
    locator: { section_id, section_tipo, component_tipo, tag_id, tc_in, tc_out },
    transcription: fragmentText,
    media: { video_url: videoUrl, image_url: imageUrl, tc_in, tc_out },
    speakers,
    terms,
  };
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
 * Dédalo's annotation syntax. (The `tc_in`/`tc_out` the caller already holds are echoed back
 * in `media`, so nothing is lost by removing them from the prose.)
 *
 * Degradation is toward "everything" rather than "nothing": an unannotated transcription, or
 * a locator that carries no window at all, yields the whole text — a usable answer either way.
 *
 * Twice broken before, silently both times: an old scan never closed a window opening at
 * index 0 (whole text back) and closed later windows on their own opening marker (empty
 * string); later, the scan read an invented `[tc-in-out]` span grammar no producer writes, so
 * every real transcription came back whole (TODO-105).
 */
function extractTranscriptionFragment(transcription: string, tcIn: number, tcOut: number): string {
  if (!transcription) return '';

  // No window asked for (a locator carrying no timecodes): the whole transcription is the answer.
  if (!(tcOut > tcIn)) return stripMarkers(transcription);

  const marks = tcMarks(transcription);

  // An unannotated transcription has no timeline to cut against — serve it whole.
  if (marks.length === 0) return stripMarkers(transcription);

  // Stretch boundaries: text start at second 0, then every mark.
  const points = [{ start: 0, seconds: 0 }, ...marks];
  const selected: string[] = [];
  for (let i = 0; i < points.length; i++) {
    const from = points[i];
    const to = points[i + 1];
    const end = to?.start ?? transcription.length;
    if (end <= from.start) continue; // empty lead-in (text opens with a mark)
    // The last stretch runs on to the end of the media: it overlaps any window past its start.
    const stretchEnd = to ? to.seconds : Number.POSITIVE_INFINITY;
    if (from.seconds < tcOut && stretchEnd > tcIn) {
      selected.push(transcription.slice(from.start, end));
    }
  }

  return stripMarkers(selected.join(' '));
}

/** Strip Dédalo's inline annotation syntax and HTML, and the whitespace their removal leaves behind. */
function stripMarkers(text: string): string {
  return stripMarkup(text).replace(/\s+/g, ' ').trim();
}

/** How many terms a fragment lists (the documented "up to 10"). */
const MAX_TERMS = 10;

/** The locator keys a term's indexation must carry, in ONE locator object, to be listed. */
export interface TermLocatorKey {
  section_id: number;
  section_tipo?: string;
  component_tipo: string;
  tag_id: number;
}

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
 * The LIKE on the quoted component_tipo is a cheap PRE-filter only (form-agnostic: a tipo is
 * always a JSON string); the JSON_TABLE match decides.
 */
export function termsForLocatorSql(
  thesaurusTables: readonly string[],
  key: TermLocatorKey,
): { sql: string; params: string[] } | null {
  if (thesaurusTables.length === 0) return null;
  const union = thesaurusTables
    .map(table => `SELECT term_id, term, indexation FROM ${table}`)
    .join('\n        UNION ALL\n        ');
  const params = [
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
  const sql = `
      SELECT DISTINCT t.term_id, t.term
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
        AND loc.section_id = ? AND loc.component_tipo = ? AND loc.tag_id = ?${sectionTipoClause}
      ORDER BY t.term_id
      LIMIT ${MAX_TERMS}
    `;
  return { sql, params };
}

async function getTermsForLocator(
  db: string,
  locator: Locator,
): Promise<Array<{ term_id: string; term: string }>> {
  const { section_id, section_tipo, component_tipo, tag_id } = locator;
  if (!component_tipo || !tag_id) return [];

  const statement = termsForLocatorSql(avSchema.thesaurusTables, {
    section_id,
    section_tipo,
    component_tipo,
    tag_id,
  });
  if (statement === null) return [];

  try {
    // 'bounded': at most MAX_TERMS rows of two short columns (term_id, term).
    const rows = await dbExecute<DbRow[]>(db, statement.sql, statement.params, 'bounded');
    return oncePerTerm(rows as unknown as Array<{ term_id: string; term: string }>);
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

/** Once per term_id (a term id published in two thesaurus tables is one term). */
function oncePerTerm(rows: Array<{ term_id: string; term: string }>): Array<{ term_id: string; term: string }> {
  const terms = new Map<string, { term_id: string; term: string }>();
  for (const row of rows) {
    if (!terms.has(row.term_id)) terms.set(row.term_id, { term_id: row.term_id, term: row.term });
  }
  return [...terms.values()];
}
