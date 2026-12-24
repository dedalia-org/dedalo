/**
 * THE ONE OUTBOUND DOOR of the external subsystem.
 *
 * Every byte src/external sends leaves through `fetchExternalJson`, and
 * external_outbound_tripwire fails the build on any other `fetch(` /
 * `new Request(` under src/external/**. One door is what makes the order below
 * an INVARIANT rather than a habit.
 *
 * THE ORDER IS LOAD-BEARING. Each step exists because the step after it would
 * otherwise leak something:
 *
 *   0. the adapter's METHOD is GET or POST → `bad_config`   (NO socket). An
 *      external service is a SOURCE: Dédalo never writes to one
 *      (WC-2026-08-06-external-write-refusal, external_write_refusal_tripwire).
 *   0b. the request's WEIGHT — URL ≤ EXTERNAL_MAX_URL_CHARS (raw AND parsed),
 *      body ≤ EXTERNAL_MAX_BODY_CHARS → `request.budget_exceeded` (NO socket),
 *      before the URL is parsed, keyed or queued (RCY-255): what a queued call
 *      holds is bounded by construction.
 *   1. enabled + per-service kill switch  → `disabled`      (NO socket)
 *   2. circuit breaker for (service,origin) → `circuit_open` (NO socket) —
 *      checked on arrival AND again once a queued call gets its concurrency
 *      slot; a retry is also abandoned once the circuit has opened
 *   3. HOST ALLOWLIST, before any DNS lookup → `blocked_host` (NO socket, NO
 *      resolver traffic). The URL is assembled from the ontology, which is
 *      editable data; the operator's allowlist — not the ontology — decides
 *      where this server may go. An EMPTY allowlist refuses everything.
 *      (v6 curled an ontology field with ssl_verifypeer=false and followed
 *      redirects: SSRF plus MITM. The frozen PHP shared/core_functions.php
 *      DID hold an allowlist; assertPublicUrl does not.)
 *   4. assertPublicUrl → resolve + vet every address, then PIN the socket to a
 *      vetted one (`pinToVettedAddress`, self-checked) — the same pin every
 *      public-destination door uses (`fetchPinnedHop`, and the pinned
 *      `fetchGuardedText` built on it), so the name is never resolved a second
 *      time at connect (the DNS-rebinding window).
 *      An address the guard refuses → `blocked_host`; a name that does not
 *      resolve → `transport`: the service is out of reach, nothing was judged.
 *   5. attach the credential — ONLY NOW. Attaching it before 3/4 would let an
 *      ontology edit point the request at an attacker's host and exfiltrate it.
 *   6. fetch: redirect:'error' (a redirect re-chooses the target), ONE
 *      deadline per attempt from step 4's lookup to the body's last byte
 *      (openAttemptDeadline), Accept: application/json, a STREAMED byte
 *      ceiling, and the ADAPTER'S method (v6 sent a bodyless POST at a
 *      query-string URL and got away with it by accident).
 *   7. retry only on a SERVICE failure (breaker.ts isServiceFailure: timeout /
 *      transport / 408 / 429 / 5xx) — NEVER on another 4xx, which is an answer.
 *      Full jitter: random(0, base·2^attempt); Retry-After honoured.
 *   8. breaker update: 3 consecutive SERVICE-failed calls open it for the
 *      cooldown; half-open admits exactly one probe (which never retries, and
 *      which only the probe itself settles);
 *      success closes. A call that ended in an ANSWER ABOUT THE REQUEST (a 4xx,
 *      too_large) or a local verdict is NEUTRAL — neither counted nor reset, and
 *      a probe that ended so is released, not judged (breaker.ts header).
 *   9. a JSON parse failure is `protocol`, not `transport` — the connection
 *      worked, the contract did not.
 *
 * CONCURRENCY lives here rather than beside the row cache: the ceiling has to
 * hold for every caller of the door, including one that bypasses the cache.
 * Retries are inside the slot, so a retrying request cannot multiply the load a
 * struggling service is already failing under. The calls past the ceiling wait
 * in a BOUNDED line (`slot_queue.ts`, the engine's one per-key limiter): past its
 * length or its wait ceiling a call is refused `rate.limited` (reasons
 * `queue_full` / `wait_exceeded`), and a call whose `signal` fires leaves it
 * (`security.outbound_failed`, reason `aborted`, stage `limiter`). Those two, and
 * step 0b's `request.budget_exceeded`, are the door's only failures that are not
 * an `ExternalServiceError`: each is a verdict about LOAD or about the REQUEST,
 * reached before any socket, and none moves the breaker.
 *
 * COMPOSITION NOTE. The two security primitives of steps 4 and 6 are NOT
 * re-implemented here: the socket pin is ssrf_guard.ts `pinToVettedAddress` and
 * the streamed byte ceiling is its `readBytesCapped` — the same code under
 * `fetchPinnedHop` and `fetchBoundedText`, so a fix to either reaches every
 * outbound door at once. What this door adds is what those cannot express: the
 * allowlist, the classified error kinds, the breaker and the retry policy.
 */

