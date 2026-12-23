/**
 * The two systemd units, rendered from Task 8's derived layout (the unix/apache and
 * tls/nginx fixture declarations).
 */
import { describe, expect, test } from 'bun:test';
import { CREDENTIAL_KEYS, ENV_FILE_VAR } from '../src/config';
import { parseStamp } from '../src/provision/hash';
import type { AgentLayout } from '../src/provision/layout';
import { derive, LayoutError, MODES, SERVICE_TOKEN_CREDENTIAL, SYSTEMD_FLOOR } from '../src/provision/layout';
import {
  AGENT_ENV_FILE_VAR,
  agentUnitGroups,
  agentUnitRenderer,
  NGINX_CONFIGTEST_WRITE_PATHS,
  NNP_IMPLYING_DIRECTIVES,
} from '../src/provision/render/unit_agent';
import { PUBHOST_GROUP } from '../src/provision/layout';
import { SYSTEMD_DIRECTIVE_FLOORS, checkDirectives, floorRow, formOf } from '../src/provision/render/systemd_floors';
import { hostMapUnitRenderer } from '../src/provision/render/host_map_unit';
import { anySiblingHomeBound } from '../src/provision/siblings';
import { ENV_BIN, v2ScratchUnitRenderer, v2UnitRenderer } from '../src/provision/render/unit_v2';
import { tlsDeclaration, unixDeclaration } from './fixtures/provision_declaration';
import { FIXTURE_FACTS, FIXTURE_TOKEN } from './fixtures/provision_facts';

const UNIX = derive(unixDeclaration());
const TLS = derive(tlsDeclaration());
const directives = (body: string) => body.split('\n').filter(line => /^[A-Za-z]+=/.test(line));
const agentUnit = (layout: AgentLayout) => agentUnitRenderer.render(layout, FIXTURE_FACTS)[0]!;
const v2Unit = (layout: AgentLayout) => v2UnitRenderer.render(layout, FIXTURE_FACTS)[0]!;

/** API v2's own tree (owner decision 2026-12-23, item 15): outside the state root, the agent installs releases in it. */
const V2_WRITE = 'ReadWritePaths=/var/lib/dedalo_publication_host/_host/api_v2/test';

