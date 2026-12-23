/**
 * The build runner — install, build, and promote a site's static output to preprod.
 *
 * A build is: run the manifest's install command, then its build command, capturing all
 * output to a log; if both succeed and the output directory exists, copy it into a fresh
 * preprod release and flip the preprod symlink (promote.ts). Each build has a small JSON
 * record next to its log so status can be polled without parsing the log.
 *
 * Builds run detached: startBuild writes the 'running' record, fires the job, and returns
 * the id immediately (the route answers 202); the client polls getBuild. A build is
 * refused while an agent session is running for the site — they would race on the same
 * working tree.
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
import { confinedPath, confinedRealPath } from '../util/paths';
import {
  mkdirPrivate,
  readdirShared,
  readFilePrivate,
  readFilePrivateTail,
  writeFilePrivate,
  writeFilePrivateAtomic,
} from '../util/shared_tree';
import { config } from '../config';
import { ConflictError, NotFoundError } from '../errors';
import {
  assertConfinementAvailable,
  policyFromConfig,
  runConfined,
  type ConfinementPolicy,
  type OutputSink,
} from '../drivers/confinement';
import { buildOutputSchema, readManifest, type BuildSpec, type SiteManifest } from '../sites/manifest';
import { assertWithinQuota, siteExists, treeSizeMb } from '../sites/workspace';
import { siteSurface } from '../sites/webspace';
import { busyDetail, busyReason, type BusyReason, endBuild, tryBeginBuild } from '../workspace_activity';
import { BuildLog, BuildLogRefusedError } from './build_log';
import { promoteRelease, newReleaseId } from './promote';

export type BuildOutcome = 'running' | 'success' | 'failed';

export interface BuildStatus {
  id: string;
  outcome: BuildOutcome;
  started_at: string;
  finished_at: string | null;
  /** The preprod release directory produced on success, if any. */
  release: string | null;
  /** A short failure reason on the record for the UI; the full log has the detail. */
  error: string | null;
}

function buildsDir(slug: string): string {
  return confinedPath(config.SITES_ROOT, slug, '.builder', 'builds');
}

/**
 * THE SAME PATH, STATED AS THE WRITERS NEED IT: a trusted root plus an untrusted remainder.
 *
 * `.builder/` is the daemon's (0710, traverse-only to the group), but it sits inside a directory the agent may write, so a turn can
 * unlink it and put a symlink in its place. Every daemon-side write below therefore goes
 * through `util/shared_tree.ts`, which opens each component under `SITES_ROOT` with
 * `O_NOFOLLOW` and refuses a link rather than following it out of the workspace.
 */
function underSitesRoot(absolute: string): string {
  return relative(config.SITES_ROOT, absolute);
}

/**
 * THE BUILD ID IS CALLER DATA, SO ITS PATH IS CONFINED LIKE EVERY OTHER PATH HERE.
 *
 * `buildsDir` confines the SLUG; joining the id onto the result undid that — the router
 * `decodeURIComponent`s each URL segment, so an id spelling a traversal chain resolved
 * outside the builds directory and `getBuild`/`getBuildLog` read (and returned) whatever
 * `.json`/`.log` file it named. `confinedPath` is the daemon's law for exactly this
 * (`promote.ts`: confinedPath, never join), and it applies to the LAST segment too.
 *
 * These two throw on an escaping id. That is right for the daemon's own minted ids (a
 * writer must never write outside), and the caller-facing doors below translate the throw
 * into the same answer an unknown id already gets — see `pathForCallerId`.
 */
function recordPath(slug: string, id: string): string {
  return confinedPath(buildsDir(slug), `${id}.json`);
}

function logPath(slug: string, id: string): string {
  return confinedPath(buildsDir(slug), `${id}.log`);
}

/**
 * The caller-supplied-id door: the confined path, or null when the id escapes.
 *
 * A traversal id answers EXACTLY as an unknown id does (the route's 404), reading nothing
 * — a distinct status would be an oracle telling a token holder which host paths exist.
 */
function pathForCallerId(build: () => string): string | null {
  try {
    return build();
  } catch {
    return null;
  }
}

/**
 * THE BUILDS THIS PROCESS IS RUNNING. A record on disk that says 'running' and is not one of them
 * has no build behind it: the daemon that ran it died, or its end could not be written (a full
 * disk, a `.builder` the build moved). `getBuild` answers such a record as failed.
 */
