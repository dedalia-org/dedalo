/**
 * The fixed values the API is built on. Three distinct kinds live here, and confusing them
 * is the mistake this header exists to prevent:
 *
 *   1. **Denial-of-service bounds** (MAX_LIMIT, MAX_BATCH_QUERIES, MAX_FRAGMENT_TERMS,
 *      MAX_TERM_LENGTH, MAX_SCAN_LENGTH, MAX_RESOLVE_*, MAX_QUERIES_PER_REQUEST,
 *      MAX_ROWS_PER_REQUEST, MAX_RESULT_BYTES_PER_REQUEST). These
 *      are SECURITY limits, not
 *      style preferences or round numbers someone liked. This is a public, unauthenticated-
 *      by-default read API over a database that may hold very large transcriptions; each of
 *      these caps one way a single cheap request could otherwise buy an expensive amount of
 *      CPU, memory or connection time. Raising one widens an attack surface — do it
 *      knowingly, and see docs/diffusion/publication_api/v2/security.md, which publishes
 *      these numbers as part of the contract.
 *   2. **Dédalo ontology names** (TABLES, COLUMNS). The API is
 *      otherwise schema-agnostic — it reads whatever the diffusion process published. These
 *      are the names a *standard Dédalo oral-history publication* uses, so the common case
 *      needs no configuration. They are conveniences, never assumptions the query layer is
 *      allowed to depend on.
 *   3. **Dédalo transcription markers** (TC_TAG_PATTERN, DEDALO_MARK_PATTERN, PAGE_TAG_PATTERN) — see below.
 *
 * Defaults that the client may override live in validators.ts, which imports them from here
 * so the documented default and the enforced default cannot drift apart.
 */

// Reported in the discovery index, /health and the MCP server handshake.
export const API_VERSION = '2.2.0';

// No default TABLE (an MCP AV-fragments call that names none gets the configured AV_TABLE,
// avSchema.table — RCY-275) and no default COLUMN: a text column is resolved from the table
// (search.service resolveTextColumn, TODO-110).

export const DEFAULT_LIMIT = 100;
export const DEFAULT_OFFSET = 0;

// Page-size ceiling. Requesting more is a 400, deliberately, rather than a silent clamp —
// a client that asked for 5000 rows and quietly received 1000 would page through the
// dataset wrong and never know.
export const MAX_LIMIT = 1000;
export const MAX_OFFSET = 100_000;

/** Query DSL complexity bounds shared by REST, /batch, and MCP (SEC7-046, SEC7-175). */
export const MAX_FILTERS = 25;
// The predicates a service adds to a caller's own (`lang`, `section_id`): not the caller's 25.
export const MAX_SERVER_CONDITIONS = 2;
export const MAX_IN_VALUES = 100;
export const MAX_FILTER_VALUE_LENGTH = 1024;
export const MAX_LIKE_LENGTH = 256;
export const MAX_LIKE_WILDCARDS = 6;
export const MAX_SORT_CLAUSES = 5;
export const MAX_TIPO_LENGTH = 64;
export const MAX_REQUEST_SCAN_CHARS = 2_000_000;
export const MAX_FULLTEXT_TERMS = 20;
export const MAX_FULLTEXT_WILDCARDS = 6;
export const MIN_FULLTEXT_PREFIX_LENGTH = 2;
export const MAX_FULLTEXT_PAREN_DEPTH = 3;

// How long GET /health waits for one database before reporting it as `error` (never more than half
// of what is left of the request): the probe must answer its own 503 before the request's 504.
export const HEALTH_PROBE_TIMEOUT_MS = 3000;

// One /batch request fans out into at most this many sub-queries. It bounds the work a
// single HTTP request can commission; the rate limiter separately charges the caller for
// every one of them (security/rate-limiter.ts), so this is a latency bound, not a quota.
export const MAX_BATCH_QUERIES = 20;

// The shape of a fragment excerpt when the caller does not specify: ~320 characters of
// context around the first hit of each term.
export const DEFAULT_MAX_CHARACTERS = 320;
export const DEFAULT_MAX_OCCURRENCES = 1;

// Human-readable operator list, embedded in MCP tool descriptions so an agent can discover
// the filter DSL. Prose only — the query builder validates operators against its own map.
export const VALID_OPERATORS_HINT = 'eq, ne, gt, gte, lt, lte, like, in, not_in, is_null, is_not_null';