import { catalogEntry } from '../config/catalog/index.ts';
import { readOptionalString } from '../config/readers.ts';
import { incrementCounter } from '../core/api/counter_store.ts';
import { DedaloError, isDedaloError } from '../core/errors/dedalo_error.ts';
import type { LimiterRelease } from '../core/harvest/origin_limiter.ts';
import type { PinnedFetchInit, SafeUrlResult } from '../core/security/ssrf_guard.ts';
import {
	assertPublicUrl,
	isUnresolvedRefusal,
	parseRetryAfterMs,
	pinToVettedAddress,
	readBytesCapped,
	untilAborted,
} from '../core/security/ssrf_guard.ts';
import {
	checkBreaker,
	isCircuitOpen,
	isServiceFailure,
	recordFailure,
	recordSuccess,
	releaseProbe,
} from './breaker.ts';
import type { ExternalRequestSpec, ExternalServiceModel } from './descriptor_types.ts';
import { type ExternalErrorFields, ExternalServiceError, originOf } from './errors.ts';
import { externalSettings } from './settings.ts';
import {
	acquireExternalSlot,
	externalLineKey,
	externalSlotsInFlight,
	externalSlotsWaiting,
} from './slot_queue.ts';

/** Base of the exponential backoff; the actual wait is uniform in [0, base·2^n). */
const RETRY_BASE_MS = 200;

/**
 * The ONLY verbs that may leave this door (step 0 — WC-2026-08-06-external-write-refusal).
 *
 * Dédalo never writes to an external service: a record service is a SOURCE. POST
 * is in the set because it is a read verb here — several catalogue APIs take a
 * query in a body — not because a body makes a mutation acceptable.
 *
 * The type already says `'GET' | 'POST'`, and this check is still load-bearing:
 * an adapter is DATA (descriptor_types.ts), so a cast, a generated adapter or a
 * value threaded in from config carries whatever it carries, and a `DELETE` that
 * reached the socket would already have destroyed a remote record by the time
 * anyone read the log.
 */
const READ_ONLY_METHODS: ReadonlySet<string> = new Set(['GET', 'POST']);

/** A service's own Retry-After is honoured, but never beyond this. */
const MAX_RETRY_AFTER_MS = 10_000;

/** Fetch init with the Bun-only TLS field the socket pin needs (ssrf_guard's own type). */
export type ExternalFetchInit = PinnedFetchInit;

export type ExternalFetchImpl = (url: string, init: ExternalFetchInit) => Promise<Response>;

/** Injectable seams. Tests supply all of them; production supplies none. */
export interface TransportDeps {
	readonly fetchImpl?: ExternalFetchImpl;
	readonly assertPublicUrlImpl?: (uri: string) => Promise<SafeUrlResult>;
	readonly now?: () => number;
	/** Uniform [0,1) source for the retry jitter. */
	readonly random?: () => number;
	readonly sleep?: (ms: number) => Promise<void>;
}

