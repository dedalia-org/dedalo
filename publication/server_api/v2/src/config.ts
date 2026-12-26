/**
 * The whole of the API's configuration: parse the environment once, at import, and hand
 * out a frozen, typed, already-validated object.
 *
 * Two properties are the point of doing it this way:
 *
 *   - **Invalid config kills the process** (process.exit(1) below) rather than degrading
 *     into a running server with a surprising default. A publication API that silently
 *     came up pointing at the wrong database, or with an unparseable rate limit, would be
 *     worse than one that never came up.
 *   - **Nothing downstream touches process.env.** Every consumer imports `config`, so the
 *     schema below is the single, complete census of what this service can be tuned with —
 *     and every value arrives with its type already coerced (env vars are all strings).
 *
 * The derived exports at the bottom (apiKeys, dbNameSet, avSchema) exist so the same
 * splitting/parsing is not re-done per request on a hot path.
 */

import { z } from 'zod';

/**
 * A SQL identifier we are willing to interpolate into a statement. The AV_* keys
 * below name tables/columns that cannot be bound as parameters, so they are
 * validated here, at boot — a bad value fails the process, never a query.
 * Same grammar the query builder enforces for client-supplied identifiers.
 *
 * EXPORTED FOR THE TESTS (2026-08-03, zod 3 → 4). zod 4 no longer re-validates a
 * `.default()` value, so a boot that takes every AV_* default — which is what the
 * test process does — stops exercising these checks entirely. Under zod 3 they ran
 * on every boot and the coverage came for free; the guard is unchanged and still
 * rejects (verified), but nothing was TESTING it any more. Asserting on the schema
 * directly is the honest replacement: this grammar is what stands between an
 * operator's env var and an interpolated SQL identifier.
 */
export const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const sqlIdentifier = z.string().regex(SQL_IDENTIFIER, 'must be a plain SQL identifier');
export const sqlIdentifierList = z
  .string()
  .refine(
    value =>
      value
        .split(',')
        .map(item => item.trim())
        .filter(Boolean)
        .every(item => SQL_IDENTIFIER.test(item)),
    'must be a comma-separated list of plain SQL identifiers',
  );

/**
 * RESTRICTED_TERMS: comma-separated `term_id`s as the thesaurus tables hold them (`ts1_23`,
 * `hierarchy1_246`). An empty member (`ts1_23,`) is refused like any other malformed one: what
 * was meant to stand there is unknown. EXPORTED FOR THE TESTS.
 */
const TERM_ID = /^[a-z][a-z0-9]*_[0-9]+$/i;
export const termIdList = z
  .string()
  .refine(
    value => value.split(',').every(item => TERM_ID.test(item.trim())),
    'must be a comma-separated list of term_ids like ts1_23',
  );

/**
 * A REAL boolean from the environment — `z.coerce.boolean()` is not one.
 *
 * `z.coerce.boolean()` is `Boolean(input)`, and every environment variable is a string:
 * `TRUST_PROXY=false` and `MCP_ENABLED=0` therefore parsed to TRUE. Every mitigation
 * written around those two keys — the deployment guide's standalone recipe, the security
 * page's "set TRUST_PROXY=false", the .env.example line — was inert, which is what made
 * PUB-09 unfixable by configuration rather than merely misconfigured by default.
 *
 * The accepted spellings are the ones an operator actually writes; anything else FAILS THE
 * PROCESS, in keeping with this file's rule. A value nobody can interpret must not be
 * silently read as one of the two things it might have meant — least of all on a key whose
 * wrong side is a rate-limit bypass.
 */
const TRUE_SPELLINGS = new Set(['true', '1', 'yes', 'on']);
const FALSE_SPELLINGS = new Set(['false', '0', 'no', 'off']);

