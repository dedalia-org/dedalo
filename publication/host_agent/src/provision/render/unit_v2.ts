/**
 * THE PUBLICATION API v2 UNIT. Pure, zero-dep, stamped through ./types.ts artifact().
 *
 * v2 is the PUBLIC-facing process, so it gets the full sandbox the agent cannot have:
 * NoNewPrivileges=yes plus the hardening set, its own user, and NO writable path. The code is
 * `current` (the agent's atomic symlink swap, spec §3) of the instance's tree under host_base; the
 * state is `<config_base>/<instance>/v2.env`, read by systemd as root. NEITHER IS UNDER THE SITE'S HOME,
 * in any layout (owner decision 2026-12-23, item 15; layout.ts apiV2Root): this unit is always
 * restarted, so an account able to rename a directory above either could choose the code it runs or its
 * settings.
 *
 * THE SOCKET IS ENFORCED IN ExecStart, NOT WITH Environment= (owner ruling 2026-12-16, RCZ-049: v2
 * listens on a per-instance unix socket, no loopback port). systemd.exec(5): settings from
 * EnvironmentFile= override Environment= whatever their order, and v2.env is operator-edited state —
 * a HOST=0.0.0.0/PORT there would publish v2 past the web server and its media rules. env(1) sets
 * NODE_ENV and UNIX_SOCKET after every file is loaded (v2 reads no HOST/PORT once UNIX_SOCKET is
 * set: server_api/v2 src/listen.ts), the same override the scratch template applies.
 *
 * BASE_PATH TOO, on an instance with a site: v2 builds every self-link (docs, their assets, the
 * spec URL, openapi `servers`) from BASE_PATH, and the web include (./web_include.ts) proxies
 * `site.api_paths.v2` to v2 unchanged. Both read web_include.ts v2MountPath, so the process and the
 * include name one mount path; a BASE_PATH in v2.env (operator state, written once by init) cannot
 * make them disagree. No site, no include: BASE_PATH is then the operator's (v2.env), and the
 * ExecStart carries none.
 *
 * ENABLED, NEVER STARTED BY THE PROVISIONER (service.start = false): until the first
 * release.install promotes one, `current` does not exist and AssertPathIsDirectory= would fail
 * the start. The agent's polkit-granted `restart` starts it then.
 *
 * THE BUN IS ROOT'S COPY (owner ruling 2026-12-16, RCZ-057): `<host_base>/runtime/<instance>/bun`
 * (provision/agent_runtime.ts), never bun_bin — which in the home layout sits under the site
 * account's home, so a home handed back to that account handed it code as the v2 user. Only the
 * Bun moved: v2 runs the RELEASE tree (`current`, `scratch`) as before, the agent's to write.
 *
 * MemoryDenyWriteExecute= is deliberately ABSENT: Bun's JIT needs W+X pages.
 *
 * THE systemd PROFILE (spec S10, ./systemd_floors.ts): every directive form is dated and at most
 * SYSTEMD_FLOOR; `checkDirectives` throws otherwise.
 *
 * THE SCRATCH TEMPLATE (`v2_scratch_unit`, `<v2.unit>-scratch@.service`): the agent boots a
 * release under test as THIS unit's instance `@<slot>` (polkit grants exactly start/stop of
 * `<v2.unit>-scratch@<slot>.service`, slot 0-3: render/polkit.ts), never as its own child — pushed
 * release code must not run with the agent's credential, TLS key or polkit grants. Same user
 * and sandbox as v2; runs `<v2>/scratch` (the agent's symlink); no LoadCredential=, no [Install]
 * (never enabled), Restart=no. Its socket is `scratch<slot>/v2.sock` of THIS instance's runtime tree
 * (layout.ts v2Sockets): the template names its own instance, so no slot of it can land in a
 * sibling's directory — the RCY-104 property, now by path instead of by port band.
 *
 * EACH UNIT ITS OWN RuntimeDirectory= (layout.ts V2_RUNTIME_BASE): systemd creates it at the start,
 * owned by User=/Group= with V2_RUNTIME_DIRECTORY_MODE, and removes it at the stop — a killed v2
 * never leaves a stale socket, and only the v2 uid (and root) can create an entry in it: that is
 * what the agent's identity proof reads (releases/listeners.ts). ProtectSystem=strict makes a
 * RuntimeDirectory= writable by itself; v2 writes nothing else.
 *
 * NO TCP LISTENER (RCZ-049, RCY-104), on every host: v2 is told a socket path and nothing else
 * (UNIX_SOCKET is env(1)'s, so v2.env cannot give it a port), the web server proxies to that socket,
 * and the agent asks its health there: no port of v2's exists that anything trusts.
 * `SocketBindDeny=any` (systemd 249 cgroup bind hooks) is a SECOND fence, and only WHERE systemd is
 * built with its BPF framework: there the process may bind no IP port whatever its code does.
 * Measured 2026-12-25: Debian 13 and Ubuntu 26.04 enforce it; RHEL 9 (252) and Ubuntu 24.04 (255) are
 * built `-BPF_FRAMEWORK` and ignore the line (`systemctl --version` shows it): there, v2 code that
 * tried to bind a port could. Nothing may rest on the bind being refused. An IP-family rule: the unix
 * socket and every outbound connection (MariaDB over TCP) are untouched; RestrictAddressFamilies=
 * keeps AF_UNIX (the listener) and AF_INET/AF_INET6 (the database).
 */

