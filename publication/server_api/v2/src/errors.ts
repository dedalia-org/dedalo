/**
 * The error taxonomy — one class per way this API is allowed to fail.
 *
 * Every error the API emits is an RFC 9457 `application/problem+json` document, and each
 * class here fixes the three fields a client is entitled to rely on: the HTTP `status`, a
 * stable `type` URI, and a human `title`. The rendering happens in utils/response.ts
 * (`problem`), and middleware/error-handler.ts is what catches these on the way out; this
 * module only defines what may be thrown.
 *
 * **The `type` URI is a wire contract.** It is the machine-readable identifier clients
 * match on — the one field that is promised not to change, precisely so that `detail`
 * (prose, aimed at a human, freely reworded) can. Changing or removing one of these URIs
 * breaks integrations silently, so treat them as published API, not as strings. They are
 * documented at docs/diffusion/publication_api/v2/http_semantics.md.
 *
 * Throwing is the ONLY way to produce an error response: handlers never construct one.
 * That is what guarantees that no failure path can accidentally return a bare 500 or an
 * ad-hoc JSON error shape.
 */

export const PROBLEM_TYPE_BASE = 'https://dedalo.dev/api/problems/';

/**
 * The base every problem extends. Note that `detail` is carried in Error's own `message`
 * (and re-exposed by the getter) rather than stored twice, so an ApiError read as a plain
 * Error — in a log line, a stack trace — still says something useful. `extensions` are extra
 * RFC 9457 members spread into the body at render time; ValidationError uses them to attach
 * the per-field `errors` array.
 */
export class ApiError extends Error {
  constructor(
    public status: number,
    public type: string,
    public title: string,
    detail?: string,
    public extensions?: Record<string, unknown>,
  ) {
    super(detail ?? title);
    this.name = 'ApiError';
  }

  get detail(): string {
    return this.message;
  }
}

/**
 * The client's request was malformed: a bad query param, an unknown database or table, an
 * unparseable filter. This is by far the widest-used error, and it is also what a ZodError
 * is converted into by the error handler — which is where `extensions.errors` comes from.
 */
export class ValidationError extends ApiError {
  constructor(detail: string, extensions?: Record<string, unknown>) {
    super(400, `${PROBLEM_TYPE_BASE}validation-error`, 'Validation Error', detail, extensions);
    this.name = 'ValidationError';
  }
}

/**
 * MariaDB errno 1146 (no such table) on a table the API names itself (publication_schema):
 * this publication simply lacks the feature — the client's 400, never a 500. Bun's
 * MySQLError carries the server's number in `errno`.
 */
export function isNoSuchTableError(error: unknown): boolean {
  return error instanceof Error && (error as { errno?: number }).errno === 1146;
}

// Only ever raised when API_KEYS is non-empty; with no keys configured the API is open by
// design and this is unreachable. No WWW-Authenticate header is sent — the scheme is a
// bare X-API-Key header, not one of the HTTP authentication schemes.
export class UnauthorizedError extends ApiError {
  constructor(detail: string) {
    super(401, `${PROBLEM_TYPE_BASE}unauthorized`, 'Unauthorized', detail);
    this.name = 'UnauthorizedError';
  }
}

// A path that matches no route at all, or a record/table that does not exist.
export class NotFoundError extends ApiError {
  constructor(detail: string) {
    super(404, `${PROBLEM_TYPE_BASE}not-found`, 'Not Found', detail);
    this.name = 'NotFoundError';
  }
}

/**
 * The path exists but not with this method (router.ts).
 *
 * `allow` is a real field rather than prose because RFC 9110 REQUIRES a 405 to carry an
 * Allow header; utils/response.ts looks for exactly this property to emit it. The same list
 * is also spelled into `detail` so a human reading the body does not have to inspect headers.
 */
export class MethodNotAllowedError extends ApiError {
  constructor(method: string, public allow: string[]) {
    super(
      405,
      `${PROBLEM_TYPE_BASE}method-not-allowed`,
      'Method Not Allowed',
      `Method ${method} is not allowed for this resource. Allowed: ${allow.join(', ')}`,
    );
    this.name = 'MethodNotAllowedError';
  }
}