const liveBuilds = new Set<string>();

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

  try {
    // The site, asked for again UNDER THE HOLD: a delete that completed while this request
    // waited in admission left the reservation free, and the records directory below would
    // have re-created `<slug>/` as a husk. From here the build holds the site; no delete runs.
    if (!siteExists(slug)) throw new NotFoundError(`No site named '${slug}'`);
    const id = newReleaseId();
    // 0700: the build records and logs are the DAEMON's, inside a tree the agent writes.
    await mkdirPrivate(config.SITES_ROOT, underSitesRoot(buildsDir(slug)));
    const record: BuildStatus = {
      id,
      outcome: 'running',
      started_at: new Date().toISOString(),
      finished_at: null,
      release: null,
      error: null,
    };
    // BEFORE the record exists: a poll that reads 'running' must find its build here.
    liveBuilds.add(id);
    await writeRecord(slug, record);
    await writeFilePrivate(config.SITES_ROOT, underSitesRoot(logPath(slug, id)), '');

    // Detached: the reservation is released when the build settles. executeBuild funnels
    // every failure into its terminal record, but writing that record can still be refused,
    // so the .catch is load-bearing — without it that becomes an unhandled rejection.
    void executeBuild(slug, record, policy)
      .catch(error => console.error(`[build] the end of build '${id}' for '${slug}' could not be recorded:`, error))
      .finally(() => {
        liveBuilds.delete(id);
        endBuild(slug);
      });
    return { build_id: id };
  } catch (error) {
    endBuild(slug);
    throw error;
  }
}

/** How a build ended — what its record is stamped with. */
interface BuildResult {
  readonly outcome: Exclude<BuildOutcome, 'running'>;
  readonly release: string | null;
  readonly error: string | null;
}

const failed = (error: string): BuildResult => ({ outcome: 'failed', release: null, error });

/**
 * The detached build: the pipeline, whose every failure becomes a one-line reason (the log holds
 * the detail), then its terminal record. The record does not depend on the log: a log that
 * refuses the build's output is itself how the build failed.
 */
async function executeBuild(slug: string, record: BuildStatus, policy: ConfinementPolicy): Promise<void> {
  const log = new BuildLog(underSitesRoot(logPath(slug, record.id)));
  const result = await runPipeline(slug, log, policy).catch(async (error: unknown) => {
    await log.note(`\n# error: ${error instanceof Error ? error.message : String(error)}\n`);
    return failed(error instanceof BuildLogRefusedError ? error.reason : 'build error');
  });
  await finish(slug, record, result);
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
  return promoteOutput(slug, manifest, log);
}

/** Prove what was built, weigh it against the quota, and promote it as a fresh preprod release. */
async function promoteOutput(slug: string, manifest: SiteManifest, log: BuildLog): Promise<BuildResult> {
  // WHAT WAS BUILT IS PROVED BEFORE IT IS COPIED — see resolveOutputDir: an agent turn
  // owns this directory's name and its contents, and a LEXICAL path is a claim about a
  // string, not about the tree. A missing output directory is a failure, not a crash: a
  // build command can exit 0 yet produce nothing.
  const resolved = resolveOutputDir(confinedPath(config.SITES_ROOT, slug), manifest.build.output);
  if (resolved.error) {
    await log.append(`\n# refused: ${resolved.error}\n`);
    return failed(resolved.reason as string);
  }
  const outputDir = resolved.path as string;

  await log.append(`\n# promote to preprod\n`);
  // The quota covers the workspace AND both release stores, and it is asked HERE because
  // this is the step that grows them: a promote adds a whole immutable copy of the output.
  // The output's OWN size is passed in, because that copy is exactly what is about to be
  // added — a gate that weighed only what already existed let one build carry a site to
  // nearly twice its quota. Its own catch so the record says WHY — "over disk quota" is
  // something a museum can act on, where the catch-all's "build error" would send someone
  // to read a log that ends in a successful build.
  try {
    await assertWithinQuota(manifest, `promoting a build of '${slug}'`, await treeSizeMb(outputDir));
  } catch (error) {
    await log.append(`\n# refused: ${error instanceof Error ? error.message : String(error)}\n`);
    return failed('over disk quota');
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
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      timeoutMs,
      label: 'build step',
      onStdout: onOutput,
      onStderr: onOutput,
    },
    policy,
  );
}

/**
 * WHERE THE BUILD OUTPUT ACTUALLY IS — proved with lstat and realpath, never spelled.
 *
 * `confinedPath(workspace, spec.output)` answers a question about a STRING: it says the
 * name does not climb out of the workspace. It says nothing about what stands there, and an
 * agent turn writes this directory. `ln -s / dist` is a build that "succeeds", produces a
 * directory the lexical check approves of, and hands the promote layer the root of the
 * filesystem to copy into a release store a web server then serves. Verified end to end
 * before this function existed: a file outside the workspace was read back through the
 * served link.
 *
 * So two questions, both of them about the tree:
 *
 *   - IS THE OUTPUT DIRECTORY ITSELF A LINK? `promoteRelease` refuses a symlinked ENTRY it
 *     walks over, but it never lstat'd the root it was handed — the one path in the whole
 *     copy that was taken on trust.
 *   - DOES ITS REALPATH STAY INSIDE THE WORKSPACE? That catches the same trick one level up
 *     (`dist/` real, `dist/../..` reached through a symlinked ancestor), and it is
 *     `confinedRealPath` — the helper that already exists for exactly this, rather than a
 *     second implementation of it here.
 *
 * Returns a REASON rather than throwing, because every other way a build can fail on this
 * path becomes a terminal record with a sentence in it, and a refusal that arrived as a
 * generic 'build error' would send a museum to read a log that ends in a successful build.
 */
