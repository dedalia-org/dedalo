import { describe, expect, test } from 'bun:test';
import {
  avSchema,
  config,
  dbNameSet,
  dbNames,
  ENVIRONMENT_KEYS,
  environmentSchema,
  parseList,
  sqlIdentifier,
  sqlIdentifierList,
} from '../src/config';

describe('config', () => {
  test('parseList splits, trims and drops empty entries', () => {
    expect(parseList('a, b ,c')).toEqual(['a', 'b', 'c']);
    expect(parseList('')).toEqual([]);
    expect(parseList(' , ,x')).toEqual(['x']);
  });

  test('dbNames is non-empty and mirrored in dbNameSet', () => {
    expect(dbNames.length).toBeGreaterThan(0);
    for (const name of dbNames) {
      expect(dbNameSet.has(name)).toBe(true);
    }
  });

  test('numeric settings have sane bounds', () => {
    expect(config.CACHE_MAX_AGE).toBeGreaterThanOrEqual(0);
    expect(config.REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(0);
    expect(config.DB_POOL_MAX).toBeGreaterThan(0);
  });
});

describe('AV schema config', () => {
  // These name tables/columns that get INTERPOLATED into SQL (a table name cannot be
  // a bound parameter), so the identifier grammar is what keeps them safe. It is
  // enforced at boot: a bad value must fail the process, never reach a query.
  const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

  // The SCHEMA's defaults, not the loaded config: a local .env may set any AV_* key.
  test('defaults to the published oral-history shape (diffusion = v1) so a standard publication needs no config', () => {
    const defaults = environmentSchema.parse({});
    expect({
      media: defaults.AV_MEDIA_TABLE,
      transcription: defaults.AV_TRANSCRIPTION_COLUMN,
      video: defaults.AV_VIDEO_COLUMN,
      subtitles: defaults.AV_SUBTITLES_COLUMN,
      interview: defaults.AV_TABLE,
      interviewMedia: defaults.AV_INTERVIEW_MEDIA_COLUMN,
      interviewSpeaker: defaults.AV_INTERVIEW_SPEAKER_COLUMN,
      speaker: defaults.AV_SPEAKER_TABLE,
      // Unset: discovered per database from the schema (thesaurus names are per install).
      thesaurus: defaults.AV_THESAURUS_TABLES,
    }).toEqual({
      media: 'audiovisual',
      transcription: 'rsc36',
      video: 'video',
      subtitles: 'subtitles',
      interview: 'interview',
      interviewMedia: 'audiovisual',
      interviewSpeaker: 'informant',
      speaker: 'informant',
      thesaurus: undefined,
    });
    // An empty value is unset too (the deployment guide's Default column).
    expect(environmentSchema.parse({ AV_THESAURUS_TABLES: ' ' }).AV_THESAURUS_TABLES).toBeUndefined();
    expect(environmentSchema.safeParse({ AV_THESAURUS_TABLES: 'a,b;drop' }).success).toBe(false);
  });

  test('RESTRICTED_TERMS: empty is off; anything that is not a list of term_ids stops the boot', () => {
    const parsed = (value: string) => environmentSchema.safeParse({ RESTRICTED_TERMS: value });
    expect(environmentSchema.parse({}).RESTRICTED_TERMS).toBeUndefined();
    expect(environmentSchema.parse({ RESTRICTED_TERMS: ' ' }).RESTRICTED_TERMS).toBeUndefined();
    for (const good of ['ts1_5583', ' ts1_5583 , hierarchy1_246']) expect(parsed(good).success, good).toBe(true);
    // The JSON list of API v1's AR_RESTRICTED_TERMS included: copied over, it must not pass for "nothing".
    for (const bad of [',', 'ts1_5583,', 'ts1', '5583', 'ts1_', '["ts1_5583"]', 'ts1_5583;ts1_2', "ts1_1' OR '1", 'false']) {
      expect(parsed(bad).success, bad).toBe(false);
    }
  });

  test('every configured identifier is a plain SQL identifier', () => {
    const identifiers = [
      avSchema.mediaTable,
      avSchema.transcriptionColumn,
      avSchema.videoColumn,
      avSchema.subtitlesColumn,
      avSchema.table,
      avSchema.interviewMediaColumn,
      avSchema.interviewSpeakerColumn,
      avSchema.speakerTable,
      ...(avSchema.thesaurusTables ?? []),
    ];

    for (const identifier of identifiers) {
      expect(identifier).toMatch(SQL_IDENTIFIER);
    }
  });

  test('the loaded config exposes the AV keys it validated', () => {
    expect(config.AV_TABLE).toMatch(SQL_IDENTIFIER);
    expect(avSchema.thesaurusTables === null || Array.isArray(avSchema.thesaurusTables)).toBe(true);
  });
});

describe('the SQL-identifier grammar itself (AV_* env values)', () => {
  // These assert the SCHEMA, not the loaded config, because since zod 4 a
  // `.default()` value is not re-validated: a boot that takes every AV_* default
  // never runs these checks, so the config assertions above can no longer prove
  // the guard works. What is interpolated into SQL deserves a direct test.
  test('sqlIdentifier accepts a plain identifier and nothing else', () => {
    for (const good of ['interview', '_private', 'rsc36', 'A1']) {
      expect(sqlIdentifier.safeParse(good).success).toBe(true);
    }
    for (const bad of ['1abc', 'a b', 'a;drop table x', 'a-b', 'a.b', '', 'a"b', "a'b"]) {
      expect(sqlIdentifier.safeParse(bad).success).toBe(false);
    }
  });

  test('sqlIdentifierList accepts a comma-separated list, rejects any bad member', () => {
    for (const good of ['ts_themes', 'a,b,c', ' a , b ', 'a,,b']) {
      expect(sqlIdentifierList.safeParse(good).success).toBe(true);
    }
    // One bad member poisons the whole list — the list is interpolated as a unit.
    for (const bad of ['ts_themes,a;drop', 'a,b c', 'a,1b', 'a,b-c']) {
      expect(sqlIdentifierList.safeParse(bad).success).toBe(false);
    }
  });
});

describe('a value that cannot work stops the boot (RDA-858)', () => {
  const accepts = (key: string, value: string) => environmentSchema.safeParse({ [key]: value }).success;

  test.each(['RATE_LIMIT_RPM', 'DB_POOL_MAX', 'MAX_BODY_SIZE', 'PORT', 'DB_PORT'])('%s: a whole number from 1', (key) => {
    for (const bad of ['0', '-1', '1.5', 'many']) expect({ bad, ok: accepts(key, bad) }).toEqual({ bad, ok: false });
    for (const good of ['1', '60', '3100']) expect({ good, ok: accepts(key, good) }).toEqual({ good, ok: true });
  });

  test('a port has a last number', () => {
    for (const key of ['PORT', 'DB_PORT']) expect([accepts(key, '65535'), accepts(key, '65536')]).toEqual([true, false]);
  });

  test('MCP_PATH is a path the router can meet', () => {
    for (const bad of ['mcp', '/mcp/', '/', '/a b', '/../mcp']) expect({ bad, ok: accepts('MCP_PATH', bad) }).toEqual({ bad, ok: false });
    for (const good of ['/mcp', '/agents/mcp']) expect({ good, ok: accepts('MCP_PATH', good) }).toEqual({ good, ok: true });
  });
});

describe('an EMPTY variable takes the documented default (RCY-350)', () => {
  // deployment.md: "The Default column is the value applied when the variable is absent or
  // empty." `REQUEST_TIMEOUT_MS=` used to parse as 0 — the time bounds of the anonymous API off.
  const defaults = environmentSchema.parse({}) as Record<string, unknown>;
  // The keys whose empty value is its own documented meaning.
  const KEPT: Record<string, unknown> = { BASE_PATH: '', DB_NAMES: '' };

  test('the census is the schema: every key is checked', () => {
    expect(ENVIRONMENT_KEYS.length).toBeGreaterThan(30);
    expect(ENVIRONMENT_KEYS).toContain('REQUEST_TIMEOUT_MS');
  });

  for (const blank of ['', '  ']) {
    test(`every key set to ${JSON.stringify(blank)} parses to its default (or its documented empty meaning)`, () => {
      for (const key of ENVIRONMENT_KEYS) {
        const parsed = environmentSchema.safeParse({ [key]: blank });
        const expected = key in KEPT ? (blank === '' ? KEPT[key] : undefined) : defaults[key];
        if (expected === undefined && key in KEPT) continue; // '  ' for a kept key: its own grammar decides
        expect({ key, ok: parsed.success, value: parsed.success ? (parsed.data as Record<string, unknown>)[key] : null })
          .toEqual({ key, ok: true, value: expected });
      }
    });
  }

  test('the time bounds in particular: an empty value is 10 s, an explicit 0 still disables', () => {
    const blank = environmentSchema.parse({ REQUEST_TIMEOUT_MS: '', DB_STATEMENT_TIMEOUT_MS: '' });
    expect([blank.REQUEST_TIMEOUT_MS, blank.DB_STATEMENT_TIMEOUT_MS]).toEqual([10000, 10000]);
    const zero = environmentSchema.parse({ REQUEST_TIMEOUT_MS: '0', DB_STATEMENT_TIMEOUT_MS: '0' });
    expect([zero.REQUEST_TIMEOUT_MS, zero.DB_STATEMENT_TIMEOUT_MS]).toEqual([0, 0]);
  });
});
