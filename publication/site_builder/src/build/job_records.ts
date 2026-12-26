/**
 * THE RECORD OF A DETACHED JOB (a build, a publish): one small JSON file under the site's
 * `.builder/`, written when the job starts and again when it ends, and polled in between.
 *
 * The files are the DAEMON's, in a tree the agent writes: every door below goes through
 * `util/shared_tree.ts`, which walks each component `O_NOFOLLOW` and reads only an inode the
 * daemon owns. An ABSENT record is `null`; a PLANTED one throws — an incident is not a 404.
 */

import { relative } from 'node:path';
import { config } from '../config';
import { confinedPath } from '../util/paths';
import { mkdirPrivate, readFilePrivate, writeFilePrivateAtomic } from '../util/shared_tree';

/** `queued` and `cancelled` are a build's: it may have to wait for its turn (`build_queue.ts`). */
export type JobOutcome = JobPhase | 'success' | 'failed' | 'cancelled';

/** What a job that has not ended is doing. */
type JobPhase = 'queued' | 'running';

/** A job of this process, and who waits for it to settle. */
interface LiveJob {
  phase: JobPhase;
  readonly settled: ReturnType<typeof Promise.withResolvers<void>>;
}

/** What every job's record says. */
export interface JobStatus {
  id: string;
  outcome: JobOutcome;
  started_at: string;
  finished_at: string | null;
  /** The release directory the job produced, if any. */
  release: string | null;
  /** A short failure reason for the UI. */
  error: string | null;
}

/** A path under SITES_ROOT as the `shared_tree` doors need it: relative to that trusted root. */
export function underSitesRoot(absolute: string): string {
  return relative(config.SITES_ROOT, absolute);
}

/**
 * A path built from a CALLER's id, or null when the id escapes. A traversal id answers exactly as
 * an unknown one does, reading nothing: a distinct answer would say which host paths exist.
 */
export function pathForCallerId(build: () => string): string | null {
  try {
    return build();
  } catch {
    return null;
  }
}

export class JobRecords {
  /**
   * The jobs THIS PROCESS has taken and not ended. A record that says 'queued' or 'running' and is
   * not one of them has no job behind it: the daemon that had it died, or its end could not be written.
   */
  private readonly live = new Map<string, LiveJob>();

  constructor(
    private readonly directory: string,
    /** What a caller reads for a record that says 'queued' or 'running' with no job behind it. */
    private readonly interrupted: string,
  ) {}

  dir(slug: string): string {
    return confinedPath(config.SITES_ROOT, slug, '.builder', this.directory);
  }

  /** A file of the job. The id is CALLER DATA (the router decodes it), so it is confined too. */
  file(slug: string, id: string, extension: string): string {
    return confinedPath(this.dir(slug), `${id}.${extension}`);
  }

  /** Record a job that starts now, or waits. BEFORE the file exists: a poll that reads it finds it live. */
  async begin(slug: string, id: string, phase: JobPhase = 'running'): Promise<JobStatus> {
    await mkdirPrivate(config.SITES_ROOT, underSitesRoot(this.dir(slug)));
    const record: JobStatus = {
      id,
      outcome: phase,
      started_at: new Date().toISOString(),
      finished_at: null,
      release: null,
      error: null,
    };
    this.live.set(id, { phase, settled: Promise.withResolvers<void>() });
    try {
      await this.write(slug, record);
    } catch (error) {
      this.live.delete(id);
      throw error;
    }
    return record;
  }

  /** A job that waited runs from now on. */
  async started(slug: string, record: JobStatus): Promise<void> {
    const job = this.live.get(record.id);
    if (job) job.phase = 'running';
    Object.assign(record, { outcome: 'running', started_at: new Date().toISOString() });
    await this.write(slug, record);
  }

  /**
   * Stamp how it ended. The directory is asked for again: a run may have moved `.builder` away (a
   * rename its own workspace allows), and the end is recorded all the same — in a directory this
   * daemon makes, never in one the run planted, and never re-creating the workspace itself.
   */
  async finish(slug: string, record: JobStatus, result: Pick<JobStatus, 'outcome' | 'release' | 'error'>): Promise<void> {
    Object.assign(record, result, { finished_at: new Date().toISOString() });
    await mkdirPrivate(config.SITES_ROOT, underSitesRoot(this.dir(slug)), { existingLevels: 1 });
    await this.write(slug, record);
  }

  /** The job has settled, whether or not its end could be written. */
  settled(id: string): void {
    this.live.get(id)?.settled.resolve();
    this.live.delete(id);
  }

  /** Resolves when the job has settled; at once when this process has no such job. */
  whenSettled(id: string): Promise<void> {
    return this.live.get(id)?.settled.promise ?? Promise.resolve();
  }

  /** ATOMIC: the record is polled while the job settles, and a half-written one reads as no job. */
  private async write(slug: string, record: JobStatus): Promise<void> {
    await writeFilePrivateAtomic(
      config.SITES_ROOT,
      underSitesRoot(this.file(slug, record.id, 'json')),
      `${JSON.stringify(record, null, 2)}\n`,
    );
  }

  async read(slug: string, id: string): Promise<JobStatus | null> {
    const path = pathForCallerId(() => this.file(slug, id, 'json'));
    if (path === null) return null;
    // Asked BEFORE the read: a job that ends in between has already written its record.
    const phase = this.live.get(id)?.phase;
    const text = await readFilePrivate(config.SITES_ROOT, underSitesRoot(path));
    if (text === null) return null;
    try {
      const record = JSON.parse(text) as JobStatus;
      // Its end is told once it has SETTLED: until then it still holds its site, and whoever acted
      // on "it ended" would be refused as busy.
      if (phase) return { ...record, outcome: phase, finished_at: null, release: null, error: null };
      return record.outcome === 'running' || record.outcome === 'queued' ? { ...record, outcome: 'failed', error: this.interrupted } : record;
    } catch {
      return null;
    }
  }
}
