/**
 * THE v2 MOUNT PATH: the web include and the v2 process agree, from one layout.
 *
 * Measured 2026-11-28 on a one-machine host: the include proxied `site.api_paths.v2/` to
 * `http://127.0.0.1:<port>/` (prefix STRIPPED) and v2 ran with its default BASE_PATH, so every
 * docs self-link pointed at a path the site does not serve. Now the include passes the public
 * path to v2 unchanged and both v2 units start the process with `BASE_PATH=<that path>`.
 *
 * Measured as outcomes, not spellings: for each server, the include's proxy rule is APPLIED to
 * a public request path (Apache: `<Location L>` + `ProxyPass T` sends `T + rest`; nginx:
 * `location L` + `proxy_pass` with a URI replaces L by it, without one passes the path as is),
 * and the path v2 receives must be the public one and carry the BASE_PATH the units set — so v2's
 * self-links (BASE_PATH + route) are the public URLs. Apache and nginx, the default and a custom
 * `site.api_paths.v2`, a v1+v2 and a v2-only site.
 */
import { describe, expect, test } from 'bun:test';
import type { AgentLayout, HostDeclaration } from '../src/provision/layout';
import { runtimeBun } from '../src/provision/agent_runtime';
import { derive } from '../src/provision/layout';
import { apacheWebInclude, nginxWebInclude, v2MountPath } from '../src/provision/render/web_include';
import { v2ExecStart, v2ScratchUnitRenderer, v2UnitRenderer } from '../src/provision/render/unit_v2';
import { FIXTURE_FACTS } from './fixtures/provision_facts';
import { tlsDeclaration, unixDeclaration, v2OnlySiteDeclaration } from './fixtures/provision_declaration';

function withSite(base: HostDeclaration, server: 'apache' | 'nginx', v2Path?: string): HostDeclaration {
  return {
    ...base,
    ...(server === 'apache' ? {} : { web: { ...base.web, server: 'nginx', unit: 'nginx' } }),
    site: {
      domain: 'museum.example.org',
      fpm: { flavor: 'debian', version: '8.2' },
      ...(v2Path === undefined ? {} : { api_paths: { v2: v2Path } }),
    },
  } as HostDeclaration;
}

function v2OnlyWith(v2Path?: string): HostDeclaration {
  const decl = v2OnlySiteDeclaration();
  return { ...decl, site: { ...decl.site!, ...(v2Path === undefined ? {} : { api_paths: { v2: v2Path } }) } } as HostDeclaration;
}

const CASES: { name: string; layout: AgentLayout; expected: string }[] = [
  { name: 'apache, default path', layout: derive(withSite(unixDeclaration(), 'apache')), expected: '/dedalo/publication/server_api/v2' },
  { name: 'apache, custom path', layout: derive(withSite(unixDeclaration(), 'apache', '/museo/api/v2')), expected: '/museo/api/v2' },
  { name: 'nginx, default path', layout: derive(withSite(tlsDeclaration(), 'nginx')), expected: '/dedalo/publication/server_api/v2' },
  { name: 'nginx, custom path', layout: derive(withSite(tlsDeclaration(), 'nginx', '/museo/api/v2')), expected: '/museo/api/v2' },
  { name: 'v2-only apache, default path', layout: derive(v2OnlyWith()), expected: '/dedalo/publication/server_api/v2' },
  { name: 'v2-only apache, custom path', layout: derive(v2OnlyWith('/p/v2')), expected: '/p/v2' },
];

