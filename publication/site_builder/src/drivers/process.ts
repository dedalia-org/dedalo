/**
 * Shared agent-process supervision — the one place a driver's CLI is spawned and its
 * output turned into the normalized AgentEvent stream.
 *
 * Every driver differs only in two things: the argv it wants run, and how it maps a line
 * of that command's stdout to AgentEvents. spawnAgentProcess takes exactly those (via a
 * setup thunk) and handles everything common: line-buffering stdout, pushing parsed
 * events onto an async queue the session manager consumes, synthesizing a terminal
 * result/error, and interrupt() (SIGINT then SIGKILL). The git-derived file_change
 * backstop lives in the manager (runTurn), alongside the commit, so it applies uniformly
 * to every driver.
 *
 * The environment handed to the turn is exactly SessionStartOptions.env — the driver's
 * allowlist — with the driver's OWN statement (`TurnPlan.env`) merged over it, so the daemon's
 * value always wins over a caller's. No inheritance.
 *
 * AND NOTHING HERE SPAWNS ANYTHING. Every turn goes through `confineTurn()`
 * (./confinement.ts), which decides what the turn runs AS and hands back one `ConfinedChild`
 * to consume: an instance of the unit root rendered for the turn's SITE (its own identity, its
 * own network namespace whose only way out is the site's egress gate, its own caps), relayed
 * over the connection the daemon made to the site's socket — or, only where the daemon was
 * explicitly configured `AGENT_CONFINEMENT=none`, a plain child of this daemon that ANNOUNCES
 * itself into the session's durable log. There is no third possibility and no silent
 * fallback: a host that cannot confine refuses the turn.
 */

import { confineTurn, EGRESS_CLOSE_FAILED_LINE, RunAbortedError, type ConfinedChild, type ConfinementPolicy } from './confinement';
import { agentExitedEvent, turnErrorEvent, turnFault } from './turn_errors';
import type { AgentEvent, AgentProcess, SessionStartOptions } from './types';

export interface TurnPlan {
  argv: string[];
  /** Maps one line of stdout to zero or more events. */
  parseLine: (line: string) => AgentEvent[];
  /**
   * The driver's OWN environment statement (opencode: its PLANT restriction and the daemon's
   * whole configuration). Merged OVER the caller's `opts.env` at the one merge point below, so
   * nothing a caller (or an operator's OPENCODE_ENV) hands the turn overrides it; the confinement
   * then adds what IT fixes (the HOME law, the egress keys) on top of both.
   */
  env?: Readonly<Record<string, string>>;
  /**
   * What the driver's setup left on disk that must not outlive the turn.
   *
   * Every driver writes an MCP configuration into the agent's own working tree, and every
   * one of them used to leave it there. Under `systemd_scope` it no longer carries the
   * museum's Publication API key (the egress gate adds that on the daemon's side); under a
   * declared `none` it still does. The turn needs the file; nothing after the turn does.
   * Run on EVERY exit path, success, failure, timeout and interrupt alike.
   */
  cleanup?: () => Promise<void>;
}

/**
 * An async queue: producers push, a single consumer awaits via the async iterator. Closed
 * exactly once; after close the iterator drains buffered items then ends.
 */
class EventQueue implements AsyncIterable<AgentEvent> {
  private buffer: AgentEvent[] = [];
  private resolvers: Array<(r: IteratorResult<AgentEvent>) => void> = [];
  private closed = false;
  private roomWaiters: Array<() => void> = [];
  private unbounded = false;

  /**
   * WAIT UNTIL THE CONSUMER HAS TAKEN EVERYTHING — what stops a run that prints faster than its
   * session log is written from filling the daemon's memory. Resolves at once after `release()`
   * or `close()`: nobody may be consuming any more.
   */
  taken(): Promise<void> {
    if (this.buffer.length === 0 || this.unbounded || this.closed) return Promise.resolve();
    return new Promise(resolve => this.roomWaiters.push(resolve));
  }

  /**
   * Stop holding the producer back. An interrupt may come from a consumer that has LEFT (a
   * persist the store refused): the reader must still reach the end of the stream it reads.
   */
  release(): void {
    this.unbounded = true;
    this.wakeProducers();
  }

  private wakeProducers(): void {
    for (const resolve of this.roomWaiters.splice(0)) resolve();
  }

  /**
   * Deliver an event. If a consumer is already parked in `next()`, hand it over
   * directly; otherwise buffer it for the next `next()` call. A push after close is
   * dropped — the terminal result/error has already been emitted.
   */
  push(event: AgentEvent): void {
    if (this.closed) return;
    const resolve = this.resolvers.shift();
    if (resolve) resolve({ value: event, done: false });
    else this.buffer.push(event);
  }

