import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getBuild, startBuild } from '../src/build/builder';
import { config } from '../src/config';
import { __setTestDriver } from '../src/drivers/registry';
import type { AgentDriver, AgentEvent, AgentProcess, SessionStartOptions } from '../src/drivers/types';
import { LimitExceededError } from '../src/errors';
import type { StoredEvent } from '../src/sessions/events';
import { getSessionState, isTurnRunning, sendMessage, startSession, stopSession } from '../src/sessions/manager';
import { sessionEventStream } from '../src/sessions/sse';
import { listSessions, readMeta, replayEvents } from '../src/sessions/store';
import { readManifest, writeManifest } from '../src/sites/manifest';
import { createSite } from '../src/sites/workspace';
import { holdsReservation } from '../src/workspace_activity';
import { provisionSite, resetInstance, workspacePath } from './fixtures/instance';

const ACTOR = { user_id: 9, username: 'agent-tester' };

/** A site with both halves in place: a provisioned webspace and a created workspace. */
async function makeSite(slug: string, name: string): Promise<void> {
  const { domain } = await provisionSite(slug);
  await createSite({ slug, name, domain, actor: ACTOR });
}

/** Polls `predicate` until true or the timeout elapses. */
async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: condition never met');
    await new Promise(r => setTimeout(r, 15));
  }
}

beforeEach(resetInstance);
afterEach(async () => {
  __setTestDriver('claude_code', null);
  await resetInstance();
});

/** A fake driver that writes a file into the workspace then emits a scripted stream. */
function fakeDriver(script: AgentEvent[], opts?: { writeFile?: { name: string; content: string }; hang?: boolean }): AgentDriver {
  return {
    id: 'claude_code',
    capabilities: { resume: true, mcpHttp: true, reportsFileChanges: true },
    async detect() {
      return { id: 'claude_code', binPath: 'fake', version: '1.0.0' };
    },
    startTurn(start: SessionStartOptions): AgentProcess {
      let interrupted = false;
      const events = (async function* (): AsyncIterable<AgentEvent> {
        if (opts?.writeFile) {
          await writeFile(join(start.workspace, opts.writeFile.name), opts.writeFile.content, 'utf8');
        }
        for (const event of script) {
          if (interrupted) return;
          yield event;
        }
        if (opts?.hang) {
          // Simulate a long-running turn until interrupted.
          while (!interrupted) await new Promise(r => setTimeout(r, 10));
        }
      })();
      return {
        pid: 4242,
        events,
        async interrupt() {
          interrupted = true;
        },
      };
    },
  };
}

/** Reads an SSE Response body to completion, returning the parsed StoredEvents. */
async function collectStream(res: Response): Promise<StoredEvent[]> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: StoredEvent[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of frame.split('\n')) {
        if (line.startsWith('data: ')) {
          try {
            events.push(JSON.parse(line.slice(6)) as StoredEvent);
          } catch {
            // heartbeat/comment or the event:error frame — skip for this assertion
          }
        }
      }
    }
  }
  return events;
}

