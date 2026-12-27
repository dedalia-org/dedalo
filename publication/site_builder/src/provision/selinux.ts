/**
 * THE SELINUX LABELS THIS HOST PUTS ON WHAT IS PROVISIONED (RHEL and its family; RC1 findings F5, F6).
 *
 * Two labels decide whether a museum's sites work, and no owner, group or mode shows either:
 *
 *   - THE WEBSPACE'S. A directory made by hand or by `mkdir` takes its parent's label, and the web
 *     server may read only some. Where the host's own policy names a readable label for that path,
 *     putting it there (`restorecon`) is a plain correction and `plan()` plans it. Where the policy
 *     names an unreadable one, only a new rule helps, and adding a rule to the host's policy is the
 *     operator's decision: `check` and `apply` print the two commands and do not exit 0.
 *   - THE RUNTIME'S. The engine's Bun carries the engine's own type, by which systemd starts it in
 *     the engine's domain. A site's agent runs must never be in that domain, so such a `bun_bin` is
 *     refused by the plan, with the commands that make a copy of the site builder's own.
 *
 * WHAT IS READABLE is not a list of types here: the running policy is asked (`/sys/fs/selinux`), so
 * the operator's own rules and booleans count.
 *
 * NOT OBSERVED IS NEVER A VERDICT: no SELinux, or a question the host did not answer, decides nothing.
 */

import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, readSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/** The type `deploy/selinux/dedalo_engine.cil.tpl` gives the engine's Bun. */
const ENGINE_EXEC_TYPE = 'dedalo_engine_exec_t';

/** The domain of the web server, nginx and Apache alike, on every SELinux host. */
const WEB_DOMAIN = 'system_u:system_r:httpd_t:s0';

/** What the web server does with a directory it only walks through, with one it serves, and with a file. */
const WALK = [['dir', ['search']]] as const;
const SERVE = [
  ['dir', ['search', 'getattr']],
  ['file', ['getattr', 'open', 'read']],
  ['lnk_file', ['getattr', 'read']],
] as const;
type Needs = readonly (readonly [string, readonly string[]])[];

const SELINUX_FS = '/sys/fs/selinux';

/** The questions asked of a host. `null` = it did not say. */
export interface SelinuxProbe {
  /** The label the path carries; null when it is absent too. */
  labelOf(path: string): string | null;
  /** The label the host's policy gives that path. */
  defaultLabelOf(path: string): string | null;
  /** May the web server do all of this to an object with that label? */
  webMay(label: string, tclass: string, permissions: readonly string[]): boolean | null;
}

/**
 * One webspace: `readable`; `restorable` — the host's policy has a readable label for it, and it does
 * not carry it (or does not exist yet, and would be born with its parent's); or `unreadable` — `at` is
 * the directory whose label stops the web server, the webspace or one above it.
 */
export type WebspaceLabel =
  | { readonly webspace: string; readonly state: 'readable' | 'restorable' }
  | { readonly webspace: string; readonly state: 'unreadable'; readonly at: string; readonly label: string; readonly hasRule: boolean };

export interface SelinuxObservation {
  /** The type of `engine.bun_bin`, or null. */
  readonly bunType: string | null;
  readonly webspaces: readonly WebspaceLabel[];
}

/** Every need answered yes, any answered no, or null when one was not answered. */
function webCan(probe: SelinuxProbe, label: string, needs: Needs): boolean | null {
  const answers = needs.map(([tclass, permissions]) => probe.webMay(label, tclass, permissions));
  if (answers.includes(false)) return false;
  return answers.includes(null) ? null : true;
}

function defaultServes(probe: SelinuxProbe, path: string, needs: Needs): boolean {
  const label = probe.defaultLabelOf(path);
  return label !== null && webCan(probe, label, needs) === true;
}

function ancestorsOf(path: string): string[] {
  const out: string[] = [];
  for (let dir = dirname(path); dir !== '/'; dir = dirname(dir)) out.unshift(dir);
  return out;
}

/** The highest directory above the webspace that the web server may not walk through, if any. */
function closedParent(probe: SelinuxProbe, webspace: string): WebspaceLabel | null {
  for (const at of ancestorsOf(webspace)) {
    const label = probe.labelOf(at);
    if (label === null || webCan(probe, label, WALK) !== false) continue;
    return { webspace, state: 'unreadable', at, label, hasRule: defaultServes(probe, at, WALK) };
  }
  return null;
}

export function webspaceLabel(webspace: string, probe: SelinuxProbe): WebspaceLabel {
  const closed = closedParent(probe, webspace);
  if (closed) return closed;
  const label = probe.labelOf(webspace);
  const stopped = label === null || webCan(probe, label, SERVE) === false;
  if (!stopped) return { webspace, state: 'readable' };
  if (defaultServes(probe, webspace, SERVE)) return { webspace, state: 'restorable' };
  // A webspace that is not there yet has no label to judge: it is judged once it is made.
  return label === null ? { webspace, state: 'readable' } : { webspace, state: 'unreadable', at: webspace, label, hasRule: false };
}

