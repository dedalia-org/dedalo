/**
 * init/decision_class.ts — the ONE rule for how a decision is asked (P2, owner-approved 2026-11):
 * needs_action (every option manual: never asked), typed (a producer-marked option: Enter alone
 * settles nothing — choosing it asks for a typed yes), auto (exactly one option, not manual, not typed: resolved without asking), choose
 * (Enter takes the shown default). Plus typedMarkProblems, the gate the producers' marks must pass.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyDecision, OWNER_CHANGE_ITEM, TYPED_ACTION_KINDS, typedMarkProblems } from '../src/provision/init/decision_class';
import type { Item, ItemOption } from '../src/provision/init/types';

const MANUAL: ItemOption = { id: 'manual', label: 'by hand', resolves: 'manual', effect: 'what choosing it does' };
const ACT: ItemOption = { id: 'act', label: 'do it', resolves: 'act', effect: 'what choosing it does' };
const ACT_TYPED: ItemOption = { ...ACT, confirm: 'typed' };
const SKIP: ItemOption = { id: 'skip', label: 'leave it', resolves: 'skip', effect: 'what choosing it does' };

function decision(options: readonly ItemOption[], extra: Partial<Item> = {}): Item {
  return {
    id: 'declaration.layout',
    list: 'decision',
    area: 'declaration',
    title: 't',
    facts: [],
    commands: [],
    options,
    after: [],
    blocking: false,
    optional: false,
    operatorFile: false,
    hostWide: false,
    ...extra,
  };
}

describe('classifyDecision', () => {
  test('needs_action: every option manual (one or several); its answer is the manual option (the default when it names one)', () => {
    expect(classifyDecision(decision([MANUAL], { defaultOption: 'manual' }))).toEqual({ kind: 'needs_action', enter: 'manual' });
    expect(classifyDecision(decision([MANUAL]))).toEqual({ kind: 'needs_action', enter: 'manual' });
    const mount: ItemOption = { id: 'mount', label: 'mount option', resolves: 'manual', confirm: 'typed', effect: 'what choosing it does' };
    // A typed mark on a manual-only decision does not make it askable: init still can do nothing.
    expect(classifyDecision(decision([MANUAL, mount], { defaultOption: 'mount' }))).toEqual({ kind: 'needs_action', enter: 'mount' });
  });

  test('typed: any typed option makes the whole decision typed — Enter takes nothing, even a single option', () => {
    expect(classifyDecision(decision([ACT_TYPED, MANUAL], { defaultOption: 'act' }))).toEqual({ kind: 'typed', enter: null });
    expect(classifyDecision(decision([ACT_TYPED]))).toEqual({ kind: 'typed', enter: null });
    expect(classifyDecision(decision([ACT, { ...SKIP, confirm: 'typed' }], { defaultOption: 'act' })).kind).toBe('typed');
  });

  test('auto: exactly one option, not manual, not typed (any resolution)', () => {
    expect(classifyDecision(decision([ACT]))).toEqual({ kind: 'auto', enter: 'act' });
    expect(classifyDecision(decision([{ id: 'apache', label: 'apache', resolves: 'act', effect: 'what choosing it does' }], { defaultOption: 'apache' }))).toEqual({ kind: 'auto', enter: 'apache' });
    expect(classifyDecision(decision([{ id: 'relocate', label: 'r', resolves: 'relocate', effect: 'what choosing it does' }])).kind).toBe('auto');
  });

  test('choose: one acting option PLUS manual or skip is a real choice, never auto; Enter takes the default, or nothing without one', () => {
    expect(classifyDecision(decision([ACT, MANUAL], { defaultOption: 'act' }))).toEqual({ kind: 'choose', enter: 'act' });
    expect(classifyDecision(decision([MANUAL, SKIP], { defaultOption: 'manual' }))).toEqual({ kind: 'choose', enter: 'manual' });
    expect(classifyDecision(decision([ACT, MANUAL]))).toEqual({ kind: 'choose', enter: null });
    // A default that names no option is not taken.
    expect(classifyDecision(decision([ACT, MANUAL], { defaultOption: 'ghost' }))).toEqual({ kind: 'choose', enter: null });
    expect(classifyDecision(decision([]))).toEqual({ kind: 'choose', enter: null });
  });
});

describe('typedMarkProblems', () => {
  test('an acting option on a typed action kind, an operator file, or a pairing replace needs the mark', () => {
    const vhost = decision([ACT, MANUAL], { id: 'web.vhost.0123abcd', action: { kind: 'vhost_reference', path: '/v', beforeSha: 'a', server: 'apache', edit: 'reference', line: 1 } });
    expect(typedMarkProblems(vhost)).toEqual(["web.vhost.0123abcd=act is not marked confirm: 'typed' (its action is vhost_reference)"]);
    expect(typedMarkProblems({ ...vhost, options: [ACT_TYPED, MANUAL] })).toEqual([]);
    expect(typedMarkProblems(decision([ACT, MANUAL], { operatorFile: true }))).toHaveLength(1);
    const removal = decision([{ id: 'remove', label: 'r', resolves: 'act', effect: 'what choosing it does' }, SKIP], {
      id: 'pair.package',
      action: { kind: 'pair_package_remove', path: '/x.pairing' },
    });
    expect(typedMarkProblems(removal)).toEqual(["pair.package=remove is not marked confirm: 'typed' (its action is pair_package_remove)"]);
    const replace = decision([{ id: 'replace', label: 'r', resolves: 'replace', effect: 'what choosing it does' }, SKIP, MANUAL], { id: 'pair.engine' });
    expect(typedMarkProblems(replace)).toEqual(["pair.engine=replace is not marked confirm: 'typed' (it replaces the pairing)"]);
  });

  test('manual, skip and relocate options need no mark; an ordinary act option neither', () => {
    expect(typedMarkProblems(decision([MANUAL, SKIP, { id: 'relocate', label: 'r', resolves: 'relocate', effect: 'what choosing it does' }], { hostWide: true, operatorFile: true }))).toEqual([]);
    expect(typedMarkProblems(decision([ACT, MANUAL]))).toEqual([]);
  });

  test('ONLY those are typed (owner decision 2026-11-28): a mark on an SELinux boolean, a host-wide setting or a by-hand answer is a problem too', () => {
    const excess = "is marked confirm: 'typed' but edits no operator file, changes no owner, removes or replaces no secret and replaces no pairing";
    // A host-wide setting is an ordinary numbered choice: no mark is asked for, and one is refused.
    expect(typedMarkProblems(decision([ACT, MANUAL], { hostWide: true }))).toEqual([]);
    expect(typedMarkProblems(decision([ACT_TYPED, MANUAL], { hostWide: true }))).toEqual([`declaration.layout=act ${excess}`]);
    const boolean = decision([ACT, { id: 'boolean', label: 'b', resolves: 'act', effect: 'what choosing it does' }], {
      optionActions: { boolean: { kind: 'sebool', name: 'httpd_enable_homedirs', value: true, previous: false } },
    } as Partial<Item>);
    expect(typedMarkProblems(boolean)).toEqual([]);
    expect(typedMarkProblems({ ...boolean, options: [ACT, { id: 'boolean', label: 'b', resolves: 'act', effect: 'e', confirm: 'typed' }] } as Item)).toEqual([`declaration.layout=boolean ${excess}`]);
    // A by-hand answer does nothing on the host: even on an operator-file item it carries no mark.
    expect(typedMarkProblems(decision([ACT_TYPED, { ...MANUAL, confirm: 'typed' }], { operatorFile: true }))).toEqual([`declaration.layout=manual ${excess}`]);
  });

  // C6 (every OS): the museum's site home became root's inside "Apply these N changes?".
  test("changing the OWNER of a directory of the operator's (the site home, home.root) is confirmed by typing — the mark is required, and only there", () => {
    const chown = { kind: 'path_meta', path: '/home/example.org', uid: 0, gid: 0, mode: 0o755 } as const;
    const home = (options: ItemOption[]) => ({ ...decision(options, { action: chown } as Partial<Item>), id: OWNER_CHANGE_ITEM }) as Item;
    expect(typedMarkProblems(home([ACT, MANUAL]))).toEqual(["home.root=act is not marked confirm: 'typed' (it changes the owner of a directory of yours)"]);
    expect(typedMarkProblems(home([ACT_TYPED, MANUAL]))).toEqual([]);
    expect(classifyDecision(home([ACT_TYPED, MANUAL])).kind).toBe('typed');
    // Another item's path_meta (root's own file, its mode) asks for no typed yes.
    expect(typedMarkProblems(decision([ACT, MANUAL], { action: chown } as Partial<Item>))).toEqual([]);
  });

  test('the typed action kinds: the three operator-file edits and the removal of the pairing package (a secret)', () => {
    expect([...TYPED_ACTION_KINDS].sort()).toEqual(['nginx_map_seed', 'pair_package_remove', 'vhost_manual_removal', 'vhost_reference']);
  });

  test('the spec lists exactly the kinds of TYPED_ACTION_KINDS (RDA-1435)', () => {
    const spec = readFileSync(join(import.meta.dir, '../../../engineering/PUBLICATION_HOST_SPEC.md'), 'utf8');
    const listed = /`TYPED_ACTION_KINDS` \(([^)]*)\)/.exec(spec)?.[1] ?? '';
    expect([...listed.matchAll(/`(\w+)`/g)].map(match => match[1] ?? '').sort()).toEqual([...TYPED_ACTION_KINDS].sort());
  });
});
