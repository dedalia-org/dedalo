# CONVENTIONS — error handling, logging, module linking

Codifies two conventions the foundation audit found divergent-by-subsystem
(S3-36: silent catch-swallows vs console calls; S3-37: `await import()` sites
with undocumented rationales). Both are now GATED: every swallow and every
dynamic import states its disposition / rationale in a form the AST censuses
read, and the sites that predate the gates are frozen in shrink-only per-file
baselines (`catch_disposition_census`, `console_ratchet`, `lazy_scc_tripwire`,
`json_parse_cast_census` — engineering/TRIPWIRES.md). The censuses read the
ENGINE corpus: `src/**` and `tools/<tool>/server/**`; `scripts/`, `client/`
and the tests are outside them, and this document is review guidance there. A
NEW site in the corpus carries a disposition or tag the censuses accept, and
passes their structural bans, or it does not merge; the guidance marked
"review guidance, ungated" below is a reviewer's judgement, not a gate. Bringing
a frozen site up to it when its file is touched is the aspiration, not a gate.

## 1. Error handling & logging (S3-36)

The operator's question is always: **"no data, or swallowed failure?"** Every
catch must leave that answerable.

**The default is to PROPAGATE — loud and TYPED.** Uncovered scope, contract
violations and impossible states THROW a `DedaloError` carrying a REGISTERED code
(`src/core/errors/registry.ts` — the only place a code may be born; grammar
`<domain>.<condition>`), with the module and the input in the message and in
`coordinates`: `throw new DedaloError('engine.uncovered_scope', {message:
'search conform: model X declares no searchBuilder family…', coordinates:
{tipo}})`. Throws become error responses through the SINGLE CONVERTER
(`src/core/errors/convert.ts`: `toDedaloError` → `toErrorEnvelope` /
`toStructuredErr` / `toStreamFrame`) — no handler, helper or route builds a
failure body of its own. An untyped `throw new Error` is still loud, and
`toDedaloError` classifies it as `internal.unexpected`; it is a debt, not a
convention. A catch that rethrows, or that RETURNS a value carrying the caught
error, propagates. The process-level unhandledRejection guard (S1-15) makes
escaped rejections loud, never fatal. Canon: engineering/ERRORS_SPEC.md.

**Write paths never absorb integrity errors** (P3, 2026-08-15 — ERRORS_SPEC
§8). Between "the client asked to persist X" and COMMIT, every failure — a
caller fault typed under its own code, or a contract violation typed
`internal.invariant` — propagates out of `withTransaction` and rolls the
transaction back. A catch on a write path may not turn a throw into a soft
`{ok:false}`; the write-failure gates (`matrix_write_failure_native`,
`save_component_failure_native`) hold that mechanically.

