/**
 * THE RESTART AN APPLY STILL OWES (G3-R7-publication#2-1). The agent and v2 read their settings, token and TLS
 * material once, at start. An apply writes those files first and restarts the units last, so one stopped in between
 * (a refused configtest, a failed import, a kill) leaves new files under a service still running on the old ones — a
 * revoked client CA still trusted — and the next plan, which compares FILES, finds nothing to do.
 *
 * So the debt is a fact on the host: `<config_base>/<instance>/restart.owed` (root:root 0644, the units, one per
 * line), written BEFORE the first file of an apply that will restart one of them, removed only when the whole apply
 * succeeded. While it stands, plan() plans those restarts again. An apply killed between the restart and the
 * removal restarts once too often; never once too few.
 */
import { join } from 'node:path';
import type { AgentLayout } from './layout';
import type { Action } from './plan';
import type { ArtifactEffect } from './render/types';

export const RESTART_OWED_NAME = 'restart.owed';
export const RESTART_OWED_MODE = 0o644;

type OwedLayout = Pick<AgentLayout, 'instanceDir' | 'agentUnitName' | 'v2'>;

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

/** This instance's own units that `actions` restart (polkit's restart is not a debt: its rules load has its own record). */
export function restartedUnits(layout: OwedLayout, actions: readonly Action[]): string[] {
  const own = new Set(restartEffects(layout).map(([, unit]) => unit));
  return [...new Set(actions.flatMap(action => (action.op === 'restart' && own.has(action.unit) ? [action.unit] : [])))];
}

export function renderRestartOwed(units: readonly string[]): string {
  return `${units.join('\n')}\n`;
}

/** The effects a standing record owes; none without one. A record that cannot be read, or names no unit of ours, was damaged: both are owed. */
export function owedRestartEffects(layout: OwedLayout, text: string | null | undefined): ArtifactEffect[] {
  if (text === undefined) return [];
  const named = new Set((text ?? '').split('\n'));
  const owed = restartEffects(layout).filter(([, unit]) => named.has(unit));
  return (owed.length > 0 ? owed : restartEffects(layout)).map(([effect]) => effect);
}
