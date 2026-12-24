/**
 * Capped request-body reads — moved from src/routes/rules_apply.ts when the copy-mode media
 * routes (src/routes/media.ts) became the second JSON-body caller. One reader, so
 * the cap and the UTF-8 / JSON-object rules cannot drift between routes. Every refusal is a
 * 400 `body_invalid`; an oversize body is never buffered whole.
 */

import { ValidationError } from '../errors';

export async function readJsonObject(req: Request, cap: number): Promise<Record<string, unknown>> {
  const raw = await readCapped(req, cap);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new ValidationError('request body must be valid UTF-8 JSON', 'body_invalid');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ValidationError('request body must be a JSON object', 'body_invalid');
  }
  return parsed as Record<string, unknown>;
}

/** Reads the body and stops at `cap` bytes, so an oversize body is never buffered whole. */
export async function readCapped(req: Request, cap: number): Promise<Uint8Array> {
  if (!req.body) return new Uint8Array(0);
  // Bounded here, so no JSON route can wait for good on a peer that vanished (RDA-1549).
  const reader = bodyWithin(req.body, { totalMs: JSON_BODY_MS, idleMs: BODY_IDLE_MS }).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel();
      throw new ValidationError(`request body exceeds ${cap} bytes`, 'body_invalid');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * How long a sender may take (the root gate publication_host_timeout_nesting holds each to the ENGINE's own
 * deadline): a release bundle — below agent_client.ts AGENT_TIMEOUTS_MS.install by the work that follows the
 * upload (RDA-1603) — and a media file of `size` bytes, equal to transport.ts mediaPutDeadlineMs (30 min plus
 * the file at its slowest sized link).
 */
export const BUNDLE_BODY_MS = 900_000;
/** A JSON body (rules, the nginx map, media delete and mark; 2 MiB at most): the shortest of the engine's deadlines for those calls (AGENT_TIMEOUTS_MS.media). */
export const JSON_BODY_MS = 60_000;
export function mediaBodyMs(size: number): number {
  return 30 * 60_000 + Math.ceil((size / (512 * 1024)) * 1000);
}

/** The longest a sender may stay SILENT between two chunks: the engine's own bound on ours (transport.ts IDLE_CEILING_MS; owner decision 2026-12-23). */
export const BODY_IDLE_MS = 30_000;

export interface BodyBounds {
  /** The whole body, first byte to last. */
  readonly totalMs: number;
  /** No byte at all for this long. */
  readonly idleMs: number;
}

/**
 * `body`, refused once `totalMs` have passed without its end, or `idleMs` without a byte, whichever is
 * first. A peer that vanishes (power, a dropped tunnel) sends no FIN, and a side that only reads never
 * learns: without a bound its read waits for good, and so does whatever the request holds (RDA-435).
 *
 * THE SILENCE IS THE SENDER'S, NEVER OURS: it is counted only while a read is waiting (a chunk the caller
 * is still writing out waits for nobody). When a synchronous write or fsync blocks this process past the
 * limit, the bytes that came meanwhile win: Bun reads its sockets before it runs the timers that fell due
 * (measured, and held over a real socket by tests/body_within.test.ts).
 */
export function bodyWithin(body: ReadableStream<Uint8Array>, { totalMs, idleMs }: BodyBounds): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const end = performance.now() + totalMs;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const late = refusalAfter(`the request body did not arrive whole within ${totalMs} ms; nothing was changed`, Math.max(0, end - performance.now()));
      const silent = refusalAfter(`the request body stopped arriving: no byte for ${idleMs} ms; nothing was changed`, idleMs);
      try {
        const { done, value } = await Promise.race([reader.read(), late.refused, silent.refused]);
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        void reader.cancel().catch(() => {});
        throw error;
      } finally {
        late.stop();
        silent.stop();
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** Rejects with a 400 `body_invalid` after `ms`, unless stopped. */
function refusalAfter(message: string, ms: number): { refused: Promise<never>; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refused = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ValidationError(message, 'body_invalid')), ms);
  });
  return { refused, stop: () => clearTimeout(timer) };
}
