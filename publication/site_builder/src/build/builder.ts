/**
 * The build runner — install, build, and promote a site's static output to preprod.
 *
 * A build is: run the manifest's install command, then its build command, capturing all
 * output to a log; if both succeed and the output directory exists, copy it into a fresh
 * preprod release and flip the preprod symlink (promote.ts). Each build has a small JSON
 * record next to its log so status can be polled without parsing the log.
 *
 * Builds run detached: startBuild writes the record, fires the job, and returns
 * the id immediately (the route answers 202); the client polls getBuild. A build is
 * refused while an agent session is running for the site — they would race on the same
 * working tree. Two builds of a museum run at once; the next ones are 'queued', in order, and hold
 * their site meanwhile (`build_queue.ts`). One may be cancelled while it waits, not once it runs.
 *
 * THE BUILD COMMAND IS AGENT-CONTROLLED, AND SAYING OTHERWISE WAS THE DEFECT.
 *
 * This header used to read "commands come from the daemon-owned manifest (an agent cannot
 * edit site.json), so splitting them into an argv on whitespace is safe: there is no shell
 * and no agent-controlled string in the command position." The parenthesis is false.
 * `site.json` sits at `<SITES_ROOT>/<slug>/site.json` — inside the very workspace the
 * driver is spawned with as its cwd and that `git add -A` then commits. A turn may rewrite
 * the `build` block, `readManifest` re-reads it at build time, and the daemon runs what it
 * finds. Measured end to end: a turn that wrote a new spec had its own command executed by
 * the next build, reported as `success`.
 *
 * So the argv split is NOT justified by provenance, and the two things that actually hold
 * are stated instead — both of them mechanical, neither of them a claim about who wrote a
 * file:
 *
 *   1. THERE IS NO SHELL. `runBinary` hands `Bun.spawn` an argv ARRAY; `argv[0]` is the
 *      binary and the rest are literal arguments. Nothing is parsed by `sh`, so the split
 *      is a tokenisation of a command, not an injection surface. A spec naming `sh` gets
 *      a shell the same way a turn naming `sh` does — by asking for one, at its own
 *      privilege, which is the next point.
 *   2. A BUILD STEP RUNS AT EXACTLY AN AGENT TURN'S PRIVILEGE, NEVER WIDER — and this is
 *      now a MECHANISM rather than a description. Every step goes through `runConfined`
 *      (drivers/confinement.ts): the same unix identity the site's turns run as (one per
 *      SITE, LEAD-1b), in the site's own root-rendered build unit (its own HOME, never the
 *      turn's), in the same private network namespace (its one way out is the egress gate, which tunnels to
 *      the package registry's HOSTNAME — BUILD_REGISTRY_HOSTS — and nothing else; loopback,
 *      the LAN, the metadata block and the public web are absent) and with the same per-run
 *      caps. Plus the same CONSTRUCTED environment it always had: `{ PATH }` (the unit fixes
 *      HOME) and nothing else — not the daemon's SERVICE_TOKEN, not `$CREDENTIALS_DIRECTORY`,
 *      not a provider key.
 *
 *      THE ROW THIS CLOSES. While the turn was confined and the build was not, the build
 *      was a WIDER principal than the turn: an agent that rewrote `site.json`'s `build`
 *      block — or shipped a `package.json` whose lifecycle scripts `bun install` runs —
 *      had its own command executed as the SERVICE user, the uid that owns the workspaces,
 *      the audit trail and the credential directory the museum's bearer token is read
 *      from. Measured end to end before the confinement existed: a turn that wrote a new
 *      spec had its own command executed by the next build, reported as `success`. It is
 *      still executed; it is no longer executed as anyone the turn was not.
 *
 *      `util/spawn.ts` REFUSES any spawn whose cwd is inside `SITES_ROOT` without the
 *      confinement's token, so this cannot be undone by adding a call site.
 *
 * `tests/agent_boundary.test.ts` holds (2) as the key SET of the child environment, on this
 * path and on the driver and shared-spawn paths beside it. The day a build step needs a
 * credential, it is that gate that must be argued with first.
 */