// The caller's per-IP token bucket is empty. Carries no Retry-After: the bucket refills on a
// rolling 60-second window, so any single number would be a guess.
export class RateLimitError extends ApiError {
  constructor(detail: string) {
    super(429, `${PROBLEM_TYPE_BASE}rate-limit-exceeded`, 'Too Many Requests', detail);
    this.name = 'RateLimitError';
  }
}

/**
 * The request asked for more database work than one request may commission — the
 * per-request query budget (security/request-budget.ts) ran out.
 *
 * 429 rather than 500 or 400: nothing is malformed and nothing failed, the caller simply
 * spent more than a single request's share of a shared read-only database, exactly as with
 * the rate limiter. The remedy is in the client's hands, and the detail says which knob.
 */
export class BudgetExceededError extends ApiError {
  constructor(detail: string) {
    super(429, `${PROBLEM_TYPE_BASE}request-budget-exceeded`, 'Request Budget Exceeded', detail);
    this.name = 'BudgetExceededError';
  }
}

/**
 * The request asked for more DATA than one response may carry — the per-request row or
 * byte budget (security/request-budget.ts) ran out (RCX-115/RCX-118). Charged where rows
 * are READ (db/pool.ts dbExecute), so the refusal comes before the body is serialised,
 * hashed and compressed, not after the process has held it several times over.
 *
 * 413 Content Too Large: RFC 9110 names the request content, but no status names an
 * over-large ANSWER, and this is the one a client will read correctly — the problem is
 * size, and the remedy (a smaller `limit`, `fields`, fewer resolve keys, more requests) is
 * the client's. The `type` URI is what disambiguates it from a too-large request body.
 */
export class ResponseTooLargeError extends ApiError {
  constructor(detail: string) {
    super(413, `${PROBLEM_TYPE_BASE}response-too-large`, 'Response Too Large', detail);
    this.name = 'ResponseTooLargeError';
  }
}

/** The request's own body is past MAX_BODY_SIZE (utils/request-body.ts): send fewer or shorter queries. */
export class RequestTooLargeError extends ApiError {
  constructor(maxBytes: number) {
    super(
      413,
      `${PROBLEM_TYPE_BASE}request-too-large`,
      'Request Too Large',
      `The request body is larger than ${maxBytes} bytes; split it into several requests`,
    );
    this.name = 'RequestTooLargeError';
  }
}

/**
 * A text read (search, text fragments) named no column and the table has none to default to
 * (TODO-110): no single-column FULLTEXT index, nor (fragments) a transcription column. 422,
 * not 400: the request is well formed — the publication offers no fulltext on this table.
 * `detail` names the table only, never a column the caller did not send.
 */
export class FulltextNotConfiguredError extends ApiError {
  constructor(table: string) {
    super(
      422,
      `${PROBLEM_TYPE_BASE}fulltext-not-configured`,
      'Fulltext Not Configured',
      `Table "${table}" has no FULLTEXT-indexed text column; fulltext is not configured on it`,
      { table },
    );
    this.name = 'FulltextNotConfiguredError';
  }
}

/**
 * The AV endpoints asked of a publication that does not carry the AV shape: no AV_MEDIA_TABLE,
 * or no AV_TRANSCRIPTION_COLUMN on it (a numismatic publication; one published under other
 * names and not configured). 501: the request is well formed and the server cannot serve it
 * HERE — the remedy is the operator's (the AV_* keys), never the caller's, so no column is blamed.
 */
