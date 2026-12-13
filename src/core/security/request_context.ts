/**
 * Request-scoped identity — the authenticated principal, session and request
 * metadata for the current request (PHP kept the "current user"/permissions in
 * per-request statics/globals; those must NOT be module-level values here).
 *
 * WHY THIS EXISTS (spec §4, request-isolation invariant): Bun is a long-lived
 * process, so "the current user" can never live at module scope — that would
 * bleed one caller's identity into every concurrent request. Instead the
 * identity lives in an AsyncLocalStorage scope opened ONCE per RQO at the
 * dispatch chokepoint (dispatchRqo), right beside the request-language scope,
 * seeded from the request's session. The principal is resolved a single time
 * there and reused, rather than re-resolved lazily in every handler.
 *
 * This mirrors the AsyncLocalStorage pattern already used for the effective
 * languages (core/resolve/request_lang.ts) and the transaction handle
 * (core/db/postgres.ts) — the boring, consistent choice (§2b).
 *
 * USAGE. The dominant pattern stays EXPLICIT: `principal` is threaded as a
 * parameter into resolvers (readSection(rqo, principal), getPermissions(...)),
 * which is testable and clear. This scope is the single seed-source and a
 * BACKSTOP for leaf/future code that has no parameter to reach for — NOT a
 * mandate to remove parameter threading. Outside any scope (unit tests calling
 * resolvers directly, timer/scheduler work) the accessors return undefined,
 * exactly as the language accessors fall back to defaults. A background job of
 * the job manager is NOT outside a scope: it runs under a job-owned context
 * pinned at submit (media/jobs.ts JobRunScope — the submitter's principal
 * snapshot, a null session, its own request id and refusal log).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { CurrentPasswordProof } from './current_password_proof.ts';
import type { FrontierRefusal } from './frontier_scope.ts';
import type { Principal } from './permissions.ts';
import type { RecordScopeLedger } from './scope_ledger.ts';
import type { Session } from './session_store.ts';

/** The identity + request metadata every request resolves against. */
export interface RequestContext {
	/** Resolved authorization identity (undefined for unauthenticated requests). */
	readonly principal?: Principal;
	/** The request's session row (null when the request carries no session). */
	readonly session: Session | null;
	/** Unique id for this request (logging/correlation). */
	readonly requestId: string;
	/** Best-effort client IP (throttle/audit; never an authorization input). */
	readonly clientIp: string;
	/**
	 * ACL narrowings this request suffered at a section frontier — appended by
	 * security/frontier_scope.ts noteFrontierRefusal, read by the envelope
	 * layer so a narrowed `ok:true` answer carries its `notices[]` entry.
	 *
	 * MUTABLE ON PURPOSE, and the ONE mutable (reassignable) FIELD here — the
	 * two ledgers below are readonly REFERENCES to mutable objects. The refusal
	 * happens deep in the assembler / the export walk, far below any layer that
	 * could pass it upward as a return value; the scope object is created once
	 * per request by dispatchRqo, so appending to it is request-scoped BY
	 * CONSTRUCTION — no module state, no cross-request bleed, nothing to clear.
	 * Absent until the first refusal: a request that narrowed nothing carries
	 * no array at all — which is why a derived context must FORWARD it with a
	 * getter/setter pair (read_floor.ts asCaller), never copy it.
	 */
	frontierRefusals?: FrontierRefusal[];
	/**
	 * The STAGED machine-name config collector
	 * (section_record/staged_config_notices.ts): the ontology records whose
	 * committed write left their machine-name configuration incomplete, drained
	 * into the request's `notices[]` by the dispatch chokepoint. A readonly
	 * REFERENCE to a mutable object (contents appended at COMMIT, far below the
	 * door), created EAGERLY by dispatchRqo for every action — unlike
	 * `frontierRefusals`, present from the start. A SPREAD-derived context
	 * (`{...ctx}`, select_family.ts's label read) carries the SAME object by
	 * construction; a context built as a FRESH object literal carries it only
	 * if it forwards the field by hand (read_floor.ts asCaller does). A literal
	 * that omits it (diffusion/export/grid.ts's read-only export scope) has NO
	 * collector: a staged write below it would be counted + logged, not
	 * noticed — harmless there (no write runs below it). Absent outside a
	 * dispatched request unless `withStagedConfigCollector` opened one: a
	 * staged write there is still counted + logged, just not noticed.
	 */
	readonly stagedConfig?: StagedConfigCollector;
	/**
	 * The record-scope ledger (security/scope_ledger.ts): whether the one
	 * record-scope predicate ran in this request and which records it admitted.
	 * Created by the dispatch door per request; MUTABLE for the same reason as
	 * `frontierRefusals` (the predicate runs far below the door), request-scoped
	 * by construction. Absent outside a dispatched request — the checks then
	 * judge nothing.
	 */
	readonly recordScope?: RecordScopeLedger;
	/**
	 * The process-local surface this request came through, when it is not the
	 * web: ONLY the stand-alone MCP stdio server sets `'mcp_stdio'`
	 * (ai/mcp/server.ts). Doors that serve the operator's own machine and
	 * nobody else (the MCP media import drop-box, RCX-032) refuse every request
	 * without it — the web, the in-app assistant and its bridge never carry it.
	 * Gate: test/unit/mcp_stdio_surface_tripwire.test.ts (one setter).
	 */
	readonly surface?: 'mcp_stdio';
	/**
	 * The dispatched action is classified `idempotent` (api/dispatch.ts
	 * ACTION_IDEMPOTENCY): it runs OFF the idempotency ledger, so a transport
	 * resend EXECUTES it again. Set by the dispatch door only. A door whose work
	 * must not repeat on a resend asks it and refuses — the AI spend door
	 * (security/ai_spend.ts, RCY-125: a resend re-charged the budget and re-sent
	 * the query to the model). Absent outside a dispatched request.
	 */
	readonly resendReexecutes?: boolean;
	/**
	 * The request's CURRENT-PASSWORD PROOF (RCY-160 — security/current_password_proof.ts):
	 * the RQO's `current_password`, taken OUT of the RQO by the dispatch door before
	 * anything logs or fingerprints it. Read by the one guard that needs it
	 * (security/recovery_email_change.ts). Set by the dispatch door only; every other
	 * context (a job, a replay, a scheduler) is a fresh literal and carries none.
	 */
	readonly currentPasswordProof?: CurrentPasswordProof;
}