// An env var that is present but EMPTY (`TRUST_PROXY=` in a .env) means "unset" — that is
// what the deployment guide's Default column promises — so it is normalised away before
// the parser sees it, and the key's default (or derivation) applies.
const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const envBoolean = z
  .union([z.boolean(), z.string()])
  .transform((value, ctx) => {
    if (typeof value === 'boolean') return value;
    const normalized = value.trim().toLowerCase();
    if (TRUE_SPELLINGS.has(normalized)) return true;
    if (FALSE_SPELLINGS.has(normalized)) return false;
    ctx.addIssue({
      code: 'custom',
      message: `must be one of ${[...TRUE_SPELLINGS, ...FALSE_SPELLINGS].join(', ')} (got "${value}")`,
    });
    return z.NEVER;
  });

/** `envBoolean`, with an absent-or-empty value falling back to `fallback`. */
export const envBooleanDefault = (fallback: boolean) =>
  z.preprocess(emptyToUndefined, envBoolean.default(fallback));

/** `envBoolean`, left undefined when absent or empty (the caller derives the meaning). */
export const envBooleanOptional = z.preprocess(emptyToUndefined, envBoolean.optional());

/**
 * BASE_PATH's grammar: empty, or `/seg[/seg…]` — no trailing slash, no empty, `.` or `..`
 * segment, only unreserved URL characters. EXPORTED FOR THE TESTS (zod 4 does not re-validate
 * a default, see sqlIdentifier above).
 */
export const basePathSchema = z
  .string()
  .regex(/^(?:\/[A-Za-z0-9._~-]+)*$/, "must be empty or '/segment[/segment…]' (letters, digits, . _ ~ -), no trailing '/'")
  .refine(value => !value.split('/').some(segment => segment === '.' || segment === '..'), "must not contain a '.' or '..' segment");

/** A count or size that cannot be nothing, negative or fractional (RDA-858). */
const positiveInteger = z.coerce.number().int().min(1);
const portNumber = positiveInteger.max(65535);

/** sun_path holds 104 bytes on macOS (108 on Linux), the NUL included: the portable bound. */
export const UNIX_SOCKET_PATH_MAX = 103;

