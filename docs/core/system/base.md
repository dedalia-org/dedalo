# Bootstrap

> See also: [Architecture overview](../architecture_overview.md) ·
> [Sections](../sections/index.md) · [Components](../components/index.md) ·
> [The engine layer](common.md)

How the Dédalo server starts: the config catalog, the module graph, the component
registry and the process entry point. There is no loader and no autoloader: the
modules load as a plain import graph, and `startServer()` then runs an ordered
sequence before anything listens.

## Role

Booting is four things, in order:

1. **The refusal.** `src/boot_refusal.ts` is the first import of `src/server.ts`. An
   engine that is not installed stops there with exit code 78, which the supervisors
   do not restart
   ([Fail-closed boot](../../development/ts_install_internals.md#fail-closed-boot)).
2. **Config.** `src/config/env.ts` reads `../private/.env`; `src/config/config.ts`
   builds the frozen, typed config catalog once at import. A missing required key
   throws at boot — a misconfigured server refuses to start rather than failing
   at the first request.
3. **The module graph.** Every symbol is reached by an explicit `import`. The
   dependency order *is* the import graph, resolved statically at load. A missing
   symbol is a load error, not a runtime resolution miss.
4. **The process entry.** `startServer()` checks, migrates and wires, and only then
   opens the **unix socket** — the reverse proxy owns TCP. Each request gets its own
   `RequestContext`.

```text
bun src/server.ts
 ├─ import src/boot_refusal.ts      → not installed: exit 78
 ├─ import src/config/config.ts
 │    └─ import src/config/env.ts   → read ../private/.env (requireEnv throws on a missing key)
 │       → build + freeze the config catalog once
 ├─ import src/core/…               (the module graph resolves statically as files are imported)
 │    └─ src/core/components/registry.ts runs its load-time integrity check
 └─ startServer()
      ├─ refuse to start (exit 78)     → not installed · a folder outside the writable
      │                                  roots · a database that is not UTF-8 · a bad dev listener
      ├─ write the boot marker, evaluate the core module graph (a failure exits 1)
      ├─ runBootSchemaPreamble()       → the boot migrations
      ├─ registerWriteProcessHooks()   → RAG, publication on delete, media index, account runs
      ├─ sweepers, schedulers, media folders and web-server rules
      ├─ check the processes folder's mount (a failure exits 1), publish the client copy
      └─ bind the unix socket          → then the optional dev TCP listener
```

- **While the database does not answer**, nothing is migrated: a holding listener
  answers `/health` with the reason, and every other request with `db.unreachable`
  (HTTP 503). The boot goes on by itself when the database answers.
- `registerWriteProcessHooks()` (`src/write_process_boot.ts`) is the one list of hooks
  a process that writes records must register. The stand-alone MCP server runs the same
  list.
- A new boot step goes inside `startServer()`, before the socket is bound if requests
  depend on it.

!!! warning "The module graph cannot be redirected at runtime"
    There is no name→path resolver and no dynamic include. A compromised config
    value cannot make the server load a different module: the graph is static.
    This removes an entire class of attack surface rather than guarding it.

## Files & structure

The bootstrap-adjacent files are few:

```text
src/
├── config/
│   ├── env.ts        # ../private/.env loader (readEnv / requireEnv)
│   └── config.ts     # the frozen typed config catalog (built once at import)
├── server.ts         # Bun.serve entry (unix socket) + per-request RequestContext
└── core/
    └── components/
        └── registry.ts   # model → descriptor map
```

!!! warning "Configuration has exactly one door"
    `src/config/config.ts` is the only module the rest of the codebase reads
    configuration from. **Nothing else may touch `process.env` or the `.env` file
    directly** — a tripwire fails the build on any `process.env.` outside
    `src/config/`. `../private/.env` is append-only: documented keys only.

    Secrets and per-instance settings live *outside* the web root, in a sibling
    `private/` directory.

## The registry

"Given a model, find its behavior" is answered by the **component registry**, not
by a class lookup:

- every component model lives in
  `src/core/components/component_<model>/descriptor.ts` and is imported and listed
  once in `src/core/components/registry.ts`;
- `getComponentModel(model)` returns the descriptor — `column`,
  `classSupportsTranslation`, `resolveData`, `search`, `alias`, … — that the
  horizontal engines read;
- the registry build runs **at import** and **throws** on a duplicate model, or on
  an alias pointing at a model that does not exist or stores nothing.

A broken registry is therefore a boot failure, not a surprise on some request in
production three weeks later.

Tools and diffusion resolve through their own registries and serving layers
(`src/core/tools/`, `src/diffusion/api/`), not through a shared loader.

## The surface

### Config — `src/config/env.ts`, `src/config/config.ts`

| symbol | purpose |
| --- | --- |
| `readEnv(key, fallback?)` | Read one env value (process env wins over `../private/.env`, then the fallback). |
| `requireEnv(key)` | Like `readEnv`, but throws a clear boot-time error when the key is missing or empty. |
| `config` | The frozen `DedaloConfig` catalog (db, server, menu, tools, media, …), built once at import. |

### Registry — `src/core/components/registry.ts`

| symbol | purpose |
| --- | --- |
| `getComponentModel(model)` | The descriptor for a component model (`undefined` for a non-component model). |
| `allComponentModels()` | Every registered descriptor. |

### Process entry — `src/server.ts`

| symbol | purpose |
| --- | --- |
| `handleRequest(request, context)` | Route one request: health, media, API, raw/environment views, client assets. It is a plain function, so tests call it without a socket. |
| `RequestContext` | Per-request state (`requestId`, `startedAt`), created per request and threaded explicitly. |

## Error handling

Every wire failure body comes from one converter, `toErrorEnvelope`
(`src/core/errors/convert.ts`); see [the error system](errors.md). In practice:

- the API dispatch layer (`src/core/api/dispatch.ts`) wraps handler execution and
  converts any throw into the envelope v2 refusal
  `{ ok: false, request_id, error: { code, category, message, label_key, retryable } }`,
  sent with the registry's HTTP status (there is no `result` key);
- the HTTP edge (`edgeFailureResponse` in `src/core/edge/failure.ts`) builds its
  own refusals — an unparsable body, a route 404, the `Bun.serve` `error`
  catch-all — through the same converter, and every response leaves through
  `finalizeEdgeResponse` (the engine headers, `no-store`, CORS), so an unhandled throw inside a request answers
  `internal.unexpected` (500) and its detail stays in the server log;
- audit writes (`src/core/api/handlers/activity_log.ts`) catch and log their own
  failures, so an audit write can never break the user's action;
- at process level, an `unhandledRejection` guard logs a detached promise that
  rejected with no `.catch` (the process survives), and `SIGTERM` / `SIGINT`
  run the graceful shutdown drain.

## Caching

The server is one long-lived process. The few module-level caches — ontology
nodes, structure-context cores, permission tables — hold **request-invariant**
content and carry no request identity. Request-scoped state lives in
`AsyncLocalStorage` and dies with the request. See
[the engine layer](common.md#caches-and-why-there-is-no-per-request-reset).

## Host and environment reporting

Two narrow surfaces report the runtime to the client, and only what the client
needs:

- `src/core/api/handlers/system_info.ts` — the upload-limit numbers (temp dir, max
  size, chunk size, OCR-engine presence) the upload and import services read;
- `src/core/api/environment_view.ts` — the developer environment view.

## How it fits with the rest of Dédalo

- **config → everything.** A boot failure here refuses to start the server.
- **registry → the engine layer.** `components/registry.ts` is read by the
  horizontal engines ([the engine layer](common.md)):
  `getColumnNameByModel` / `getModelByTipo` in `ontology/resolver.ts`, the relation
  dispatch in `relations/registry.ts`, and the datum emitter in `section/read.ts`.
- **server.ts → the API.** `handleRequest` routes API traffic into
  `src/core/api/dispatch.ts` and its security gates, and serves the client assets.

## Examples

### Read a required config value at boot

```ts
import { requireEnv, readEnv } from './config/env.ts';

const dbName = requireEnv('DB_NAME');              // throws at boot if unset
const port   = Number(readEnv('DB_PORT', '5432')); // fallback when unset
```

### Resolve a component model's behavior

```ts
import { getComponentModel } from './core/components/registry.ts';

const descriptor = getComponentModel('component_input_text');
descriptor?.column;                    // 'string' — the matrix column it stores in
descriptor?.classSupportsTranslation;  // true
```

### The process entry, testable without a socket

```ts
import { handleRequest } from './server.ts';

const context = { requestId: crypto.randomUUID(), startedAt: performance.now() };
const response = await handleRequest(new Request('http://x/health'), context);
```

## Related

- [Architecture overview](../architecture_overview.md) — the whole-system map.
- [The engine layer](common.md) — where the per-element machinery lives.
- [Components](../components/index.md) — the field models the registry maps to
  descriptors.
- [Sections](../sections/index.md) · [section](../sections/section.md) — the table
  abstraction resolved above the config/registry bootstrap.
- [Glossary](../../understanding/glossary.md) — nomenclature (tipo, entity, section_tipo, …).
