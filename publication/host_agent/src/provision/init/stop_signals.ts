/**
 * THE STAGED RULE ON A STOP SIGNAL (beta9 review5 S2). install.sh holds a fapolicyd rule for its
 * staged Bun and hands it to init through a mark (handover.ts); once init took the mark, install.sh
 * leaves the rule to init. init withdraws it on every way out its own code sees (runInit's
 * `finally`) — but a SIGTERM (a scope stop, `kill -TERM -<pgid>`), a SIGHUP (the ssh session
 * dropped) or a SIGINT outside a question killed init with the default disposition: no `finally`,
 * the rule left in rules.d, said by nothing.
 *
 * From the moment the mark is taken (run.ts, right after it), each of those signals:
 *   0. is SAID, as a Ctrl-C at a question is (`say`: run.ts prints the stop line and the command
 *      to run again when a question was open — C11 S4b F2: a TERM/HUP at a question ended
 *      143/129 with only the shell's "Terminated"/"Hangup");
 *   1. withdraws the rule (the run's own way out: withdrawAtTheEnd — under the instance lock);
 *   2. takes this handler off and sends the signal again to this process once nothing else
 *      listens, so the process ends AS that signal (the exit status says it: 143, 129, 130).
 * A SIGINT while a question is open is the question's (tty.ts: Ctrl-C ends the run through its
 * `finally`, which withdraws): left to it. Another listener of the same signal (exec.ts's option
 * directory guard while a MariaDB client runs) still runs after this one and re-raises itself.
 *
 * PURE but for the port: the process's signals in production, a fake in a gate.
 */

export const STOP_SIGNALS = ['SIGTERM', 'SIGHUP', 'SIGINT'] as const;
export type StopSignal = (typeof STOP_SIGNALS)[number];

/** Signal registration and the re-raise (process's shape). */
export interface StopSignalPort {
  on(signal: StopSignal, listener: (signal: StopSignal) => void): unknown;
  removeListener(signal: StopSignal, listener: (signal: StopSignal) => void): unknown;
  listenerCount(signal: StopSignal): number;
  /** The signal sent again to this process: with no listener left, its default disposition ends it. */
  raise(signal: StopSignal): void;
  /** After the current turn: the other listeners of the same delivery run first. */
  later(task: () => void): void;
}

export const processStopSignals: StopSignalPort = Object.freeze({
  on: (signal: StopSignal, listener: (signal: StopSignal) => void) => process.on(signal, listener),
  removeListener: (signal: StopSignal, listener: (signal: StopSignal) => void) => process.removeListener(signal, listener),
  listenerCount: (signal: StopSignal) => process.listenerCount(signal),
  raise: (signal: StopSignal) => void process.kill(process.pid, signal),
  later: (task: () => void) => void setImmediate(task),
});

/**
 * Arms the withdrawal on a stop signal; returns the disarm (the run's own way out takes over).
 * `withdraw` never throws (its failure is said by the run's own door). `asking`: a question is open.
 * `say`: what the run tells of the stop, BEFORE the withdrawal (as a Ctrl-C's stop line comes before
 * its `finally`); a failure to say never keeps the rule nor the signal from ending the process.
 */
export function armStopWithdrawal(port: StopSignalPort, withdraw: () => void, asking: () => boolean, say: (signal: StopSignal) => void = () => {}): () => void {
  let armed = true;
  const disarm = (): void => {
    if (!armed) return;
    armed = false;
    for (const signal of STOP_SIGNALS) port.removeListener(signal, onSignal);
  };
  function onSignal(signal: StopSignal): void {
    if (signal === 'SIGINT' && asking()) return; // the question's own Ctrl-C ends the run through its `finally`
    disarm();
    try {
      try {
        say(signal);
      } catch {
        // the terminal may be gone (SIGHUP): the rule and the signal still go their way
      }
      withdraw();
    } finally {
      port.later(() => {
        if (port.listenerCount(signal) === 0) port.raise(signal);
      });
    }
  }
  for (const signal of STOP_SIGNALS) port.on(signal, onSignal);
  return disarm;
}