export interface ExternalFetchOptions {
	readonly model: ExternalServiceModel;
	readonly request: ExternalRequestSpec;
	readonly sectionTipo?: string;
	readonly remoteId?: string;
	readonly deps?: TransportDeps;
	/**
	 * Stops THIS call's wait for a slot (never a request already on the wire): the
	 * coalescing flight's own signal, aborted once no reader waits (shared_flight.ts).
	 * Undefined: the wait runs to its ceiling.
	 */
	readonly signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// Concurrency ceiling + its BOUNDED line — per (service, origin) (slot_queue.ts)
// ---------------------------------------------------------------------------

/** Slots in flight for one (service, origin) — observability for the gates. */
export function activeConcurrency(service: string, origin: string): number {
	return externalSlotsInFlight(externalLineKey(service, origin));
}

/** Callers waiting for a slot of one (service, origin) — observability for the gates. */
export function waitingForConcurrency(service: string, origin: string): number {
	return externalSlotsWaiting(externalLineKey(service, origin));
}

// ---------------------------------------------------------------------------
// Step 0b — the request's WEIGHT, before it is keyed, parsed or queued (RCY-255)
// ---------------------------------------------------------------------------

/**
 * The longest request URL this door sends, in characters (UTF-16 units — what the
 * string weighs here; the parsed, percent-encoded form is held to it too). A remote
 * answers a longer request line 414 anyway (8 KiB is the common front-end limit), so
 * nothing a service could answer is lost. Fixed, not a knob: it is a property of the
 * remote servers, not of the installation.
 */
export const EXTERNAL_MAX_URL_CHARS = 8 * 1024;

/** The largest request body this door sends (a POST search), in characters. */
export const EXTERNAL_MAX_BODY_CHARS = 64 * 1024;

function overWeight(bound: string, limit: number): DedaloError {
	return new DedaloError('request.budget_exceeded', {
		message: `external request: the ${bound} exceeds its fixed ceiling (${limit} characters) — refused before it is keyed, parsed or queued`,
		details: { bound, limit },
	});
}

/**
 * Refuse a request whose URL or body is past the door's ceiling — BEFORE a coalescing
 * key, a parsed URL or a place in the line is made from it, so a queued call never
 * holds more than the ceiling (`request.budget_exceeded`, a caller error: a narrower
 * request is served). Called by every builder that keys a request (search.ts) and by
 * the door itself.
 */
export function assertExternalRequestWeight(request: ExternalRequestSpec): void {
	if (request.url.length > EXTERNAL_MAX_URL_CHARS) {
		throw overWeight('external_url', EXTERNAL_MAX_URL_CHARS);
	}
	if (request.body !== undefined && request.body.length > EXTERNAL_MAX_BODY_CHARS) {
		throw overWeight('external_body', EXTERNAL_MAX_BODY_CHARS);
	}
}

/** The parsed form is held to the same ceiling: percent-encoding can lengthen a URL. */
function assertParsedUrlWeight(url: URL): void {
	if (url.href.length > EXTERNAL_MAX_URL_CHARS) {
		throw overWeight('external_url', EXTERNAL_MAX_URL_CHARS);
	}
}

// ---------------------------------------------------------------------------
// Steps 1 + 3 — the two refusals that happen before anything is resolved
// ---------------------------------------------------------------------------

/** Step 1: master switch, then the per-service kill switch. Throws `disabled`. */
function assertServiceEnabled(model: ExternalServiceModel, sectionTipo?: string): void {
	const external = externalSettings();
	if (!external.enabled) {
		throw new ExternalServiceError({
			service: model.service,
			kind: 'disabled',
			...(sectionTipo === undefined ? {} : { sectionTipo }),
			detail: 'DEDALO_EXTERNAL_ENABLED is off',
		});
	}
	if (external.disabledServices.includes(model.service.toLowerCase())) {
		throw new ExternalServiceError({
			service: model.service,
			kind: 'disabled',
			...(sectionTipo === undefined ? {} : { sectionTipo }),
			detail: 'named in DEDALO_EXTERNAL_DISABLED_SERVICES',
		});
	}
}

/**
 * Step 3: the operator's host allowlist, applied to a PARSED url and BEFORE any
 * resolution. This door is the ONLY place the allowlist is consulted: config.ts
 * parse checks an api_url's SHAPE only, and classification (is this section
 * external?) never asks where the server may go — it contacts nothing.
 *
 * Comparison is on the host NAME alone, case-insensitively: no scheme, no port,
 * no path, no wildcards. An empty allowlist refuses everything, by design.
 */
export function isAllowedExternalHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
	return externalSettings().allowedHosts.includes(host);
}

