/**
 * deploy/install.sh's HAND-OVER MARK (its INIT_HANDOVER_NAME): while a fapolicyd rule of the
 * install is staged, install.sh runs init as a child from the stage (its cwd) and writes this file
 * first. Removing it is init's sign that it TOOK THE RULE OVER: install.sh reads it, never an exit
 * status (review 802b6157df); a mark still there means init does not own the rule, and install.sh
 * undoes it itself.
 *
 * WHEN it is taken (beta9 review4 S2 follow-up): only once init can own the rule — run.ts, just
 * after `worldOfRun = world`, the point from which the run's way out withdraws it
 * (withdrawAtTheEnd). Never earlier: an init that took the mark at the CLI entry and then ended at
 * USAGE (a bad flag), with no world, at a footgun guard or at INIT_BASE's ancestry left the rule,
 * said by nothing. On each of those exits the mark is still there, so install.sh undoes.
 */
import { unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { STAGE_DIR_NAME } from './constants';

export const INIT_HANDOVER_NAME = 'init_handover';

/**
 * init's VERDICT that it deliberately KEEPS the installer's rule (beta9 review5 S2, agreed with
 * install.sh): written into the stage it took the mark from, one line saying why. install.sh
 * undoes a rule that is still there unless this file says init kept it — never inferred. The one
 * case today: the way out finds another run holding the instance (run.ts withdrawAtTheEnd).
 */
export const INIT_RULE_KEPT_NAME = 'init_rule_kept';

/**
 * Take the hand-over: remove the mark in `dir` when `dir` is an install stage (install.sh runs
 * init from there — nowhere else is a file of that name ours) and the mark is there; any other
 * failure is said, never thrown.
 */
export function takeInitHandover(dir: string, say: (line: string) => void): string | null {
  if (basename(dir) !== STAGE_DIR_NAME) return null;
  try {
    unlinkSync(join(dir, INIT_HANDOVER_NAME));
    return dir;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    say(`provision init: cannot remove the hand-over mark ${join(dir, INIT_HANDOVER_NAME)}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** Writes the KEPT verdict into `dir` (root, 0600, the reason as one line); a failure is said, never thrown. */
export function writeRuleKept(dir: string, why: string, say: (line: string) => void): void {
  const path = join(dir, INIT_RULE_KEPT_NAME);
  try {
    writeFileSync(path, `${why.replace(/\n/g, ' ')}\n`, { mode: 0o600 });
  } catch (error) {
    say(`provision init: cannot write ${path} (init keeps the installer's rule: ${why}): ${error instanceof Error ? error.message : String(error)}`);
  }
}
