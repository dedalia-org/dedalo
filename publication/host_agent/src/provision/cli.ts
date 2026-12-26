/**
 * provision — the root-run CLI for ONE publication-host agent instance:
 *
 *   bun run src/provision/cli.ts render <instance> [--declaration <file>]   print the artifacts
 *   bun run src/provision/cli.ts check  <instance> [--declaration <file>]   dry run (root)
 *   bun run src/provision/cli.ts apply  <instance> [--declaration <file>]   converge (root)
 *   bun run src/provision/cli.ts uninstall <instance>                       take the instance away again (root, a terminal; uninstall.ts)
 *   <bun> src/provision/cli.ts init <instance> …   the guided install (init/run.ts), started ONLY
 *                                                  through deploy/install.sh (spec §1.1)
 *
 * THE INSTANCE LOCK (spec S12, Q2): `apply` holds `<INIT_BASE>/<instance>/init.lock` EXCLUSIVE
 * and `check` SHARED, taken before the declaration is read and held to the end — a hand-run
 * apply never interleaves with init (which holds it exclusive and passes its handle in as
 * `lockHeld`), and a check during an apply or init answers EXIT.BUSY (5), never DRIFT/REFUSED.
 *
 * The declaration defaults to /etc/dedalo_publication_host/<instance>.json. `check` and `apply`
 * refuse a declaration (and a sibling declaration) a non-root principal could edit or replace —
 * see declarationTrustProblems. Exit codes and
 * the secret guard are copied from publication/site_builder/src/provision/cli.ts (EXIT,
 * secretShapedAssignment incl. its placeholder exemption, guarded sinks); the fleet, adopt
 * and remove verbs are not (`uninstall` is this package's own).
 *
 * `apply` CONVERGES IN ONE RUN, in this order:
 *   1. the plan's FILESYSTEM actions (directories, marker, the token — minted here on a first
 *      run — every rendered artifact, sudoers through visudo, and the audit trail's
 *      append-only seal, last);
 *   2. the mTLS material (tls.ts) into the directories step 1 guaranteed, BEFORE any unit
 *      starts: the agent refuses to boot a TLS listener without it;
 *   3. when step 1 minted the token the fingerprint moved: re-plan with the new facts and write
 *      only the filesystem actions that moved (the engine fragment);
 *   4. step 1's SERVICE tail (daemon-reload → enable → start → restart), whose effects are the
 *      writes of step 1, plus a restart of a RUNNING agent when step 2 reissued the CA or the
 *      server certificate (tlsRestart: the agent loads TLS once, at boot).
 * What the run will owe a service (restart_owed.ts) and what it may have to retire one day (retire.ts)
 * are recorded on the host before step 1's first file — on a first run, as soon as the instance's
 * directory exists — and settled after step 4: a run stopped in between leaves them to the next one.
 * A second `apply` is then a no-op and `check` is clean. `check` reports the same, writing
 * nothing: TLS issues in memory to learn what it WOULD write. Reads no environment variable
 * (the process environment is src/config.ts's alone). The host doors are used with their
 * production trust root ('/').
 */