/** Parse + allowlist a URL, or throw `blocked_host`/`bad_config`. */
function parseAllowedUrl(model: ExternalServiceModel, rawUrl: string, sectionTipo?: string): URL {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new ExternalServiceError({
			service: model.service,
			kind: 'bad_config',
			...(sectionTipo === undefined ? {} : { sectionTipo }),
			detail: 'unparseable request URL',
		});
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new ExternalServiceError({
			service: model.service,
			kind: 'blocked_host',
			origin: originOf(url),
			...(sectionTipo === undefined ? {} : { sectionTipo }),
			detail: 'non-http(s) scheme',
		});
	}
	if (url.username !== '' || url.password !== '') {
		throw new ExternalServiceError({
			service: model.service,
			kind: 'blocked_host',
			origin: originOf(url),
			...(sectionTipo === undefined ? {} : { sectionTipo }),
			detail: 'URL carries embedded credentials',
		});
	}
	if (!isAllowedExternalHost(url.hostname)) {
		throw new ExternalServiceError({
			service: model.service,
			kind: 'blocked_host',
			origin: originOf(url),
			...(sectionTipo === undefined ? {} : { sectionTipo }),
			detail: 'host is not in DEDALO_EXTERNAL_ALLOWED_HOSTS',
		});
	}
	return url;
}

// ---------------------------------------------------------------------------
// Step 5 — the credential
// ---------------------------------------------------------------------------

/**
 * Attach the service's credential to an already-vetted request. The value comes
 * from the config readers on a `scope:'secret'` catalog entry and NEVER from
 * api_config — the ontology is editable data, so a credential that lived there
 * would be readable and writable by anyone who can catalogue.
 *
 * Called only after steps 3 and 4 have accepted the target.
 */
function attachCredential(model: ExternalServiceModel, url: URL, headers: Headers): void {
	const key = model.credentialCatalogKey;
	if (key === undefined) return;
	// A credential must be declared as a secret. `catalogEntry` throws on an
	// unknown key, so a typo in an adapter cannot silently mean "no credential".
	const entry = catalogEntry(key);
	if (entry.scope !== 'secret') {
		throw new ExternalServiceError({
			service: model.service,
			kind: 'bad_config',
			detail: `credential key ${key} is scope '${entry.scope}', not 'secret'`,
		});
	}
	const value = readOptionalString(key);
	if (value === undefined || value === '') return; // unset ⇒ an unauthenticated request
	// SEC7-119: refuse sending scope:'secret' credentials over plaintext http:// or non-default port.
	if (url.protocol !== 'https:' || (url.port !== '' && url.port !== '443')) {
		throw new ExternalServiceError({
			service: model.service,
			kind: 'blocked_host',
			detail: `refusing to attach secret credential over ${url.protocol}//${url.host}`,
		});
	}
	const scheme = model.credentialScheme ?? 'bearer';
	if (scheme === 'bearer') {
		headers.set('Authorization', `Bearer ${value}`);
		return;
	}
	if (scheme === 'header') {
		const name = model.credentialParam;
		if (name === undefined) {
			throw new ExternalServiceError({
				service: model.service,
				kind: 'bad_config',
				detail: "credentialScheme 'header' needs credentialParam",
			});
		}
		headers.set(name, value);
		return;
	}
	const param = model.credentialParam;
	if (param === undefined) {
		throw new ExternalServiceError({
			service: model.service,
			kind: 'bad_config',
			detail: "credentialScheme 'query' needs credentialParam",
		});
	}
	url.searchParams.set(param, value);
}