const envSchema = z.object({
  DEPLOYMENT_MODE: z.enum(['apache', 'nginx', 'standalone']).default('apache'),
  PORT: portNumber.default(3100),
  // Loopback by default: the expected deployment is behind Apache or nginx, so binding
  // 0.0.0.0 would publish the origin alongside the proxy rather than behind it.
  HOST: z.string().default('127.0.0.1'),
  // A UNIX SOCKET instead of HOST:PORT (owner ruling 2026-12-16, RCZ-049): the publication host
  // runs each instance's v2 on its own socket the web server proxies to, so no loopback port
  // exists for another local process to take or to answer on. Set, HOST and PORT are not read.
  // Absolute and within sun_path (108 bytes on Linux, 104 on macOS: the smaller bound). A
  // socket is reachable only through a local proxy, so the refine below refuses `standalone`
  // and TRUST_PROXY=false with it (security/client-ip.ts: a unix peer has no address).
  UNIX_SOCKET: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .refine(value => value.startsWith('/'), 'must be an absolute path')
      .refine(value => Buffer.byteLength(value) <= UNIX_SOCKET_PATH_MAX, `must be at most ${UNIX_SOCKET_PATH_MAX} bytes (sun_path)`)
      .optional(),
  ),
  // The public subpath the API is served under (utils/base-path.ts): stripped from a request
  // that carries it, and the prefix of every self-link (docs, spec URL, openapi `servers`).
  // Empty = served from the root. The grammar is not cosmetic: the value is interpolated into
  // the docs HTML (attributes and an inline script string) and the spec's YAML, so a quote,
  // a space or a `..` segment would be markup or a different path, not a prefix.
  BASE_PATH: basePathSchema.default('/publication/server_api/v2'),
  // Whether X-Forwarded-For / X-Real-IP may be believed when identifying the caller. The
  // headers are attacker-controlled, so believing them without a proxy in front is a
  // rate-limit bypass, not a rate limit (audit 2026-08-26, PUB-09) — and the rate limiter
  // is the only thing metering an API that is unauthenticated by default.
  //
  // UNSET, it is DERIVED from the deployment: apache/nginx put a proxy in front and rewrite
  // these headers, so they may be believed; `standalone` is directly exposed, so they may
  // not. A blanket `false` default would be no safer and would quietly break the two proxy
  // modes — every caller would collapse onto the proxy's own address, i.e. one global
  // bucket — which is the same failure PUB-09 describes, arrived at from the other side.
  //
  // SET, it is honoured, with one refusal: `standalone` + TRUST_PROXY=true is the exact
  // bypassable configuration, so it needs the explicit acknowledgement below. That is for
  // the real case of a standalone process behind a load balancer someone else operates.
  // See security/client-ip.ts and the cross-field refine under this schema.
  TRUST_PROXY: envBooleanOptional,
  // The opt-in that makes `standalone` + TRUST_PROXY=true bootable. Deliberately a second
  // key rather than a comment: it puts the operator's "yes, a proxy I control is in front
  // of this" in the environment, where it can be read, instead of in a wiki.
  TRUST_PROXY_IN_STANDALONE: envBooleanDefault(false),
  // HOW MANY hops of X-Forwarded-For this deployment's OWN proxies append — the number that
  // turns a spoofable header into an identity.
  //
  // Both shipped configs APPEND rather than overwrite (nginx `$proxy_add_x_forwarded_for`,
  // Apache mod_proxy_http), so the header a request arrives with is
  // `<whatever the client sent>, <what our proxy saw>`: the LEFTMOST entry is attacker text
  // and the RIGHTMOST entries are the ones our own chain wrote. The caller is therefore at
  // `chain.length - TRUSTED_PROXY_HOPS` — 1 for a single Apache/nginx in front (the shipped
  // deployments), 2 when a CDN or load balancer you also control terminates in front of it.
  // Over-declaring is not free: each extra hop hands one more attacker-supplied entry the
  // identity, so this is an exact count of proxies you operate, never a guess.
  TRUSTED_PROXY_HOPS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(10).default(1)),
  // Defaults to production: the unsafe direction (leaking internal error messages, see
  // middleware/error-handler.ts) must be the one you have to ask for.
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),

  // Transport: an explicit DB_SOCKET wins; otherwise TCP DB_HOST:DB_PORT.
  DB_SOCKET: z.string().default(''),
  DB_HOST: z.string().default('localhost'),
  DB_PORT: portNumber.default(3306),
  // This API only ever SELECTs. The credential it is given should be unable to do
  // anything else — the read-only grant is the backstop for every other defence here.
  DB_USER: z.string().default('readonly_user'),
  DB_PASSWORD: z.string().default(''),
  // The allowlist of databases this instance will serve, and the ONLY thing standing
  // between a client-supplied `:db` path segment and a connection (db/pool.ts checks
  // dbNameSet). A database absent from this list does not exist as far as the API is
  // concerned.
  DB_NAMES: z.string().default('dedalo_web'),
  // Per database, not in total: pool.ts keeps one pool per database name, because a
  // MariaDB session binds its `database` at connect time.
  DB_POOL_MAX: positiveInteger.default(10),

  // Seconds. Published data is immutable between diffusion runs, so a shared cache may
  // hold it; 0 switches Cache-Control to no-cache (revalidate every time), which is the
  // escape hatch for a publication that is being actively re-diffused.
  CACHE_MAX_AGE: z.coerce.number().int().min(0).default(60),
  // The per-request bound: past it the client gets a 504, and every statement the request
  // still sends is limited to what is left of it (db/pool.ts statementBoundMs), so the
  // database stops too. 0 disables the request deadline.
  REQUEST_TIMEOUT_MS: z.coerce.number().int().min(0).default(10000),
  // The per-STATEMENT bound, enforced by MariaDB itself (max_statement_time): a statement
  // running longer is killed, its connection returns to the pool, the caller gets a 504.
  // Applies under REQUEST_TIMEOUT_MS on every path — MCP tool calls run inside the same
  // deadline scope (mcp/server.ts mcpDeadline); only the RESPONSE race skips /mcp. 0 disables it.
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).default(10000),

  // Empty means the API is OPEN — see isAuthRequired below. That is the intended state for
  // a public publication; listing any key flips the whole surface to key-required.
  API_KEYS: z.string().default(''),
  // Requests per minute per client IP (a token bucket; security/rate-limiter.ts). There is no
  // "off" value: 0 gave every bucket no token at all, so each request was a 429.
  RATE_LIMIT_RPM: positiveInteger.default(100),
  // IPv6 network length that counts as ONE client. An end site is handed at least a /64, so
  // its owner rotates the low bits for free; keying on the full address handed out a fresh
  // bucket per request (RCD-25). 64 is the smallest standard allocation — lower it (56, 48)
  // to group harder, raise it only for a network you know assigns single addresses.
  RATE_LIMIT_IPV6_PREFIX: z.preprocess(emptyToUndefined, z.coerce.number().int().min(16).max(128).default(64)),
  // Most rate-limit buckets held at once — the limiter's memory bound. Beyond it, callers
  // without a bucket share ONE overflow bucket until the sweep frees room, so a flood of
  // identities can neither grow the process nor earn a quota each (security/rate-limiter.ts).
  RATE_LIMIT_MAX_BUCKETS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).default(100000)),
  // Wildcard by default because the dataset is public and meant to be read from browsers.
  // A specific origin additionally turns on Access-Control-Allow-Credentials, which the
  // spec forbids alongside `*` (security/cors.ts).
  CORS_ORIGIN: z.string().default('*'),
  // The only body this API accepts is a /batch envelope of at most MAX_BATCH_QUERIES
  // queries, so 64 KiB is generous; a larger one is a 413 (utils/request-body.ts).
  MAX_BODY_SIZE: positiveInteger.default(65536),

  // Prefix prepended to media filenames so responses carry resolvable URLs. The API serves
  // no bytes itself — the media lives wherever the publication's web server puts it.
  MEDIA_BASE_URL: z.string().default('/dedalo/media'),

  // The AV/indexation endpoints (/av-indexation-fragment, /records/:id/av-fragments) read the
  // shape Dédalo's oral-history diffusion publishes (the one API v1 reads): the AUDIOVISUAL
  // record carries the transcription, the video path and the subtitles URL, one row per lang;
  // the INTERVIEW points at its tapes and its speakers through JSON relation columns (arrays of
  // section_id strings — an interview's id is not its tape's); the SPEAKER table holds names.
  // A standard publication needs no configuration; one published under other names points
  // these at its own. AV_THESAURUS_TABLES unset = every table carrying term_id, term and
  // indexation (thesaurus table names are per install), read from the schema per database.
  AV_MEDIA_TABLE: sqlIdentifier.default('audiovisual'),
  AV_TRANSCRIPTION_COLUMN: sqlIdentifier.default('rsc36'),
  AV_VIDEO_COLUMN: sqlIdentifier.default('video'),
  AV_SUBTITLES_COLUMN: sqlIdentifier.default('subtitles'),
  AV_TABLE: sqlIdentifier.default('interview'),
  AV_INTERVIEW_MEDIA_COLUMN: sqlIdentifier.default('audiovisual'),
  AV_INTERVIEW_SPEAKER_COLUMN: sqlIdentifier.default('informant'),
  AV_SPEAKER_TABLE: sqlIdentifier.default('informant'),
  AV_THESAURUS_TABLES: z.preprocess(emptyToUndefined, sqlIdentifierList.optional()),

  // The terms whose passages are never served (src/restricted): every stretch of a transcription
  // indexed with one of these term_ids is blanked at the database door, before anything is cut,
  // searched or counted. Unset = off. A value that does not parse stops the boot: a typo must
  // never read as "nothing is restricted".
  RESTRICTED_TERMS: z.preprocess(emptyToUndefined, termIdList.optional()),

  // envBoolean, not z.coerce.boolean(): MCP_ENABLED=false used to parse TRUE, so the
  // documented way to switch the agent surface off did nothing.
  MCP_ENABLED: envBooleanDefault(true),
  // Compared whole with the routed path, which always starts with '/': `mcp` was never served.
  MCP_PATH: basePathSchema.min(1, "must be '/segment[/segment…]'").default('/mcp'),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

