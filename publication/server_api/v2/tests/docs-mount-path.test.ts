/**
 * THE DOCS SURFACE UNDER A MOUNT PATH — measured on the real process, not on a handler.
 *
 * A publication host serves v2 under `site.api_paths.v2` (default `/dedalo/publication/server_api/v2`).
 * The measured failure (2026-11-28): /docs loaded, its links pointed at the v2 DEFAULT prefix;
 * Swagger derived its prefix from the (proxy-stripped) request path, so its CSS, both bundles
 * and the spec URL pointed at the site root — 404s, a blank page.
 *
 * The gate: boot `src/index.ts` with BASE_PATH set (empty, the default, a publication host's),
 * load each docs page both the way a prefix-keeping proxy delivers it (the path WITH the
 * prefix) and by direct loopback access (WITHOUT it), and require that EVERY href/src/url the
 * page names is under BASE_PATH and answers 200 from that same server. The served spec's
 * `servers` must name the mount path too.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Subprocess } from 'bun';
import { stripBasePath } from '../src/utils/base-path';
import { basePathSchema } from '../src/config';
import { apiPathProblem } from '../../../host_agent/src/provision/layout';
import { withDeploymentServers } from '../src/routes/docs';

const V2_ROOT = new URL('..', import.meta.url).pathname;
const PAGES = ['/docs', '/docs/swagger', '/docs/scalar'] as const;

function freePort(): number {
  const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

/** Every URL a page makes the browser load or follow: href, src, and the renderers' `url:` spec option. */
function referencedUrls(page: string): string[] {
  const urls: string[] = [];
  for (const match of page.matchAll(/\b(?:href|src)="([^"]*)"/g)) urls.push(match[1]!);
  for (const match of page.matchAll(/\burl:\s*'([^']*)'/g)) urls.push(match[1]!);
  return urls.filter(url => !url.startsWith('data:'));
}

async function boot(basePath: string): Promise<{ origin: string; child: Subprocess }> {
  const port = freePort();
  const child = Bun.spawn(['bun', 'src/index.ts'], {
    cwd: V2_ROOT,
    env: { ...process.env, BASE_PATH: basePath, HOST: '127.0.0.1', PORT: String(port), RATE_LIMIT_RPM: '100000', NODE_ENV: 'test' },
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      const res = await fetch(`${origin}${basePath}/docs`);
      if (res.status === 200) return { origin, child };
    } catch {
      // not listening yet
    }
    if (child.exitCode !== null || Date.now() > deadline) {
      child.kill();
      const stderr = await new Response(child.stderr as ReadableStream).text();
      throw new Error(`v2 did not serve ${basePath}/docs (exit ${child.exitCode}): ${stderr.slice(0, 2000)}`);
    }
    await Bun.sleep(100);
  }
}

for (const basePath of ['', '/publication/server_api/v2', '/dedalo/publication/server_api/v2']) {
  describe(`BASE_PATH='${basePath}'`, () => {
    let server: { origin: string; child: Subprocess };
    beforeAll(async () => {
      server = await boot(basePath);
    });
    afterAll(() => {
      server?.child.kill();
    });

    for (const page of PAGES) {
      for (const [mode, requestPath] of [
        ['prefix-keeping proxy', `${basePath}${page}`],
        ['direct loopback access', page],
      ] as const) {
        test(`${page} (${mode}): every referenced URL is under BASE_PATH and answers 200`, async () => {
          const res = await fetch(`${server.origin}${requestPath}`);
          expect(res.status).toBe(200);
          const urls = referencedUrls(await res.text());
          expect(urls.length).toBeGreaterThan(0);
          const failures: string[] = [];
          for (const url of urls) {
            if (!url.startsWith(`${basePath}/`)) {
              failures.push(`${url}: not under '${basePath}/'`);
              continue;
            }
            const status = (await fetch(`${server.origin}${url}`)).status;
            if (status !== 200) failures.push(`${url}: ${status}`);
          }
          expect(failures).toEqual([]);
        });
      }
    }

    test('the served spec names this mount path in servers, and the docs pages load the spec that says so', async () => {
      const spec = await (await fetch(`${server.origin}${basePath}/openapi.yaml`)).text();
      expect(spec).toMatch(new RegExp(`^servers:\\n  - url: ${(basePath || '/').replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\n`, 'm'));
      expect(spec).not.toContain('Default Apache deployment');
    });
  });
}

describe('base-path helpers', () => {
  test('strip: the whole path or a segment boundary only; a path without the prefix is unchanged', () => {
    const base = '/dedalo/publication/server_api/v2';
    expect(stripBasePath(base, base)).toBe('/');
    expect(stripBasePath(`${base}/`, base)).toBe('/');
    expect(stripBasePath(`${base}/docs/swagger`, base)).toBe('/docs/swagger');
    expect(stripBasePath(`${base}x/docs`, base)).toBe(`${base}x/docs`);
    expect(stripBasePath('/docs', base)).toBe('/docs');
    expect(stripBasePath('/docs', '')).toBe('/docs');
  });

  test('BASE_PATH grammar: empty or /segment…; quotes, spaces, dot segments and a trailing slash refused', () => {
    for (const ok of ['', '/v2', '/dedalo/publication/server_api/v2', '/a.b/c~d/e-f_g']) expect(basePathSchema.safeParse(ok).success).toBe(true);
    for (const bad of ['/', 'v2', '/v2/', '//v2', '/a/../b', '/a/./b', "/v2'", '/v2"', '/v 2', '/v2<', '/v2%2f', '/v2?x', '/v2#x']) {
      expect(basePathSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("the publication host's API path grammar never admits a BASE_PATH v2 refuses (the unit renders one into the other)", () => {
    // Every candidate the agent's apiPathProblem accepts must pass basePathSchema, or v2 dies at
    // boot after the agent rendered the declared site.api_paths.v2 into its unit.
    const segments = ['a', 'v2', '.', '..', '', 'a.b', 'x-y_z', '~u'];
    const candidates = new Set<string>(['/dedalo/publication/server_api/v2', '/a//b', '/a/./b', '/a/.', '/a/']);
    for (const one of segments) for (const two of segments) candidates.add(`/${one}/${two}`);
    for (const one of segments) candidates.add(`/${one}`);
    let accepted = 0;
    for (const path of candidates) {
      if (apiPathProblem(path) !== null) continue;
      accepted += 1;
      expect({ path, v2: basePathSchema.safeParse(path).success }).toEqual({ path, v2: true });
    }
    expect(accepted).toBeGreaterThan(10); // the grid is not vacuous
    for (const refused of ['/a//b', '/a/./b', '/a/.', '/a/..', '/a/']) expect(apiPathProblem(refused)).not.toBeNull();
  });

  test('servers rewrite: exactly one block, or it throws', () => {
    const spec = 'openapi: 3.1.0\nservers:\n  - url: /publication/server_api/v2\n    description: Default Apache deployment\n\ntags: []\n';
    expect(withDeploymentServers(spec, '/x/v2')).toContain('servers:\n  - url: /x/v2\n    description: This deployment (BASE_PATH)\n\ntags');
    expect(withDeploymentServers(spec, '')).toContain('  - url: /\n');
    expect(() => withDeploymentServers('openapi: 3.1.0\n', '/x')).toThrow(/found 0/);
    expect(() => withDeploymentServers(`${spec}${spec}`, '/x')).toThrow(/found 2/);
  });
});