import { join } from 'node:path';
import { runtimeBun } from '../agent_runtime';
import type { AgentLayout } from '../layout';
import { HOME_TREES, MODES, V2_ENV_FILE_NAME, V2_SOCKET_NAME } from '../layout';
import { checkDirectives } from './systemd_floors';
import type { Artifact, Renderer, RenderFacts, UnitGroups } from './types';
import { artifact } from './types';
import { v2MountPath } from './web_include';

/**
 * THE START LIMIT, DERIVED (owner decision 2026-12-23, item 16). systemd refuses a start once `burst`
 * starts fell inside the interval, whoever asks: after a crash loop the agent's own restart — the one that
 * puts a good release back — was refused for up to 300 s, and the agent has no grant to reset the unit (nor
 * gets one). A release that cannot run exits within V2_FAILING_START_SEC of its start (it opens no database
 * connection at the start), so one cycle of the loop is at most RestartSec + that, and the interval is
 * `burst` such cycles: the shortest one that still stops every such loop. The next start is accepted at
 * most that long after the loop's first. A slower crash never meets the limit: systemd keeps retrying it.
 */
export const V2_RESTART_SEC = 3;
export const V2_START_LIMIT_BURST = 5;
export const V2_FAILING_START_SEC = 5;
export const V2_START_LIMIT_INTERVAL_SEC = V2_START_LIMIT_BURST * (V2_RESTART_SEC + V2_FAILING_START_SEC);

/** v2's entry point, relative to the release root (publication/server_api/v2/package.json). */
export const V2_ENTRY = 'src/index.ts';
export const ENV_BIN = '/usr/bin/env';

/**
 * THE RUNTIME DIRECTORY'S MODE, from layout.ts MODES.v2Runtime (owner ruling 2026-12-17, Q5/RCZ-049):
 * owner (the v2 uid) rwx — it binds and, on a clean stop, unlinks its socket; group (the instance's
 * v2 SOCKET GROUP, the units' Group=: v2UnitGroups) traverse only; others nothing. The socket inside
 * is 0660 (server_api/v2 src/listen.ts SOCKET_MODE) with the same group (v2's egid). The group's
 * members are exactly the web server's account (it proxies v2) and the agent (SupplementaryGroups=):
 * no sibling's account, and v2.group is not it. DAC only.
 */
export const V2_RUNTIME_DIRECTORY_MODE = `0${MODES.v2Runtime.mode.toString(8)}`;

/**
 * `<bun> <entry>`, never `<bun> run <entry>`: `bun run` writes its node shim links into the unit's
 * PrivateTmp (`/tmp/bun-node-<build>/{node,bun}`), and systemd (init_t) may not unlink `tmp_t` links
 * when it removes that directory at the stop — one AVC per stop (measured, RHEL 9.8, the EL drill's
 * first v2 push). A file entry needs no shim.
 */
export function v2ExecStart(layout: AgentLayout, socket: string = layout.v2.sockets.live): string {
  // API_PATH_PATTERN ([A-Za-z0-9._/-], no '..'): no '%' specifier, no quote, no '$', no space — a bare word to systemd.
  // The socket path is derived from the instance (INSTANCE_PATTERN) plus fixed names, and `%i` (the scratch slot).
  const mount = v2MountPath(layout);
  const basePath = mount === null ? '' : ` BASE_PATH=${mount}`;
  return `${ENV_BIN} NODE_ENV=production UNIX_SOCKET=${socket}${basePath} ${runtimeBun(layout)} ${V2_ENTRY}`;
}

/** The scratch template's socket: its own RuntimeDirectory= (the slot is `%i`) + the socket name. */
export function v2ScratchSocketTemplate(layout: AgentLayout): string {
  return `/run/${layout.v2.sockets.scratchRuntimeDirectory}/${V2_SOCKET_NAME}`;
}

