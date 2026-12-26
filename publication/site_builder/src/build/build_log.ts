/**
 * ONE BUILD'S LOG, WHILE THE BUILD RUNS — the single writer of `<id>.log`.
 *
 * What a build prints is agent-authored, arrives on two streams at once, and is appended inside a
 * workspace the build itself may rearrange (`mv .builder .x`) on a disk it may fill. So an append
 * CAN be refused, and the writer states what follows:
 *
 *   - ONE AT A TIME, in the order asked: a chain, so two streams cannot interleave their bytes.
 *   - THE FIRST REFUSAL IS THE BUILD'S. It is kept, every later append repeats it, and the caller
 *     that awaits an append ends the build with its `reason`. Nothing here is fire-and-forget: an
 *     append nobody awaited was an unhandled rejection, and that ends the daemon — every live
 *     turn and build of every site.
 *   - IT IS BOUNDED: `MAX_BUILD_LOG_MB`, or the site's disk quota where that is smaller (the log
 *     lies in the workspace the quota measures). A build that prints more is stopped, with its own
 *     reason, and the log keeps its last output — where a looping logger says what it loops on —
 *     instead of the bytes that nobody could clean up.
 */

import { config } from '../config';
import { appendFilePrivate, readFilePrivateTail, writeFilePrivate } from '../util/shared_tree';

/** The most one build may print (owner decision, 2026-12-23). A constant, not a setting. */
export const MAX_BUILD_LOG_MB = 16;

/** What is kept of a log that was stopped: its end. */
const KEPT_TAIL_BYTES = 256 * 1024;

const MB = 1024 * 1024;

/** The log refused the build's output. `reason` is the short sentence of the build's record. */
export class BuildLogRefusedError extends Error {
  constructor(
    readonly reason: string,
    detail: string,
  ) {
    super(detail);
    this.name = 'BuildLogRefusedError';
  }
}

export class BuildLog {
  private last: Promise<void> = Promise.resolve();
  private refusal: BuildLogRefusedError | null = null;
  private bytes = 0;

  /** `relative` is the log's path under `SITES_ROOT`. */
  constructor(
    private readonly relative: string,
    private readonly quotaMb: number = config.SITE_DISK_QUOTA_MB,
  ) {}

  /** Append in turn. Rejects with the build's refusal — the first one, however late it is asked. */
  append(text: string): Promise<void> {
    const mine = this.last.then(() => this.write(text));
    this.last = mine.catch(() => {});
    return mine;
  }

  /** A line about an outcome already decided: a refusal of it is the daemon's log's, not the build's. */
  async note(text: string): Promise<void> {
    try {
      await this.append(text);
    } catch (error) {
      console.error(`[build] the log '${this.relative}' did not take a closing line:`, error);
    }
  }

  private async write(text: string): Promise<void> {
    if (this.refusal) throw this.refusal;
    this.bytes += Buffer.byteLength(text);
    if (this.bytes > Math.min(MAX_BUILD_LOG_MB, this.quotaMb) * MB) {
      this.refusal = tooLong(this.quotaMb);
      await this.keepTail(this.refusal, text);
      throw this.refusal;
    }
    try {
      await appendFilePrivate(config.SITES_ROOT, this.relative, text);
    } catch (error) {
      this.refusal = new BuildLogRefusedError(
        'the build log could not be written',
        `the build log '${this.relative}' could not be written (${error instanceof Error ? error.message : String(error)}); the build was stopped.`,
      );
      throw this.refusal;
    }
  }

  /** Cut the log to why it was stopped and its last output; a refusal of that is said, and changes nothing. */
  private async keepTail(refusal: BuildLogRefusedError, text: string): Promise<void> {
    try {
      const written = await readFilePrivateTail(config.SITES_ROOT, this.relative, KEPT_TAIL_BYTES);
      const tail = Buffer.concat([written?.bytes ?? Buffer.alloc(0), Buffer.from(text)]).subarray(-KEPT_TAIL_BYTES);
      await writeFilePrivate(config.SITES_ROOT, this.relative, `# refused: ${refusal.message} Its last output was:\n${tail.toString('utf8')}\n`);
    } catch (error) {
      console.error(`[build] the log '${this.relative}' could not be cut:`, error);
    }
  }
}

/** Which bound a log outgrew: the site's quota where that is the smaller, else a log's own. */
function tooLong(quotaMb: number): BuildLogRefusedError {
  if (quotaMb < MAX_BUILD_LOG_MB) {
    return new BuildLogRefusedError('over disk quota', `the build printed more than the site's whole disk quota (${quotaMb} MB) and was stopped.`);
  }
  return new BuildLogRefusedError(
    `the build printed more than ${MAX_BUILD_LOG_MB} MB`,
    `the build printed more than the ${MAX_BUILD_LOG_MB} MB a build's log may hold and was stopped.`,
  );
}