import { lstatSync, readdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { provisionExec } from '../exec';
import type { ProvisionIo } from './apply';
import { apply, clearOwedRestarts, hostIo, lockHostProvision, observeHost, recordOwedRestarts, recordProvisioning, writeAtomic } from './apply';
import type { ProvisionExec } from './exec_contract';
import { flockIo } from './flock';
import { KEPT_UNINSTALL_VERB, STAGE_DIR_NAME } from './init/constants';
import { apacheReferencesOnly, bareWord, CREDENTIAL_NAME, credentialArgument, credentialComparisons, credentialDirective, QUOTED_HEADER, variablesOnly } from './init/report';
import { runInit } from './init/run';
import type { AgentLayout } from './layout';
import { DEFAULT_PATHS, FAPOLICYD_CLI, INSTANCE_PATTERN, PUBHOST_GROUP } from './layout';
import type { LockHandle, LockMode } from './lock';
import { acquireInstanceLockSync, describeHolder, INIT_BASE, LockBusy, type LockIo, LockRefused } from './lock';
import type { Action, EntryType, HostState, PathFacts } from './plan';
import { ancestorsBelow, describe, isFilesystemAction, PlanRefused, plan, planReport, renderAll, trustProblem } from './plan';
import { renderFacts, TOKEN_PLACEHOLDER } from './render/engine_fragment';
import { owedUnits, restartOwedPath } from './restart_owed';
import { DeclarationError, parseDeclaration } from './schema';
import type { Sibling, SiblingIds } from './siblings';
import { anySiblingHomeBound, siblingRefusals } from './siblings';
import type { TlsIo } from './tls';
import { ensureTls } from './tls';
import { runUninstall } from './uninstall';

export const EXIT = Object.freeze({
  /** Did what was asked, or there was nothing to do. */
  OK: 0,
  /**
   * `check --exit-code` only: the host does not match its declaration. Nothing was written.
   * A plain `check` reports drift with 0 (like `git diff` / `terraform plan`): changes to
   * make are its normal answer, and `bun run` prints "error: … exited with code 1" for any
   * non-zero exit — an operator's first check must not read as a failure.
   */
  DRIFT: 1,
  /** The command line is not a command. */
  USAGE: 2,
  /** The declaration or the host was refused (malformed, foreign file, hand edit, missing account, untrusted code, secret-shaped output). */
  REFUSED: 3,
  /** The work was attempted and failed; the report names the action. */
  FAILED: 4,
  /**
   * `check` only: an exclusive holder of the instance lock (init or apply) outlasted the 5 s
   * shared wait; nothing was checked. A monitor reads it as "unknown", never as an alert (spec S12).
   */
  BUSY: 5,
  /**
   * `init` only: the operator pressed Ctrl-C at a question (init/tty.ts Interrupted). The run stopped
   * there — nothing changed after that point. 128 + SIGINT: what a shell reports for an interrupted command.
   */
  INTERRUPTED: 130,
});
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export const VERBS = ['render', 'check', 'apply'] as const;
export type Verb = (typeof VERBS)[number];
/** The guided install: its own argv grammar (init/args.ts), dispatched to init/run.ts runInit. */
export const INIT_VERB = 'init';
/** Takes an instance away again (uninstall.ts): it asks at the terminal, so it is dispatched apart too. */
export const UNINSTALL_VERB = KEPT_UNINSTALL_VERB;

/* ── the secret guard ─────────────────────────────────────────────────────────────── */

// SEC7-198: init/report.ts's own pattern, never a second copy.
export const CREDENTIAL_NAME_PATTERN = CREDENTIAL_NAME;
const MIN_SECRET_LENGTH = 8;

/**
 * The KEY of a credential-shaped assignment anywhere in `line`, or null. Allowed: a path
 * value (`TLS_KEY_FILE="/etc/…"`), a value with whitespace, a value shorter than 8, and the
 * engine fragment's TOKEN_PLACEHOLDER (an impossible value, greppable on purpose).
 *
 * `names`: the instance and the accounts the declaration names. Their words say nothing about a value:
 * `compass_museum_agent:dedalo_pubhost` is an owner and a group (RDA-452: that line stopped an apply half
 * way, naming a credential that was none). The rest of the key is still judged (`compass_museum_token`).
 */
export function secretShapedAssignment(line: string, names: Iterable<string> = []): string | null {
  // Overlapping (a zero-width match at each word start): `Environment=SECRET=v` is also read at SECRET.
  // SEC7-198: also catch ':' assignments and any-scheme ://token@host userinfo.
  const assignments = /\b(?=([A-Za-z_][A-Za-z0-9_]*)\s*[=:]\s*(?:"((?:\\.|[^"\\\r\n])*)"|(\S+)))/g;
  for (const match of line.matchAll(assignments)) {
    const key = match[1] ?? '';
    if (!CREDENTIAL_NAME_PATTERN.test(without(key, names))) continue;
    const val = match[2] ?? match[3] ?? '';
    if ((key === 'LoadCredential' || key === 'LoadCredentialEncrypted') && /^[A-Za-z0-9._-]+:\//.test(val)) {
      continue;
    }
    if (secretValue(val)) return key;
  }
  const directive = secretShapedDirective(line, names);
  if (directive !== null) return directive;
  for (const match of line.matchAll(/[A-Za-z][A-Za-z0-9+.-]*:\/\/([^\s/@]+)@/g)) {
    const userinfo = match[1] ?? '';
    const token = userinfo.includes(':') ? userinfo.slice(userinfo.indexOf(':') + 1) : userinfo;
    if (secretValue(token)) return 'URL_USERINFO';
  }
  return null;
}

function without(key: string, names: Iterable<string>): string {
  return [...names].reduce((rest, name) => rest.replaceAll(name, ''), key);
}

