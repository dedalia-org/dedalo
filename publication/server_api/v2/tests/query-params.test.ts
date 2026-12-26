import { describe, expect, test } from 'bun:test';
import { MAX_FILTERS } from '../src/constants';
import { ValidationError } from '../src/errors';
import { buildOrder, buildWhere, parseFilterParams, parseSort } from '../src/utils/query-params';

const params = (qs: string) => new URLSearchParams(qs);

describe('parseFilterParams', () => {
  test('parses filter[field]=value as eq', () => {
    const conditions = parseFilterParams(params('filter[code]=OH-001'));
    expect(conditions).toEqual([{ field: 'code', operator: 'eq', values: ['OH-001'] }]);
  });

  test('parses filter[field][op]=value', () => {
    const conditions = parseFilterParams(params('filter[code][like]=OH-%25'));
    expect(conditions).toEqual([{ field: 'code', operator: 'like', values: ['OH-%'] }]);
  });

  test('parses multiple conditions as AND', () => {
    const conditions = parseFilterParams(params('filter[code][like]=OH-%25&filter[lang]=lg-eng'));
    expect(conditions.length).toBe(2);
    expect(conditions[0].field).toBe('code');
    expect(conditions[1]).toEqual({ field: 'lang', operator: 'eq', values: ['lg-eng'] });
  });

  test('repeated same-field keys produce separate conditions (range)', () => {
    const conditions = parseFilterParams(params('filter[date][gte]=1936&filter[date][lte]=1939'));
    expect(conditions).toEqual([
      { field: 'date', operator: 'gte', values: ['1936'] },
      { field: 'date', operator: 'lte', values: ['1939'] },
    ]);
  });

  test('values containing ":" and "," need no escaping', () => {
    const conditions = parseFilterParams(params('filter[title]=a:b,c'));
    expect(conditions[0].values).toEqual(['a:b,c']);
  });

  test('in operator splits pipe-separated values', () => {
    const conditions = parseFilterParams(params('filter[section_id][in]=1|2|3'));
    expect(conditions[0]).toEqual({ field: 'section_id', operator: 'in', values: ['1', '2', '3'] });
  });

  test('is_null ignores the value', () => {
    const conditions = parseFilterParams(params('filter[parent][is_null]='));
    expect(conditions[0]).toEqual({ field: 'parent', operator: 'is_null', values: [] });
  });

  test('ignores non-filter params', () => {
    const conditions = parseFilterParams(params('limit=10&sort=title&filter[code]=x'));
    expect(conditions.length).toBe(1);
  });

  test('rejects bare filter= param', () => {
    expect(() => parseFilterParams(params('filter=code:eq:x'))).toThrow(ValidationError);
  });

  test('rejects malformed filter key', () => {
    expect(() => parseFilterParams(params('filter[code][eq][extra]=x'))).toThrow(ValidationError);
  });

  test('rejects unknown operator', () => {
    expect(() => parseFilterParams(params('filter[code][lke]=x'))).toThrow(ValidationError);
  });

  test('rejects invalid field identifier', () => {
    expect(() => parseFilterParams(params('filter[co;de]=x'))).toThrow(ValidationError);
    expect(() => parseFilterParams(params('filter[1abc]=x'))).toThrow(ValidationError);
  });

  test('rejects empty in list', () => {
    expect(() => parseFilterParams(params('filter[id][in]='))).toThrow(ValidationError);
  });

  test('empty params produce no conditions', () => {
    expect(parseFilterParams(params(''))).toEqual([]);
  });
});

describe('parseSort', () => {
  test('plain field is ascending', () => {
    expect(parseSort('title')).toEqual([{ field: 'title', direction: 'ASC' }]);
  });

  test('leading minus is descending', () => {
    expect(parseSort('-date')).toEqual([{ field: 'date', direction: 'DESC' }]);
  });

  test('multiple fields', () => {
    expect(parseSort('title,-section_id')).toEqual([
      { field: 'title', direction: 'ASC' },
      { field: 'section_id', direction: 'DESC' },
    ]);
  });

  test('rejects invalid identifier', () => {
    expect(() => parseSort('title;DROP')).toThrow(ValidationError);
  });

  test('empty string yields no clauses', () => {
    expect(parseSort('')).toEqual([]);
    expect(parseSort(' , ')).toEqual([]);
  });
});

