/**
 * THE WHOLE OF THE DAEMON'S CONFIGURATION, AND THE ONE PATH IT ARRIVES BY.
 *
 * Same discipline as publication/server_api/v2/src/config.ts, for the same two reasons:
 *
 *   - **Invalid config kills the process** (`process.exit(1)` below) rather than degrading
 *     into a running daemon with a surprising default. A site builder that came up with an
 *     empty SERVICE_TOKEN, or pointing its workspaces at the wrong root, would be worse
 *     than one that never came up.
 *   - **The schema below is what this service is TUNED with.** Its consumers import
 *     `config`. That is not a claim that no other module reads the environment: the PATH a
 *     child's constructed environment carries is read where that environment is built, and
 *     the in-unit egress shim (`drivers/egress_shim.ts`) runs in the agent's unit, without
 *     this module, on the keys the unit fixes. What IS held is the boundary that matters
 *     here — agent/build children get a CONSTRUCTED environment (drivers allowlist what they
 *     forward), never this process's: tests/agent_env_boundary.test.ts reads it off real
 *     children, so a merge through any helper or default is red, however it is spelled.
 *
 * WHAT CHANGED WITH THE INSTANCE MODEL, AND WHY IT HAD TO.
 *
 * This file used to be `envSchema.safeParse(process.env)`: whatever happened to be in the
 * environment, from whatever put it there. That is not a resolution path, it is an
 * accident with three different shapes — a developer's exported shell variables on a
 * laptop, Bun's automatic `.env.test` load in the suite, and systemd's EnvironmentFile on
 * a museum's host. The three disagreed in exactly the way that matters: a fully provisioned
 * instance (`src/provision/`) renders a SECRET-FREE env file and delivers every credential
 * through systemd `LoadCredential=`, and this module knew nothing of `$CREDENTIALS_DIRECTORY`
 * at all. The measured consequence was a converged provision whose daemon could not boot,
 * for want of a SERVICE_TOKEN that was sitting, minted, in a root-owned file three
 * directories away.
 *
 * So the source is now BUILT EXPLICITLY, in one order, everywhere:
 *
 *   1. THE NAMED ENV FILE — `$DEDALO_SITE_ENV_FILE`, else `.env.test` under NODE_ENV=test,
 *      else `.env` beside this package. Parsed here, by this file, rather than trusted to
 *      have been loaded into the environment by something else. A relative path in it
 *      resolves against the FILE's directory, not the process's cwd, so `bun test` from the
 *      repo root and from this package mean the same roots.
 *   2. A SMALL AMBIENT ALLOWLIST (`AMBIENT_KEYS`) — and nothing else from `process.env`.
 *      An operator's stale exported `SITES_ROOT` cannot silently repoint a museum's daemon,
 *      because this module never looks at it.
 *   3. THE CREDENTIALS — every file in `$CREDENTIALS_DIRECTORY`, systemd's per-unit tmpfs.
 *      A credential file WINS over anything the env file or the environment said, because
 *      it is the only one of the three that a service user cannot have written.
 *
 * An UNKNOWN KEY in that built source is a named refusal, not a silent no-op: a generated
 * env file carrying a key this daemon does not read is either a renderer inventing a knob
 * or a daemon that dropped one, and both are things an operator must be told about at boot
 * rather than discover as behaviour that never took effect.
 *
 * LLM provider credentials live ONLY in this schema and in this instance's credential
 * store: they are handed to the agent drivers (src/drivers/) and never to the engine, never
 * into a site workspace, never into a response body.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { isAgentOrdinal, MAX_AGENT_ORDINAL } from './drivers/agent_identity';
import { hostProblem, parseHostList } from './drivers/network_profile';
import {
  isOpencodeCredentialKey,
  isOpencodeRedirectionKey,
  OPENCODE_AUTH_CONTENT_KEY,
  OPENCODE_DB_KEY,
  OPENCODE_RESTRICTION_KEYS,
  OPENCODE_TRAFFIC_SWITCHES,
  opencodeAuthContentProblem,
} from './drivers/opencode_argv';
import { isFixedEnvKey } from './drivers/unit_frames';
import { parseEnvFile } from './env_file';
import {
  AGENT_RUN_CAPS,
  DOOR_TIMEOUT_DEFAULTS_MS,
  DRIVER_IDS,
  INSTANCE_PATTERN,
  PUBLICATION_API_KEY_FILE_KEY,
  PUBLICATION_API_KEY_KEY,
  SECRET_KEY_PATTERN,
  SERVICE_TOKEN_KEY,
} from './provision/layout';
import { SLUG_PATTERN } from './util/slug';

/** This package's own directory — the anchor for the default env file. */
const PACKAGE_DIR = resolve(import.meta.dir, '..');

/**
 * The env file's directory, filled in before the schema parses anything.
 *
 * A relative root in an env file means "beside the file that declared it". Resolving
 * against `process.cwd()` instead made `.test-tmp/workspaces` mean two different places
 * depending on which directory `bun test` was started from — and a root is what
 * `resetInstance()` and every publish `rm -rf` operate on.
 */
