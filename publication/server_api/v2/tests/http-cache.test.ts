import { describe, test, expect } from 'bun:test';
import { withHttpCache, cacheControlFor } from '../src/middleware/http-cache';
import { config, isAuthRequired } from '../src/config';
import { withCompression } from '../src/middleware/compress';

const BASE = `http://localhost:3100${config.BASE_PATH}`;

function jsonHandler(body: unknown, status = 200) {
  return async () => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('withHttpCache', () => {
  test('adds ETag and Cache-Control to cacheable GET responses', async () => {
    const handler = withHttpCache(jsonHandler({ data: [1, 2, 3] }));
    const res = await handler(new Request(`${BASE}/databases`));

    expect(res.status).toBe(200);
    expect(res.headers.get('ETag')).toMatch(/^W\/"[0-9a-f]+"$/);
    expect(res.headers.get('Cache-Control')).toBe(`public, max-age=${config.CACHE_MAX_AGE}`);
    expect(res.headers.get('Vary')).toBe('Accept-Encoding');
  });

  test('ETag is stable for identical bodies and changes with content', async () => {
    const handler = withHttpCache(jsonHandler({ a: 1 }));
    const first = await handler(new Request(`${BASE}/databases`));
    const second = await handler(new Request(`${BASE}/databases`));
    expect(first.headers.get('ETag')).toBe(second.headers.get('ETag'));

    const other = await withHttpCache(jsonHandler({ a: 2 }))(new Request(`${BASE}/databases`));
    expect(other.headers.get('ETag')).not.toBe(first.headers.get('ETag'));
  });

  test('returns 304 when If-None-Match matches', async () => {
    const handler = withHttpCache(jsonHandler({ a: 1 }));
    const first = await handler(new Request(`${BASE}/databases`));
    const etag = first.headers.get('ETag')!;

    const revalidated = await handler(new Request(`${BASE}/databases`, {
      headers: { 'If-None-Match': etag },
    }));
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get('ETag')).toBe(etag);
    expect(await revalidated.text()).toBe('');
  });

  test('304 matching handles lists, strong-form tags, and *', async () => {
    const handler = withHttpCache(jsonHandler({ a: 1 }));
    const first = await handler(new Request(`${BASE}/databases`));
    const etag = first.headers.get('ETag')!;
    const strong = etag.replace(/^W\//, '');

    for (const header of [`"zzz", ${etag}`, strong, '*']) {
      const res = await handler(new Request(`${BASE}/databases`, {
        headers: { 'If-None-Match': header },
      }));
      expect(res.status).toBe(304);
    }
  });

  test('mismatched If-None-Match returns 200 with body', async () => {
    const handler = withHttpCache(jsonHandler({ a: 1 }));
    const res = await handler(new Request(`${BASE}/databases`, {
      headers: { 'If-None-Match': 'W/"deadbeef"' },
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ a: 1 });
  });

  test('skips non-GET requests', async () => {
    const handler = withHttpCache(jsonHandler({ a: 1 }));
    const res = await handler(new Request(`${BASE}/batch`, { method: 'POST' }));
    expect(res.headers.get('ETag')).toBeNull();
  });

  test('skips non-200 responses', async () => {
    const handler = withHttpCache(jsonHandler({ error: true }, 404));
    const res = await handler(new Request(`${BASE}/databases`));
    expect(res.headers.get('ETag')).toBeNull();
  });

  test('skips /health', async () => {
    const handler = withHttpCache(jsonHandler({ status: 'ok' }));
    const res = await handler(new Request(`${BASE}/health`));
    expect(res.headers.get('ETag')).toBeNull();
  });

  test('skips non-JSON content types', async () => {
    const handler = withHttpCache(async () => new Response(new Uint8Array([1, 2]), {
      headers: { 'Content-Type': 'image/png' },
    }));
    const res = await handler(new Request(`${BASE}/docs/swagger/x.png`));
    expect(res.headers.get('ETag')).toBeNull();
  });
});

// RCD-29: with API_KEYS set, a 200 was emitted `public, max-age=60` with only
// `Vary: Accept-Encoding` — a CDN/proxy_cache (which treats X-API-Key as an ordinary
// header, not Authorization) then served the keyed body to a keyless client.
describe('withHttpCache under API key auth (RCD-29)', () => {
  const bigBody = { data: 'x'.repeat(4096) };

  function varyTokens(res: Response): string[] {
    return (res.headers.get('Vary') || '').split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
  }

  test('auth required: private, never public, and Vary names X-API-Key', async () => {
    const handler = withHttpCache(jsonHandler({ a: 1 }), { authRequired: true });
    const res = await handler(new Request(`${BASE}/databases`, { headers: { 'X-API-Key': 'k' } }));
    const cc = res.headers.get('Cache-Control') || '';
    expect(cc).not.toContain('public');
    expect(cc.split(',').map(t => t.trim())).toContain('private');
    expect(varyTokens(res)).toEqual(['accept-encoding', 'x-api-key']);
    expect(res.headers.get('ETag')).toMatch(/^W\/"[0-9a-f]+"$/);
  });

  test('auth required + CACHE_MAX_AGE semantics kept for the private cache', async () => {
    const res = await withHttpCache(jsonHandler({ a: 1 }), { authRequired: true })(new Request(`${BASE}/databases`));
    const expected = config.CACHE_MAX_AGE > 0 ? `private, max-age=${config.CACHE_MAX_AGE}` : 'private, no-cache';
    expect(res.headers.get('Cache-Control')).toBe(expected);
  });

  test('auth required: the 304 carries the same private policy and Vary', async () => {
    const handler = withHttpCache(jsonHandler({ a: 1 }), { authRequired: true });
    const etag = (await handler(new Request(`${BASE}/databases`))).headers.get('ETag')!;
    const res = await handler(new Request(`${BASE}/databases`, { headers: { 'If-None-Match': etag } }));
    expect(res.status).toBe(304);
    expect(res.headers.get('Cache-Control')).not.toContain('public');
    expect(varyTokens(res)).toContain('x-api-key');
  });

  test('open API: unchanged public policy, no X-API-Key in Vary', async () => {
    const res = await withHttpCache(jsonHandler({ a: 1 }), { authRequired: false })(new Request(`${BASE}/databases`));
    const expected = config.CACHE_MAX_AGE > 0 ? `public, max-age=${config.CACHE_MAX_AGE}` : 'no-cache';
    expect(res.headers.get('Cache-Control')).toBe(expected);
    expect(varyTokens(res)).toEqual(['accept-encoding']);
  });

  test('the gzip layer keeps X-API-Key in Vary (does not overwrite it)', async () => {
    const handler = withCompression(withHttpCache(jsonHandler(bigBody), { authRequired: true }));
    const res = await handler(new Request(`${BASE}/databases`, { headers: { 'Accept-Encoding': 'gzip' } }));
    expect(res.headers.get('Content-Encoding')).toBe('gzip');
    expect(varyTokens(res)).toEqual(['accept-encoding', 'x-api-key']);
    expect(res.headers.get('Cache-Control')).not.toContain('public');
  });

  test('gzip layer on an open API: Vary stays a single Accept-Encoding', async () => {
    const handler = withCompression(withHttpCache(jsonHandler(bigBody), { authRequired: false }));
    const res = await handler(new Request(`${BASE}/databases`, { headers: { 'Accept-Encoding': 'gzip' } }));
    expect(varyTokens(res)).toEqual(['accept-encoding']);
  });

  test('the default follows the configured API_KEYS', async () => {
    const res = await withHttpCache(jsonHandler({ a: 1 }))(new Request(`${BASE}/databases`));
    expect(varyTokens(res).includes('x-api-key')).toBe(isAuthRequired);
  });

  test('cacheControlFor: both modes x both max-age regimes', () => {
    expect(cacheControlFor(false, 60)).toBe('public, max-age=60');
    expect(cacheControlFor(false, 0)).toBe('no-cache');
    expect(cacheControlFor(true, 60)).toBe('private, max-age=60');
    expect(cacheControlFor(true, 0)).toBe('private, no-cache');
  });

  test('a process started WITH API_KEYS defaults to the private policy', () => {
    const script = `
      const { withHttpCache } = await import('./src/middleware/http-cache.ts');
      const h = withHttpCache(async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }));
      const { config } = await import('./src/config.ts');
      const r = await h(new Request('http://localhost' + config.BASE_PATH + '/databases'));
      console.log(JSON.stringify([r.headers.get('Cache-Control'), r.headers.get('Vary')]));
    `;
    const out = Bun.spawnSync(['bun', '-e', script], {
      cwd: new URL('..', import.meta.url).pathname,
      env: { ...process.env, API_KEYS: 'rcd29-key' },
    });
    const [cc, vary] = JSON.parse(out.stdout.toString().trim().split('\n').pop()!);
    expect(cc).toStartWith('private');
    expect(vary).toBe('Accept-Encoding, X-API-Key');
  });
});