describe('agent unit', () => {
  // RCZ-047 follow-up: a rotation killed inside its closed-directory window is reopened by root's
  // rotator BEFORE the agent starts — every start (boot, apply, automatic restart) — not an hour later.
  test("wants root's audit rotator and is ordered after it (Wants, never Requires; never ExecStartPre=+)", () => {
    for (const layout of [UNIX, TLS]) {
      const lines = directives(agentUnit(layout).body);
      const rotator = `${layout.agentUnitName}-audit-rotate.service`;
      expect(lines).toContain(`Wants=${rotator}`);
      expect(lines).toContain(`After=${rotator}`);
      expect(lines.filter(line => line.startsWith('Requires=') || line.startsWith('ExecStartPre=+'))).toEqual([]);
    }
  });

  test('one stamped root 0644 unit that reloads systemd, restarts the agent, is enabled and started', () => {
    const a = agentUnit(UNIX);
    expect([a.path, a.owner, a.group, a.mode]).toEqual([
      '/etc/systemd/system/dedalo-publication-host-test.service',
      'root',
      'root',
      0o644,
    ]);
    expect(parseStamp(a.body)?.kind).toBe('unit_agent');
    expect(a.effects).toEqual(['daemon_reload', 'restart_agent']);
    expect(a.service).toEqual({ unit: 'dedalo-publication-host-test', start: true });
    expect(a.validate).toBeNull();
  });

  // RCZ-057 (owner ruling 2026-12-16): root's runtime copy, never agent_dir or bun_bin.
  test("root's runtime copy (its bun, its code), the state root writable, the env file NAMED, the token a credential", () => {
    const d = directives(agentUnit(UNIX).body);
    // `current`: the link to the version serving (finding 7) — systemd follows it at each start.
    const copy = '/var/lib/dedalo_publication_host/_host/runtime/test/current';
    expect(d).toContain('User=dedalo-pubhost');
    expect(d).toContain(`WorkingDirectory=${copy}`);
    expect(d).toContain(`ExecStart=${copy}/bun --no-env-file --no-install --config=${copy}/empty.bunfig.toml ${copy}/src/index.ts`);
    expect(d).toContain(`AssertFileIsExecutable=${copy}/bun`);
    expect(agentUnit(UNIX).body).not.toContain('/opt/dedalo/publication/host_agent');
    expect(agentUnit(UNIX).body).not.toContain('/usr/local/bin/bun');
    expect(d).toContain('ProtectSystem=strict');
    expect(d).toContain('ReadWritePaths=/srv/dedalo_publication');
    expect(d).toContain('Environment=DEDALO_HOST_AGENT_ENV_FILE=/etc/dedalo_publication_host/test/agent.env');
    expect(d).toContain('LoadCredential=SERVICE_TOKEN:/etc/dedalo_publication_host/test/credentials/SERVICE_TOKEN');
    expect(d.filter(line => line.startsWith('EnvironmentFile='))).toEqual([]);
    expect(agentUnit(UNIX).body).not.toContain(FIXTURE_TOKEN);
  });

  test("the names it renders are the agent config's own (Task 1)", () => {
    expect(AGENT_ENV_FILE_VAR).toBe(ENV_FILE_VAR);
    expect([...CREDENTIAL_KEYS]).toEqual([SERVICE_TOKEN_CREDENTIAL]);
  });

  test('NoNewPrivileges=yes (SEC7-042/044: agent holds no sudo grant)', () => {
    for (const layout of [UNIX, TLS]) {
      const d = directives(agentUnit(layout).body);
      expect(d).toContain('NoNewPrivileges=yes');
      expect(d).not.toContain('NoNewPrivileges=no');
    }
  });

  test('groups: unix → Group= the engine group; the v2 socket group (Q5) and dedalo_pubhost are supplementary on both (SEC7-170 drops v2Group)', () => {
    const unix = directives(agentUnit(UNIX).body);
    expect(unix).toContain('Group=dedalo');
    expect(unix).toContain(`SupplementaryGroups=test_v2sock ${PUBHOST_GROUP}`); // + the v2 socket group (Q5)
    const tls = directives(agentUnit(TLS).body);
    expect(tls.filter(line => line.startsWith('Group='))).toEqual([]);
    expect(tls).toContain(`SupplementaryGroups=test_v2sock ${PUBHOST_GROUP}`);
    expect(agentUnitGroups(UNIX).supplementary).toEqual(['test_v2sock', PUBHOST_GROUP]);
  });

  test('neither nginx nor apache agent unit gets configtest write paths (root rules-apply runs configtest)', () => {
    const nginx = directives(agentUnit(TLS).body);
    for (const path of NGINX_CONFIGTEST_WRITE_PATHS) expect(nginx).not.toContain(`ReadWritePaths=${path}`);
    expect(directives(agentUnit(UNIX).body).filter(line => line.startsWith('ReadWritePaths='))).toEqual([
      'ReadWritePaths=/srv/dedalo_publication',
      V2_WRITE,
    ]);
  });

  test('copy-mode media: the agent may write its media root', () => {
    const copy = derive({ ...unixDeclaration(), media: { mode: 'copy', root: '/srv/pubmedia' } });
    expect(directives(agentUnit(copy).body)).toContain('ReadWritePaths=/srv/pubmedia');
  });

  test("unix listener: RuntimeDirectory= is the layout's nested runtime dir; tls has none", () => {
    const d = directives(agentUnit(UNIX).body);
    expect(d).toContain('RuntimeDirectory=dedalo_publication_host/test');
    expect(d).toContain('RuntimeDirectoryMode=0750');
    expect(agentUnit(TLS).body).not.toContain('RuntimeDirectory=');
  });

  test('a socket outside the runtime directory is refused', () => {
    const moved: AgentLayout = {
      ...UNIX,
      listen: {
        kind: 'unix',
        runtimeDirectory: 'dedalo_publication_host/test',
        runtimeDir: '/run/dedalo_publication_host/test',
        socketPath: '/var/run/x/agent.sock',
      },
    };
    expect(() => agentUnitRenderer.render(moved, FIXTURE_FACTS)).toThrow(
      /not directly inside \/run\/dedalo_publication_host\/test/,
    );
  });

  test('a newline can never reach a unit: derive refuses the path', () => {
    expect(() => derive({ ...unixDeclaration(), state_root: '/srv/x\nExecStartPre=/bin/sh' })).toThrow(LayoutError);
  });

  test('ProtectHome=read-only only when a root lives under /home', () => {
    expect(directives(agentUnit(TLS).body)).toContain('ProtectHome=yes');
    const home = derive({ ...tlsDeclaration(), media: { mode: 'shared', root: '/home/pubmedia' } });
    expect(directives(agentUnit(home).body)).toContain('ProtectHome=read-only');
  });
});

