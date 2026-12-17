/**
 * RCZ-049 (owner ruling 2026-12-16) — v2 on a per-instance UNIX SOCKET: the declaration's side.
 *
 *   - the sockets are DERIVED from the instance name (never declared): the live unit's and one per
 *     scratch slot, each in its own systemd RuntimeDirectory= under /run/dedalo_publication_v2/<instance>;
 *   - the agent's V2_SOCKET is the live one, and the agent's scratch path for a slot is exactly the
 *     template's (one derivation, two readers);
 *   - a declaration still carrying `v2.port` is REFUSED by name with what to do — by the schema and by
 *     derive() — never silently ignored; a health URL with a port (or a loopback IP) too.
 */
import { describe, expect, test } from 'bun:test';
import type { HostDeclaration } from '../src/provision/layout';
import {
  derive,
  LayoutError,
  V2_PORT_RETIRED,
  V2_SCRATCH_SLOTS,
  v2ScratchSocket,
  v2Sockets,
} from '../src/provision/layout';
import { DeclarationError, parseDeclaration } from '../src/provision/schema';
import { unixDeclaration } from './fixtures/provision_declaration';

function withV2(extra: Record<string, unknown>): HostDeclaration {
  const decl = unixDeclaration();
  return { ...decl, v2: { ...decl.v2, ...extra } } as HostDeclaration;
}

function layoutRefusal(decl: HostDeclaration): LayoutError {
  try {
    derive(decl);
  } catch (error) {
    if (error instanceof LayoutError) return error;
    throw error;
  }
  throw new Error('derive accepted the declaration');
}

describe('the v2 sockets are derived from the instance', () => {
  test('live and scratch sockets, each under its own runtime directory', () => {
    const layout = derive(unixDeclaration());
    expect(layout.v2.sockets).toEqual({
      instanceDir: '/run/dedalo_publication_v2/test',
      live: '/run/dedalo_publication_v2/test/live/v2.sock',
      liveRuntimeDirectory: 'dedalo_publication_v2/test/live',
      scratchRuntimeDirectory: 'dedalo_publication_v2/test/scratch%i',
    });
    expect(layout.envVars.V2_SOCKET).toBe('/run/dedalo_publication_v2/test/live/v2.sock');
    expect('port' in layout.v2).toBe(false);
  });

  test("the agent's scratch socket for a slot is the template's RuntimeDirectory with that slot", () => {
    const sockets = v2Sockets('museum_org');
    for (let slot = 0; slot < V2_SCRATCH_SLOTS; slot += 1) {
      const fromTemplate = `/run/${sockets.scratchRuntimeDirectory.replace('%i', String(slot))}/v2.sock`;
      expect(v2ScratchSocket(sockets.live, slot)).toBe(fromTemplate);
    }
    expect(() => v2ScratchSocket(sockets.live, V2_SCRATCH_SLOTS)).toThrow('slot');
    expect(() => v2ScratchSocket(sockets.live, -1)).toThrow('slot');
  });

  test('a sun_path fits even for the longest instance name (32 characters)', () => {
    const longest = `a${'b'.repeat(31)}`;
    expect(Buffer.byteLength(v2ScratchSocket(v2Sockets(longest).live, 3))).toBeLessThan(104);
  });
});

describe('a retired v2.port is refused by name', () => {
  test('derive() names the field and what to do', () => {
    const error = layoutRefusal(withV2({ port: 3100 }));
    expect(error.field).toBe('v2.port');
    expect(error.reason).toBe(V2_PORT_RETIRED);
    expect(V2_PORT_RETIRED).toContain("Remove 'v2.port'");
  });

  test('the schema says the same, never an anonymous unrecognized key', () => {
    try {
      parseDeclaration(withV2({ port: 3100 }), '/etc/dedalo_publication_host/test.json');
      throw new Error('accepted');
    } catch (error) {
      expect(error).toBeInstanceOf(DeclarationError);
      const issues = (error as DeclarationError).issues;
      expect(issues).toEqual([{ path: 'v2', message: V2_PORT_RETIRED }]);
    }
  });

  test('a health URL with a port, or on a loopback IP, is refused', () => {
    const ported = layoutRefusal(withV2({ health_url: 'http://localhost:3100/health' }));
    expect([ported.field, ported.reason.includes(V2_PORT_RETIRED)]).toEqual(['v2.health_url', true]);
    const ip = layoutRefusal(withV2({ health_url: 'http://127.0.0.1/health' }));
    expect([ip.field, ip.reason]).toEqual(['v2.health_url', expect.stringContaining('http://localhost<path>')]);
    expect(derive(withV2({ health_url: 'http://localhost/health' })).v2.healthUrl).toBe('http://localhost/health');
  });
});