  /**
   * Signal end-of-stream. Idempotent (only the first call takes effect), so the spawn
   * flow can close in its `finally` without guarding against a double close. Any parked
   * consumers are resolved `done`; buffered events already handed out stay drainable.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.wakeProducers();
    for (const resolve of this.resolvers) resolve({ value: undefined, done: true });
    this.resolvers = [];
  }

  /**
   * The single-consumer async iterator. Serves a buffered event immediately, ends if the
   * queue is already closed and drained, otherwise parks a resolver until the next push
   * or close. Buffered events are always drained before `done` is reported, so no event
   * emitted before close is lost.
   */
  [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
    return {
      next: (): Promise<IteratorResult<AgentEvent>> => {
        if (this.buffer.length > 0) {
          const value = this.buffer.shift() as AgentEvent;
          if (this.buffer.length === 0) this.wakeProducers();
          return Promise.resolve({ value, done: false });
        }
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise(resolve => this.resolvers.push(resolve));
      },
    };
  }
}

/**
 * Spawn one agent turn and expose it as an AgentProcess. `setup` is the per-driver thunk
 * that (possibly after writing an MCP config) returns the argv and line parser; running it
 * inside the async body means a setup failure surfaces as a normalized `error` event, not a
 * throw the manager cannot see. The supervisor guarantees the stream always terminates with
 * exactly one result or error: a non-zero exit with no result seen becomes an `error`
 * (`turn_agent_killed` when killed by a signal, else `turn_agent_exited` with the agent's stderr
 * tail as labelled `agent_output`), and a clean exit that emitted no terminal frame gets a
 * synthesized `result` — so the manager's `for await` never hangs waiting for a terminal event
 * the driver forgot to print. EVERY error event is a REASON (`turn_errors.ts`): a refusal's own,
 * or the step's fault — the thrown sentence goes to the daemon's log, never into the session's.
 */
