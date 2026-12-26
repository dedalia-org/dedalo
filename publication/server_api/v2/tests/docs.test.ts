import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { config } from '../src/config';
import { cacheControlFor } from '../src/middleware/http-cache';
import {
  handleDocs,
  handleOpenApiSpec,
  handleScalarAssets,
  handleScalarUI,
  handleSwaggerAssets,
  handleSwaggerUI,
  packageRootOf,
} from '../src/routes/docs';

const BASE = `http://localhost:3100${config.BASE_PATH}`;

describe('Docs routes', () => {
  test('docs landing page is HTML', async () => {
    const res = await handleDocs(new Request(`${BASE}/docs`));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(await res.text()).toContain('swagger');
  });

  test('Swagger UI page references local assets', async () => {
    const res = await handleSwaggerUI(new Request(`${BASE}/docs/swagger`));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('/docs/swagger/swagger-ui.css');
    expect(body).toContain('/openapi.yaml');
  });

  test('Scalar page references local assets', async () => {
    const res = await handleScalarUI(new Request(`${BASE}/docs/scalar`));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('/docs/scalar/standalone.js');
  });

  test('OpenAPI spec is served as YAML', async () => {
    const res = await handleOpenApiSpec(new Request(`${BASE}/openapi.yaml`));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('yaml');
    const body = await res.text();
    expect(body).toContain('openapi: 3.1.0');
    expect(body).toContain('/{db}/tables/{table}/records');
  });

  test('OpenAPI search operation documents the lang parameter the route accepts', async () => {
    const body = await (await handleOpenApiSpec(new Request(`${BASE}/openapi.yaml`))).text();
    const start = body.indexOf('  /{db}/tables/{table}/search:');
    expect(start).toBeGreaterThan(-1);
    const searchOperation = body.slice(start, body.indexOf('\n  /', start + 1));
    expect(searchOperation).toContain("$ref: '#/components/parameters/Lang'");
  });

  test('every operation declares the answers any route can give (RDA-824)', async () => {
    const spec = Bun.YAML.parse(await (await handleOpenApiSpec(new Request(`${BASE}/openapi.yaml`))).text()) as {
      paths: Record<string, Record<string, { responses: Record<string, { $ref?: string }> }>>;
      components: { responses: Record<string, unknown> };
    };
    const operations = Object.entries(spec.paths).flatMap(([path, methods]) => Object.values(methods).map(({ responses }) => ({ path, responses })));
    expect(operations.length).toBeGreaterThan(10);
    for (const { path, responses } of operations) {
      const refs = Object.entries(responses).map(([status, { $ref }]) => [status, $ref?.split('/').pop()]);
      expect({ path, refs }).toEqual({
        path,
        refs: expect.arrayContaining([
          ['401', 'Unauthorized'],
          ['429', 'TooManyRequests'],
          ['500', 'InternalServerError'],
          ['504', 'GatewayTimeout'],
        ]),
      });
      for (const [, name] of refs) if (name !== undefined) expect(Object.keys(spec.components.responses)).toContain(name);
      // A route that names a table can refuse the name.
      if (path.includes('{table}')) expect(Object.keys(responses)).toContain('400');
    }
  });

  test('the renderer packages are found under a path a URL encodes (RDA-826)', () => {
    expect(packageRootOf('file:///srv/D%C3%A9dalo%20web/node_modules/swagger-ui-dist/index.js')).toBe(
      '/srv/Dédalo web/node_modules/swagger-ui-dist',
    );
    expect(packageRootOf('file:///srv/a/node_modules/@scalar/api-reference/dist/index.js')).toBe('/srv/a/node_modules/@scalar/api-reference');
  });

  test('Swagger assets are served from node_modules', async () => {
    const res = await handleSwaggerAssets(new Request(`${BASE}/docs/swagger/swagger-ui.css`));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/css');
  });

  test('missing assets return 404', async () => {
    const res = await handleSwaggerAssets(new Request(`${BASE}/docs/swagger/nope.js`));
    expect(res.status).toBe(404);
  });

  test('path traversal is rejected', async () => {
    const res = await handleSwaggerAssets(new Request(`${BASE}/docs/swagger/..%2Fpackage.json`));
    expect([400, 404]).toContain(res.status);
  });

  test('Scalar assets resolve style.css and standalone.js', async () => {
    const css = await handleScalarAssets(new Request(`${BASE}/docs/scalar/style.css`));
    expect(css.status).toBe(200);

    const js = await handleScalarAssets(new Request(`${BASE}/docs/scalar/standalone.js`));
    expect(js.status).toBe(200);
    expect(js.headers.get('Content-Type')).toBe('application/javascript');
  });

  // RCD-29 follow-up: every surface that tells an integrator the caching contract must name
  // BOTH regimes the code emits — the open `public` one and the keyed `private` one (with the
  // `X-API-Key` Vary) — spelled by cacheControlFor itself, so a code change re-reds the docs.
  test('caching contract in every doc surface names the keyed private regime the code emits', async () => {
    const SENTINEL = 987654;
    const spell = (authRequired: boolean, maxAge: number) =>
      cacheControlFor(authRequired, maxAge).replace(String(SENTINEL), 'N');
    const required = [spell(false, SENTINEL), spell(true, SENTINEL), spell(true, 0), 'X-API-Key'];

    const spec = await (await handleOpenApiSpec(new Request(`${BASE}/openapi.yaml`))).text();
    const between = (text: string, startMarker: string, endMarker: string) => {
      const start = text.indexOf(startMarker);
      expect(start).toBeGreaterThan(-1);
      const end = text.indexOf(endMarker, start + startMarker.length);
      return text.slice(start, end === -1 ? undefined : end);
    };
    const repoRoot = join(import.meta.dir, '..', '..', '..', '..');
    const readme = await Bun.file(join(import.meta.dir, '..', 'README.md')).text();
    const fragmentsDoc = await Bun.file(
      join(repoRoot, 'docs/diffusion/publication_api/v2/search_and_fragments.md'),
    ).text();

    const surfaces: Record<string, string> = {
      'openapi info ## Caching': between(spec, '## Caching', '\n    ## '),
      'openapi components.headers.CacheControl': between(spec, '    CacheControl:', '\n    ETag:\n').split('\n  schemas:')[0]!,
      'README ### Caching': between(readme, '### Caching', '\n### '),
      'search_and_fragments Caching bullet': between(fragmentsDoc, '- **Caching**', '\n- **'),
    };
    const missing: string[] = [];
    for (const [name, text] of Object.entries(surfaces)) {
      for (const needle of required) if (!text.includes(needle)) missing.push(`${name}: ${needle}`);
    }
    expect(missing).toEqual([]);
  });
});