/** A value the guard refuses: 8+ characters, no whitespace, not a path, not the fragment's placeholder. */
function secretValue(raw: string): boolean {
  const value = raw.trim().replace(/;$/, '');
  if (value.length < MIN_SECRET_LENGTH) return false;
  if (/\s/.test(value)) return false;
  if (apacheReferencesOnly(value.replace(/["'>\],)]+$/, ''))) return false; // `E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]` forwards a header (RDA-1585)
  if (value === TOKEN_PLACEHOLDER) return false; // the fragment's impossible sentinel, greppable on purpose
  return !value.startsWith('/');
}

/** A header that carries a credential: Authorization, Cookie, or a credential-shaped name. */
const CREDENTIAL_HEADER_PATTERN = /^(Proxy-)?Authorization$|^(Set-)?Cookie$|KEY|TOKEN|SECRET|PASSWORD/i;
/**
 * A directive's value the guard refuses: secretValue after its quotes and an HTTP auth scheme
 * (`"Bearer <token>"` — the scheme's blank must not hide the token) are stripped. A bare variable
 * reference (`$http_authorization`, `${dbpass}`) is a NAME, not a value: forwarding a header is
 * not printing a credential.
 */
function secretDirectiveValue(raw: string): boolean {
  const value = raw
    .replace(/;$/, '')
    .replace(/^["']|["']$/g, '')
    .replace(/^(?:Bearer|Basic|Token|Digest|Negotiate)\s+/i, '');
  if (/^\$\{?[a-z_][a-z0-9_]*\}?$/.test(value)) return false;
  return secretValue(value);
}

/** A credential that is part of ONE quoted argument (RDA-1551): `"Authorization: Basic v"`, or a word of secure_link_md5's expression. */
function secretInsideQuotes(line: string, names: Iterable<string>): string | null {
  for (const match of line.matchAll(QUOTED_HEADER)) {
    const name = match[2] ?? '';
    if (CREDENTIAL_HEADER_PATTERN.test(without(name, names)) && secretDirectiveValue(match[4] ?? '')) return name;
  }
  const hashed = /\bsecure_link_md5\s+([^;]+)/.exec(line)?.[1] ?? '';
  return hashed.split(/[\s"']+/).some(word => !variablesOnly(word) && secretValue(word)) ? 'secure_link_md5' : null;
}

/**
 * THE DIRECTIVE SHAPES (RCY-371/RCZ-191 class, the guard's half of init/report.ts redactLine): a
 * credential written as a web-server or unit directive, not as `NAME=value` — `SetEnv NAME value`,
 * every `*_param NAME value;` (fastcgi_/uwsgi_/scgi_param), `env[NAME] = value`,
 * a value a credential-shaped name is compared with in a condition (report.ts credentialComparisons),
 * `*_set_header|RequestHeader|Header … <header> value` (`\b` before the WHOLE directive:
 * `grpc_set_header` has none before `header`), `AuthLDAPBindPassword value`, ANY
 * `<directive> <credential NAME or $var> <value>` (Apache `Define`, nginx `set`), and a URL's
 * `//user:password@`. The name must be credential-shaped and the value pass secretValue, so
 * init's prose and redacted lines (`***`, 3 characters) are never refused.
 */
function secretShapedDirective(line: string, names: Iterable<string>): string | null {
  const shapes: readonly { readonly pattern: RegExp; readonly named: (name: string) => boolean }[] = [
    { pattern: /\b(?:SetEnv|[a-z][a-z0-9]*_param)\s+(["']?[A-Za-z_][A-Za-z0-9_]*["']?)\s+("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\S+)/gi, named: n => CREDENTIAL_NAME_PATTERN.test(n) },
    { pattern: /\benv\[([^\]\r\n]*)\]\s*=\s*("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\S+)/gi, named: n => CREDENTIAL_NAME_PATTERN.test(n) },
    {
      pattern: /\b(?:[a-z][a-z0-9]*_set_header|RequestHeader|Header)\s+(?:(?:set|append|add|merge|setifempty|always|onsuccess)\s+)*(["']?[A-Za-z0-9_-]+["']?)\s+("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\S+)/gi,
      named: n => CREDENTIAL_HEADER_PATTERN.test(n),
    },
    // Its second word is the credential (RDA-1551).
    { pattern: /\b(AuthBasicFake)\s+\S+\s+(\S+)/g, named: () => true },
    { pattern: /\bphp_(?:admin_)?(?:value|flag)(?:\[|\s+)([^\]\s]+)(?:\]\s*=)?\s+("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\S+)/gi, named: n => CREDENTIAL_NAME_PATTERN.test(n) },
    { pattern: /(?:^|[\s+\-])([A-Z][A-Za-z0-9]*)\s+("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\S+)/g, named: credentialDirective },
    // nginx's own (`secure_link_secret v;`): only as a statement, its `;` there — init's prose names such words too.
    { pattern: /(?:^|[\s;{+\-])([a-z][a-z0-9_]*)\s+("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s;]+)\s*;/g, named: credentialDirective },
    // THE CLASS: any directive, its second word a credential NAME or $var (overlapping: every word
    // start). credentialArgument is report.ts's own — ONE name test for both doors, never two copies.
    { pattern: /(?<=^|[\s;{+\-])(?=[A-Za-z_][A-Za-z0-9_]*\s+(\S+)\s+("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s;]+))/g, named: credentialArgument },
    // URL userinfo: `scheme://user:password@host` (ProxyPass / proxy_pass targets, clone URLs).
    { pattern: /\/\/([^\s/@:]*):([^\s/@]+)@/g, named: () => true },
  ];
  const quoted = secretInsideQuotes(line, names);
  if (quoted !== null) return quoted;
  for (const { pattern, named } of shapes) {
    for (const match of line.matchAll(pattern)) {
      const name = bareWord(match[1] ?? '');
      if (named(without(name, names)) && secretDirectiveValue(match[2] ?? '')) return name === '' ? 'URL userinfo' : name;
    }
  }
  return credentialComparisons(line).find(({ name, value }) => CREDENTIAL_NAME_PATTERN.test(without(name, names)) && secretDirectiveValue(value))?.name ?? null;
}

export class SecretOutputRefused extends Error {
  constructor(readonly key: string) {
    super(
      `provision: refusing to print a line that assigns '${key}' a value — the provisioner names ` +
        'credential FILES, never credential VALUES. Nothing further was printed.',
    );
    this.name = 'SecretOutputRefused';
  }
}

/** The accounts and groups `layout` declares (secretShapedAssignment's `names`; init's guard takes them too, RDA-798). */
export function accountNames({ identity, v1 }: AgentLayout): string[] {
  return [identity.agentUser, identity.v2User, identity.v2Group, identity.engineGroup, v1?.user].filter(name => typeof name === 'string');
}

/** Every printed line passes here (init's report and pairing output too, spec §1.2). `names` may grow as the run learns them. */
export function guarded(sink: (line: string) => void, names?: ReadonlySet<string>): (line: string) => void {
  return (line: string): void => {
    const key = secretShapedAssignment(line, names);
    if (key !== null) throw new SecretOutputRefused(key);
    sink(line);
  };
}

/* ── arguments ────────────────────────────────────────────────────────────────────── */

export interface ProvisionArgs {
  readonly verb: Verb;
  readonly instance: string;
  readonly declaration: string | null;
  /** `check --exit-code`: answer drift with EXIT.DRIFT instead of OK (for scripts). */
  readonly exitCode: boolean;
}

export function usageLines(): string[] {
  return [
    'usage: bun run src/provision/cli.ts <render|check|apply> <instance> [--declaration <file>] [--exit-code]',
    `  the declaration defaults to ${DEFAULT_PATHS.configBase}/<instance>.json`,
    `       <bun> src/provision/cli.ts ${INIT_VERB} <instance> [...]   the guided install — start it with deploy/install.sh`,
    `       bun run src/provision/cli.ts ${UNINSTALL_VERB} <instance>   takes the instance away again: lists it, then asks`,
    '  exit: 0 ok (check: also when it lists changes) · 1 drift (check --exit-code) · 2 usage · 3 refused · 4 failed' +
      ' · 5 busy (check: init or apply holds the instance)',
  ];
}

export function parseArgs(argv: readonly string[]): ProvisionArgs | { readonly error: string } {
  const positional: string[] = [];
  let declaration: string | null = null;
  let exitCode = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--exit-code') {
      if (exitCode) return { error: '--exit-code given twice' };
      exitCode = true;
      continue;
    }
    if (arg === '--declaration') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) return { error: '--declaration needs a file path' };
      if (declaration !== null) return { error: '--declaration given twice' };
      declaration = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('-')) return { error: `unknown flag '${arg}'` };
    positional.push(arg);
  }
  const [verb, instance, ...rest] = positional;
  if (verb === undefined) return { error: 'no verb' };
  if (verb === INIT_VERB) return { error: `'${INIT_VERB}' has its own command line: init/run.ts runInit (start it with deploy/install.sh)` };
  if (verb === UNINSTALL_VERB) return { error: `'${UNINSTALL_VERB}' asks at the terminal: uninstall.ts runUninstall` };
  if (!(VERBS as readonly string[]).includes(verb)) return { error: `unknown verb '${verb}'` };
  if (instance === undefined) return { error: 'no instance' };
  if (!INSTANCE_PATTERN.test(instance)) return { error: `instance '${instance}' must match ${INSTANCE_PATTERN.source}` };
  if (rest.length > 0) return { error: `unexpected argument '${rest[0]}'` };
  if (exitCode && verb !== 'check') return { error: '--exit-code applies to check only' };
  return { verb: verb as Verb, instance, declaration, exitCode };
}

/* ── the injected world ───────────────────────────────────────────────────────────── */

export interface ProvisionDeps {
  readDeclaration(path: string): string | null;
  /** The `*.json` regular files and symlinks directly in a directory (the other declarations), sorted. */
  listDeclarations(dir: string): string[];
  /** The canonical path (realpath), or the path itself when it does not resolve. */
  canonical(path: string): string;
  /**
   * lstat facts of one path, never following a link (null: absent or not inspectable). The
   * declaration trust law walks a path and its ancestors through this door.
   */
  lstat(path: string): PathFacts | null;
  /** lstat regular file, never following a link: picks the web server's configtest binary. */
  isRealFile(path: string): boolean;
  isRoot(): boolean;
  /**
   * The host as plan() judges it. `siblings` (the other declarations, parsed) let the plan write
   * identities.json and sweep squatted contributions (nginx `conf_d`, spec §5.9); without them
   * those items are not planned and planReport says so.
   */
  observeHost(layout: AgentLayout, siblings?: readonly Sibling[]): HostState;
  io(): ProvisionIo;
  /** A root-only file's text, or null (absent or unreadable): the service token, the TLS material. */
  readRootFile(path: string): string | null;
  now(): Date;
  /**
   * The instance lock (spec S12): `ex` for apply, `sh` for check; throws LockBusy after its wait
   * (5 s) and LockRefused when the lock directories are not root's. Production:
   * lock.ts acquireInstanceLockSync(instance, mode, {base: INIT_BASE, io: flockIo()}).
   */
  lock(instance: string, mode: LockMode, verb: string): LockHandle;
  /**
   * RCY-271: the host's group and account ids, so the sibling judgment (siblings.ts) compares
   * groups BY gid — a principal's primary group has no name in any declaration. REQUIRED (second
   * review of C7b, S2): an optional member let hostDeps drop it and the judgment fall back to names
   * with every gate green; now omitting it is a tsc error. hostDeps answers the host's ids; a
   * harness without a host says so explicitly with null (declared group NAMES only).
   */
  hostIds(): SiblingIds | null;
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function entryType(stats: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }): EntryType {
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isDirectory()) return 'dir';
  if (stats.isFile()) return 'file';
  return 'other';
}

function lstatFacts(path: string): PathFacts | null {
  try {
    const stats = lstatSync(path);
    return { type: entryType(stats), uid: stats.uid, gid: stats.gid, mode: stats.mode & 0o7777 };
  } catch {
    return null;
  }
}

/** `lockIo`: flock(2) and the lock files' own doors (a gate records them; the instance lock's place and mode are fixed here). */
export function hostDeps(lockIo: LockIo = flockIo()): ProvisionDeps {
  return {
    readDeclaration: readOrNull,
    listDeclarations: dir => {
      try {
        return readdirSync(dir, { withFileTypes: true })
          // Symlinks too: siblingProblems refuses them (a link is a declaration we will not follow).
          .filter(entry => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.json'))
          .map(entry => join(dir, entry.name))
          .sort();
      } catch {
        return [];
      }
    },
    canonical: path => {
      try {
        return realpathSync(path);
      } catch {
        return resolve(path);
      }
    },
    lstat: lstatFacts,
    isRealFile: path => {
      try {
        return lstatSync(path).isFile();
      } catch {
        return false;
      }
    },
    isRoot: () => process.geteuid?.() === 0,
    observeHost: (layout, siblings) => observeHost(layout, undefined, siblings === undefined ? {} : { siblings }),
    io: () => hostIo(),
    readRootFile: readOrNull,
    now: () => new Date(),
    lock: (instance, mode, verb) => acquireInstanceLockSync(instance, mode, { base: INIT_BASE, io: lockIo, verb }),
    hostIds: () => hostSiblingIds(provisionExec()),
  };
}

/** The sibling judgment's ids from the provisioner's own lookups (`getent group`, `id -g`/`id -G`). */
export function hostSiblingIds(exec: Pick<ProvisionExec, 'groupId' | 'userGroups'>): SiblingIds {
  return { groupId: name => exec.groupId(name), userGroups: user => exec.userGroups(user) };
}

/* ── the declaration trust law ────────────────────────────────────────────────────── */

/**
 * Root ACTS on a declaration: it chooses the accounts the sudoers/polkit grants name, the units,
 * the paths root writes. Whoever can edit it — or replace it, or a directory above it — can make
 * the next `apply` grant root-reachable permissions to an account of their choice. So `check`
 * and `apply` only read a declaration that is a REGULAR file (lstat: never a symlink, which can
 * be repointed after this check), owned by uid 0 and not group/world-writable, under real
 * directories with the same property up to and including '/'. The ownership/mode test is
 * plan.ts's trustProblem and the walk is its ancestorsBelow — ONE trust law for the pinned code
 * and the declaration. uid 0 only: the host's user table is not consulted before the
 * declaration is trusted. `render` is exempt: it needs no root, writes nothing, grants nothing
 * (an operator drafts and reviews a declaration from anywhere before installing it).
 */
export const DECLARATION_TRUST_ROOT = '/';

/**
 * Refusal lines for one declaration path (`what` names it in each line). `judged` carries the
 * directories already judged, so several declarations under one config base name a bad
 * directory once. An empty list: trusted.
 */
export function declarationTrustProblems(
  path: string,
  what: string,
  lstat: (path: string) => PathFacts | null,
  judged: Set<string> = new Set(),
): string[] {
  const fix = (target: string): string =>
    `fix: chown root:root '${target}' && chmod go-w '${target}', and keep declarations in ${DEFAULT_PATHS.configBase}/`;
  const problems: string[] = [];
  const leaf = lstat(path);
  if (leaf === null) return [`${what} '${path}' does not exist or cannot be inspected`];
  if (leaf.type === 'symlink') {
    problems.push(
      `${what} '${path}' is a symlink — a link can be repointed after this check; replace it with the file itself ` +
        `(owned by root, not group- or world-writable) in ${DEFAULT_PATHS.configBase}/`,
    );
  } else if (leaf.type !== 'file') {
    problems.push(`${what} '${path}' is a ${leaf.type}, not a regular file`);
  } else {
    const problem = trustProblem(leaf, 0);
    if (problem) {
      problems.push(
        `${what} '${path}' is ${problem} — whoever can edit it chooses whom the next apply grants root-reachable ` +
          `permissions; ${fix(path)}`,
      );
    }
  }
  problems.push(...directoryTrustProblems(path, what, lstat, judged, false));
  return problems;
}

/**
 * The directories above `path` (and `path` itself when `inclusive`), '/' included: each a real
 * directory owned by uid 0, not group/world-writable. An absent directory is skipped (its
 * existing parent is judged); an absent ANCESTOR of an existing leaf cannot happen, so a leaf
 * check always reaches here with every ancestor observable or refused.
 */
function directoryTrustProblems(
  path: string,
  what: string,
  lstat: (path: string) => PathFacts | null,
  judged: Set<string>,
  inclusive: boolean,
): string[] {
  const problems: string[] = [];
  const chain = [DECLARATION_TRUST_ROOT, ...ancestorsBelow(path, DECLARATION_TRUST_ROOT), ...(inclusive ? [path] : [])];
  for (const dir of chain) {
    if (judged.has(dir)) continue;
    judged.add(dir);
    const facts = lstat(dir);
    if (facts === null) continue;
    if (facts.type !== 'dir') {
      problems.push(
        `'${dir}' (above ${what} '${path}') is a ${facts.type}, not a real directory — keep declarations in ` +
          `${DEFAULT_PATHS.configBase}/ under real, root-owned directories`,
      );
      continue;
    }
    const problem = trustProblem(facts, 0);
    if (problem) {
      problems.push(
        `'${dir}' (above ${what} '${path}') is ${problem} — a non-root principal could replace or remove the ` +
          `declarations below it; fix: chown root:root '${dir}' && chmod go-w '${dir}'`,
      );
    }
  }
  return problems;
}

/**
 * Every other declaration in the config base, judged against this one. A sibling that does
 * not parse is a refusal too: isolation that cannot be checked is not assumed. Exported for
 * init (spec §2.2), which judges its final declaration the same way before writing it.
 */
export function siblingProblems(layout: AgentLayout, source: string, deps: ProvisionDeps, judged: Set<string>): string[] {
  const { problems } = readSiblings(layout, source, deps, judged);
  return problems;
}

/** siblingProblems' walk, also returning the siblings it parsed (the host-wide ProtectHome fact needs them). */
function readSiblings(
  layout: AgentLayout,
  source: string,
  deps: ProvisionDeps,
  judged: Set<string>,
): { problems: string[]; siblings: Sibling[] } {
  const { problems, siblings } = trustedSiblings(layout, source, deps, judged);
  return { problems: [...problems, ...siblingRefusals(layout, siblings, deps.hostIds())], siblings };
}

/** Every other declaration of the config base, trusted and parsed; `problems` names each that is not. Nothing is compared. */
export function trustedSiblings(
  layout: AgentLayout,
  source: string,
  deps: Pick<ProvisionDeps, 'canonical' | 'lstat' | 'listDeclarations' | 'readDeclaration'>,
  judged: Set<string>,
): { problems: string[]; siblings: Sibling[] } {
  // Compared canonically: `--declaration ./x.json`, a doubled '/' or a symlinked config base
  // still names this instance's own file, never a sibling.
  const own = new Set([source, join(layout.configBase, `${layout.instance}.json`)].map(path => deps.canonical(path)));
  // The config base itself and every directory above it, also when it holds no sibling: whoever
  // can write there can REMOVE a sibling and so hide the clash this check exists to find.
  const problems: string[] = directoryTrustProblems(
    layout.configBase,
    'the config base',
    path => deps.lstat(path),
    judged,
    true,
  );
  const siblings: Sibling[] = [];
  for (const path of deps.listDeclarations(layout.configBase)) {
    if (own.has(deps.canonical(path))) continue;
    // A sibling steers this isolation check: one a non-root principal can edit is untrusted input
    // (it could hide a clash, or invent one). Same law as the own declaration; never followed.
    const untrusted = declarationTrustProblems(path, 'sibling declaration', p => deps.lstat(p), judged);
    if (untrusted.length > 0) {
      problems.push(
        ...untrusted.map(line => `cannot check isolation against '${path}': ${line} — or move it out of ${layout.configBase}`),
      );
      continue;
    }
    const text = deps.readDeclaration(path);
    try {
      if (text === null) throw new Error('unreadable');
      siblings.push({ source: path, layout: parseDeclaration(JSON.parse(text), path).layout });
    } catch (error) {
      const why = error instanceof SyntaxError ? 'not JSON' : error instanceof Error ? error.message : String(error);
      problems.push(
        `cannot check isolation against '${path}' (${why.split('\n')[0]}) — fix it, or move it out of ${layout.configBase}`,
      );
    }
  }
  return { problems, siblings };
}

export interface RunOptions {
  readonly deps?: ProvisionDeps;
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
  /**
   * The instance lock the CALLER already holds exclusive (init's in-process apply, spec §2.2):
   * run() then takes none. A handle for another instance is a programming error and throws.
   */
  readonly lockHeld?: LockHandle;
  /**
   * What a run that converged with a line withheld (RDA-452) answers; default EXIT.REFUSED. Init says
   * EXIT.OK: a line that was not printed is no reason to take the code back (RDA-798).
   */
  readonly withheldExit?: ExitCode;
}

function octal(mode: number): string {
  return `0${mode.toString(8)}`;
}

/**
 * A reissued CA or server certificate reaches the running agent only through a restart: boot.ts
 * reads TLS_* once (readTlsMaterial), no hot reload. Without it the agent keeps serving the old
 * server certificate and trusting the old client CA — a rotated CA would leave a leaked engine
 * bundle valid, and a renewed leaf would still expire. `tail` is the plan's service tail: a unit it
 * already starts or restarts is not restarted twice; an inactive unit is left to its start. A
 * client-only reissue needs no restart (the agent trusts the CA, not the leaf).
 */
export function tlsRestart(
  layout: AgentLayout,
  host: HostState,
  issued: readonly string[],
  tail: readonly Action[],
): Action[] {
  if (!issued.some(piece => piece === 'ca' || piece === 'server')) return [];
  const unit = layout.agentUnitName;
  if (host.units.get(unit)?.active !== true) return [];
  if (tail.some(a => (a.op === 'start' || a.op === 'restart') && a.unit === unit)) return [];
  return [{ op: 'restart', unit }];
}

/**
 * The restarts this apply ends with, recorded on the host now (restart_owed.ts). `material` adds the agent's own when
 * a file it loads at start (never the engine's bundle) is about to be written under a running one; `settle` ends the debt once everything succeeded.
 */
function owedRestarts(layout: AgentLayout, host: HostState, io: ProvisionIo, actions: readonly Action[]): { readonly material: (path: string) => void; readonly settle: () => void } {
  const units = owedUnits(layout, actions);
  const agentRuns = host.units.get(layout.agentUnitName)?.active === true;
  let standing = recordOwedRestarts(layout, host, io, units) || host.contents.has(restartOwedPath(layout));
  return {
    material: path => {
      if (!agentRuns || path === layout.engineBundlePath || units.includes(layout.agentUnitName)) return;
      units.push(layout.agentUnitName);
      standing = recordOwedRestarts(layout, host, io, units) || standing;
    },
    settle: () => {
      if (standing) clearOwedRestarts(layout, io);
    },
  };
}

/**
 * TLS issuance's io: reads through the root-only reader, writes atomically through the plan's
 * own ProvisionIo with ids from the observed host. `io === null` (check): certificates are
 * issued in memory to learn WHAT would change, and nothing is written. `beforeWrite`: apply's record
 * of the restart new material obliges (restart_owed.ts), made before the material is.
 */
function tlsIo(deps: ProvisionDeps, io: ProvisionIo | null, host: HostState, beforeWrite: (path: string) => void = () => {}): TlsIo {
  const idOf = (ids: ReadonlyMap<string, number>, name: string, what: string): number => {
    const id = ids.get(name);
    if (id === undefined) throw new Error(`provision: ${what} '${name}' has no id on this host`);
    return id;
  };
  return {
    readFile: path => deps.readRootFile(path),
    writeFile(path, body, owner, group, mode) {
      if (io === null) return;
      beforeWrite(path);
      writeAtomic(io, path, body, mode, idOf(host.users, owner, 'user'), idOf(host.groups, group, 'group'));
    },
  };
}

/* ── run ──────────────────────────────────────────────────────────────────────────── */

export function run(argv: readonly string[], options: RunOptions = {}): number {
  const rawOut = options.out ?? ((line: string) => console.log(line));
  const rawErr = options.err ?? ((line: string) => console.error(line));
  const names = new Set<string>();
  const out = guarded(rawOut, names);
  const err = guarded(rawErr, names);
  const deps = options.deps ?? hostDeps();

  const args = parseArgs(argv);
  if ('error' in args) {
    rawErr(`provision: ${args.error}`);
    for (const line of usageLines()) rawErr(line);
    return EXIT.USAGE;
  }

  names.add(args.instance);
  const held = options.lockHeld;
  if (held !== undefined && (held.instance !== args.instance || held.mode !== 'ex')) {
    throw new Error(
      `provision: lockHeld names ${held.mode === 'ex' ? '' : 'a shared lock on '}instance '${String(held.instance)}', ` +
        `not an exclusive lock on '${args.instance}'`,
    );
  }
  let lock: LockHandle | null = null;
  try {
    // Resolved ONCE: the path judged below is the path read (a relative --declaration is the cwd's).
    const source = resolve(args.declaration ?? join(DEFAULT_PATHS.configBase, `${args.instance}.json`));
    // Directories judged by the declaration trust law, shared with the sibling pass below.
    const judged = new Set<string>();
    if (args.verb !== 'render') {
      if (!deps.isRoot()) {
        err(`provision: '${args.verb}' reads root-only files and must run as root`);
        return EXIT.REFUSED;
      }
      // The instance lock BEFORE the declaration is read, held to the end (spec S12, Q2).
      if (held === undefined) {
        try {
          lock = deps.lock(args.instance, args.verb === 'apply' ? 'ex' : 'sh', args.verb);
        } catch (error) {
          if (!(error instanceof LockBusy)) throw error;
          const holder = describeHolder(error.holder);
          if (args.verb === 'check') {
            out(`provision: instance '${args.instance}' is being changed by ${holder}; not checked`);
            return EXIT.BUSY;
          }
          err(`provision: instance '${args.instance}' is locked by ${holder}; wait or check that process`);
          return EXIT.REFUSED;
        }
      }
      // Judged BEFORE it is read: root never parses a declaration a non-root principal can steer.
      const untrusted = declarationTrustProblems(source, 'the declaration', path => deps.lstat(path), judged);
      if (untrusted.length > 0) throw new PlanRefused(args.instance, untrusted);
    }
    const text = deps.readDeclaration(source);
    if (text === null) {
      err(`provision: no readable declaration at '${source}'`);
      return EXIT.REFUSED;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      err(`provision: '${source}' is not JSON`);
      return EXIT.REFUSED;
    }
    // fapolicyd's presence is a host fact of the layout (the instance's fapolicyd rule file).
    const fapolicyd = deps.isRealFile(FAPOLICYD_CLI);
    const { layout: layoutOf } = parseDeclaration(raw, source, { isRealFile: path => deps.isRealFile(path), fapolicyd });
    if (layoutOf.instance !== args.instance) {
      err(`provision: '${source}' declares instance '${layoutOf.instance}', not '${args.instance}'`);
      return EXIT.REFUSED;
    }

    for (const name of accountNames(layoutOf)) names.add(name);

    if (args.verb === 'render') {
      const renderedFacts = renderFacts(layoutOf, path => deps.readRootFile(path));
      for (const art of renderAll(layoutOf, renderedFacts)) {
        out(`=== ${art.path} (${art.kind}, ${art.owner}:${art.group} ${octal(art.mode)})`);
        for (const line of art.body.replace(/\n$/, '').split('\n')) out(line);
      }
      return EXIT.OK;
    }
    const facts = renderFacts(layoutOf, path => deps.readRootFile(path));

    // Several instances on one host: what this one may not share with the others (siblings.ts).
    const { problems: isolation, siblings } = readSiblings(layoutOf, source, deps, judged);
    if (isolation.length > 0) throw new PlanRefused(layoutOf.instance, isolation);
    // The host-wide ProtectHome= fact (spec S10): a home-bound sibling makes every agent unit read-only.
    const layout = anySiblingHomeBound(siblings)
      ? parseDeclaration(raw, source, { isRealFile: path => deps.isRealFile(path), anyHomeBound: true, fapolicyd }).layout
      : layoutOf;

    // apply: the HOST PROVISION lock around planning AND writing (spec S12 2), so two instances'
    // applies never see each other's half-created host-wide directories. Its ids come from a
    // first look at the host (the lock directory may not exist yet: lockHostProvision creates it).
    let hostLock: LockHandle | null = null;
    if (args.verb === 'apply') {
      const before = deps.observeHost(layout, siblings);
      hostLock = lockHostProvision(layout, deps.io(), {
        rootUid: before.users.get('root') ?? 0,
        rootGid: before.groups.get('root') ?? 0,
        pubhostGid: before.groups.get(PUBHOST_GROUP) ?? null,
      });
    }
    try {
      const host = deps.observeHost(layout, siblings);
      const actions = plan(layout, host, facts);
      // What check and apply report beside the actions (spec §5.9): facts are informational, drift
      // is what no action of this run can fix (the operator, or provision init, must).
      const report = planReport(layout, host);
      for (const line of report.facts) out(`fact: ${line}`);
      for (const line of report.drift) out(`drift: ${line}`);

      if (args.verb === 'check') {
        const tls = ensureTls(layout, tlsIo(deps, null, host), deps.now());
        const restart = tlsRestart(layout, host, tls.issued, actions.filter(a => !isFilesystemAction(a)));
        const would = [
          ...actions.map(action => `would: ${describe(action)}`),
          ...tls.issued.map(piece => `would: issue the ${piece} certificate (tls)`),
          ...restart.map(action => `would: ${describe(action)} (the reissued tls material)`),
        ];
        if (would.length === 0 && report.drift.length === 0) {
          out(`provision: instance '${layout.instance}' matches its declaration`);
          return EXIT.OK;
        }
        for (const line of would) out(line);
        if (would.length > 0) {
          out(
            `provision: ${would.length} action(s) would change instance '${layout.instance}' — ` +
              `run 'apply' to make them`,
          );
        }
        if (report.drift.length > 0) {
          out(`provision: ${report.drift.length} drift line(s) on instance '${layout.instance}' that apply cannot fix (see 'drift:' above)`);
        }
        return args.exitCode ? EXIT.DRIFT : EXIT.OK;
      }

      const io = deps.io();
      let written = 0;
      let withheld = false;
      const runActions = (list: readonly Action[]): boolean => {
        if (list.length === 0) return true;
        const report = apply(list, io);
        for (const outcome of report.outcomes) {
          const line = `[${outcome.status}] ${describe(outcome.action)}`;
          try {
            if (outcome.status === 'failed') err(`${line}: ${outcome.detail}`);
            else out(line);
          } catch (error) {
            // The action ran: a line that may not be printed never skips the phases after it (RDA-452).
            if (!(error instanceof SecretOutputRefused)) throw error;
            withheld = true;
            rawErr(`[${outcome.status}] ${outcome.action.op} — its line is withheld: it assigns '${error.key}' a value`);
          }
        }
        written += report.written.length;
        return report.ok;
      };
      const failed = (): number => {
        err(`provision: apply FAILED for instance '${layout.instance}'; later actions were not run`);
        return EXIT.FAILED;
      };

      // 0. What this run will owe and may retire, on the host BEFORE the files that oblige it — a first run makes its directory first.
      const files = actions.filter(isFilesystemAction);
      const home = 1 + files.findIndex(action => action.op === 'mkdir' && action.path === layout.instanceDir);
      if (!runActions(files.slice(0, home))) return failed();
      const debt = owedRestarts(layout, host, io, actions);
      recordProvisioning(host, io, actions);

      // 1. The filesystem (the token is minted here on a first run).
      if (!runActions(files.slice(home))) return failed();

      // 2. The mTLS material, before any unit starts.
      const tls = ensureTls(layout, tlsIo(deps, io, host, debt.material), deps.now());
      if (tls.applicable) {
        out(`tls: issued [${tls.issued.join(', ') || 'nothing'}]; CA sha256 ${tls.caFingerprint}`);
        if (tls.engineBundleChanged) {
          out(
            `tls: THE ENGINE BUNDLE CHANGED — carry ${layout.engineBundlePath} to the work host (0600, the engine's ` +
              `user) and point the engine at it; the engine presents the old client certificate until then`,
          );
          if (!tls.issued.includes('ca')) {
            out(
              `tls: the OLD client certificate STAYS VALID until its notAfter — the agent trusts the CA, not one ` +
                `leaf. To revoke a leaked bundle, rotate the CA: remove ${layout.tls?.caCert} and ${layout.tls?.caKey}, ` +
                `then apply again (new CA, new leaves, agent restarted)`,
            );
          }
        }
      }

      // 3. A token minted in step 1 moves the fingerprint: write what moved.
      const after = renderFacts(layout, path => deps.readRootFile(path));
      if (after.fingerprint !== facts.fingerprint) {
        if (!runActions(plan(layout, deps.observeHost(layout, siblings), after).filter(isFilesystemAction))) return failed();
      }

      // 4. The service tail of the first plan, plus the agent restart reissued TLS obliges (after
      //    daemon-reload/enable/start: a restart is the tail's last op).
      const tail = actions.filter(action => !isFilesystemAction(action));
      const restart = tlsRestart(layout, host, tls.issued, tail);
      if (restart.length > 0) out(`tls: the running agent loaded the old material — restarting ${layout.agentUnitName}`);
      if (!runActions([...tail, ...restart])) return failed();
      debt.settle();

      if (actions.length === 0 && tls.issued.length === 0 && written === 0) {
        out(`provision: instance '${layout.instance}' already matches its declaration — nothing written`);
        return EXIT.OK;
      }
      out(`provision: instance '${layout.instance}' converged (${written} file(s) written)`);
      return withheld ? (options.withheldExit ?? EXIT.REFUSED) : EXIT.OK;
    } finally {
      hostLock?.release();
    }
  } catch (error) {
    if (error instanceof SecretOutputRefused) {
      rawErr(error.message);
      return EXIT.REFUSED;
    }
    const refused = error instanceof DeclarationError || error instanceof PlanRefused || error instanceof LockRefused || error instanceof LockBusy;
    const message = error instanceof Error ? error.message : String(error);
    try {
      for (const line of (refused ? message : `provision: FAILED: ${message}`).split('\n')) err(line);
    } catch (guardError) {
      rawErr(guardError instanceof Error ? guardError.message : String(guardError));
      return EXIT.REFUSED;
    }
    return refused ? EXIT.REFUSED : EXIT.FAILED;
  } finally {
    lock?.release();
  }
}

// The hand-over mark: taken by init itself once it can own the rule (init/handover.ts), never here.
export { INIT_HANDOVER_NAME, INIT_RULE_KEPT_NAME, takeInitHandover } from './init/handover';

function dispatch(argv: readonly string[]): number | Promise<number> {
  if (argv[0] === INIT_VERB) return runInit(argv.slice(1));
  if (argv[0] === UNINSTALL_VERB) return runUninstall(argv.slice(1));
  return run(argv);
}

if (import.meta.main) process.exit(await dispatch(process.argv.slice(2)));