export function spawnAgentProcess(
  opts: SessionStartOptions,
  setup: () => Promise<TurnPlan>,
  /**
   * The confinement policy, defaulted to this daemon's own.
   *
   * A parameter for one reason: the CONFINED path cannot run on a machine without systemd,
   * and a supervisor that read the policy for itself could only ever be exercised in the mode
   * the suite's host happens to be in. With the seam, the gate spawns a real turn through a
   * stand-in runner and observes what this function does around it — the per-turn secret file
   * created and then removed, the wrapper argv actually spawned — instead of describing it.
   */
  policy?: ConfinementPolicy,
): AgentProcess {
  const queue = new EventQueue();

  let confined: ConfinedChild | null = null;
  let started = false;
  let sawResult = false;
  // An interrupt can land BEFORE the run has opened (setup — writing the MCP config — is
  // async). Record the request so the open path can honor it immediately; otherwise a
  // stop in that window would be silently lost and the agent would run to completion.
  let interruptRequested = false;
  // Reaches INTO confineTurn: an interrupt landing while it opens the gate starts nothing.
  const abort = new AbortController();

  // Kicked off immediately; the returned AgentProcess exposes the live queue.
  // ONE DEADLINE FOR THE WHOLE TURN, armed before its setup: the setup reads agent-authored
  // files (the brief) and probes the CLI, and a setup that never returned held the turn's
  // reservation and a global slot forever, with `interrupt()` and shutdown waiting on it.
  const deadline = Date.now() + opts.timeoutMs;

  /** The turn's plan, or null when its setup failed or was given up on (the event is queued). */
  const prepare = async (): Promise<TurnPlan | null> => {
    const pending = (async () => setup())();
    try {
      const outcome = await boundedSetup(pending, opts.timeoutMs, abort.signal);
      if (outcome.kind !== 'plan') {
        // Given up on: whatever the setup still writes is undone when (if) it settles.
        void pending.then(late => runCleanup(late), () => {});
        queue.push(turnFault(outcome.kind === 'timeout' ? 'turn_timeout' : 'turn_interrupted'));
        queue.close();
        return null;
      }
      return outcome.plan;
    } catch (error) {
      // The refusal's own reason (a probe's `confinement.agent_cli_unsupported`, …) or the step's.
      queue.push(turnErrorEvent(error, 'turn_setup_failed', 'setup'));
      queue.close();
      return null;
    }
  };

  /** The open run, or null when it was refused or aborted (the event is queued). */
  const open = async (plan: TurnPlan): Promise<ConfinedChild | null> => {
    // THE CONFINEMENT DECISION, BEFORE THE RUN EXISTS. A refusal here (no identity, a site
    // still busy, a unit PID 1 loaded differently) is a normalized error event and NOT a turn
    // that ran as this daemon: the whole point of the setting is that it has no degraded mode.
    // The run's egress gate opens inside confineTurn() and is closed by `confined.cleanup()`
    // on every path below — or by confineTurn() itself when it refuses after opening it.
    try {
      return await confineTurn(
        {
          door: 'turn',
          slug: opts.slug,
          argv: plan.argv,
          cwd: opts.workspace,
          // THE ONE MERGE POINT: the driver's statement wins over the caller's.
          env: { ...opts.env, ...(plan.env ?? {}) },
          timeoutMs: opts.timeoutMs,
          driver: opts.driver,
          mcpUpstream: opts.mcpUpstream,
          // A blocked host is a line in the session's own durable log, never a silent hang.
          onEgress: line => queue.push({ type: 'text', text: line }),
          signal: abort.signal,
        },
        // The seam first (a gate stating its host), then the policy the manager CHECKED this
        // turn against — never a third, fresh read of the config between the two.
        policy ?? opts.confinement,
      );
    } catch (error) {
      // Every confinement refusal carries its reason (`confinement.*`, `confinement_unavailable`).
      queue.push(error instanceof RunAbortedError ? turnFault('turn_interrupted') : turnErrorEvent(error, 'turn_failed', 'confinement'));
      await runCleanup(plan);
      queue.close();
      return null;
    }
  };

  /** Read an open run to its end, state how it ended, and close what it opened. */
  const drive = async (run: ConfinedChild, plan: TurnPlan): Promise<void> => {
    // ONE terminal error per turn: a deadline that fired is the turn's error, not the exit it caused.
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      queue.push(turnFault('turn_timeout'));
      // The run is over: its reader must reach the end whoever is still consuming.
      queue.release();
      // Awaited inside: the run is ended through the connection AND PID 1 (RuntimeMaxSec is
      // the backstop behind both, for the case this process is gone too).
      void run.stop();
    }, Math.max(0, deadline - Date.now()));

    let stderrTail = '';
    try {
      await Promise.all([
        readLines(run.stdout, line => {
          for (const event of plan.parseLine(line)) {
            if (event.type === 'result') sawResult = true;
            queue.push(event);
          }
          return queue.taken();
        }),
        readAll(run.stderr, chunk => {
          stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
        }),
      ]);
      const exit = await run.exited;
      // A result already ended the turn: nothing the exit says is its error.
      const ending = sawResult ? null : endingWithoutResult(exit, { timedOut, interrupted: interruptRequested, stderrTail });
      if (ending) queue.push(ending);
    } catch (error) {
      queue.push(turnErrorEvent(error, 'turn_failed', 'run'));
    } finally {
      clearTimeout(timeout);
      // The run's gate and its site's run slot go here, on every path — including the
      // timeout above and the interrupt below.
      await teardown(run, plan, queue);
    }
  };

  const running = (async () => {
    const plan = await prepare();
    if (plan === null) return;

    // Interrupted while setup ran: do not spawn at all.
    if (interruptRequested) {
      queue.push(turnFault('turn_interrupted'));
      queue.close();
      return;
    }

    confined = await open(plan);
    if (confined === null) return;

    // Interrupted WHILE confineTurn ran (it opens the gate and writes the env file — several
    // awaits): there is still no child for interrupt() to kill, so a stop landing here would
    // otherwise be lost and the whole turn would run. Undo what confineTurn opened; spawn nothing.
    if (interruptRequested) {
      queue.push(turnFault('turn_interrupted'));
      await teardown(confined, plan, queue);
      return;
    }

    // A turn that is NOT confined says so, in the session's own durable log, before it
    // produces a single line of output. An unconfined run is a fact in the audit or it is
    // nothing at all.
    if (confined.announcement) queue.push({ type: 'text', text: confined.announcement });
    started = true;
    await drive(confined, plan);
  })();

  return {
    get pid(): number {
      return confined?.pid ?? -1;
    },
    events: queue,
    async interrupt(): Promise<void> {
      interruptRequested = true;
      abort.abort();
      queue.release();
      // A confined turn is a unit PID 1 owns: stop() ends it through its connection and asks
      // PID 1 too (the rule's stop grant); a declared-unconfined child gets SIGINT, then
      // SIGKILL after a grace. Awaited either way.
      if (started && confined) await confined.stop().catch(() => {});
      // Not started yet: the flag above stops the open path before it starts. Either way,
      // wait for the run to settle so the caller observes a terminated turn.
      await running;
    },
  };
}