import { lstatSync } from 'node:fs';
import { relative } from 'node:path';
import { config } from '../config';
import {
  assertConfinementAvailable,
  type ConfinementPolicy,
  type OutputSink,
  policyFromConfig,
  runConfined,
} from '../drivers/confinement';
import { agentRunPath } from '../drivers/run_path';
import { ConflictError, NotFoundError } from '../errors';
import { type BuildSpec, buildOutputSchema, readManifest, type SiteManifest } from '../sites/manifest';
import { siteSurface } from '../sites/webspace';
import { assertWithinQuota, quotaRefusal, siteExists } from '../sites/workspace';
import { confinedPath } from '../util/paths';
import { readdirShared, readFilePrivateTail, writeFilePrivate } from '../util/shared_tree';
import { type BusyReason, busyDetail, busyReason, endBuild, tryBeginBuild } from '../workspace_activity';
import { BuildLog, BuildLogRefusedError } from './build_log';
import { type BuildQueue, buildQueue, type Ticket, type Turn } from './build_queue';
import { JobRecords, type JobStatus, pathForCallerId, underSitesRoot } from './job_records';
import { newReleaseId, promoteRelease } from './promote';

/** A build's record (`job_records.ts`): `release` is the preprod release it produced. */
export type BuildStatus = JobStatus;

/** What a reader is told of a build: its record, and its place while it waits (1 is the next). */
export type BuildAnswer = BuildStatus & { queue_position: number | null };

/** The answer for a record that says it waits or runs and that no build of this process stands behind. */
const builds = new JobRecords('builds', 'the build was interrupted, or its result could not be recorded');

const logPath = (slug: string, id: string): string => builds.file(slug, id, 'log');

const BUILD_REFUSED: Readonly<Partial<Record<Exclude<BusyReason, null>, string>>> = Object.freeze({
  session_running: 'Cannot build while a session is running',
  build_running: 'A build is already running',
});

/**
 * Reserve the workspace synchronously — one check-and-mark, cross-exclusive with agent turns
 * (workspace_activity.ts), so a build can never start while an agent edits the tree, even if the
 * requests land in the same tick.
 */
function reserveBuild(slug: string): void {
  if (tryBeginBuild(slug)) return;
  const reason = busyReason(slug) ?? 'build_running';
  throw new ConflictError(BUILD_REFUSED[reason] ?? busyDetail(reason, slug), reason);
}

/** Kicks off a build, returning its id. The work runs detached; poll getBuild. */
export async function startBuild(
  slug: string,
  /**
   * The policy the whole build runs under. It defaults to this instance's, and it is a
   * PARAMETER for the same reason `runConfined`'s is: the refusal below decides whether a
   * museum's request is accepted at all, and a check whose input cannot be stated is a
   * check no gate can put a failing host in front of. What is asserted is also what runs —
   * the same value is threaded into every step.
   */
  policy: ConfinementPolicy = policyFromConfig(),
  /** This daemon's queue; a parameter so a gate can state a full or a stopping one. */
  queue: BuildQueue = buildQueue,
): Promise<{ build_id: string }> {
  if (!siteExists(slug)) throw new NotFoundError(`No site named '${slug}'`);

  // WHERE THIS BUILD WILL LAND, PROVED BEFORE IT RUNS. `siteSurface` refuses a site whose
  // webspace the provisioner never created, is another instance's, or is read-only under
  // ProtectSystem=strict. Asking now costs one stat and one probe; asking only at promote
  // time would mean the museum waits five minutes to be told it had nowhere to publish.
  siteSurface(await readManifest(slug), 'preprod');

  // CAN THIS HOST RUN A BUILD AS THE AGENT AT ALL? Asked before the reservation, for the
  // same reason the session manager asks it before reserving a workspace: a host that
  // cannot confine must answer the REQUEST with a refusal naming what is missing, never
  // accept the work and then run agent-authored commands as this daemon.
  await assertConfinementAvailable('build', policy, undefined, slug);

  reserveBuild(slug);

  const id = newReleaseId();
  /** The build is over, or never was: its slot, its site, and what a reader is told of it. */
  const over = (): void => {
    ticket?.release();
    endBuild(slug);
    builds.settled(id);
  };
  let ticket: Ticket | undefined;
  try {
    // The site, asked for again UNDER THE HOLD: a delete that completed while this request
    // waited in admission left the reservation free, and the records directory below would
    // have re-created `<slug>/` as a husk. From here the build holds the site; no delete runs.
    if (!siteExists(slug)) throw new NotFoundError(`No site named '${slug}'`);
    ticket = queue.admit(id);
    const record = await builds.begin(slug, id, ticket.waits ? 'queued' : 'running');
    await writeFilePrivate(config.SITES_ROOT, underSitesRoot(logPath(slug, id)), '');

    // Detached: the slot and the reservation are given back when the build settles. executeBuild funnels
    // every failure into its terminal record, but writing that record can still be refused,
    // so the .catch is load-bearing — without it that becomes an unhandled rejection.
    void executeBuild(slug, record, ticket, policy)
      .catch(error => console.error(`[build] the end of build '${id}' for '${slug}' could not be recorded:`, error))
      .finally(over);
    return { build_id: id };
  } catch (error) {
    over();
    throw error;
  }
}