let ENV_FILE_DIR = PACKAGE_DIR;

/**
 * WHY `OPENCODE_ENV` MAY NOT NAME `key`, or null. OPENCODE_ENV carries a provider's credentials to
 * the opencode child — merged into its environment, so anything else in it is an operator setting
 * the daemon did not state. It is an ALLOWLIST (`isOpencodeCredentialKey`, `opencode_argv.ts`):
 * opencode reads ~80 keys of its own and its runtime more (the census:
 * tests/fixtures/opencode_1.18.32_env_keys.json), and a denylist would be a release behind. The
 * sentence names the key's owner when the daemon states that key itself (the PLANT restriction,
 * the traffic switches and database, a unit-fixed key, a configuration/HOME redirection).
 */
function opencodeEnvRefusal(key: string): string | null {
  if (isOpencodeCredentialKey(key)) return null;
  const owner = (OPENCODE_RESTRICTION_KEYS as readonly string[]).includes(key)
    ? 'the PLANT restriction every opencode turn carries'
    : Object.hasOwn(OPENCODE_TRAFFIC_SWITCHES, key) || key === OPENCODE_DB_KEY
      ? "the turn's traffic switches and database"
      : isFixedEnvKey(key)
        ? 'the environment the agent unit fixes'
        : isOpencodeRedirectionKey(key)
          ? "a redirection of opencode's configuration, HOME or search path"
          : null;
  return (
    `OPENCODE_ENV names '${key}', which ${owner === null ? 'is not a provider credential' : `is ${owner}: the daemon states it for every opencode turn`}. ` +
    `OPENCODE_ENV carries provider credentials only (OPENCODE_API_KEY, OPENCODE_AUTH_CONTENT, or a <PROVIDER>_API_KEY / ` +
    `_AUTH_TOKEN / _ACCESS_KEY_ID / _SECRET_ACCESS_KEY / _SESSION_TOKEN); remove '${key}'.`
  );
}

/** A comma-separated list of egress HOSTNAMES, held to the gate's own grammar at boot. */
function egressHostList(key: string) {
  return z.string().superRefine((value, ctx) => {
    for (const host of parseHostList(value)) {
      const problem = hostProblem(host);
      if (problem) ctx.addIssue({ code: 'custom', message: `${key}: ${problem}` });
    }
  });
}

// Absolute or resolved against the env file's directory, once, so nothing downstream ever
// sees a relative root.
const absolutePath = z.string().transform(value => resolve(ENV_FILE_DIR, value));
/** The same, where an empty value is legitimate (an unprovisioned daemon states none). */
const optionalAbsolutePath = z
  .string()
  .default('')
  .transform(value => (value.trim() === '' ? '' : resolve(ENV_FILE_DIR, value)));

/**
 * A RETIRED KEY — a LOUD refusal rather than a silently ignored one (the AGENT_EGRESS_ALLOW
 * precedent). An empty leftover is harmless and accepted; a value is a museum whose env
 * still describes a confinement that no longer exists, told so at boot with the replacement
 * named.
 */
function retired(key: string, replacement: string) {
  return z
    .string()
    .refine(value => value.trim() === '', {
      message: `${key} is retired (LEAD-1b). ${replacement} Remove ${key} from the env (provision apply renders it without).`,
    })
    .default('');
}

/**
 * AGENT_IDENTITIES — which ordinal each declared site's agent identity holds, as JSON
 * `{"<slug>": <k>}`, rendered by `provision apply` from the host's ledger. Refused at BOOT
 * when malformed: a daemon that could not tell which uid a site's runs are must not start.
 */
const agentIdentities = z
  .string()
  .default('{}')
  .transform((value, ctx) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value.trim() === '' ? '{}' : value);
    } catch {
      ctx.addIssue({ code: 'custom', message: `AGENT_IDENTITIES is not JSON ({"<slug>": <ordinal>, …})` });
      return z.NEVER;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      ctx.addIssue({ code: 'custom', message: `AGENT_IDENTITIES must be a JSON object {"<slug>": <ordinal>, …}` });
      return z.NEVER;
    }
    const out: Record<string, number> = {};
    const seen = new Map<number, string>();
    for (const [slug, k] of Object.entries(parsed as Record<string, unknown>)) {
      if (!SLUG_PATTERN.test(slug)) {
        ctx.addIssue({ code: 'custom', message: `AGENT_IDENTITIES: '${slug}' is not a site slug (${SLUG_PATTERN.source})` });
        continue;
      }
      if (!isAgentOrdinal(k)) {
        ctx.addIssue({
          code: 'custom',
          message: `AGENT_IDENTITIES: '${slug}' → ${JSON.stringify(k)} is not an ordinal (an integer 1..${MAX_AGENT_ORDINAL})`,
        });
        continue;
      }
      const other = seen.get(k);
      if (other !== undefined) {
        ctx.addIssue({ code: 'custom', message: `AGENT_IDENTITIES: '${other}' and '${slug}' both hold ordinal ${k} — one identity is one site` });
        continue;
      }
      seen.set(k, slug);
      out[slug] = k;
    }
    return Object.freeze(out);
  });

