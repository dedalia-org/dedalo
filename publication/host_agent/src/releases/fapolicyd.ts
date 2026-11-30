/**
 * THE AGENT'S SIDE OF FAPOLICYD (C7 campaign 2026-11-30, S4). On a fapolicyd host the provisioner
 * writes ONE rule file for the instance (src/provision/fapolicyd_instance.ts): the pinned Bun's
 * directory may run and open `releases/` BY DIRECTORY. A release installed now is covered by a
 * rule written at provision time — there is no trust entry to add, no root step at a push, and
 * nothing here that can overflow (the trust file this replaced listed every file of every release:
 * 40 713 lines for one v2 release filled fapolicyd's database, and the push was refused with a
 * record that blamed a timeout).
 *
 * WHAT CAN STILL GO WRONG is that fapolicyd does not obey that file: it is missing, it was never
 * loaded, or a rule of the host's own, read before it, denies first. Then the release would be
 * committed and its lint or its scratch boot would fail with a bare "Operation not permitted" far
 * from the cause. So the agent PROVES it first, the cheapest way that cannot lie: it opens ONE
 * language file of the committed release for reading — the very act fapolicyd judges (its rules
 * match the SUBJECT'S DIRECTORY, so the agent's Bun is the v2 service's Bun; the v1 rule is for
 * every program). The agent owns the file, and EPERM is what fanotify's deny answers an open
 * with (a mode bit or SELinux answers EACCES: not this module's question, left to the lint and the
 * boot that follow) — so the refusal names fapolicyd, the file denied and the rule file.
 * A host where fapolicyd leaves sandboxed services unchecked (allow_filesystem_mark = 0, its
 * default) answers the open like any other host: nothing is refused that would have run.
 *
 * Never an install step on a host without fapolicyd (no FAPOLICYD_RULES_FILE): one config read.
 */
import { closeSync, openSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config';
import { ReleaseRefusedError } from '../errors';
import type { ApiName } from './ustar';

/** What fapolicyd types as a language (10-languages.rules) among what a release carries, per API. */
export const PROBE_EXTENSIONS: Readonly<Record<ApiName, readonly string[]>> = Object.freeze({
  v1: Object.freeze(['.php']),
  v2: Object.freeze(['.ts', '.js', '.mjs', '.cjs']),
});

export type OpenForRead = (path: string) => void;
const realOpen: OpenForRead = path => closeSync(openSync(path, 'r'));

interface Seam {
  /** The rule file of a fapolicyd host; null = a host without fapolicyd. */
  readonly rulesFile: string | null;
  /** The open the probe makes (default: the real one). */
  readonly open?: OpenForRead;
}
let seam: Seam | undefined;

/** Test seam: a fapolicyd host's key (and what its open answers) without a second env file. Refused outside NODE_ENV=test. */
export function setFapolicydSeamForTests(value: Seam | undefined): () => void {
  if (config.NODE_ENV !== 'test') throw new Error('setFapolicydSeamForTests is refused outside NODE_ENV=test');
  const previous = seam;
  seam = value;
  return () => {
    seam = previous;
  };
}

/** The instance's fapolicyd rule file, or null on a host without fapolicyd. */
export function fapolicydRulesFile(): string | null {
  return seam !== undefined ? seam.rulesFile : (config.FAPOLICYD_RULES_FILE ?? null);
}

/**
 * The first language file of `releaseDir`, by name, breadth-first and never through a link or into
 * node_modules (the release's own code is at its top; 40 000 dependency files are not walked).
 * null = the release carries none (nothing fapolicyd would deny).
 */
export function probeFile(api: ApiName, releaseDir: string): string | null {
  const wanted = PROBE_EXTENSIONS[api];
  const isWanted = (name: string): boolean => wanted.some(extension => name.toLowerCase().endsWith(extension));
  const queue = [releaseDir];
  while (queue.length > 0) {
    const dir = queue.shift() as string;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const found = entries.find(entry => entry.isFile() && isWanted(entry.name));
    if (found !== undefined) return join(dir, found.name);
    queue.push(...entries.filter(entry => entry.isDirectory() && entry.name !== 'node_modules').map(entry => join(dir, entry.name)));
  }
  return null;
}

/** What fanotify's deny (fapolicyd) answers an open with. */
export const FAPOLICYD_DENIAL_ERRNO = 'EPERM';

/**
 * `<api>` release `releaseId`, committed at `releaseDir`, may be opened by this Bun — or the
 * operation `what` is refused `fapolicyd_denied` before anything runs the release. null = no
 * fapolicyd on this host (nothing probed); `probed: null` = the release carries no language file.
 */
export function requireFapolicydAdmits(api: ApiName, releaseId: string, releaseDir: string, what: string): { probed: string | null } | null {
  const rulesFile = fapolicydRulesFile();
  if (rulesFile === null) return null;
  const file = probeFile(api, releaseDir);
  if (file === null) return { probed: null };
  try {
    (seam?.open ?? realOpen)(file);
  } catch (error) {
    // Anything else (a mode bit, SELinux, a file gone) is not fapolicyd's answer: the lint and the boot say it.
    if ((error as NodeJS.ErrnoException).code !== FAPOLICYD_DENIAL_ERRNO) return { probed: file };
    throw new ReleaseRefusedError(
      'fapolicyd_denied',
      `fapolicyd denied this agent's Bun (${process.execPath}) the file ${file} of ${api} release ${releaseId} (EPERM, 'Operation not permitted'), so ${what} was refused before it ran; the previous release still serves. ` +
        `The rule file ${rulesFile} is what lets that Bun open the releases, by directory: it is missing, fapolicyd has not loaded it, or a rule read before it denies the file. ` +
        `On the publication host, as root: fapolicyd-cli --list (the rules, in the order fapolicyd obeys them); ausearch -m fanotify -ts recent (what was denied, and by which rule); journalctl -u fapolicyd; ` +
        `'provision apply' for this instance rewrites the file and loads it`,
      { fapolicyd: { rules_file: rulesFile, denied: file } },
    );
  }
  return { probed: file };
}