describe('v2 unit', () => {
  test('runs current/ as its own user with the root-only v2.env and the full sandbox; enabled, never started here', () => {
    const a = v2Unit(UNIX);
    expect([a.path, a.owner, a.group, a.mode]).toEqual([
      '/etc/systemd/system/dedalo-publication-api-v2.service',
      'root',
      'root',
      0o644,
    ]);
    expect(a.effects).toEqual(['daemon_reload', 'restart_v2']);
    expect(a.service).toEqual({ unit: 'dedalo-publication-api-v2', start: false });
    const d = directives(a.body);
    expect(d).toContain('User=dedalo-api-v2');
    expect(d).toContain('Group=test_v2sock'); // the v2 socket group (Q5): the runtime directory and the socket carry it
    expect(d).toContain('SupplementaryGroups=dedalo-api-v2');
    expect(d).toContain('WorkingDirectory=/var/lib/dedalo_publication_host/_host/api_v2/test/links/current');
    expect(d).toContain('EnvironmentFile=/etc/dedalo_publication_host/test/v2.env');
    expect(d).toContain('NoNewPrivileges=yes');
    expect(d.filter(line => line.startsWith('ReadWritePaths='))).toEqual([]);
    expect(d.filter(line => line.startsWith('MemoryDenyWriteExecute='))).toEqual([]);
  });

  test('RCZ-049: the unix socket is set by env(1) in ExecStart — EnvironmentFile= would beat any Environment=', () => {
    const d = directives(v2Unit(UNIX).body);
    // No site in this declaration: no web include, so no BASE_PATH (v2.env's). With a site: provision_render_v2_mount_path.test.ts.
    expect(d).toContain(`ExecStart=${ENV_BIN} NODE_ENV=production UNIX_SOCKET=/run/dedalo_publication_v2/test/live/v2.sock /var/lib/dedalo_publication_host/_host/runtime/test/current/bun src/index.ts`);
    expect(d.join('\n')).not.toMatch(/\b(HOST|PORT)=/);
    expect(d).toContain(`AssertFileIsExecutable=${ENV_BIN}`);
    expect(d.filter(line => line.startsWith('Environment='))).toEqual([]);
  });

  test('v2 sharing the agent user is refused', () => {
    // derive() already refuses it (layout.ts: three distinct users); the renderer's own guard
    // still holds for a layout built any other way.
    const decl = unixDeclaration();
    expect(() => derive({ ...decl, v2: { ...decl.v2, user: decl.agent_user } })).toThrow(/must differ from agent_user/);
    const base = derive(decl);
    const shared: AgentLayout = { ...base, identity: { ...base.identity, v2User: base.identity.agentUser } };
    expect(() => v2UnitRenderer.render(shared, FIXTURE_FACTS)).toThrow(/its own user/);
  });
});

