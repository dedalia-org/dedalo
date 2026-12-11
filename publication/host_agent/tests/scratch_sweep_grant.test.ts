/**
 * THE SCRATCH SWEEP AND ITS GRANT ARE ONE CONTRACT (review of f3bf1f3e46, RCY-104 × RCY-373).
 *
 * The polkit rule grants the agent start/stop of `<v2.unit>-scratch@<port>` on THIS instance's
 * scratch band only; every v2 install and rollback first sweeps the scratch units systemd lists.
 * A unit listed OUTSIDE the band (a pre-band agent's ephemeral port, a re-ported v2.port, a failed
 * instance `list-units --all` keeps) is one the agent can never stop: asking polkit throws on a
 * real host, and the sweep refused every install after that. Gated here by OUTCOME against the
 * RENDERED rule, evaluated as polkitd would (tests/support/polkit_decide.ts):
 *
 *   1. the agent's sweep asks to stop ONLY units the rendered rule answers `yes` for, and every
 *      listed unit the rule refuses comes back as `outOfBand` (reported, never a refusal);
 *   2. `provision apply` (root) clears exactly the listed units the rule refuses, so after it
 *      every listed scratch unit is one the agent may stop — and a second plan has nothing to do.
 */
import { describe, expect, test } from 'bun:test';
import { config } from '../src/config';
import { createExec } from '../src/exec';
import { apply } from '../src/provision/apply';
import type { AgentLayout } from '../src/provision/layout';
import { derive } from '../src/provision/layout';
import { plan } from '../src/provision/plan';
import { polkitRenderer } from '../src/provision/render/polkit';
import { v2ScratchBand } from '../src/provision/render/unit_v2';
import { unixDeclaration } from './fixtures/provision_declaration';
import { FIXTURE_FACTS } from './fixtures/provision_facts';
import { decide, MANAGE_UNITS } from './support/polkit_decide';
import { FakeHost } from './support/provision_fake_host';

const BASE = derive(unixDeclaration());

/** The layout with its v2 on `port` (the health URL follows it, as derive() pins it). */
function onPort(port: number): AgentLayout {
  const url = new URL(BASE.v2.healthUrl);
  url.port = String(port);
  return { ...BASE, v2: { ...BASE.v2, port, healthUrl: url.toString() } };
}

const rule = (layout: AgentLayout): string => polkitRenderer.render(layout, FIXTURE_FACTS)[0]!.body;
const stopDecision = (layout: AgentLayout, unit: string) => decide(rule(layout), layout.identity.agentUser, MANAGE_UNITS, unit, 'stop');

/** What systemd lists on a host that ran the pre-band agent, then this one (`list-units --all`). */
function listedUnits(layout: AgentLayout): string[] {
  const prefix = `${layout.v2.unit}-scratch@`;
  const band = v2ScratchBand(layout.v2.port);
  const ports = [
    band.first, // in band (a scratch the agent died before stopping)
    band.last, // in band, failed
    layout.v2.port, // v2's own port: never the band
    band.first - 1,
    band.last + 1, // just past the band (a sibling's after a re-port)
    41234, // the pre-band agent's ephemeral port (freeLoopbackPort), failed
    1024,
  ];
  return [...new Set(ports)].map(port => `${prefix}${port}.service`);
}

/** A systemd + polkitd stand-in: lists `units`; a stop is answered by the RENDERED rule. */
function polkitJudgedSystemd(layout: AgentLayout, units: readonly string[]) {
  const asked: { unit: string; decision: string }[] = [];
  const spawner = {
    async run(argv: readonly string[]) {
      if (argv[1] === 'list-units') {
        return { code: 0, stdout: units.map(unit => `${unit} loaded failed failed Dédalo v2 scratch`).join('\n'), stderr: '' };
      }
      if (argv[1] === 'stop') {
        const unit = argv[2] as string;
        const decision = stopDecision(layout, unit);
        asked.push({ unit, decision });
        return decision === 'yes'
          ? { code: 0, stdout: '', stderr: '' }
          : { code: 1, stdout: '', stderr: `Failed to stop ${unit}: Access denied` };
      }
      throw new Error(`unexpected argv ${argv.join(' ')}`);
    },
  };
  return { spawner, asked };
}

describe('the agent sweep stops only what the rendered rule grants', () => {
  for (const port of [3100, 1024, 40000, 65534]) {
    test(`v2.port ${port}: no stop the rule refuses is asked; every refused listed unit is reported, none refuses the sweep`, async () => {
      const layout = onPort(port);
      const units = listedUnits(layout);
      const host = polkitJudgedSystemd(layout, units);
      const x = createExec({ ...config, V2_UNIT: layout.v2.unit, V2_HEALTH_URL: layout.v2.healthUrl }, host.spawner);

      const sweep = await x.v2ScratchStopOrphans();

      expect(host.asked.filter(stop => stop.decision !== 'yes')).toEqual([]);
      const granted = units.filter(unit => stopDecision(layout, unit) === 'yes').sort();
      const refused = units.filter(unit => stopDecision(layout, unit) !== 'yes').sort();
      expect(granted.length).toBeGreaterThan(0); // non-degenerate: the band holds listed units
      expect(refused.length).toBeGreaterThan(0);
      expect([...sweep.stopped].sort()).toEqual(granted);
      expect(host.asked.map(stop => stop.unit).sort()).toEqual(granted);
      expect([...sweep.outOfBand].sort()).toEqual(refused);
    });
  }

  test('a granted stop that still fails (dbus, a hung job) refuses the sweep loudly: the release must not run unseen', async () => {
    const layout = onPort(3100);
    const x = createExec({ ...config, V2_UNIT: layout.v2.unit, V2_HEALTH_URL: layout.v2.healthUrl }, {
      async run(argv: readonly string[]) {
        return argv[1] === 'list-units'
          ? { code: 0, stdout: `${layout.v2.unit}-scratch@3101.service loaded active running x\n`, stderr: '' }
          : { code: 1, stdout: '', stderr: 'Job for unit timed out' };
      },
    });
    await expect(x.v2ScratchStopOrphans()).rejects.toThrow(/scratch/);
  });
});

describe('provision apply (root) clears what the rule refuses', () => {
  test('after apply every listed scratch unit is one the agent may stop; a second plan clears nothing', () => {
    const layout = BASE;
    const host = new FakeHost(layout);
    for (const unit of listedUnits(layout)) host.scratchListed.add(unit);
    const report = apply(plan(layout, host.state()), host);
    expect(report.ok).toBe(true);

    const cleared = host.calls.filter(call => call.startsWith('clear-scratch ')).map(call => call.slice('clear-scratch '.length)).sort();
    const refused = listedUnits(layout).filter(unit => stopDecision(layout, unit) !== 'yes').sort();
    expect(cleared).toEqual(refused);
    const left = [...host.scratchListed];
    expect(left.length).toBeGreaterThan(0); // the in-band ones are the agent's own, never root's to touch
    for (const unit of left) expect(stopDecision(layout, unit)).toBe('yes');

    expect(plan(layout, host.state()).filter(action => action.op === 'scratch-clear')).toEqual([]);
  });

  test('a host where the listing could not be read clears nothing (not observed is not "none")', () => {
    const layout = BASE;
    const host = new FakeHost(layout);
    host.scratchListed.add(`${layout.v2.unit}-scratch@41234.service`);
    const { scratchInstances: _unread, ...state } = host.state();
    expect(plan(layout, state).filter(action => action.op === 'scratch-clear')).toEqual([]);
  });
});