/**
 * The staged machine-name config collector's shape (RequestContext
 * `stagedConfig`): record address key → the record. Declared HERE, structurally,
 * so the security layer imports nothing from the write path; its one writer and
 * reader is section_record/staged_config_notices.ts.
 */
export interface StagedConfigCollector {
	readonly records: Map<string, { table: string; sectionTipo: string; sectionId: number }>;
}

const requestContextStore = new AsyncLocalStorage<RequestContext>();

/** Run `fn` with the given request context in scope for its whole async tree. */
export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
	return requestContextStore.run(context, fn);
}

/** The current request context, or undefined outside any request scope. */
export function currentRequestContext(): RequestContext | undefined {
	return requestContextStore.getStore();
}

/**
 * The resolved principal for the current request, or undefined when
 * unauthenticated or called outside a request scope. A BACKSTOP: prefer the
 * explicitly-threaded `principal` parameter where one is available.
 */
export function currentPrincipal(): Principal | undefined {
	return requestContextStore.getStore()?.principal;
}

/**
 * The current request's correlation id — the envelope's `request_id`. Empty
 * outside any request scope (a direct resolver call in a unit test), exactly
 * like the language accessors falling back to their defaults. Read by leaf
 * modules that build an `ok(...)` envelope but are called without the API
 * context (section/read_facade.ts, area/read.ts, section/record/temporal.ts).
 */
export function currentRequestId(): string {
	return requestContextStore.getStore()?.requestId ?? '';
}

/** The current request's session, or undefined outside any request scope. */
export function currentSession(): Session | null | undefined {
	return requestContextStore.getStore()?.session;
}