/**
 * The daemon stops: every waiting build ends now and none starts. What it answers resolves when
 * their records say so on disk — asked once the requests have drained, so that every one of them
 * has its record by then.
 */
export function stopWaitingBuilds(queue: BuildQueue): () => Promise<unknown> {
  const stopped = queue.stop();
  return () => Promise.all(stopped.map(id => builds.whenSettled(id)));
}

/** Cancel a build that waits for its turn. One that runs is not stopped: its two time limits end it. */
export async function cancelBuild(slug: string, id: string, queue: BuildQueue = buildQueue): Promise<BuildAnswer> {
  // The pair is proved first: the queue knows builds by id alone, and another site's is not this one's.
  if (!(await builds.read(slug, id))) throw new NotFoundError(`No build '${id}' for '${slug}'`);
  if (!queue.cancel(id)) throw new ConflictError('This build is not waiting: it is running or has ended', 'build_not_waiting');
  await builds.whenSettled(id);
  const record = await getBuild(slug, id);
  if (!record) throw new NotFoundError(`No build '${id}' for '${slug}'`);
  return record;
}

/** How a build ended — what its record is stamped with. */
interface BuildResult {
  readonly outcome: 'success' | 'failed' | 'cancelled';
  readonly release: string | null;
  readonly error: string | null;
}

const failed = (error: string): BuildResult => ({ outcome: 'failed', release: null, error });

/** How a build ended whose turn never came. */
const NEVER_STARTED: Readonly<Record<Exclude<Turn, 'go'>, BuildResult>> = Object.freeze({
  cancelled: { outcome: 'cancelled', release: null, error: null },
  stopped: failed('the site builder stopped before this build started'),
});

/**
 * The detached build: its wait, if any, then the pipeline, whose every failure becomes a one-line reason (the log holds
 * the detail), then its terminal record. The record does not depend on the log: a log that
 * refuses the build's output is itself how the build failed.
 */
async function executeBuild(slug: string, record: BuildStatus, ticket: Ticket, policy: ConfinementPolicy): Promise<void> {
  const turn = await ticket.turn;
  if (turn !== 'go') return builds.finish(slug, record, NEVER_STARTED[turn]);
  if (ticket.waits) await builds.started(slug, record);
  const log = new BuildLog(underSitesRoot(logPath(slug, record.id)));
  const result = await runPipeline(slug, log, policy).catch(async (error: unknown) => {
    await log.note(`\n# error: ${error instanceof Error ? error.message : String(error)}\n`);
    return failed(error instanceof BuildLogRefusedError ? error.reason : 'build error');
  });
  await builds.finish(slug, record, result);
}