// ---------------------------------------------------------------------------
// Step 6 — the guarded read
// ---------------------------------------------------------------------------

/**
 * Read a response body with the shared STREAMED ceiling (`readBytesCapped`). Never
 * truncates into a value. The ceiling breach THROWS `external.too_large` directly
 * (typed at the point of knowledge through `onBreach`; the caller adds no
 * wrapping); any other stream failure is the caller's `transport`.
 */
async function readCapped(
	response: Response,
	maxBytes: number,
	coordinates: Omit<ExternalErrorFields, 'kind'>,
	signal: AbortSignal,
): Promise<string> {
	const { bytes } = await readBytesCapped(response, maxBytes, {
		// The attempt's deadline stops the BODY read too, whether or not the fetch
		// implementation wired its signal into the stream.
		signal,
		onBreach: (max) =>
			new ExternalServiceError({
				...coordinates,
				kind: 'too_large',
				detail: `response exceeds ${max} bytes`,
			}),
	});
	return new TextDecoder().decode(bytes);
}

/**
 * The socket pin (ssrf_guard `pinToVettedAddress`): address the first vetted IP
 * and keep the real host for SNI, certificate identity and the Host header. Any
 * refusal — no vetted address, or a pin that did not take — is `blocked_host`,
 * so it stays inside this door's classified kinds.
 */
function pinExternal(
	requestUrl: URL,
	vetted: SafeUrlResult,
	headers: Headers,
	init: ExternalFetchInit,
	coordinates: Omit<ExternalErrorFields, 'kind'>,
): void {
	const pinned = vetted.addresses[0];
	if (pinned === undefined) {
		throw new ExternalServiceError({
			...coordinates,
			kind: 'blocked_host',
			detail: 'no vetted address',
		});
	}
	try {
		pinToVettedAddress(requestUrl, pinned, headers, init);
	} catch (error) {
		throw new ExternalServiceError({
			...coordinates,
			kind: 'blocked_host',
			detail: 'socket pin failed',
			cause: error,
		});
	}
}

/**
 * `Retry-After` in ms, capped at this door's ceiling; null when absent or bogus. Read
 * by the guard's one parser (`parseRetryAfterMs`) — the harvesting door reads the
 * same header the same way and applies its own ceiling.
 */
function retryAfterMs(response: Response, now: number): number | null {
	const asked = parseRetryAfterMs(response.headers.get('retry-after'), now);
	return asked === null ? null : Math.min(asked, MAX_RETRY_AFTER_MS);
}

/**
 * Only these can be fixed by trying again — the SAME law that moves the breaker
 * (a retry and a breaker count both mean "the remote may be better next time").
 * A 4xx other than 408/429 is an ANSWER, never retried.
 */
const isRetryable = isServiceFailure;

/**
 * ONE attempt's TOTAL deadline — resolve + vet, connect, headers AND body. The
 * timer opens before step 4: a resolver that never answers (the guard's DNS
 * lookup) is a timeout of THIS attempt, never a slot held for ever, and a body
 * that trickles or stalls is cut at the same instant (readCapped's signal).
 *
 * The running job's stop is deliberately NOT composed in here (unlike the
 * harvesting door's openHopBudget): this door's result is SHARED — cache.ts
 * `inFlight` and search.ts `inFlightSearches` hand one in-flight fetch to every
 * caller that asks for the same key — so one job's stop would fail another
 * request's lookup. A caller's own stop belongs at its own wait, not here.
 */
interface AttemptDeadline {
	readonly signal: AbortSignal;
	/** The `timeout` error when the deadline fired, else null (the failure is the caller's to classify). */
	timedOut(
		coordinates: Omit<ExternalErrorFields, 'kind'>,
		cause: unknown,
	): ExternalServiceError | null;
	close(): void;
}