const envSchema = z.object({
  /**
   * WHICH MUSEUM THIS PROCESS IS. Required, with no default: one daemon serves exactly one
   * instance, every root it writes to must declare the same name (src/instance/roots.ts),
   * and a default here would be a daemon guessing whose data it is about to touch.
   */
  DEDALO_SITE_INSTANCE: z
    .string()
    .regex(INSTANCE_PATTERN, `DEDALO_SITE_INSTANCE must match ${INSTANCE_PATTERN.source}`),

  DEPLOYMENT_MODE: z.enum(['apache', 'nginx', 'standalone']).default('nginx'),
  /**
   * HOW THE ENGINE REACHES US. A unix socket by default, because that is what the
   * provisioner renders and what the pairing fragment tells the engine to dial: the
   * socket's ownership (0660 <user>:<engine group>) IS the access decision, and no other
   * uid on the host — another museum's service user included — can connect at all.
   * `tcp` exists for a laptop, where there is no systemd to own a runtime directory.
   */
  LISTEN_KIND: z.enum(['unix', 'tcp']).default('unix'),
  /** The socket path. Empty under LISTEN_KIND=tcp; index.ts refuses an empty one otherwise. */
  LISTEN_SOCKET: z.string().default(''),
  PORT: z.coerce.number().default(3200),
  // Loopback by default: a tcp run is a development run, and binding 0.0.0.0 would publish
  // the daemon to the network rather than to the operator's own machine.
  HOST: z.string().default('127.0.0.1'),
  // The subpath the proxy mounts us under; router.ts strips it before matching.
  BASE_PATH: z.string().default('/publication/site_builder'),
  // Defaults to production: the unsafe direction (leaking internal error messages) must be
  // the one you have to ask for.
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),

  /**
   * The one credential the engine holds. Every request except /health must carry it as
   * `Authorization: Bearer <token>`; the engine is the SOLE client and the sole authorizer.
   *
   * IT IS NOT IN THE RENDERED ENV, BY LAW — that file is group-readable and its whole
   * contents reach every agent child. It arrives as a systemd credential, out of the
   * root-owned 0600 file the provisioner mints, and is read at
   * `$CREDENTIALS_DIRECTORY/SERVICE_TOKEN`. The minimum length is enforced here so a
   * truncated paste fails the boot, not the audit trail.
   */
  SERVICE_TOKEN: z.string().min(32, 'SERVICE_TOKEN must be at least 32 characters'),

  /**
   * THE INSTANCE'S OWN ROOTS. Required, no defaults: under the instance model these are
   * per-museum paths that `src/provision/layout.ts` derives and the unit's ReadWritePaths=
   * confines, so a default here could only be one museum's — or, worse, a path several
   * museums would share.
   */
  SITES_ROOT: absolutePath,
  /** RETIRED (LEAD-1b): the one HOME every site shared. Each (site, door) has its own now. */
  AGENT_HOME: retired(
    'AGENT_HOME',
    'Every (site, door) has its own HOME under AGENT_STATE_ROOT, fixed by its root-rendered unit; ' +
      'which identity a site runs as is AGENT_IDENTITIES.',
  ),
  /** The audit DIRECTORY. Root-owned; the FILE inside it is the daemon's, which is what
   *  makes the trail append-only in the filesystem rather than by convention. */
  AUDIT_DIR: absolutePath,
  /**
   * The parent of the per-site webspaces the web server serves. Confined by the unit and
   * reported at boot — but NOT a placement rule: a site's webspace is read from the table
   * below, never computed from this base. See SITE_TABLE_FILE.
   */
  WEBSPACE_BASE: absolutePath,

  /**
   * THE SITE TABLE — where this daemon reads every site's placement FROM, instead of
   * deriving it.
   *
   * Required, with no default, exactly like the roots: the file is one museum's, it is
   * rendered into `<configDir>/sites.json` by the provisioner, and a default here would be
   * a daemon guessing which museum's placements to publish against. A run that has not been
   * provisioned (a laptop, the suite) states the path in its own env file and writes the
   * table there — the suite's fixture does precisely that, playing the provisioner with the
   * provisioner's own renderer.
   *
   * The daemon refuses to boot when it is absent, unparseable, hand-edited or stamped for
   * another instance (src/instance/roots.ts → src/sites/site_table.ts): every path it
   * publishes to comes out of this file, so an unreadable one is not a degraded mode.
   */
  SITE_TABLE_FILE: absolutePath,

  /**
   * WHERE A SITE ANSWERS — the two halves of a site's URL that belong to the HOST.
   *
   * There were four keys here until the surfaces became per-site webspace pairs:
   * PREPROD_ROOT / PROD_ROOT (one tree per surface, shared by every site) and
   * PREPROD_BASE_URL / PROD_BASE_URL (one base URL per surface, likewise). All four
   * described a daemon that served `<root>/<slug>/` — a shape the provisioner never
   * builds and no generated vhost ever served. A site now lives in its own webspace
   * (`<WEBSPACE_BASE>/<domain>`, derived in `src/sites/webspace.ts` from the domain in
   * site.json) and answers at its own domain, so its paths and its URL are both facts
   * about the SITE.
   *
   * What is left is the part only the declaration knows: the draft vhost's host prefix,
   * and whether the public vhost terminates TLS. Both are rendered into the env by
   * `layout.ts`; the defaults here are for a hand-run daemon, which has no vhosts at all.
   */
  PREPROD_HOST_PREFIX: z.string().default('pre'),
  PROD_URL_SCHEME: z.enum(['http', 'https']).default('https'),

  // The read-only Publication API v2, at the address THIS DAEMON calls: the schema it reads for
  // the generated AGENTS.md and the agent's MCP endpoint (<PUBLICATION_API_URL>/mcp). This is the
  // ONLY data source a site is built against.
  PUBLICATION_API_URL: z.string().min(1, 'PUBLICATION_API_URL is required'),
  // The same API at the address a VISITOR'S BROWSER calls: what templates, briefs and pages carry.
  // Empty = an env rendered before the key existed; `sites/public_api.ts` says what applies then.
  PUBLICATION_API_PUBLIC_URL: z.url({ protocol: /^https?$/ }).or(z.literal('')).default(''),
  // Only needed when the v2 instance has API_KEYS configured (default open). A VALUE, so on
  // a provisioned host it arrives as a credential — never out of the rendered env.
  PUBLICATION_API_KEY: z.string().default(''),
  // The PATH of the file that key lives in, which is all the rendered env may carry. Read
  // only when no credential supplied the value itself (see `layerPublicationApiKeyFile`).
  PUBLICATION_API_KEY_FILE: z.string().default(''),

  // Default agent driver for new sites; site.json may pin a different one per site.
  AGENT_DRIVER: z.enum(DRIVER_IDS).default('claude_code'),
  /**
   * The pinned driver binaries. ABSOLUTE on a provisioned host, and asserted at boot to be
   * root-owned and not group/world-writable (src/instance/roots.ts): a bare `claude` would
   * be resolved off PATH, and PATH is the one thing a compromised agent turn can arrange to
   * control — a cross-instance substitution vector wearing a convenience's clothes. Empty
   * means the driver is unavailable on this host, which is how the suite runs.
   */
  CLAUDE_CODE_BIN: z.string().default(''),
  OPENCODE_BIN: z.string().default(''),
  PI_BIN: z.string().default(''),
  // Anthropic credential for the claude_code driver.
  ANTHROPIC_API_KEY: z.string().default(''),
  // Extra per-driver provider credentials, forwarded ONLY to that driver's child process:
  // comma-separated KEY=VALUE pairs (e.g. "OPENAI_API_KEY=sk-...").
  // An ALLOWLIST of provider credentials (`opencodeEnvRefusal`): anything else is refused at boot.
  OPENCODE_ENV: z
    .string()
    .superRefine((value, ctx) => {
      const pairs = parseEnvPairs(value);
      for (const key of Object.keys(pairs)) {
        const refusal = opencodeEnvRefusal(key);
        if (refusal) ctx.addIssue({ code: 'custom', message: refusal });
      }
      // The inline credential store is a credential only when it holds credentials only.
      const authContent = pairs[OPENCODE_AUTH_CONTENT_KEY];
      const authProblem = authContent === undefined ? null : opencodeAuthContentProblem(authContent);
      if (authProblem) ctx.addIssue({ code: 'custom', message: `OPENCODE_ENV: ${authProblem}; correct or remove it.` });
    })
    .default(''),
  PI_ENV: z.string().default(''),

  /**
   * HOW AN AGENT TURN IS CONFINED — the key that decides whether a turn is a process of
   * this daemon's own or a unit of its own.
   *
   * `systemd_scope` runs each agent run as an instance of a unit ROOT rendered for its site
   * and door (User= the site's own identity, AGENT_IDENTITIES), with per-run memory/CPU/task/
   * wall-clock caps, in a private network namespace whose one way out is the daemon's
   * hostname-only egress gate (src/drivers/confinement.ts). It is the default because the unsafe direction must be
   * the one an operator asks for, and it is what `render/env.ts` writes on every
   * provisioned host.
   *
   * `none` is the honest name for a laptop, a container and this suite: hosts with no
   * systemd, where the only alternative to saying so is pretending. It is REFUSED under
   * NODE_ENV=production below, and every unconfined turn announces itself into the
   * session's durable event log — an unconfined run is a fact in the audit, never an
   * absence.
   */
  AGENT_CONFINEMENT: z.enum(['systemd_scope', 'none']).default('systemd_scope'),
  /** RETIRED (LEAD-1b): the one uid every site's runs shared. */
  AGENT_USER: retired(
    'AGENT_USER',
    'Every declared site runs as its own identity, fixed by root in the unit (User=) — which site is ' +
      'which identity is AGENT_IDENTITIES.',
  ),
  /** RETIRED (LEAD-1b): the daemon starts no unit — it connects to root-rendered sockets. */
  SYSTEMD_RUN_BIN: retired(
    'SYSTEMD_RUN_BIN',
    'The daemon starts nothing: every run is socket-activated from units root renders per (site, door) ' +
      '(AGENT_SOCKET_DIR), bound to the identities in AGENT_IDENTITIES.',
  ),
  /** The name every agent unit of this museum begins with; the polkit grant's scope. */
  AGENT_UNIT_PREFIX: z.string().default(''),
  /** Declared slug → its agent identity's ordinal (LEAD-1b). See `agentIdentities` above. */
  AGENT_IDENTITIES: agentIdentities,
  /** Where root's per-(site, door) agent sockets listen (`/run/<ns>-agents/<instance>`). */
  AGENT_SOCKET_DIR: optionalAbsolutePath,
  /** The agent state root the units mask and bind each door's HOME out of (root's). */
  AGENT_STATE_ROOT: optionalAbsolutePath,
  /**
   * The control plane: `systemctl show / list-units / stop`, pinned absolute (never PATH).
   * The daemon never STARTS anything with it — the polkit rule grants stop and kill only.
   */
  SYSTEMCTL_BIN: z.string().default('/usr/bin/systemctl'),
  /**
   * THE RESUME EPOCH. A session stamps it; a resume token minted under another epoch is
   * DROPPED (with a typed event) rather than replayed, because the agent state it names lived
   * in a HOME owned by a uid this site no longer runs as. `provision apply` bumps it whenever
   * an identity changes under a site. Sessions older than the field count as epoch 0.
   */
  AGENT_IDENTITY_EPOCH: z.coerce.number().int().min(0).default(0),
  /**
   * RETIRED — and a LOUD refusal rather than a silently ignored key (LEAD-1).
   *
   * It took systemd `IPAddressAllow=` tokens (IP ranges, `localhost`) that re-opened what a
   * deny list claimed to close — and under systemd's ALLOW-WINS filter every one of them
   * did. A confined run now lives in a private network namespace whose only way out is the
   * daemon's egress gate, which speaks HOSTNAMES: AGENT_PROVIDER_HOSTS for a turn's model
   * provider, BUILD_REGISTRY_HOSTS for a build's package registry. A museum whose env still
   * states this key is told so at boot, with the replacements named; an empty leftover is
   * harmless and accepted.
   */
  AGENT_EGRESS_ALLOW: z
    .string()
    .refine(value => value.trim() === '', {
      message:
        'AGENT_EGRESS_ALLOW is retired: an agent run no longer reaches IP ranges at all. Egress is ' +
        'by HOSTNAME through the daemon gate — name a turn’s model provider in AGENT_PROVIDER_HOSTS ' +
        'and a build’s package registry in BUILD_REGISTRY_HOSTS (comma-separated DNS names), and ' +
        'remove AGENT_EGRESS_ALLOW. Loopback and LAN destinations are not reachable by design.',
    })
    .default(''),
  /**
   * The model provider host(s) an opencode/pi turn may reach through the egress gate
   * (comma-separated DNS names, port 443 only). Claude Code's host is derived (api.anthropic.com)
   * and needs no entry. Empty = an opencode/pi turn is REFUSED with this key named, because it
   * could reach nothing. Never an IP literal, `localhost` or a wildcard.
   */
  AGENT_PROVIDER_HOSTS: egressHostList('AGENT_PROVIDER_HOSTS').default(''),
  /** The package registry host(s) a build may reach through the egress gate. */
  BUILD_REGISTRY_HOSTS: egressHostList('BUILD_REGISTRY_HOSTS').default('registry.npmjs.org'),
  // The per-RUN share of the host, enforced by the kernel on the site's agent unit. Separate
  // from the daemon's own (instance.json `resources`): that one caps the museum, these cap
  // one agent run, and a runaway turn must not be able to spend the museum's whole budget.
  // The defaults are layout's AGENT_RUN_CAPS: root renders the same numbers into every agent
  // unit, and the daemon checks what PID 1 loaded against these.
  AGENT_TURN_MEMORY_MAX: z.string().default(AGENT_RUN_CAPS.memoryMax),
  AGENT_TURN_CPU_QUOTA: z.string().default(AGENT_RUN_CAPS.cpuQuota),
  AGENT_TURN_TASKS_MAX: z.coerce.number().int().min(1).default(AGENT_RUN_CAPS.tasksMax),

  // Limits. MAX_CONCURRENT_SESSIONS is a global semaphore across sites; per site it is
  // always exactly one active turn (sessions/manager.ts).
  MAX_SITES: z.coerce.number().int().min(1).default(20),
  MAX_CONCURRENT_SESSIONS: z.coerce.number().int().min(1).default(2),
  // Wall clock for one agent turn (one CLI invocation). Generous: real build-a-page turns
  // run minutes, but nothing should run forever on an unattended server.
  // The DOOR CEILINGS. Their defaults are layout's (DOOR_TIMEOUT_DEFAULTS_MS): PID 1 enforces
  // each as the agent unit's RuntimeMaxSec (+15 s), rendered from the same numbers.
  SESSION_TURN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(DOOR_TIMEOUT_DEFAULTS_MS.session_turn_timeout_ms),
  INSTALL_TIMEOUT_MS: z.coerce.number().int().min(1000).default(DOOR_TIMEOUT_DEFAULTS_MS.install_timeout_ms),
  BUILD_TIMEOUT_MS: z.coerce.number().int().min(1000).default(DOOR_TIMEOUT_DEFAULTS_MS.build_timeout_ms),
  GIT_TIMEOUT_MS: z.coerce.number().int().min(1000).default(DOOR_TIMEOUT_DEFAULTS_MS.git_timeout_ms),
  // Checked before starting a session or build; a workspace over quota refuses new work
  // until someone cleans it up (agents can pull surprisingly heavy node_modules trees).
  SITE_DISK_QUOTA_MB: z.coerce.number().int().min(1).default(1024),
  // Release directories kept per site per surface for rollback.
  RELEASES_RETAINED: z.coerce.number().int().min(1).default(5),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

export type Config = z.infer<typeof envSchema>;

/** Every key the schema knows — the census an unknown key is refused against. */
const KNOWN_KEYS: readonly string[] = Object.keys(envSchema.shape).sort();

/* ────────────────────────────────────────────────────────────────────────────────────
 * The three sources
 * ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * THE ONLY KEYS THIS MODULE READS OUT OF THE AMBIENT ENVIRONMENT.
 *
 * Everything else comes from the named env file. The list is short on purpose: each entry
 * is a fact about the RUN rather than about the museum.
 *
 *   - DEDALO_SITE_INSTANCE — the generated unit states it as `Environment=` AFTER its
 *     `EnvironmentFile=`, deliberately, so a stale env file can never tell the daemon it is
 *     a different museum than the unit that started it. Here that promise is kept one step
 *     harder: a disagreement between the two is a REFUSAL, not a silent win, because
 *     everything else in that file (the ROOTS) came from the same stale copy.
 *   - NODE_ENV / LOG_LEVEL — the env file may state them; a laptop and the suite set them
 *     ambiently and the rendered env deliberately does not carry them.
 */
const AMBIENT_KEYS: readonly string[] = ['DEDALO_SITE_INSTANCE', 'NODE_ENV', 'LOG_LEVEL'];

/**
 * Ambient names that are NOT configuration: they say where the configuration is. They must
 * never reach the parse, or `strict()` would refuse them as unknown keys.
 */
export const ENV_FILE_VAR = 'DEDALO_SITE_ENV_FILE';
const CREDENTIALS_DIR_VAR = 'CREDENTIALS_DIRECTORY';

/** Where one resolved value came from — reported, never its content. */
export type ValueOrigin = 'env-file' | 'ambient' | 'credential' | 'api-key-file';

export interface ConfigSources {
  /** The env file to parse, or null when there is none to read. */
  readonly envFilePath: string | null;
  /** The ambient environment (`process.env` in the real boot; a literal in a gate). */
  readonly ambient: Record<string, string | undefined>;
  /** `$CREDENTIALS_DIRECTORY`, or null when this run has no credential store. */
  readonly credentialsDir: string | null;
}

/** What the boot actually read, for the preflight and for an operator asking "from where?". */
export interface ConfigSourceReport {
  readonly envFilePath: string | null;
  readonly envFileExists: boolean;
  /** The KEYS the env file stated. Never the values — this is quoted in refusals. */
  readonly envFileKeys: readonly string[];
  readonly credentialsDir: string | null;
  readonly credentialKeys: readonly string[];
  readonly origin: Readonly<Record<string, ValueOrigin>>;
}

/** A refusal raised while building the source. Every one of them names the door. */
class ConfigError extends Error {}

function refuse(message: string): never {
  throw new ConfigError(`${message} Nothing was started and nothing was written.`);
}

/**
 * Which env file this run reads.
 *
 * Named explicitly wherever it can be (`$DEDALO_SITE_ENV_FILE`, which the unit could set on
 * a host that keeps it somewhere unusual); otherwise the one file each context has always
 * meant — `.env.test` under the suite, `.env` beside the package on a laptop. A default
 * that follows NODE_ENV rather than the caller is what makes the suite's file the SAME
 * source the daemon parses, instead of something Bun happened to inject first.
 */
export function defaultEnvFilePath(ambient: Record<string, string | undefined>): string {
  const named = ambient[ENV_FILE_VAR];
  if (named && named.trim()) {
    const path = named.trim();
    if (!isAbsolute(path)) refuse(`${ENV_FILE_VAR}='${path}' must be an absolute path.`);
    return path;
  }
  return join(PACKAGE_DIR, ambient.NODE_ENV === 'test' ? '.env.test' : '.env');
}

/**
 * THE ENV-FILE GRAMMAR LIVES IN `src/env_file.ts`, and is re-exported here.
 *
 * It moved because a THIRD party reads the same bytes: `provision adopt` parses a
 * PRE-instance `.env` to learn what a museum's daemon was configured with, and it cannot
 * import this module to borrow the parser — this one resolves the daemon's configuration at
 * import time and exits the process when it cannot. A second parser of the same grammar
 * would be free to disagree about one escape, which on the adoption path is a SERVICE_TOKEN
 * read wrongly out of the file and an engine that can no longer reach its own site builder.
 *
 * Re-exported rather than merely imported so every existing caller (and the suite) keeps
 * naming one function in one place.
 */
export { parseEnvFile };

/**
 * THE CREDENTIALS, out of systemd's per-unit tmpfs.
 *
 * One file per key, named exactly as the key — which is why `layout.ts` holds credential
 * names to one grammar: the same string is a filename, a `LoadCredential=` id and an
 * environment variable name. Content is trimmed, because a root-owned secret file written
 * by an operator (`printf`, `echo`, an editor) carries a trailing newline far more often
 * than a secret legitimately ends in whitespace.
 *
 * An UNKNOWN key here is refused like an unknown key anywhere else: a declared credential
 * this daemon never reads is a museum believing a provider is configured when nothing will
 * ever use it.
 */
export function readCredentials(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch (error) {
    refuse(
      `The credential directory '${dir}' ($${CREDENTIALS_DIR_VAR}) could not be read ` +
        `(${(error as Error).message}).`,
    );
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (!statSync(path).isFile()) continue;
    } catch {
      continue;
    }
    if (!SECRET_KEY_PATTERN.test(name)) {
      refuse(
        `The credential directory '${dir}' holds '${name}', which is not a usable ` +
          `credential name (${SECRET_KEY_PATTERN.source}).`,
      );
    }
    if (!KNOWN_KEYS.includes(name)) {
      refuse(
        `The credential '${name}' (from '${path}') is not a key this daemon reads. Either ` +
          `the declaration names a credential nothing uses, or a key was renamed and the ` +
          `unit's LoadCredential= line was not. Known keys: ${KNOWN_KEYS.join(', ')}.`,
      );
    }
    out[name] = readFileSync(path, 'utf8').trim();
  }
  return out;
}

