/**
 * SPEC ↔ CODE — the two privilege-boundary controls are STATED in engineering/PUBLICATION_HOST_SPEC.md
 * §2 (items 5 and 6) and the package README, and ENFORCED in code. A stated rule needs a gate
 * (DEC-12): this holds the statements to the code, so neither the prose nor the control can
 * drift into "protects nothing" unseen.
 *
 *   - the media include's directive allowlist (src/rules/directives.ts) — what keeps the
 *     root-parsed include (sudo configtest, polkit reload) from being a root door;
 *   - pushed release code never runs as the agent user (src/exec.ts v2ScratchBoot starts the
 *     `<V2_UNIT>-scratch@<port>` unit; tests/exec.test.ts pins no named command runs Bun).
 *
 * And the §9 (`provision init`) statements a reader acts on: the two closed command sets'
 * sizes, the MODES rows, the artifact kinds and validators, the lock path and waits, and the
 * one polkit pair the host map adds to item 5.
 *
 * Reads repo files outside the package: a dev-time gate only.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { auditAttrExec, fapolicydExec, initExec, provisionExec } from '../src/exec';
import { EXIT } from '../src/provision/cli';
import { derive, HOST_MAP_UNIT, MODES, PUBHOST_GROUP, RULES_UNIT_PREFIX } from '../src/provision/layout';
import { INIT_BASE, LOCK_WAIT_MS } from '../src/provision/lock';
import { polkitRenderer } from '../src/provision/render/polkit';
import { sudoersRenderer } from '../src/provision/render/sudoers';
import { ARTIFACT_KINDS, ARTIFACT_VALIDATORS } from '../src/provision/render/types';
import { tlsDeclaration, unixDeclaration } from './fixtures/provision_declaration';
import { FIXTURE_FACTS } from './fixtures/provision_facts';

const PACKAGE = join(import.meta.dir, '..');
const SPEC = readFileSync(join(PACKAGE, '..', '..', 'engineering', 'PUBLICATION_HOST_SPEC.md'), 'utf8');
const README = readFileSync(join(PACKAGE, 'README.md'), 'utf8');

/** Spec §2 numbered item `n` (`n. **…`), up to item n+1 or a blank line, whichever comes first. */
function specItem(n: number): string {
  const start = SPEC.indexOf(`\n${n}. **`);
  if (start === -1) throw new Error(`spec: no item "${n}. **" — the statement has nowhere to live`);
  const ends = [SPEC.indexOf(`\n${n + 1}. **`, start + 1), SPEC.indexOf('\n\n', start + 1)].filter(i => i !== -1);
  return SPEC.slice(start, ends.length > 0 ? Math.min(...ends) : undefined);
}

const ALLOWLIST_SENTENCE =
  'The media include the agent installs is checked against a closed directive allowlist ' +
  '(`publication/host_agent/src/rules/directives.ts`) before root parses it: no module load, no include, ' +
  'no log or piped directive, no path outside MEDIA_ROOT. What remains runs at request time as the ' +
  'web-server user, the trust §2.6 already gives the paired engine.';

describe('spec §2 states the privilege boundary the code enforces', () => {
  test('item 5 carries the allowlist sentence verbatim, and the file it names exists', () => {
    expect(specItem(5).replace(/\s+/g, ' ')).toContain(ALLOWLIST_SENTENCE);
    expect(existsSync(join(PACKAGE, 'src', 'rules', 'directives.ts'))).toBe(true);
  });

  test('item 5 states release code never runs as the agent, and no OPEN gap is left standing', () => {
    const item = specItem(5).replace(/\s+/g, ' ');
    expect(item).toContain('Pushed release code never runs as the agent user.');
    expect(item).toContain('`<v2 unit>-scratch@<port>`');
    expect(item).not.toContain('OPEN');
    // the code the sentence describes: a unit start, never a spawn of Bun (the config has no BUN_BIN)
    const exec = readFileSync(join(PACKAGE, 'src', 'exec.ts'), 'utf8');
    expect(exec).toContain("spawner.run([SYSTEMCTL, 'start', unit]");
    expect(exec).not.toMatch(/BUN_BIN/);
  });

  test('item 6 lists the allowlist among what the agent validates (directives.ts cites it)', () => {
    const item = specItem(6).replace(/\s+/g, ' ');
    expect(item).toContain('directive allowlist');
    expect(item).not.toContain('second-guess');
    expect(readFileSync(join(PACKAGE, 'src', 'rules', 'directives.ts'), 'utf8')).toContain('spec §2.6');
  });

  test('the README states both controls', () => {
    expect(README).toContain('`src/rules/directives.ts`');
    expect(README).toContain('`<V2_UNIT>-scratch@<slot>`'); // RCZ-049: a slot on its own socket, no port
    expect(README).not.toMatch(/Open: the scratch template/);
  });
});

/**
 * G3-R1-publication#1-2: SEC7-042/044 moved the configtest and the reload into root's oneshot and
 * retired the sudo grant, and the README, spec and manual went on stating the old grants. What the
 * provisioner RENDERS decides what the three may say.
 */
