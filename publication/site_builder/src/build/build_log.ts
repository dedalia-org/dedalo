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
 *   - IT MAY NOT OUTGROW THE SITE'S DISK QUOTA. The log lies in the workspace the quota
 *     measures, so a log larger than the whole quota already means the promote is refused; the
 *     build is stopped there instead of filling the disk every site shares. The bytes that broke
 *     it are dropped, or the site would stay over quota with nothing anybody could clean up.
 */

import { config } from '../config';
import { appendFilePrivate, writeFilePrivate } from '../util/shared_tree';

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
  constructor(private readonly relative: string) {}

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
    if (this.bytes > config.SITE_DISK_QUOTA_MB * 1024 * 1024) {
      this.refusal = new BuildLogRefusedError(
        'over disk quota',
        `the build printed more than the site's whole disk quota (${config.SITE_DISK_QUOTA_MB} MB); it was stopped and its log dropped.`,
      );
      await this.restart(`# refused: ${this.refusal.message} Its last output was:\n${text}\n`);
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

  /** Drop what was logged for one last text; a refusal of that is said, and changes nothing. */
  private async restart(text: string): Promise<void> {
    try {
      await writeFilePrivate(config.SITES_ROOT, this.relative, text);
    } catch (error) {
      console.error(`[build] the log '${this.relative}' could not be dropped:`, error);
    }
  }
}