export class AvNotConfiguredError extends ApiError {
  constructor(mediaTable: string, transcriptionColumn: string) {
    super(
      501,
      `${PROBLEM_TYPE_BASE}av-not-configured`,
      'AV Not Configured',
      `AV fragments are not configured on this database: it has no "${mediaTable}" table with a "${transcriptionColumn}" transcription column (AV_MEDIA_TABLE, AV_TRANSCRIPTION_COLUMN; the relations AV_TABLE, AV_INTERVIEW_MEDIA_COLUMN, AV_INTERVIEW_SPEAKER_COLUMN, AV_SPEAKER_TABLE)`,
      { media_table: mediaTable, transcription_column: transcriptionColumn },
    );
    this.name = 'AvNotConfiguredError';
  }
}

// Our fault, not the caller's. The error handler routes every *unrecognised* throw here, and
// only echoes the underlying message in development — in production the detail is a fixed
// string, so a driver error or a stack trace can never become part of a public response body.
// This is also the only class the handler logs to the console (status >= 500).
export class ServiceError extends ApiError {
  constructor(detail: string) {
    super(500, `${PROBLEM_TYPE_BASE}internal-error`, 'Internal Server Error', detail);
    this.name = 'ServiceError';
  }
}

/**
 * A relation the request asked to resolve could not be read (TODO-109): a statement on an
 * EXISTING target table failed — a driver/SQL error, a value the driver cannot decode
 * (TODO-106). Answering 200 with the cell left raw would be a silent wrong answer (and a
 * cacheable one), so the whole request fails. `detail` names only what the CALLER sent
 * (the path and its target); the driver error rides `cause`, logged, never on the wire.
 */
export class RelationResolutionError extends ApiError {
  constructor(public path: string, public target: string, cause: unknown) {
    super(
      500,
      `${PROBLEM_TYPE_BASE}relation-resolution-failed`,
      'Relation Resolution Failed',
      `Could not resolve "${path}" → "${target}"`,
      { relation: { path, target } },
    );
    this.name = 'RelationResolutionError';
    this.cause = cause;
  }
}

/** For the operator log only: a cause's stack when it has one, else the value itself. */
export function causeText(cause: unknown): unknown {
  return cause instanceof Error ? (cause.stack ?? cause.message) : cause;
}

/**
 * RESTRICTED_TERMS: which records of a table hold a restricted passage is being read
 * (restricted/withheld.ts), and until it is known a question about their text has no safe answer.
 * 503 with Retry-After: the reading goes on, and the same request succeeds once it is done.
 */
export class RestrictedNotReadyError extends ApiError {
  readonly retryAfterSeconds = 10;
  constructor(public table: string, cause?: unknown) {
    super(
      503,
      `${PROBLEM_TYPE_BASE}restricted-records-not-ready`,
      'Restricted Records Not Ready',
      `The records of "${table}" with restricted passages are still being read; ask again in a few seconds`,
      { table },
    );
    this.name = 'RestrictedNotReadyError';
    this.cause = cause;
  }
}

// The whole request outran REQUEST_TIMEOUT_MS (middleware/timeout.ts). 504 rather than 503:
// the race abandons the in-flight work rather than cancelling it, so from the client's point
// of view the upstream — the database — is what failed to answer in time.
export class TimeoutError extends ApiError {
  constructor(detail = 'The request took too long to process') {
    super(504, `${PROBLEM_TYPE_BASE}timeout`, 'Gateway Timeout', detail);
    this.name = 'TimeoutError';
  }
}

/**
 * An error that STOPS the request — the per-request query budget (429), its row/byte
 * budget (413, RCX-115/118) or a time limit
 * (504: a statement MariaDB killed at max_statement_time, or one refused past the request
 * deadline; db/pool.ts), or the restricted records not known yet (503). Best-effort code (the AV terms lookup) may skip what it cannot
 * read, but never one of these; relation resolution passes them through unwrapped
 * (resolve.service.ts asResolutionFailure). Swallowing them
 * answers 200 with silently missing data where the documented status is 429/504
 * (PUB-05 for the budget; RCD-26 review for the timeout).
 */
export function isRequestStop(error: unknown): boolean {
  return error instanceof BudgetExceededError
    || error instanceof ResponseTooLargeError
    || error instanceof TimeoutError
    || error instanceof RestrictedNotReadyError;
}