// Fail the process, not the request. Every key above has a default, so reaching here means
// something was set to a value that cannot mean what it was meant to mean — booting anyway
// would serve traffic under a configuration nobody chose. All field errors are reported at
// once so a misconfigured deploy is fixed in one pass, not one restart per typo.
// EXPORTED FOR THE GATES, for the same reason sqlIdentifier is: the cross-field refine
// below decides whether a deployment may believe a spoofable header, and a boot that takes
// the default never exercises it. Asserting on the schema is the only way to prove the
// refusal still refuses.
/** Every key the environment schema reads. EXPORTED FOR THE GATES (the census of RCY-350). */
export const ENVIRONMENT_KEYS = Object.keys(envSchema.shape) as ReadonlyArray<keyof typeof envSchema.shape>;

/**
 * The keys whose EMPTY value means something of its own, so it is kept: `BASE_PATH=` serves
 * the API from the root (no prefix), and `DB_NAMES=` is an empty allowlist, refused at boot
 * below — never silently `dedalo_web`.
 */
export const EMPTY_VALUE_KEPT: ReadonlySet<string> = new Set(['BASE_PATH', 'DB_NAMES']);

/**
 * "Absent or empty = the default" (deployment.md), for EVERY key at once (RCY-350): `.default()`
 * fires on `undefined` only, and `z.coerce.number()` reads `''` as 0 — so `REQUEST_TIMEOUT_MS=`
 * in a .env turned the anonymous API's time bounds OFF. A blank value of any key outside
 * EMPTY_VALUE_KEPT is removed before the schema sees it; a key added later is covered too.
 */
