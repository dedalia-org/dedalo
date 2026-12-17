/**
 * The provisioner's declaration fixtures — pure data, instance `test`. Paths are the
 * production defaults; pure tests never touch them (the real-fs gate overrides them into
 * `.test-tmp/`, see tests/provision_host_io.test.ts). The configtest binary is not declared:
 * it is derived (layout.ts WEB_CONFIGTEST_CANDIDATES, picked per host).
 */
import type { HostDeclaration } from '../../src/provision/layout';

export function unixDeclaration(): HostDeclaration {
  return {
    instance: 'test',
    listen: { kind: 'unix' },
    agent_user: 'dedalo-pubhost',
    engine_group: 'dedalo',
    agent_dir: '/opt/dedalo/publication/host_agent',
    web: { server: 'apache', unit: 'apache2' },
    v1: { user: 'dedalo-api-v1' },
    state_root: '/srv/dedalo_publication',
    media: { mode: 'shared', root: '/mnt/dedalo_media' },
    php_bin: '/usr/bin/php',
    bun_bin: '/usr/local/bin/bun',
    v2: {
      unit: 'dedalo-publication-api-v2',
      user: 'dedalo-api-v2',
      group: 'dedalo-api-v2',
      health_url: 'http://localhost/health',
    },
  };
}

export function tlsDeclaration(): HostDeclaration {
  const { engine_group: _dropped, ...rest } = unixDeclaration();
  return {
    ...rest,
    listen: { kind: 'tls', host: '10.8.0.2', port: 7443 },
    web: { server: 'nginx', unit: 'nginx' },
  };
}

/**
 * A v2-only site (no `v1` block, so no php_bin and no site.fpm): the recommended shape for a new
 * site — no PHP anywhere. The home layout of example.org, Debian.
 */
export function v2OnlySiteDeclaration(overrides: Partial<HostDeclaration> = {}): HostDeclaration {
  const { v1: _v1, php_bin: _php, ...rest } = unixDeclaration();
  return {
    ...rest,
    agent_dir: '/home/example.org/host_agent',
    state_root: '/home/example.org/dedalo',
    bun_bin: '/home/example.org/.bun/bin/bun',
    site: { domain: 'example.org', os_family: 'debian' },
    ...overrides,
  };
}
