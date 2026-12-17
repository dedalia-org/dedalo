/**
 * ROOT'S HOST-MAP ONESHOT UNIT (spec §13.5) — `dedalo-pubhost-map.service`, root:root 0644,
 * ONE unit per host (kind `host_map_unit`, stamped `_host`: hash.ts HOST_WIDE_KINDS).
 *
 * `Type=oneshot`, `User=root`, no argument, an EMPTY environment: it runs root's renderer copy
 * (src/provision/host_map_renderer.ts) — the copied Bun with `--no-env-file --no-install` and an
 * empty bunfig passed as `--config=` (init/constants.ts BUN_CONFIG_FLAG_PREFIX), so nothing in the working directory or the environment can preload or install
 * code. An agent may only `start` it (its one polkit pair, render/polkit.ts); `systemctl start`
 * waits for a oneshot to finish, so the agent reads a fresh result.json afterwards.
 *
 * SANDBOX: kernel and privilege hardening, NO filesystem write fence (RCY-105). The run spawns
 * `nginx -t` as a direct child, inside this namespace, and nginx -t OPENS every log file of the
 * host's WHOLE configuration for writing: each instance's declared `web.log_dirs`, and any other
 * vhost's (a Virtualmin/ISPConfig site under /home, a source build under /usr/local) that no
 * declaration names. The unit is host-wide — one body, rendered by whichever instance applies last
 * — so a fence derived from one declaration fails configtest for a sibling's logs, and none
 * derived from declarations covers an undeclared vhost: `ProtectSystem=`/`ProtectHome=` made every
 * map render on such a host `configtest_failed` forever. It runs what root's own `provision apply`
 * configtest runs, unfenced like it; its own writes are HOST_NGINX_MAP_DIR only (host_map_main.ts).
 * `systemctl reload nginx.service` is D-Bus. No MemoryDenyWriteExecute (Bun's JIT).
 * Gate: tests/host_map_unit_sandbox.test.ts (systemd's write semantics over the rendered body).
 *
 * BOUNDED (RCY-106): a oneshot has no start timeout by default, and the run holds the host web
 * lock — TimeoutStartSec= (HOST_MAP_TIMEOUT_START_SEC) makes systemd kill a hung run, which frees
 * the flock. Every directive is dated by render/systemd_floors.ts and within SYSTEMD_FLOOR
 * (`checkDirectives`). Not enabled, never started by the plan: only on demand.
 *
 * On an nginx `conf_d` host only. PURE, ZERO-DEPENDENCY.
 */
import { dirname, join } from 'node:path';
import { MAP_RENDERER_BUN, MAP_RENDERER_BUNFIG, MAP_RENDERER_ENTRY } from '../host_map_renderer';
import { BUN_CONFIG_FLAG_PREFIX } from '../init/constants';
import type { AgentLayout } from '../layout';
import { HOST_MAP_UNIT } from '../layout';
import { checkDirectives } from './systemd_floors';
import type { Artifact, Renderer, RenderFacts } from './types';
import { artifact } from './types';

/**
 * systemd kills a renderer run still going after this many seconds (RCY-106). Above the run's own
 * bounded worst case (RCZ-294) — the web lock wait (30 s), then the transaction's longest path: the
 * poll finds nginx down at its last check and the roll back runs. That is four commands bounded by
 * exec.ts COMMAND_TIMEOUT_MS (60 s each: configtest, reload, roll back configtest, restart), 22
 * `systemctl is-active` spawns bounded by ACTIVE_CHECK_TIMEOUT_MS (5 s each: RELOAD_ACTIVE_POLL.count
 * + 1 in the poll, one after the restart) and the poll's 5 s of sleeps ≈ 385 s.
 * tests/host_map_unit_sandbox.test.ts DERIVES that sum by driving runTxn on every path with a
 * recording exec, and holds this above it.
 */
export const HOST_MAP_TIMEOUT_START_SEC = 600;

/** The unit file's path: beside the instance's own units (paths.unit_dir). */
export function hostMapUnitPath(layout: AgentLayout): string {
  return join(dirname(layout.agentUnitPath), `${HOST_MAP_UNIT}.service`);
}

/** The unit's body below the stamp, floored to the declaration's systemd. */
export function hostMapUnitBody(layout: AgentLayout): string {
  const dir = layout.host.mapRendererDir;
  const lines = [
    `# Renders the host-wide nginx media map from every instance's contribution (root's copy in ${dir}).`,
    '# Started by an agent (polkit: start only); never enabled.',
    '[Unit]',
    'Description=Dédalo publication host: render the host-wide nginx media map',
    'After=nginx.service',
    '',
    '[Service]',
    'Type=oneshot',
    'User=root',
    'Group=root',
    `WorkingDirectory=${dir}`,
    // `--config=`, never `-c`: Bun 1.4 reads `-c <file> <entry>` as the entry <file> — the empty
    // bunfig — so the unit "succeeded" running nothing (measured: the init drill's 503, no result.json).
    `ExecStart=${join(dir, MAP_RENDERER_BUN)} --no-env-file --no-install ${BUN_CONFIG_FLAG_PREFIX}${join(dir, MAP_RENDERER_BUNFIG)} ${join(dir, MAP_RENDERER_ENTRY)}`,
    'Environment=',
    `TimeoutStartSec=${HOST_MAP_TIMEOUT_START_SEC}`,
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
    `SyslogIdentifier=${HOST_MAP_UNIT}`,
    '',
  ];
  return checkDirectives(lines).join('\n');
}

export const hostMapUnitRenderer: Renderer = {
  kind: 'host_map_unit',
  appliesTo: layout => layout.web.server === 'nginx' && layout.web.nginxMap === 'conf_d',
  render(layout: AgentLayout, _facts: RenderFacts): Artifact[] {
    return [
      artifact(layout, {
        kind: 'host_map_unit',
        path: hostMapUnitPath(layout),
        mode: 'unitFile',
        body: hostMapUnitBody(layout),
        effects: ['daemon_reload'],
        hostWide: true,
      }),
    ];
  },
};