function resolveOutputDir(
  workspace: string,
  output: string,
): { path?: string; error?: string; reason?: string } {
  const parsedOutput = buildOutputSchema.safeParse(output);
  if (!parsedOutput.success) {
    return {
      error: `'${output}' is not a permitted build output directory (${parsedOutput.error.issues[0]?.message ?? 'invalid path'}).`,
      reason: `build output '${output}' is not permitted`,
    };
  }
  const lexical = confinedPath(workspace, output);
  let info;
  try {
    info = lstatSync(lexical);
  } catch {
    return {
      error: `the build produced no '${output}' directory in the workspace`,
      reason: `build produced no ${output}/ directory`,
    };
  }
  if (info.isSymbolicLink()) {
    return {
      error:
        `'${output}' is a SYMBOLIC LINK, not a directory. A build output is copied into an ` +
        `immutable release store that a web server reads; a link here would decide which ` +
        `tree gets copied and served, and this daemon does not follow one. Have the build ` +
        `write the directory itself.`,
      reason: `build output '${output}' is a symbolic link`,
    };
  }
  if (!info.isDirectory()) {
    return {
      error: `'${output}' is not a directory.`,
      reason: `build output '${output}' is not a directory`,
    };
  }
  try {
    return { path: confinedRealPath(workspace, output) };
  } catch (error) {
    return {
      error:
        `'${output}' resolves outside the workspace (${(error as Error).message}). Only what ` +
        `the build wrote inside its own workspace may be promoted.`,
      reason: `build output '${output}' resolves outside the workspace`,
    };
  }
}

/**
 * Stamps the terminal outcome onto the build record and persists it, awaited before the lock is
 * released. The records directory is asked for again: a build may have moved `.builder` away
 * (a rename its own workspace allows), and its end is recorded all the same — in a directory this
 * daemon makes, never in one the build planted (`shared_tree` refuses that).
 */
async function finish(slug: string, record: BuildStatus, result: BuildResult): Promise<void> {
  Object.assign(record, result, { finished_at: new Date().toISOString() });
  await mkdirPrivate(config.SITES_ROOT, underSitesRoot(buildsDir(slug)), { existingLevels: 1 });
  await writeRecord(slug, record);
}

async function writeRecord(slug: string, record: BuildStatus): Promise<void> {
  // ATOMIC, and 0600. The record is polled by the UI while the build settles, so a
  // truncate-then-write through one descriptor is a window in which `getBuild` reads an
  // empty file and the route above answers "no build '<id>'" for a build that exists — and
  // a death inside that window leaves the emptiness for good. The tmp sibling is not the
  // plant a path-based one would be: `writeFilePrivateAtomic` writes it through the same
  // O_NOFOLLOW/hard-link/owner door and renames the daemon's OWN inode over the target.
  await writeFilePrivateAtomic(
    config.SITES_ROOT,
    underSitesRoot(recordPath(slug, record.id)),
    JSON.stringify(record, null, 2) + '\n',
  );
}

/*
 * THE READ DOORS, THROUGH THE SAME O_NOFOLLOW WRITER MODULE — because this was the half the
 * first repair left open.
 *
 * `recordPath`/`logPath` are LEXICAL (`confinedPath`), and `.builder/` sits inside a
 * workspace the agent may write. A turn that replaced `.builder` and dropped
 * `<id>.log -> <the instance .env>` had this daemon open it AS ITSELF and `handleGetBuild`
 * return the bytes as `{...record, log}` — measured, on this package's own fixture: the
 * daemon's SERVICE_TOKEN served over the API as a build log. `readFilePrivate` walks every
 * component `O_NOFOLLOW`, refuses a second name on the inode, and refuses an inode the
 * daemon does not own (an agent-authored record is not this daemon's word about a build).
 *
 * AN ABSENT FILE IS `null`; A PLANTED ONE THROWS. Folding a refusal into the same `null` an
 * unknown id gets would answer an incident with a 404 — the leak would be closed and nobody
 * would ever hear about it.
 */

/** The answer for a record that says 'running' and that no build of this process stands behind. */
const DEAD_BUILD: Pick<BuildStatus, 'outcome' | 'error'> = Object.freeze({
  outcome: 'failed',
  error: 'the build was interrupted, or its result could not be recorded',
});

/** A specific build's status record. */
export async function getBuild(slug: string, id: string): Promise<BuildStatus | null> {
  const path = pathForCallerId(() => recordPath(slug, id));
  if (path === null) return null;
  // Asked BEFORE the read: a build that ends in between has already written its record.
  const live = liveBuilds.has(id);
  const text = await readFilePrivate(config.SITES_ROOT, underSitesRoot(path));
  if (text === null) return null;
  try {
    const record = JSON.parse(text) as BuildStatus;
    return record.outcome === 'running' && !live ? { ...record, ...DEAD_BUILD } : record;
  } catch {
    return null;
  }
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
export async function latestBuild(slug: string): Promise<BuildStatus | null> {
  const names = await readdirShared(config.SITES_ROOT, underSitesRoot(buildsDir(slug)));
  if (names === null) return null;
  const files = names.filter(f => f.endsWith('.json'));
  if (files.length === 0) return null;
  files.sort();
  return getBuild(slug, files[files.length - 1].slice(0, -'.json'.length));
}

export type { BuildSpec };
