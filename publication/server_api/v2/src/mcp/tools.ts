/**
 * The nine MCP tools — the same read-only API, shaped for an AI agent instead of a URL.
 *
 * Every tool is a thin adapter over the SAME services the REST routes call. Nothing here
 * queries a database: the security model (DB_NAMES allowlist, identifier validation, bound
 * parameters) holds because this layer cannot bypass the layer that enforces them. There
 * is no write tool, and there is no place to add one.
 *
 * The DoS BOUNDS used to be claimed here on the same grounds, and that claim was false
 * (audit 2026-08-26, PUB-06): MAX_LIMIT lived in validators.ts, which is the HTTP
 * boundary — the layer MCP does not go through — and every bounded parameter below was a
 * bare `z.number()` handed straight to SQL. The bounds now live in ONE place both doors
 * import (validators.ts `mcpBounded` / `BOUNDED_PARAMETERS`): the objects in the
 * inputSchemas below ARE the objects the REST schemas parse, so the two doors cannot
 * drift, and `parseToolArgs` runs them before any handler body. Never re-declare a bound
 * here — a local copy would satisfy a reader and defeat the invariant.
 *
 * What changes for an agent is the SHAPE of a request. The REST surface is a URL DSL —
 * `filter[code][like]=OH-%`, brackets, percent-encoding, pipe-separated `in` lists — which
 * a model must assemble as a string and can silently get wrong. The tools take structured
 * arguments instead: `filters` is an array of `{field, op, value}` objects that a schema
 * can describe and a client can validate before the call is ever made. `toConditions`
 * translates that back into the internal filter model, which is the same one the URL parser
 * produces — so both surfaces meet at `FilterCondition` and cannot drift apart.
 *
 * The `describe()` text on every parameter is not decoration: it is the ONLY documentation
 * the agent gets. Defaults, valid operators and the accepted `lang` form are spelled out
 * there because the JSON Schema derived from these zod shapes is literally what the model
 * reads before choosing arguments.
 */

import { ZodError, z } from 'zod';
import { avSchema, dbNames, isDevelopment } from '../config';
import { DEFAULT_LIMIT, DEFAULT_MAX_CHARACTERS, DEFAULT_MAX_OCCURRENCES, MAX_FILTERS, MAX_IN_VALUES, VALID_OPERATORS_HINT } from '../constants';
import { assertKnownDb } from '../db/pool';
import { ApiError, causeText, ValidationError } from '../errors';
import { chargeSerialisedFraming, jsonEscapedUtf8Bytes } from '../security/request-budget';
import { getAvIndexationFragment } from '../services/av-indexation.service';
import { getRecord, listRecords } from '../services/records.service';
import type { ResolveNotice } from '../services/resolve.service';
import { servedNotices } from '../services/resolve.service';
import { getTable, listTables, tableListing } from '../services/schema.service';
import { avFragments, fulltextSearch, textFragments } from '../services/search.service';
import type { FilterCondition } from '../utils/query-params';
import { assertFilterValueLength, assertLikeBounded, parseSort } from '../utils/query-params';
import { mcpBounded, withoutBlankValues } from '../validators';

/**
 * A tool as this module defines it, before the MCP SDK sees it.
 *
 * `inputSchema` is a RAW SHAPE (a map of zod validators), not a `z.object` — that is what
 * `McpServer.registerTool` expects, and it derives the JSON Schema advertised to the client
 * from it. `handler` takes loose `Record<string, unknown>` args because MCP arguments
 * arrive as JSON-RPC params: each handler narrows them itself, and anything it gets wrong
 * is caught by the service-level validation underneath.
 *
 * The `description` and the per-field `describe()` calls are the agent-facing contract.
 */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodTypeAny>;
  handler: (args: Record<string, unknown>) => Promise<ToolResult>;
}

export interface ToolResult {
  // The SDK's result type is open (an index signature); ours adds nothing to these two.
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  /** The protocol's sign of a failed call. Absent on a result (RDA-822). */
  isError?: true;
}