/**
 * Both v2 units' groups (./types.ts UnitGroups; plan.ts judges v2 with it): Group= is the socket
 * group (Q5) — systemd gives the RuntimeDirectory= the unit's Group=, and v2's socket takes its
 * egid, so the web server's account reaches the socket through it; v2.group is held as
 * SupplementaryGroups= (v2.env itself is root's alone: systemd reads it).
 */
export function v2UnitGroups(layout: AgentLayout): UnitGroups {
  return { group: layout.v2.socketGroup, supplementary: [layout.identity.v2Group] };
}

/** The Group=/SupplementaryGroups= lines, from v2UnitGroups — never written by hand. */
function v2GroupLines(layout: AgentLayout): string[] {
  const { group, supplementary } = v2UnitGroups(layout);
  return [
    ...(group === null ? [] : [`Group=${group}`]),
    ...(supplementary.length === 0 ? [] : [`SupplementaryGroups=${supplementary.join(' ')}`]),
  ];
}

/** The listener lines both v2 units share: its own runtime directory, and the fence against an IP bind (this file's header: where systemd enforces it). */
function listenLines(runtimeDirectory: string): string[] {
  return [
    `# Its socket's directory: created at the start (User=/Group=, the mode below), removed at the stop.`,
    `RuntimeDirectory=${runtimeDirectory}`,
    `RuntimeDirectoryMode=${V2_RUNTIME_DIRECTORY_MODE}`,
    `# No TCP: v2 listens on its unix socket only (RCZ-049); outbound connections are untouched.`,
    `SocketBindDeny=any`,
  ];
}

function refuseSharedUser(kind: string, layout: AgentLayout): void {
  const { identity } = layout;
  if (identity.v2User === identity.agentUser) {
    throw new Error(
      `render(${kind}): v2 must run as its own user, not the agent's ('${identity.v2User}') — the public ` +
        `process must not be able to rewrite its own releases. Nothing was rendered.`,
    );
  }
}

/** The sandbox both v2 units share (the public-facing code, current or under test). */
function v2Sandbox(layout: AgentLayout): string[] {
  // v2's OWN paths (it runs no configtest, so the host-wide agent fact of spec S10 does not apply).
  const homeBound = HOME_TREES.test(layout.state.apis.v2.root) || HOME_TREES.test(runtimeBun(layout));
  return [
    `NoNewPrivileges=yes`,
    `ProtectSystem=strict`,
    `ProtectHome=${homeBound ? 'read-only' : 'yes'}`,
    `PrivateTmp=yes`,
    `PrivateDevices=yes`,
    `ProtectKernelTunables=yes`,
    `ProtectKernelModules=yes`,
    `ProtectKernelLogs=yes`,
    `ProtectControlGroups=yes`,
    `ProtectClock=yes`,
    `ProtectProc=invisible`,
    `RestrictSUIDSGID=yes`,
    `RestrictNamespaces=yes`,
    `RestrictRealtime=yes`,
    `LockPersonality=yes`,
    `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`,
    `UMask=0077`,
    `# No ReadWritePaths=: v2 writes nothing.`,
  ];
}

/** The unit body: every directive form dated and within SYSTEMD_FLOOR (./systemd_floors.ts). */
function unitBody(lines: readonly string[]): string {
  return checkDirectives(lines).join('\n');
}