describe('buildWhere', () => {
  test('builds parameterized clauses for all operators', () => {
    const { sql, params: p } = buildWhere([
      { field: 'a', operator: 'eq', values: ['1'] },
      { field: 'b', operator: 'ne', values: ['2'] },
      { field: 'c', operator: 'gt', values: ['3'] },
      { field: 'd', operator: 'gte', values: ['4'] },
      { field: 'e', operator: 'lt', values: ['5'] },
      { field: 'f', operator: 'lte', values: ['6'] },
      { field: 'g', operator: 'like', values: ['x%'] },
      { field: 'h', operator: 'in', values: ['7', '8'] },
      { field: 'i', operator: 'not_in', values: ['9'] },
      { field: 'j', operator: 'is_null', values: [] },
      { field: 'k', operator: 'is_not_null', values: [] },
    ], new Map(['c', 'd', 'e', 'f'].map(name => [name, 'int'])));
    expect(sql).toBe(
      '`a` = ? AND `b` != ? AND `c` > ? AND `d` >= ? AND `e` < ? AND `f` <= ? AND `g` LIKE ? AND `h` IN (?,?) AND `i` NOT IN (?) AND `j` IS NULL AND `k` IS NOT NULL',
    );
    expect(p).toEqual(['1', '2', 3, 4, 5, 6, 'x%', '7', '8', '9']);
  });

  test('range operands: numbers bind as numbers (BC years in text columns), the rest as text', () => {
    const bound = (value: string) => buildWhere([{ field: 'd', operator: 'gte', values: [value] }]).params[0];
    expect(bound('-150')).toBe(-150);
    expect(bound('2.5')).toBe(2.5);
    expect(bound('1936-05-01')).toBe('1936-05-01');
    expect(bound('12a')).toBe('12a');
    expect(bound('99999999999999999999')).toBe('99999999999999999999');
    // equality keeps text: '0012' must not match '12'
    expect(buildWhere([{ field: 'd', operator: 'eq', values: ['0012'] }]).params[0]).toBe('0012');
  });

  /** One predicate over a column of `type`. */
  const on = (type: string | undefined, operator: string, ...values: string[]) =>
    buildWhere([{ field: 'd', operator, values }], new Map(type === undefined ? [] : [['d', type]]));

  // RDA-440: MariaDB reads a cell with no number as 0, so it matched every range that holds 0.
  test('a numeric range on a text column admits only cells that begin with a number', () => {
    const { sql, params: p } = on('text', 'gte', '-150');
    expect(sql).toBe("(`d` REGEXP '^[[:space:]]*[-+]?[.]?[0-9]' AND `d` >= ?)");
    expect(p).toEqual([-150]);
    expect(on('text', 'gte', '1936-05-01').sql).toBe('`d` >= ?'); // a text comparison: no guard
    expect(on('int', 'gte', '-150').sql).toBe('`d` >= ?');
  });

  // RDA-440: 'true' against a TINYINT was 0, i.e. the FALSE rows.
  test.each(['eq', 'ne', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte'])('a numeric column takes true/false as 1/0 and refuses other text (%s)', (operator) => {
    expect(on('tinyint', operator, 'true').params).toEqual([1]);
    expect(on('tinyint', operator, 'FALSE').params).toEqual([0]);
    for (const bad of ['yes', '', '12 coins']) {
      expect(() => on('int', operator, bad)).toThrow('Filter on "d": the column is numeric (int) and the value is not a number');
    }
    expect(Number(on('decimal', operator, '-2.5').params[0])).toBe(-2.5);
    expect(on('varchar', 'eq', 'true').params).toEqual(['true']); // text is text
  });

  // RDA-559: a year bound as the number 1936 matched no DATE at all.
  test.each([
    ['date', 'gte', '1936', '1936-00-00'],
    ['date', 'lt', '1936', '1936-00-00'],
    ['date', 'lte', '1939', '1939-12-31'],
    ['date', 'gt', '1939', '1939-12-31'],
    ['date', 'gte', '1936-02', '1936-02-00'],
    ['date', 'lte', '1936-02', '1936-02-29'],
    ['date', 'lte', '1935-02', '1935-02-28'],
    ['date', 'lte', '150', '0150-12-31'],
    ['date', 'lte', '1936-05-01', '1936-05-01'],
    ['date', 'lte', '1936-00-00', '1936-00-00'],
    ['datetime', 'lte', '1939', '1939-12-31 23:59:59.999999'],
    ['datetime', 'lte', '1939-05-01', '1939-05-01 23:59:59.999999'],
    ['datetime', 'gte', '1939-05-01', '1939-05-01'],
    ['timestamp', 'gt', '2020-05-06T07:08:09', '2020-05-06 07:08:09'],
    ['date', 'eq', '1936-05-01', '1936-05-01'],
    ['date', 'in', '1936-00-00', '1936-00-00'],
  ])('a %s column: %s %s compares with %s', (type, operator, value, bound) => {
    expect(on(type, operator, value).params).toEqual([bound]);
  });

  test('a temporal column refuses what is no date, naming the form it expects', () => {
    for (const bad of ['-150', 'abc', '1936-13', '1936-02-30', '19360501', '1936-05-01 25:00']) {
      expect(() => on('date', 'gte', bad)).toThrow('expected YYYY, YYYY-MM or YYYY-MM-DD');
    }
    expect(() => on('date', 'eq', '1936')).toThrow('expected YYYY-MM-DD'); // an equality needs a whole date
  });

  // RDA-495: the caller's 25 are counted at the doors; the server's own predicates come on top.
  test('the backstop leaves room for the predicates the server adds, and no more', () => {
    const many = (count: number) => Array.from({ length: count }, (_, i) => ({ field: `f${i}`, operator: 'eq', values: ['1'] }));
    expect(() => buildWhere(many(MAX_FILTERS + 2))).not.toThrow();
    expect(() => buildWhere(many(MAX_FILTERS + 3))).toThrow('Too many filter conditions (max 25)');
  });

  test('empty conditions produce empty sql', () => {
    expect(buildWhere([])).toEqual({ sql: '', params: [] });
  });

  test('field names are validated even when conditions are built programmatically', () => {
    expect(() => buildWhere([{ field: 'x; DROP TABLE', operator: 'eq', values: ['1'] }])).toThrow(ValidationError);
  });
});

describe('buildOrder', () => {
  test('builds quoted ORDER BY', () => {
    expect(buildOrder([
      { field: 'title', direction: 'ASC' },
      { field: 'date', direction: 'DESC' },
    ])).toBe('`title` ASC, `date` DESC');
  });

  test('empty clauses produce empty string', () => {
    expect(buildOrder([])).toBe('');
  });
});