// MCP answers in CONTENT BLOCKS, not JSON bodies, so a result is a JSON string inside a
// text block. Note what this costs: the REST envelope's `pagination` and `meta` are not here,
// only the service payload.
//
// COMPACT, and charged as sent (RCY-276, WC-2026-12-11-publication-api-v2-mcp-compact-text):
// the SDK JSON-encodes the text again into the JSON-RPC result, so the pretty-printed form
// (one indented line per array element, every quote then escaped) emitted ~4x what the result
// budget charged. The framing the block adds beyond the data's content weight is charged
// before the block is built — a result that fits as read but not as sent is the size error.
function textContent(data: object): ToolResult {
  const text = JSON.stringify(data);
  chargeSerialisedFraming(data, jsonStringBytes(text));
  return { content: [{ type: 'text', text }] };
}

/**
 * The UTF-8 bytes of `text` once JSON-encoded as a string, as the JSON-RPC message carries it —
 * the unit the data itself was charged in (RDA-460): in UTF-16 units, a Greek or CJK answer
 * measured shorter than its data and its second encoding went uncharged.
 */
function jsonStringBytes(text: string): number {
  return jsonEscapedUtf8Bytes(text) + 2;
}

// A failed tool call must come back as a READABLE RESULT, not a protocol error: an agent
// that is told "Unknown column: titel" can fix its own call and retry, whereas a transport
// exception just ends the conversation. This is why there is no RFC 9457 problem body on
// this surface — a model does not need a machine-readable error type, it needs a sentence.
//
// The SAME disclosure rule as middleware/error-handler.ts (RCX-270): only a deliberate
// answer — an ApiError, whose throw site chose a detail it is willing to show a stranger —
// is echoed. Anything else is a bug or a driver/runtime failure whose message can carry SQL
// text, schema names or connection details: the operator gets it in the log, the caller a
// constant sentence (the message itself only in development, as on the REST door).
function errorContent(error: unknown): ToolResult {
  return { content: [{ type: 'text', text: `Error: ${disclosableMessage(error)}` }], isError: true };
}

function disclosableMessage(error: unknown): string {
  if (error instanceof ApiError) {
    // Same operator log as the HTTP door (middleware/error-handler.ts): a 5xx and its cause.
    if (error.status >= 500) {
      console.error(`[mcp] ${error.name}:`, error.detail);
      if (error.cause !== undefined) console.error('  caused by:', causeText(error.cause));
    }
    return error.message;
  }
  if (error instanceof ZodError) return zodIssuesText(error);
  return unexpectedText(error);
}

function zodIssuesText(error: ZodError): string {
  return error.issues.map(issue => `${issue.path.join('.') || '(argument)'}: ${issue.message}`).join('; ');
}

/** Logged in full for the operator; the caller gets the message only in development. */
function unexpectedText(error: unknown): string {
  if (!(error instanceof Error)) {
    console.error('[mcp] unhandled tool error:', error);
    return 'An unexpected error occurred';
  }
  console.error('[mcp] unhandled tool error:', error.stack ?? error.message);
  return isDevelopment ? error.message : 'An unexpected error occurred';
}

const dbParam = z.string().optional().describe(`Database name (default: ${dbNames[0]}). Use list_databases to discover available databases.`);

const filtersParam = z.array(z.object({
  field: z.string().describe('Column name'),
  op: z.string().optional().describe(`Operator (default: eq). Valid: ${VALID_OPERATORS_HINT}`),
  value: z.string().optional().describe('Comparison value. For in/not_in: pipe-separated values (e.g. "1|2|3"). Omit for is_null/is_not_null.'),
})).optional().describe('Filter conditions, combined with AND');

/**
 * `db` is optional on every tool: an agent should be able to ask a useful question without
 * first discovering that databases exist, so it defaults to the first configured one. It is
 * still put through `assertKnownDb`, so the DB_NAMES allowlist governs MCP exactly as it
 * governs HTTP — an unknown name is a 404-shaped error, never an attempted connection.
 */
function resolveDb(args: Record<string, unknown>): string {
  const db = (args.db as string | undefined) ?? dbNames[0];
  return assertKnownDb(db);
}