describe('session flow', () => {
  test('a turn streams events, persists them, commits the workspace and updates meta', async () => {
    await makeSite('flow', 'Flow');
    __setTestDriver(
      'claude_code',
      fakeDriver(
        [
          { type: 'text', text: 'Adding an index page.' },
          { type: 'tool', name: 'Write', summary: 'Write: index.html' },
          { type: 'result', ok: true, resumeToken: 'resume-1', durationMs: 1000 },
        ],
        { writeFile: { name: 'NEW_PAGE.txt', content: 'hello' } },
      ),
    );

    const { session_id } = await startSession('flow', 'build an index page');
    const events = await collectStream(sessionEventStream('flow', session_id, -1));

    const bodies = events.map(e => e.body);
    expect(bodies[0]).toMatchObject({ type: 'turn_start', turn: 1 });
    expect(bodies).toContainEqual({ type: 'text', text: 'Adding an index page.' });
    expect(bodies.some(b => b.type === 'file_change')).toBe(true); // git backstop
    expect(bodies.some(b => b.type === 'result')).toBe(true);
    expect(bodies.at(-1)).toMatchObject({ type: 'turn_end', state: 'idle' });

    // seq is monotonic across the log.
    for (let i = 1; i < events.length; i++) {
      expect(events[i].seq).toBeGreaterThan(events[i - 1].seq);
    }

    // Meta records the completed turn and the resume token.
    const meta = await readMeta('flow', session_id);
    expect(meta?.state).toBe('idle');
    expect(meta?.turns).toBe(1);
    expect(meta?.resume_token).toBe('resume-1');

    // The agent's file was committed (working tree clean afterwards).
    expect(existsSync(workspacePath('flow', 'NEW_PAGE.txt'))).toBe(true);
    expect(getSessionState('flow').state).toBe('idle');
  });

  test('a follow-up message runs a second turn with the resume token', async () => {
    await makeSite('multi', 'Multi');
    __setTestDriver(
      'claude_code',
      fakeDriver([{ type: 'result', ok: true, resumeToken: 'r1', durationMs: 1 }]),
    );
    const { session_id } = await startSession('multi', 'first');
    await collectStream(sessionEventStream('multi', session_id, -1));

    // Second turn.
    __setTestDriver(
      'claude_code',
      fakeDriver([{ type: 'text', text: 'second turn' }, { type: 'result', ok: true, resumeToken: 'r2', durationMs: 1 }]),
    );
    await sendMessage(session_id, 'now add a footer');
    const events = await collectStream(sessionEventStream('multi', session_id, -1));

    // Replay from -1 returns BOTH turns' events.
    const turnStarts = events.filter(e => e.body.type === 'turn_start');
    expect(turnStarts.length).toBe(2);
    const meta = await readMeta('multi', session_id);
    expect(meta?.turns).toBe(2);
    expect(meta?.resume_token).toBe('r2');
  });

  test('two concurrent starts on the same site: the second is a conflict', async () => {
    await makeSite('lock', 'Lock');
    __setTestDriver('claude_code', fakeDriver([{ type: 'result', ok: true, durationMs: 1 }], { hang: true }));

    const first = await startSession('lock', 'go');
    expect(first.session_id).toBeTruthy();
    // While the first hangs, a second start must be refused.
    await expect(startSession('lock', 'again')).rejects.toThrow();

    // stopSession only REQUESTS the interrupt: the wind-down (interrupt → git commit →
    // writeMeta → persist turn_end) continues asynchronously. Without this poll the turn
    // outlives the test and races afterEach's rm -rf, so it writes into a deleted
    // workspace — ENOENT on the .meta.json.tmp, logged by the manager's guarded catch
    // (seen on CI 2026-08-14). Worse than the noise: the wind-down can land DURING a
    // later test, releasing a global slot and mutating running-state bookkeeping the
    // mutual-exclusion tests below assert on. Settle it here, as the two tests below do.
    await stopSession(first.session_id);
    await waitFor(() => getSessionState('lock').state !== 'running');
  });

  /** RDA-560: a site's live entry is its LATEST session's, and it answered for every older one. */
  test("a finished session is not running, and cannot be stopped, because another session of its site is", async () => {
    await makeSite('two', 'Two');
    __setTestDriver('claude_code', fakeDriver([{ type: 'result', ok: true, durationMs: 1 }]));
    const first = await startSession('two', 'first');
    await waitFor(() => getSessionState('two').state === 'idle' && !holdsReservation('two'));

    __setTestDriver('claude_code', fakeDriver([], { hang: true }));
    const second = await startSession('two', 'second', undefined, undefined, '11111111-2222-4333-8444-555555555555');
    expect(second.session_id).toBe('11111111-2222-4333-8444-555555555555');
    await waitFor(() => isTurnRunning(second.session_id));
    expect(isTurnRunning(first.session_id)).toBe(false);
    await expect(stopSession(first.session_id)).rejects.toMatchObject({ reason: 'not_running' });
    // Its stream ends with its own backlog instead of following somebody else's turn.
    expect((await collectStream(sessionEventStream('two', first.session_id, -1))).at(-1)?.body.type).toBe('turn_end');
    expect(isTurnRunning(second.session_id)).toBe(true);

    await stopSession(second.session_id);
    await waitFor(() => !holdsReservation('two'));
    // The caller's id names one session, once.
    await expect(startSession('two', 'again', undefined, undefined, second.session_id)).rejects.toThrow(/already exists/);
    expect(holdsReservation('two')).toBe(false);
  });

  test('stop interrupts a running turn and marks it done', async () => {
    await makeSite('stoppable', 'Stoppable');
    __setTestDriver('claude_code', fakeDriver([{ type: 'text', text: 'working…' }], { hang: true }));

    const { session_id } = await startSession('stoppable', 'long task');
    await waitFor(() => getSessionState('stoppable').state === 'running');
    expect(getSessionState('stoppable').state).toBe('running');

    await stopSession(session_id);
    // The turn wind-down (interrupt → git commit → finalize) is not instantaneous; poll.
    await waitFor(() => getSessionState('stoppable').state !== 'running');
    expect(getSessionState('stoppable').state).toBe('interrupted');

    const sessions = await listSessions('stoppable');
    expect(sessions.length).toBe(1);
  });

  test('replaying a finished session with after=0 returns history and closes', async () => {
    await makeSite('replay', 'Replay');
    __setTestDriver('claude_code', fakeDriver([{ type: 'result', ok: true, durationMs: 1 }]));
    const { session_id } = await startSession('replay', 'quick');
    await collectStream(sessionEventStream('replay', session_id, -1));

    // A fresh reader after completion still gets the full history and the stream ends.
    const events = await collectStream(sessionEventStream('replay', session_id, -1));
    expect(events.some(e => e.body.type === 'turn_start')).toBe(true);
    expect(events.at(-1)?.body.type).toBe('turn_end');
  });

  /**
   * PUB-10, the session half. The session id is a URL segment too, and the store's meta and
   * event-log paths were joined onto the confined sessions directory instead of being built
   * through it. The escape targets below are REAL FILES, planted first: a null/empty answer
   * can therefore only be a refusal, never an absence.
   */
  test('a meta sidecar whose CONTENT names another site or session is not this session: 404, no turn anywhere, nothing left reserved', async () => {
    await makeSite('alpha', 'Alpha');
    await makeSite('beta', 'Beta');
    let turns = 0;
    const counted = (): AgentDriver => {
      const inner = fakeDriver([{ type: 'result', ok: true, resumeToken: 'tok-1', durationMs: 1 }]);
      return {
        ...inner,
        startTurn(start: SessionStartOptions): AgentProcess {
          turns++;
          return inner.startTurn(start);
        },
      };
    };
    __setTestDriver('claude_code', counted());
    const { session_id } = await startSession('alpha', 'first');
    await collectStream(sessionEventStream('alpha', session_id, -1));
    const metaFile = join(workspacePath('alpha'), '.builder', 'sessions', `${session_id}.meta.json`);
    const meta = JSON.parse(await Bun.file(metaFile).text());
    for (const forged of [{ ...meta, slug: 'beta' }, { ...meta, session_id: 'another-session' }]) {
      await writeFile(metaFile, JSON.stringify(forged));
      expect(await readMeta('alpha', session_id)).toBeNull();
      const refused = await sendMessage(session_id, 'second').then(
        () => null,
        error => error,
      );
      expect({ status: (refused as { status?: number } | null)?.status, turns }).toEqual({ status: 404, turns: 1 });
    }
    // Nothing is held: the site's own next session starts.
    await writeFile(metaFile, JSON.stringify(meta));
    const next = await startSession('alpha', 'again');
    await collectStream(sessionEventStream('alpha', next.session_id, -1));
    expect(turns).toBe(2);
  });

  test('a session id spelling a traversal reads nothing', async () => {
    await makeSite('confined-session', 'Confined Session');

    // `.builder/sessions/` is two levels under the workspace, so '../../secret' names these.
    const secretMeta = workspacePath('confined-session', 'secret.meta.json');
    await writeFile(secretMeta, JSON.stringify({ session_id: 'stolen', state: 'done' }), 'utf8');
    const secretLog = workspacePath('confined-session', 'secret.jsonl');
    await writeFile(secretLog, JSON.stringify({ seq: 1, ts: '', body: { type: 'stolen' } }) + '\n', 'utf8');
    expect(existsSync(secretMeta)).toBe(true);
    expect(existsSync(secretLog)).toBe(true);

    expect(await readMeta('confined-session', '../../secret')).toBeNull();
    expect(await replayEvents('confined-session', '../../secret', -1)).toEqual([]);

    // And an id that climbs right out of the instance is the same non-answer.
    expect(await readMeta('confined-session', '../../../../../../../etc/hosts')).toBeNull();
  });
});

