/**
 * SEC7 Wave 7 regression gate — Publication API v2 security & DoS hardening.
 * Covers: SEC7-013, SEC7-045, SEC7-046, SEC7-047, SEC7-048, SEC7-049.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createHandler } from '../src/app';
import { config } from '../src/config';
import {
  MAX_FILTERS,
  MAX_IN_VALUES,
  MAX_LIKE_LENGTH,
  MAX_LIKE_WILDCARDS,
  MAX_OFFSET,
  MAX_SORT_CLAUSES,
} from '../src/constants';
import { resultProbeSql } from '../src/db/result-probe';
import { handleScalarAssets, handleSwaggerAssets } from '../src/routes/docs';
import { clientIp, setSocketIp } from '../src/security/client-ip';
import { estimateResultBytes } from '../src/security/request-budget';
import { withRequestDeadline } from '../src/security/request-deadline';
import { batchConcurrencyLimit } from '../src/services/batch.service';
import { buildWhere, parseFilterParams, parseSort } from '../src/utils/query-params';
import { boundedOffset } from '../src/validators';

describe('SEC7-045 — docs static asset allowlist, methods, caching, and async precompression', () => {
  test('refuses non-allowlisted assets (.map, LICENSE, package.json, index.html)', async () => {
    for (const bad of ['standalone.js.map', 'standalone.esm.js.map', 'index.html']) {
      const res = await handleScalarAssets(new Request(`http://localhost/docs/scalar/${bad}`));
      expect(res.status).toBe(404);
    }
    for (const bad of ['swagger-ui-bundle.js.map', 'LICENSE', 'package.json', 'index.html']) {
      const res = await handleSwaggerAssets(new Request(`http://localhost/docs/swagger/${bad}`));
      expect(res.status).toBe(404);
    }
  });

  test('refuses POST/PUT/DELETE with 405 and Allow: GET, HEAD', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await handleScalarAssets(
        new Request('http://localhost/docs/scalar/standalone.js', { method }),
      );
      expect(res.status).toBe(405);
      expect(res.headers.get('Allow')).toBe('GET, HEAD');
    }
  });

  test('serves allowlisted assets with ETag, 304, Cache-Control, and precompressed gzip', async () => {
    const res = await handleScalarAssets(
      new Request('http://localhost/docs/scalar/style.css', {
        headers: { 'Accept-Encoding': 'gzip' },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Encoding')).toBe('gzip');
    expect(res.headers.get('Cache-Control')).toContain('max-age=');
    const etag = res.headers.get('ETag');
    expect(etag).toBeTruthy();

    const notMod = await handleScalarAssets(
      new Request('http://localhost/docs/scalar/style.css', {
        headers: { 'If-None-Match': etag as string },
      }),
    );
    expect(notMod.status).toBe(304);
    expect((await notMod.arrayBuffer()).byteLength).toBe(0);

    const head = await handleScalarAssets(
      new Request('http://localhost/docs/scalar/style.css', { method: 'HEAD' }),
    );
    expect(head.status).toBe(200);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });
});

describe('SEC7-046 — query DSL bounds across parseFilterParams, parseSort, buildWhere, offset', () => {
  test('caps filter count, IN cardinality, LIKE length/wildcards, sort clauses, and offset', () => {
    const tooManyFilters = new URLSearchParams(
      Array.from({ length: MAX_FILTERS + 1 }, (_, i) => [`filter[f${i}]`, '1'] as [string, string]),
    );
    expect(() => parseFilterParams(tooManyFilters)).toThrow(/Too many filter/);

    const tooManyIn = new URLSearchParams([
      ['filter[id][in]', Array.from({ length: MAX_IN_VALUES + 1 }, (_, i) => String(i)).join('|')],
    ]);
    expect(() => parseFilterParams(tooManyIn)).toThrow(/exceeds max/);

    expect(() =>
      parseFilterParams(new URLSearchParams([['filter[title][like]', 'a'.repeat(MAX_LIKE_LENGTH + 1)]])),
    ).toThrow(/max length/);
    expect(() =>
      parseFilterParams(new URLSearchParams([['filter[title][like]', '%'.repeat(MAX_LIKE_WILDCARDS + 1)]])),
    ).toThrow(/wildcards/);

    expect(() =>
      parseSort(Array.from({ length: MAX_SORT_CLAUSES + 1 }, (_, i) => `f${i}`).join(',')),
    ).toThrow(/Too many sort/);
    expect(parseSort('title,-title,date')).toEqual([
      { field: 'title', direction: 'ASC' },
      { field: 'date', direction: 'ASC' },
    ]);

    expect(boundedOffset.safeParse(MAX_OFFSET).success).toBe(true);
    expect(boundedOffset.safeParse(MAX_OFFSET + 1).success).toBe(false);

    expect(() =>
      buildWhere([
        {
          field: 'id',
          operator: 'in',
          values: Array.from({ length: MAX_IN_VALUES + 1 }, (_, i) => String(i)),
        },
      ]),
    ).toThrow(/exceeds max/);
  });
});

describe('SEC7-047 & SEC7-013 — UTF-8/escape result weighing, OCTET_LENGTH probe, async gzip', () => {
  test('resultProbeSql uses OCTET_LENGTH instead of CHAR_LENGTH', () => {
    const sql = resultProbeSql('SELECT `a` FROM `t`', ['a']);
    expect(sql).toContain('OCTET_LENGTH');
    expect(sql).not.toContain('CHAR_LENGTH');
  });

  test('estimateResultBytes accounts for 3-byte CJK, 4-byte emoji, and 6x control chars', () => {
    expect(estimateResultBytes([{ v: '漢'.repeat(100) }])).toBeGreaterThanOrEqual(300);
    expect(estimateResultBytes([{ v: '😀'.repeat(100) }])).toBeGreaterThanOrEqual(400);
    expect(estimateResultBytes([{ v: '\x01'.repeat(100) }])).toBeGreaterThanOrEqual(600);
  });

  test('compress.ts uses async zlib gzip instead of Bun.gzipSync and honors deadline', async () => {
    const src = readFileSync('src/middleware/compress.ts', 'utf8');
    expect(src).not.toContain('Bun.gzipSync');
    expect(src).toContain('gzipAsync');

    // RDA-423: past the deadline the finished body goes out uncompressed. It is measured through
    // the PRODUCTION chain: the scope used to be opened by this test and by nothing else.
    const saved = config.REQUEST_TIMEOUT_MS;
    config.REQUEST_TIMEOUT_MS = 100;
    try {
      const started = Date.now();
      const chain = createHandler(() => new Promise<Uint8Array>(() => {}));
      const res = await Promise.race([
        chain(new Request('http://localhost/docs/swagger', { headers: { 'Accept-Encoding': 'gzip', 'x-forwarded-for': '198.18.55.1' } })),
        Bun.sleep(3000).then(() => null),
      ]);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(res?.status).toBe(200);
      expect(res?.headers.has('Content-Encoding')).toBe(false);
      expect(await res?.text()).toContain('</html>');
    } finally {
      config.REQUEST_TIMEOUT_MS = saved;
    }
  });
});

describe('SEC7-048 & SEC7-049 — batch concurrency cap, reserve-before-bound, /health nginx & IP validation', () => {
  test('batchConcurrencyLimit stays <= 2', () => {
    expect(batchConcurrencyLimit()).toBeLessThanOrEqual(2);
    expect(batchConcurrencyLimit()).toBeGreaterThanOrEqual(1);
  });

  test('pool.ts reserves connection before computing liveStatementBound', () => {
    const src = readFileSync('src/db/pool.ts', 'utf8');
    const reserveIdx = src.indexOf('const conn = await reserveInTime(pool)');
    expect(reserveIdx).toBeGreaterThan(0);
    const boundIdx = src.indexOf('const limitMs = liveStatementBound()', reserveIdx);
    expect(boundIdx).toBeGreaterThan(reserveIdx);
  });

  test('nginx/dedalo_api.conf uses exact /health match and forwards X-Forwarded-For', () => {
    const conf = readFileSync('nginx/dedalo_api.conf', 'utf8');
    expect(conf).toContain('location = /publication/server_api/v2/health');
    expect(conf).toContain('proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;');
  });

  test('clientIp rejects non-IP or oversized X-Forwarded-For tokens', () => {
    const reqBad = new Request('http://localhost/x', {
      headers: { 'x-forwarded-for': 'SPOOFED_TOKEN_OR_HUGE_' + 'a'.repeat(500) },
    });
    setSocketIp(reqBad, '198.51.100.7');
    expect(clientIp(reqBad, true, 1)).toBe('198.51.100.7');

    const reqGood = new Request('http://localhost/x', {
      headers: { 'x-forwarded-for': '203.0.113.9, 127.0.0.1' },
    });
    setSocketIp(reqGood, '127.0.0.1');
    expect(clientIp(reqGood, true, 2)).toBe('203.0.113.9');

    // Wave 9 delta audit: reject %zone suffix on IPv4 and IPv6 tokens
    const reqV4Zone = new Request('http://localhost/x', {
      headers: { 'x-forwarded-for': '203.0.113.9%spoof1, 127.0.0.1' },
    });
    setSocketIp(reqV4Zone, '198.51.100.8');
    expect(clientIp(reqV4Zone, true, 2)).toBe('198.51.100.8');

    const reqV6Zone = new Request('http://localhost/x', {
      headers: { 'x-forwarded-for': 'fe80::1%eth0, 127.0.0.1' },
    });
    setSocketIp(reqV6Zone, '198.51.100.9');
    expect(clientIp(reqV6Zone, true, 2)).toBe('198.51.100.9');

    const reqBracketedV6 = new Request('http://localhost/x', {
      headers: { 'x-forwarded-for': '[2001:db8::1], 127.0.0.1' },
    });
    setSocketIp(reqBracketedV6, '127.0.0.1');
    expect(clientIp(reqBracketedV6, true, 2)).toBe('2001:db8::1');
  });
});