/**
 * The structured-filter counterpart of the URL parser (utils/query-params
 * `parseFilterParams`), producing the identical `FilterCondition[]`. Same three cases,
 * because they are properties of the operators and not of the syntax: `is_null` /
 * `is_not_null` take NO value, `in` / `not_in` take a pipe-separated list, everything else
 * takes exactly one.
 *
 * The operator is not validated here — an unknown one is rejected downstream by
 * `buildWhere`'s switch, which is the single place that decides what SQL an operator maps
 * to, and therefore the only place that can honestly say which operators exist.
 */
function toConditions(filters: unknown): FilterCondition[] {
  if (!filters) return [];
  // A model that has ignored the schema and sent the REST string DSL lands here; say so,
  // rather than letting `.map` fail on a string.
  if (!Array.isArray(filters)) {
    throw new ValidationError('filters must be an array of {field, op?, value?} objects');
  }
  if (filters.length > MAX_FILTERS) {
    throw new ValidationError(`Too many filter conditions (max ${MAX_FILTERS})`);
  }

  return filters.map((raw) => {
    const { field, op = 'eq', value } = raw as { field: string; op?: string; value?: string };
    const operator = op.toLowerCase();

    if (operator === 'is_null' || operator === 'is_not_null') {
      return { field, operator, values: [] };
    }
    if (value === undefined) {
      throw new ValidationError(`Filter on "${field}" with operator "${operator}" requires a value`);
    }
    if (operator === 'in' || operator === 'not_in') {
      const values = String(value).split('|').map(v => v.trim()).filter(v => v !== '');
      if (values.length === 0) {
        throw new ValidationError(`Filter on "${field}" requires at least one pipe-separated value`);
      }
      if (values.length > MAX_IN_VALUES) {
        throw new ValidationError(`Filter on "${field}" exceeds max ${MAX_IN_VALUES} values`);
      }
      for (const item of values) assertFilterValueLength(item, `Filter on "${field}"`);
      return { field, operator, values };
    }
    if (operator === 'like') {
      assertLikeBounded(String(value), `Filter on "${field}"`);
    } else {
      assertFilterValueLength(String(value), `Filter on "${field}"`);
    }
    return { field, operator, values: [String(value)] };
  });
}