describe('workspace mutual exclusion (turns vs builds)', () => {
  test('a build is refused while an agent turn is running', async () => {
    await makeSite('excl-a', 'Excl A');
    __setTestDriver('claude_code', fakeDriver([{ type: 'text', text: 'working…' }], { hang: true }));

    const { session_id } = await startSession('excl-a', 'go');
    await waitFor(() => getSessionState('excl-a').state === 'running');

    await expect(startBuild('excl-a')).rejects.toThrow(/session is running/);

    await stopSession(session_id);
    await waitFor(() => getSessionState('excl-a').state !== 'running');
  });

  test('an agent turn is refused while a build is running, and allowed after it settles', async () => {
    await makeSite('excl-b', 'Excl B');
    // A build slow enough to hold the reservation while we try to start a session.
    const manifest = await readManifest('excl-b');
    manifest.build = { install: 'sleep 1', build: 'true', output: 'src' };
    await writeManifest(manifest);

    // The driver is the gate's stand-in from the start: the REAL claude_code driver answers its
    // own admission first (an unconfigured CLI is a 503 before any reservation — PLANT), and
    // this row is about the reservation, not the CLI.
    __setTestDriver('claude_code', fakeDriver([{ type: 'result', ok: true, durationMs: 1 }]));
    const { build_id } = await startBuild('excl-b');
    await expect(startSession('excl-b', 'while building')).rejects.toThrow(/build is running/);

    // Once the build settles the reservation is released and a session may start. Wait for
    // BOTH: the terminal record is persisted before startBuild's `.finally` releases the
    // reservation, so a settled record alone raced the release (red under a loaded runner,
    // 2026-10-21 — the hermetic tier runs this package beside the parallel tripwires).
    const start = Date.now();
    for (;;) {
      const record = await getBuild('excl-b', build_id);
      if (record && record.outcome !== 'running' && !holdsReservation('excl-b')) break;
      if (Date.now() - start > 8000) throw new Error('build never settled');
      await new Promise(r => setTimeout(r, 25));
    }
    const { session_id } = await startSession('excl-b', 'after build');
    expect(session_id).toBeTruthy();
    await collectStream(sessionEventStream('excl-b', session_id, -1));
  });
});