describe('the README, spec §2.5 and the operator manual state the grants the provisioner renders', () => {
  const DOCS = join(PACKAGE, '..', '..', 'docs', 'install');
  const section = (text: string, from: string, to: string): string => {
    const start = text.indexOf(from);
    if (start === -1) throw new Error(`no "${from}"`);
    return text.slice(start, text.indexOf(to, start + from.length)).replace(/\s+/g, ' ');
  };
  const concepts = readFileSync(join(DOCS, 'publication_host_concepts.md'), 'utf8');
  const STATED = [
    ['README', section(README, '\n## Privileges', '\n## ')],
    ['spec item 5', specItem(5).replace(/\s+/g, ' ')],
    ['concepts', section(concepts, '\n## Its only privilege', '\n## ')],
  ] as const;

  test.each(['unix', 'tls'] as const)('%s: no sudoers artifact, and polkit grants the rules oneshot start, no web reload', kind => {
    const layout = derive(kind === 'unix' ? unixDeclaration() : tlsDeclaration());
    expect(sudoersRenderer.appliesTo?.(layout)).toBe(false);
    const rule = polkitRenderer.render(layout, FIXTURE_FACTS)[0]?.body ?? '';
    expect(rule).toContain(`unit === "${RULES_UNIT_PREFIX}${layout.instance}.service" && verb === "start"`);
    expect(rule).not.toMatch(/verb === "reload"/);
  });

  test('each names the rules oneshot and its start grant, and claims no sudo rule or direct web reload', () => {
    for (const [where, text] of STATED) {
      expect([where, text.includes(`${RULES_UNIT_PREFIX}<instance>`)]).toEqual([where, true]);
      expect([where, /\bNO sudo grant|has no `sudo` rule/.test(text)]).toEqual([where, true]);
      expect([where, /sudo -n|sudoers\*\* rule|a `sudo` rule|`reload` of|reloading the web server's unit/.exec(text)?.[0]]).toEqual([where, undefined]);
    }
  });

  // RDA-785/852: the gate above reads one section; the rest of the README and §9.6 still named the retired grants.
  test('the whole README and spec: no sudoers artifact, no lock an agent takes, the links as laid out, the verbs as install.sh takes them', () => {
    const readme = README.replace(/\s+/g, ' ');
    const locks = specSubsection(6).replace(/\s+/g, ' ');
    const layout = derive(unixDeclaration());
    expect(layout.host.locksDir.length > 0 && [MODES.hostLocks.group, MODES.hostWebLock.group]).toEqual(['root', 'root']);
    expect(readme).not.toMatch(/the sudoers rule,/);
    expect(locks).not.toMatch(/by every agent|agents? open/);
    expect(locks).toContain('by root only (SEC7-063');
    for (const text of [readme, SPEC.replace(/\s+/g, ' ')]) {
      expect(text).toContain('repoints `links/scratch`');
      expect(text).not.toContain('`v2/scratch`');
    }
    expect(readFileSync(join(PACKAGE, 'deploy', 'install.sh'), 'utf8')).toContain('install.sh <instance> check [--exit-code]');
    expect(readme).toContain('`apply` takes nothing after it, `check` only `--exit-code`');
  });

  test('no operator page hands the agent a sudo grant', () => {
    const pages = [...new Bun.Glob('publication_host*.md').scanSync(DOCS)];
    expect(pages.length).toBeGreaterThan(5);
    const claims = pages.flatMap(page => [...readFileSync(join(DOCS, page), 'utf8').replace(/\s+/g, ' ').matchAll(/`sudo` and polkit|polkit and `sudo`|through one `sudo` rule/g)].map(m => `${page}: ${m[0]}`));
    expect(claims).toEqual([]);
  });
});

/** Spec §9 subsection `9.n`, up to the next `### ` heading. */
function specSubsection(n: number): string {
  const start = SPEC.indexOf(`\n### 9.${n} `);
  if (start === -1) throw new Error(`spec: no "### 9.${n}" — the statement has nowhere to live`);
  const end = SPEC.indexOf('\n### ', start + 1);
  return SPEC.slice(start, end === -1 ? undefined : end);
}

describe('spec §9 (provision init) states what the code is', () => {
  test('§9.3: the two closed command sets have the sizes the spec gives', () => {
    const text = specSubsection(3).replace(/\s+/g, ' ');
    expect(text).toContain(`\`provisionExec()\` is the closed set of **${Object.keys(provisionExec()).length}** commands`);
    expect(text).toContain(`\`initExec()\` is a separate closed set of **${Object.keys(initExec()).length}** commands`);
  });

  test('§9.4: every artifact kind and validator the table names is in the census', () => {
    const table = specSubsection(4);
    const kinds = [...table.matchAll(/^\| `([a-z0-9_]+)` \|/gm)].map(m => m[1]);
    expect(kinds).toEqual(['web_include', 'fpm_pool', 'nginx_map_include', 'host_map_unit', 'logrotate', 'logrotate_v1']);
    expect(table).toContain(`${['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'][kinds.length - 1]} artifact kinds join`);
    for (const kind of kinds) expect(ARTIFACT_KINDS as readonly string[]).toContain(kind as string);
    for (const validator of ['web', 'fpm']) expect(ARTIFACT_VALIDATORS as readonly string[]).toContain(validator);
  });

  test('§9.5: every MODES row the table lists is the layout.ts row, owner, group and mode', () => {
    const rows = [...specSubsection(5).matchAll(/^\| `([A-Za-z0-9]+)` \| (\w+) \| (\w+) \| (\d+) \|$/gm)];
    expect(rows.length).toBeGreaterThanOrEqual(17);
    for (const [, key, owner, group, mode] of rows) {
      const row = (MODES as Record<string, { owner: string; group: string; mode: number }>)[key as string];
      expect(row, `MODES.${key}`).toBeDefined();
      expect([key, row?.owner, row?.group, row?.mode.toString(8).padStart(4, '0')]).toEqual([key, owner, group, mode]);
    }
    expect(specSubsection(5)).toContain(`\`pubhost\` is the group \`${PUBHOST_GROUP}\``);
  });

  test('§9.6: the lock path, the wait and the busy exit are lock.ts / cli.ts', () => {
    const text = specSubsection(6).replace(/\s+/g, ' ');
    expect(text).toContain(`\`${INIT_BASE}/<instance>/init.lock\``);
    expect(text).toContain(`apply waits ${LOCK_WAIT_MS.instance / 1000} s`);
    expect(text).toContain(`check ends exit **${EXIT.BUSY} (busy)**`);
  });

  test('item 5 names the one polkit pair the host map adds, by its unit', () => {
    expect(specItem(5).replace(/\s+/g, ' ')).toContain(`\`start\` of \`${HOST_MAP_UNIT}.service\``);
  });

  test('item 5: fapolicyd adds NO polkit pair (the retired trust oneshot is named nowhere in it); §9.3 names its closed set and its five commands', () => {
    const item = specItem(5).replace(/\s+/g, ' ');
    expect(item).toContain('fapolicyd adds NO pair');
    expect(item).not.toContain('dedalo-pubhost-trust');
    const text = specSubsection(3).replace(/\s+/g, ' ');
    expect(Object.keys(fapolicydExec())).toHaveLength(5);
    expect(text).toContain('`fagenrules --load` bounded by `FAPOLICYD_PROBE_TIMEOUT_MS`');
    for (const command of ['`systemctl is-active --quiet fapolicyd.service`', '`fagenrules --load`', '`fapolicyd-cli --update`', '`systemctl try-restart fapolicyd.service`']) expect(text).toContain(command);
    expect(text).not.toContain('--dump-db');
  });

  test("§9.3 names root's audit rotation set: auditAttrExec's two keys, its four flips, its one user", () => {
    const text = specSubsection(3).replace(/\s+/g, ' ');
    expect(Object.keys(auditAttrExec()).sort()).toEqual(['appendOnly', 'immutable']);
    expect(text).toContain("`auditAttrExec()`, used by `src/audit_rotate_main.ts` alone: the four flips `chattr -a|+a|-i|+i -- <absolute path>`");
    // who can REACH the door, not who spells its call (review of f625296fa1 #5): the name anywhere
    // (an aliased import names it), or the whole exec module — a namespace import, a star re-export,
    // or loaded dynamically by import()/require() (review of 047266ae2d #3)
    const EXEC = String.raw`['"\`][^'"\`]*\/exec(?:\.ts)?['"\`]`;
    const reaches = (text: string): boolean =>
      /\bauditAttrExec\b/.test(text) ||
      new RegExp(String.raw`\b(?:import|export)\s+\*(?:\s+as\s+\w+)?\s+from\s+${EXEC}`).test(text) ||
      new RegExp(String.raw`\b(?:import|require)\s*\(\s*${EXEC}`).test(text);
    const users = [...new Bun.Glob('src/**/*.ts').scanSync(PACKAGE)].filter(file => file !== 'src/exec.ts' && reaches(readFileSync(join(PACKAGE, file), 'utf8'))).sort();
    expect(users).toEqual(['src/audit_rotate_main.ts']);
    for (const planted of [
      "import { auditAttrExec as attrDoor } from './exec';\nattrDoor().appendOnly(p, false);",
      "import * as exec from '../exec';\nexec['audit' + 'AttrExec']();",
      'const door = deps.auditAttrExec;',
      "const exec = await import('./exec');\nexec['audit' + 'AttrExec']();",
      "const { [name]: door } = await import(\n  '../exec.ts');",
      "const exec = require('./exec');",
      'const exec = await import(`../exec`);',
      "export * from './exec';",
    ])
      expect([planted, reaches(planted)]).toEqual([planted, true]);
    expect(reaches("import { provisionExec } from './exec';")).toBe(false);
    expect(reaches("const m = await import('./exec_contract');\nimport { x } from './executor';")).toBe(false);
  });
});