describe('what the always-restarting v2 units read (owner decision 2026-12-23, item 15)', () => {
  const home = { site: { domain: 'museum.example.org', os_family: 'debian' as const }, agent_dir: '/home/museum.example.org/host_agent', state_root: '/home/museum.example.org/dedalo', bun_bin: '/home/museum.example.org/.bun/bin/bun' };
  const { v1: _v1, php_bin: _php, ...v2Only } = unixDeclaration();
  const LAYOUTS = { unix: unixDeclaration(), tls: tlsDeclaration(), 'site home': { ...v2Only, ...home } };

  test.each(Object.entries(LAYOUTS))('%s: every path is outside the site home and the state root, below directories only root writes', (_name, declaration) => {
    const layout = derive(declaration);
    for (const body of [v2Unit(layout).body, v2ScratchUnitRenderer.render(layout, FIXTURE_FACTS)[0]!.body]) {
      const lines = directives(body).filter(line => /^(WorkingDirectory|EnvironmentFile|AssertPath\w+|ExecStart|ReadWritePaths|ReadOnlyPaths)=/.test(line));
      const read = lines.flatMap(line => line.replace(/^\w+=/, '').split(' ')).map(word => word.replace(/^[A-Z_]+=/, '')).filter(word => word.startsWith('/'));
      expect(read.length).toBeGreaterThan(4);
      for (const path of read) {
        expect(path.startsWith('/home/'), path).toBe(false);
        expect(path.startsWith(`${layout.state.root}/`), path).toBe(false);
      }
      expect(directives(body)).toContain('ProtectHome=yes');
    }
    // The release tree's own root and v2.env's directory are root's: the agent only fills releases/, staging/ and links/.
    for (const dir of [layout.state.apis.v2.root, layout.state.apis.v2.shared]) expect(MODES[layout.directories.find(d => d.path === dir)!.modeKey]).toMatchObject({ owner: 'root', group: 'root', mode: 0o755 });
  });

  test('the start limit (item 16): it stops every loop of a failing start, and accepts a new start as soon as that allows', () => {
    const value = (key: string) => Number(directives(v2Unit(UNIX).body).find(line => line.startsWith(`${key}=`))?.split('=')[1]);
    const [restart, burst, interval] = [value('RestartSec'), value('StartLimitBurst'), value('StartLimitIntervalSec')];
    /** When systemd refuses a start of a loop whose every start lasts `run` s; null: never. */
    const refusedAt = (run: number): number | null => {
      const starts: number[] = [];
      for (let at = 0; at < 3600; at += restart + run) {
        if (starts.filter(start => at - start < interval).length >= burst) return at;
        starts.push(at);
      }
      return null;
    };
    for (const run of [0, 1, 2, 4.9]) expect(refusedAt(run), `${run} s`).not.toBeNull();
    // A slower crash is never locked out: systemd goes on trying it.
    for (const run of [5, 10, 60]) expect(refusedAt(run), `${run} s`).toBeNull();
    // The start that puts a good release back is accepted within the minute (300 s before).
    expect(interval).toBeLessThan(60);
  });
});