function withoutBlankValues(env: unknown): unknown {
  if (typeof env !== 'object' || env === null) return env;
  return Object.fromEntries(
    Object.entries(env).filter(([key, value]) => EMPTY_VALUE_KEPT.has(key) || emptyToUndefined(value) !== undefined),
  );
}

export const environmentSchema = z.preprocess(withoutBlankValues, envSchema.superRefine((env, ctx) => {
  // The cross-field refine PUB-09 asks for. It cannot be a field-level check: whether
  // believing a forwarding header is safe is a fact about the DEPLOYMENT, not about the
  // value. Refusing to boot is the right severity — a server that reads spoofable headers
  // as identity meters nobody, and it would do so silently for the life of the install.
  if (env.DEPLOYMENT_MODE === 'standalone' && env.TRUST_PROXY === true && env.TRUST_PROXY_IN_STANDALONE !== true) {
    ctx.addIssue({
      code: 'custom',
      path: ['TRUST_PROXY'],
      message:
        'TRUST_PROXY=true with DEPLOYMENT_MODE=standalone lets any client forge X-Forwarded-For and get a fresh rate-limit bucket per request. Put the API behind the proxy it claims to be behind (DEPLOYMENT_MODE=apache|nginx), drop TRUST_PROXY, or set TRUST_PROXY_IN_STANDALONE=true to state that a proxy you control terminates every request.',
    });
  }
  unixSocketIssues(env, ctx);
}));

/**
 * RCZ-049: a unix socket is reached only through the local web server, and its peer has no
 * address (server.requestIP() is null there) — the caller's identity is the forwarded header
 * that server appends, nothing else. So the two deployments that contradict it are refused:
 * `standalone` (directly exposed: no proxy writes the header) and TRUST_PROXY=false (every
 * caller would share the one `anonymous` bucket — a global rate limit, not a per-client one).
 */