/**
 * BUILD THE SOURCE, then validate it. The order of the layers is the security story:
 * a credential file is the only layer a service user cannot have written, so it is last.
 */
export function resolveConfig(sources: ConfigSources): { config: Config; report: ConfigSourceReport } {
  const origin: Record<string, ValueOrigin> = {};
  const values: Record<string, string> = {};

  /* 1. The env file. */
  const envFilePath = sources.envFilePath;
  const envFileExists = envFilePath !== null && existsSync(envFilePath);
  let fileValues: Record<string, string> = {};
  if (envFileExists) {
    try {
      fileValues = parseEnvFile(readFileSync(envFilePath as string, 'utf8'), envFilePath as string);
    } catch (error) {
      // The parser is shared with the provisioner and therefore carries no trailer of its
      // own; this module's voice adds one. See `src/env_file.ts` for why it moved.
      refuse((error as Error).message);
    }
  }
  ENV_FILE_DIR = envFilePath ? dirname(envFilePath) : PACKAGE_DIR;
  for (const [key, value] of Object.entries(fileValues)) {
    values[key] = value;
    origin[key] = 'env-file';
  }

  /* 2. The ambient allowlist — filling what the file did not state. */
  for (const key of AMBIENT_KEYS) {
    const value = sources.ambient[key];
    if (value === undefined || value === '') continue;
    if (key === 'DEDALO_SITE_INSTANCE' && values[key] !== undefined && values[key] !== value) {
      refuse(
        `The instance name disagrees with itself: the environment says ` +
          `'${value}' and '${envFilePath}' says '${values[key]}'. One of them is stale, and ` +
          `the roots this daemon would write to came from the file.`,
      );
    }
    if (values[key] !== undefined) continue;
    values[key] = value;
    origin[key] = 'ambient';
  }

  /* 3. The credentials — they win, and they are the only layer that can. */
  const credentials = sources.credentialsDir ? readCredentials(sources.credentialsDir) : {};
  for (const [key, value] of Object.entries(credentials)) {
    values[key] = value;
    origin[key] = 'credential';
  }

  /* 3b. …and the one indirection the rendered env may legitimately carry: a PATH. */
  const apiKeyFile = values[PUBLICATION_API_KEY_FILE_KEY];
  if (apiKeyFile && !values[PUBLICATION_API_KEY_KEY]) {
    try {
      values[PUBLICATION_API_KEY_KEY] = readFileSync(apiKeyFile, 'utf8').trim();
      origin[PUBLICATION_API_KEY_KEY] = 'api-key-file';
    } catch (error) {
      refuse(
        `${PUBLICATION_API_KEY_FILE_KEY} names '${apiKeyFile}', which this daemon cannot ` +
          `read (${(error as Error).message}). On a provisioned host that file is root-owned ` +
          `0600 and reaches this process as the credential ` +
          `$${CREDENTIALS_DIR_VAR}/${PUBLICATION_API_KEY_KEY} instead — add it to the unit's ` +
          `LoadCredential= lines, or point the key at a file this service user may open.`,
      );
    }
  }

  /* 4. An unknown key is named, not ignored. */
  const unknown = Object.keys(values)
    .filter(key => !KNOWN_KEYS.includes(key))
    .sort();
  if (unknown.length > 0) {
    const where = unknown.map(key => `${key} (${origin[key]})`).join(', ');
    refuse(
      `The configuration names ${unknown.length === 1 ? 'a key' : 'keys'} this daemon does ` +
        `not read: ${where}. A generated env file carrying a key nothing reads is either a ` +
        `renderer inventing a knob or a daemon that dropped one — both are drift, and drift ` +
        `that takes effect silently is the failure this refusal exists to prevent. ` +
        `Known keys: ${KNOWN_KEYS.join(', ')}.`,
    );
  }

  /* 5. The grammar. `strict()` is the backstop behind step 4, never the only check: a zod
   *    'Unrecognized key' names the key and nothing else — not where it came from. */
  const parsed = envSchema.strict().safeParse(values);
  if (!parsed.success) {
    const fields = parsed.error.flatten().fieldErrors;
    const detail = Object.entries(fields)
      .map(([key, errors]) => `${key}: ${(errors ?? []).join('; ')}`)
      .join('\n  ');
    refuse(
      `The configuration for instance '${values.DEDALO_SITE_INSTANCE ?? '(unnamed)'}' is not ` +
        `valid.\n  ${detail}\nRead from ` +
        `${envFileExists ? `'${envFilePath}'` : `no env file (looked at '${envFilePath}')`}` +
        `${sources.credentialsDir ? ` plus the credentials in '${sources.credentialsDir}'` : ' and no credential directory'}.`,
    );
  }

  /* 6. The one cross-field law: a production daemon may not run unconfined agents.
   *
   * It is checked HERE rather than at the turn, because the answer cannot depend on which
   * museum happened to start a session first: a host that would run an agent turn as the
   * daemon's own uid, with the daemon's credentials one `/proc` read away, is misconfigured
   * before it answers anything. A provisioned host never sees this refusal — `layout.ts`
   * renders AGENT_CONFINEMENT into every instance's env — so it fires only where it should:
   * a hand-run production daemon that was never told. */
  if (parsed.data.NODE_ENV === 'production' && parsed.data.AGENT_CONFINEMENT === 'none') {
    refuse(
      `AGENT_CONFINEMENT is 'none' under NODE_ENV=production. An unconfined turn runs the ` +
        `coding agent as this daemon's own uid, which is the uid holding the shared bearer, ` +
        `every provider key and the audit handle — no filesystem mode separates a process ` +
        `from itself. Set AGENT_CONFINEMENT=systemd_scope with AGENT_IDENTITIES (a provisioned ` +
        `instance renders both), or run this host as NODE_ENV=development and accept the ` +
        `announcement every turn will write into its own event log.`,
    );
  }

  const config = Object.freeze(parsed.data);

  return {
    config,
    report: {
      envFilePath,
      envFileExists,
      envFileKeys: Object.keys(fileValues).sort(),
      credentialsDir: sources.credentialsDir,
      credentialKeys: Object.keys(credentials).sort(),
      origin: Object.freeze(origin),
    },
  };
}