describe('v2 scratch template unit (the scratch boot runs as v2, never as the agent)', () => {
  const scratch = (layout: AgentLayout) => v2ScratchUnitRenderer.render(layout, FIXTURE_FACTS)[0]!;

  test('a root 0644 template that only reloads systemd: never enabled, never started, no [Install]', () => {
    const a = scratch(UNIX);
    expect([a.path, a.owner, a.group, a.mode]).toEqual([
      '/etc/systemd/system/dedalo-publication-api-v2-scratch@.service',
      'root',
      'root',
      0o644,
    ]);
    expect(parseStamp(a.body)?.kind).toBe('v2_scratch_unit');
    expect(a.effects).toEqual(['daemon_reload']);
    expect(a.service).toBeNull();
    expect(a.body).not.toContain('[Install]');
    expect(directives(a.body)).toContain('Restart=no');
  });

  test("v2's user and sandbox, the scratch link, v2.env; no credential, no writable path", () => {
    const d = directives(scratch(UNIX).body);
    expect(d).toContain('User=dedalo-api-v2');
    expect(d).toContain('Group=test_v2sock'); // the v2 socket group (Q5): the runtime directory and the socket carry it
    expect(d).toContain('SupplementaryGroups=dedalo-api-v2');
    expect(d).toContain('WorkingDirectory=/var/lib/dedalo_publication_host/_host/api_v2/test/links/scratch');
    expect(d).toContain('AssertPathIsDirectory=/var/lib/dedalo_publication_host/_host/api_v2/test/links/scratch');
    expect(d).toContain('EnvironmentFile=/etc/dedalo_publication_host/test/v2.env');
    expect(d.filter(line => /^(LoadCredential|SetCredential|ReadWritePaths)/.test(line))).toEqual([]);
    // Its only supplementary group is v2.group (Q5: Group= is the socket group): nothing of the agent's.
    expect(d.filter(line => line.startsWith('SupplementaryGroups='))).toEqual(['SupplementaryGroups=dedalo-api-v2']);
    // The SAME sandbox as the v2 unit, line for line.
    const sandbox = (body: string) =>
      directives(body).filter(line => /^(NoNewPrivileges|Protect|Private|Restrict|LockPersonality|UMask)/.test(line));
    expect(sandbox(scratch(UNIX).body)).toEqual(sandbox(v2Unit(UNIX).body));
    expect(sandbox(scratch(UNIX).body)).toContain('NoNewPrivileges=yes');
  });

  test('RCZ-049: v2 binds no IP port at all — each unit its own runtime directory (the socket\'s), 0710, SocketBindDeny=any', () => {
    const listen = (body: string) => directives(body).filter(line => /^(SocketBind|RuntimeDirectory)/.test(line));
    expect(listen(v2Unit(UNIX).body)).toEqual([
      'RuntimeDirectory=dedalo_publication_v2/test/live',
      'RuntimeDirectoryMode=0710',
      'SocketBindDeny=any',
    ]);
    expect(listen(scratch(UNIX).body)).toEqual([
      'RuntimeDirectory=dedalo_publication_v2/test/scratch%i',
      'RuntimeDirectoryMode=0710',
      'SocketBindDeny=any',
    ]);
    // the socket each ExecStart names lies inside that unit's own runtime directory
    for (const body of [v2Unit(UNIX).body, scratch(UNIX).body]) {
      const dir = directives(body).find(line => line.startsWith('RuntimeDirectory='))!.slice('RuntimeDirectory='.length);
      expect(directives(body).find(line => line.startsWith('ExecStart='))).toContain(`UNIX_SOCKET=/run/${dir}/v2.sock `);
    }
    // AF_UNIX stays (the socket); AF_INET stays for MariaDB over TCP — but no bind on it
    expect(directives(v2Unit(UNIX).body)).toContain('RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6');
  });

  test('RCZ-049: the root-reaching agent binds only its own listener — a TLS agent its port, a unix agent no IP port', () => {
    const tls = TLS.listen.kind === 'tls' ? TLS.listen.port : -1;
    expect(directives(agentUnit(TLS).body).filter(line => line.startsWith('SocketBind'))).toEqual([`SocketBindAllow=tcp:${tls}`, 'SocketBindDeny=any']);
    expect(directives(agentUnit(UNIX).body).filter(line => line.startsWith('SocketBind'))).toEqual(['SocketBindDeny=any']);
  });

  test('the slot is the instance (%i): its socket is forced by env(1), not Environment=', () => {
    const d = directives(scratch(UNIX).body);
    expect(d).toContain(`ExecStart=${ENV_BIN} NODE_ENV=production UNIX_SOCKET=/run/dedalo_publication_v2/test/scratch%i/v2.sock /var/lib/dedalo_publication_host/_host/runtime/test/current/bun src/index.ts`);
    // Never `bun run`: its node shim links in PrivateTmp cost an AVC at every stop (systemd may not unlink tmp_t links).
    expect(d).not.toContain(' run src/index.ts');
    expect(d.filter(line => line.startsWith('Environment='))).toEqual([]);
  });

  test('v2 sharing the agent user is refused', () => {
    // derive() already refuses it (layout.ts: three distinct users); the renderer's own guard
    // still holds for a layout built any other way.
    const decl = unixDeclaration();
    expect(() => derive({ ...decl, v2: { ...decl.v2, user: decl.agent_user } })).toThrow(/must differ from agent_user/);
    const base = derive(decl);
    const shared: AgentLayout = { ...base, identity: { ...base.identity, v2User: base.identity.agentUser } };
    expect(() => v2ScratchUnitRenderer.render(shared, FIXTURE_FACTS)).toThrow(/its own user/);
  });
});

/* ── the systemd profile (spec S10) ──────────────────────────────────────────────────── */

