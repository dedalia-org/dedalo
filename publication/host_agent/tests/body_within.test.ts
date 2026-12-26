/**
 * bodyWithin (src/util/body.ts): how long the agent waits for a sender (RDA-435; owner decision
 * 2026-12-23: 30 s without a byte). The bounds are the shipped ones, the clock is not: Bun's fake timers
 * move it, so no case waits. Only the blocked-process case runs in real time (a few hundred ms).
 */
import { afterEach, describe, expect, jest, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { ValidationError } from '../src/errors';
import { mediaDeleteRoute, mediaMarkRoute } from '../src/routes/media';
import { handleRulesApply } from '../src/routes/rules_apply';
import { handleRulesMap } from '../src/routes/rules_map';
import { BODY_IDLE_MS, BUNDLE_BODY_MS, bodyWithin, JSON_BODY_MS, readJsonObject } from '../src/util/body';

const BYTE = new Uint8Array([7]);
const SHIPPED = { totalMs: BUNDLE_BODY_MS, idleMs: BODY_IDLE_MS };

/** A sender driven by hand, and the bounded body it feeds. */
function wire(bounds = SHIPPED) {
  let sender!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start: controller => {
      sender = controller;
    },
    cancel: () => {
      cancelled = true;
    },
  });
  return { sender, reader: bodyWithin(body, bounds).getReader(), cancelled: () => cancelled };
}
/** Every case ends before the first path of the body is known: nothing is written here. */
const COPY = { mode: 'copy' as const, root: tmpdir() };
function jsonRequest(start: (controller: ReadableStreamDefaultController<Uint8Array>) => void): Request {
  return new Request('http://agent/', { method: 'POST', headers: { 'x-dedalo-actor': 'tester' }, body: new ReadableStream<Uint8Array>({ start }) });
}
/** Lets every pending promise callback run (no timer is involved). */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
/** Moves the clock in steps, as time passes: callbacks run in between. */
async function pass(ms: number, step = 1_000): Promise<void> {
  for (let gone = 0; gone < ms; gone += step) {
    jest.advanceTimersByTime(step);
    await settle();
  }
}
const outcome = (read: Promise<{ done: boolean }>) => read.then(({ done }) => (done ? 'end' : 'chunk'), (error: Error) => error.message);

afterEach(() => {
  jest.useRealTimers();
});

describe('a sender the agent waits for', () => {
  test('silent after its first chunk: refused at the idle limit, not a second sooner, and cancelled', async () => {
    jest.useFakeTimers();
    const { sender, reader, cancelled } = wire();
    sender.enqueue(BYTE);
    expect(await outcome(reader.read())).toBe('chunk');
    let said = 'waiting';
    void outcome(reader.read()).then(text => {
      said = text;
    });
    await pass(BODY_IDLE_MS - 1_000);
    expect(said).toBe('waiting');
    await pass(2_000);
    expect(said).toContain(`no byte for ${BODY_IDLE_MS} ms`);
    expect(cancelled()).toBe(true);
  });

  // RDA-1549: a route that reads JSON waits no longer than one that reads a file.
  test.each([
    ['rules.apply', handleRulesApply],
    ['rules.map', handleRulesMap],
    ['media.delete', mediaDeleteRoute(COPY)],
    ['media.mark', mediaMarkRoute(COPY)],
  ])('%s: a JSON body that stops after its first bytes is refused 400 body_invalid at the idle limit', async (_name, handle) => {
    jest.useFakeTimers();
    let answer: unknown = 'waiting';
    void handle(jsonRequest(controller => controller.enqueue(new TextEncoder().encode('{"server":'))), new URL('http://agent/')).catch(error => {
      answer = error;
    });
    await pass(BODY_IDLE_MS - 1_000);
    expect(answer).toBe('waiting');
    await pass(2_000);
    expect(answer).toBeInstanceOf(ValidationError);
    expect((answer as ValidationError).message).toContain(`no byte for ${BODY_IDLE_MS} ms`);
  });

  test('a JSON body that never ends, a byte at a time, is refused at its whole limit', async () => {
    jest.useFakeTimers();
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    let answer = 'waiting';
    void readJsonObject(jsonRequest(controller => { feed = controller; }), 1024).catch((error: Error) => {
      answer = error.message;
    });
    for (let gone = 0; gone < JSON_BODY_MS && answer === 'waiting'; gone += 10_000) {
      feed.enqueue(new TextEncoder().encode(' '));
      await pass(10_000);
    }
    await pass(1_000);
    expect(answer).toContain(`did not arrive whole within ${JSON_BODY_MS} ms`);
  });

  test('slow but steady, far longer than the idle limit in total: accepted whole', async () => {
    jest.useFakeTimers();
    const { sender, reader } = wire();
    for (let i = 0; i < 10; i++) {
      const read = outcome(reader.read());
      await pass(BODY_IDLE_MS - 5_000);
      sender.enqueue(BYTE);
      expect(await read).toBe('chunk');
    }
    sender.close();
    expect(await outcome(reader.read())).toBe('end');
  });

  test('a caller that takes longer than the limit over one chunk is no silence', async () => {
    jest.useFakeTimers();
    const { sender, reader } = wire();
    sender.enqueue(BYTE);
    sender.enqueue(BYTE);
    expect(await outcome(reader.read())).toBe('chunk');
    await pass(3 * BODY_IDLE_MS);
    expect(await outcome(reader.read())).toBe('chunk');
    // Only now does the agent wait again, and the sender has its whole limit.
    const read = outcome(reader.read());
    await pass(BODY_IDLE_MS - 5_000);
    sender.enqueue(BYTE);
    expect(await read).toBe('chunk');
  });

  test('bytes that came over the socket while this process was blocked past the limit are read, never refused', async () => {
    const reads: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const reader = bodyWithin(req.body as ReadableStream<Uint8Array>, { totalMs: 60_000, idleMs: 300 }).getReader();
        reads.push(await outcome(reader.read()));
        const next = outcome(reader.read());
        await Bun.sleep(1); // the read is waiting, its timer running
        Bun.sleepSync(900); // an fsync that blocks: the bytes come meanwhile, the timer falls due
        reads.push(await next, await outcome(reader.read()));
        return new Response('ok');
      },
    });
    // Another process sends: this one is blocked while it does.
    const sender = `const body = new ReadableStream({ async start(c) { c.enqueue(new Uint8Array([1])); await Bun.sleep(200); c.enqueue(new Uint8Array([2])); c.close(); } });
      process.stdout.write(String((await fetch('${server.url}', { method: 'POST', body })).status));`;
    try {
      const child = Bun.spawn([process.execPath, '-e', sender], { stdout: 'pipe' });
      expect(await new Response(child.stdout).text()).toBe('200');
      expect(reads).toEqual(['chunk', 'chunk', 'end']);
    } finally {
      await server.stop(true);
    }
  });

  test('over a real socket: a sender held back by a slow caller is not silent', async () => {
    let received = 0;
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        for await (const chunk of bodyWithin(req.body as ReadableStream<Uint8Array>, { totalMs: 60_000, idleMs: 150 })) {
          if (received === 0) await Bun.sleep(400); // our disk, longer than the limit: the socket fills and waits
          received += chunk.byteLength;
        }
        return new Response('ok');
      },
    });
    try {
      const size = 32 * 1024 * 1024;
      const answer = await fetch(server.url, { method: 'POST', body: new Blob([new Uint8Array(size)]).stream() });
      expect([answer.status, received]).toEqual([200, size]);
    } finally {
      await server.stop(true);
    }
  });
});