/* ────────────────────────────────────────────────────────────────────────────────────
 * The boot
 * ──────────────────────────────────────────────────────────────────────────────────── */

function loadOrExit(): { config: Config; report: ConfigSourceReport } {
  const ambient = process.env as Record<string, string | undefined>;
  const credentialsDir = ambient[CREDENTIALS_DIR_VAR]?.trim() || null;
  try {
    return resolveConfig({
      envFilePath: defaultEnvFilePath(ambient),
      ambient,
      credentialsDir,
    });
  } catch (error) {
    // Fail the process, not the request: a misconfigured deploy must not become a daemon
    // answering requests with a surprising default. The message is the whole diagnosis —
    // it names the file, the credential directory and every field at once, so a bad deploy
    // is fixed in one pass rather than one restart per typo.
    console.error(`[config] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

const loaded = loadOrExit();

export const config = loaded.config;

/** What the boot read, and from where — keys only, never values. */
export const configSource = Object.freeze(loaded.report);

export const isProduction = config.NODE_ENV === 'production';
export const isDevelopment = config.NODE_ENV === 'development';

/** Splits a comma-separated KEY=VALUE env value into a record (driver cred allowlists). */
export function parseEnvPairs(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of value.split(',')) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return out;
}

/** Re-exported so a consumer naming the bearer names the same string the layout does. */
export { SERVICE_TOKEN_KEY };
