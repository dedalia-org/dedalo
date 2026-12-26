/**
 * WHAT AN APPLY STILL OWES A SERVICE (G3-R7-publication#2-1, RDA-795). The agent and v2 read their settings, token and TLS
 * material once, at start. An apply writes those files first and restarts the units last, so one stopped in between
 * (a refused configtest, a failed import, a kill) leaves new files under a service still running on the old ones — a
 * revoked client CA still trusted — and the next plan, which compares FILES, finds nothing to do.
 *
 * The same holds of every service action whose cause is gone once the files are written: polkit's restart after
 * fapolicyd loaded our rules (the load has a record of its own, the restart had none: polkitd went on without the
 * agent's grant), the host map renderer's start after identities.json or a sweep, the web server's and PHP-FPM's
 * reload. OWED below is the whole list; an `enable`, a `start` of a stopped service, a group or a label is read
 * from the host itself by the next plan.
 *
 * So the debt is a fact on the host: `<config_base>/<instance>/restart.owed` (root:root 0644, the units, one per
 * line), written BEFORE the first file of an apply that will act on one of them (on a first apply, as soon as the
 * directory exists), removed only when the whole apply succeeded. While it stands, plan() plans those actions
 * again. An apply killed between the restart and the removal restarts once too often; never once too few.
 */
import { join } from 'node:path';
import type { AgentLayout } from './layout';
import { HOST_MAP_UNIT } from './layout';
import type { Action } from './plan';
import type { ArtifactEffect } from './render/types';

export const RESTART_OWED_NAME = 'restart.owed';
export const RESTART_OWED_MODE = 0o644;

/** polkit's unit, Debian and EL alike: restarted after fapolicyd loaded our rule file (plan.ts, the tail). */
export const POLKIT_UNIT = 'polkit';

type OwedLayout = Pick<AgentLayout, 'agentUnitName' | 'v2' | 'web' | 'site' | 'fapolicyd'>;
/** What the next plan does again: an effect a written file has too, or one only the tail knows. */
export type OwedEffect = ArtifactEffect | 'restart_polkit' | 'start_host_map';
interface Owed {
  readonly effect: OwedEffect;
  readonly op: 'restart' | 'start' | 'web-reload' | 'fpm-reload';
  readonly unit: string;
}

export function restartOwedPath(layout: Pick<AgentLayout, 'instanceDir'>): string {
  return join(layout.instanceDir, RESTART_OWED_NAME);
}

/** The restarts the plan's effects can ask for: the effect, and the unit it restarts. */
export function restartEffects(layout: Pick<AgentLayout, 'agentUnitName' | 'v2'>): readonly (readonly [ArtifactEffect, string])[] {
  return [
    ['restart_agent', layout.agentUnitName],
    ['restart_v2', layout.v2.unit],
  ];
}

/** Every service action of this layout's tail that no later plan can derive from the host. */
function owedActions(layout: OwedLayout): Owed[] {
  const owed: Owed[] = restartEffects(layout).map(([effect, unit]) => ({ effect, op: 'restart', unit }));
  const map = layout.web.server === 'nginx' && layout.web.nginxMap === 'conf_d';
  if (layout.site !== null || map) owed.push({ effect: 'reload_web', op: 'web-reload', unit: layout.web.unit });
  if (layout.site?.v1 != null) owed.push({ effect: 'reload_fpm', op: 'fpm-reload', unit: layout.site.v1.fpm.unit });
  if (layout.fapolicyd !== null) owed.push({ effect: 'restart_polkit', op: 'restart', unit: POLKIT_UNIT });
  if (map) owed.push({ effect: 'start_host_map', op: 'start', unit: HOST_MAP_UNIT });
  return owed;
}

/** The units whose action in `actions` is a debt until it is done. */
export function owedUnits(layout: OwedLayout, actions: readonly Action[]): string[] {
  const asked = new Set(actions.map(action => ('unit' in action ? `${action.op} ${action.unit}` : '')));
  return [...new Set(owedActions(layout).filter(({ op, unit }) => asked.has(`${op} ${unit}`)).map(({ unit }) => unit))];
}

export function renderRestartOwed(units: readonly string[]): string {
  return `${units.join('\n')}\n`;
}

/** The effects a standing record owes; none without one. A record that cannot be read, or names no unit of ours, was damaged: all are owed. */
export function owedEffects(layout: OwedLayout, text: string | null | undefined): ReadonlySet<OwedEffect> {
  if (text === undefined) return new Set();
  const named = new Set((text ?? '').split('\n'));
  const all = owedActions(layout);
  const owed = all.filter(({ unit }) => named.has(unit));
  return new Set((owed.length > 0 ? owed : all).map(({ effect }) => effect));
}