/* ────────────────────────────────────────────────────────────────────────────────────
 * THE FOUR THINGS THAT BOUND A TURN
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * Each of these was stated in `src/sessions/manager.ts` and held by nothing — disarming any
 * one of them left the suite green:
 *
 *   - the FOLLOW-UP path's reservation ("same synchronous reservation as startSession
 *     (cross-exclusive with builds)"). The exclusion block above covers `startSession`
 *     only, so a `sendMessage` landing during a build raced the working tree the build was
 *     reading.
 *   - the GLOBAL cap ("at most MAX_CONCURRENT_SESSIONS turns across all sites") — the only
 *     thing bounding fleet-wide provider spend and process pressure.
 *   - the 32 KiB PROMPT cap.
 *   - the PRE-TURN QUOTA gate ("a turn that cannot be published is not a turn worth
 *     starting").
 */
describe('what a turn is bounded by', () => {
  test('a FOLLOW-UP message is refused while a build is running, exactly like a start', async () => {
    await makeSite('followup', 'Follow Up');
    __setTestDriver('claude_code', fakeDriver([{ type: 'result', ok: true, durationMs: 1 }]));
    const { session_id } = await startSession('followup', 'first turn');
    await waitFor(() => getSessionState('followup').state !== 'running');

    // A build slow enough to still hold the reservation when the follow-up arrives.
    const manifest = await readManifest('followup');
    manifest.build = { install: 'sleep 1', build: 'true', output: 'src' };
    await writeManifest(manifest);
    const { build_id } = await startBuild('followup');

    await expect(sendMessage(session_id, 'a second turn, mid-build')).rejects.toThrow(
      /build is running/,
    );

    const start = Date.now();
    for (;;) {
      const record = await getBuild('followup', build_id);
      if (record && record.outcome !== 'running') break;
      if (Date.now() - start > 8000) throw new Error('build never settled');
      await new Promise(r => setTimeout(r, 25));
    }
  });

  test('a follow-up is refused while THIS site already has a turn running', async () => {
    await makeSite('followup-b', 'Follow Up B');
    __setTestDriver('claude_code', fakeDriver([{ type: 'result', ok: true, durationMs: 1 }]));
    const { session_id } = await startSession('followup-b', 'first');
    await waitFor(() => getSessionState('followup-b').state !== 'running');

    __setTestDriver('claude_code', fakeDriver([{ type: 'text', text: 'working…' }], { hang: true }));
    const second = sendMessage(session_id, 'second');
    await waitFor(() => getSessionState('followup-b').state === 'running');

    await expect(sendMessage(session_id, 'third, while the second runs')).rejects.toThrow(
      /turn is already running/,
    );

    await stopSession(session_id);
    await waitFor(() => getSessionState('followup-b').state !== 'running');
    await second;
  });

  test('the global cap bounds turns ACROSS sites, not just within one', async () => {
    // The per-site reservation cannot see this: every site here is a different one, so only
    // the fleet-wide semaphore can refuse. The cap is read from the config rather than
    // spelled, so the test states the rule and not a number.
    const cap = config.MAX_CONCURRENT_SESSIONS;
    const slugs = Array.from({ length: cap + 1 }, (_, i) => `capped-${i}`);
    for (const slug of slugs) await makeSite(slug, slug);
    __setTestDriver('claude_code', fakeDriver([{ type: 'text', text: 'working…' }], { hang: true }));

    const started: string[] = [];
    try {
      for (let i = 0; i < cap; i++) {
        const { session_id } = await startSession(slugs[i] as string, 'go');
        started.push(session_id);
        await waitFor(() => getSessionState(slugs[i] as string).state === 'running');
      }

      await expect(startSession(slugs[cap] as string, 'one too many')).rejects.toThrow(
        /Too many concurrent sessions/,
      );
      // And the refusal did not leave the extra site reserved: it is free once a slot is.
      expect(getSessionState(slugs[cap] as string).state).not.toBe('running');
    } finally {
      for (const id of started) await stopSession(id).catch(() => undefined);
      for (const slug of slugs) {
        await waitFor(() => getSessionState(slug).state !== 'running').catch(() => undefined);
      }
    }
  });

  test('a prompt over 32 KiB is refused before anything is reserved or spawned', async () => {
    await makeSite('verbose', 'Verbose');
    let sawTurn = false;
    __setTestDriver('claude_code', {
      id: 'claude_code',
      capabilities: { resume: true, mcpHttp: true, reportsFileChanges: true },
      async detect() {
        return { id: 'claude_code', binPath: 'fake', version: '1.0.0' };
      },
      startTurn() {
        sawTurn = true;
        throw new Error('the driver must never be reached');
      },
    });

    await expect(startSession('verbose', 'x'.repeat(32 * 1024 + 1))).rejects.toThrow(/32 KiB/);
    expect(sawTurn).toBe(false);
    // The site is not left reserved by a refusal.
    expect(getSessionState('verbose').state).not.toBe('running');
    // And one byte under the cap is NOT refused for its size — otherwise this test would
    // pass against a `validatePrompt` that refused everything.
    await startSession('verbose', 'x'.repeat(32 * 1024));
    await waitFor(() => sawTurn);
  });

  test('a site already over its disk quota gets no turn at all', async () => {
    // "A turn that cannot be published is not a turn worth starting" — and the releases are
    // the half of a site's footprint a museum cannot see.
    await makeSite('bloated', 'Bloated');
    __setTestDriver('claude_code', fakeDriver([{ type: 'result', ok: true, durationMs: 1 }]));
    await writeFile(
      join(workspacePath('bloated'), 'huge.bin'),
      'x'.repeat((config.SITE_DISK_QUOTA_MB + 2) * 1024 * 1024),
      'utf8',
    );

    await expect(startSession('bloated', 'go')).rejects.toThrow(LimitExceededError);
    expect(getSessionState('bloated').state).not.toBe('running');
  });
});