/** The path v2 receives for a public request path, by the include's own rule (null: the rule does not match). */
function upstreamPath(layout: AgentLayout, publicPath: string): string | null {
  if (layout.web.server === 'apache') {
    const body = apacheWebInclude(layout);
    const location = /^<Location (\S+)>$/m.exec(body)?.[1];
    // RCZ-049: `ProxyPass unix:<socket>|http://localhost<path>/` — the socket, then the URL mod_proxy sends.
    const proxied = /^\s*ProxyPass\s+unix:(\S+)\|(\S+)$/m.exec(body);
    const reverse = /^\s*ProxyPassReverse\s+(\S+)$/m.exec(body)?.[1];
    expect(location).toBeDefined();
    expect(proxied?.[1]).toBe(layout.v2.sockets.live);
    const target = proxied?.[2];
    expect(reverse).toBe(target); // the Location/redirect rewrite maps back over the same URL
    if (!publicPath.startsWith(location!)) return null;
    return new URL(target! + publicPath.slice(location!.length)).pathname;
  }
  const body = nginxWebInclude(layout);
  const block = /^location (\^~ )?(\S+) \{\n([\s\S]*?)^\}$/m.exec(body.slice(body.indexOf('# Publication API v2')));
  expect(block).not.toBeNull();
  // nginx precedence: a plain prefix location loses to ANY matching regex location of the site
  // (`location ~* \.(css|js)$`), so the docs assets would never reach v2. Only `^~` stops the
  // regex search: without it this mount does not own its paths.
  if (block![1] !== '^~ ') return null;
  const location = block![2]!;
  const proxy = /^\s*proxy_pass (\S+);$/m.exec(block![3]!)?.[1];
  expect(proxy).toBeDefined();
  if (!publicPath.startsWith(location)) return null;
  // RCZ-049: `proxy_pass http://unix:<socket>:<uri>` — the socket, then the URI (if any).
  const unix = /^http:\/\/unix:([^:]+):(\/\S*)?$/.exec(proxy!);
  expect(unix?.[1]).toBe(layout.v2.sockets.live);
  // nginx: a proxy_pass WITH a URI replaces the matched location prefix by it; WITHOUT one the path passes as is.
  const uri = unix?.[2];
  return uri !== undefined ? uri + publicPath.slice(location.length) : publicPath;
}

/** BASE_PATH as env(1) sets it in an ExecStart line (null when absent). */
function basePathOf(execStart: string): string | null {
  return /\sBASE_PATH=(\S+)\s/.exec(` ${execStart} `)?.[1] ?? null;
}

function execStartOf(body: string): string {
  const line = body.split('\n').find(l => l.startsWith('ExecStart='));
  expect(line).toBeDefined();
  return line!.slice('ExecStart='.length);
}

describe('the include and the v2 process name ONE mount path', () => {
  for (const { name, layout, expected } of CASES) {
    test(name, () => {
      expect(layout.web.server).toBe(name.includes('nginx') ? 'nginx' : 'apache');
      expect(v2MountPath(layout)).toBe(expected);
      const unit = execStartOf(v2UnitRenderer.render(layout, FIXTURE_FACTS)[0]!.body);
      const scratch = execStartOf(v2ScratchUnitRenderer.render(layout, FIXTURE_FACTS)[0]!.body);
      expect(basePathOf(unit)).toBe(expected);
      expect(basePathOf(scratch)).toBe(expected);
      // BASE_PATH is an env(1) assignment BEFORE the program (after it, it would be an argument to bun).
      // The program is root's runtime copy of Bun (RCZ-057), never bun_bin.
      expect(unit.indexOf(runtimeBun(layout))).toBeGreaterThan(0);
      expect(unit.indexOf('BASE_PATH=')).toBeLessThan(unit.indexOf(runtimeBun(layout)));
      for (const route of ['/', '/docs', '/docs/swagger', '/docs/swagger/swagger-ui.css', '/openapi.yaml', '/health']) {
        const publicPath = `${expected}${route}`;
        const upstream = upstreamPath(layout, publicPath);
        // The prefix is kept: v2 receives the public path, which carries its BASE_PATH, so the
        // router strips it to `route` and every self-link (BASE_PATH + route) is the public URL.
        expect(upstream).toBe(publicPath);
        expect(upstream!.startsWith(`${basePathOf(unit)}/`)).toBe(true);
        expect(upstream!.slice(basePathOf(unit)!.length)).toBe(route);
      }
      // A path outside the mount never reaches v2 through this rule.
      expect(upstreamPath(layout, '/elsewhere/docs')).toBeNull();
    });
  }

  test('no site: no include, and the units carry no BASE_PATH (v2.env, the operator\'s, decides)', () => {
    const layout = derive(unixDeclaration());
    expect(layout.site).toBeNull();
    expect(v2MountPath(layout)).toBeNull();
    expect(basePathOf(v2ExecStart(layout))).toBeNull();
    expect(basePathOf(execStartOf(v2UnitRenderer.render(layout, FIXTURE_FACTS)[0]!.body))).toBeNull();
  });
});
