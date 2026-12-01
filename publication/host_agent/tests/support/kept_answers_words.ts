/**
 * What `--abort` says it forgot — ONE wording, held by both speakers' gates (review7 #4/#5): init's
 * (run.ts abortRun, in init_run.test.ts) and install.sh's (forget_kept_answers, in
 * init_install_sh.test.ts, which runs with no Bun and so cannot call init). Each gate holds its
 * speaker's line equal to these, so the two are equal to each other but for who speaks: the line's
 * prefix, and who could not read a file. The list join is init's own (answers_pending.ts timeList),
 * imported: one source; install.sh's awk is held equal to it here.
 */

import { timeList } from '../../src/provision/init/answers_pending';

export interface AbortSpeaker {
  /** The line's prefix: 'provision init:' or 'install.sh:'. */
  readonly prefix: string;
  /** Who reads the file: 'init' or 'install.sh'. */
  readonly reader: string;
}

export const INIT_SPEAKER: AbortSpeaker = { prefix: 'provision init:', reader: 'init' };
export const INSTALL_SH_SPEAKER: AbortSpeaker = { prefix: 'install.sh:', reader: 'install.sh' };

/** What was forgotten, for the file's run times (pendingRunTimes; null: a file the reader could not read). */
export function keptAnswersWhose(speaker: AbortSpeaker, times: readonly string[] | null): string {
  if (times === null) return `a file of kept answers ${speaker.reader} could not read`;
  if (times.length === 0) return 'the kept answers (the file held none)';
  return `the answers kept from the run${times.length > 1 ? 's' : ''} of ${timeList(times)}`;
}


/** The line `--abort` prints after removing <path>. */
export const abortForgotLine = (speaker: AbortSpeaker, times: readonly string[] | null, path: string): string =>
  `${speaker.prefix} --abort forgot ${keptAnswersWhose(speaker, times)} (removed ${path}): the next run asks every question again. --abort removed nothing else`;

/** The line `--abort` prints when there was nothing to forget. */
export const abortNothingLine = (speaker: AbortSpeaker): string =>
  `${speaker.prefix} --abort: no answers were kept from an earlier run — nothing to forget, nothing removed`;