// Fragment-search bounds (enforced in utils/fragments.ts). Each term becomes its own regex
// scan over the text, so all three multiply into the cost of one request:
//   - terms beyond the 10th are dropped (a silent cap: extra words are noise, not abuse);
//   - a word longer than 64 chars is REJECTED, because no real search term looks like that
//     and a pathological one is a request to burn CPU;
//   - only the first megabyte of a transcription is scanned, which bounds the worst case
//     regardless of how large the published text grew.
export const MAX_FRAGMENT_TERMS = 10;
export const MAX_TERM_LENGTH = 64;
export const MAX_SCAN_LENGTH = 1_000_000;

/**
 * Column names the code refers to by meaning rather than by string literal.
 *
 * SECTION_ID and LANG are the load-bearing pair: a published table's PRIMARY KEY is the
 * composite (section_id, lang) — one row per record per language, with no surrogate id — so
 * "a record" is a set of rows, and almost every query in the service layer is shaped by
 * that. DD_RELATIONS names the column holding a record's relation map (JSON in a TEXT
 * column, like all Dédalo JSON), which is what the resolve service walks.
 *
 * The remaining entries are oral-history ontology names. TRANSCRIPTION is only the fallback
 * text column; the AV columns themselves are AV_* config (src/config.ts).
 */
export const COLUMNS = {
  SECTION_ID: 'section_id',
  LANG: 'lang',
  TRANSCRIPTION: 'transcription',
  TERM_ID: 'term_id',
  TERM: 'term',
  INDEXATION: 'indexation',
  NAME: 'name',
  SURNAME: 'surname',
  DD_RELATIONS: 'dd_relations',
} as const;

// The single row (id = 1) in which diffusion records the publication's own schema —
// notably the dd_relations map that says which column points at which table. The resolve
// service reads it to expand relations, and caches it, since it changes only between
// diffusion runs.
export const PUBLICATION_SCHEMA_TABLE = 'publication_schema';
export const PUBLICATION_SCHEMA_ID = 1;

// Relation-expansion bounds. Resolving a relation issues further queries for the rows it
// points at, and those rows can point onward — so without a ceiling one request could walk
// an arbitrary slice of the database. Depth caps the recursion; MAX_RESOLVE_ROWS caps the
// fan-out at each step (excess related ids are dropped, not fetched).
export const MAX_RESOLVE_DEPTH = 3;
export const MAX_RESOLVE_ROWS = 50;

// The third resolve dimension, and the one that was missing: how many COLUMNS a single
// request may ask to expand. Depth and width bound one cell; the cost of a request is
// rows × keys × width × depth, so an uncapped map multiplied the other two caps by
// whatever cardinality the caller felt like sending. Over the cap is a 400, like MAX_LIMIT
// — silently dropping half of a resolve map would answer a question nobody asked.
export const MAX_RESOLVE_KEYS = 10;

/**
 * The backstop under all of the above: how many SQL statements ONE HTTP request may
 * commission, counted at db/pool.ts (the single query chokepoint) against a
 * request-scoped budget (security/request-budget.ts).
 *
 * The per-parameter caps bound each dimension of fan-out; this bounds their PRODUCT, which
 * is the number that actually reaches the database. It is deliberately generous — a
 * worst-case legitimate page (rows × resolve keys × depth) stays well under it — because
 * its job is to stop the pathological multiplication, not to shape ordinary use. A request
 * that exceeds it is answered 429 (see BudgetExceededError): the caller asked for more
 * work than one request may buy, and splitting it across requests is the honest remedy.
 *
 * /batch does NOT get a budget per sub-query: the scope is opened once per HTTP request and
 * REUSED when router.dispatch re-enters, so a 20-query envelope shares one budget.
 */
export const MAX_QUERIES_PER_REQUEST = 500;

/**
 * The SIZE half of the per-request budget (RCX-115, RCX-118). The bounds above count
 * statements and parameters; none counted what came BACK — `limit=1000` over `SELECT *` of
 * MEDIUMTEXT transcriptions, or one resolve statement matching a whole table, was a
 * response of hundreds of MB held several times over by the middleware chain. Every result
 * set is charged where it is read (db/pool.ts), against the SAME request scope the
 * statement budget uses, so a /batch envelope and an MCP POST share one allowance.
 *
 *   - MAX_ROWS_PER_REQUEST — rows read by one request, across all its statements.
 *   - MAX_RESULT_BYTES_PER_REQUEST — the estimated size of those rows (string lengths plus
 *     a fixed cost per scalar): what the response will at least weigh once serialised.
 *
 * Past either the request is answered 413 (ResponseTooLargeError). A page that needs more
 * is asked for with `fields`, a smaller `limit`, or split across requests.
 */