**An AUTHORITATIVE reader should not swallow** (review guidance — no gate can
tell which readers are authoritative; the bans below are what is enforced). A
reader is authoritative when what it reads is durable state that feeds a write,
a delete, a prune, a refusal or a report — a stored record, a manifest, a lock,
a ledger, a directory listing a sweep acts on. When it cannot read, it should
THROW a `DedaloError` or RETURN a typed `unavailable` outcome CARRYING the
caught error (a value that carries the error propagates it); it must never
answer with an empty value its caller would take as "there is nothing" (an
empty list a prune then acts on is a deletion — that part IS gated, below: a
swallow may answer only an absence). The typed form of `unavailable` is
`Readout<T>` (`src/core/errors/outcome.ts`: `{kind:'ok', value}` |
`{kind:'unavailable', code, cause}`). A reader judged authoritative is LISTED in
`engineering/authoritative_readers.json` with the `*_native` fault-injection test
that proves it — the fs/DB call under it throws, and the test asserts the throw
(the error propagates, typed or raw) or `unavailable`, never an empty answer
(gate: `authoritative_reader_registry`, which holds the wiring and the answer's
shape; which readers are authoritative stays the reviewer's judgement).

**Every other swallow has exactly one disposition, from a closed set:**

| Disposition | When | How it is written |
|---|---|---|
| **probe** | The catch IS the answer, and what it returns is OUTSIDE the success domain (`null`, `undefined`, a typed miss) — `JSON.parse`-to-detect, a feature probe. A probe that narrows the caught error first (rethrows everything but `ENOENT`) may answer with the domain value that error means. | `// swallow:probe <reason>` in the handler |
| **cleanup** | A void side effect after the outcome is already decided — removing a temp file, closing a handle, a fire-and-forget promise nobody awaits. | `// swallow:cleanup <reason>` in the handler, or `ignoreRejection(promise)` |
| **degraded** | An OPTIONAL subsystem failed and the caller goes on without it (RAG enqueue, a cache warm-up, an unconfigured service). | `reportDegraded(subsystem, event, error)` as an UNCONDITIONAL top-level statement of the handler, reached on every path (only a narrowing throw may precede it; a `return`, `break` or `continue` before it skips it) — COUNTED (`degraded_total`, `degraded_<subsystem>_<event>`) and logged; one under an `if` reports only sometimes and is no disposition. `subsystem` / `event` are fixed labels (lower-case words, no digits): coordinates go in the logged error |

`reportDegraded` and `ignoreRejection` live in `src/core/errors/swallow.ts`. The
reason after `swallow:probe` / `swallow:cleanup` says what the caller gets
instead; a thin one (`todo`, `later`, under three words) is refused. There is
no fourth disposition: a catch that only logs, or returns `[]` from a reader
that feeds a decision, is not "best effort" — it is the swallowed failure this
section exists to prevent.

**The structural bans.** A `probe` or `degraded` handler answers only an
ABSENCE — `null`, `undefined`, `void x` — for any error it has not POSITIVELY
IDENTIFIED. A value is allowed only where a test that reads the error has
selected that error: behind a guard `if (e.code !== 'ENOENT') throw e;` (or `if
(!(e instanceof NotFound)) throw e;`), in the branch a positive test selects (`if
(e instanceof NotFound) return [];`, the else of a negative one), or in a `case`
of a `switch` on the error. A throw for SOME errors is not enough: `if (e.code
=== 'EACCES') throw e; return []` still answers `[]` for EIO. A test every
error passes identifies nothing: `e === undefined`, `typeof e === 'object'`, `e
instanceof Error`, `'code' in e`, `String(e)`. Each branch of a returned `?:` or
logical is judged alone: `return strict ? e : []` forwards the error on one
path and swallows it on the other. An operand that does not read the error may only
narrow a positive test (`&&`) or widen a negative one (`||`): `!force && e.code
!== 'ENOENT'` throws nothing when forced. The rule is an ALLOWLIST, because the spellings of an empty are endless:
`[]`, `{ rows: [], total: 0 }`, `empty()`, `Object.create(null)`,
`Promise.resolve([])`, `false`, `-0` are all values the caller may act on as
data, and all are refused. Every value the handler can leave counts: returned
(every branch of a `?:` or a logical, a sequence's last), returned through a
name (allowed only when every declaration and assignment of that name in the
module is an absence — an imported name, a parameter, a loop variable or a
destructured name never is), assigned in the handler, or left behind by falling
through to a variable the `try` assigned or filled (`rows.push(…)`, also inside a
callback: `read().forEach((r) => rows.push(r))`) when that variable is a local or
parameter of the enclosing function and ever holds a value (a module-level cache
or queue the `try` fills is state, not an answer). A module-local helper that drops what it is handed (`function emptyOn(e)
{ return []; }`) is judged as the swallow it is: `return emptyOn(e)` forwards
nothing, and so does a logging door (`console.*`, `logError` — they write what
they are handed and answer `void`): `.catch((e) => logError(toDedaloError(e)))`
is a log-and-swallow. HONEST LIMIT: a value that carries the error counts as forwarding it,
so an object holding both an empty and the error (`{ rows: [], detail: String(e)
}`) passes — the shape a typed `unavailable` outcome also has. An unnarrowed
value is indistinguishable from "nothing there". The ban holds for `probe` AND
`degraded` alike: an optional subsystem that went away answers
`null`/`undefined`, never a value its caller could act on. A `cleanup` answers no value at all (only
`undefined` or `void x` — `.catch(() => void unlink(tmp))`; a bare side-effect
call only when the `.catch(...)` result is discarded, `p.catch(() =>
unlink(tmp));`) — a handler that decides what the caller holds is not a cleanup.

A tag or a `reportDegraded()` call belongs to the INNERMOST handler (or nested
function) that holds it: an annotated inner cleanup never states the outer
handler's disposition. A handler passed BY REFERENCE (`.catch(ignore)`,
`.then(ok, onFail)`) is a handler too: a module-local function is judged by its
body (and tagged there); a failure continuation the enclosing function was
handed (`.catch(reject)`) forwards; anything else (`.catch(console.error)`, an
imported handler) swallows. Only a VALUE position carries the error onward —
`return e.code === 'X' ? [] : null` reads the error to decide, and answers
`[]` or `null`, never the error.

`catch_disposition_census` enforces the dispositions, the reason grammar and
these bans; the swallows that predate it are frozen per file, shrink-only, and
the ZERO_TIER prefixes (request chokepoints, security, tools dispatch, write
path, DB layer — `scripts/lib/throw_census.ts`) admit no new unannotated one. A
MOVE is not new: every site carries a fingerprint (the name of the innermost
declaration enclosing it plus its source text, comments stripped, hashed — so a
boilerplate `catch { return null; }` copied into another function is a NEW
site), and a file whose rise is made only of sites that vanished elsewhere is a
relocation, banked with a reason naming what moved where. A "trade" — a new
swallow paid for by a fix elsewhere, in another file or the same one — has a
fingerprint frozen nowhere: it is growth, refused outright in a zero-tier
prefix. So is a TOUCHED frozen site: editing its handler text, or renaming the
declaration that encloses it, re-judges it as new — in a zero-tier prefix, give
it its disposition in the same change (which takes it out of the count). WHICH readers are authoritative is a reviewer's judgement, not the
gate's: the gate holds the bans for every swallow instead, so an authoritative
reader that swallows can at best answer `null`. That its caller must then refuse
to act is review guidance, ungated.

**One logger** (P3-3, `src/core/log/`): `emit({severity, subsystem, event,
fields, error?, requestId?})` writes every engine line as `[subsystem] event
key=value … [req <id>]`, or as one JSON object per line when
`DEDALO_LOG_FORMAT=json`. `event` is a NAME (`[a-z0-9_:.-]+`, anything else is
normalized), never a sentence; everything variable is a FIELD, and a field value
is escaped (control characters, ANSI, U+2028/2029) and capped (256), a URL
reduced to its origin — so caller-chosen text can never forge or split a line.
Text a client sent before auth (an unknown action, a slow request's api) is
logged only through `actionIdentifier`: an identifier, or `<not-an-identifier:N
chars>`. `logError(error, {subsystem, requestId})` (`src/core/errors/log.ts`),
`logApiAccess` (`src/core/api/access_log.ts`) and `reportDegraded`
(`src/core/errors/swallow.ts`) are its producers; prefer them to a bare
`console.*` on any path that already has a typed error. Each event ticks
`log_events_total`, `log_<severity>_total` and `log_event_<event>`. Where a
line GOES is the sink's business: `setLogSink(make)` (`src/core/log/sink.ts`)
stacks a sink over the previous one and returns its restorer — the ONE console
redirect (the MCP stdio server's stderr, the installer's redaction and capture
ring all use it); `console_ratchet` refuses any other file that reassigns a
`console` method. Never log secrets or full record payloads. `console.*` calls
are frozen per file by `console_ratchet` (shrink-only; CLI/TTY entrypoints and
the sink are its only reasoned exemptions): a new line goes through `emit` or a
producer.

**Outbound subsystems name the counterparty, and only the ORIGIN of it.** The
external-services subsystem (`src/external/`, engineering/EXTERNAL_SPEC.md)
fixes its grammar in code — `formatExternalError` builds every line as:

```
[external:<service>] <kind> origin=<scheme://host> [status=<n>] [section=<tipo>] [id=<remote id>] [detail]
```

The subsystem tag carries the SERVICE (`[external:zenon]`, `[external:unknown]`
before resolution) because "an outbound call failed" is unactionable when four
catalogues are bound; `<kind>` is the closed taxonomy ordered by how far the
attempt got, which answers the second operator question an outbound path
raises — not only "no data or swallowed failure?" but "how far did it get?".
**A full URL is never stored on the error and never logged**: a record
request's query string holds the remote id and the field set, a search
request's holds what a cataloguer typed, and neither belongs in a log —
`originOf()` is the only permitted rendering of a target. `console.warn` for
degraded-but-expected (`not_found`, `circuit_open`, `disabled`, `timeout`),
`console.error` for a contract/configuration failure an operator must fix.

## 2. Dynamic imports (S3-37)

Default is a STATIC import — the dependency graph must be statically
readable (tripwires and reviewers reason over it). `await import()` is legal
for exactly FOUR rationales; a new site states which one in a nearby
comment, or it does not merge:

1. **CYCLE-BREAKING at a registration/chokepoint seam.** A low-level
   chokepoint that must call up-stack (write chokepoint → cache
   invalidation targets in `section_record/save_event.ts`; structure-context
   stamp → `tools/registry.ts`). The import is the inversion — the callee
   will itself adopt the chokepoint. Prefer boot-time handler REGISTRATION
   (the cache_invalidation / RAG-hook pattern) where practical; WS-C's
   dispatch extraction converts most of these back to static imports.
2. **SANCTIONED BOUNDARY SEAM into an optional/heavy subsystem.** Core
   reaches `src/diffusion/**` only through lazy imports of the
   `diffusion/api/` facade (enforced: `test/unit/diffusion_boundaries.test.ts`
   + `test/unit/boundary_seam_tripwire.test.ts`); same posture for **core→ai**
   (`src/ai/api/`, 2026-12-20: RAG off ⇒ the RAG handlers and write hooks
   never load) and for
   **core→external** (`src/external/api/`, 2026-08-05): each is a PEER of core,
   so a STATIC value edge from core into it would fuse the two into one import
   component — the S2-20 defect class the SCC tripwire exists to prevent — and
   an installation with the subsystem off (no RAG, no assistant — nearly all
   of them) would still load its pools and providers at boot. The TYPE import stays static: it is erased,
   and the SCC gate excludes `import type`. The laziness IS the boundary: an
   unconfigured subsystem must cost nothing at boot. MEASURED, not trusted:
   `test/unit/peer_boot_closure_tripwire.test.ts` computes the static closure
   of the boot: `src/server.ts`, `src/write_process_boot.ts`, every
   `src/core/**` module and every `tools/<tool>/server/index.ts` (the tool
   loader imports each at boot). An `import()` the module evaluates with
   itself (top level, an IIFE, a module-scope promise or iteration callback)
   counts as static. The gate holds that closure free of every peer module
   except two reasoned kinds, each a table in the gate (the one place they are
   listed): a PEER LEAF (`PEER_LEAVES`) under `<peer>/api/` whose own closure
   loads no peer module but other leaves (the AI switches, read BEFORE a facade
   so a disabled peer refuses with its typed code and is never evaluated, are
   one), and an ACCEPTED FACADE (`BOOT_ACCEPTED_FACADES`) whose closure every
   install evaluates on purpose (its closure is judged for OTHER peers). A
   boot-time `import()` with a computed specifier fails the gate closed. The
   same gate measures the switches as an outcome: with RAG and the assistant
   off, a child process that runs every `dd_rag_api` and `dd_mcp_api` action,
   the capability flags, the write process's RAG registration and the boot's
   reconcile registration loads no AI module but the leaves and the pinned,
   pool-free RAG reconcile definition. The facades a request can reach join the boot warm-up
   (rationale 4; `core/api/peer_warm_set.ts` `bootWarmPlan`, which states per
   facade when it is planned and why). The AI identify facade is always
   warmed: its get_proposals action has no switch of its own. Its closure holds
   the vector store module, which builds its pool lazily via `ragPool()` (Q2.4),
   so a RAG-off boot constructs no SQL client.
3. **RARELY-HIT / TOOL-SCALE lazy loading.** Per-action tool handlers and
   cold paths (delete-record media moves loading `node:fs`) defer module
   cost to first use so boot and the hot read path stay lean.
4. **BOOT WARM-UP.** Exactly ONE site: `server.ts warmCoreModuleGraph()`
   serially evaluates the whole src/core graph (and the peer facades a
   request can reach) before listening, so no
   request-time concurrent module evaluation can TDZ-poison the process
   (the first-load race, 2026-07-07). Its list is `bootWarmPlan`'s: the core
   file tree itself (every target a legal static member of the core graph, so
   no SCC edge is added), then the `<peer>/api/` facades
   `core/api/peer_warm_set.ts` plans — facades, never peer internals, pinned
   by `peer_boot_closure_tripwire`. Do not add a second site.

**The rationale TAG.** A dynamic import states its rationale in a comment the
`lazy_scc_tripwire` parses:

```ts
// lazy:boundary core reaches the diffusion facade only lazily (RAG off loads nothing)
const { publish } = await import('../../diffusion/api/index.ts');
```

Grammar: `lazy:<rationale> <reason>`, where `<rationale>` is `cycle` (1),
`boundary` (2), `cold` (3) or `warmup` (4) and `<reason>` is at least three
words. The tag sits in the run of comments alone on their line directly above
the statement that holds the `import()`, or on any line of that statement (a
comment trailing the PREVIOUS statement is that statement's); one tag covers every
`import()` of its statement. A malformed tag (unknown rationale, no reason) is
red; `warmup` may appear in `src/server.ts` only. A tag inside a nested
callback or statement is that owner's: it does not cover an `import()` of the
enclosing statement. The untagged sites that predate the
grammar are frozen per file (shrink-only). The same gate computes the strongly
connected components of the module graph INCLUDING `import()` edges — the
cycles `import_scc_tripwire` cannot see, because it reads static edges only —
and holds them to a reasoned, shrink-only allowlist
(`engineering/lazy_scc_allowlist.json`) — each knot's members AND the set of
lazy edges inside it, so a new `import()` between two files already in a knot
is red too: a lazy import may break an evaluation cycle, but it does not
dissolve the dependency knot. A `lazy:cycle` tag must name a REAL cycle: its
target must reach the importer through static imports (zero tolerance — a
`cycle` tag on an edge a static import would not close is a false rationale);
a `lazy:boundary` tag must cross a subsystem (`src/<area>` or `tools/<tool>`).
HONEST LIMIT: `cold` is a claim about traffic and cannot be verified.

Anything else — importing dynamically out of habit, or to paper over a
cycle that indicates wrong layering — is a defect: fix the layering.
Tripwires scan RAW SOURCE (not the runtime graph) precisely because dynamic
edges are invisible to static analysis; keep seam-class imports inside their
ledgered files or the gates fail.

## 3. Test-only exports (plan Q6.3)

A production module in `src/` or `tools/<tool>/server/` exports what PRODUCTION
code uses. Every other export is dead code that only looks alive, and
`knip_unused_export_census` counts it. It reads knip's module graph in production
mode (`knip.jsonc`, `scripts/lib/knip_census.ts`), where a test is not an entry. It
also counts two more kinds of site:

- a whole module that only tests reach. `dead_module_tripwire` treats it as alive,
  because it roots the suite;
- an export behind one of knip's escape tags (`@internal`, `@public`, `@beta`,
  `@alias`), which knip never reports. Do not tag an export to quiet the census:
  use `__test`.

A gate that needs an internal symbol (a pure helper, a constant, a parser stage)
reaches it through ONE export, `__test`:

```ts
export const __test = { normalizeEntry, MAX_DEPTH };
```

and imports it as `import { __test } from '…/module.ts'`. That one name is not
counted, and the gate holds what it may hold:

- It is a `const` initialised by an object literal of references to the module's
  OWN bindings. An imported binding would keep another module's export alive.
- A test imports it, and EACH member is read by some test (`__test.x`, or
  destructured). A member no test reads is dead code parked inside the object.
- The module's own code uses each member. One that only a test runs is production code
  no request reaches, with a green test beside it: delete it and test what production
  runs. An inspector or a reset of module state is the exception, named with its reason
  in the census (`TEST_ONLY_MEMBERS`, shrink-only).

A NEW unused export is a regression. Delete it, or move it under `__test` if a
test genuinely needs it. Moving or renaming an export is a relocation, banked with
`--reason`.