/** A setup raced against the turn's deadline and its interrupt; the setup itself is never awaited past either. */
function boundedSetup(
  pending: Promise<TurnPlan>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ readonly kind: 'plan'; readonly plan: TurnPlan } | { readonly kind: 'timeout' | 'interrupted' }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      resolve({ kind: 'interrupted' });
      return;
    }
    const timer = setTimeout(() => settle(() => resolve({ kind: 'timeout' })), timeoutMs);
    const onAbort = () => settle(() => resolve({ kind: 'interrupted' }));
    let done = false;
    const settle = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      plan => settle(() => resolve({ kind: 'plan', plan })),
      error => settle(() => reject(error)),
    );
  });
}

/**
 * EVERYTHING A TURN OPENED, UNDONE — each step on its own. The gate's close can reject (an
 * unlink the host refuses), and a rejection here used to skip the driver's cleanup and
 * `queue.close()`: the manager's `for await` never ended and the session sat in 'running'.
 * A gate that did not close is a line in the session's own log, never a silence.
 */
async function teardown(confined: ConfinedChild | null, plan: TurnPlan, queue: EventQueue): Promise<void> {
  try {
    await confined?.cleanup();
  } catch (error) {
    // A FIXED line in the session's log; the thrown value (an unlink's errno, a runtime path)
    // is the daemon's own detail and goes to its log only — the stream door relays `text`
    // events byte for byte, so prose here would reach the browser (WIRE-MAP, stream door).
    queue.push({ type: 'text', text: EGRESS_CLOSE_FAILED_LINE });
    console.error('[agent] a turn egress gate failed to close:', error);
  }
  await runCleanup(plan);
  queue.close();
}

/** The driver's own teardown. A failing cleanup must never fail the turn it belongs to. */
async function runCleanup(plan: TurnPlan): Promise<void> {
  if (!plan.cleanup) return;
  try {
    await plan.cleanup();
  } catch (error) {
    console.error('[agent] a turn cleanup failed; a per-turn credential may be resident:', error);
  }
}


/** The terminal event of a run that ended WITHOUT a result of its own — null when one is queued already. */
function endingWithoutResult(
  exit: Awaited<ConfinedChild['exited']>,
  turn: { readonly timedOut: boolean; readonly interrupted: boolean; readonly stderrTail: string },
): AgentEvent | null {
  // The deadline's error is already queued; the exit it caused is not a second one.
  if (turn.timedOut) return null;
  // A STOP that was asked for is the turn's error, never the exit it caused (a SIGINT death, a
  // 130, a unit stopped mid-frame): the browser says "stopped", not "failed".
  if (turn.interrupted) return turnFault('turn_interrupted');
  if (exit.failure) {
    // No status of record: never a success, whatever was printed. The cause is the log's.
    console.error(`[agent] the turn's unit ended without an exit status (${exit.failure})`);
    return turnFault('turn_unit_lost');
  }
  return endingOfExit(exit, turn.stderrTail);
}

/** The terminal event an exit status itself makes. */
function endingOfExit(exit: Awaited<ConfinedChild['exited']>, stderrTail: string): AgentEvent {
  if (exit.exitCode === null || exit.signal !== null) {
    // Killed by a signal: no exit status of its own.
    console.error(`[agent] the agent was killed (signal ${String(exit.signal)})`);
    return turnFault('turn_agent_killed');
  }
  // The AGENT's words, labelled as such and bounded — never the error's text.
  if (exit.exitCode !== 0) return agentExitedEvent(stderrTail);
  // Clean exit but the driver never emitted a terminal result — synthesize one.
  return { type: 'result', ok: true, durationMs: 0 };
}

/** What is held of an agent's stderr while it runs: far more than the tail an error event carries. */
const STDERR_TAIL_CHARS = 64 * 1024;

/** Reads a byte stream, splitting into lines, awaiting onLine per complete line. */
async function readLines(stream: AsyncIterable<Uint8Array>, onLine: (line: string) => Promise<void>): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const value of stream) {
    buffer += decoder.decode(value, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      await onLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer.length > 0) await onLine(buffer);
}

/** Reads a byte stream to exhaustion, decoding each chunk (used to capture stderr). */
async function readAll(stream: AsyncIterable<Uint8Array>, onChunk: (chunk: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  for await (const value of stream) {
    if (value) onChunk(decoder.decode(value, { stream: true }));
  }
  const tail = decoder.decode();
  if (tail) onChunk(tail);
}