function unixSocketIssues(
  env: { UNIX_SOCKET?: string; DEPLOYMENT_MODE: string; TRUST_PROXY?: boolean },
  ctx: z.RefinementCtx,
): void {
  if (env.UNIX_SOCKET === undefined) return;
  if (env.DEPLOYMENT_MODE === 'standalone') {
    ctx.addIssue({
      code: 'custom',
      path: ['UNIX_SOCKET'],
      message:
        'UNIX_SOCKET with DEPLOYMENT_MODE=standalone: a socket is reachable only through a local proxy. Set DEPLOYMENT_MODE=apache|nginx (the web server that proxies to it), or listen on HOST:PORT.',
    });
  }
  if (env.TRUST_PROXY === false) {
    ctx.addIssue({
      code: 'custom',
      path: ['TRUST_PROXY'],
      message:
        "TRUST_PROXY=false with UNIX_SOCKET: a unix peer has no address, so the proxy's X-Forwarded-For is the only caller identity and every caller would share one rate-limit bucket. Drop TRUST_PROXY (it follows the deployment) or set it true.",
    });
  }
}

const parsed = environmentSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment variables:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;

/**
 * The resolved trust decision — the ONE answer to "may this request's forwarding headers be
 * believed", derived once at boot so no caller re-derives it (and none can forget the
 * derivation and read a bare, possibly-undefined `config.TRUST_PROXY`).
 */
export function resolveTrustProxy(mode: string, explicit: boolean | undefined): boolean {
  if (explicit !== undefined) return explicit;
  return mode !== 'standalone';
}

export const trustProxy = resolveTrustProxy(config.DEPLOYMENT_MODE, config.TRUST_PROXY);

/**
 * The number of X-Forwarded-For entries this deployment's own proxies append — the index
 * from the RIGHT at which the caller's address sits. See security/client-ip.ts.
 */
export const trustedProxyHops = config.TRUSTED_PROXY_HOPS;

export const isProduction = config.NODE_ENV === 'production';
export const isDevelopment = config.NODE_ENV === 'development';

/** Splits a comma-separated env value, tolerating whitespace and trailing commas. */
export function parseList(value: string): string[] {
  return value.split(',').map(item => item.trim()).filter(Boolean);
}

export const apiKeys = parseList(config.API_KEYS);

// No keys configured = no authentication. This is a deliberate default for a public
// dataset, not an oversight: security/auth.ts returns early when the list is empty.
export const isAuthRequired = apiKeys.length > 0;

// A Set because every `:db` route hits this on the request path (db/pool.ts).
export const dbNames = parseList(config.DB_NAMES);
export const dbNameSet = new Set(dbNames);

// The zod schema cannot catch this: DB_NAMES is a non-empty *string* that can still parse
// to an empty list (',' or '   '). An empty allowlist would be a server that can serve no
// database at all, so it dies here for the same reason as any other invalid config.
if (dbNames.length === 0) {
  console.error('Invalid environment variables: DB_NAMES must list at least one database');
  process.exit(1);
}

/** The AV/indexation shape (see AV_* in the schema above). */
export const avSchema = {
  mediaTable: config.AV_MEDIA_TABLE,
  transcriptionColumn: config.AV_TRANSCRIPTION_COLUMN,
  videoColumn: config.AV_VIDEO_COLUMN,
  subtitlesColumn: config.AV_SUBTITLES_COLUMN,
  table: config.AV_TABLE,
  interviewMediaColumn: config.AV_INTERVIEW_MEDIA_COLUMN,
  interviewSpeakerColumn: config.AV_INTERVIEW_SPEAKER_COLUMN,
  speakerTable: config.AV_SPEAKER_TABLE,
  /** null = discovered per database (av-indexation.service thesaurusTables). */
  thesaurusTables: config.AV_THESAURUS_TABLES === undefined ? null : parseList(config.AV_THESAURUS_TABLES),
} as const;

/** The term_ids whose passages are blanked; empty = the setting is off. */
export const restrictedTermIds: readonly string[] = [...new Set(parseList(config.RESTRICTED_TERMS ?? ''))];
