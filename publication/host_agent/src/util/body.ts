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
  const reader = req.body.getReader();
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
 * How long a sender may take, each the ENGINE's own deadline (the root gate publication_host_timeout_nesting
 * holds them equal): a release bundle (agent_client.ts AGENT_TIMEOUTS_MS.install) and a media file of `size`
 * bytes (transport.ts mediaPutDeadlineMs: 30 min plus the file at its slowest sized link).
 */
export const BUNDLE_BODY_MS = 900_000;
export function mediaBodyMs(size: number): number {
  return 30 * 60_000 + Math.ceil((size / (512 * 1024)) * 1000);
}

/**
 * `body`, refused once `ms` have passed without its end. A peer that vanishes (power, a dropped tunnel)
 * sends no FIN, and a side that only reads never learns: without a bound its read waits for good, and so
 * does whatever the request holds (RDA-435). `ms` is the SENDER's own deadline: past it nobody is sending.
 */
export function bodyWithin(body: ReadableStream<Uint8Array>, ms: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const end = performance.now() + ms;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ValidationError(`the request body did not arrive whole within ${ms} ms; nothing was changed`, 'body_invalid')),
          Math.max(0, end - performance.now()),
        );
      });
      try {
        const { done, value } = await Promise.race([reader.read(), late]);
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        void reader.cancel().catch(() => {});
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}