export const MAX_ROWS_PER_REQUEST = 20_000;
export const MAX_RESULT_BYTES_PER_REQUEST = 32 * 1024 * 1024;

/**
 * The row bound of ONE resolve statement (RCX-115): a resolve target is a record KEY, so an
 * id matches at most one row per language variant. `LIMIT ids × MAX_RESOLVE_ROWS_PER_ID`
 * is therefore never reached by a well-formed publication, and a statement that would
 * return more is cut by the database, not after it.
 */
export const MAX_RESOLVE_ROWS_PER_ID = 32;

/**
 * How many distinct resolution alerts ONE response carries (owner ruling 2026-12-06, review
 * S2-1). Alerts are deduplicated per (table, column, value); past this many, the rest are
 * COUNTED in one `resolve.notices_suppressed` entry and one log line — an anonymous page that
 * fans out over ambiguous values cannot turn the API's log (or the response) into its echo.
 */
export const MAX_RESOLVE_NOTICES = 50;

/** The longest `value` an alert repeats, in characters (notice and log alike); longer is cut with `…`. */
export const MAX_NOTICE_VALUE_CHARS = 200;

/**
 * Dédalo's inline transcription markers, embedded in the transcription text itself.
 *
 *   [TC_00:01:02.345_TC]  a timecode POINT: the speech at this character is at this second.
 *                         Marks are sparse; utils/timecode.ts estimates the time of any
 *                         position between them — this is what lets a text search return a
 *                         playable video window.
 *   [page-n-42]           the page of the source document the text that follows came from.
 *
 * DEDALO_MARK_PATTERN matches EVERY in-text mark of the text_area grammar (timecode, index
 * open/close, reference, person, geo, page, note, lang, draw, svg — the engine's own
 * src/core/resolve/tr_marks.ts families): `type-state-id`, an optional `-label` (≤22, no
 * `-`/`]`) and an optional `-data:…:data` payload that ends at the FIRST `:data]` (a payload
 * may hold `]`, e.g. draw JSON). The payload is bounded ({0,4096} = MARK_DATA_MAX_CHARS) so an
 * unterminated opener costs a bounded scan; a longer payload is not a mark here. Bounded per
 * opener is not bounded per TEXT: a flood of unterminated openers cost 4096 steps EACH
 * (~200 ms per MB, RCY-269), so every whole-text scan matches on utils/timecode markScanText,
 * which neutralises the openers that can never terminate before the regex sees them.
 * HTML_TAG_PATTERN / HTML_ENTITY_PATTERN: the rich-text editor's markup and escapes.
 *
 * HAZARD: all carry the `g` flag, which makes them STATEFUL (a /g regex keeps a mutable
 * `lastIndex` between calls). Consumers therefore never use these objects to match — they
 * rebuild a fresh regex from `.source` each time. Calling .exec()/.test() directly on these
 * exported constants would make a match depend on whoever matched last.
 */
/** The longest `-data:…:data` payload a mark may carry (DEDALO_MARK_PATTERN's `{0,4096}`). */
export const MARK_DATA_MAX_CHARS = 4096;
export const TC_TAG_PATTERN = /\[TC_([0-9]{1,2}):([0-9]{1,2}):([0-9]{1,2}(?:\.[0-9]{1,3})?)_TC\]/g;
export const DEDALO_MARK_PATTERN =
  /\[(?:TC_[0-9]{1,2}:[0-9]{1,2}:[0-9]{1,2}(?:\.[0-9]{1,3})?_TC|(?:\/?(?:index|reference)|geo|page|note|lang|draw|svg)-[a-z]-[0-9]{1,6}(?:-[^\-\]]{0,22})?(?:-data:[\s\S]{0,4096}?:data)?|person-[a-z]-[0-9]{0,6}(?:-[^\-\]]{0,22})?(?:-data:[\s\S]{0,4096}?:data)?)\]/g;
export const HTML_TAG_PATTERN = /<\/?[a-z][^<>]{0,1024}>/gi;
export const HTML_ENTITY_PATTERN = /&(?:[a-z][a-z0-9]{0,31}|#[0-9]{1,8}|#x[0-9a-f]{1,8});/gi;
export const PAGE_TAG_PATTERN = /\[page-n-(\d+)\]/g;