/** The two facts `plan()` decides on, or undefined on a host without SELinux. */
export function observeSelinux(
  bun: string,
  webspaces: readonly string[],
  probe: SelinuxProbe | null = hostSelinux(),
): SelinuxObservation | undefined {
  if (probe === null) return undefined;
  return Object.freeze({
    bunType: probe.labelOf(bun)?.split(':')[2] ?? null,
    webspaces: Object.freeze(webspaces.map(webspace => webspaceLabel(webspace, probe))),
  });
}

/** Why this `bun_bin` cannot run a site's agent, with the commands; null when it can. */
export function engineRuntimeRefusal(bun: string, observed: SelinuxObservation | undefined, copy: string): string | null {
  if (observed?.bunType !== ENGINE_EXEC_TYPE) return null;
  return (
    `engine.bun_bin '${bun}' carries the SELinux type '${ENGINE_EXEC_TYPE}': systemd starts it in the ENGINE's domain, ` +
    `where no site's agent run may be. Give the site builder a copy of its own, with these commands:\n` +
    `  sudo install -d -o root -g root -m 0755 ${dirname(copy)}\n` +
    `  sudo install -o root -g root -m 0755 ${bun} ${copy}\n` +
    `  sudo restorecon -v ${copy}\n` +
    `and declare engine.bun_bin '${copy}'.`
  );
}

/** What an operator runs so that the web server can read this webspace. */
export function unreadableLabelLines(label: Extract<WebspaceLabel, { state: 'unreadable' }>): string[] {
  const type = label.label.split(':')[2] ?? label.label;
  const above = label.at === label.webspace ? '' : `, because of '${label.at}' above it`;
  const rule = `semanage fcontext -a -t httpd_sys_content_t '${label.at.replace(/[.+*?^$()[\]{}|\\]/g, '\\$&')}(/.*)?'`;
  return [
    `'${label.webspace}' cannot be read by the web server${above}: its SELinux type is '${type}'. Run:`,
    ...(label.hasRule ? [] : [`  sudo ${rule}`]),
    `  sudo restorecon ${label.hasRule ? '-v' : '-Rv'} ${label.at}`,
  ];
}

/* ── the real host ─────────────────────────────────────────────────────────────────── */

function lineOf(argv: readonly [string, ...string[]]): string | null {
  const [command, ...args] = argv;
  const { status, stdout } = spawnSync(command, args, { encoding: 'utf8' });
  const line = status === 0 ? String(stdout).trim() : '';
  // `stat -c %C` answers `?` for a file with no label; matchpathcon answers `<<none>>` for no rule.
  return /^[^\s:]+:[^\s:]+:[^\s:]+/.test(line) ? line : null;
}

function numberIn(path: string): number {
  return Number(readFileSync(`${SELINUX_FS}/${path}`, 'utf8').trim());
}

/** One access decision of the running policy (the kernel's own `access` file: write the question, read the answer). */
function allowedVector(label: string, tclass: string): number {
  const fd = openSync(`${SELINUX_FS}/access`, 'r+');
  try {
    writeSync(fd, `${WEB_DOMAIN} ${label} ${numberIn(`class/${tclass}/index`)}`);
    const answer = Buffer.alloc(256);
    const length = readSync(fd, answer, 0, answer.length, null);
    return Number.parseInt(answer.toString('utf8', 0, length).split(' ')[0] ?? '', 16);
  } finally {
    closeSync(fd);
  }
}

function kernelAllows(label: string, tclass: string, permissions: readonly string[]): boolean | null {
  try {
    const allowed = allowedVector(label, tclass);
    if (Number.isNaN(allowed)) return null;
    // A permission's number counts from 1; its bit is one lower.
    return permissions.every(name => Math.floor(allowed / 2 ** (numberIn(`class/${tclass}/perms/${name}`) - 1)) % 2 === 1);
  } catch {
    return null; // swallow:probe the policy did not answer: nothing is decided on it
  }
}

/** This host's SELinux, or null when it has none loaded. */
function hostSelinux(): SelinuxProbe | null {
  try {
    readFileSync(`${SELINUX_FS}/enforce`, 'utf8');
  } catch {
    return null; // swallow:probe no SELinux filesystem: a host without it
  }
  return {
    labelOf: path => lineOf(['stat', '-c', '%C', '--', path]),
    defaultLabelOf: path => lineOf(['matchpathcon', '-n', '-m', 'dir', path]),
    webMay: kernelAllows,
  };
}