/** install → build → promote the output to preprod. Each stage short-circuits to its failure. */
async function runPipeline(slug: string, log: BuildLog, policy: ConfinementPolicy): Promise<BuildResult> {
  const manifest = await readManifest(slug);
  const steps = [
    { name: 'install', command: manifest.build.install, timeoutMs: config.INSTALL_TIMEOUT_MS, heading: '' },
    { name: 'build', command: manifest.build.build, timeoutMs: config.BUILD_TIMEOUT_MS, heading: '\n' },
  ];
  for (const step of steps) {
    await log.append(`${step.heading}# ${step.name}: ${step.command}\n`);
    const run = await runStep(slug, step.command, step.timeoutMs, text => log.append(text), policy);
    if (run.timedOut) return failed(`${step.name} timed out`);
    if (run.exitCode !== 0) return failed(`${step.name} failed`);
  }
  return promoteOutput(slug, manifest, log, policy);
}

/** Prove what was built, weigh it against the quota, and promote it as a fresh preprod release. */
async function promoteOutput(
  slug: string,
  manifest: SiteManifest,
  log: BuildLog,
  policy: ConfinementPolicy,
): Promise<BuildResult> {
  // WHAT WAS BUILT IS PROVED BEFORE IT IS COPIED — see resolveOutputDir: an agent turn
  // owns this directory's name and its contents, and a LEXICAL path is a claim about a
  // string, not about the tree. A missing output directory is a failure, not a crash: a
  // build command can exit 0 yet produce nothing.
  const resolved = resolveOutputDir(confinedPath(config.SITES_ROOT, slug), manifest.build.output);
  if ('reason' in resolved) {
    await log.append(`\n# refused: ${resolved.error}\n`);
    return failed(resolved.reason);
  }
  const outputDir = resolved.path;

  await log.append(`\n# promote to preprod\n`);
  // The quota covers the workspace AND both release stores, and it is asked HERE because
  // this is the step that grows them: a promote adds a whole immutable copy of the output.
  // The output itself is passed in, because that copy is exactly what is about to be
  // added — a gate that weighed only what already existed let one build carry a site to
  // nearly twice its quota. Its own catch so the record says WHY — "over disk quota" is
  // something a museum can act on, where the catch-all's "build error" would send someone
  // to read a log that ends in a successful build.
  try {
    await assertWithinQuota(manifest, `promoting a build of '${slug}'`, outputDir, policy);
  } catch (error) {
    await log.append(`\n# refused: ${error instanceof Error ? error.message : String(error)}\n`);
    // only the quota's own refusal is about disk space (RDA-805)
    return failed(quotaRefusal(error));
  }
  const release = await promoteRelease(siteSurface(manifest, 'preprod'), outputDir);
  // The release is SERVED from here on: a log that refuses this line does not undo it.
  await log.note(`released ${release}\n`);
  return { outcome: 'success', release, error: null };
}

/**
 * Runs one manifest command as an argv (split on whitespace). The split is a tokenisation,
 * not a parse: `Bun.spawn` receives an ARRAY, so no shell ever sees the string — see the
 * module header for why provenance is not the argument here and what is. Both stdout and
 * stderr are streamed to the same sink so the build log interleaves them the way a terminal
 * would. The caller inspects exitCode/timedOut; it throws when the run could not be opened or the
 * log refused its output (the run is ended first, `runConfined`).
 */
function runStep(
  slug: string,
  command: string,
  timeoutMs: number,
  onOutput: OutputSink,
  policy: ConfinementPolicy,
): ReturnType<typeof runConfined> {
  const argv = command.trim().split(/\s+/).filter(Boolean);
  return runConfined(
    {
      door: 'build',
      slug,
      argv,
      cwd: confinedPath(config.SITES_ROOT, slug),
      // NO HOME: the build unit fixes it (LEAD-1b) — the site identity's own build HOME, where a
      // package manager's cache lives, masked from the site's turns and from every other site.
      env: { PATH: agentRunPath() },
      timeoutMs,
      label: 'build step',
      onStdout: onOutput,
      onStderr: onOutput,
    },
    policy,
  );
}