describe('systemd floors (keyed by directive AND value)', () => {
  test('the table dates value-dependent forms per value', () => {
    expect(floorRow('ProtectHome=tmpfs')?.since).toBe(238);
    expect(floorRow('ProtectHome=read-only')?.since).toBe(214);
    expect(floorRow('ProtectSystem=strict')?.since).toBe(232);
    expect(floorRow('ProtectProc=invisible')?.since).toBe(247);
    expect(floorRow('RestrictNamespaces=yes')?.since).toBe(233);
    expect(floorRow('SystemCallFilter=@system-service')?.since).toBe(231);
    expect(floorRow('LoadCredential=X:/y')?.since).toBe(247);
    expect(floorRow('SocketBindAllow=tcp:3100')?.since).toBe(249);
    expect(floorRow('SocketBindDeny=any')?.since).toBe(249);
    expect(floorRow('ProtectProc=nonsense')).toBeNull();
    expect(floorRow('NoSuchDirective=1')).toBeNull();
    expect(new Set(SYSTEMD_DIRECTIVE_FLOORS.map(formOf)).size).toBe(SYSTEMD_DIRECTIVE_FLOORS.length);
  });

  test('checkDirectives passes comments and dated forms; refuses an undated one; every dated form is within the floor', () => {
    const lines = ['# c', '[Service]', 'ProtectClock=yes', 'PrivateTmp=yes', 'LoadCredential=X:/y'];
    expect(checkDirectives(lines)).toBe(lines);
    expect(() => checkDirectives(['Bogus=1'])).toThrow(/does not date/);
    expect(SYSTEMD_FLOOR).toBe(249);
    // A form newer than the floor cannot be dated here: the table grows past 249 only by moving SYSTEMD_FLOOR.
    expect(SYSTEMD_DIRECTIVE_FLOORS.every(row => row.since <= SYSTEMD_FLOOR)).toBe(true);
  });

  test('every rendered unit: every directive dated and within the floor, no omitted comment, LoadCredential= carries the token', () => {
    const map = derive({ ...tlsDeclaration(), web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } });
    const bodies = [
      agentUnit(UNIX).body,
      agentUnit(TLS).body,
      v2Unit(UNIX).body,
      v2ScratchUnitRenderer.render(UNIX, FIXTURE_FACTS)[0]!.body,
      hostMapUnitRenderer.render(map, FIXTURE_FACTS)[0]!.body,
    ];
    for (const body of bodies) {
      expect(body).not.toContain('# omitted');
      for (const line of directives(body)) expect(floorRow(line)?.since ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(SYSTEMD_FLOOR);
    }
    expect(directives(v2Unit(UNIX).body)).toContain('ProtectProc=invisible');
    for (const layout of [UNIX, TLS]) {
      const d = directives(agentUnit(layout).body);
      expect(d).toContain(`LoadCredential=${SERVICE_TOKEN_CREDENTIAL}:${layout.serviceTokenPath}`);
      expect(d.filter(line => line.startsWith('ExecStartPre='))).toEqual([]);
    }
  });
});

describe('ProtectHome= is HOST-WIDE (spec S10)', () => {
  test('a system-layout agent unit renders read-only when ANY declaration on the host is home-bound', () => {
    expect(directives(agentUnit(TLS).body)).toContain('ProtectHome=yes');
    expect(directives(agentUnit(derive(tlsDeclaration(), { anyHomeBound: true })).body)).toContain('ProtectHome=read-only');
  });

  test('one home-layout and one system-layout declaration: read-only on BOTH agent units', () => {
    const home = derive({
      ...unixDeclaration(),
      instance: 'home_one',
      state_root: '/home/museum.example.org/dedalo',
      agent_dir: '/home/museum.example.org/host_agent',
      bun_bin: '/home/museum.example.org/.bun/bin/bun',
    });
    const system = derive({ ...tlsDeclaration(), instance: 'system_one' });
    expect(home.homeBound).toBe(true);
    expect(system.homeBound).toBe(false);
    const anyHomeBound = anySiblingHomeBound([{ source: 'a', layout: home }, { source: 'b', layout: system }]);
    for (const decl of [
      { ...unixDeclaration(), instance: 'home_one', state_root: '/home/museum.example.org/dedalo', agent_dir: '/home/museum.example.org/host_agent', bun_bin: '/home/museum.example.org/.bun/bin/bun' },
      { ...tlsDeclaration(), instance: 'system_one' },
    ]) {
      expect(directives(agentUnit(derive(decl, { anyHomeBound })).body)).toContain('ProtectHome=read-only');
    }
  });
});