describe('G-W2 — the session runner’s own catch stores a REASON, never the thrown sentence', () => {
  const SENTINEL = 'ZZ_RUNNER_PROSE_4b1d /srv/secret/path EACCES';

  /** A driver whose event stream throws mid-turn (a store or driver fault, as the runner sees it). */
  function throwingDriver(thrown: Error): AgentDriver {
    return {
      id: 'claude_code',
      capabilities: { resume: true, mcpHttp: true, reportsFileChanges: true },
      async detect() {
        return { id: 'claude_code', binPath: 'fake', version: '1.0.0' };
      },
      startTurn(): AgentProcess {
        const events = (async function* (): AsyncIterable<AgentEvent> {
          yield { type: 'text', text: 'working…' };
          throw thrown;
        })();
        return { pid: 4242, events, async interrupt() {} };
      },
    };
  }

  test('a plain Error mid-turn → {reason:"turn_failed"} in the session log, no message, no prose; the turn ends "error"', async () => {
    await makeSite('runnercatch', 'Runner catch');
    __setTestDriver('claude_code', throwingDriver(new Error(SENTINEL)));
    const { session_id } = await startSession('runnercatch', 'go');
    const events = await collectStream(sessionEventStream('runnercatch', session_id, -1));
    const errors = events.map(e => e.body).filter(b => b.type === 'error') as unknown as Array<Record<string, unknown>>;
    expect(errors.map(b => ({ reason: b.reason, message: Object.hasOwn(b, 'message') }))).toEqual([{ reason: 'turn_failed', message: false }]);
    expect(JSON.stringify(await replayEvents('runnercatch', session_id, -1)).includes('ZZ_RUNNER_PROSE')).toBe(false);
    expect(events.at(-1)?.body).toMatchObject({ type: 'turn_end', state: 'error' });
  });

  test('a daemon refusal mid-turn keeps ITS reason; a cast reason outside the list falls back to turn_failed', async () => {
    const { ConflictError } = await import('../src/errors');
    await makeSite('runnerreason', 'Runner reason');
    __setTestDriver('claude_code', throwingDriver(new ConflictError(SENTINEL, 'site_deleting')));
    const first = await startSession('runnerreason', 'go');
    const firstErrors = (await collectStream(sessionEventStream('runnerreason', first.session_id, -1)))
      .map(e => e.body)
      .filter(b => b.type === 'error') as unknown as Array<Record<string, unknown>>;
    __setTestDriver('claude_code', throwingDriver(new ConflictError(SENTINEL, 'zz_unknown' as never)));
    await makeSite('runnercast', 'Runner cast');
    const second = await startSession('runnercast', 'go');
    const secondErrors = (await collectStream(sessionEventStream('runnercast', second.session_id, -1)))
      .map(e => e.body)
      .filter(b => b.type === 'error') as unknown as Array<Record<string, unknown>>;
    expect({ first: firstErrors.map(b => b.reason), second: secondErrors.map(b => b.reason) }).toEqual({
      first: ['site_deleting'],
      second: ['turn_failed'],
    });
    expect(JSON.stringify([firstErrors, secondErrors]).includes('ZZ_RUNNER_PROSE')).toBe(false);
  });
});