function openAttemptDeadline(timeoutMs: number): AttemptDeadline {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	return {
		signal: controller.signal,
		timedOut: (coordinates, cause) =>
			controller.signal.aborted
				? new ExternalServiceError({
						...coordinates,
						kind: 'timeout',
						detail: `aborted after ${timeoutMs}ms`,
						cause,
					})
				: null,
		close: () => clearTimeout(timer),
	};
}

/** ONE attempt: vet, pin, credential, fetch, cap — all under one deadline. Throws a classified error. */
async function attempt(
	options: ExternalFetchOptions,
	url: URL,
	deps: Required<Pick<TransportDeps, 'now'>> & TransportDeps,
): Promise<string> {
	const deadline = openAttemptDeadline(options.model.timeoutMs ?? externalSettings().timeoutMs);
	try {
		return await attemptWithin(options, url, deps, deadline);
	} finally {
		deadline.close();
	}
}

async function attemptWithin(
	options: ExternalFetchOptions,
	url: URL,
	deps: Required<Pick<TransportDeps, 'now'>> & TransportDeps,
	deadline: AttemptDeadline,
): Promise<string> {
	const { model, request, sectionTipo, remoteId } = options;
	const origin = originOf(url);
	const coordinates = {
		service: model.service,
		origin,
		...(sectionTipo === undefined ? {} : { sectionTipo }),
		...(remoteId === undefined ? {} : { remoteId }),
	};

	// Step 4 — resolve + vet, then pin. Under the deadline: the guard's DNS lookup
	// is raced against it (a resolver that never answers cannot hold the slot).
	const assertUrl = deps.assertPublicUrlImpl ?? assertPublicUrl;
	let vetted: SafeUrlResult;
	try {
		vetted = await untilAborted(assertUrl(url.toString()), deadline.signal);
	} catch (error) {
		throw (
			deadline.timedOut(coordinates, error) ??
			// A name that did not resolve is the service out of reach NOW, not a verdict on its
			// address: retried, counted by the breaker, and an outage to a publication (C49).
			new ExternalServiceError(
				isUnresolvedRefusal(error)
					? {
							...coordinates,
							kind: 'transport',
							detail: 'the host name did not resolve',
							cause: error,
						}
					: {
							...coordinates,
							kind: 'blocked_host',
							detail: 'refused by the SSRF guard',
							cause: error,
						},
			)
		);
	}

	// Step 5 — the credential, now that the target is vetted. Mutates a COPY of
	// the URL so a `query`-scheme credential never leaks into a log or a key.
	const requestUrl = new URL(url.toString());
	const headers = new Headers();
	headers.set('Accept', request.accept ?? 'application/json');
	if (request.contentType !== undefined) headers.set('Content-Type', request.contentType);
	attachCredential(model, requestUrl, headers);

	// The socket pin: when the host was a NAME, address the vetted IP directly.
	const init: ExternalFetchInit = { method: request.method, headers, redirect: 'error' };
	pinExternal(requestUrl, vetted, headers, init, coordinates);
	if (request.body !== undefined) init.body = request.body;

	init.signal = deadline.signal;
	const doFetch = deps.fetchImpl ?? ((target: string, i: ExternalFetchInit) => fetch(target, i));
	let response: Response;
	try {
		response = await untilAborted(doFetch(requestUrl.toString(), init), deadline.signal);
	} catch (error) {
		throw (
			deadline.timedOut(coordinates, error) ??
			new ExternalServiceError({
				...coordinates,
				kind: 'transport',
				detail: 'connection or redirect failure',
				cause: error,
			})
		);
	}
	if (!response.ok) {
		const asked = retryAfterMs(response, deps.now());
		// SEC7-120: release unread response stream/socket on non-2xx error.
		await response.body?.cancel().catch(() => {
			// swallow:cleanup best-effort response body cancel before throwing status error
		});
		throw new ExternalServiceError({
			...coordinates,
			kind: 'http_status',
			status: response.status,
			...(asked === null ? {} : { retryAfterMs: asked }),
		});
	}
	try {
		return await readCapped(response, externalSettings().maxBytes, coordinates, deadline.signal);
	} catch (error) {
		if (error instanceof ExternalServiceError) throw error; // too_large, already typed
		throw (
			deadline.timedOut(coordinates, error) ??
			new ExternalServiceError({
				...coordinates,
				kind: 'transport',
				detail: 'response stream failed',
				cause: error,
			})
		);
	}
}

