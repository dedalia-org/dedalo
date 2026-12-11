/**
 * Evaluate a RENDERED polkit rule (src/provision/render/polkit.ts) with a stand-in `polkit`
 * object: the decision polkitd would take, not the text. One copy, shared by the grant gate
 * (provision_render_grants.test.ts) and every gate that holds a caller of the grant to it (the
 * v2 scratch sweep, scratch_sweep_grant.test.ts; the release fake host, fixtures/release_host.ts).
 */

/** systemd's one polkit action for unit jobs (StartUnit/StopUnit/…). */
export const MANAGE_UNITS = 'org.freedesktop.systemd1.manage-units';

export type PolkitDecision = 'yes' | 'no' | 'not_handled';

export function decide(body: string, user: string, actionId: string, unit: string, verb: string): PolkitDecision {
  const holder: { rule?: (action: unknown, subject: unknown) => PolkitDecision } = {};
  const polkit = {
    Result: { YES: 'yes', NO: 'no', NOT_HANDLED: 'not_handled' },
    addRule: (fn: (action: unknown, subject: unknown) => PolkitDecision) => {
      holder.rule = fn;
    },
  };
  new Function('polkit', body)(polkit);
  const action = { id: actionId, lookup: (k: string) => (k === 'unit' ? unit : k === 'verb' ? verb : undefined) };
  if (holder.rule === undefined) throw new Error('decide: the rendered body registered no rule');
  return holder.rule(action, { user });
}