describe('nginx write paths (spec §5.9)', () => {
  const nginxSite = (extra: Partial<ReturnType<typeof tlsDeclaration>> = {}) =>
    derive({
      ...tlsDeclaration(),
      state_root: '/home/museum.example.org/dedalo',
      site: { domain: 'museum.example.org', fpm: { flavor: 'debian', version: '8.2' } },
      ...extra,
    });

  test('home layout: no nginx configtest write paths (root rules-apply runs configtest); conf_d: -<contrib>; never a lock-dir write path', () => {
    const layout = nginxSite({ web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d', log_dirs: ['/var/log/nginx/museum'] } });
    const rw = directives(agentUnit(layout).body).filter(line => line.startsWith('ReadWritePaths='));
    expect(rw).toEqual([
      'ReadWritePaths=/home/museum.example.org/dedalo',
      V2_WRITE,
      'ReadWritePaths=-/var/lib/dedalo_publication_host/_host/nginx_map/contrib',
    ]);
    expect(rw.some(line => line.includes('/locks'))).toBe(false);
  });

  test("web.nginx_map = 'none': no contrib write path; apache: none of the nginx paths", () => {
    const rw = directives(agentUnit(nginxSite()).body).filter(line => line.startsWith('ReadWritePaths='));
    expect(rw.some(line => line.includes('contrib'))).toBe(false);
    const apache = derive({ ...unixDeclaration(), web: { server: 'apache', unit: 'apache2', log_dirs: ['/var/log/apache2'] } });
    expect(directives(agentUnit(apache).body).filter(line => line.startsWith('ReadWritePaths='))).toEqual(['ReadWritePaths=/srv/dedalo_publication', V2_WRITE]);
  });
});

describe('the host map oneshot (spec §13.5): exact bytes', () => {
  const conf = derive({ ...tlsDeclaration(), web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } });
  test("Bun 1.4 reads `-c <file> <entry>` as the entry <file>: the bunfig goes as --config=, never -c (the init drill's silent no-op)", () => {
    const exec = hostMapUnitRenderer.render(conf, FIXTURE_FACTS)[0]!.body.split('\n').find(line => line.startsWith('ExecStart='))!;
    const argv = exec.slice('ExecStart='.length).split(' ');
    expect(argv).not.toContain('-c');
    expect(argv.filter(arg => arg.startsWith('--config='))).toEqual(['--config=/var/lib/dedalo_publication_host/_host/map_renderer/current/empty.bunfig.toml']);
    expect(argv.at(-1)).toBe('/var/lib/dedalo_publication_host/_host/map_renderer/current/src/rules/host_map_main.ts');
  });

  test('247: oneshot as root, the renderer copy, no argument, an empty environment, stamped _host', () => {
    const unit = hostMapUnitRenderer.render(conf, FIXTURE_FACTS)[0]!;
    expect(unit.path).toBe('/etc/systemd/system/dedalo-pubhost-map.service');
    expect(unit.hostWide).toBe(true);
    expect(parseStamp(unit.body)).toMatchObject({ instance: '_host', kind: 'host_map_unit' });
    expect(unit.body.split('\n').slice(1)).toEqual([
      '# Renders the host-wide nginx media map from every instance\'s contribution (root\'s copy in /var/lib/dedalo_publication_host/_host/map_renderer/current).',
      '# Started by an agent (polkit: start only); never enabled.',
      '[Unit]',
      'Description=Dédalo publication host: render the host-wide nginx media map',
      'After=nginx.service',
      '',
      '[Service]',
      'Type=oneshot',
      'User=root',
      'Group=root',
      'WorkingDirectory=/var/lib/dedalo_publication_host/_host/map_renderer/current',
      'ExecStart=/var/lib/dedalo_publication_host/_host/map_renderer/current/bun --no-env-file --no-install --config=/var/lib/dedalo_publication_host/_host/map_renderer/current/empty.bunfig.toml /var/lib/dedalo_publication_host/_host/map_renderer/current/src/rules/host_map_main.ts',
      'Environment=',
      'TimeoutStartSec=600',
      'UMask=0022',
      'NoNewPrivileges=yes',
      'PrivateTmp=yes',
      'ProtectKernelTunables=yes',
      'ProtectKernelModules=yes',
      'ProtectControlGroups=yes',
      'RestrictRealtime=yes',
      'RestrictSUIDSGID=yes',
      'LockPersonality=yes',
      'StandardOutput=journal',
      'StandardError=journal',
      'SyslogIdentifier=dedalo-pubhost-map',
      '',
    ]);
  });

});