/**
 * Fetch and decode ONE external JSON document, through all nine steps. Returns
 * the parsed payload; every failure is a classified `ExternalServiceError`, save
 * the three load/request verdicts the header names (step 0b, the bounded line).
 */
export async function fetchExternalJson(options: ExternalFetchOptions): Promise<unknown> {
	const { model, request, sectionTipo, remoteId } = options;
	const deps = { now: () => Date.now(), ...options.deps };

	// Step 0 — the METHOD, ahead of every other check because a mutating verb is
	// not a request this installation may make at all, whatever the switches say.
	// `bad_config`: the adapter is misdeclared, which is an operator's problem.
	if (!READ_ONLY_METHODS.has(request.method)) {
		throw new ExternalServiceError({
			service: model.service,
			kind: 'bad_config',
			origin: originOf(request.url),
			...(sectionTipo === undefined ? {} : { sectionTipo }),
			...(remoteId === undefined ? {} : { remoteId }),
			detail: `adapter asked for method '${request.method}' — external services are read-only sources`,
		});
	}

	// Step 0b — the request's weight, before it is parsed, keyed or queued (RCY-255).
	assertExternalRequestWeight(request);

	// Step 1 — before anything is parsed or resolved.
	assertServiceEnabled(model, sectionTipo);

	// Step 3 — allowlist BEFORE any DNS lookup (step 4 is the first resolver traffic).
	const url = parseAllowedUrl(model, request.url, sectionTipo);
	assertParsedUrlWeight(url);
	const origin = originOf(url);

	// Step 2 — the circuit, now that we know which origin it guards.
	const refuse = (): ExternalServiceError =>
		new ExternalServiceError({
			service: model.service,
			kind: 'circuit_open',
			origin,
			...(sectionTipo === undefined ? {} : { sectionTipo }),
			...(remoteId === undefined ? {} : { remoteId }),
		});
	const admitted = checkBreaker(model.service, origin, deps.now());
	if (admitted === 'open') throw refuse();

	// Steps 6-8, inside one concurrency slot so retries never widen the fan-out.
	const holdingSlot = async (): Promise<unknown> => {
		// STEP 2 AGAIN, for a call that WAITED for its slot (2026-09-24). A batch
		// caller hands this door thousands of calls at once; each passed the check
		// above while the circuit was still closed, then queued. Without this
		// re-check every queued call ran its full timeout × (1 + retries) against a
		// service the breaker had judged sick minutes earlier. A call that got its
		// slot at once re-checks a closed circuit and changes nothing; the probe is
		// never re-checked (its admission IS the probe).
		const verdict =
			admitted === 'probe' ? 'probe' : checkBreaker(model.service, origin, deps.now());
		if (verdict === 'open') throw refuse();
		const isProbe = verdict === 'probe';
		// A half-open probe is ONE attempt: retrying it would defeat the breaker.
		const maxAttempts = isProbe ? 1 : 1 + (model.retry ?? externalSettings().retryAttempts);
		let lastError: ExternalServiceError | undefined;
		// A probe MUST be settled on every exit path (breaker.ts:checkBreaker). The
		// two verdict-bearing exits set this; the `finally` below covers the rest —
		// an unclassified throw out of `attempt`, and the `protocol` throw that
		// deliberately does not touch the breaker. Without it, one such escape wedges
		// probeInFlight true FOREVER and the origin answers `open` until a restart.
		let probeSettled = !isProbe;
		try {
			for (let index = 0; index < maxAttempts; index++) {
				try {
					const text = await attempt(options, url, deps);
					recordSuccess(model.service, origin, deps.now()); // step 8: first success closes
					probeSettled = true;
					try {
						return JSON.parse(text) as unknown;
					} catch (error) {
						// Step 9 — the connection worked, the contract did not. NOT a
						// transport failure, so it is never retried and never opens the
						// circuit on the transport's behalf.
						throw new ExternalServiceError({
							service: model.service,
							kind: 'protocol',
							origin,
							...(sectionTipo === undefined ? {} : { sectionTipo }),
							...(remoteId === undefined ? {} : { remoteId }),
							detail: 'response is not JSON',
							cause: error,
						});
					}
				} catch (error) {
					if (!(error instanceof ExternalServiceError)) throw error;
					if (error.kind === 'protocol') throw error;
					lastError = error;
					// Step 7 — a 4xx is an answer; only the retryable kinds go round again.
					if (index + 1 >= maxAttempts || !isRetryable(error)) break;
					// …and never into a circuit that opened while this call was failing:
					// the breaker has judged the service sick; one more attempt from here
					// is load on a failing service, not a chance of an answer.
					if (isCircuitOpen(model.service, origin)) break;
					// Full jitter: uniform in [0, base·2^attempt). A fixed backoff makes
					// every waiting client retry in the same instant.
					const jitterCeiling = RETRY_BASE_MS * 2 ** index;
					const random = deps.random ?? Math.random;
					const waitMs = error.retryAfterMs ?? Math.floor(random() * jitterCeiling);
					const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
					await sleep(waitMs);
					// The backoff is where time passes: re-ask after it too.
					if (isCircuitOpen(model.service, origin)) break;
				}
			}
			// Step 8 — only evidence about the remote's HEALTH moves the breaker. An
			// answer about the request (400 for a bad id, 404, 401…) or a local
			// verdict (SSRF guard, credential declaration, byte ceiling) is neutral:
			// it neither counts nor resets, and a PROBE that ended so is released so
			// the next call probes (three 400s for one record opened the circuit for
			// every Zenon lookup on the install — 2026-09-24). Only the probe settles
			// the probe: a queued non-probe call that clears the flag lets a second
			// probe through.
			if (lastError !== undefined && !isServiceFailure(lastError)) {
				if (isProbe) releaseProbe(model.service, origin, deps.now());
			} else {
				recordFailure(model.service, origin, deps.now(), lastError, isProbe);
			}
			probeSettled = true;
			throw (
				lastError ?? new ExternalServiceError({ service: model.service, kind: 'transport', origin })
			);
		} finally {
			// Release WITHOUT counting a failure: nothing here learned anything about
			// the remote end, and counting a local defect would open the circuit for a
			// healthy origin after three requests (see breaker.ts:releaseProbe).
			if (!probeSettled) releaseProbe(model.service, origin, deps.now());
		}
	};
	const release = await waitForSlot(model.service, origin, admitted, options.signal, deps.now);
	try {
		return await holdingSlot();
	} finally {
		release();
	}
}

/**
 * Take a slot of the (service, origin) line (slot_queue.ts) — BOUNDED in length and in
 * wait, and left at once when `signal` fires. A call refused or stopped there reached
 * no socket and learned nothing about the remote, so the breaker is not moved; a call
 * admitted as the half-open PROBE gives the probe back (`releaseProbe`), or the circuit
 * would answer `open` until a restart. A refusal is COUNTED (`external_line_refusals`,
 * `GET /api/v1/counters`), never logged per call: a full line refuses many callers at
 * once, and a line per refusal would turn load into a log flood.
 */
async function waitForSlot(
	service: string,
	origin: string,
	admitted: 'closed' | 'probe',
	signal: AbortSignal | undefined,
	now: () => number,
): Promise<LimiterRelease> {
	try {
		return await acquireExternalSlot(externalLineKey(service, origin), signal);
	} catch (error) {
		if (admitted === 'probe') releaseProbe(service, origin, now());
		if (isDedaloError(error) && error.code === 'rate.limited') {
			incrementCounter('external_line_refusals');
		}
		throw error;
	}
}
