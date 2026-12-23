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

export type JobOutcome = 'running' | 'success' | 'failed';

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
   * The jobs THIS PROCESS is running. A record that says 'running' and is not one of them has no
   * job behind it: the daemon that ran it died, or its end could not be written.
   */
  private readonly live = new Set<string>();

  constructor(
    private readonly directory: string,
    /** What a caller reads for a record that says 'running' with no job behind it. */
    private readonly interrupted: string,
  ) {}

  dir(slug: string): string {
    return confinedPath(config.SITES_ROOT, slug, '.builder', this.directory);
  }

  /** A file of the job. The id is CALLER DATA (the router decodes it), so it is confined too. */
  file(slug: string, id: string, extension: string): string {
    return confinedPath(this.dir(slug), `${id}.${extension}`);
  }

  /** Record a job that starts now. BEFORE the file exists: a poll that reads 'running' finds it live. */
  async begin(slug: string, id: string): Promise<JobStatus> {
    await mkdirPrivate(config.SITES_ROOT, underSitesRoot(this.dir(slug)));
    const record: JobStatus = {
      id,
      outcome: 'running',
      started_at: new Date().toISOString(),
      finished_at: null,
      release: null,
      error: null,
    };
    this.live.add(id);
    try {
      await this.write(slug, record);
    } catch (error) {
      this.live.delete(id);
      throw error;
    }
    return record;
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
    this.live.delete(id);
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
    const live = this.live.has(id);
    const text = await readFilePrivate(config.SITES_ROOT, underSitesRoot(path));
    if (text === null) return null;
    try {
      const record = JSON.parse(text) as JobStatus;
      // Its end is told once it has SETTLED: until then it still holds its site, and whoever acted
      // on "it ended" would be refused as busy.
      if (live) return { ...record, outcome: 'running', finished_at: null, release: null, error: null };
      return record.outcome === 'running' ? { ...record, outcome: 'failed', error: this.interrupted } : record;
    } catch {
      return null;
    }
  }
}
