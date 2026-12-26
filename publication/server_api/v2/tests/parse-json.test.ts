import { afterEach, describe, expect, test } from 'bun:test';
import { dbNames } from '../src/config';
import { decodeRows, invalidateColumnFormats } from '../src/db/column-formats';
import { __setTestDbExecute } from '../src/db/pool';
import { parseJsonStrings } from '../src/utils/parse-json';

describe('parseJsonStrings', () => {
  test('parses JSON array strings in row data', () => {
    const row = { section_id: 25, lang: 'lg-eng', type_data: '["3390","6584","18080","18325"]' } as Record<string, unknown>;
    const result = parseJsonStrings(row);
    expect(result.type_data).toEqual(['3390', '6584', '18080', '18325']);
    expect(result.section_id).toBe(25);
    expect(result.lang).toBe('lg-eng');
  });

  test('parses JSON object strings in row data', () => {
    const row = { id: 1, config: '{"key":"value","count":42}' } as Record<string, unknown>;
    const result = parseJsonStrings(row);
    expect(result.config).toEqual({ key: 'value', count: 42 });
  });

  test('leaves non-JSON strings unchanged', () => {
    const row = { id: 1, title: 'Hello World', code: 'OH-001' } as Record<string, unknown>;
    const result = parseJsonStrings(row);
    expect(result.title).toBe('Hello World');
    expect(result.code).toBe('OH-001');
  });

  test('leaves numbers and nulls unchanged', () => {
    const row = { id: 1, count: 42, label: null } as Record<string, unknown>;
    const result = parseJsonStrings(row);
    expect(result.id).toBe(1);
    expect(result.count).toBe(42);
    expect(result.label).toBeNull();
  });

  test('handles arrays of rows', () => {
    const rows = [
      { id: 1, data: '["a","b"]' },
      { id: 2, data: '["c","d"]' },
    ] as Record<string, unknown>[];
    const result = parseJsonStrings(rows);
    expect((result[0] as Record<string, unknown>).data).toEqual(['a', 'b']);
    expect((result[1] as Record<string, unknown>).data).toEqual(['c', 'd']);
  });

  test('handles nested JSON strings', () => {
    const row = { id: 1, nested: '{"inner":["x","y"]}' } as Record<string, unknown>;
    const result = parseJsonStrings(row);
    expect(result.nested).toEqual({ inner: ['x', 'y'] });
  });

  test('handles invalid JSON strings gracefully', () => {
    const row = { id: 1, broken: '[not valid json' } as Record<string, unknown>;
    const result = parseJsonStrings(row);
    expect(result.broken).toBe('[not valid json');
  });

  test('handles empty string', () => {
    const row = { id: 1, empty: '' } as Record<string, unknown>;
    const result = parseJsonStrings(row);
    expect(result.empty).toBe('');
  });

  // RDA-439, a column with no declaration: cataloguing brackets mark supplied data. Decoded,
  // `[1936.50]` lost a digit and the brackets.
  test.each(['[1936]', '[12]', '[1936.50]', '[90071992547409931]', '[1, 2]', '[-3]'])('bracketed numbers are text: %s', (value) => {
    expect(parseJsonStrings({ v: value }).v).toBe(value);
  });

  test('what diffusion writes as JSON still decodes', () => {
    const row = { a: '["1","2"]', b: '[]', c: '[{"id":1}]', d: '[[1,2],[3,4]]', e: '{"n":1}', f: '[null]' } as Record<string, unknown>;
    expect(parseJsonStrings(row)).toEqual({ a: ['1', '2'], b: [], c: [{ id: 1 }], d: [[1, 2], [3, 4]], e: { n: 1 }, f: [null] });
  });

  test('handles booleans in JSON', () => {
    const row = { id: 1, flags: '[true,false,true]' } as Record<string, unknown>;
    const result = parseJsonStrings(row);
    expect(result.flags).toEqual([true, false, true]);
  });

  test('handles null values', () => {
    const result = parseJsonStrings(null);
    expect(result).toBeNull();
  });

  test('handles undefined values', () => {
    const result = parseJsonStrings(undefined);
    expect(result).toBeUndefined();
  });

  test('mutates the row in place and returns the same reference', () => {
    const row = { id: 1, data: '["a","b"]' } as Record<string, unknown>;
    const result = parseJsonStrings(row);
    expect(result).toBe(row); // same object, not a rebuilt copy
    expect(row.data).toEqual(['a', 'b']); // original was mutated
  });

  test('mutates objects nested inside array elements in place', () => {
    const rows = [{ id: 1, meta: '{"inner":["x","y"]}' }] as Record<string, unknown>[];
    const result = parseJsonStrings(rows);
    expect(result).toBe(rows);
    expect(result[0]).toBe(rows[0]);
    expect(rows[0].meta).toEqual({ inner: ['x', 'y'] });
  });

  test('does not re-parse JSON nested within an already-parsed value', () => {
    // value within parsed JSON that itself looks like JSON stays a string,
    // matching a single JSON.parse pass
    const row = { id: 1, data: '{"raw":"[1,2]"}' } as Record<string, unknown>;
    const result = parseJsonStrings(row);
    expect(result.data).toEqual({ raw: '[1,2]' });
  });

  test('leaves prose that merely opens with a bracket alone', () => {
    // Real transcriptions start like this. They are text, not JSON candidates.
    const row = {
      id: 1,
      transcription: '[sic] the witness described the events of 1936',
      note: '{ handwritten in the margin',
    } as Record<string, unknown>;

    const result = parseJsonStrings(row);

    expect(result.transcription).toBe('[sic] the witness described the events of 1936');
    expect(result.note).toBe('{ handwritten in the margin');
  });

  test('still parses genuine JSON columns', () => {
    const row = {
      relations: '[{"section_id":1}]',
      properties: '{"lang":"lg-spa"}',
    } as Record<string, unknown>;

    const result = parseJsonStrings(row);

    expect(result.relations).toEqual([{ section_id: 1 }]);
    expect(result.properties).toEqual({ lang: 'lg-spa' });
  });
});
// RDA-439: the engine DECLARES each published column in `publication_schema`; the declaration
// decides, never the look of the cell. Round trip on a real MariaDB: the engine's
// test/unit/diffusion_publication_schema_native.test.ts.
describe('decodeRows — the declared column format decides', () => {
  const FORMATS = { objects: { ids: 'json', dating: 'text' } };
  const DB = dbNames[0] as string;
  let reads = 0;

  /** The seam's `publication_schema`: a row, or the error its read answers. */
  function publish(data: unknown): void {
    invalidateColumnFormats();
    reads = 0;
    __setTestDbExecute(async (_db, sql) => {
      if (!sql.includes('publication_schema')) throw new Error(`unexpected statement: ${sql}`);
      reads++;
      if (data instanceof Error) throw data;
      return data === null ? [] : [{ data }];
    });
  }

  afterEach(() => {
    __setTestDbExecute(null);
    invalidateColumnFormats();
  });

  const cells = () => [{ section_id: 1, ids: '[12]', dating: '[12]', other: '[12]', rel: '["1"]' }];

  test('json: a list of bare numbers is a list; text: never decoded; undeclared: the value-shape rule', async () => {
    publish(JSON.stringify({ dd_relations: {}, column_formats: FORMATS }));
    expect(await decodeRows(DB, 'objects', cells())).toEqual([
      { section_id: 1, ids: [12], dating: '[12]', other: '[12]', rel: ['1'] },
    ] as never);
    const text = [{ dating: '["a"]' }, { dating: '{"a":1}' }];
    expect(await decodeRows(DB, 'objects', structuredClone(text))).toEqual(text);
    expect(reads).toBe(1); // cached
  });

  test('null, or a format this API does not know, declares nothing: the value-shape rule', async () => {
    publish(JSON.stringify({ column_formats: { objects: { ids: null, dating: 'yaml' } } }));
    expect(await decodeRows(DB, 'objects', [{ ids: '[12]', dating: '["a"]' }])).toEqual([
      { ids: '[12]', dating: ['a'] },
    ] as never);
    expect(await decodeRows(DB, 'objects', [{ ids: '["1"]' }])).toEqual([{ ids: ['1'] }] as never);
  });

  test('a json cell that is not one JSON value stays the text it is', async () => {
    publish(JSON.stringify({ column_formats: FORMATS }));
    const rows = [{ ids: '[12] | [13]' }, { ids: '[sic]' }, { ids: 'plain' }];
    expect(await decodeRows(DB, 'objects', structuredClone(rows))).toEqual(rows);
  });

  test('names match whatever case the request wrote them in, own keys only', async () => {
    publish(JSON.stringify({ column_formats: FORMATS }));
    expect(await decodeRows(DB, 'Objects', [{ IDS: '[12]' }])).toEqual([{ IDS: [12] }] as never);
    expect(await decodeRows(DB, 'constructor', [{ toString: '["1"]' }])).toEqual([{ toString: ['1'] }] as never);
  });

  const UNDECLARED: [string, unknown][] = [
    ['no table (errno 1146)', Object.assign(new Error('no such table'), { errno: 1146 })],
    ['no row', null],
    ['a row older than the declarations', JSON.stringify({ dd_relations: { sec1: 'objects' } })],
    ['an unreadable row', '{broken'],
    ['a malformed declaration', JSON.stringify({ column_formats: ['objects'] })],
  ];
  test.each(UNDECLARED)('nothing declared — %s: numbers in brackets are text, other JSON is decoded', async (_name, data) => {
    publish(data);
    const expected = [{ section_id: 1, ids: '[12]', dating: '[12]', other: '[12]', rel: ['1'] }];
    expect(await decodeRows(DB, 'objects', cells())).toEqual(expected as never);
    expect(await decodeRows(DB, 'objects', cells())).toEqual(expected as never);
    expect(reads).toBe(1); // the absence is cached too
  });

  test('a failed read of the declarations fails the request: never a guessed shape', async () => {
    publish(new Error('server has gone away'));
    await expect(decodeRows(DB, 'objects', cells())).rejects.toThrow('server has gone away');
  });

  test('rows with no cell that could be JSON cost no statement', async () => {
    publish(null);
    await decodeRows(DB, 'objects', [{ section_id: 1, title: 'plain' }]);
    expect(reads).toBe(0);
  });
});
