/**
 * ROOT'S RULES-APPLY ONESHOT UNIT (SEC7-008 / SEC7-042 / SEC7-044) —
 * `dedalo-pubhost-rules-<instance>.service`, root:root 0644.
 *
 * Started on demand by the agent (its polkit pair replaces direct web-unit reload); never enabled.
 * Runs root's own versioned copy under `<host_base>/rules_applier/<instance>/current` with an empty
 * environment, `--no-env-file --no-install --config=<empty bunfig>`, and kernel/privilege hardening.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import { join } from 'node:path';
import { BUN_CONFIG_FLAG_PREFIX } from '../init/constants';
import type { AgentLayout } from '../layout';
import { RULES_APPLIER_BUN, RULES_APPLIER_BUNFIG, RULES_APPLIER_CONFIG_FILE, RULES_APPLIER_ENTRY } from '../rules_applier';
import { HOST_MAP_TIMEOUT_START_SEC } from './host_map_unit';
import { checkDirectives } from './systemd_floors';
import type { Artifact, Renderer, RenderFacts } from './types';
import { artifact } from './types';

/** The host map renderer's bound: the same transaction (runTxn) behind the same host web lock. */
export const RULES_APPLY_TIMEOUT_START_SEC = HOST_MAP_TIMEOUT_START_SEC;

export function rulesApplyUnitBody(layout: AgentLayout): string {
  const dir = layout.rulesApplierDir;
  const configPath = join(layout.rulesApplierRoot, RULES_APPLIER_CONFIG_FILE);
  const lines = [
    `# Validates and applies the staged media rules for instance '${layout.instance}' (root's copy in ${dir}).`,
    '# Started by the agent via polkit (start only); never enabled.',
    '[Unit]',
    `Description=Dédalo publication host: validate and apply media rules - instance ${layout.instance}`,
    `After=${layout.agentWeb.unit}.service`,
    '',
    '[Service]',
    'Type=oneshot',
    'User=root',
    'Group=root',
    `WorkingDirectory=${dir}`,
    `ExecStart=${join(dir, RULES_APPLIER_BUN)} --no-env-file --no-install ${BUN_CONFIG_FLAG_PREFIX}${join(dir, RULES_APPLIER_BUNFIG)} ${join(dir, RULES_APPLIER_ENTRY)} --config ${configPath}`,
    'Environment=',
    `TimeoutStartSec=${RULES_APPLY_TIMEOUT_START_SEC}`,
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
    `SyslogIdentifier=${layout.rulesUnitName}`,
    '',
  ];
  return checkDirectives(lines).join('\n');
}

export const rulesApplyUnitRenderer: Renderer = {
  kind: 'rules_apply_unit',
  render(layout: AgentLayout, _facts: RenderFacts): Artifact[] {
    return [
      artifact(layout, {
        kind: 'rules_apply_unit',
        path: layout.rulesUnitPath,
        mode: 'unitFile',
        body: rulesApplyUnitBody(layout),
        effects: ['daemon_reload'],
      }),
    ];
  },
};