/** Where a build's output is, or why it may not be promoted (`reason` is the record's sentence). */
type OutputDir = { readonly path: string } | { readonly error: string; readonly reason: string };

const refusedOutput = (reason: string, detail: string): OutputDir => ({ reason, error: `${reason}. ${detail}` });

/**
 * WHERE THE BUILD OUTPUT ACTUALLY IS — proved on the tree, never read off the name.
 *
 * `site.json` names it and a run may write both the file and the tree, so the NAME being innocent
 * says nothing: `dist` linked to `/` handed the promote the whole filesystem, and `a/objects` with
 * `a` linked to `.git` spelled no dot and copied the repository's objects (deleted files included)
 * into the served store. So the name is judged (`buildOutputSchema`: relative, no dot segment), and
 * then every component on the way is `lstat`ed and must be a real directory. A path with no link in
 * it is what it spells: it stays in the workspace, and the name's rule holds for the tree.
 *
 * Judged HERE and not when `site.json` is read (RDA-427): a refused output is this build's failure,
 * with its reason on the record — it must not make the site unreadable, and so unrepairable.
 */
function resolveOutputDir(workspace: string, declared: string): OutputDir {
  const parsed = buildOutputSchema.safeParse(normalOutput(declared));
  if (!parsed.success) {
    return refusedOutput(`build output '${declared}' is not permitted`, parsed.error.issues[0]?.message ?? 'invalid path');
  }
  let path = workspace;
  for (const segment of parsed.data.split('/')) {
    path = confinedPath(path, segment);
    const refusal = componentRefusal(path, relative(workspace, path), parsed.data);
    if (refusal) return refusal;
  }
  return { path };
}

/** The two spellings of a directory people write that say nothing more than its name. */
function normalOutput(declared: string): string {
  return declared.replace(/^(?:\.\/+)+/, '').replace(/\/+$/, '');
}

/** One component of the output path: a real directory, or why the build failed. */
function componentRefusal(path: string, name: string, output: string): OutputDir | null {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return refusedOutput(`build produced no ${output}/ directory`, `'${name}' is not in the workspace`);
  if (info.isSymbolicLink()) {
    return refusedOutput(
      `build output '${output}' is a symbolic link`,
      `'${name}' is a link. The output is copied into a store a web server reads, and a link would decide which ` +
        `tree is served; it is not followed. Have the build write the directory itself`,
    );
  }
  if (!info.isDirectory()) return refusedOutput(`build output '${output}' is not a directory`, `'${name}' is not one`);
  return null;
}

/** A specific build's status record, with its place in the queue while it waits. */
export async function getBuild(slug: string, id: string): Promise<BuildAnswer | null> {
  const record = await builds.read(slug, id);
  if (record === null) return null;
  return { ...record, queue_position: record.outcome === 'queued' ? buildQueue.position(id) : null };
}

/**
 * How much of a log one answer carries. The status is POLLED and a log is as long as the build
 * cared to print, so an answer holds its end; the whole of it stays on the daemon's disk.
 */
export const LOG_ANSWER_BYTES = 64 * 1024;

/** The end of a build's captured log, saying so when there is more of it. */
export async function getBuildLog(slug: string, id: string): Promise<string | null> {
  const path = pathForCallerId(() => logPath(slug, id));
  if (path === null) return null;
  const read = await readFilePrivateTail(config.SITES_ROOT, underSitesRoot(path), LOG_ANSWER_BYTES);
  if (read === null) return null;
  const text = read.bytes.toString('utf8');
  const before = read.size - read.bytes.length;
  return before > 0 ? `[${before} earlier bytes are not shown]\n${text}` : text;
}

/** The most recent build record for a site, or null if it has never been built. */
export async function latestBuild(slug: string): Promise<BuildAnswer | null> {
  const names = await readdirShared(config.SITES_ROOT, underSitesRoot(builds.dir(slug)));
  if (names === null) return null;
  const files = names.filter(f => f.endsWith('.json'));
  if (files.length === 0) return null;
  files.sort();
  return getBuild(slug, files[files.length - 1].slice(0, -'.json'.length));
}

export type { BuildSpec };