export const v2UnitRenderer: Renderer = {
  kind: 'unit_v2',
  render(layout: AgentLayout, _facts: RenderFacts): Artifact[] {
    refuseSharedUser('unit_v2', layout);
    const { identity } = layout;
    const current = layout.state.apis.v2.current;
    const envFile = join(layout.state.apis.v2.shared, V2_ENV_FILE_NAME);

    const lines = [
      `# GENERATED by publication/host_agent/src/provision/render/unit_v2.ts — do NOT edit.`,
      `# Derived from ${layout.declarationPath}; a hand edit is refused by 'provision check' as drift.`,
      ``,
      `[Unit]`,
      `Description=Dedalo Publication API v2 - instance ${layout.instance}`,
      `Documentation=file://${layout.declarationPath}`,
      `After=network-online.target`,
      `Wants=network-online.target`,
      `AssertPathIsDirectory=${current}`,
      `AssertFileIsExecutable=${runtimeBun(layout)}`,
      `AssertFileIsExecutable=${ENV_BIN}`,
      `# ${V2_START_LIMIT_BURST} starts x (${V2_RESTART_SEC} s RestartSec + up to ${V2_FAILING_START_SEC} s for a start that fails): a crash loop is stopped, and a`,
      `# new start is accepted at most ${V2_START_LIMIT_INTERVAL_SEC} s after its first one, with no reset-failed.`,
      `StartLimitIntervalSec=${V2_START_LIMIT_INTERVAL_SEC}`,
      `StartLimitBurst=${V2_START_LIMIT_BURST}`,
      ``,
      `[Service]`,
      `Type=simple`,
      `User=${identity.v2User}`,
      ...v2GroupLines(layout),
      `# The release the agent promoted; a swap + restart (polkit) moves it.`,
      `WorkingDirectory=${current}`,
      `# Root's file, outside the code and the site's home; systemd reads it as root.`,
      `EnvironmentFile=${envFile}`,
      `# NODE_ENV/UNIX_SOCKET (and BASE_PATH, the web include's mount path) set by env(1) AFTER the file:`,
      `# v2.env cannot move v2 off its socket, nor off the path the web include proxies.`,
      `ExecStart=${v2ExecStart(layout)}`,
      ``,
      ...v2Sandbox(layout),
      ...listenLines(layout.v2.sockets.liveRuntimeDirectory),
      ``,
      `Restart=always`,
      `RestartSec=${V2_RESTART_SEC}`,
      `TimeoutStopSec=30`,
      `KillSignal=SIGTERM`,
      `StandardOutput=journal`,
      `StandardError=journal`,
      `SyslogIdentifier=${layout.v2.unit}`,
      ``,
      `[Install]`,
      `WantedBy=multi-user.target`,
      ``,
    ];
    return [
      artifact(layout, {
        kind: 'unit_v2',
        path: layout.v2UnitPath,
        mode: 'unitFile',
        body: unitBody(lines),
        effects: ['daemon_reload', 'restart_v2'],
        service: { unit: layout.v2.unit, start: false },
      }),
    ];
  },
};

export const v2ScratchUnitRenderer: Renderer = {
  kind: 'v2_scratch_unit',
  render(layout: AgentLayout, _facts: RenderFacts): Artifact[] {
    refuseSharedUser('v2_scratch_unit', layout);
    const { identity } = layout;
    const scratch = layout.state.apis.v2.scratch;
    const envFile = join(layout.state.apis.v2.shared, V2_ENV_FILE_NAME);
    const lines = [
      `# GENERATED by publication/host_agent/src/provision/render/unit_v2.ts — do NOT edit.`,
      `# Derived from ${layout.declarationPath}; a hand edit is refused by 'provision check' as drift.`,
      `# TEMPLATE: the agent starts/stops '<this unit>@<slot>' (polkit, slot 0-3) to health-check a release`,
      `# under test on that slot's socket. Never enabled; the agent repoints ${scratch} first.`,
      ``,
      `[Unit]`,
      `Description=Dedalo Publication API v2 scratch boot in slot %i - instance ${layout.instance}`,
      `Documentation=file://${layout.declarationPath}`,
      `AssertPathIsDirectory=${scratch}`,
      `AssertFileIsExecutable=${runtimeBun(layout)}`,
      `AssertFileIsExecutable=${ENV_BIN}`,
      ``,
      `[Service]`,
      `Type=simple`,
      `User=${identity.v2User}`,
      ...v2GroupLines(layout),
      `# The release under test (the agent's scratch symlink), never the agent's own uid.`,
      `WorkingDirectory=${scratch}`,
      `EnvironmentFile=${envFile}`,
      `# NODE_ENV/UNIX_SOCKET (and BASE_PATH, as the v2 unit) set by env(1) AFTER the file: v2.env cannot move it off its socket.`,
      `ExecStart=${v2ExecStart(layout, v2ScratchSocketTemplate(layout))}`,
      `# No LoadCredential=: the scratch boot holds no secret of the agent.`,
      ``,
      ...v2Sandbox(layout),
      `# The slot's own directory of THIS instance's runtime tree (RCY-104: never a sibling's).`,
      ...listenLines(layout.v2.sockets.scratchRuntimeDirectory),
      ``,
      `Restart=no`,
      `TimeoutStopSec=30`,
      `KillSignal=SIGTERM`,
      `StandardOutput=journal`,
      `StandardError=journal`,
      `SyslogIdentifier=${layout.v2.unit}-scratch`,
      `# No install section: started on demand by the agent, never at boot.`,
      ``,
    ];
    return [
      artifact(layout, {
        kind: 'v2_scratch_unit',
        path: layout.v2ScratchUnitPath,
        mode: 'unitFile',
        body: unitBody(lines),
        effects: ['daemon_reload'],
      }),
    ];
  },
};
