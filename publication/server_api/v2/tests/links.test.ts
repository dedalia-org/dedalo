import { describe, expect, test } from 'bun:test';
import { MAX_LIMIT, MAX_OFFSET } from '../src/constants';
import { buildLinkHeader } from '../src/utils/links';
import { listRecordsQuerySchema } from '../src/validators';

const url = (qs: string) =>
  new URL(`http://localhost:3100/publication/server_api/v2/db/tables/interview/records${qs}`);

describe('buildLinkHeader', () => {
  test('emits next when a full page was returned (no total)', () => {
    const link = buildLinkHeader(url('?limit=10'), 10, 0, 10);
    expect(link).toContain('rel="next"');
    expect(link).toContain('offset=10');
    expect(link).not.toContain('rel="prev"');
  });

  test('no next when the page was short', () => {
    const link = buildLinkHeader(url('?limit=10'), 10, 0, 5);
    expect(link).toBeUndefined();
  });

  test('uses total when available', () => {
    const withMore = buildLinkHeader(url('?limit=10&count=true'), 10, 0, 10, 25);
    expect(withMore).toContain('rel="next"');

    const lastPage = buildLinkHeader(url('?limit=10&offset=20&count=true'), 10, 20, 5, 25);
    expect(lastPage).not.toContain('rel="next"');
    expect(lastPage).toContain('rel="prev"');
  });

  test('emits prev with clamped offset', () => {
    const link = buildLinkHeader(url('?limit=10&offset=5'), 10, 5, 10);
    expect(link).toContain('rel="prev"');
    expect(link).toContain('offset=0');
  });

  test('preserves base path, filters and sort in links', () => {
    const link = buildLinkHeader(url('?filter%5Bcode%5D%5Blike%5D=OH-%25&sort=-date&limit=10'), 10, 0, 10);
    expect(link).toContain('/publication/server_api/v2/');
    expect(link).toContain('filter%5Bcode%5D%5Blike%5D=OH-%25');
    expect(link).toContain('sort=-date');
  });

  // G3-R1-publication#5-1: SEC7-184 capped `offset`, and the last pages went on advertising a next that answers 400.
  test('every next it gives is one the request validator accepts, and the walk ends at the cap', () => {
    for (const limit of [1, 30, 100, 999, MAX_LIMIT]) {
      for (const total of [undefined, 5_000_000]) {
        // the last windows of a full walk, and the cap itself
        const last = Math.floor(MAX_OFFSET / limit) * limit;
        for (const offset of [0, last - 2 * limit, last - limit, last, MAX_OFFSET]) {
          const link = buildLinkHeader(url(`?limit=${limit}&offset=${offset}`), limit, offset, limit, total);
          const next = /<([^>]+)>; rel="next"/.exec(link ?? '')?.[1];
          expect([limit, offset, next !== undefined]).toEqual([limit, offset, offset + limit <= MAX_OFFSET]);
          if (next === undefined) continue;
          const query = Object.fromEntries(new URL(next, 'http://localhost').searchParams);
          expect(listRecordsQuerySchema.safeParse(query).success).toBe(true);
        }
      }
    }
  });

  test('returns undefined for limit=0', () => {
    expect(buildLinkHeader(url('?limit=0'), 0, 0, 0, 100)).toBeUndefined();
  });
});