// `fields` stays the REST comma-separated string rather than becoming an array: it is the
// one place the tools mirror the URL form deliberately, so that a `fields` value copied
// from a URL, a batch `params` object or a tool call means the same thing everywhere.
function parseFieldList(fields: unknown): string[] | undefined {
  if (typeof fields !== 'string' || !fields) return undefined;
  const list = fields.split(',').map(f => f.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

/** What an assistant must know of RESTRICTED_TERMS (src/restricted), said on every tool that serves or searches a text. */
const RESTRICTED_BLANKED = ' Text shown as *** is a passage the institution does not make public: say so, never guess it.';
const RESTRICTED_NOT_FOUND = `${RESTRICTED_BLANKED} A record whose text holds one is not found or counted by words of that text, so an empty result does not prove a word absent.`;

/**
 * The nine tools, in the order an agent naturally needs them: discover the databases,
 * introspect a schema, then query — structured (`search_records`, `get_record`,
 * `count_records`), by relevance (`fulltext_search`), or down to a passage
 * (`get_text_fragment`, `get_av_fragment`, `get_av_indexation_fragment`).
 *
 * Each handler's job is only to map loose JSON-RPC arguments onto a service call and apply
 * the documented defaults. Keep it that way: logic that lives here is logic the REST
 * surface does not get, and the two surfaces are meant to answer identically.
 */
export const tools: ToolDefinition[] = [
  {
    name: 'list_databases',
    description: 'List the public databases exposed by this API. Each database contains its own set of published tables.',
    inputSchema: {},
    handler: async () => textContent({ databases: dbNames }),
  },
  {
    name: 'get_schema',
    description: 'Introspect a database schema. Without table: every table with its row count (an estimate) and column count. With table: its columns (name, type, and fulltext — whether it can be searched with fulltext_search) and exact row count. Use this to understand the data structure before querying.',
    inputSchema: {
      db: dbParam,
      table: z.string().optional().describe('Table to describe column by column; omitted, the list of tables'),
    },
    handler: async (args) => {
      const db = resolveDb(args);
      if (args.table) {
        return textContent(await getTable(db, args.table as string));
      }
      return textContent(tableListing(await listTables(db)));
    },
  },
  {
    name: 'search_records',
    description: `Search and query records from any published table. Supports structured filters, pagination, sorting, field selection, and relation resolution. Use this to retrieve structured data from the Dédalo publication database.${RESTRICTED_NOT_FOUND}`,
    inputSchema: {
      db: dbParam,
      table: z.string().describe('Target table name (e.g., interview, ts_themes, publications)'),
      fields: z.string().optional().describe('Comma-separated list of fields to return'),
      filters: filtersParam,
      sort: z.string().optional().describe('Sort fields, comma-separated; prefix with "-" for descending (e.g., "title,-section_id")'),
      limit: mcpBounded.limit,
      offset: mcpBounded.offset,
      lang: mcpBounded.lang,
      count: z.boolean().optional().describe('When true, also return the total count of matching rows'),
      resolve_relations: z.string().optional().describe('JSON object mapping column names to target tables for forward relation resolution (e.g., {"image":"image","informant":"informant"}). Supports dot notation for deep resolution (e.g., {"eventos.documentos":"image"}). Use {"link":"auto"} for a link column.'),
      resolve_inverse_relations: z.string().optional().describe('Resolve inverse relations (dd_relations column). Pass "true" to auto-load mapping from publication_schema, or a JSON object like {"rsc170":"images"}'),
    },
    handler: async (args) => {
      const db = resolveDb(args);
      const { rows, total, notices } = await listRecords(db, args.table as string, {
        fields: parseFieldList(args.fields),
        conditions: toConditions(args.filters),
        order: args.sort ? parseSort(args.sort as string) : [],
        limit: (args.limit ?? DEFAULT_LIMIT) as number,
        offset: (args.offset ?? 0) as number,
        lang: args.lang as string | undefined,
        withTotal: (args.count ?? false) as boolean,
        resolve_relations: args.resolve_relations as string | undefined,
        resolve_inverse_relations: args.resolve_inverse_relations as string | undefined,
      });
      return textContent({ data: rows, ...(total !== undefined ? { total } : {}), ...servedNotices(notices) });
    },
  },
  {
    name: 'get_record',
    description: `Get a single record by section_id. Records can have one row per language; without lang all language variants are returned.${RESTRICTED_BLANKED}`,
    inputSchema: {
      db: dbParam,
      table: z.string().describe('Target table name'),
      section_id: mcpBounded.section_id,
      lang: mcpBounded.lang,
      fields: z.string().optional().describe('Comma-separated list of fields to return'),
      resolve_relations: z.string().optional().describe('JSON object mapping column names to target tables for forward relation resolution'),
      resolve_inverse_relations: z.string().optional().describe('Resolve inverse relations. "true" for auto-load, or JSON mapping like {"rsc170":"images"}'),
    },
    handler: async (args) => {
      const db = resolveDb(args);
      const { rows, languages, hasLang, notices } = await getRecord(db, args.table as string, args.section_id as number, {
        fields: parseFieldList(args.fields),
        lang: args.lang as string | undefined,
        resolve_relations: args.resolve_relations as string | undefined,
        resolve_inverse_relations: args.resolve_inverse_relations as string | undefined,
      });
      return textContent({ data: rows, ...(hasLang ? { languages } : {}), ...servedNotices(notices) });
    },
  },
  {
    name: 'count_records',
    description: `Count records matching structured filters without fetching data. Also supports fulltext counting with the q parameter.${RESTRICTED_NOT_FOUND}`,
    inputSchema: {
      db: dbParam,
      table: z.string().describe('Target table name'),
      filters: filtersParam,
      lang: mcpBounded.lang,
      q: mcpBounded.q.optional().describe('Fulltext search query to count matching rows instead of filters (max 512 characters)'),
      column: z.string().optional().describe('Column for fulltext count (default: the table\'s transcription or sole FULLTEXT-indexed column; get_schema with this table marks them `fulltext`)'),
    },
    // Counting is not a third query path: it is the ordinary search with `limit: 0`, which
    // both services read as "skip the data query, run only the COUNT". `q` and `filters`
    // are alternatives, not combinable — a fulltext count wins, and any filters passed
    // alongside it are silently ignored (`fulltextSearch` has no filter model).
    handler: async (args) => {
      const db = resolveDb(args);
      if (args.q) {
        const { total } = await fulltextSearch(db, args.table as string, {
          q: args.q as string,
          column: args.column as string | undefined,
          lang: args.lang as string | undefined,
          limit: 0,
          offset: 0,
          withTotal: true,
        });
        return textContent({ total });
      }
      const { total } = await listRecords(db, args.table as string, {
        conditions: toConditions(args.filters),
        lang: args.lang as string | undefined,
        limit: 0,
        offset: 0,
        withTotal: true,
      });
      return textContent({ total });
    },
  },
  {
    name: 'fulltext_search',
    description: `Perform full-text search using MariaDB FULLTEXT indexing. Returns results with relevance scores and highlighted text fragments.${RESTRICTED_NOT_FOUND}`,
    inputSchema: {
      db: dbParam,
      table: z.string().describe('Target table name'),
      q: mcpBounded.q,
      column: z.string().optional().describe('FULLTEXT-indexed column to search (default: the table\'s transcription or sole FULLTEXT-indexed column; get_schema with this table marks them `fulltext`)'),
      lang: mcpBounded.lang,
      limit: mcpBounded.limit,
      offset: mcpBounded.offset,
      count: z.boolean().optional().describe('When true, also return the total count of matching rows'),
      resolve_relations: z.string().optional().describe('JSON object mapping column names to target tables for forward relation resolution'),
      resolve_inverse_relations: z.string().optional().describe('Resolve inverse relations. "true" for auto-load, or JSON mapping like {"rsc170":"images"}'),
    },
    handler: async (args) => {
      const db = resolveDb(args);
      const { rows, total, notices } = await fulltextSearch(db, args.table as string, {
        q: args.q as string,
        column: args.column as string | undefined,
        lang: args.lang as string | undefined,
        limit: (args.limit ?? DEFAULT_LIMIT) as number,
        offset: (args.offset ?? 0) as number,
        withTotal: (args.count ?? false) as boolean,
        resolve_relations: args.resolve_relations as string | undefined,
        resolve_inverse_relations: args.resolve_inverse_relations as string | undefined,
      });
      return textContent({ data: rows, ...(total !== undefined ? { total } : {}), ...servedNotices(notices) });
    },
  },
  {
    name: 'get_text_fragment',
    description: `Extract text fragments from large publication texts (books, thesis, etc.). Returns excerpts with page references and highlighted matches.${RESTRICTED_BLANKED}`,
    inputSchema: {
      db: dbParam,
      table: z.string().describe('Table containing the text (e.g., publications)'),
      section_id: mcpBounded.section_id,
      terms: mcpBounded.terms,
      column: z.string().optional().describe('Column containing the text (default: the table\'s transcription or sole FULLTEXT-indexed column)'),
      lang: mcpBounded.lang,
      max_characters: mcpBounded.max_characters,
      max_occurrences: mcpBounded.max_occurrences,
    },
    handler: async (args) => {
      const db = resolveDb(args);
      const notices: ResolveNotice[] = [];
      const fragments = await textFragments(db, args.table as string, args.section_id as number, {
        terms: args.terms as string,
        column: args.column as string | undefined,
        lang: args.lang as string | undefined,
        max_characters: (args.max_characters ?? DEFAULT_MAX_CHARACTERS) as number,
        max_occurrences: (args.max_occurrences ?? DEFAULT_MAX_OCCURRENCES) as number,
      }, notices);
      return textContent({ data: fragments, ...servedNotices(notices) });
    },
  },
  {
    name: 'get_av_fragment',
    description: `Extract audiovisual fragments matching words. Pass the audiovisual table (its own transcription) or the interview table (searched through every tape it relates to). Returns transcription excerpts with timecodes and, per fragment, the media URLs of its tape (video clip, posterframe, subtitles).${RESTRICTED_BLANKED}`,
    inputSchema: {
      db: dbParam,
      table: z.string().optional().describe(`Table name (default: ${avSchema.table}, the configured AV_TABLE)`),
      section_id: mcpBounded.section_id,
      terms: mcpBounded.terms,
      lang: mcpBounded.lang,
      max_characters: mcpBounded.max_characters,
      max_occurrences: mcpBounded.max_occurrences,
    },
    // The only tool with a default TABLE: the configured interview table (AV_TABLE, which
    // reaches every tape) — the AV path is tied to the configured shape anyway (AV_*), so
    // naming it would be ceremony. Never the ontology default name (RCY-275: with another
    // AV_TABLE the default call read `interview`, a 404 or the wrong table).
    handler: async (args) => {
      const db = resolveDb(args);
      const notices: ResolveNotice[] = [];
      const fragments = await avFragments(db, (args.table as string) || avSchema.table, args.section_id as number, {
        terms: args.terms as string,
        lang: args.lang as string | undefined,
        max_characters: (args.max_characters ?? DEFAULT_MAX_CHARACTERS) as number,
        max_occurrences: (args.max_occurrences ?? DEFAULT_MAX_OCCURRENCES) as number,
      }, notices);
      return textContent({ data: fragments, ...servedNotices(notices) });
    },
  },
  {
    name: 'get_av_indexation_fragment',
    description: `Resolve an indexation locator (from thesaurus) to an audiovisual fragment. section_id is the AUDIOVISUAL record (section_tipo rsc167). Without tc_in/tc_out the tag_id passage is cut between its index marks. Returns transcription, video clip, posterframe and subtitles URLs with timecodes, speakers, and associated thesaurus terms.${RESTRICTED_BLANKED}`,
    inputSchema: {
      db: dbParam,
      section_id: mcpBounded.section_id,
      section_tipo: mcpBounded.section_tipo,
      component_tipo: mcpBounded.component_tipo,
      tag_id: mcpBounded.tag_id,
      tc_in: mcpBounded.tc_in,
      tc_out: mcpBounded.tc_out,
      lang: mcpBounded.lang,
    },
    handler: async (args) => {
      const db = resolveDb(args);
      const notices: ResolveNotice[] = [];
      const result = await getAvIndexationFragment(db, {
        section_id: args.section_id as number,
        section_tipo: args.section_tipo as string | undefined,
        component_tipo: args.component_tipo as string | undefined,
        tag_id: args.tag_id as number | undefined,
        tc_in: args.tc_in as number | undefined,
        tc_out: args.tc_out as number | undefined,
      }, args.lang as string | undefined, notices);
      return textContent({ data: result, ...servedNotices(notices) });
    },
  },
];

export const toolsByName = new Map(tools.map(t => [t.name, t]));

/**
 * The ONE way a tool is invoked — by the MCP transport (server.ts registers this) and
 * by the tests alike. It exists so a failing tool answers with an error *result* the
 * agent can read and act on, rather than a protocol-level exception.
 */
export async function handleToolCall(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = toolsByName.get(name);
  if (!tool) {
    return errorContent(new ValidationError(`Unknown tool: ${name}`));
  }

  try {
    return await tool.handler(parseToolArgs(tool, args));
  } catch (error) {
    return errorContent(error);
  }
}

/**
 * Parse a tool's arguments against ITS OWN declared shape, before the handler body runs.
 *
 * This is the ONE validation: the transport hands the call over as it came (server.ts), so
 * every refusal has the one documented shape (RDA-822). Parsing here makes the schema
 * unbypassable: whatever calls a tool, an over-cap `limit` is refused before a query is
 * built, and a coercible value ("100") arrives at the handler as the number it means.
 *
 * Unknown keys are dropped rather than rejected — an agent that adds a stray argument
 * should get its answer, not a lecture; every argument a handler READS is declared here,
 * so nothing that matters is lost.
 */
function parseToolArgs(tool: ToolDefinition, args: Record<string, unknown>): Record<string, unknown> {
  // The doors' empty-value rule (validators.ts withoutBlankValues, RCZ-202): `"limit": ""` is absent.
  const parsed = z.object(tool.inputSchema).safeParse(withoutBlankValues(args ?? {}));
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map(issue => `${issue.path.join('.') || '(argument)'}: ${issue.message}`)
      .join('; ');
    throw new ValidationError(`Invalid arguments for ${tool.name} — ${detail}`);
  }
  return parsed.data as Record<string, unknown>;
}
